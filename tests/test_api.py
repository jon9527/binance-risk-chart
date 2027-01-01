#!/usr/bin/env python3
"""
RiskChart Pro — Automated Regression Test Suite (Zero External Dependencies)
Run offline unit + HTTP static/cache tests:
    python3 -m unittest discover -s tests -v
Run including live Binance/Yahoo end-to-end API tests:
    RUN_LIVE_TESTS=1 python3 -m unittest discover -s tests -v
"""
import gzip
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.request
from unittest import mock

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT_DIR not in sys.path:
    sys.path.insert(0, ROOT_DIR)

# Isolate DATA_DIR before importing server so tests never touch production ./data
_TEST_TMP_DIR = tempfile.mkdtemp(prefix='riskchart_test_')
os.environ['DATA_DIR'] = _TEST_TMP_DIR

import server  # noqa: E402


def _make_synthetic_bars(count=300, step_ms=3_600_000, start_price=100.0, slope=0.08):
    now_ms = int(time.time() * 1000)
    base_ts = ((now_ms // step_ms) - count) * step_ms
    bars = []
    price = start_price
    for i in range(count):
        wave = math.sin(i * 0.25) * 1.5
        o = price
        c = max(1.0, price + slope + wave * 0.15)
        h = max(o, c) + 0.6
        l = max(0.5, min(o, c) - 0.6)
        v = 1000.0 + (i % 17) * 50.0
        bars.append([base_ts + i * step_ms, round(o, 4), round(h, 4), round(l, 4), round(c, 4), v])
        price = c
    return bars


def _make_synthetic_sim_raw(horizon='day', num_days=60):
    slots = 42 if horizon == 'week' else 24
    slot_ms = 14_400_000 if horizon == 'week' else 3_600_000
    days = []
    base_open = 50000.0
    for d in range(num_days):
        o = base_open * (1.0 + 0.002 * d + 0.01 * math.sin(d * 0.4))
        atr = 0.025 + (d % 5) * 0.003
        drift = 0.0007 if (d % 3 != 0) else -0.0006
        h_arr = []
        r = 0.0
        for s in range(slots):
            r = r + drift + 0.0012 * math.sin((d + 1) * 0.7 + s * 0.5)
            h_arr.append([round(r + 0.003, 5), round(r - 0.003, 5), round(r, 5)])
        days.append({
            'd': 1700000000000 + d * slots * slot_ms,
            'w': d % 7,
            'o': round(o, 2),
            'a': round(atr, 5),
            'h': h_arr,
        })
    cut = slots // 2
    today_bars = []
    r = 0.0
    for s in range(cut):
        r += 0.0006 + 0.0008 * math.sin(s * 0.5)
        today_bars.append([round(r + 0.0025, 5), round(r - 0.0025, 5), round(r, 5)])
    return {
        'symbol': 'TESTUSDT',
        'market': 'futures',
        'horizon': horizon,
        'slotsPerDay': slots,
        'slotMs': slot_ms,
        'sessionType': 'crypto',
        'todayAtrPct': 0.028,
        'today': {
            'd': 1790000000000,
            'o': 60000.0,
            'bars': today_bars,
            'lastSlotTs': 1790000000000 + (cut - 1) * slot_ms,
        },
        'days': days,
    }


def _find_js_runner():
    jsc = '/System/Library/Frameworks/JavaScriptCore.framework/Versions/A/Helpers/jsc'
    if os.path.isfile(jsc) and os.access(jsc, os.X_OK):
        return ('jsc', jsc)
    node = shutil.which('node')
    if node:
        return ('node', node)
    return (None, None)


class TestBackendCoreAndCaches(unittest.TestCase):
    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(_TEST_TMP_DIR, ignore_errors=True)

    def test_ema_series_matches_calc_ema_last(self):
        bars = _make_synthetic_bars(320)
        closes = [b[4] for b in bars]
        for period in (21, 55, 200):
            series = server._compute_ema_series(closes, period)
            last_val = server.calc_ema_last(closes, period)
            self.assertIsNotNone(series[-1])
            self.assertAlmostEqual(series[-1], last_val, places=9)

    def test_backfill_ticker_reuse_guard(self):
        primary = [[1750000000000, 97.0, 99.0, 95.0, 98.0, 100.0]]
        # Contiguous & compatible price
        good_old = [[1750000000000 - 3_600_000, 96.0, 97.5, 95.5, 96.8, 80.0]]
        self.assertTrue(server.is_compatible_backfill(good_old, primary, '1h'))
        # Ticker-reuse price mismatch ($7 vs $97)
        bad_price = [[1750000000000 - 3_600_000, 6.8, 7.2, 6.5, 7.0, 80.0]]
        self.assertFalse(server.is_compatible_backfill(bad_price, primary, '1h'))
        # Large time gap (>14 days)
        bad_gap = [[1750000000000 - 30 * 86_400_000, 96.0, 97.5, 95.5, 96.8, 80.0]]
        self.assertFalse(server.is_compatible_backfill(bad_gap, primary, '1h'))

    def test_telegram_warm_bridge_eliminates_upstream_mtf_and_history_calls(self):
        sym = 'WARMTESTUSDT'
        mkt = 'futures'
        for tf, step in (('15m', 900_000), ('1h', 3_600_000), ('4h', 14_400_000), ('1d', 86_400_000)):
            bars = _make_synthetic_bars(260, step_ms=step, start_price=200.0, slope=0.25)
            server._warm_web_caches_from_bars(mkt, sym, tf, bars)

        # 1. Verify hist_ram warmed for 15m and 1h
        with server._cache_lock:
            self.assertIn(f'hist_ram_{mkt}_{sym}_15m_0', server._mem_cache)
            self.assertIn(f'hist_ram_{mkt}_{sym}_1h_0', server._mem_cache)
            # 4h/1d require spot/macro stitching so monitor should NOT overwrite full hist_ram
            self.assertNotIn(f'hist_ram_{mkt}_{sym}_1d_0', server._mem_cache)

        # 2. Verify build_mtf_status serves all 4 timeframes with ZERO upstream fetches!
        with mock.patch.object(server, 'fetch_json', side_effect=AssertionError('Should not call upstream!')):
            raw = server.build_mtf_status(mkt, sym)
        obj = json.loads(raw.decode('utf-8'))
        tfs = [x['tf'] for x in obj['timeframes']]
        self.assertEqual(tfs, ['15m', '1h', '4h', '1d'])
        self.assertIsNotNone(obj['pdh'])
        self.assertIsNotNone(obj['pdl'])
        self.assertTrue(all(x['trend'] == 'up' for x in obj['timeframes']))

    def test_sim_summary_py_day_and_week(self):
        for h in ('day', 'week'):
            raw = _make_synthetic_sim_raw(horizon=h, num_days=60)
            s = server._compute_sim_summary_py(raw)
            self.assertIsNotNone(s)
            self.assertEqual(s['pctUp'] + s['pctDn'], 100)
            self.assertGreaterEqual(s['keptHighPct'], 0)
            self.assertLessEqual(s['keptHighPct'], 100)
            self.assertGreaterEqual(s['keptLowPct'], 0)
            self.assertLessEqual(s['keptLowPct'], 100)
            self.assertGreater(s['hi50Price'], 0)
            self.assertGreater(s['lo50Price'], 0)

    def test_telegram_idempotent_prevents_duplicate_on_timeout_and_allows_presend_retry(self):
        cfg = {'botToken': 'dummy:token', 'chatId': '12345'}

        # Case 1: Post-send read TimeoutError (reproduces 09:15/09:16 duplicate push) MUST keep dedup lock
        key_timeout = 'futures:ETHUSDT:15m:9999999999000:dot_down'
        with mock.patch.object(server, 'send_telegram_text', side_effect=TimeoutError('read timed out')) as m_send:
            ok1 = server._send_tg_idempotent(cfg, key_timeout, 'msg', 'ETH 15m', 'ETH 15m')
            ok2 = server._send_tg_idempotent(cfg, key_timeout, 'msg', 'ETH 15m', 'ETH 15m')
            self.assertFalse(ok1)
            self.assertFalse(ok2)
            self.assertEqual(m_send.call_count, 1, 'Timed-out push must NOT be resent!')
            self.assertIn(key_timeout, server.load_tg_seen())

        # Case 2: Explicit pre-send failure (ConnectionRefusedError / HTTP 429) safely releases claim for retry
        key_retry = 'futures:BTCUSDT:15m:9999999999000:golden'
        with mock.patch.object(
            server,
            'send_telegram_text',
            side_effect=[ConnectionRefusedError('refused'), {'ok': True}],
        ) as m_send2:
            ok1 = server._send_tg_idempotent(cfg, key_retry, 'msg', 'BTC 15m', 'BTC 15m')
            self.assertFalse(ok1)
            self.assertNotIn(key_retry, server.load_tg_seen())
            ok2 = server._send_tg_idempotent(cfg, key_retry, 'msg', 'BTC 15m', 'BTC 15m')
            self.assertTrue(ok2)
            self.assertIn(key_retry, server.load_tg_seen())
            # 3rd call must be deduped
            ok3 = server._send_tg_idempotent(cfg, key_retry, 'msg', 'BTC 15m', 'BTC 15m')
            self.assertFalse(ok3)
            self.assertEqual(m_send2.call_count, 2)

    def test_locked_1r_base_sl_preserves_pyramid_and_trailing_sl_alerts(self):
        prof = {'sizingType': 'notional', 'notional': 1424.0, 'leverage': 10.0, 'pyrRatio': '5:3:2'}
        tool_initial = {'side': 'short', 'entry': 51119.65, 'sl': 51716.32, 'tp': 45111.0, 'isOpen': True}
        tool_trailed = {
            'side': 'short',
            'entry': 51119.65,
            'sl': 51100.0,
            'baseSl': 51716.32,
            'tp': 45111.0,
            'isOpen': True,
        }

        info_init = server._compute_plan_pyramid_numbers(prof, tool_initial)
        info_trail = server._compute_plan_pyramid_numbers(prof, tool_trailed)
        self.assertFalse(info_init['has_base_sl'])
        self.assertTrue(info_trail['has_base_sl'])
        self.assertTrue(info_trail['sl_in_profit'])
        # Moving SL to breakeven/profit MUST keep 1R, +2R, +3R, and merged breakeven prices 100% invariant
        for k in ('r_dist', 'p2r', 'p3r', 'be2', 'be3'):
            self.assertAlmostEqual(info_init[k], info_trail[k], places=6, msg=f'{k} drifted after trailing SL!')

        # Verify Telegram alerts: moving SL to 51100 must NOT re-fire +3R, and rebound to 51105 triggers protected SL
        cfg = {'enabled': True, 'botToken': 'TEST', 'chatId': '12345'}
        sent_msgs = []

        def fake_send(_token, _chat_id, msg, **_kw):
            sent_msgs.append(msg)
            return {'ok': True}

        with mock.patch.object(server, 'send_telegram_text', side_effect=fake_send):
            with mock.patch.object(
                server, 'load_profiles', return_value={'futures:BTCUSDT': {**prof, 'tool': tool_initial}}
            ):
                server._check_open_plan_alerts_once(cfg, price_map={('futures', 'BTCUSDT'): 49300.0})
            self.assertEqual(len(sent_msgs), 1)
            self.assertIn('+3R 滚仓到位', sent_msgs[0])

            # Now trader moves SL to 51100 with baseSl locked at 51716.32; price still 49300 -> must NOT re-fire +3R
            with mock.patch.object(
                server, 'load_profiles', return_value={'futures:BTCUSDT': {**prof, 'tool': tool_trailed}}
            ):
                server._check_open_plan_alerts_once(cfg, price_map={('futures', 'BTCUSDT'): 49300.0})
                self.assertEqual(len(sent_msgs), 1, '+3R alert must NOT re-fire after moving SL to breakeven!')
                # Price rebounds above 51100 -> must fire protected SL alert!
                server._check_open_plan_alerts_once(cfg, price_map={('futures', 'BTCUSDT'): 51105.0})
            self.assertEqual(len(sent_msgs), 2)
            self.assertIn('触及保护止损', sent_msgs[1])
            self.assertIn('51,100', sent_msgs[1])


class TestStaticServingAndVersionHashes(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.httpd = server.RiskChartHTTPServer(('127.0.0.1', 0), server.RiskChartHandler)
        cls.port = cls.httpd.server_address[1]
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()

    def _get(self, path):
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        req = urllib.request.Request(
            f'http://127.0.0.1:{self.port}{path}',
            headers={'Accept-Encoding': 'gzip'},
        )
        with opener.open(req, timeout=10) as resp:
            raw = resp.read()
            hdrs = {k.lower(): v for k, v in resp.headers.items()}
            body = gzip.decompress(raw) if hdrs.get('content-encoding') == 'gzip' else raw
            return resp.status, body, hdrs

    def test_health_and_static_version_fingerprints(self):
        st, body, _ = self._get('/api/health')
        self.assertEqual(st, 200)
        self.assertTrue(json.loads(body)['ok'])

        st, html_b, hdrs = self._get('/')
        self.assertEqual(st, 200)
        html_s = html_b.decode('utf-8')
        etag = hdrs.get('etag') or ''

        for asset in server.RiskChartHandler.VERSIONED_ASSETS:
            attr = 'href' if asset.endswith('.css') else 'src'
            m = re.search(rf'{attr}="\./{re.escape(asset)}\?v=([^"]+)"', html_s)
            self.assertIsNotNone(m, f'Missing ?v= hash for {asset} in index.html')
            ver = m.group(1)
            self.assertIn(ver, etag, f'ETag missing full version token for {asset}')
            st_a, _, hdrs_a = self._get(f'/{asset}?v={ver}')
            self.assertEqual(st_a, 200)
            self.assertIn('immutable', hdrs_a.get('cache-control') or '')

        st_bad, _, hdrs_bad = self._get('/app.js?v=stale')
        self.assertEqual(st_bad, 200)
        self.assertEqual(hdrs_bad.get('cache-control'), 'no-cache')


class TestFrontendModulesAndCrossEngineParity(unittest.TestCase):
    def test_js_syntax_indicators_and_sim_parity_with_python(self):
        kind, runner = _find_js_runner()
        if not runner:
            self.skipTest('No JS runtime (jsc/node) available')

        # 1. Syntax check all frontend JS bundles
        for fname in ('binance.js', 'indicators.js', 'sim-math.js', 'app.js'):
            fpath = os.path.join(ROOT_DIR, fname)
            if kind == 'node':
                res = subprocess.run([runner, '--check', fpath], capture_output=True, text=True)
            else:
                code = f'try {{ load({json.dumps(fpath)}); }} catch (e) {{ if (e instanceof SyntaxError) throw e; }}'
                res = subprocess.run([runner, '-e', code], capture_output=True, text=True)
            self.assertEqual(res.returncode, 0, f'Syntax error in {fname}: {res.stderr}')

        # 2. Verify indicators.js defaults & exact Py <-> JS simulator parity on both day & week!
        day_raw = _make_synthetic_sim_raw('day', 60)
        week_raw = _make_synthetic_sim_raw('week', 60)
        py_day = server._compute_sim_summary_py(day_raw)
        py_week = server._compute_sim_summary_py(week_raw)

        ind_path = os.path.join(ROOT_DIR, 'indicators.js')
        sim_path = os.path.join(ROOT_DIR, 'sim-math.js')
        payload_json = json.dumps({'day': day_raw, 'week': week_raw})

        if kind == 'jsc':
            harness = (
                f'var window = globalThis; load({json.dumps(ind_path)}); load({json.dumps(sim_path)});\n'
                f'var inp = {payload_json};\n'
            )
            out_fn = 'print'
        else:
            harness = (
                f'const fs = require("fs"); globalThis.window = globalThis;\n'
                f'eval(fs.readFileSync({json.dumps(ind_path)}, "utf8"));\n'
                f'eval(fs.readFileSync({json.dumps(sim_path)}, "utf8"));\n'
                f'const inp = {payload_json};\n'
            )
            out_fn = 'console.log'

        script = harness + f"""
// Test BOLL(400,2), OBV(EMA,20), RSI(8)
var bars = [];
for (var i = 0; i < 450; i++) {{
  var p = 100 + i * 0.1 + Math.sin(i * 0.2) * 2;
  bars.push({{ time: 1700000000000 + i * 3600000, open: p, high: p + 1, low: p - 1, close: p + 0.2, volume: 100 + i }});
}}
var boll = window.RiskIndicators.computeBOLL(bars, 400, 2);
var obv = window.RiskIndicators.computeOBV(bars, {{ showMa: true, maType: 'EMA', maPeriod: 20 }});
var rsi = window.RiskIndicators.computeRSI(bars, 8);
var simDay = window.RiskSimMath.computeSimProjection(inp.day, {{ interval: '1h', outcomeFilter: 'all' }});
var simWeek = window.RiskSimMath.computeSimProjection(inp.week, {{ interval: '4h', outcomeFilter: 'all' }});
{out_fn}(JSON.stringify({{
  bollValid: boll.mid[398] === null && boll.mid[399] !== null && boll.up[449] > boll.mid[449] && boll.dn[449] < boll.mid[449],
  obvValid: obv.ma[18] === null && obv.ma[19] !== null && obv.obv[449] !== 0,
  rsiValid: rsi[7] === null && rsi[8] >= 0 && rsi[8] <= 100 && rsi[449] >= 0 && rsi[449] <= 100,
  day: {{ pctUp: simDay.pctA, pctDn: simDay.pctB, hi50Price: simDay.targets.hi50Price, lo50Price: simDay.targets.lo50Price, keptHighPct: simDay.keptHighAllPct, keptLowPct: simDay.keptLowAllPct }},
  week: {{ pctUp: simWeek.pctA, pctDn: simWeek.pctB, hi50Price: simWeek.targets.hi50Price, lo50Price: simWeek.targets.lo50Price, keptHighPct: simWeek.keptHighAllPct, keptLowPct: simWeek.keptLowAllPct }}
}}));
"""
        res = subprocess.run([runner, '-e', script], capture_output=True, text=True)
        self.assertEqual(res.returncode, 0, f'JS harness failed: {res.stderr}')
        out = json.loads(res.stdout.strip().splitlines()[-1])

        self.assertTrue(out['bollValid'])
        self.assertTrue(out['obvValid'])
        self.assertTrue(out['rsiValid'])

        for key, py_res in (('day', py_day), ('week', py_week)):
            js_res = out[key]
            self.assertEqual(js_res['pctUp'], py_res['pctUp'], f'{key} pctUp mismatch')
            self.assertEqual(js_res['pctDn'], py_res['pctDn'], f'{key} pctDn mismatch')
            self.assertEqual(js_res['keptHighPct'], py_res['keptHighPct'], f'{key} keptHighPct mismatch')
            self.assertEqual(js_res['keptLowPct'], py_res['keptLowPct'], f'{key} keptLowPct mismatch')
            self.assertAlmostEqual(js_res['hi50Price'], py_res['hi50Price'], places=4, msg=f'{key} hi50Price mismatch')
            self.assertAlmostEqual(js_res['lo50Price'], py_res['lo50Price'], places=4, msg=f'{key} lo50Price mismatch')


@unittest.skipUnless(os.environ.get('RUN_LIVE_TESTS') == '1', 'Set RUN_LIVE_TESTS=1 to run live upstream tests')
class TestLiveEndpoints(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.httpd = server.RiskChartHTTPServer(('127.0.0.1', 0), server.RiskChartHandler)
        cls.port = cls.httpd.server_address[1]
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()

    def _get_json(self, path):
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        req = urllib.request.Request(f'http://127.0.0.1:{self.port}{path}', headers={'Accept-Encoding': 'gzip'})
        with opener.open(req, timeout=25) as r:
            raw = r.read()
            enc = (r.headers.get('Content-Encoding') or '').lower()
            body = gzip.decompress(raw) if enc == 'gzip' else raw
            return r.status, len(raw), json.loads(body.decode('utf-8'))

    def test_live_fast_tail_delta_sim_summary_and_us_mtf(self):
        st, sz, d = self._get_json('/api/history?market=futures&symbol=BTCUSDT&interval=1h&limit=420')
        self.assertEqual(st, 200)
        self.assertEqual(len(d['candles']), 420)
        self.assertLess(sz, 16000)

        last_ts = d['candles'][-1][0]
        st_i, sz_i, d_i = self._get_json(f'/api/history?market=futures&symbol=BTCUSDT&interval=1h&since={last_ts}')
        self.assertEqual(st_i, 200)
        self.assertTrue(d_i.get('incremental'))
        self.assertLess(sz_i, 1500)

        st_us, sz_us, d_us = self._get_json('/api/history?market=us&symbol=NVDA&interval=1h&limit=420')
        self.assertEqual(st_us, 200)
        self.assertGreaterEqual(len(d_us['candles']), 100)
        self.assertLess(sz_us, 20000)

        st_s, sz_s, d_s = self._get_json('/api/daily_sim?market=futures&symbol=BTCUSDT&horizon=day&summary=1')
        self.assertEqual(st_s, 200)
        self.assertLess(sz_s, 600)
        self.assertEqual(d_s['summary']['pctUp'] + d_s['summary']['pctDn'], 100)

        st_m, _, d_m = self._get_json('/api/mtf?market=us&symbol=NVDA')
        self.assertEqual(st_m, 200)
        tfs = {x['tf'] for x in d_m['timeframes']}
        self.assertTrue({'15m', '1h', '4h', '1d'}.issubset(tfs))


if __name__ == '__main__':
    unittest.main()
