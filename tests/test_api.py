#!/usr/bin/env python3
"""
RiskChart Pro — Automated Regression Test Suite (Zero External Dependencies)
Run offline unit + HTTP static/cache tests:
    python3 -m unittest discover -s tests -v
Run including live Binance/Yahoo end-to-end API tests:
    RUN_LIVE_TESTS=1 python3 -m unittest discover -s tests -v
"""
import datetime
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


class TestHkCnStockEngine(unittest.TestCase):
    def test_symbol_normalization_and_upstream_mappings(self):
        self.assertEqual(server.normalize_stock_symbol('hk', '700'), '00700')
        self.assertEqual(server.normalize_stock_symbol('hk', '0700.HK'), '00700')
        self.assertEqual(server.normalize_stock_symbol('hk', '^HSI'), 'HSI')
        self.assertEqual(server.normalize_stock_symbol('hk', 'HSTECH.HK'), 'HSTECH')
        self.assertEqual(server.stock_to_yahoo_ticker('hk', '00700'), '0700.HK')
        self.assertEqual(server.stock_to_yahoo_ticker('hk', '09988'), '9988.HK')
        self.assertEqual(server.stock_to_yahoo_ticker('hk', 'HSI'), '^HSI')
        self.assertEqual(server.stock_to_yahoo_ticker('hk', 'HSTECH'), 'HSTECH.HK')
        self.assertEqual(server.stock_to_tencent_code('hk', '00700'), 'hk00700')
        self.assertEqual(server.stock_to_tencent_code('hk', 'HSTECH'), 'hkHSTECH')

        # SH000001 (上证指数) vs SZ000001 (平安银行) must never collide
        self.assertEqual(server.normalize_stock_symbol('cn', 'SH000001'), 'SH000001')
        self.assertEqual(server.normalize_stock_symbol('cn', 'SZ000001'), 'SZ000001')
        self.assertEqual(server.normalize_stock_symbol('cn', '600519.SS'), 'SH600519')
        self.assertEqual(server.normalize_stock_symbol('cn', '300750.SZ'), 'SZ300750')
        self.assertEqual(server.stock_to_yahoo_ticker('cn', 'SH600519'), '600519.SS')
        self.assertEqual(server.stock_to_yahoo_ticker('cn', 'SZ300750'), '300750.SZ')
        self.assertEqual(server.stock_to_tencent_code('cn', 'SH600519'), 'sh600519')

    def test_yahoo_proportional_qfq_and_flat_close_filter(self):
        fake = {
            'timestamp': [1700000000, 1700086400],
            'indicators': {
                'quote': [{
                    'open': [100.0, 100.0],
                    'high': [110.0, 100.0],
                    'low': [95.0, 100.0],
                    'close': [105.0, 100.0],
                    'volume': [50000, 0],
                }],
                'adjclose': [{'adjclose': [52.5, 100.0]}],
            },
        }
        qfq = server.parse_yahoo_chart_result(fake, normalize_day=True, adjust_qfq=True)
        self.assertEqual(len(qfq), 2)
        # ratio = 52.5 / 105.0 = 0.5 -> strictly positive proportional adjustment
        self.assertAlmostEqual(qfq[0][1], 50.0, places=4)
        self.assertAlmostEqual(qfq[0][2], 55.0, places=4)
        self.assertAlmostEqual(qfq[0][3], 47.5, places=4)
        self.assertAlmostEqual(qfq[0][4], 52.5, places=4)

        # drop_flat_close drops zero-volume closing phantom tick after active bar, but keeps zero-vol index bars
        filtered = server.parse_yahoo_chart_result(fake, normalize_day=False, drop_flat_close=True)
        self.assertEqual(len(filtered), 1)
        fake_idx = {
            'timestamp': [1700000000, 1700003600],
            'indicators': {'quote': [{'open': [20000.0, 20000.0], 'high': [20100.0, 20000.0], 'low': [19950.0, 20000.0], 'close': [20000.0, 20000.0], 'volume': [0, 0]}]},
        }
        kept_idx = server.parse_yahoo_chart_result(fake_idx, normalize_day=False, drop_flat_close=True)
        self.assertEqual(len(kept_idx), 2)

    def test_tencent_daily_minute_and_quote_parsers(self):
        # Tencent order is [date, open, close, high, low, volume]
        bars = server._parse_tencent_daily_payload([
            ['2026-12-31', '1567.90', '1568.00', '1576.00', '1555.88', '28825'],
        ])
        self.assertIsNotNone(bars)
        self.assertEqual(len(bars), 1)
        self.assertEqual(bars[0][1:], [1567.90, 1576.00, 1555.88, 1568.00, 28825.0])

        # Negative additive qfq prices must return None so caller falls back to positive prices
        bad = server._parse_tencent_daily_payload([
            ['2014-07-11', '-197.51', '-190.00', '-185.00', '-200.00', '1000'],
        ])
        self.assertIsNone(bad)

        # Tencent mkline close timestamp 202612311030 UTC+8 -> open timestamp 09:30 UTC+8 (01:30 UTC)
        mbars = server._parse_tencent_minute_payload([
            ['202612311030', '1567.90', '1562.21', '1575.90', '1559.11', '10088'],
        ], 3_600_000)
        self.assertEqual(len(mbars), 1)
        expected_open_ms = int(datetime.datetime(2026, 12, 31, 1, 30, tzinfo=datetime.timezone.utc).timestamp() * 1000)
        self.assertEqual(mbars[0][0], expected_open_ms)
        self.assertEqual(mbars[0][1:], [1567.90, 1575.90, 1559.11, 1562.21, 10088.0])

        # Quote turnover units: CN (万元 -> 元) vs HK stock (港元) vs HK index (万港元 -> 港元)
        parts_cn = [''] * 40
        parts_cn[1], parts_cn[3], parts_cn[4], parts_cn[5], parts_cn[6] = '贵州茅台', '1568.00', '1568.00', '1567.90', '28825'
        parts_cn[30], parts_cn[32], parts_cn[33], parts_cn[34], parts_cn[37] = '20261231161459', '0.00', '1576.00', '1555.88', '451342'
        q_cn = server._parse_tencent_quote_line('cn', 'SH600519', parts_cn)
        self.assertEqual(q_cn['cnName'], '贵州茅台')
        self.assertAlmostEqual(q_cn['quoteVolume'], 4_513_420_000.0)
        self.assertEqual(q_cn['tradeDate'], '2026-12-31')

        parts_hk = [''] * 40
        parts_hk[1], parts_hk[3], parts_hk[4], parts_hk[5], parts_hk[6] = '腾讯控股', '350.60', '352.80', '350.00', '11393768'
        parts_hk[30], parts_hk[32], parts_hk[33], parts_hk[34], parts_hk[37] = '2026/12/31 11:59:59', '-0.62', '354.40', '346.40', '3980608732.42'
        q_hk = server._parse_tencent_quote_line('hk', '00700', parts_hk)
        self.assertEqual(q_hk['cnName'], '腾讯控股')
        self.assertAlmostEqual(q_hk['quoteVolume'], 3_980_608_732.42)

        # Daily quote overlay updates same-day bar and appends new trading day cleanly
        updated = server._overlay_tencent_quote_on_daily(bars, {
            'lastPrice': 1580.0, 'openPrice': 1567.9, 'highPrice': 1582.0, 'lowPrice': 1555.0,
            'shareVolume': 30000, 'tradeDate': '2026-12-31',
        })
        self.assertEqual(len(updated), 1)
        self.assertEqual(updated[0][4], 1580.0)
        self.assertEqual(updated[0][2], 1582.0)
        appended = server._overlay_tencent_quote_on_daily(bars, {
            'lastPrice': 1590.0, 'openPrice': 1575.0, 'highPrice': 1595.0, 'lowPrice': 1570.0,
            'shareVolume': 12000, 'tradeDate': '2027-01-04',
        })
        self.assertEqual(len(appended), 2)
        self.assertEqual(appended[-1][4], 1590.0)

    def test_yahoo_cn_session_normalizer_and_minute_filter(self):
        tz8 = datetime.timezone(datetime.timedelta(hours=8))
        def mk(hh, mm, o, h, l, c, v):
            ts = int(datetime.datetime(2026, 12, 31, hh, mm, tzinfo=tz8).timestamp() * 1000)
            return [ts, o, h, l, c, v]

        # 7 raw Yahoo CN 60m bars -> exactly 4 standard A-share hourly bars (09:30, 10:30, 13:00, 14:00)
        raw_yh = [
            mk(9, 30, 100, 105, 99, 104, 100),
            mk(10, 30, 104, 106, 102, 103, 80),
            mk(11, 30, 103, 103, 103, 103, 0),
            mk(12, 30, 103, 107, 102, 106, 60),
            mk(13, 30, 106, 109, 105, 108, 70),
            mk(14, 30, 108, 110, 107, 109, 90),
            mk(15, 0, 109, 109, 109, 109, 0),
        ]
        norm = server._normalize_yahoo_cn_hourly(raw_yh)
        self.assertEqual(len(norm), 4)
        slots = [datetime.datetime.fromtimestamp(b[0] / 1000.0, tz8).strftime('%H:%M') for b in norm]
        self.assertEqual(slots, ['09:30', '10:30', '13:00', '14:00'])
        # 14:00 slot merges 13:30 + 14:30 + 15:00 cleanly
        self.assertEqual(norm[3][1], 106)
        self.assertEqual(norm[3][2], 110)
        self.assertEqual(norm[3][3], 105)
        self.assertEqual(norm[3][4], 109)

        # Minute filter keeps [09:30, 11:30) and [13:00, 15:00), drops lunch and closing auction ticks
        raw_min = [mk(9, 30, 1, 2, 1, 2, 10), mk(11, 15, 1, 2, 1, 2, 10), mk(11, 30, 2, 2, 2, 2, 0),
                   mk(12, 30, 2, 2, 2, 2, 0), mk(13, 0, 2, 3, 2, 3, 10), mk(14, 45, 2, 3, 2, 3, 10), mk(15, 0, 3, 3, 3, 3, 0)]
        kept = server._filter_yahoo_cn_minutes(raw_min)
        self.assertEqual([datetime.datetime.fromtimestamp(b[0] / 1000.0, tz8).strftime('%H:%M') for b in kept],
                         ['09:30', '11:15', '13:00', '14:45'])

        # Volume unit alignment: Yahoo shares (100x) -> Tencent lots (手)
        older_v = [[1000, 10, 11, 9, 10.5, 500000.0], [2000, 10.5, 11, 10, 10.8, 600000.0]]
        primary_v = [[3000, 10.8, 11.2, 10.6, 11.0, 5500.0], [4000, 11.0, 11.3, 10.9, 11.1, 6100.0]]
        aligned_v = server._align_cn_backfill_volume(older_v, primary_v)
        self.assertAlmostEqual(aligned_v[0][5], 5000.0, places=2)
        self.assertAlmostEqual(aligned_v[1][5], 6000.0, places=2)

    def test_hk_session_normalizer_and_intraday_qfq_adjustment(self):
        tz8 = datetime.timezone(datetime.timedelta(hours=8))
        def mk(day, hh, mm, o, h, l, c, v):
            ts = int(datetime.datetime(2026, 12, day, hh, mm, tzinfo=tz8).timestamp() * 1000)
            return [ts, o, h, l, c, v]

        # HK 12:30 -> 13:00 afternoon open; 12:06 half-day close folded into 11:30
        hk_raw = [
            mk(30, 9, 30, 347, 354, 345, 354, 6000),
            mk(30, 10, 30, 354, 356, 353, 355, 2800),
            mk(30, 11, 30, 355, 356, 354, 354.6, 700),
            mk(30, 12, 30, 354.6, 357.4, 354.2, 356.6, 1400),
            mk(30, 13, 30, 356.6, 356.6, 353.4, 354.4, 1400),
            mk(30, 14, 30, 354.4, 354.8, 353.0, 354.2, 1700),
            mk(30, 15, 30, 354.2, 354.2, 352.8, 352.8, 1200),
            mk(31, 9, 30, 350.2, 354.4, 346.4, 349.0, 5400),
            mk(31, 10, 30, 348.8, 350.4, 347.6, 348.4, 2800),
            mk(31, 12, 6, 348.6, 350.6, 347.8, 350.6, 3100),
        ]
        norm = server._normalize_yahoo_hk_hourly(hk_raw)
        slots = [datetime.datetime.fromtimestamp(b[0] / 1000.0, tz8).strftime('%d-%H:%M') for b in norm]
        self.assertIn('30-13:00', slots)
        self.assertNotIn('30-12:30', slots)
        self.assertIn('31-11:30', slots)
        self.assertNotIn('31-12:06', slots)

        # HK 4h session resampling -> 09:30 AM & 13:00 PM bars
        bars_4h = server._resample_hk_session_bars(norm, '4h')
        self.assertEqual(len(bars_4h), 3)  # Dec 30 AM, Dec 30 PM, Dec 31 AM
        self.assertEqual(datetime.datetime.fromtimestamp(bars_4h[0][0] / 1000.0, tz8).strftime('%H:%M'), '09:30')
        self.assertEqual(datetime.datetime.fromtimestamp(bars_4h[1][0] / 1000.0, tz8).strftime('%H:%M'), '13:00')

        # Intraday proportional dividend qfq adjustment removes ex-dividend cliff cleanly
        qfq_applied = server._apply_qfq_factors_to_intraday(norm[:2], {'2026-12-30': 0.95})
        self.assertAlmostEqual(qfq_applied[0][4], round(354 * 0.95, 4), places=4)
        self.assertGreaterEqual(qfq_applied[0][2], max(qfq_applied[0][1], qfq_applied[0][4]))
        self.assertLessEqual(qfq_applied[0][3], min(qfq_applied[0][1], qfq_applied[0][4]))


if __name__ == '__main__':
    unittest.main()
