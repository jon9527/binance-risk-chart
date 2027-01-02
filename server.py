#!/usr/bin/env python3
"""
Binance RiskChart Pro Server v3
- Serves lightweight static frontend
- Proxies Binance PUBLIC market data (zero API keys)
- Full-History Stitcher (/api/history) with local disk cache:
  * BTC (BTCUSDT): 2011-08 to present (Bitstamp + Yahoo BTC-USD + Binance Spot + Binance Futures)
  * Gold (XAUUSDT / XAUTUSDT / PAXGUSDT): 2000-08 to present (Yahoo GC=F + Binance PAXG Spot + Binance Live Futures)
  * Silver (XAGUSDT): 2000-08 to present (Yahoo SI=F + Binance XAGUSDT)
  * All other Binance Futures: auto-backfills pre-futures history from Binance Spot seamlessly!
"""
import argparse
import collections
import concurrent.futures
import datetime
import gzip
import html
import http.client
import json
import math
import mimetypes
import os
import re
import socket
import ssl
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.environ.get('DATA_DIR') or ROOT_DIR
CACHE_DIR = os.path.join(DATA_DIR, 'cache')
JOURNAL_FILE = os.path.join(DATA_DIR, 'journal.json')
PROFILES_FILE = os.path.join(DATA_DIR, 'profiles.json')
ALERTS_FILE = os.path.join(DATA_DIR, 'alerts.json')
TG_CONFIG_FILE = os.path.join(DATA_DIR, 'telegram.json')
TG_STATE_FILE = os.path.join(DATA_DIR, 'tg_state.json')
os.makedirs(CACHE_DIR, exist_ok=True)
_journal_lock = threading.Lock()
_profiles_lock = threading.Lock()
_alerts_lock = threading.Lock()
_tg_lock = threading.Lock()
_tg_wakeup = threading.Event()
_tg_runtime = {
    'lastCheckTs': 0,
    'lastEmaScanTs': 0,
    'lastSignalText': '',
    'lastError': '',
}

ALLOWED_PREFIXES = {
    '/api/binance/futures/': [
        'https://fapi.binance.com/',
    ],
    '/api/binance/spot/': [
        'https://api.binance.com/',
        'https://data-api.binance.vision/',
    ],
}

ALLOWED_PATHS = {
    'fapi/v1/exchangeInfo',
    'fapi/v1/ticker/24hr',
    'fapi/v1/klines',
    'fapi/v1/premiumIndex',
    'api/v3/exchangeInfo',
    'api/v3/ticker/24hr',
    'api/v3/klines',
}

CACHE_TTL = {
    'fapi/v1/exchangeInfo': 300,
    'api/v3/exchangeInfo': 300,
    'fapi/v1/ticker/24hr': 2,
    'api/v3/ticker/24hr': 2,
    'fapi/v1/premiumIndex': 12,
}

INTERVAL_MS = {
    '1m': 60_000,
    '3m': 180_000,
    '5m': 300_000,
    '15m': 900_000,
    '30m': 1_800_000,
    '1h': 3_600_000,
    '2h': 7_200_000,
    '4h': 14_400_000,
    '6h': 21_600_000,
    '12h': 43_200_000,
    '1d': 86_400_000,
    '3d': 259_200_000,
    '1w': 604_800_000,
    '1M': 2_592_000_000,
}

GOLD_SYMBOLS = {'XAUUSDT', 'XAUTUSDT', 'PAXGUSDT'}
SILVER_SYMBOLS = {'XAGUSDT'}

STOCK_MARKETS = ('us', 'hk', 'cn')
ALL_MARKETS = ('futures', 'spot', 'us', 'hk', 'cn')

US_CURATED = [
    # Tech & AI Giants
    ('NVDA', '英伟达', 'AI芯片'),
    ('AAPL', '苹果', '科技'),
    ('MSFT', '微软', '科技'),
    ('TSLA', '特斯拉', '新能源'),
    ('AMZN', '亚马逊', '科技'),
    ('GOOGL', '谷歌', '科技'),
    ('META', 'Meta', '科技'),
    ('AMD', '超威半导体', 'AI芯片'),
    ('AVGO', '博通', 'AI芯片'),
    ('TSM', '台积电', 'AI芯片'),
    ('PLTR', 'Palantir', 'AI软件'),
    ('NFLX', '奈飞', '科技'),
    ('ARM', 'ARM', 'AI芯片'),
    ('ORCL', '甲骨文', '科技'),
    ('MU', '美光', 'AI芯片'),
    ('INTC', '英特尔', 'AI芯片'),
    ('QCOM', '高通', 'AI芯片'),
    ('SMCI', '超微电脑', 'AI芯片'),
    ('ASML', '阿斯麦', 'AI芯片'),
    ('CRWD', 'CrowdStrike', 'AI软件'),
    ('UBER', '优步', '科技'),
    # Crypto Proxy Stocks
    ('COIN', 'Coinbase', '加密概念'),
    ('MSTR', 'MicroStrategy', '加密概念'),
    ('HOOD', 'Robinhood', '加密概念'),
    ('MARA', 'MARA', '加密概念'),
    ('IBIT', '贝莱德BTC ETF', '加密ETF'),
    # Core Indices & ETFs
    ('SPY', '标普500 ETF', '大盘ETF'),
    ('QQQ', '纳斯达克100 ETF', '大盘ETF'),
    ('IWM', '罗素2000 ETF', '大盘ETF'),
    ('DIA', '道琼斯 ETF', '大盘ETF'),
    ('TQQQ', '3倍做多纳指', '杠杆ETF'),
    ('SQQQ', '3倍做空纳指', '杠杆ETF'),
    ('SOXL', '3倍做多半导体', '杠杆ETF'),
    ('GLD', '黄金 ETF', '大宗ETF'),
    ('SLV', '白银 ETF', '大宗ETF'),
    ('TLT', '20年美债 ETF', '大盘ETF'),
    ('^IXIC', '纳斯达克综合', '指数'),
    ('^GSPC', '标普500指数', '指数'),
    ('^DJI', '道琼斯指数', '指数'),
    # China ADR & Blue Chips
    ('BABA', '阿里巴巴', '中概股'),
    ('PDD', '拼多多', '中概股'),
    ('JD', '京东', '中概股'),
    ('NIO', '蔚来', '中概股'),
    ('BRK-B', '伯克希尔', '蓝筹'),
    ('JPM', '摩根大通', '蓝筹'),
    ('LLY', '礼来', '蓝筹'),
    ('WMT', '沃尔玛', '蓝筹'),
    ('COST', '好市多', '蓝筹'),
    ('XOM', '埃克森美孚', '蓝筹'),
    ('BA', '波音', '蓝筹'),
]
US_NAME_MAP = {sym: (cn, cat) for sym, cn, cat in US_CURATED}

HK_CURATED = [
    # Core HK Indices
    ('HSI', '恒生指数', '指数'),
    ('HSTECH', '恒生科技指数', '指数'),
    ('HSCEI', '恒生国企指数', '指数'),
    # Internet & Tech Giants
    ('00700', '腾讯控股', '科技'),
    ('09988', '阿里巴巴-W', '科技'),
    ('03690', '美团-W', '科技'),
    ('01810', '小米集团-W', '科技'),
    ('09618', '京东集团-SW', '科技'),
    ('09888', '百度集团-SW', '科技'),
    ('09999', '网易-S', '科技'),
    ('01024', '快手-W', '科技'),
    ('09626', '哔哩哔哩-W', '科技'),
    ('00981', '中芯国际', '半导体'),
    ('01347', '华虹半导体', '半导体'),
    ('00992', '联想集团', '科技'),
    # EV & New Consumer
    ('01211', '比亚迪股份', '新能源'),
    ('02015', '理想汽车-W', '新能源'),
    ('09868', '小鹏汽车-W', '新能源'),
    ('09866', '蔚来-SW', '新能源'),
    ('00175', '吉利汽车', '新能源'),
    ('09992', '泡泡玛特', '消费'),
    ('02020', '安踏体育', '消费'),
    ('06690', '海尔智家', '消费'),
    # Finance, Telecom & High-Dividend Blue Chips
    ('00388', '香港交易所', '金融'),
    ('00005', '汇丰控股', '金融'),
    ('01299', '友邦保险', '金融'),
    ('02318', '中国平安', '金融'),
    ('03968', '招商银行', '金融'),
    ('00939', '建设银行', '金融'),
    ('01398', '工商银行', '金融'),
    ('00941', '中国移动', '高息蓝筹'),
    ('00883', '中国海洋石油', '能源'),
    ('02899', '紫金矿业', '资源'),
    # Flagship HK ETFs
    ('02800', '盈富基金', '大盘ETF'),
    ('03033', '南方恒生科技', '科技ETF'),
    ('03067', '安硕恒生科技', '科技ETF'),
]
HK_NAME_MAP = {sym: (cn, cat) for sym, cn, cat in HK_CURATED}

CN_CURATED = [
    # Core A-Share Indices
    ('SH000001', '上证指数', '指数'),
    ('SZ399001', '深证成指', '指数'),
    ('SZ399006', '创业板指', '指数'),
    ('SH000300', '沪深300', '指数'),
    ('SH000688', '科创50', '指数'),
    ('SH000016', '上证50', '指数'),
    ('SH000905', '中证500', '指数'),
    ('SH000852', '中证1000', '指数'),
    # Flagship A-Share ETFs
    ('SH510300', '沪深300ETF', '大盘ETF'),
    ('SH510050', '上证50ETF', '大盘ETF'),
    ('SH510500', '中证500ETF', '大盘ETF'),
    ('SZ159915', '创业板ETF', '大盘ETF'),
    ('SH588000', '科创50ETF', '科技ETF'),
    ('SH512480', '半导体ETF', '行业ETF'),
    ('SH512880', '证券ETF', '行业ETF'),
    ('SH512010', '医药ETF', '行业ETF'),
    ('SH518880', '黄金ETF', '大宗ETF'),
    # Tech, AI & Semiconductor
    ('SH688981', '中芯国际', '半导体'),
    ('SH688256', '寒武纪', 'AI芯片'),
    ('SH688041', '海光信息', 'AI芯片'),
    ('SH601138', '工业富联', 'AI硬件'),
    ('SZ300308', '中际旭创', 'AI硬件'),
    ('SZ002475', '立讯精密', '消费电子'),
    ('SZ002371', '北方华创', '半导体'),
    ('SZ000977', '浪潮信息', 'AI硬件'),
    ('SH603501', '韦尔股份', '半导体'),
    # EV, New Energy & Consumer
    ('SZ300750', '宁德时代', '新能源'),
    ('SZ002594', '比亚迪', '新能源'),
    ('SH600519', '贵州茅台', '消费'),
    ('SZ000858', '五粮液', '消费'),
    ('SZ000333', '美的集团', '消费'),
    ('SH600276', '恒瑞医药', '医药'),
    # Finance, Resources & High-Dividend
    ('SZ300059', '东方财富', '金融'),
    ('SH600030', '中信证券', '金融'),
    ('SH601318', '中国平安', '金融'),
    ('SH600036', '招商银行', '金融'),
    ('SH601398', '工商银行', '金融'),
    ('SH601899', '紫金矿业', '资源'),
    ('SH600900', '长江电力', '高息蓝筹'),
    ('SH601088', '中国神华', '高息蓝筹'),
    ('SH601857', '中国石油', '能源'),
    ('SH600941', '中国移动', '高息蓝筹'),
]
CN_NAME_MAP = {sym: (cn, cat) for sym, cn, cat in CN_CURATED}

HK_INDEX_YAHOO = {
    'HSI': '^HSI',
    'HSTECH': 'HSTECH.HK',
    'HSCEI': '^HSCE',
}


def normalize_stock_symbol(market, symbol):
    sym = str(symbol or '').strip().upper()
    if not sym:
        return ''
    if market == 'hk':
        if sym.startswith('HK') and len(sym) > 2:
            sym = sym[2:]
        if sym in ('^HSI', 'HSI'):
            return 'HSI'
        if sym in ('HSTECH', 'HSTECH.HK', '^HSTECH'):
            return 'HSTECH'
        if sym in ('HSCEI', '^HSCE', 'HSCE'):
            return 'HSCEI'
        if sym.endswith('.HK'):
            sym = sym[:-3]
        if sym.isdigit():
            return sym.zfill(5) if len(sym) < 5 else sym
        return sym
    if market == 'cn':
        if sym.endswith('.SS') and sym[:-3].isdigit():
            return 'SH' + sym[:-3].zfill(6)
        if sym.endswith('.SZ') and sym[:-3].isdigit():
            return 'SZ' + sym[:-3].zfill(6)
        if sym.endswith('.BJ') and sym[:-3].isdigit():
            return 'BJ' + sym[:-3].zfill(6)
        if len(sym) == 8 and sym[:2] in ('SH', 'SZ', 'BJ') and sym[2:].isdigit():
            return sym
        if sym.isdigit() and len(sym) == 6:
            if sym[0] in ('6', '5', '9'):
                return 'SH' + sym
            if sym[0] in ('4', '8'):
                return 'BJ' + sym
            return 'SZ' + sym
        return sym
    return sym


def stock_to_yahoo_ticker(market, symbol):
    sym = normalize_stock_symbol(market, symbol)
    if market == 'hk':
        if sym in HK_INDEX_YAHOO:
            return HK_INDEX_YAHOO[sym]
        if sym.isdigit():
            # Yahoo HK uses 4 digits for codes < 10000 (e.g. 00700 -> 0700.HK, 09988 -> 9988.HK)
            y_code = sym[1:] if (len(sym) == 5 and sym.startswith('0')) else sym
            return f'{y_code}.HK'
        return f'{sym}.HK' if '.' not in sym else sym
    if market == 'cn':
        if sym.startswith('SH') and sym[2:].isdigit():
            return f'{sym[2:]}.SS'
        if sym.startswith('SZ') and sym[2:].isdigit():
            return f'{sym[2:]}.SZ'
        if sym.startswith('BJ') and sym[2:].isdigit():
            return f'{sym[2:]}.BJ'
        return sym
    return sym


def stock_to_tencent_code(market, symbol):
    sym = normalize_stock_symbol(market, symbol)
    if market == 'hk':
        return f'hk{sym}'
    if market == 'cn':
        return sym.lower()
    return sym


def stock_display_name(market, symbol):
    sym = normalize_stock_symbol(market, symbol)
    if market == 'hk':
        return (HK_NAME_MAP.get(sym) or ('', ''))[0]
    if market == 'cn':
        return (CN_NAME_MAP.get(sym) or ('', ''))[0]
    if market == 'us':
        return (US_NAME_MAP.get(sym) or ('', ''))[0]
    return ''

_mem_cache = {}
_static_file_cache = {}
_cache_lock = threading.Lock()
_inflight_history = {}
_inflight_lock = threading.Lock()
_ssl_ctx = ssl.create_default_context()


class _UpstreamPool:
    """Thread-safe HTTP/HTTPS Keep-Alive connection pool using Python stdlib only."""

    def __init__(self, max_per_host=12, max_idle_sec=45.0):
        self._lock = threading.Lock()
        self._pools = {}
        self._max_per_host = max_per_host
        self._max_idle_sec = max_idle_sec

    def _borrow(self, scheme, host, port, timeout):
        key = (scheme, host, port)
        now = time.time()
        with self._lock:
            dq = self._pools.get(key)
            while dq:
                conn, ts = dq.pop()
                if (now - ts) <= self._max_idle_sec and conn.sock is not None:
                    conn.timeout = timeout
                    try:
                        conn.sock.settimeout(timeout)
                    except Exception:
                        pass
                    return conn, True
                try:
                    conn.close()
                except Exception:
                    pass
        if scheme == 'https':
            return http.client.HTTPSConnection(host, port, timeout=timeout, context=_ssl_ctx), False
        return http.client.HTTPConnection(host, port, timeout=timeout), False

    def _release(self, scheme, host, port, conn):
        key = (scheme, host, port)
        now = time.time()
        with self._lock:
            dq = self._pools.setdefault(key, collections.deque())
            while len(dq) >= self._max_per_host:
                old_conn, _ = dq.popleft()
                try:
                    old_conn.close()
                except Exception:
                    pass
            dq.append((conn, now))

    def get(self, url, timeout=10):
        parsed = urllib.parse.urlsplit(url)
        scheme = parsed.scheme.lower()
        host = parsed.hostname
        if not host or scheme not in ('http', 'https'):
            raise ValueError(f'Unsupported URL: {url}')
        port = parsed.port or (443 if scheme == 'https' else 80)
        path = parsed.path or '/'
        if parsed.query:
            path = f'{path}?{parsed.query}'
        headers = {
            'Host': parsed.netloc,
            'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
            'Accept': 'application/json',
            'Accept-Encoding': 'gzip',
            'Connection': 'keep-alive',
        }

        for attempt in range(2):
            conn, reused = self._borrow(scheme, host, port, timeout)
            try:
                conn.request('GET', path, headers=headers)
                resp = conn.getresponse()
                data = resp.read()
                status = resp.status
                enc = (resp.getheader('Content-Encoding') or '').lower()
                will_close = resp.will_close
                if will_close or status >= 500:
                    try:
                        conn.close()
                    except Exception:
                        pass
                else:
                    self._release(scheme, host, port, conn)

                if status in (301, 302, 303, 307, 308):
                    req = urllib.request.Request(
                        url,
                        headers={
                            'User-Agent': headers['User-Agent'],
                            'Accept': 'application/json',
                            'Accept-Encoding': 'gzip',
                        },
                    )
                    with urllib.request.urlopen(req, timeout=timeout) as r2:
                        d2 = r2.read()
                        if (r2.headers.get('Content-Encoding') or '').lower() == 'gzip':
                            d2 = gzip.decompress(d2)
                        return r2.status, d2

                if enc == 'gzip' and data:
                    data = gzip.decompress(data)
                if status >= 400:
                    raise RuntimeError(f'HTTP {status}')
                return status, data
            except Exception:
                try:
                    conn.close()
                except Exception:
                    pass
                if reused and attempt == 0:
                    continue
                raise


_upstream_pool = _UpstreamPool(max_per_host=12, max_idle_sec=45.0)


def _mem_cache_put(key, val, max_entries=520):
    with _cache_lock:
        _mem_cache[key] = val
        if len(_mem_cache) > max_entries:
            evictable = [
                (v[0], k)
                for k, v in _mem_cache.items()
                if isinstance(v, tuple) and len(v) >= 1 and not str(k).startswith(('crypto_catalog_', 'us_catalog_', 'hk_catalog_', 'cn_catalog_'))
            ]
            evictable.sort()
            for _, old_k in evictable[:120]:
                _mem_cache.pop(old_k, None)


def fetch_upstream(urls, timeout=10):
    last_err = None
    for url in urls:
        try:
            return _upstream_pool.get(url, timeout=timeout)
        except Exception as e:
            last_err = e
    raise last_err or RuntimeError('All upstream endpoints failed')


def fetch_json(urls, timeout=10):
    _, data = fetch_upstream(urls if isinstance(urls, list) else [urls], timeout=timeout)
    return json.loads(data.decode('utf-8'))


def load_disk_cache(key, max_age_sec):
    path = os.path.join(CACHE_DIR, f'{key}.json')
    try:
        if os.path.isfile(path):
            age = time.time() - os.path.getmtime(path)
            if age <= max_age_sec:
                with open(path, 'r', encoding='utf-8') as f:
                    return json.load(f)
    except Exception:
        pass
    return None


def save_disk_cache(key, obj):
    path = os.path.join(CACHE_DIR, f'{key}.json')
    tmp = path + '.tmp'
    try:
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(obj, f, separators=(',', ':'))
        os.replace(tmp, path)
    except Exception:
        pass


def parse_binance_klines(raw):
    out = []
    for k in raw:
        out.append([
            int(k[0]),
            float(k[1]),
            float(k[2]),
            float(k[3]),
            float(k[4]),
            float(k[5]),
        ])
    return out


def fetch_binance_all_klines(market, symbol, interval, max_batches=6, end_time=None, limit=1000):
    """Fetch paginated klines backwards from Binance up to max_batches * limit bars (parallel when multi-batch)."""
    ep = 'fapi/v1/klines' if market == 'futures' else 'api/v3/klines'
    bases = (
        ['https://fapi.binance.com/']
        if market == 'futures'
        else ['https://api.binance.com/', 'https://data-api.binance.vision/']
    )
    req_limit = max(2, min(1000, int(limit or 1000)))

    def _one_batch(et):
        q = f'{ep}?symbol={urllib.parse.quote(symbol)}&interval={urllib.parse.quote(interval)}&limit={req_limit}'
        if et is not None:
            q += f'&endTime={int(et)}'
        try:
            raw = fetch_json([b + q for b in bases], timeout=9)
            if isinstance(raw, list) and raw:
                return parse_binance_klines(raw)
        except Exception:
            pass
        return []

    if max_batches <= 1:
        return _one_batch(end_time)

    # Parallel multi-batch stepping for fixed-duration intervals (3x faster cold macro/4h loads)
    iv_ms = INTERVAL_MS.get(interval)
    if iv_ms and interval != '1M':
        anchor_end = int(end_time) if end_time is not None else int(time.time() * 1000)
        end_times = [
            end_time if k == 0 else (anchor_end - k * req_limit * iv_ms)
            for k in range(max_batches)
        ]
        collected = []
        with concurrent.futures.ThreadPoolExecutor(max_workers=min(4, max_batches)) as pool:
            futs = [pool.submit(_one_batch, et) for et in end_times]
            for fut in concurrent.futures.as_completed(futs):
                chunk = fut.result()
                if chunk:
                    collected.extend(chunk)
        if not collected:
            return []
        by_t = {b[0]: b for b in collected}
        return [by_t[t] for t in sorted(by_t.keys())]

    all_bars = []
    cursor_end = end_time
    for _ in range(max_batches):
        bars = _one_batch(cursor_end)
        if not bars:
            break
        all_bars = bars + all_bars
        if len(bars) < req_limit:
            break
        cursor_end = bars[0][0] - 1

    return all_bars


def fetch_yahoo_ohlc(ticker, yahoo_interval, period1):
    """Fetch full macro daily/weekly/monthly OHLC from Yahoo Finance (cached on disk 12h)."""
    cache_key = f'yahoo_{ticker.replace("=", "_").replace("-", "_")}_{yahoo_interval}'
    cached = load_disk_cache(cache_key, 43200)  # 12 hours
    if cached:
        return cached

    now = int(time.time())
    url = (
        f'https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(ticker)}'
        f'?interval={yahoo_interval}&period1={int(period1)}&period2={now}'
    )
    data = fetch_json(url, timeout=12)
    result = data['chart']['result'][0]
    timestamps = result.get('timestamp') or []
    quote = result['indicators']['quote'][0]
    opens = quote.get('open') or []
    highs = quote.get('high') or []
    lows = quote.get('low') or []
    closes = quote.get('close') or []
    vols = quote.get('volume') or []

    bars = []
    for i, ts in enumerate(timestamps):
        o = opens[i] if i < len(opens) else None
        h = highs[i] if i < len(highs) else None
        l = lows[i] if i < len(lows) else None
        c = closes[i] if i < len(closes) else None
        v = vols[i] if i < len(vols) else 0
        if o is None or h is None or l is None or c is None:
            continue
        o_f, h_f, l_f, c_f = float(o), float(h), float(l), float(c)
        if o_f <= 0 or h_f <= 0 or l_f <= 0 or c_f <= 0:
            continue
        # Ensure valid OHLC envelope (Yahoo COMEX settlement closes occasionally fall outside pit H/L)
        if h_f < o_f or h_f < c_f or h_f < l_f:
            h_f = max(h_f, o_f, c_f, l_f)
        if l_f > o_f or l_f > c_f:
            l_f = min(l_f, o_f, c_f)
        # Normalize daily/weekly timestamp to UTC 00:00:00 ms for clean deduplication
        t_ms = int(ts) * 1000
        if yahoo_interval == '1d':
            t_ms = (t_ms // 86_400_000) * 86_400_000
        bars.append([t_ms, o_f, h_f, l_f, c_f, float(v or 0)])

    if bars:
        save_disk_cache(cache_key, bars)
    return bars


def fetch_bitstamp_btc_early():
    """Fetch Bitstamp BTC/USD daily history (2011-08 to 2014-09), cached permanently on disk."""
    cache_key = 'bitstamp_btcusd_2011_2014'
    cached = load_disk_cache(cache_key, 86400 * 365)
    if cached:
        return cached

    bars = []
    # Two chunks cover 2011-08-18 through 2014-09-16 cleanly
    starts = [1313625600, 1400025600]
    for st in starts:
        url = f'https://www.bitstamp.net/api/v2/ohlc/btcusd/?step=86400&limit=1000&start={st}'
        try:
            d = fetch_json(url, timeout=10)
            for row in d.get('data', {}).get('ohlc', []):
                ts = int(row['timestamp']) * 1000
                if ts >= 1410912000 * 1000:  # Stop right before Yahoo BTC-USD starts (2014-09-17)
                    continue
                o, h, l, c = float(row['open']), float(row['high']), float(row['low']), float(row['close'])
                v = float(row.get('volume') or 0)
                if o > 0 and h > 0 and l > 0 and c > 0:
                    bars.append([ts, o, h, l, c, v])
        except Exception:
            pass

    if bars:
        save_disk_cache(cache_key, bars)
    return bars


def resample_bars(daily_bars, target_interval):
    """Resample daily OHLC bars into 3d / 1w (Monday UTC) / 1M (1st of month UTC)."""
    if target_interval not in ('3d', '1w', '1M'):
        return daily_bars
    import datetime

    if target_interval == '3d':
        out = []
        for i in range(0, len(daily_bars), 3):
            chunk = daily_bars[i:i + 3]
            if not chunk:
                continue
            out.append([
                chunk[0][0],
                chunk[0][1],
                max(b[2] for b in chunk),
                min(b[3] for b in chunk),
                chunk[-1][4],
                sum(b[5] for b in chunk),
            ])
        return out

    buckets = {}
    order = []
    for b in daily_bars:
        dt = datetime.datetime.fromtimestamp(b[0] / 1000, datetime.timezone.utc)
        if target_interval == '1w':
            monday = dt - datetime.timedelta(days=dt.weekday())
            key_dt = datetime.datetime(monday.year, monday.month, monday.day, tzinfo=datetime.timezone.utc)
        else:
            key_dt = datetime.datetime(dt.year, dt.month, 1, tzinfo=datetime.timezone.utc)
        key_ms = int(key_dt.timestamp() * 1000)
        if key_ms not in buckets:
            buckets[key_ms] = [key_ms, b[1], b[2], b[3], b[4], b[5]]
            order.append(key_ms)
        else:
            cur = buckets[key_ms]
            cur[2] = max(cur[2], b[2])
            cur[3] = min(cur[3], b[3])
            cur[4] = b[4]
            cur[5] += b[5]
    return [buckets[k] for k in order]


def resample_intraday(bars, step_ms):
    """Resample intraday OHLC bars (e.g., 1m->3m, 1h->2h/4h/6h/12h)."""
    if not bars or step_ms <= 0:
        return bars
    buckets = {}
    order = []
    for b in bars:
        key_ms = (b[0] // step_ms) * step_ms
        if key_ms not in buckets:
            buckets[key_ms] = [key_ms, b[1], b[2], b[3], b[4], b[5]]
            order.append(key_ms)
        else:
            cur = buckets[key_ms]
            cur[2] = max(cur[2], b[2])
            cur[3] = min(cur[3], b[3])
            cur[4] = b[4]
            cur[5] += b[5]
    return [buckets[k] for k in order]


def parse_yahoo_chart_result(result, normalize_day=False, adjust_qfq=False, drop_flat_close=False):
    timestamps = result.get('timestamp') or []
    quote = (result.get('indicators', {}).get('quote') or [{}])[0]
    adj_list = (result.get('indicators', {}).get('adjclose') or [{}])[0].get('adjclose') or []
    opens = quote.get('open') or []
    highs = quote.get('high') or []
    lows = quote.get('low') or []
    closes = quote.get('close') or []
    vols = quote.get('volume') or []

    bars = []
    for i, ts in enumerate(timestamps):
        o = opens[i] if i < len(opens) else None
        h = highs[i] if i < len(highs) else None
        l = lows[i] if i < len(lows) else None
        c = closes[i] if i < len(closes) else None
        v = vols[i] if i < len(vols) else 0
        if o is None or h is None or l is None or c is None:
            continue
        o_f, h_f, l_f, c_f = float(o), float(h), float(l), float(c)
        if o_f <= 0 or h_f <= 0 or l_f <= 0 or c_f <= 0:
            continue
        v_f = float(v or 0)
        if drop_flat_close and bars and bars[-1][5] > 0 and v_f == 0 and o_f == h_f == l_f == c_f:
            continue
        if adjust_qfq and i < len(adj_list) and adj_list[i] is not None:
            try:
                adj_c = float(adj_list[i])
                ratio = adj_c / c_f if c_f > 0 else 1.0
                if 0.0005 <= ratio <= 50.0 and abs(ratio - 1.0) > 1e-6:
                    o_f *= ratio
                    h_f *= ratio
                    l_f *= ratio
                    c_f = adj_c
            except Exception:
                pass
        if h_f < o_f or h_f < c_f or h_f < l_f:
            h_f = max(h_f, o_f, c_f, l_f)
        if l_f > o_f or l_f > c_f:
            l_f = min(l_f, o_f, c_f)
        nd = 6 if c_f < 1 else 4
        o_f, h_f, l_f, c_f = round(o_f, nd), round(h_f, nd), round(l_f, nd), round(c_f, nd)
        t_ms = int(ts) * 1000
        if normalize_day:
            t_ms = (t_ms // 86_400_000) * 86_400_000
        bars.append([t_ms, o_f, h_f, l_f, c_f, v_f])
    return bars


def extract_us_meta(result, daily_bars=None):
    meta = result.get('meta') or {}
    last_price = float(meta.get('regularMarketPrice') or 0)
    prev_close = meta.get('previousClose')
    if prev_close is None:
        prev_close = meta.get('regularMarketPreviousClose')
    if (prev_close is None or prev_close <= 0) and daily_bars and len(daily_bars) >= 2:
        prev_close = daily_bars[-2][4]
    if (prev_close is None or prev_close <= 0) and meta.get('chartPreviousClose'):
        prev_close = meta.get('chartPreviousClose')
    prev_close = float(prev_close or last_price or 1)
    if last_price <= 0 and daily_bars:
        last_price = daily_bars[-1][4]
    chg_pct = ((last_price - prev_close) / prev_close * 100.0) if prev_close > 0 else 0.0
    high_day = float(meta.get('regularMarketDayHigh') or (daily_bars[-1][2] if daily_bars else last_price))
    low_day = float(meta.get('regularMarketDayLow') or (daily_bars[-1][3] if daily_bars else last_price))
    vol_day = float(meta.get('regularMarketVolume') or (daily_bars[-1][5] if daily_bars else 0))
    return {
        'lastPrice': last_price,
        'prevClose': prev_close,
        'priceChangePct': chg_pct,
        'highPrice': high_day,
        'lowPrice': low_day,
        'quoteVolume': vol_day * last_price,
        'shareVolume': vol_day,
        'shortName': meta.get('shortName') or meta.get('longName') or meta.get('symbol') or '',
        'exchangeName': meta.get('exchangeName') or 'US',
        'marketState': meta.get('marketState') or '',
        'currency': meta.get('currency') or 'USD',
    }


def _merge_bars_by_ts(older, newer):
    if not older:
        return list(newer or [])
    if not newer:
        return list(older)
    by_t = {b[0]: b for b in older}
    for b in newer:
        by_t[b[0]] = b
    return [by_t[t] for t in sorted(by_t.keys())]


def _get_us_base_with_tail(cache_key, full_url, tail_url, normalize_day, base_ttl_sec, fresh_ttl_sec, adjust_qfq=False, drop_flat_close=False):
    """
    Keep full Yahoo history on disk + RAM for 6-12h, and only fetch a tiny 5d tail
    to merge the freshest bars (eliminates repeated 730d / IPO full downloads every 45s).
    """
    now = time.time()
    mem_key = f'us_base_{cache_key}'
    cached = None
    with _cache_lock:
        mc = _mem_cache.get(mem_key)
        if mc and (now - mc[0]) <= base_ttl_sec and isinstance(mc[1], dict) and mc[1].get('bars'):
            cached = mc[1]
    if cached is None:
        disk = load_disk_cache(cache_key, base_ttl_sec)
        if isinstance(disk, dict) and disk.get('bars'):
            cached = disk
            _mem_cache_put(mem_key, (now, cached))

    if cached and cached.get('bars'):
        refreshed_at = float(cached.get('refreshedAt') or cached.get('savedAt') or 0)
        if (now - refreshed_at) < fresh_ttl_sec:
            return cached['bars'], (cached.get('meta') or {})
        try:
            tdata = fetch_json(tail_url, timeout=8)
            tres = tdata['chart']['result'][0]
            t_bars = parse_yahoo_chart_result(tres, normalize_day=normalize_day, adjust_qfq=adjust_qfq, drop_flat_close=drop_flat_close)
            t_meta = extract_us_meta(tres, t_bars if normalize_day else None)
            merged = _merge_bars_by_ts(cached['bars'], t_bars) if t_bars else cached['bars']
            meta = t_meta if (t_meta and t_meta.get('lastPrice')) else (cached.get('meta') or {})
            saved_at = float(cached.get('savedAt') or 0)
            entry = {
                'bars': merged,
                'meta': meta,
                'refreshedAt': now,
                'savedAt': saved_at,
            }
            if (now - saved_at) >= 900 or len(merged) != len(cached['bars']):
                entry['savedAt'] = now
                save_disk_cache(cache_key, entry)
            _mem_cache_put(mem_key, (now, entry))
            return merged, meta
        except Exception:
            return cached['bars'], (cached.get('meta') or {})

    data = fetch_json(full_url, timeout=14)
    res = data['chart']['result'][0]
    bars = parse_yahoo_chart_result(res, normalize_day=normalize_day, adjust_qfq=adjust_qfq, drop_flat_close=drop_flat_close)
    meta = extract_us_meta(res, bars if normalize_day else None)
    if bars:
        entry = {'bars': bars, 'meta': meta, 'refreshedAt': now, 'savedAt': now}
        save_disk_cache(cache_key, entry)
        _mem_cache_put(mem_key, (now, entry))
    return bars, meta


def fetch_us_history(symbol, interval, prepost=False):
    """
    Fetch complete US Stock / ETF / Index K-lines from Yahoo Finance (Zero API Key):
    - 1d / 3d / 1w / 1M: FULL IPO-to-present daily history (12h base + 5d incremental tail)
    - 1h / 2h / 4h / 6h / 12h: 2 full years (730d) of hourly bars (12h base + 5d incremental tail)
    - 5m / 15m / 30m: 60 full trading days (6h base + 5d incremental tail)
    - 1m / 3m: 7 full trading days
    - prepost=True adds Yahoo includePrePost=true for extended-hours intraday K-lines
    """
    sym = symbol.upper().strip()
    now = int(time.time())
    safe_sym = sym.replace('^', 'IDX_').replace('/', '_').replace('.', '_')
    pp_flag = 'true' if prepost else 'false'
    pp_tag = '_pp' if prepost else ''
    q_sym = urllib.parse.quote(sym)

    if interval in ('1d', '3d', '1w', '1M'):
        cache_key = f'us_1d_full_{safe_sym}'
        daily_bars, meta = _get_us_base_with_tail(
            cache_key,
            f'https://query1.finance.yahoo.com/v8/finance/chart/{q_sym}?interval=1d&period1=0&period2={now}',
            f'https://query1.finance.yahoo.com/v8/finance/chart/{q_sym}?interval=1d&range=5d',
            normalize_day=True,
            base_ttl_sec=43200,
            fresh_ttl_sec=60,
        )
        bars = resample_bars(daily_bars, interval)
        src = 'Yahoo 美股全历史(IPO至今)'
    elif interval in ('1h', '2h', '4h', '6h', '12h'):
        cache_key = f'us_1h_730d_{safe_sym}{pp_tag}'
        h_bars, meta = _get_us_base_with_tail(
            cache_key,
            f'https://query1.finance.yahoo.com/v8/finance/chart/{q_sym}?interval=60m&range=730d&includePrePost={pp_flag}',
            f'https://query1.finance.yahoo.com/v8/finance/chart/{q_sym}?interval=60m&range=5d&includePrePost={pp_flag}',
            normalize_day=False,
            base_ttl_sec=43200,
            fresh_ttl_sec=35,
        )
        bars = h_bars if interval == '1h' else resample_intraday(h_bars, INTERVAL_MS[interval])
        src = f'Yahoo 美股(2年小时线{"·含盘前盘后" if prepost else ""})'
    elif interval in ('5m', '15m', '30m'):
        cache_key = f'us_{interval}_60d_{safe_sym}{pp_tag}'
        bars, meta = _get_us_base_with_tail(
            cache_key,
            f'https://query1.finance.yahoo.com/v8/finance/chart/{q_sym}?interval={interval}&range=60d&includePrePost={pp_flag}',
            f'https://query1.finance.yahoo.com/v8/finance/chart/{q_sym}?interval={interval}&range=5d&includePrePost={pp_flag}',
            normalize_day=False,
            base_ttl_sec=21600,
            fresh_ttl_sec=20,
        )
        src = f'Yahoo 美股(60日分钟线{"·含盘前盘后" if prepost else ""})'
    else:  # 1m / 3m
        url = (
            f'https://query1.finance.yahoo.com/v8/finance/chart/{q_sym}'
            f'?interval=1m&range=7d&includePrePost={pp_flag}'
        )
        data = fetch_json(url, timeout=12)
        res = data['chart']['result'][0]
        m_bars = parse_yahoo_chart_result(res, normalize_day=False)
        meta = extract_us_meta(res, None)
        bars = m_bars if interval == '1m' else resample_intraday(m_bars, 180_000)
        src = f'Yahoo 美股(7日1分钟线{"·含盘前盘后" if prepost else ""})'

    # Ensure accurate daily % change when intraday meta lacks previousClose
    if (meta.get('priceChangePct') == 0 or not meta.get('prevClose')) and interval not in ('1d', '3d', '1w', '1M'):
        try:
            q_meta = fetch_us_quote(sym, prepost=prepost)
            if q_meta:
                meta = q_meta
        except Exception:
            pass

    return {
        'symbol': sym,
        'market': 'us',
        'interval': interval,
        'prepost': prepost,
        'sources': [src],
        'count': len(bars),
        'candles': bars,
        'meta': meta,
    }


def fetch_us_fast_tail(symbol, interval, limit=300, prepost=False, since_ms=None):
    """Ultra-lightweight first-paint (~5-8KB) or incremental delta (<1KB) US stock K-line fetch."""
    sym = symbol.upper().strip()
    safe_sym = sym.replace('^', 'IDX_').replace('/', '_').replace('.', '_')
    pp_flag = 'true' if prepost else 'false'
    pp_tag = '_pp' if prepost else ''
    q_sym = urllib.parse.quote(sym)
    now_ms = int(time.time() * 1000)

    # Incremental delta mode: only pull a tiny recent Yahoo window
    if since_ms is not None:
        gap_days = max(1, (now_ms - int(since_ms)) / 86_400_000.0)
        if interval in ('1d', '3d', '1w', '1M'):
            y_range = '1mo' if gap_days <= 25 else ('6mo' if gap_days <= 160 else '2y')
            url = f'https://query1.finance.yahoo.com/v8/finance/chart/{q_sym}?interval=1d&range={y_range}'
            data = fetch_json(url, timeout=8)
            res = data['chart']['result'][0]
            daily_bars = parse_yahoo_chart_result(res, normalize_day=True)
            meta = extract_us_meta(res, daily_bars)
            bars = resample_bars(daily_bars, interval)
        elif interval in ('1h', '2h', '4h', '6h', '12h'):
            y_range = '5d' if gap_days <= 4 else ('1mo' if gap_days <= 25 else '6mo')
            url = f'https://query1.finance.yahoo.com/v8/finance/chart/{q_sym}?interval=60m&range={y_range}&includePrePost={pp_flag}'
            data = fetch_json(url, timeout=8)
            res = data['chart']['result'][0]
            h_bars = parse_yahoo_chart_result(res, normalize_day=False)
            meta = extract_us_meta(res, None)
            bars = h_bars if interval == '1h' else resample_intraday(h_bars, INTERVAL_MS[interval])
        elif interval in ('5m', '15m', '30m'):
            y_range = '5d' if gap_days <= 4 else '1mo'
            url = f'https://query1.finance.yahoo.com/v8/finance/chart/{q_sym}?interval={interval}&range={y_range}&includePrePost={pp_flag}'
            data = fetch_json(url, timeout=8)
            res = data['chart']['result'][0]
            bars = parse_yahoo_chart_result(res, normalize_day=False)
            meta = extract_us_meta(res, None)
        else:
            url = f'https://query1.finance.yahoo.com/v8/finance/chart/{q_sym}?interval=1m&range=5d&includePrePost={pp_flag}'
            data = fetch_json(url, timeout=8)
            res = data['chart']['result'][0]
            m_bars = parse_yahoo_chart_result(res, normalize_day=False)
            meta = extract_us_meta(res, None)
            bars = m_bars if interval == '1m' else resample_intraday(m_bars, 180_000)

        # Include one bar before since_ms so resampled multi-hour/weekly active bar merges cleanly
        cutoff = int(since_ms) - INTERVAL_MS.get(interval, 3_600_000)
        delta = [b for b in bars if b[0] >= cutoff]
        return {
            'symbol': sym,
            'market': 'us',
            'interval': interval,
            'prepost': prepost,
            'incremental': True,
            'sources': ['Yahoo 增量更新'],
            'count': len(delta),
            'candles': delta,
            'meta': meta,
        }

    # Fast first-paint mode: if warm base exists on RAM/disk, refresh tiny 5d tail & slice [-limit:]
    base_key = None
    if interval in ('1d', '3d', '1w', '1M'):
        base_key = f'us_1d_full_{safe_sym}'
    elif interval in ('1h', '2h', '4h', '6h', '12h'):
        base_key = f'us_1h_730d_{safe_sym}{pp_tag}'
    elif interval in ('5m', '15m', '30m'):
        base_key = f'us_{interval}_60d_{safe_sym}{pp_tag}'

    has_warm_base = False
    if base_key:
        with _cache_lock:
            has_warm_base = f'us_base_{base_key}' in _mem_cache
        if not has_warm_base:
            fp = os.path.join(CACHE_DIR, f'{base_key}.json')
            has_warm_base = os.path.isfile(fp) and (time.time() - os.path.getmtime(fp)) <= 43200

    if has_warm_base:
        full = fetch_us_history(sym, interval, prepost=prepost)
        all_bars = full.get('candles') or []
        sliced = all_bars[-limit:] if len(all_bars) > limit else all_bars
        return {
            'symbol': sym,
            'market': 'us',
            'interval': interval,
            'prepost': prepost,
            'partial': len(all_bars) > len(sliced),
            'totalCount': len(all_bars),
            'sources': full.get('sources') or ['Yahoo 美股'],
            'count': len(sliced),
            'candles': sliced,
            'meta': full.get('meta') or {},
        }

    # Cold US symbol: grab compact range for ~200-400 bars in ~15ms (~6KB gzip)
    if interval in ('1d', '3d', '1w', '1M'):
        y_range = '2y' if interval == '1d' else ('5y' if interval in ('3d', '1w') else '10y')
        url = f'https://query1.finance.yahoo.com/v8/finance/chart/{q_sym}?interval=1d&range={y_range}'
        data = fetch_json(url, timeout=10)
        res = data['chart']['result'][0]
        daily_bars = parse_yahoo_chart_result(res, normalize_day=True)
        meta = extract_us_meta(res, daily_bars)
        bars = resample_bars(daily_bars, interval)
        src = 'Yahoo 美股(快速首屏)'
    elif interval in ('1h', '2h', '4h', '6h', '12h'):
        y_range = '60d' if interval == '1h' else '180d'
        url = f'https://query1.finance.yahoo.com/v8/finance/chart/{q_sym}?interval=60m&range={y_range}&includePrePost={pp_flag}'
        data = fetch_json(url, timeout=10)
        res = data['chart']['result'][0]
        h_bars = parse_yahoo_chart_result(res, normalize_day=False)
        meta = extract_us_meta(res, None)
        bars = h_bars if interval == '1h' else resample_intraday(h_bars, INTERVAL_MS[interval])
        src = f'Yahoo 美股(快速首屏{"·含盘前盘后" if prepost else ""})'
    elif interval in ('5m', '15m', '30m'):
        y_range = '10d' if interval == '5m' else '20d'
        url = f'https://query1.finance.yahoo.com/v8/finance/chart/{q_sym}?interval={interval}&range={y_range}&includePrePost={pp_flag}'
        data = fetch_json(url, timeout=10)
        res = data['chart']['result'][0]
        bars = parse_yahoo_chart_result(res, normalize_day=False)
        meta = extract_us_meta(res, None)
        src = f'Yahoo 美股(快速首屏{"·含盘前盘后" if prepost else ""})'
    else:
        return fetch_us_history(sym, interval, prepost=prepost)

    sliced = bars[-limit:] if len(bars) > limit else bars
    return {
        'symbol': sym,
        'market': 'us',
        'interval': interval,
        'prepost': prepost,
        'partial': True,
        'sources': [src],
        'count': len(sliced),
        'candles': sliced,
        'meta': meta,
    }


def fetch_us_quote(symbol, prepost=False):
    sym = symbol.upper().strip()
    cache_key = f'us_quote_{sym}_{"pp" if prepost else "reg"}'
    with _cache_lock:
        cached = _mem_cache.get(cache_key)
        if cached and (time.time() - cached[0]) < 3:
            return cached[1]
    if prepost:
        url = f'https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(sym)}?interval=1m&range=1d&includePrePost=true'
        data = fetch_json(url, timeout=8)
        res = data['chart']['result'][0]
        bars = parse_yahoo_chart_result(res, normalize_day=False)
        meta = extract_us_meta(res, None)
        if bars:
            ext_last = bars[-1][4]
            if ext_last > 0:
                meta['lastPrice'] = ext_last
                if meta.get('prevClose') and meta['prevClose'] > 0:
                    meta['priceChangePct'] = (ext_last - meta['prevClose']) / meta['prevClose'] * 100.0
    else:
        url = f'https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(sym)}?interval=1d&range=5d'
        data = fetch_json(url, timeout=8)
        res = data['chart']['result'][0]
        bars = parse_yahoo_chart_result(res, normalize_day=True)
        meta = extract_us_meta(res, bars)
    with _cache_lock:
        _mem_cache[cache_key] = (time.time(), meta)
    return meta


# ==========================================================================
# HK & China A-Share Hybrid Data Engine (Yahoo Proportional QFQ + Tencent Live)
# ==========================================================================
_TZ_CN = datetime.timezone(datetime.timedelta(hours=8))


def _parse_tencent_quote_time(raw_str):
    """Parse Tencent qt.gtimg.cn field[30] ('20261231161459' or '2026/12/31 11:59:59') -> (YYYY-MM-DD, utc_ms)."""
    s = str(raw_str or '').strip()
    if not s:
        return '', 0
    m = re.match(r'^(\d{4})[/-]?(\d{2})[/-]?(\d{2})\s*(\d{2}):?(\d{2}):?(\d{2})', s)
    if not m:
        return '', 0
    y, mo, d, hh, mm, ss = (int(x) for x in m.groups())
    try:
        dt = datetime.datetime(y, mo, d, hh, mm, ss, tzinfo=_TZ_CN)
        return f'{y:04d}-{mo:02d}-{d:02d}', int(dt.timestamp() * 1000)
    except Exception:
        return '', 0


def _parse_tencent_quote_line(market, sym, parts):
    if not parts or len(parts) < 38:
        return None
    try:
        last_p = float(parts[3] or 0)
    except Exception:
        last_p = 0.0
    try:
        prev_c = float(parts[4] or 0)
    except Exception:
        prev_c = 0.0
    try:
        open_p = float(parts[5] or 0)
    except Exception:
        open_p = 0.0
    if last_p <= 0:
        if prev_c > 0:
            last_p = prev_c
        else:
            return None
    if prev_c <= 0:
        prev_c = last_p
    try:
        chg_pct = float(parts[32]) if parts[32] not in ('', None) else ((last_p - prev_c) / prev_c * 100.0 if prev_c > 0 else 0.0)
    except Exception:
        chg_pct = ((last_p - prev_c) / prev_c * 100.0) if prev_c > 0 else 0.0
    try:
        hi = float(parts[33] or 0)
    except Exception:
        hi = 0.0
    try:
        lo = float(parts[34] or 0)
    except Exception:
        lo = 0.0
    if hi <= 0:
        hi = max(last_p, open_p) if open_p > 0 else last_p
    if lo <= 0:
        lo = min(last_p, open_p) if open_p > 0 else last_p
    try:
        vol_raw = float(parts[6] or 0)
    except Exception:
        vol_raw = 0.0
    try:
        amt_raw = float(parts[37] or 0)
    except Exception:
        amt_raw = 0.0

    # Turnover normalization: CN stocks/indices & HK indices report in 万元/万港元; HK stocks report in 港元
    if market == 'cn' or sym in HK_INDEX_YAHOO:
        quote_vol = amt_raw * 10_000.0
    else:
        quote_vol = amt_raw

    cn_name = (parts[1] or '').strip() or stock_display_name(market, sym)
    trade_date, trade_ts_ms = _parse_tencent_quote_time(parts[30] if len(parts) > 30 else '')
    return {
        'symbol': sym,
        'market': market,
        'lastPrice': last_p,
        'prevClose': prev_c,
        'openPrice': open_p,
        'priceChangePct': round(chg_pct, 2),
        'highPrice': hi,
        'lowPrice': lo,
        'quoteVolume': quote_vol,
        'shareVolume': vol_raw,
        'cnName': cn_name,
        'shortName': cn_name,
        'currency': 'HKD' if market == 'hk' else 'CNY',
        'exchangeName': 'HKEX' if market == 'hk' else ('SSE' if sym.startswith('SH') else ('BSE' if sym.startswith('BJ') else 'SZSE')),
        'tradeDate': trade_date,
        'tradeTsMs': trade_ts_ms,
        'marketState': 'LIVE',
    }


def fetch_tencent_quotes_batch(market, symbols):
    """Batch-fetch real-time quotes from Tencent Finance (qt.gtimg.cn) in ~150-200ms."""
    norm_syms = []
    seen = set()
    for s in (symbols or []):
        ns = normalize_stock_symbol(market, s)
        if ns and ns not in seen:
            seen.add(ns)
            norm_syms.append(ns)
    if not norm_syms:
        return {}

    now = time.time()
    out = {}
    missing = []
    with _cache_lock:
        for s in norm_syms:
            hit = _mem_cache.get(f'tc_quote_{market}_{s}')
            if hit and (now - hit[0]) < 3.0 and isinstance(hit[1], dict):
                out[s] = hit[1]
            else:
                missing.append(s)

    if not missing:
        return out

    tc_to_sym = {stock_to_tencent_code(market, s): s for s in missing}
    tc_codes = list(tc_to_sym.keys())
    chunk_size = 45
    for i in range(0, len(tc_codes), chunk_size):
        chunk = tc_codes[i:i + chunk_size]
        url = f'https://qt.gtimg.cn/q={",".join(chunk)}'
        try:
            _, raw = _upstream_pool.get(url, timeout=6)
            txt = raw.decode('gbk', errors='replace')
            for line in txt.splitlines():
                if '=' not in line or '~' not in line:
                    continue
                lhs, rhs = line.split('=', 1)
                tc_code = lhs.strip()
                if tc_code.startswith('v_'):
                    tc_code = tc_code[2:]
                sym = tc_to_sym.get(tc_code)
                if not sym:
                    continue
                body = rhs.strip().rstrip(';').strip('"')
                parts = body.split('~')
                parsed = _parse_tencent_quote_line(market, sym, parts)
                if parsed:
                    out[sym] = parsed
                    _mem_cache_put(f'tc_quote_{market}_{sym}', (time.time(), parsed))
        except Exception:
            pass
    return out


def fetch_stock_quote(market, symbol, prepost=False):
    sym = normalize_stock_symbol(market, symbol)
    if market == 'us':
        return fetch_us_quote(sym, prepost=prepost)
    qmap = fetch_tencent_quotes_batch(market, [sym])
    if sym in qmap:
        return qmap[sym]
    # Fallback to Yahoo if Tencent quote misses a rare symbol
    y_sym = stock_to_yahoo_ticker(market, sym)
    m = fetch_us_quote(y_sym, prepost=False)
    if m:
        m['symbol'] = sym
        m['market'] = market
        m['cnName'] = stock_display_name(market, sym) or m.get('shortName') or ''
    return m


def _parse_tencent_daily_payload(raw_bars):
    """Parse Tencent fqkline daily rows ([date, open, close, high, low, vol]) -> [[utc_day_ms, O, H, L, C, V]]."""
    out = []
    for row in (raw_bars or []):
        if not isinstance(row, list) or len(row) < 6:
            continue
        ds = str(row[0] or '').strip()
        m = re.match(r'^(\d{4})-(\d{2})-(\d{2})$', ds)
        if not m:
            continue
        try:
            o = float(row[1])
            c = float(row[2])
            h = float(row[3])
            l = float(row[4])
            v = float(row[5] or 0)
        except Exception:
            continue
        if o <= 0 or c <= 0 or h <= 0 or l <= 0:
            return None  # Signal negative/invalid additive-qfq values so caller falls back cleanly
        h = max(h, o, c, l)
        l = min(l, o, c)
        y, mo, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
        ts_ms = int(datetime.datetime(y, mo, d, tzinfo=datetime.timezone.utc).timestamp() * 1000)
        out.append([ts_ms, o, h, l, c, v])
    out.sort(key=lambda b: b[0])
    return out


def _fetch_tencent_daily_chunk(tc_code, start_date='', end_date='', count=2000):
    date_part = f'{start_date},{end_date}' if (start_date or end_date) else ','
    url = f'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param={urllib.parse.quote(tc_code)},day,{date_part},{int(count)},qfq'
    data = fetch_json(url, timeout=10)
    node = ((data or {}).get('data') or {}).get(tc_code) or {}
    qfq_raw = node.get('qfqday')
    if isinstance(qfq_raw, list) and qfq_raw:
        parsed = _parse_tencent_daily_payload(qfq_raw)
        if parsed:
            return parsed
    raw_day = node.get('day')
    if isinstance(raw_day, list) and raw_day:
        parsed = _parse_tencent_daily_payload(raw_day)
        if parsed:
            return parsed
    url_raw = f'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param={urllib.parse.quote(tc_code)},day,{date_part},{int(count)}'
    data2 = fetch_json(url_raw, timeout=10)
    node2 = ((data2 or {}).get('data') or {}).get(tc_code) or {}
    parsed2 = _parse_tencent_daily_payload(node2.get('day') or [])
    return parsed2 or []


def fetch_tencent_daily_bars(tc_code, count=2000):
    """Fetch up to ~4000 daily bars (~16y) from Tencent fqkline via 2-batch backfill (strictly positive)."""
    latest = _fetch_tencent_daily_chunk(tc_code, '', '', count=count)
    if not latest or len(latest) < 1500:
        return latest
    try:
        first_dt = datetime.datetime.fromtimestamp(latest[0][0] / 1000.0, datetime.timezone.utc)
        end_prev = (first_dt - datetime.timedelta(days=1)).strftime('%Y-%m-%d')
        older = _fetch_tencent_daily_chunk(tc_code, '2005-01-01', end_prev, count=2000)
        if older and is_compatible_backfill(older, latest, '1d'):
            return stitch_bars(older, latest)
    except Exception:
        pass
    return latest


def _parse_tencent_minute_payload(raw_bars, step_ms):
    """Parse Tencent mkline rows ([YYYYMMDDHHMM, open, close, high, low, vol]) -> [[open_utc_ms, O, H, L, C, V]]."""
    out = []
    for row in (raw_bars or []):
        if not isinstance(row, list) or len(row) < 6:
            continue
        ts_str = str(row[0] or '').strip()
        if len(ts_str) < 12 or not ts_str[:12].isdigit():
            continue
        try:
            y = int(ts_str[0:4])
            mo = int(ts_str[4:6])
            d = int(ts_str[6:8])
            hh = int(ts_str[8:10])
            mm = int(ts_str[10:12])
            close_dt = datetime.datetime(y, mo, d, hh, mm, tzinfo=_TZ_CN)
            open_ms = int(close_dt.timestamp() * 1000) - int(step_ms)
            o = float(row[1])
            c = float(row[2])
            h = float(row[3])
            l = float(row[4])
            v = float(row[5] or 0)
        except Exception:
            continue
        if o <= 0 or c <= 0 or h <= 0 or l <= 0:
            continue
        h = max(h, o, c, l)
        l = min(l, o, c)
        out.append([open_ms, o, h, l, c, v])
    out.sort(key=lambda b: b[0])
    return out


def fetch_tencent_minute_bars(tc_code, tf_code, count=800):
    """Fetch up to 800 clean zero-delay A-share intraday bars from Tencent mkline (max 800; >800 silently resets to 320)."""
    step_map = {'m1': 60_000, 'm5': 300_000, 'm15': 900_000, 'm30': 1_800_000, 'm60': 3_600_000}
    step_ms = step_map.get(tf_code, 3_600_000)
    req_cnt = max(40, min(800, int(count or 800)))
    url = f'https://ifzq.gtimg.cn/appstock/app/kline/mkline?param={urllib.parse.quote(tc_code)},{tf_code},,{req_cnt}'
    data = fetch_json(url, timeout=9)
    node = ((data or {}).get('data') or {}).get(tc_code) or {}
    return _parse_tencent_minute_payload(node.get(tf_code) or [], step_ms)


def _normalize_yahoo_cn_hourly(y_bars):
    """
    Normalize Yahoo raw A-share 60m bars (which emit 09:30/10:30/11:30/12:30/13:30/14:30/15:00)
    into exact standard 4-bars/day A-share 1h open timestamps (09:30, 10:30, 13:00, 14:00 UTC+8).
    """
    if not y_bars:
        return []
    buckets = {}
    order = []
    for b in y_bars:
        dt = datetime.datetime.fromtimestamp(b[0] / 1000.0, _TZ_CN)
        hh, mm = dt.hour, dt.minute
        if hh < 9 or hh > 15 or (hh == 15 and mm > 5):
            continue
        if hh == 9:
            slot_h, slot_m = 9, 30
        elif hh == 10 or (hh == 11 and mm <= 35):
            slot_h, slot_m = 10, 30
        elif hh == 12 or (hh == 13 and mm < 30):
            slot_h, slot_m = 13, 0
        else:
            slot_h, slot_m = 14, 0
        slot_dt = datetime.datetime(dt.year, dt.month, dt.day, slot_h, slot_m, tzinfo=_TZ_CN)
        slot_ms = int(slot_dt.timestamp() * 1000)
        if slot_ms not in buckets:
            order.append(slot_ms)
            buckets[slot_ms] = [slot_ms, b[1], b[2], b[3], b[4], b[5]]
        else:
            cur = buckets[slot_ms]
            cur[2] = max(cur[2], b[2])
            cur[3] = min(cur[3], b[3])
            cur[4] = b[4]
            cur[5] += b[5]
    order.sort()
    return [buckets[k] for k in order]


def _filter_yahoo_cn_minutes(y_bars):
    """Keep only valid A-share session bar-open timestamps ([09:30, 11:30) and [13:00, 15:00) UTC+8)."""
    if not y_bars:
        return []
    out = []
    for b in y_bars:
        dt = datetime.datetime.fromtimestamp(b[0] / 1000.0, _TZ_CN)
        hm = dt.hour * 60 + dt.minute
        if (570 <= hm < 690) or (780 <= hm < 900):
            out.append(b)
    return out


def _align_cn_backfill_volume(older_bars, primary_bars):
    """Align Yahoo A-share volume (股 = shares) to Tencent A-share volume (手 = 100 shares) across stitch seam."""
    if not older_bars or not primary_bars:
        return older_bars
    cutoff = primary_bars[0][0]
    old_vols = sorted(b[5] for b in older_bars if b[0] < cutoff and b[5] > 0)[-40:]
    new_vols = sorted(b[5] for b in primary_bars[:40] if b[5] > 0)
    if not old_vols or not new_vols:
        return older_bars
    med_old = old_vols[len(old_vols) // 2]
    med_new = new_vols[len(new_vols) // 2]
    if med_new <= 0:
        return older_bars
    ratio = med_old / med_new
    if 20.0 <= ratio <= 500.0:
        return [[b[0], b[1], b[2], b[3], b[4], round(b[5] / 100.0, 2)] for b in older_bars]
    return older_bars


def _normalize_yahoo_hk_hourly(y_bars):
    """
    Normalize Yahoo HKEX 60m bars:
    - Real HKEX sessions: Morning 09:30-12:00 (09:30, 10:30, 11:30), Afternoon 13:00-16:00 (13:00, 13:30, 14:30, 15:30).
    - Folds half-day closing-auction bar (e.g. 12:06 on NYE) into 11:30 instead of showing an orphan lunch candle.
    - Relabels Yahoo's mislabeled 12:30 afternoon-open bar to 13:00 (actual HKEX afternoon open).
    """
    if not y_bars:
        return []
    buckets = {}
    order = []
    for b in y_bars:
        dt = datetime.datetime.fromtimestamp(b[0] / 1000.0, _TZ_CN)
        hh, mm = dt.hour, dt.minute
        if hh < 9 or hh > 16 or (hh == 16 and mm > 10):
            continue
        if hh == 12 and mm < 20:
            slot_dt = datetime.datetime(dt.year, dt.month, dt.day, 11, 30, tzinfo=_TZ_CN)
        elif hh == 12 and mm >= 20:
            slot_dt = datetime.datetime(dt.year, dt.month, dt.day, 13, 0, tzinfo=_TZ_CN)
        elif hh == 16:
            slot_dt = datetime.datetime(dt.year, dt.month, dt.day, 15, 30, tzinfo=_TZ_CN)
        else:
            slot_dt = dt
        slot_ms = int(slot_dt.timestamp() * 1000)
        if slot_ms not in buckets:
            order.append(slot_ms)
            buckets[slot_ms] = [slot_ms, b[1], b[2], b[3], b[4], b[5]]
        else:
            cur = buckets[slot_ms]
            cur[2] = max(cur[2], b[2])
            cur[3] = min(cur[3], b[3])
            cur[4] = b[4]
            cur[5] += b[5]
    order.sort()
    return [buckets[k] for k in order]


def _filter_yahoo_hk_minutes(y_bars):
    """Keep valid HKEX minute bars ([09:30, 12:00) and [13:00, 16:00)), folding 12:00/12:06 or 16:00/16:05 closing auction ticks."""
    if not y_bars:
        return []
    out = []
    for b in y_bars:
        dt = datetime.datetime.fromtimestamp(b[0] / 1000.0, _TZ_CN)
        hm = dt.hour * 60 + dt.minute
        if (570 <= hm < 720) or (780 <= hm < 960):
            out.append(list(b))
        elif (720 <= hm <= 730 or 960 <= hm <= 970) and out:
            prev = out[-1]
            prev_dt = datetime.datetime.fromtimestamp(prev[0] / 1000.0, _TZ_CN)
            if (prev_dt.year, prev_dt.month, prev_dt.day) == (dt.year, dt.month, dt.day):
                prev[2] = max(prev[2], b[2])
                prev[3] = min(prev[3], b[3])
                prev[4] = b[4]
                prev[5] += b[5]
    return out


def _resample_hk_session_bars(h_bars, interval):
    """Resample HKEX 1h bars into clean AM (09:30) / PM (13:00) session bars for 2h/4h."""
    if not h_bars:
        return []
    if interval in ('2h', '4h'):
        buckets = {}
        order = []
        for b in h_bars:
            dt = datetime.datetime.fromtimestamp(b[0] / 1000.0, _TZ_CN)
            is_pm = dt.hour >= 12
            key = (dt.year, dt.month, dt.day, 1 if is_pm else 0)
            if key not in buckets:
                order.append(key)
                buckets[key] = [b[0], b[1], b[2], b[3], b[4], b[5]]
            else:
                cur = buckets[key]
                cur[2] = max(cur[2], b[2])
                cur[3] = min(cur[3], b[3])
                cur[4] = b[4]
                cur[5] += b[5]
        return [buckets[k] for k in order]
    return resample_intraday(h_bars, INTERVAL_MS.get(interval, 14_400_000))


def _fetch_yahoo_qfq_ratio_map(y_sym, safe_sym):
    """
    Build { 'YYYY-MM-DD': adjclose/close } proportional dividend adjustment map for HK/CN intraday charts.
    Cached 12h in RAM & disk (~40ms cold); returns {} for indices (no dividends).
    """
    cache_key = f'qfq_ratio_5y_{safe_sym}'
    mem_key = f'mem_{cache_key}'
    now = time.time()
    with _cache_lock:
        mc = _mem_cache.get(mem_key)
        if mc and (now - mc[0]) < 43200 and isinstance(mc[1], dict):
            return mc[1]
    disk = load_disk_cache(cache_key, 43200)
    if isinstance(disk, dict):
        _mem_cache_put(mem_key, (now, disk))
        return disk
    ratios = {}
    try:
        q_ysym = urllib.parse.quote(y_sym)
        data = fetch_json(f'https://query1.finance.yahoo.com/v8/finance/chart/{q_ysym}?interval=1d&range=5y', timeout=8)
        res = (data.get('chart', {}).get('result') or [None])[0]
        if res:
            ts = res.get('timestamp') or []
            closes = ((res.get('indicators', {}).get('quote') or [{}])[0].get('close')) or []
            adjs = ((res.get('indicators', {}).get('adjclose') or [{}])[0].get('adjclose')) or []
            for i in range(min(len(ts), len(closes), len(adjs))):
                c = closes[i]
                a = adjs[i]
                if c is None or a is None or float(c) <= 0 or float(a) <= 0:
                    continue
                r = float(a) / float(c)
                if 0.05 <= r <= 10.0 and abs(r - 1.0) > 1e-4:
                    d_str = datetime.datetime.fromtimestamp(int(ts[i]), _TZ_CN).strftime('%Y-%m-%d')
                    ratios[d_str] = round(r, 6)
    except Exception:
        return {}
    save_disk_cache(cache_key, ratios)
    _mem_cache_put(mem_key, (now, ratios))
    return ratios


def _apply_qfq_factors_to_intraday(bars, ratio_map):
    """Apply daily proportional dividend factors to HK/CN intraday bars to eliminate fake ex-dividend cliffs."""
    if not bars or not ratio_map:
        return bars
    out = []
    for b in bars:
        d_str = datetime.datetime.fromtimestamp(b[0] / 1000.0, _TZ_CN).strftime('%Y-%m-%d')
        r = ratio_map.get(d_str)
        if r and abs(r - 1.0) > 1e-4:
            o = b[1] * r
            h = b[2] * r
            l = b[3] * r
            c = b[4] * r
            h = max(h, o, c, l)
            l = min(l, o, c)
            nd = 6 if c < 1 else 4
            out.append([b[0], round(o, nd), round(h, nd), round(l, nd), round(c, nd), b[5]])
        else:
            out.append(b)
    return out


def _resample_cn_session_bars(h_bars, interval):
    """Resample clean 4-bars/day A-share 1h bars into 2h/4h (AM/PM sessions) or 6h/12h."""
    if not h_bars:
        return []
    if interval in ('2h', '4h'):
        buckets = {}
        order = []
        for b in h_bars:
            dt = datetime.datetime.fromtimestamp(b[0] / 1000.0, _TZ_CN)
            is_pm = dt.hour >= 12
            key = (dt.year, dt.month, dt.day, 1 if is_pm else 0)
            if key not in buckets:
                order.append(key)
                buckets[key] = [b[0], b[1], b[2], b[3], b[4], b[5]]
            else:
                cur = buckets[key]
                cur[2] = max(cur[2], b[2])
                cur[3] = min(cur[3], b[3])
                cur[4] = b[4]
                cur[5] += b[5]
        return [buckets[k] for k in order]
    return resample_intraday(h_bars, INTERVAL_MS.get(interval, 14_400_000))


def _overlay_tencent_quote_on_daily(bars, quote):
    """Overlay live Tencent quote onto daily bars so the active trading day has zero delay."""
    if not quote or not quote.get('lastPrice') or quote['lastPrice'] <= 0:
        return bars
    td = quote.get('tradeDate') or ''
    m = re.match(r'^(\d{4})-(\d{2})-(\d{2})$', td)
    if not m:
        return bars
    y, mo, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
    q_day_ms = int(datetime.datetime(y, mo, d, tzinfo=datetime.timezone.utc).timestamp() * 1000)
    lp = float(quote['lastPrice'])
    op = float(quote.get('openPrice') or lp)
    hi = float(quote.get('highPrice') or lp)
    lo = float(quote.get('lowPrice') or lp)
    vol = float(quote.get('shareVolume') or 0)
    out = [list(b) for b in (bars or [])]
    if out and out[-1][0] == q_day_ms:
        cur = out[-1]
        cur[4] = lp
        cur[2] = max(cur[2], hi, cur[1], lp)
        if lo > 0:
            cur[3] = min(cur[3], lo, cur[1], lp)
        else:
            cur[3] = min(cur[3], cur[1], lp)
        if vol > cur[5]:
            cur[5] = vol
    elif not out or q_day_ms > out[-1][0]:
        if op <= 0:
            op = lp
        bh = max(op, lp, hi if hi > 0 else lp)
        bl = min(op, lp, lo if lo > 0 else lp)
        out.append([q_day_ms, op, bh, bl, lp, vol])
    return out


def _overlay_tencent_quote_on_intraday(bars, quote, interval):
    if not bars or not quote or not quote.get('lastPrice') or quote['lastPrice'] <= 0:
        return bars
    q_ts = int(quote.get('tradeTsMs') or 0)
    if q_ts <= 0:
        return bars
    step_ms = INTERVAL_MS.get(interval, 3_600_000)
    last_b = bars[-1]
    if last_b[0] <= q_ts <= last_b[0] + step_ms + 600_000:
        lp = float(quote['lastPrice'])
        out = [list(b) for b in bars]
        out[-1][4] = lp
        out[-1][2] = max(out[-1][2], lp)
        out[-1][3] = min(out[-1][3], lp)
        return out
    return bars


def fetch_hk_cn_history(market, symbol, interval):
    """
    Hybrid high-accuracy HK & China A-Share K-line builder:
    - 1d/3d/1w/1M: Yahoo proportional qfq (10-25y, strictly positive) with auto-fallback to Tencent 2000-bar daily
      for indices lacking Yahoo daily history (SH000300, SZ399006, SH000688, HSTECH, HSCEI) + Tencent live overlay.
    - CN intraday: Tencent mkline (800 exact zero-phantom zero-delay A-share bars) with Yahoo fallback.
    - HK intraday: Yahoo intraday (up to 5,083 60m bars, flat-close filtered) + Tencent live overlay.
    """
    sym = normalize_stock_symbol(market, symbol)
    y_sym = stock_to_yahoo_ticker(market, sym)
    tc_code = stock_to_tencent_code(market, sym)
    q_ysym = urllib.parse.quote(y_sym)
    safe_sym = f'{market}_{sym}'.replace('^', 'IDX_').replace('/', '_').replace('.', '_')
    now = int(time.time())
    mkt_cn = '港股' if market == 'hk' else 'A股'

    # Fetch live Tencent quote concurrently so meta & active bar have zero extra RTT
    quote_box = {}

    def _load_q():
        try:
            qmap = fetch_tencent_quotes_batch(market, [sym])
            if sym in qmap:
                quote_box['q'] = qmap[sym]
        except Exception:
            pass

    q_thread = threading.Thread(target=_load_q, daemon=True)
    q_thread.start()

    # For HK/CN intraday timeframes, also load proportional dividend qfq ratios concurrently (0ms extra RTT!)
    qfq_box = {}
    qfq_thread = None
    if interval not in ('1d', '3d', '1w', '1M'):
        def _load_qfq_map():
            try:
                qfq_box['m'] = _fetch_yahoo_qfq_ratio_map(y_sym, safe_sym)
            except Exception:
                pass
        qfq_thread = threading.Thread(target=_load_qfq_map, daemon=True)
        qfq_thread.start()

    bars = []
    y_meta = {}
    src = f'{mkt_cn}行情'

    if interval in ('1d', '3d', '1w', '1M'):
        cache_key = f'stk_1d_qfq_{safe_sym}'
        daily_bars = []
        try:
            daily_bars, y_meta = _get_us_base_with_tail(
                cache_key,
                f'https://query1.finance.yahoo.com/v8/finance/chart/{q_ysym}?interval=1d&period1=0&period2={now}',
                f'https://query1.finance.yahoo.com/v8/finance/chart/{q_ysym}?interval=1d&range=5d',
                normalize_day=True,
                base_ttl_sec=43200,
                fresh_ttl_sec=60,
                adjust_qfq=True,
            )
        except Exception:
            daily_bars = []

        if len(daily_bars) >= 30:
            src = f'Yahoo {mkt_cn}等比前复权全历史'
        else:
            # Indices Yahoo only keeps 1 daily bar for (SH000300, SZ399006, SH000688, HSTECH, HSCEI)
            tc_cache_key = f'tc_1d_deep_{safe_sym}'
            tc_bars = load_disk_cache(tc_cache_key, 43200)
            if not (isinstance(tc_bars, list) and len(tc_bars) >= 20):
                try:
                    tc_bars = fetch_tencent_daily_bars(tc_code, count=2000)
                    if tc_bars:
                        save_disk_cache(tc_cache_key, tc_bars)
                except Exception:
                    tc_bars = []
            if tc_bars:
                daily_bars = tc_bars
                src = f'腾讯 {mkt_cn}全历史日线'

        q_thread.join(timeout=3.0)
        q_meta = quote_box.get('q')
        if daily_bars and q_meta:
            daily_bars = _overlay_tencent_quote_on_daily(daily_bars, q_meta)
        bars = resample_bars(daily_bars, interval)

    elif market == 'cn':
        # A-shares intraday: stitch Yahoo deep history (3y 60m / 60d 5m-15m, normalized to exact A-share sessions)
        # behind Tencent mkline's real-time 800-bar tail in parallel -> ~2,900 1h / ~1,450 4h / ~2,880 5m bars!
        tf_map = {
            '1m': 'm1', '3m': 'm1',
            '5m': 'm5', '15m': 'm15', '30m': 'm30',
            '1h': 'm60', '2h': 'm60', '4h': 'm60', '6h': 'm60', '12h': 'm60',
        }
        tc_tf = tf_map.get(interval, 'm60')
        want_yh_backfill = interval in ('5m', '15m', '1h', '2h', '4h', '6h', '12h')
        yh_box = {}

        def _load_yh_cn_backfill():
            try:
                if interval in ('1h', '2h', '4h', '6h', '12h'):
                    y_raw, ym = _get_us_base_with_tail(
                        f'cn_yh_1h_730d_{safe_sym}',
                        f'https://query1.finance.yahoo.com/v8/finance/chart/{q_ysym}?interval=60m&range=730d',
                        f'https://query1.finance.yahoo.com/v8/finance/chart/{q_ysym}?interval=60m&range=5d',
                        normalize_day=False,
                        base_ttl_sec=43200,
                        fresh_ttl_sec=3600,
                        drop_flat_close=True,
                    )
                    yh_box['bars'] = _normalize_yahoo_cn_hourly(y_raw)
                    yh_box['meta'] = ym
                else:
                    y_raw, ym = _get_us_base_with_tail(
                        f'cn_yh_{interval}_60d_{safe_sym}',
                        f'https://query1.finance.yahoo.com/v8/finance/chart/{q_ysym}?interval={interval}&range=60d',
                        f'https://query1.finance.yahoo.com/v8/finance/chart/{q_ysym}?interval={interval}&range=5d',
                        normalize_day=False,
                        base_ttl_sec=21600,
                        fresh_ttl_sec=1800,
                        drop_flat_close=True,
                    )
                    yh_box['bars'] = _filter_yahoo_cn_minutes(y_raw)
                    yh_box['meta'] = ym
            except Exception:
                pass

        yh_thread = None
        if want_yh_backfill:
            yh_thread = threading.Thread(target=_load_yh_cn_backfill, daemon=True)
            yh_thread.start()

        try:
            raw_m = fetch_tencent_minute_bars(tc_code, tc_tf, count=800)
        except Exception:
            raw_m = []

        if yh_thread is not None:
            yh_thread.join(timeout=4.0)
        yh_back = yh_box.get('bars') or []
        if yh_box.get('meta'):
            y_meta = yh_box['meta']

        if raw_m:
            stitched_m = raw_m
            stitched_tag = ''
            if yh_back:
                yh_iv = '1h' if interval in ('1h', '2h', '4h', '6h', '12h') else interval
                if is_compatible_backfill(yh_back, raw_m, yh_iv):
                    yh_aligned = _align_cn_backfill_volume(yh_back, raw_m)
                    stitched_m = stitch_bars(yh_aligned, raw_m)
                    stitched_tag = 'Yahoo 3年拼接+' if yh_iv == '1h' else 'Yahoo 60日拼接+'
            if interval == '3m':
                bars = resample_intraday(stitched_m, 180_000)
            elif interval in ('2h', '4h', '6h', '12h'):
                bars = _resample_cn_session_bars(stitched_m, interval)
            else:
                bars = stitched_m
            src = f'{stitched_tag}腾讯 A股实时({tc_tf})'
        elif yh_back:
            bars = _resample_cn_session_bars(yh_back, interval) if interval in ('2h', '4h', '6h', '12h') else yh_back
            src = 'Yahoo A股历史'
        else:
            # Fallback to Yahoo if Tencent mkline unavailable for a ticker (e.g. 1m/3m/30m)
            y_iv = '60m' if interval in ('1h', '2h', '4h', '6h', '12h') else ('1m' if interval in ('1m', '3m') else interval)
            y_rng = '730d' if y_iv == '60m' else ('7d' if y_iv == '1m' else '60d')
            data = fetch_json(f'https://query1.finance.yahoo.com/v8/finance/chart/{q_ysym}?interval={y_iv}&range={y_rng}', timeout=12)
            res = data['chart']['result'][0]
            y_bars = parse_yahoo_chart_result(res, normalize_day=False, drop_flat_close=True)
            y_meta = extract_us_meta(res, None)
            if y_iv == '60m':
                y_bars = _normalize_yahoo_cn_hourly(y_bars)
            elif y_iv in ('5m', '15m', '30m'):
                y_bars = _filter_yahoo_cn_minutes(y_bars)
            bars = _resample_cn_session_bars(y_bars, interval) if interval in ('2h', '4h', '6h', '12h') else (y_bars if interval in ('1m', '5m', '15m', '30m', '1h') else resample_intraday(y_bars, INTERVAL_MS[interval]))
            src = 'Yahoo A股分钟线'

        if qfq_thread is not None:
            qfq_thread.join(timeout=2.5)
        if bars and qfq_box.get('m'):
            bars = _apply_qfq_factors_to_intraday(bars, qfq_box['m'])

        q_thread.join(timeout=2.5)
        q_meta = quote_box.get('q')
        if bars and q_meta:
            bars = _overlay_tencent_quote_on_intraday(bars, q_meta, interval)

    else:
        # HK intraday: Yahoo gives ~5,060 60m bars (3y) / ~1,350 15m bars / ~3,940 5m bars + HKEX session cleanup + qfq!
        if interval in ('1h', '2h', '4h', '6h', '12h'):
            cache_key = f'stk_1h_730d_{safe_sym}'
            h_raw, y_meta = _get_us_base_with_tail(
                cache_key,
                f'https://query1.finance.yahoo.com/v8/finance/chart/{q_ysym}?interval=60m&range=730d',
                f'https://query1.finance.yahoo.com/v8/finance/chart/{q_ysym}?interval=60m&range=5d',
                normalize_day=False,
                base_ttl_sec=43200,
                fresh_ttl_sec=35,
                drop_flat_close=True,
            )
            h_bars = _normalize_yahoo_hk_hourly(h_raw)
            bars = h_bars if interval == '1h' else _resample_hk_session_bars(h_bars, interval)
            src = 'Yahoo 港股等比前复权(3年小时线)'
        elif interval in ('5m', '15m', '30m'):
            cache_key = f'stk_{interval}_60d_{safe_sym}'
            m_raw, y_meta = _get_us_base_with_tail(
                cache_key,
                f'https://query1.finance.yahoo.com/v8/finance/chart/{q_ysym}?interval={interval}&range=60d',
                f'https://query1.finance.yahoo.com/v8/finance/chart/{q_ysym}?interval={interval}&range=5d',
                normalize_day=False,
                base_ttl_sec=21600,
                fresh_ttl_sec=20,
                drop_flat_close=True,
            )
            bars = _filter_yahoo_hk_minutes(m_raw)
            src = 'Yahoo 港股(60日分钟线)'
        else:
            data = fetch_json(f'https://query1.finance.yahoo.com/v8/finance/chart/{q_ysym}?interval=1m&range=7d', timeout=12)
            res = data['chart']['result'][0]
            m_bars = _filter_yahoo_hk_minutes(parse_yahoo_chart_result(res, normalize_day=False, drop_flat_close=True))
            y_meta = extract_us_meta(res, None)
            bars = m_bars if interval == '1m' else resample_intraday(m_bars, 180_000)
            src = 'Yahoo 港股(7日1分钟线)'

        if qfq_thread is not None:
            qfq_thread.join(timeout=2.5)
        if bars and qfq_box.get('m'):
            bars = _apply_qfq_factors_to_intraday(bars, qfq_box['m'])

        q_thread.join(timeout=2.5)
        q_meta = quote_box.get('q')
        if bars and q_meta:
            bars = _overlay_tencent_quote_on_intraday(bars, q_meta, interval)

    meta = quote_box.get('q') or y_meta or {}
    if meta and not meta.get('cnName'):
        meta['cnName'] = stock_display_name(market, sym) or meta.get('shortName') or ''
    if meta and not meta.get('currency'):
        meta['currency'] = 'HKD' if market == 'hk' else 'CNY'

    return {
        'symbol': sym,
        'market': market,
        'interval': interval,
        'prepost': False,
        'sources': [src],
        'count': len(bars),
        'candles': bars,
        'meta': meta,
    }


def fetch_hk_cn_fast_tail(market, symbol, interval, limit=300, since_ms=None):
    """Fast first-paint or tiny incremental delta fetch for HK & A-shares."""
    sym = normalize_stock_symbol(market, symbol)
    req_limit = max(60, min(1500, int(limit or 300)))
    full = fetch_hk_cn_history(market, sym, interval)
    all_bars = full.get('candles') or []

    if since_ms is not None:
        cutoff = int(since_ms) - INTERVAL_MS.get(interval, 3_600_000)
        delta = [b for b in all_bars if b[0] >= cutoff]
        return {
            'symbol': sym,
            'market': market,
            'interval': interval,
            'incremental': True,
            'sources': full.get('sources') or [],
            'count': len(delta),
            'candles': delta,
            'meta': full.get('meta') or {},
        }

    sliced = all_bars[-req_limit:] if len(all_bars) > req_limit else all_bars
    return {
        'symbol': sym,
        'market': market,
        'interval': interval,
        'partial': len(all_bars) > len(sliced),
        'totalCount': len(all_bars),
        'sources': full.get('sources') or [],
        'count': len(sliced),
        'candles': sliced,
        'meta': full.get('meta') or {},
    }


_stock_catalog_refreshing = {'hk': False, 'cn': False}


def _refresh_hk_cn_catalog_sync(market):
    mkt = 'hk' if market == 'hk' else 'cn'
    curated = HK_CURATED if mkt == 'hk' else CN_CURATED
    cache_key = f'{mkt}_catalog_v1'
    cur_code = 'HKD' if mkt == 'hk' else 'CNY'
    ctype = 'HK_STOCK' if mkt == 'hk' else 'CN_STOCK'
    try:
        syms = [s for s, _, _ in curated]
        qmap = fetch_tencent_quotes_batch(mkt, syms)
        result = []
        for sym, cn, cat in curated:
            q = qmap.get(sym) or {}
            lp = float(q.get('lastPrice') or 0)
            result.append({
                'symbol': sym,
                'baseAsset': sym,
                'quoteAsset': cur_code,
                'cnName': q.get('cnName') or cn,
                'category': cat,
                'contractType': ctype,
                'isTradFi': True,
                'lastPrice': lp,
                'priceChangePct': float(q.get('priceChangePct') or 0),
                'quoteVolume': float(q.get('quoteVolume') or 0),
                'highPrice': float(q.get('highPrice') or 0),
                'lowPrice': float(q.get('lowPrice') or 0),
                'tickSize': 0.001 if (lp > 0 and lp < 10) else 0.01,
            })
        if result:
            raw_b, gz_b = _encode_catalog_bytes(result)
            with _cache_lock:
                _mem_cache[cache_key] = (time.time(), result)
                _catalog_bytes_cache[cache_key] = (id(result), raw_b, gz_b)
            save_disk_cache(cache_key, result)
        return result
    finally:
        _stock_catalog_refreshing[mkt] = False


def build_hk_cn_catalog(market):
    mkt = 'hk' if market == 'hk' else 'cn'
    curated = HK_CURATED if mkt == 'hk' else CN_CURATED
    cache_key = f'{mkt}_catalog_v1'
    cur_code = 'HKD' if mkt == 'hk' else 'CNY'
    ctype = 'HK_STOCK' if mkt == 'hk' else 'CN_STOCK'
    with _cache_lock:
        cached = _mem_cache.get(cache_key)
        if cached:
            age = time.time() - cached[0]
            if age < 45:
                return cached[1]
            if not _stock_catalog_refreshing[mkt]:
                _stock_catalog_refreshing[mkt] = True
                threading.Thread(target=_refresh_hk_cn_catalog_sync, args=(mkt,), daemon=True).start()
            return cached[1]

    disk = load_disk_cache(cache_key, 86400)
    if isinstance(disk, list) and disk:
        with _cache_lock:
            _mem_cache[cache_key] = (time.time() - 46, disk)
        if not _stock_catalog_refreshing[mkt]:
            _stock_catalog_refreshing[mkt] = True
            threading.Thread(target=_refresh_hk_cn_catalog_sync, args=(mkt,), daemon=True).start()
        return disk

    # Single batch Tencent call only takes ~200ms -> fetch synchronously on first cold open!
    _stock_catalog_refreshing[mkt] = True
    try:
        res = _refresh_hk_cn_catalog_sync(mkt)
        if res:
            return res
    except Exception:
        _stock_catalog_refreshing[mkt] = False

    return [
        {
            'symbol': sym,
            'baseAsset': sym,
            'quoteAsset': cur_code,
            'cnName': cn,
            'category': cat,
            'contractType': ctype,
            'isTradFi': True,
            'lastPrice': 0,
            'priceChangePct': 0,
            'quoteVolume': 0,
            'highPrice': 0,
            'lowPrice': 0,
            'tickSize': 0.01,
        }
        for sym, cn, cat in curated
    ]


def _decode_unicode_escapes(text):
    if '\\u' not in text:
        return text
    return re.sub(r'\\u([0-9a-fA-F]{4})', lambda m: chr(int(m.group(1), 16)), text)


def search_hk_cn_symbols(market, query):
    """Search full HKEX or China A-share market (by Chinese name, pinyin, or code) via Tencent smartbox + live prices."""
    mkt = 'hk' if market == 'hk' else 'cn'
    q = (query or '').strip()
    if not q:
        return []
    url = f'https://smartbox.gtimg.cn/s3/?v=2&q={urllib.parse.quote(q)}&t=all'
    _, raw = _upstream_pool.get(url, timeout=6)
    txt = raw.decode('utf-8', errors='replace')
    m = re.search(r'"([^"]*)"', txt)
    payload = m.group(1) if m else ''
    if not payload or payload == 'N':
        return []

    is_exact_code_query = q.upper().replace('SH', '').replace('SZ', '').replace('BJ', '').replace('HK', '').replace('.HK', '').isdigit()
    out = []
    seen = set()
    for row in payload.split('^'):
        parts = row.split('~')
        if len(parts) < 5:
            continue
        pfx = parts[0].strip().lower()
        code = parts[1].strip().upper()
        cn_name = _decode_unicode_escapes(parts[2].strip())
        sec_type = parts[4].strip().upper()

        if mkt == 'hk':
            if pfx != 'hk':
                continue
            # Filter out HK derivative warrants / CBBCs unless user typed the exact numeric code
            if not is_exact_code_query and any(tok in sec_type for tok in ('WL', 'NX', 'QZ', 'WO', 'CBBC')):
                continue
            if not is_exact_code_query and code.isdigit() and len(code) == 5:
                num = int(code)
                if (10000 <= num <= 29999) or (50000 <= num <= 69999):
                    continue
            sym = normalize_stock_symbol('hk', code)
            cat_label = '指数' if 'ZS' in sec_type else ('ETF' if 'ETF' in sec_type or 'JJ' in sec_type else '港股')
        else:
            if pfx not in ('sh', 'sz', 'bj'):
                continue
            if any(tok in sec_type for tok in ('ZQ', 'HG', 'QZ')):
                continue
            sym = f'{pfx.upper()}{code}'
            cat_label = '指数' if 'ZS' in sec_type else ('ETF' if 'ETF' in sec_type or 'LOF' in sec_type or 'FJ' in sec_type else 'A股')

        if not sym or sym in seen:
            continue
        seen.add(sym)
        out.append({
            'symbol': sym,
            'baseAsset': sym,
            'quoteAsset': 'HKD' if mkt == 'hk' else 'CNY',
            'cnName': cn_name,
            'category': cat_label,
            'contractType': 'HK_STOCK' if mkt == 'hk' else 'CN_STOCK',
            'isTradFi': True,
            'lastPrice': 0,
            'priceChangePct': 0,
            'quoteVolume': 0,
            'highPrice': 0,
            'lowPrice': 0,
            'tickSize': 0.01,
        })
        if len(out) >= 20:
            break

    if out:
        try:
            qmap = fetch_tencent_quotes_batch(mkt, [it['symbol'] for it in out[:15]])
            for it in out:
                q_info = qmap.get(it['symbol'])
                if q_info:
                    it['lastPrice'] = q_info['lastPrice']
                    it['priceChangePct'] = q_info['priceChangePct']
                    it['quoteVolume'] = q_info['quoteVolume']
                    it['highPrice'] = q_info['highPrice']
                    it['lowPrice'] = q_info['lowPrice']
                    if q_info.get('cnName'):
                        it['cnName'] = q_info['cnName']
                    if q_info['lastPrice'] > 0 and q_info['lastPrice'] < 10:
                        it['tickSize'] = 0.001
        except Exception:
            pass
    return out


_us_catalog_refreshing = False
_crypto_catalog_refreshing = {'futures': False, 'spot': False}
_crypto_exchange_info_cache = {}
_catalog_bytes_cache = {}


def _encode_catalog_bytes(items):
    raw = json.dumps({'items': items}, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    gz = gzip.compress(raw, compresslevel=3) if len(raw) > 1024 else None
    return raw, gz


def _store_catalog_bytes(cache_key, items):
    raw, gz = _encode_catalog_bytes(items)
    with _cache_lock:
        _catalog_bytes_cache[cache_key] = (id(items), raw, gz)
    return raw, gz


def _get_catalog_bytes(cache_key, items):
    obj_id = id(items)
    with _cache_lock:
        cached = _catalog_bytes_cache.get(cache_key)
        if cached and cached[0] == obj_id:
            return cached[1], cached[2]
    return _store_catalog_bytes(cache_key, items)


def _fetch_crypto_exchange_meta(market, force=False):
    """Fetch & compact active USDT trading pairs metadata (cached 10m in RAM)."""
    now = time.time()
    cached = _crypto_exchange_info_cache.get(market)
    if not force and cached and (now - cached[0]) < 600 and cached[1]:
        return cached[1]
    prefix = '/api/binance/futures/' if market == 'futures' else '/api/binance/spot/'
    info_path = 'fapi/v1/exchangeInfo' if market == 'futures' else 'api/v3/exchangeInfo'
    bases = ALLOWED_PREFIXES[prefix]
    info_res = fetch_json([b + info_path for b in bases], timeout=12)
    meta_list = []
    for s in (info_res.get('symbols') or []):
        if s.get('status') != 'TRADING' or s.get('quoteAsset') != 'USDT':
            continue
        ct = s.get('contractType') or ('PERPETUAL' if market == 'futures' else 'SPOT')
        if market == 'futures' and ct not in ('PERPETUAL', 'TRADIFI_PERPETUAL'):
            continue
        sym = s.get('symbol') or ''
        if not sym:
            continue
        tick_size = None
        for f in (s.get('filters') or []):
            if f.get('filterType') == 'PRICE_FILTER' and f.get('tickSize'):
                try:
                    tick_size = float(f['tickSize'])
                except Exception:
                    tick_size = None
                break
        meta_list.append({
            'symbol': sym,
            'baseAsset': s.get('baseAsset') or sym.replace('USDT', ''),
            'quoteAsset': 'USDT',
            'contractType': ct,
            'isTradFi': (ct == 'TRADIFI_PERPETUAL' or sym in ('XAUTUSDT', 'PAXGUSDT')),
            'tickSize': tick_size,
        })
    if meta_list:
        _crypto_exchange_info_cache[market] = (now, meta_list)
    return meta_list


def _refresh_crypto_catalog_sync(market):
    mkt = 'spot' if market == 'spot' else 'futures'
    cache_key = f'crypto_catalog_{mkt}_v1'
    try:
        prefix = '/api/binance/futures/' if mkt == 'futures' else '/api/binance/spot/'
        ticker_path = 'fapi/v1/ticker/24hr' if mkt == 'futures' else 'api/v3/ticker/24hr'
        bases = ALLOWED_PREFIXES[prefix]

        meta_box = {}
        ticker_box = {}

        def load_meta():
            try:
                meta_box['v'] = _fetch_crypto_exchange_meta(mkt, force=False)
            except Exception as e:
                meta_box['err'] = e

        def load_tickers():
            try:
                ticker_box['v'] = fetch_json([b + ticker_path for b in bases], timeout=12)
            except Exception as e:
                ticker_box['err'] = e

        t1 = threading.Thread(target=load_meta)
        t2 = threading.Thread(target=load_tickers)
        t1.start()
        t2.start()
        t1.join(timeout=14)
        t2.join(timeout=14)

        meta_list = meta_box.get('v') or []
        tickers = ticker_box.get('v') or []
        if not meta_list or not isinstance(tickers, list):
            raise RuntimeError(str(meta_box.get('err') or ticker_box.get('err') or 'empty catalog response'))

        ticker_map = {t.get('symbol'): t for t in tickers if isinstance(t, dict) and t.get('symbol')}
        items = []
        for m in meta_list:
            t = ticker_map.get(m['symbol'])
            if not t:
                continue
            try:
                last_p = float(t.get('lastPrice') or 0)
                chg = float(t.get('priceChangePercent') or 0)
                qvol = float(t.get('quoteVolume') or 0)
                hi = float(t.get('highPrice') or 0)
                lo = float(t.get('lowPrice') or 0)
            except Exception:
                continue
            items.append({
                'symbol': m['symbol'],
                'baseAsset': m['baseAsset'],
                'quoteAsset': 'USDT',
                'contractType': m['contractType'],
                'isTradFi': m['isTradFi'],
                'lastPrice': last_p,
                'priceChangePct': round(chg, 2),
                'quoteVolume': round(qvol, 2),
                'highPrice': hi,
                'lowPrice': lo,
                'tickSize': m['tickSize'],
            })
        items.sort(key=lambda x: x['quoteVolume'], reverse=True)
        if items:
            raw_b, gz_b = _encode_catalog_bytes(items)
            with _cache_lock:
                _mem_cache[cache_key] = (time.time(), items)
                _catalog_bytes_cache[cache_key] = (id(items), raw_b, gz_b)
            save_disk_cache(cache_key, items)
        return items
    finally:
        _crypto_catalog_refreshing[mkt] = False


def build_crypto_catalog(market, force_refresh=False):
    mkt = 'spot' if market == 'spot' else 'futures'
    cache_key = f'crypto_catalog_{mkt}_v1'
    with _cache_lock:
        cached = _mem_cache.get(cache_key)
        if cached and not force_refresh:
            age = time.time() - cached[0]
            if age < 30:
                return cached[1]
            if not _crypto_catalog_refreshing[mkt]:
                _crypto_catalog_refreshing[mkt] = True
                threading.Thread(target=_refresh_crypto_catalog_sync, args=(mkt,), daemon=True).start()
            return cached[1]

    if not force_refresh:
        disk = load_disk_cache(cache_key, 86400)
        if isinstance(disk, list) and disk:
            with _cache_lock:
                _mem_cache[cache_key] = (time.time() - 31, disk)
            if not _crypto_catalog_refreshing[mkt]:
                _crypto_catalog_refreshing[mkt] = True
                threading.Thread(target=_refresh_crypto_catalog_sync, args=(mkt,), daemon=True).start()
            return disk

    _crypto_catalog_refreshing[mkt] = True
    return _refresh_crypto_catalog_sync(mkt)


def _refresh_us_catalog_sync():
    global _us_catalog_refreshing
    try:
        items_map = {}

        def load_one(sym, cn, cat):
            try:
                m = fetch_us_quote(sym, prepost=False)
                items_map[sym] = {
                    'symbol': sym,
                    'baseAsset': sym,
                    'quoteAsset': 'USD',
                    'cnName': cn,
                    'category': cat,
                    'contractType': 'US_STOCK',
                    'isTradFi': True,
                    'lastPrice': m['lastPrice'],
                    'priceChangePct': m['priceChangePct'],
                    'quoteVolume': m['quoteVolume'],
                    'highPrice': m['highPrice'],
                    'lowPrice': m['lowPrice'],
                    'tickSize': 0.01,
                }
            except Exception:
                items_map[sym] = {
                    'symbol': sym,
                    'baseAsset': sym,
                    'quoteAsset': 'USD',
                    'cnName': cn,
                    'category': cat,
                    'contractType': 'US_STOCK',
                    'isTradFi': True,
                    'lastPrice': 0,
                    'priceChangePct': 0,
                    'quoteVolume': 0,
                    'highPrice': 0,
                    'lowPrice': 0,
                    'tickSize': 0.01,
                }

        batch_size = 15
        for i in range(0, len(US_CURATED), batch_size):
            chunk = US_CURATED[i:i + batch_size]
            threads = [threading.Thread(target=load_one, args=(s, cn, cat)) for s, cn, cat in chunk]
            for t in threads:
                t.start()
            for t in threads:
                t.join(timeout=5)

        result = [items_map[sym] for sym, _, _ in US_CURATED if sym in items_map]
        with _cache_lock:
            _mem_cache['us_catalog_v1'] = (time.time(), result)
        save_disk_cache('us_catalog_v1', result)
        return result
    finally:
        _us_catalog_refreshing = False


def build_us_catalog():
    global _us_catalog_refreshing
    with _cache_lock:
        cached = _mem_cache.get('us_catalog_v1')
        if cached:
            age = time.time() - cached[0]
            if age < 60:
                return cached[1]
            # Stale-while-revalidate: return immediately in <1ms and refresh in background!
            if not _us_catalog_refreshing:
                _us_catalog_refreshing = True
                threading.Thread(target=_refresh_us_catalog_sync, daemon=True).start()
            return cached[1]

    disk = load_disk_cache('us_catalog_v1', 86400)
    if disk:
        with _cache_lock:
            _mem_cache['us_catalog_v1'] = (time.time() - 61, disk)
        if not _us_catalog_refreshing:
            _us_catalog_refreshing = True
            threading.Thread(target=_refresh_us_catalog_sync, daemon=True).start()
        return disk

    # Cold start fallback: return instant static skeleton while populating prices in background
    if not _us_catalog_refreshing:
        _us_catalog_refreshing = True
        threading.Thread(target=_refresh_us_catalog_sync, daemon=True).start()
    return [
        {
            'symbol': sym,
            'baseAsset': sym,
            'quoteAsset': 'USD',
            'cnName': cn,
            'category': cat,
            'contractType': 'US_STOCK',
            'isTradFi': True,
            'lastPrice': 0,
            'priceChangePct': 0,
            'quoteVolume': 0,
            'highPrice': 0,
            'lowPrice': 0,
            'tickSize': 0.01,
        }
        for sym, cn, cat in US_CURATED
    ]


def search_us_symbols(query):
    q = (query or '').strip()
    if not q:
        return []
    url = f'https://query1.finance.yahoo.com/v1/finance/search?q={urllib.parse.quote(q)}&quotesCount=15&newsCount=0'
    data = fetch_json(url, timeout=8)
    out = []
    seen = set()
    for item in data.get('quotes') or []:
        sym = (item.get('symbol') or '').upper()
        qtype = (item.get('quoteType') or '').upper()
        if not sym or sym in seen or qtype not in ('EQUITY', 'ETF', 'INDEX'):
            continue
        # Prefer US / major listings (avoid noisy foreign suffixes unless explicitly typed)
        if '.' in sym and '.' not in q:
            continue
        seen.add(sym)
        cn, cat = US_NAME_MAP.get(sym, (item.get('shortname') or item.get('longname') or '', qtype))
        out.append({
            'symbol': sym,
            'baseAsset': sym,
            'quoteAsset': 'USD',
            'cnName': cn,
            'category': cat,
            'contractType': 'US_STOCK',
            'isTradFi': True,
            'lastPrice': 0,
            'priceChangePct': 0,
            'quoteVolume': 0,
            'highPrice': 0,
            'lowPrice': 0,
            'tickSize': 0.01,
        })
    return out


def is_compatible_backfill(older_bars, primary_bars, interval):
    """
    Guard against ticker reuse (e.g., old delisted crypto Spot ANTUSDT ~$7 in 2024
    vs newly listed TradFi Futures ANTUSDT ~$97 in 2026).
    Backfill is only valid if its tail is contiguous in time AND price with primary's head.
    """
    if not older_bars or not primary_bars:
        return False
    cutoff = primary_bars[0][0]
    prefix = [b for b in older_bars if b[0] < cutoff]
    if not prefix:
        return False
    last_old = prefix[-1]
    first_prim = primary_bars[0]
    iv_ms = INTERVAL_MS.get(interval, 3600_000)
    gap_ms = first_prim[0] - last_old[0]
    max_gap_ms = max(iv_ms * 5, 14 * 86400_000)
    if gap_ms > max_gap_ms:
        return False
    old_close = float(last_old[4] or 0)
    prim_open = float(first_prim[1] or 0)
    if old_close <= 0 or prim_open <= 0:
        return False
    ratio = old_close / prim_open
    if ratio < 0.45 or ratio > 2.25:
        return False
    return True


def stitch_bars(older_bars, primary_bars):
    """Stitch older bars strictly before primary_bars[0], sorted & deduplicated."""
    if not older_bars:
        return primary_bars
    if not primary_bars:
        return older_bars
    cutoff = primary_bars[0][0]
    prefix = [b for b in older_bars if b[0] < cutoff]
    merged = prefix + primary_bars
    # Deduplicate by timestamp keeping latest
    by_t = {}
    for b in merged:
        by_t[b[0]] = b
    return [by_t[t] for t in sorted(by_t.keys())]


def build_full_history(market, symbol, interval):
    """
    Build the most complete historical K-line series available for (market, symbol, interval).
    Uses disk cache + parallel upstream fetches so switching symbols/timeframes is fast,
    while ALWAYS fetching the freshest recent bars live from Binance.
    """
    is_macro = interval in ('1d', '1w', '1M')
    is_mid = interval in ('4h', '6h', '12h', '3d')

    # 1. Fetch fresh live tail from Binance (single fast request: 1000 bars)
    fresh = fetch_binance_all_klines(market, symbol, interval, max_batches=1, limit=1000)
    sources = [f'Binance {market}']

    if not fresh:
        return {'candles': [], 'sources': sources}

    primary = fresh
    prim_cache_key = f'prim_{market}_{symbol}_{interval}'
    spot_sym = 'PAXGUSDT' if symbol in GOLD_SYMBOLS else symbol
    spot_cache_key = f'spot_{spot_sym}_{interval}'

    # 2. Load/fetch older Binance primary + Spot backfill + Macro Yahoo concurrently when cold
    if is_macro or is_mid:
        cached_prim = load_disk_cache(prim_cache_key, 21600)
        cached_spot = load_disk_cache(spot_cache_key, 43200) if market == 'futures' else None

        def _load_older_prim():
            if cached_prim is not None:
                return cached_prim
            older_batches = 3 if is_macro else 1
            ob = fetch_binance_all_klines(
                market, symbol, interval, max_batches=older_batches, end_time=fresh[0][0] - 1
            )
            if ob:
                save_disk_cache(prim_cache_key, ob)
            return ob

        def _load_macro_yahoo():
            if not is_macro:
                return None, None
            try:
                if symbol == 'BTCUSDT':
                    y_daily = fetch_yahoo_ohlc('BTC-USD', '1d', 1410912000)
                    bs_daily = fetch_bitstamp_btc_early()
                    full_daily = stitch_bars(bs_daily, y_daily)
                    return resample_bars(full_daily, interval), 'Bitstamp+Yahoo BTC(2011+)'
                if symbol in GOLD_SYMBOLS:
                    y_daily = fetch_yahoo_ohlc('GC=F', '1d', 946684800)
                    return resample_bars(y_daily, interval), 'COMEX Gold(2000+)'
                if symbol in SILVER_SYMBOLS:
                    y_daily = fetch_yahoo_ohlc('SI=F', '1d', 946684800)
                    return resample_bars(y_daily, interval), 'COMEX Silver(2000+)'
                if symbol == 'ETHUSDT':
                    y_daily = fetch_yahoo_ohlc('ETH-USD', '1d', 1483228800)
                    return resample_bars(y_daily, interval), 'Yahoo ETH(2017+)'
            except Exception as e:
                print(f'[History] macro stitch warn ({symbol}): {e}', flush=True)
            return None, None

        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            f_older = pool.submit(_load_older_prim)
            f_macro = pool.submit(_load_macro_yahoo) if is_macro else None
            older_prim = f_older.result()
            macro_bars, macro_src = f_macro.result() if f_macro else (None, None)

        if older_prim:
            primary = stitch_bars(older_prim, fresh)

        if market == 'futures':
            spot_bars = cached_spot
            if spot_bars is None:
                spot_batches = 4 if is_macro else 2
                spot_bars = fetch_binance_all_klines(
                    'spot', spot_sym, interval, max_batches=spot_batches, end_time=primary[0][0] - 1
                )
                if spot_bars:
                    save_disk_cache(spot_cache_key, spot_bars)
            if spot_bars and is_compatible_backfill(spot_bars, primary, interval):
                primary = stitch_bars(spot_bars, primary)
                sources.insert(0, f'Binance Spot {spot_sym}')

        if macro_bars:
            primary = stitch_bars(macro_bars, primary)
            if macro_src:
                sources.insert(0, macro_src)

    return {
        'symbol': symbol,
        'market': market,
        'interval': interval,
        'sources': sources,
        'count': len(primary),
        'candles': primary,
    }


def build_fast_history_tail(market, symbol, interval, limit=300, prepost=False, since_ms=None):
    """Lightweight fast first-paint (~5-8KB) or incremental delta (<1KB) history response."""
    if market == 'us':
        return fetch_us_fast_tail(symbol, interval, limit=limit, prepost=prepost, since_ms=since_ms)
    if market in ('hk', 'cn'):
        return fetch_hk_cn_fast_tail(market, symbol, interval, limit=limit, since_ms=since_ms)

    iv_ms = INTERVAL_MS.get(interval, 3_600_000)
    if since_ms is not None:
        now_ms = int(time.time() * 1000)
        bars_needed = max(4, min(500, int((now_ms - int(since_ms)) // iv_ms) + 4))
        tail = fetch_binance_all_klines(market, symbol, interval, max_batches=1, limit=bars_needed)
        cutoff = int(since_ms) - iv_ms
        delta = [b for b in tail if b[0] >= cutoff]
        return {
            'symbol': symbol,
            'market': market,
            'interval': interval,
            'incremental': True,
            'sources': [f'Binance {market}'],
            'count': len(delta),
            'candles': delta,
        }

    req_limit = max(60, min(1000, int(limit or 300)))
    bars = fetch_binance_all_klines(market, symbol, interval, max_batches=1, limit=req_limit)
    is_long_tf = interval in ('4h', '6h', '12h', '1d', '3d', '1w', '1M')
    return {
        'symbol': symbol,
        'market': market,
        'interval': interval,
        'partial': is_long_tf or len(bars) >= req_limit,
        'sources': [f'Binance {market}'],
        'count': len(bars),
        'candles': bars,
    }


def _us_eastern_offset_sec(utc_ts):
    """Return America/New_York UTC offset in seconds (-14400 EDT or -18000 EST) without tzdata."""
    dt = datetime.datetime.fromtimestamp(utc_ts, datetime.timezone.utc)
    y = dt.year
    # 2nd Sunday of March at 07:00 UTC (02:00 EST)
    mar1 = datetime.datetime(y, 3, 1, tzinfo=datetime.timezone.utc)
    dst_start_day = 1 + ((6 - mar1.weekday()) % 7) + 7
    dst_start = datetime.datetime(y, 3, dst_start_day, 7, 0, tzinfo=datetime.timezone.utc)
    # 1st Sunday of November at 06:00 UTC (02:00 EDT)
    nov1 = datetime.datetime(y, 11, 1, tzinfo=datetime.timezone.utc)
    dst_end_day = 1 + ((6 - nov1.weekday()) % 7)
    dst_end = datetime.datetime(y, 11, dst_end_day, 6, 0, tzinfo=datetime.timezone.utc)
    return -14400 if dst_start <= dt < dst_end else -18000


def _fetch_binance_1h_history_for_sim(market, symbol, target_days=730):
    """
    Fetch up to ~2 years (730d = ~17,520 bars) of 1h klines from Binance with persistent
    disk cache + fast incremental tail updates (<100ms after first warm).
    """
    safe_sym = symbol.replace('/', '_').replace('.', '_')
    cache_key = f'sim_1h_{market}_{safe_sym}'
    cached = load_disk_cache(cache_key, 86400 * 30)  # long-lived raw history cache
    now_ms = int(time.time() * 1000)
    hour_ms = 3_600_000

    ep = 'fapi/v1/klines' if market == 'futures' else 'api/v3/klines'
    bases = (
        ['https://fapi.binance.com/']
        if market == 'futures'
        else ['https://api.binance.com/', 'https://data-api.binance.vision/']
    )

    def _fetch_batch(end_ms, limit=1000):
        q = f'{ep}?symbol={urllib.parse.quote(symbol)}&interval=1h&limit={limit}'
        if end_ms is not None:
            q += f'&endTime={int(end_ms)}'
        try:
            raw = fetch_json([b + q for b in bases], timeout=9)
            if isinstance(raw, list) and raw:
                return parse_binance_klines(raw)
        except Exception:
            pass
        return []

    bars = []
    if isinstance(cached, dict) and isinstance(cached.get('bars'), list) and cached['bars']:
        bars = cached['bars']
        last_ts = bars[-1][0]
        age_hours = max(0, (now_ms - last_ts) // hour_ms)
        if age_hours >= 0:
            # Always grab fresh recent tail so today's in-progress bars are 100% live
            tail_limit = min(1000, max(48, int(age_hours) + 24))
            fresh = _fetch_batch(None, limit=tail_limit)
            if fresh:
                by_t = {b[0]: b for b in bars}
                for b in fresh:
                    by_t[b[0]] = b
                bars = [by_t[t] for t in sorted(by_t.keys())]
                # Trim to most recent (target_days + 20) days
                cutoff = now_ms - (target_days + 25) * 86_400_000
                bars = [b for b in bars if b[0] >= cutoff]
                if (time.time() - (cached.get('savedAt') or 0)) > 1800:
                    save_disk_cache(cache_key, {'bars': bars, 'savedAt': int(time.time())})
        return bars

    # Initial cold build: fetch 18 x 1000h batches (~750 days) in parallel (6 threads, ~0.8s)
    num_batches = max(1, (target_days * 24 + 999) // 1000)
    end_times = [None if k == 0 else (now_ms - k * 1000 * hour_ms) for k in range(num_batches)]
    collected = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
        futs = [pool.submit(_fetch_batch, et, 1000) for et in end_times]
        for fut in concurrent.futures.as_completed(futs):
            res = fut.result()
            if res:
                collected.extend(res)

    if not collected:
        return []

    by_t = {}
    for b in collected:
        by_t[b[0]] = b
    bars = [by_t[t] for t in sorted(by_t.keys())]

    # If futures has < 365 days, try compatible Binance Spot backfill (e.g., XAUUSDT -> PAXGUSDT)
    if market == 'futures' and len(bars) < 365 * 24:
        spot_sym = 'PAXGUSDT' if symbol in GOLD_SYMBOLS else symbol
        spot_bases = ['https://api.binance.com/', 'https://data-api.binance.vision/']
        first_ts = bars[0][0]
        needed_batches = min(12, max(1, (target_days * 24 - len(bars) + 999) // 1000))

        def _fetch_spot_batch(et):
            q = f'api/v3/klines?symbol={urllib.parse.quote(spot_sym)}&interval=1h&limit=1000&endTime={int(et)}'
            try:
                raw = fetch_json([b + q for b in spot_bases], timeout=8)
                if isinstance(raw, list) and raw:
                    return parse_binance_klines(raw)
            except Exception:
                pass
            return []

        spot_ets = [first_ts - 1 - k * 1000 * hour_ms for k in range(needed_batches)]
        spot_collected = []
        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
            futs = [pool.submit(_fetch_spot_batch, et) for et in spot_ets]
            for fut in concurrent.futures.as_completed(futs):
                res = fut.result()
                if res:
                    spot_collected.extend(res)
        if spot_collected:
            s_map = {b[0]: b for b in spot_collected}
            spot_bars = [s_map[t] for t in sorted(s_map.keys())]
            if is_compatible_backfill(spot_bars, bars, '1h'):
                bars = stitch_bars(spot_bars, bars)

    cutoff = now_ms - (target_days + 25) * 86_400_000
    bars = [b for b in bars if b[0] >= cutoff]
    if bars:
        save_disk_cache(cache_key, {'bars': bars, 'savedAt': int(time.time())})
    return bars


def build_daily_sim(market, symbol):
    """
    Build normalized historical intraday path dataset for the Daily Candle Simulator.
    Returns compact day trajectories + causal 14-day ATR% so frontend can filter/slice in <2ms.
    """
    now_ms = int(time.time() * 1000)

    if market == 'us':
        hist = fetch_us_history(symbol, '1h', prepost=False)
        raw_bars = hist.get('candles') or []
        if not raw_bars:
            return {'symbol': symbol, 'market': market, 'slotsPerDay': 7, 'slotMs': 3_600_000, 'days': [], 'today': None, 'todayAtrPct': 0.02}

        by_date = {}
        for b in raw_bars:
            ts_s = b[0] / 1000.0
            off = _us_eastern_offset_sec(ts_s)
            dt_et = datetime.datetime.fromtimestamp(ts_s + off, datetime.timezone.utc)
            dkey = (dt_et.year, dt_et.month, dt_et.day)
            by_date.setdefault(dkey, []).append((b, dt_et.weekday()))

        sorted_dates = sorted(by_date.keys())
        day_objs = []
        for dkey in sorted_dates:
            entries = sorted(by_date[dkey], key=lambda x: x[0][0])
            day_bars = [e[0] for e in entries][:7]
            weekday = entries[0][1]
            if not day_bars or day_bars[0][1] <= 0:
                continue
            day_objs.append((dkey, weekday, day_bars))

        if not day_objs:
            return {'symbol': symbol, 'market': market, 'slotsPerDay': 7, 'slotMs': 3_600_000, 'days': [], 'today': None, 'todayAtrPct': 0.02}

        today_dkey, _, today_raw = day_objs[-1]
        hist_objs = [d for d in day_objs[:-1] if len(d[2]) >= 6]

        days_out = []
        tr_pcts = []
        prev_close = None
        for _, weekday, dbars in hist_objs:
            # Pad 6-bar sessions to 7 slots cleanly
            while len(dbars) < 7:
                last_c = dbars[-1][4]
                dbars.append([dbars[-1][0] + 3_600_000, last_c, last_c, last_c, last_c, 0.0])
            o = float(dbars[0][1])
            d_hi = max(b[2] for b in dbars)
            d_lo = min(b[3] for b in dbars)
            d_cl = float(dbars[-1][4])
            # Causal trailing 14-day ATR% computed strictly BEFORE this day
            atr_pct = (sum(tr_pcts[-14:]) / len(tr_pcts[-14:])) if tr_pcts else ((d_hi - d_lo) / o)
            slots = [
                [round((b[2] - o) / o, 5), round((b[3] - o) / o, 5), round((b[4] - o) / o, 5)]
                for b in dbars[:7]
            ]
            days_out.append({
                'd': int(dbars[0][0]),
                'w': int(weekday),
                'o': round(o, 6),
                'a': round(max(0.002, atr_pct), 5),
                'h': slots,
            })
            base_ref = prev_close if (prev_close and prev_close > 0) else o
            tr = max(d_hi - d_lo, abs(d_hi - base_ref), abs(d_lo - base_ref))
            tr_pcts.append(max(0.002, tr / base_ref))
            prev_close = d_cl

        today_atr = (sum(tr_pcts[-14:]) / len(tr_pcts[-14:])) if tr_pcts else 0.02
        t_o = float(today_raw[0][1])
        today_slots = [
            [round((b[2] - t_o) / t_o, 5), round((b[3] - t_o) / t_o, 5), round((b[4] - t_o) / t_o, 5)]
            for b in today_raw[:7]
        ]
        return {
            'symbol': symbol,
            'market': market,
            'slotsPerDay': 7,
            'slotMs': 3_600_000,
            'sessionType': 'us',
            'todayAtrPct': round(max(0.002, today_atr), 5),
            'today': {
                'd': int(today_raw[0][0]),
                'o': round(t_o, 6),
                'bars': today_slots,
                'lastSlotTs': int(today_raw[-1][0]),
            },
            'days': days_out,
        }

    # Crypto Futures / Spot (24h UTC session)
    raw_bars = _fetch_binance_1h_history_for_sim(market, symbol, target_days=730)
    if not raw_bars:
        return {'symbol': symbol, 'market': market, 'slotsPerDay': 24, 'slotMs': 3_600_000, 'days': [], 'today': None, 'todayAtrPct': 0.03}

    day_ms_unit = 86_400_000
    today_ms = (now_ms // day_ms_unit) * day_ms_unit

    by_day = {}
    for b in raw_bars:
        d_ms = (b[0] // day_ms_unit) * day_ms_unit
        hr = int((b[0] - d_ms) // 3_600_000)
        if 0 <= hr < 24:
            by_day.setdefault(d_ms, {})[hr] = b

    sorted_days = sorted(by_day.keys())
    days_out = []
    tr_pcts = []
    prev_close = None

    for d_ms in sorted_days:
        if d_ms >= today_ms:
            continue
        hr_map = by_day[d_ms]
        if len(hr_map) < 20:
            continue
        first_hr = min(hr_map.keys())
        o = float(hr_map[first_hr][1])
        if o <= 0:
            continue
        slots = []
        last_c = o
        d_hi = o
        d_lo = o
        for hr in range(24):
            bar = hr_map.get(hr)
            if bar is not None:
                bh, bl, bc = float(bar[2]), float(bar[3]), float(bar[4])
                last_c = bc
            else:
                bh = bl = bc = last_c
            if bh > d_hi:
                d_hi = bh
            if bl < d_lo:
                d_lo = bl
            slots.append([
                round((bh - o) / o, 5),
                round((bl - o) / o, 5),
                round((bc - o) / o, 5),
            ])
        atr_pct = (sum(tr_pcts[-14:]) / len(tr_pcts[-14:])) if tr_pcts else ((d_hi - d_lo) / o)
        wd = datetime.datetime.fromtimestamp(d_ms / 1000.0, datetime.timezone.utc).weekday()
        days_out.append({
            'd': int(d_ms),
            'w': int(wd),
            'o': round(o, 6),
            'a': round(max(0.002, atr_pct), 5),
            'h': slots,
        })
        base_ref = prev_close if (prev_close and prev_close > 0) else o
        tr = max(d_hi - d_lo, abs(d_hi - base_ref), abs(d_lo - base_ref))
        tr_pcts.append(max(0.002, tr / base_ref))
        prev_close = last_c

    today_atr = (sum(tr_pcts[-14:]) / len(tr_pcts[-14:])) if tr_pcts else 0.03
    today_map = by_day.get(today_ms)
    active_day_ms = today_ms
    if not today_map and sorted_days:
        active_day_ms = sorted_days[-1]
        today_map = by_day.get(active_day_ms)

    today_payload = None
    if today_map:
        min_hr = min(today_map.keys())
        max_hr = max(today_map.keys())
        t_o = float(today_map[min_hr][1])
        if t_o > 0:
            t_bars = []
            last_c = t_o
            for hr in range(0, max_hr + 1):
                bar = today_map.get(hr)
                if bar is not None:
                    bh, bl, bc = float(bar[2]), float(bar[3]), float(bar[4])
                    last_c = bc
                else:
                    bh = bl = bc = last_c
                t_bars.append([
                    round((bh - t_o) / t_o, 5),
                    round((bl - t_o) / t_o, 5),
                    round((bc - t_o) / t_o, 5),
                ])
            today_payload = {
                'd': int(active_day_ms),
                'o': round(t_o, 6),
                'bars': t_bars,
                'lastSlotTs': int(active_day_ms + max_hr * 3_600_000),
            }

    return {
        'symbol': symbol,
        'market': market,
        'horizon': 'day',
        'slotsPerDay': 24,
        'slotMs': 3_600_000,
        'sessionType': 'crypto',
        'todayAtrPct': round(max(0.002, today_atr), 5),
        'today': today_payload,
        'days': days_out,
    }


def _utc_monday_ms(ts_ms):
    dt = datetime.datetime.fromtimestamp(ts_ms / 1000.0, datetime.timezone.utc)
    mon = dt - datetime.timedelta(days=dt.weekday())
    return int(datetime.datetime(mon.year, mon.month, mon.day, tzinfo=datetime.timezone.utc).timestamp() * 1000)


def _fetch_binance_4h_history_for_sim(market, symbol, target_weeks=260):
    """
    Fetch up to ~5 years (260 weeks = ~10,920 4h bars) from Binance with persistent
    disk cache + fast incremental tail updates (<100ms after warm).
    """
    safe_sym = symbol.replace('/', '_').replace('.', '_')
    cache_key = f'sim_4h_{market}_{safe_sym}'
    cached = load_disk_cache(cache_key, 86400 * 30)
    now_ms = int(time.time() * 1000)
    step_ms = 14_400_000

    ep = 'fapi/v1/klines' if market == 'futures' else 'api/v3/klines'
    bases = (
        ['https://fapi.binance.com/']
        if market == 'futures'
        else ['https://api.binance.com/', 'https://data-api.binance.vision/']
    )

    def _fetch_batch(end_ms, limit=1000):
        q = f'{ep}?symbol={urllib.parse.quote(symbol)}&interval=4h&limit={limit}'
        if end_ms is not None:
            q += f'&endTime={int(end_ms)}'
        try:
            raw = fetch_json([b + q for b in bases], timeout=9)
            if isinstance(raw, list) and raw:
                return parse_binance_klines(raw)
        except Exception:
            pass
        return []

    if isinstance(cached, dict) and isinstance(cached.get('bars'), list) and cached['bars']:
        bars = cached['bars']
        last_ts = bars[-1][0]
        age_bars = max(0, (now_ms - last_ts) // step_ms)
        tail_limit = min(1000, max(60, int(age_bars) + 20))
        fresh = _fetch_batch(None, limit=tail_limit)
        if fresh:
            by_t = {b[0]: b for b in bars}
            for b in fresh:
                by_t[b[0]] = b
            bars = [by_t[t] for t in sorted(by_t.keys())]
            cutoff = now_ms - (target_weeks + 16) * 7 * 86_400_000
            bars = [b for b in bars if b[0] >= cutoff]
            if (time.time() - (cached.get('savedAt') or 0)) > 1800:
                save_disk_cache(cache_key, {'bars': bars, 'savedAt': int(time.time())})
        return bars

    num_batches = max(1, (target_weeks * 42 + 999) // 1000)
    end_times = [None if k == 0 else (now_ms - k * 1000 * step_ms) for k in range(num_batches)]
    collected = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
        futs = [pool.submit(_fetch_batch, et, 1000) for et in end_times]
        for fut in concurrent.futures.as_completed(futs):
            res = fut.result()
            if res:
                collected.extend(res)
    if not collected:
        return []

    by_t = {b[0]: b for b in collected}
    bars = [by_t[t] for t in sorted(by_t.keys())]

    if market == 'futures' and len(bars) < 120 * 42:
        spot_sym = 'PAXGUSDT' if symbol in GOLD_SYMBOLS else symbol
        spot_bases = ['https://api.binance.com/', 'https://data-api.binance.vision/']
        first_ts = bars[0][0]
        needed_batches = min(10, max(1, (target_weeks * 42 - len(bars) + 999) // 1000))

        def _fetch_spot_batch(et):
            q = f'api/v3/klines?symbol={urllib.parse.quote(spot_sym)}&interval=4h&limit=1000&endTime={int(et)}'
            try:
                raw = fetch_json([b + q for b in spot_bases], timeout=8)
                if isinstance(raw, list) and raw:
                    return parse_binance_klines(raw)
            except Exception:
                pass
            return []

        spot_ets = [first_ts - 1 - k * 1000 * step_ms for k in range(needed_batches)]
        spot_collected = []
        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
            futs = [pool.submit(_fetch_spot_batch, et) for et in spot_ets]
            for fut in concurrent.futures.as_completed(futs):
                res = fut.result()
                if res:
                    spot_collected.extend(res)
        if spot_collected:
            s_map = {b[0]: b for b in spot_collected}
            spot_bars = [s_map[t] for t in sorted(s_map.keys())]
            if is_compatible_backfill(spot_bars, bars, '4h'):
                bars = stitch_bars(spot_bars, bars)

    cutoff = now_ms - (target_weeks + 16) * 7 * 86_400_000
    bars = [b for b in bars if b[0] >= cutoff]
    if bars:
        save_disk_cache(cache_key, {'bars': bars, 'savedAt': int(time.time())})
    return bars


def build_weekly_sim(market, symbol):
    """
    Build normalized historical Weekly Candle trajectory dataset (tailored for 4h/1d swing & rolling).
    - Crypto: 42 x 4h slots (Mon 00:00 UTC -> Mon 00:00 UTC), up to ~260 weeks (~5 years).
    - US Stocks: 5 x 1d slots (Mon -> Fri), up to ~310 weeks (~6 years).
    """
    now_ms = int(time.time() * 1000)

    if market == 'us':
        hist = fetch_us_history(symbol, '1d', prepost=False)
        raw_bars = hist.get('candles') or []
        if not raw_bars:
            return {'symbol': symbol, 'market': market, 'horizon': 'week', 'slotsPerDay': 5, 'slotMs': 86_400_000, 'sessionType': 'us', 'days': [], 'today': None, 'todayAtrPct': 0.05}
        # Keep most recent ~6.5 years of daily bars
        cutoff = now_ms - 340 * 7 * 86_400_000
        raw_bars = [b for b in raw_bars if b[0] >= cutoff]

        by_week = {}
        for b in raw_bars:
            dt = datetime.datetime.fromtimestamp(b[0] / 1000.0, datetime.timezone.utc)
            wd = dt.weekday()
            if wd > 4:
                continue
            w_ms = _utc_monday_ms(b[0])
            by_week.setdefault(w_ms, {})[wd] = b

        sorted_weeks = sorted(by_week.keys())
        if not sorted_weeks:
            return {'symbol': symbol, 'market': market, 'horizon': 'week', 'slotsPerDay': 5, 'slotMs': 86_400_000, 'sessionType': 'us', 'days': [], 'today': None, 'todayAtrPct': 0.05}

        cur_week_ms = sorted_weeks[-1]
        weeks_out = []
        tr_pcts = []
        prev_close = None
        for w_ms in sorted_weeks[:-1]:
            wd_map = by_week[w_ms]
            if len(wd_map) < 4:
                continue
            first_wd = min(wd_map.keys())
            o = float(wd_map[first_wd][1])
            if o <= 0:
                continue
            slots = []
            last_c = o
            w_hi = o
            w_lo = o
            for wd in range(5):
                bar = wd_map.get(wd)
                if bar is not None:
                    bh, bl, bc = float(bar[2]), float(bar[3]), float(bar[4])
                    last_c = bc
                else:
                    bh = bl = bc = last_c
                if bh > w_hi:
                    w_hi = bh
                if bl < w_lo:
                    w_lo = bl
                slots.append([round((bh - o) / o, 5), round((bl - o) / o, 5), round((bc - o) / o, 5)])
            atr_pct = (sum(tr_pcts[-14:]) / len(tr_pcts[-14:])) if tr_pcts else ((w_hi - w_lo) / o)
            weeks_out.append({'d': int(w_ms), 'w': 0, 'o': round(o, 6), 'a': round(max(0.005, atr_pct), 5), 'h': slots})
            base_ref = prev_close if (prev_close and prev_close > 0) else o
            tr = max(w_hi - w_lo, abs(w_hi - base_ref), abs(w_lo - base_ref))
            tr_pcts.append(max(0.005, tr / base_ref))
            prev_close = last_c

        cur_atr = (sum(tr_pcts[-14:]) / len(tr_pcts[-14:])) if tr_pcts else 0.05
        cur_map = by_week[cur_week_ms]
        min_wd = min(cur_map.keys())
        max_wd = max(cur_map.keys())
        t_o = float(cur_map[min_wd][1])
        t_bars = []
        last_c = t_o
        for wd in range(0, max_wd + 1):
            bar = cur_map.get(wd)
            if bar is not None:
                bh, bl, bc = float(bar[2]), float(bar[3]), float(bar[4])
                last_c = bc
            else:
                bh = bl = bc = last_c
            t_bars.append([round((bh - t_o) / t_o, 5), round((bl - t_o) / t_o, 5), round((bc - t_o) / t_o, 5)])
        return {
            'symbol': symbol,
            'market': market,
            'horizon': 'week',
            'slotsPerDay': 5,
            'slotMs': 86_400_000,
            'sessionType': 'us',
            'todayAtrPct': round(max(0.005, cur_atr), 5),
            'today': {'d': int(cur_map[min_wd][0]), 'o': round(t_o, 6), 'bars': t_bars, 'lastSlotTs': int(cur_map[max_wd][0])},
            'days': weeks_out,
        }

    # Crypto Futures / Spot (42 x 4h slots per UTC week)
    raw_bars = _fetch_binance_4h_history_for_sim(market, symbol, target_weeks=260)
    if not raw_bars:
        return {'symbol': symbol, 'market': market, 'horizon': 'week', 'slotsPerDay': 42, 'slotMs': 14_400_000, 'sessionType': 'crypto', 'days': [], 'today': None, 'todayAtrPct': 0.08}

    this_week_ms = _utc_monday_ms(now_ms)
    step_ms = 14_400_000
    by_week = {}
    for b in raw_bars:
        w_ms = _utc_monday_ms(b[0])
        slot = int((b[0] - w_ms) // step_ms)
        if 0 <= slot < 42:
            by_week.setdefault(w_ms, {})[slot] = b

    sorted_weeks = sorted(by_week.keys())
    weeks_out = []
    tr_pcts = []
    prev_close = None

    for w_ms in sorted_weeks:
        if w_ms >= this_week_ms:
            continue
        s_map = by_week[w_ms]
        if len(s_map) < 36:
            continue
        first_s = min(s_map.keys())
        o = float(s_map[first_s][1])
        if o <= 0:
            continue
        slots = []
        last_c = o
        w_hi = o
        w_lo = o
        for s in range(42):
            bar = s_map.get(s)
            if bar is not None:
                bh, bl, bc = float(bar[2]), float(bar[3]), float(bar[4])
                last_c = bc
            else:
                bh = bl = bc = last_c
            if bh > w_hi:
                w_hi = bh
            if bl < w_lo:
                w_lo = bl
            slots.append([round((bh - o) / o, 5), round((bl - o) / o, 5), round((bc - o) / o, 5)])
        atr_pct = (sum(tr_pcts[-14:]) / len(tr_pcts[-14:])) if tr_pcts else ((w_hi - w_lo) / o)
        weeks_out.append({'d': int(w_ms), 'w': 0, 'o': round(o, 6), 'a': round(max(0.005, atr_pct), 5), 'h': slots})
        base_ref = prev_close if (prev_close and prev_close > 0) else o
        tr = max(w_hi - w_lo, abs(w_hi - base_ref), abs(w_lo - base_ref))
        tr_pcts.append(max(0.005, tr / base_ref))
        prev_close = last_c

    cur_atr = (sum(tr_pcts[-14:]) / len(tr_pcts[-14:])) if tr_pcts else 0.08
    cur_map = by_week.get(this_week_ms)
    active_week_ms = this_week_ms
    if not cur_map and sorted_weeks:
        active_week_ms = sorted_weeks[-1]
        cur_map = by_week.get(active_week_ms)

    today_payload = None
    if cur_map:
        min_s = min(cur_map.keys())
        max_s = max(cur_map.keys())
        t_o = float(cur_map[min_s][1])
        if t_o > 0:
            t_bars = []
            last_c = t_o
            for s in range(0, max_s + 1):
                bar = cur_map.get(s)
                if bar is not None:
                    bh, bl, bc = float(bar[2]), float(bar[3]), float(bar[4])
                    last_c = bc
                else:
                    bh = bl = bc = last_c
                t_bars.append([round((bh - t_o) / t_o, 5), round((bl - t_o) / t_o, 5), round((bc - t_o) / t_o, 5)])
            today_payload = {
                'd': int(active_week_ms),
                'o': round(t_o, 6),
                'bars': t_bars,
                'lastSlotTs': int(active_week_ms + max_s * step_ms),
            }

    return {
        'symbol': symbol,
        'market': market,
        'horizon': 'week',
        'slotsPerDay': 42,
        'slotMs': step_ms,
        'sessionType': 'crypto',
        'todayAtrPct': round(max(0.005, cur_atr), 5),
        'today': today_payload,
        'days': weeks_out,
    }


def load_journal():
    with _journal_lock:
        try:
            if os.path.isfile(JOURNAL_FILE):
                with open(JOURNAL_FILE, 'r', encoding='utf-8') as f:
                    data = json.load(f)
                    if isinstance(data, list):
                        return data
        except Exception:
            pass
        return []


def save_journal(items):
    with _journal_lock:
        tmp = JOURNAL_FILE + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(items, f, ensure_ascii=False, indent=2)
        os.replace(tmp, JOURNAL_FILE)


def load_profiles():
    with _profiles_lock:
        try:
            if os.path.isfile(PROFILES_FILE):
                with open(PROFILES_FILE, 'r', encoding='utf-8') as f:
                    data = json.load(f)
                    if isinstance(data, dict):
                        return data
        except Exception:
            pass
        return {}


def save_profiles(incoming):
    if not isinstance(incoming, dict):
        return {}
    with _profiles_lock:
        current = {}
        try:
            if os.path.isfile(PROFILES_FILE):
                with open(PROFILES_FILE, 'r', encoding='utf-8') as f:
                    loaded = json.load(f)
                    if isinstance(loaded, dict):
                        current = loaded
        except Exception:
            pass
        # Merge per symbol key keeping newer updatedAt
        for k, v in incoming.items():
            if not isinstance(k, str) or len(k) > 40 or not isinstance(v, dict):
                continue
            old = current.get(k)
            if not old or (v.get('updatedAt') or 0) >= (old.get('updatedAt') or 0):
                current[k] = v
        # Keep at most 200 most recently updated symbols
        if len(current) > 200:
            sorted_keys = sorted(current.keys(), key=lambda key: current[key].get('updatedAt') or 0, reverse=True)
            current = {key: current[key] for key in sorted_keys[:200]}
        tmp = PROFILES_FILE + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(current, f, ensure_ascii=False, separators=(',', ':'))
        os.replace(tmp, PROFILES_FILE)
        return current


# ==========================================================================
# Alerts Persistence + 24/7 VPS Telegram Push Monitor (Price Alerts + 4h/1d EMA Cross)
# ==========================================================================
def load_alerts():
    with _alerts_lock:
        try:
            if os.path.isfile(ALERTS_FILE):
                with open(ALERTS_FILE, 'r', encoding='utf-8') as f:
                    data = json.load(f)
                    if isinstance(data, list):
                        return data
        except Exception:
            pass
        return []


def save_alerts(items):
    if not isinstance(items, list):
        return []
    cleaned = []
    seen_ids = set()
    for it in items[:200]:
        if not isinstance(it, dict):
            continue
        aid = str(it.get('id') or '').strip()
        sym = str(it.get('symbol') or '').upper().strip()
        mkt = str(it.get('market') or 'futures').lower().strip()
        if mkt not in ALL_MARKETS or not sym or not aid or aid in seen_ids:
            continue
        try:
            price = float(it.get('price', 0))
        except Exception:
            continue
        if price <= 0:
            continue
        seen_ids.add(aid)
        cleaned.append({
            'id': aid[:64],
            'symbol': sym[:24],
            'market': mkt,
            'price': price,
            'dir': 'below' if it.get('dir') == 'below' else 'above',
            'triggered': bool(it.get('triggered', False)),
            'triggeredAt': it.get('triggeredAt') or None,
            'note': str(it.get('note') or '')[:120],
        })
    with _alerts_lock:
        tmp = ALERTS_FILE + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(cleaned, f, ensure_ascii=False, separators=(',', ':'))
        os.replace(tmp, ALERTS_FILE)
    _tg_wakeup.set()
    return cleaned


DEFAULT_TG_CONFIG = {
    'enabled': False,
    'botToken': '',
    'chatId': '',
    'priceAlerts': True,
    'planAlerts': True,
    'emaCross': True,
    'emaTimeframes': ['15m', '1h', '4h', '1d'],
    'includePreAlert': False,
    'simDigest': False,
    'simDigestTimes': ['08:15', '20:15'],
}

VALID_EMA_TFS = ('15m', '1h', '4h', '1d')
VALID_DIGEST_TIMES = ('08:15', '12:15', '20:15')


def load_tg_config():
    with _tg_lock:
        cfg = dict(DEFAULT_TG_CONFIG)
        try:
            if os.path.isfile(TG_CONFIG_FILE):
                with open(TG_CONFIG_FILE, 'r', encoding='utf-8') as f:
                    raw = json.load(f)
                    if isinstance(raw, dict):
                        cfg.update(raw)
        except Exception:
            pass
        tfs = [tf for tf in (cfg.get('emaTimeframes') or []) if tf in VALID_EMA_TFS]
        cfg['emaTimeframes'] = tfs if tfs else list(VALID_EMA_TFS)
        dtimes = [t for t in (cfg.get('simDigestTimes') or []) if t in VALID_DIGEST_TIMES]
        cfg['simDigestTimes'] = dtimes if dtimes else ['08:15', '20:15']
        return cfg


def save_tg_config(incoming):
    if not isinstance(incoming, dict):
        return load_tg_config()
    with _tg_lock:
        cur = dict(DEFAULT_TG_CONFIG)
        try:
            if os.path.isfile(TG_CONFIG_FILE):
                with open(TG_CONFIG_FILE, 'r', encoding='utf-8') as f:
                    raw = json.load(f)
                    if isinstance(raw, dict):
                        cur.update(raw)
        except Exception:
            pass
        if 'enabled' in incoming:
            cur['enabled'] = bool(incoming['enabled'])
        if 'botToken' in incoming:
            tok = str(incoming['botToken'] or '').strip()
            if tok:
                cur['botToken'] = tok
            elif incoming.get('clearToken'):
                cur['botToken'] = ''
        if 'chatId' in incoming:
            cur['chatId'] = str(incoming['chatId'] or '').strip()
        if 'priceAlerts' in incoming:
            cur['priceAlerts'] = bool(incoming['priceAlerts'])
        if 'planAlerts' in incoming:
            cur['planAlerts'] = bool(incoming['planAlerts'])
        if 'emaCross' in incoming:
            cur['emaCross'] = bool(incoming['emaCross'])
        if 'includePreAlert' in incoming:
            cur['includePreAlert'] = bool(incoming['includePreAlert'])
        if 'emaTimeframes' in incoming and isinstance(incoming['emaTimeframes'], list):
            tfs = [tf for tf in incoming['emaTimeframes'] if tf in VALID_EMA_TFS]
            cur['emaTimeframes'] = tfs
        if 'simDigest' in incoming:
            cur['simDigest'] = bool(incoming['simDigest'])
        if 'simDigestTimes' in incoming and isinstance(incoming['simDigestTimes'], list):
            dtimes = [t for t in incoming['simDigestTimes'] if t in VALID_DIGEST_TIMES]
            cur['simDigestTimes'] = dtimes if dtimes else ['08:15', '20:15']
        tmp = TG_CONFIG_FILE + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(cur, f, ensure_ascii=False, separators=(',', ':'))
        os.replace(tmp, TG_CONFIG_FILE)
    _tg_wakeup.set()
    return cur


def mask_tg_token(tok):
    if not tok:
        return ''
    if len(tok) <= 12:
        return tok[:3] + '***'
    return f'{tok[:6]}...{tok[-4:]}'


_tg_seen_lock = threading.Lock()
_tg_seen_mem = None


def load_tg_seen():
    global _tg_seen_mem
    with _tg_seen_lock:
        disk_seen = None
        try:
            if os.path.isfile(TG_STATE_FILE):
                with open(TG_STATE_FILE, 'r', encoding='utf-8') as f:
                    data = json.load(f)
                    if isinstance(data, dict) and isinstance(data.get('seen'), dict):
                        disk_seen = dict(data['seen'])
        except Exception:
            pass
        if disk_seen is not None:
            if _tg_seen_mem is None:
                _tg_seen_mem = dict(disk_seen)
            else:
                merged = dict(_tg_seen_mem)
                merged.update(disk_seen)
                _tg_seen_mem = merged
            return dict(_tg_seen_mem)
        if _tg_seen_mem is not None:
            return dict(_tg_seen_mem)
        _tg_seen_mem = {}
        return {}


def save_tg_seen(seen_map):
    global _tg_seen_mem
    if len(seen_map) > 600:
        ordered = sorted(seen_map.items(), key=lambda kv: kv[1], reverse=True)[:500]
        seen_map = dict(ordered)
    with _tg_seen_lock:
        _tg_seen_mem = dict(seen_map)
        tmp = TG_STATE_FILE + '.tmp'
        try:
            with open(tmp, 'w', encoding='utf-8') as f:
                json.dump({'seen': seen_map}, f, separators=(',', ':'))
            os.replace(tmp, TG_STATE_FILE)
        except Exception as e:
            print(f'[TG] save_tg_seen warn: {e}', flush=True)


def _is_tg_pre_send_error(exc):
    """
    Only return True when the request is guaranteed NOT to have been delivered by Telegram
    (DNS failure, connection refused, or explicit HTTP 429 rate-limit rejection).
    Ambiguous post-write timeouts / socket resets MUST return False to prevent duplicate pushes!
    """
    if isinstance(exc, (socket.gaierror, ConnectionRefusedError)):
        return True
    if isinstance(exc, urllib.error.URLError):
        reason = getattr(exc, 'reason', None)
        if isinstance(reason, (socket.gaierror, ConnectionRefusedError)):
            return True
        return False
    if isinstance(exc, RuntimeError):
        msg = str(exc)
        if 'HTTP 429' in msg or 'Too Many Requests' in msg:
            return True
    return False


def _send_tg_idempotent(cfg, sig_key, msg, label, err_prefix):
    """
    Claim-before-send idempotent Telegram dispatcher:
    Persists sig_key BEFORE calling api.telegram.org so a response read timeout after Telegram
    delivers the message can NEVER cause a duplicate notification on the next 30s poll.
    """
    now_ms = int(time.time() * 1000)
    seen = load_tg_seen()
    if sig_key in seen:
        return False
    seen[sig_key] = now_ms
    save_tg_seen(seen)

    try:
        send_telegram_text(cfg['botToken'], cfg['chatId'], msg, timeout=18)
        _tg_runtime['lastSignalText'] = label
        _tg_runtime['lastError'] = ''
        print(f'[TG] sent {sig_key}', flush=True)
        return True
    except Exception as e:
        _tg_runtime['lastError'] = f'{err_prefix}: {e}'
        if _is_tg_pre_send_error(e):
            cur_seen = load_tg_seen()
            if cur_seen.pop(sig_key, None) is not None:
                save_tg_seen(cur_seen)
            print(f'[TG] pre-send retryable error {sig_key}: {e}', flush=True)
        else:
            print(f'[TG] post-send ambiguous error (dedup kept) {sig_key}: {e}', flush=True)
        return False


def tg_api_call(token, method, payload=None, timeout=18):
    url = f'https://api.telegram.org/bot{urllib.parse.quote(token, safe=":")}/{method}'
    if payload is not None:
        body = json.dumps(payload).encode('utf-8')
        req = urllib.request.Request(
            url,
            data=body,
            headers={'Content-Type': 'application/json', 'User-Agent': 'RiskChartPro/3.0'},
            method='POST',
        )
    else:
        req = urllib.request.Request(url, headers={'User-Agent': 'RiskChartPro/3.0'})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode('utf-8'))
    except urllib.error.HTTPError as e:
        raw = e.read().decode('utf-8', errors='replace')
        try:
            err_json = json.loads(raw)
            desc = err_json.get('description') or ''
            raise RuntimeError(f'HTTP {e.code}: {desc}' if desc else f'HTTP {e.code}')
        except RuntimeError:
            raise
        except Exception:
            raise RuntimeError(f'HTTP {e.code}: {raw[:140]}')


def send_telegram_text(token, chat_id, text_html, timeout=18):
    res = tg_api_call(token, 'sendMessage', {
        'chat_id': str(chat_id),
        'text': text_html,
        'parse_mode': 'HTML',
        'disable_web_page_preview': True,
    }, timeout=timeout)
    if not res.get('ok'):
        raise RuntimeError(res.get('description') or 'Telegram sendMessage failed')
    return res


def detect_telegram_chat(token):
    res = tg_api_call(token, 'getUpdates?limit=25', None, timeout=10)
    if not res.get('ok'):
        raise RuntimeError(res.get('description') or 'getUpdates failed')
    updates = res.get('result') or []
    for upd in reversed(updates):
        msg = upd.get('message') or upd.get('edited_message') or upd.get('channel_post') or (upd.get('my_chat_member') or {})
        chat = msg.get('chat') if isinstance(msg, dict) else None
        if chat and chat.get('id') is not None:
            cid = str(chat['id'])
            name = chat.get('username') or chat.get('first_name') or chat.get('title') or cid
            return cid, str(name)
    raise RuntimeError('未检测到对话记录，请先在 Telegram 中打开你的机器人并发送一句 hi，然后再点自动获取')


def _fmt_price_str(p):
    try:
        v = float(p)
    except Exception:
        return '--'
    if v >= 1000:
        return f'{v:,.2f}'
    if v >= 100:
        return f'{v:.2f}'
    if v >= 1:
        return f'{v:.4f}'
    return f'{v:.6f}'


def _fmt_bj_time(ts_ms=None):
    tz = datetime.timezone(datetime.timedelta(hours=8))
    dt = datetime.datetime.fromtimestamp((ts_ms / 1000.0) if ts_ms else time.time(), tz=tz)
    return dt.strftime('%Y-%m-%d %H:%M:%S UTC+8')


def _mkt_cn(mkt):
    return {
        'futures': '永续',
        'spot': '现货',
        'us': '美股',
        'hk': '港股',
        'cn': 'A股',
    }.get(mkt, '现货')


def _compute_ema_series(closes, period):
    n = len(closes)
    out = [None] * n
    if n < period:
        return out
    seed = sum(closes[:period]) / float(period)
    out[period - 1] = seed
    k = 2.0 / (period + 1.0)
    prev = seed
    for i in range(period, n):
        prev = closes[i] * k + prev * (1.0 - k)
        out[i] = prev
    return out


def _get_monitored_watchlist():
    """Returns the user's dedicated Push List (__pushlist__). Falls back to __watchlist__ only if __pushlist__ has never been set."""
    profs = load_profiles()
    pl = profs.get('__pushlist__')
    if isinstance(pl, dict) and isinstance(pl.get('items'), list):
        items = pl.get('items')
        out = []
        seen = set()
        for it in items:
            if not isinstance(it, dict):
                continue
            mkt = it.get('market') if it.get('market') in ALL_MARKETS else 'futures'
            sym = str(it.get('symbol') or '').upper().strip()
            if not sym:
                continue
            k = (mkt, sym)
            if k not in seen:
                seen.add(k)
                out.append(k)
        return out[:60]

    # Backward-compatible fallback before user sets Push List
    wl = profs.get('__watchlist__')
    items = wl.get('items') if isinstance(wl, dict) else None
    out = []
    seen = set()
    if isinstance(items, list):
        for it in items:
            if not isinstance(it, dict):
                continue
            mkt = it.get('market') if it.get('market') in ALL_MARKETS else 'futures'
            sym = str(it.get('symbol') or '').upper().strip()
            if not sym:
                continue
            k = (mkt, sym)
            if k not in seen:
                seen.add(k)
                out.append(k)
    if not out:
        out = [('futures', 'BTCUSDT'), ('futures', 'ETHUSDT'), ('futures', 'SOLUSDT'), ('futures', 'XAUUSDT')]
    return out[:60]


def _summarize_mtf_bars(tf, bars):
    if not bars or len(bars) < 25:
        return None, None, None
    closes = [float(k[4]) for k in bars]
    last_c = closes[-1]
    e21 = calc_ema_last(closes, 21)
    e55 = calc_ema_last(closes, 55)
    e200 = calc_ema_last(closes, 200)
    if e200 is not None:
        if last_c > e200 and (e21 is None or e21 > e200):
            trend = 'up'
        elif last_c < e200 and (e21 is None or e21 < e200):
            trend = 'down'
        else:
            trend = 'neutral'
    elif e55 is not None:
        trend = 'up' if last_c > e55 else 'down'
    else:
        trend = 'neutral'
    entry = {
        'tf': tf,
        'close': last_c,
        'ema21': e21,
        'ema55': e55,
        'ema200': e200,
        'trend': trend,
    }
    pdh = None
    pdl = None
    if tf == '1d' and len(bars) >= 2:
        prev_day = bars[-2]
        pdh = float(prev_day[2])
        pdl = float(prev_day[3])
    return entry, pdh, pdl


def _warm_web_caches_from_bars(market, symbol, tf, bars):
    """Zero-overhead bridge: reuse bars fetched by the 24/7 Telegram monitor to warm Web RAM caches."""
    if not bars:
        return
    now = time.time()
    entry, pdh, pdl = _summarize_mtf_bars(tf, bars)
    if entry:
        _mem_cache_put(f'mtf_tf_{market}_{symbol}_{tf}', (now, entry, pdh, pdl))

    # For 15m/1h crypto, the 1000-bar series IS the complete /api/history response -> warm hist_ram directly!
    if market in ('futures', 'spot') and tf in ('15m', '1h') and len(bars) >= 200:
        hist_ram_key = f'hist_ram_{market}_{symbol}_{tf}_0'
        res = {
            'symbol': symbol,
            'market': market,
            'interval': tf,
            'sources': [f'Binance {market}'],
            'count': len(bars),
            'candles': bars,
        }
        payload = json.dumps(res, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
        gz_payload = gzip.compress(payload, compresslevel=3) if len(payload) > 1024 else None
        _mem_cache_put(hist_ram_key, (now, payload, gz_payload, res))


def _fetch_bars_for_ema(market, symbol, tf):
    if market in STOCK_MARKETS:
        res = fetch_us_history(symbol, tf, prepost=False) if market == 'us' else fetch_hk_cn_history(market, symbol, tf)
        bars = res.get('candles') or []
        if bars:
            _warm_web_caches_from_bars(market, symbol, tf, bars)
            hist_ram_key = f'hist_ram_{market}_{symbol}_{tf}_0'
            payload = json.dumps(res, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
            gz_payload = gzip.compress(payload, compresslevel=3) if len(payload) > 1024 else None
            _mem_cache_put(hist_ram_key, (time.time(), payload, gz_payload, res))
        return bars

    if market == 'futures':
        url = f'https://fapi.binance.com/fapi/v1/klines?symbol={urllib.parse.quote(symbol)}&interval={urllib.parse.quote(tf)}&limit=1000'
        raw = fetch_json([url], timeout=8)
    else:
        urls = [
            f'https://api.binance.com/api/v3/klines?symbol={urllib.parse.quote(symbol)}&interval={urllib.parse.quote(tf)}&limit=1000',
            f'https://data-api.binance.vision/api/v3/klines?symbol={urllib.parse.quote(symbol)}&interval={urllib.parse.quote(tf)}&limit=1000',
        ]
        raw = fetch_json(urls, timeout=8)
    bars = parse_binance_klines(raw) if isinstance(raw, list) else []
    if bars:
        _warm_web_caches_from_bars(market, symbol, tf, bars)
    return bars


def _build_signal_context(mkt, sym, tf, is_bull_sig):
    """Build MTF resonance summary + probability simulator snapshot for Telegram alerts."""
    ctx = {'mtf_line': '', 'sim_line': ''}
    want_dir = 'up' if is_bull_sig else 'down'

    # 1. Multi-timeframe EMA200 trend & resonance judgment
    try:
        raw_mtf = build_mtf_status(mkt, sym)
        mtf_obj = json.loads(raw_mtf.decode('utf-8')) if isinstance(raw_mtf, (bytes, bytearray)) else {}
        trends = {}
        for entry in (mtf_obj.get('timeframes') or []):
            if isinstance(entry, dict) and entry.get('tf') and entry.get('trend'):
                trends[entry['tf']] = entry['trend']
        # Ensure the just-confirmed timeframe reflects the fresh signal direction
        trends[tf] = want_dir
        tfs_order = ['15m', '1h', '4h', '1d']
        arr_map = {'up': '↑', 'down': '↓', 'neutral': '↔'}
        chips = [f'{k} {arr_map.get(trends.get(k), "·")}' for k in tfs_order]

        higher_map = {
            '15m': ['1h', '4h'],
            '1h': ['4h', '1d'],
            '4h': ['1d'],
            '1d': ['4h', '1d'],
        }
        higher = [trends.get(k) for k in higher_map.get(tf, ['4h', '1d']) if trends.get(k)]
        all_vals = [trends.get(k) for k in tfs_order if trends.get(k)]
        if len(all_vals) == 4 and all(v == want_dir for v in all_vals):
            verdict = '✅ 全周期共振'
        elif higher and all(v == want_dir for v in higher):
            verdict = '✅ 顺大势'
        elif higher and any(v == ('down' if is_bull_sig else 'up') for v in higher):
            verdict = '⚠️ 逆大势谨防回抽'
        else:
            verdict = '➖ 大周期震荡'
        ctx['mtf_line'] = f'趋势  <code>{" · ".join(chips)}</code>\n结论  <b>{verdict}</b>'
    except Exception:
        pass

    # 2. Probability simulator snapshot (15m/1h -> Today 24h, 4h/1d -> This Week 7d; futures/spot/us only)
    if mkt in ('futures', 'spot', 'us'):
        try:
            use_week = tf in ('4h', '1d')
            sim_raw = build_weekly_sim(mkt, sym) if use_week else build_daily_sim(mkt, sym)
            sim = _compute_sim_summary_py(sim_raw)
            if sim and sim.get('matched', 0) >= 16:
                scope_lbl = '本周' if use_week else '今日'
                up_p = sim['pctUp']
                dn_p = sim['pctDn']
                if up_p >= 56:
                    bias = f'{scope_lbl}偏多 {up_p}%'
                elif dn_p >= 56:
                    bias = f'{scope_lbl}偏空 {dn_p}%'
                else:
                    bias = f'{scope_lbl}均衡 {up_p}/{dn_p}'

                kh = sim.get('keptHighPct', 50)
                kl = sim.get('keptLowPct', 50)
                bh = 100 - kh
                bl = 100 - kl
                if is_bull_sig:
                    edge = f'高点易破 {bh}%' if bh >= 58 else (f'高点难破 {kh}%' if kh >= 58 else f'破高 {bh}%')
                else:
                    edge = f'低点易破 {bl}%' if bl >= 58 else (f'低点难破 {kl}%' if kl >= 58 else f'破低 {bl}%')

                rem = sim.get('remClosePct', 0.0)
                rem_s = f'{rem:+.2f}%'
                ctx['sim_line'] = f'模拟  {bias} · {edge} · 预期收 <code>{rem_s}</code>'
        except Exception:
            pass

    return ctx


def _format_ema_signal_message(mkt, sym, tf, sig_type, close_p, ema21_v, ema200_v, bar_close_ts, ctx=None):
    """Clean, colorblind-safe Telegram alert with MTF resonance & simulator context."""
    sym_e = html.escape(sym)
    mkt_s = _mkt_cn(mkt)
    c_str = _fmt_price_str(close_p)

    # Colorblind-safe timeframe markers (no purple vs blue confusion)
    tf_headers = {
        '15m': '▫ <b>15M</b>',
        '1h':  '▪ <b>1H</b>',
        '4h':  '⚡ <b>4H 波段</b>',
        '1d':  '🔥 <b>1D 日线</b>',
    }
    tf_tag = tf_headers.get(tf, f'▫ <b>{html.escape(tf.upper())}</b>')

    if sig_type == 'golden':
        dir_line = '🔵 <b>做多 ▲</b>  ·  EMA21 上穿 EMA200'
    elif sig_type == 'dead':
        dir_line = '🟠 <b>做空 ▼</b>  ·  EMA21 下穿 EMA200'
    elif sig_type == 'dot_up':
        dir_line = '🔵 <b>多头预警 ●</b>  ·  站稳 EMA200'
    else:
        dir_line = '🟠 <b>空头预警 ●</b>  ·  跌破 EMA200'

    lines = [
        f'{tf_tag}  ·  <b>{sym_e}</b> {mkt_s}',
        '',
        dir_line,
        f'现价  <code>{c_str}</code>',
    ]
    if isinstance(ctx, dict):
        if ctx.get('mtf_line'):
            lines.append(ctx['mtf_line'])
        if ctx.get('sim_line'):
            lines.append(ctx['sim_line'])
    return '\n'.join(lines)


def _fetch_live_prices_for_pairs(pairs):
    """Batch-fetch live prices for a set of (market, symbol) tuples."""
    needed_mkts = set(m for m, _ in pairs)
    price_map = {}

    if 'futures' in needed_mkts:
        try:
            raw = fetch_json(['https://fapi.binance.com/fapi/v1/ticker/price'], timeout=6)
            if isinstance(raw, list):
                for r in raw:
                    if r.get('symbol') and r.get('price'):
                        price_map[('futures', r['symbol'])] = float(r['price'])
        except Exception:
            pass

    if 'spot' in needed_mkts:
        try:
            raw = fetch_json([
                'https://api.binance.com/api/v3/ticker/price',
                'https://data-api.binance.vision/api/v3/ticker/price',
            ], timeout=6)
            if isinstance(raw, list):
                for r in raw:
                    if r.get('symbol') and r.get('price'):
                        price_map[('spot', r['symbol'])] = float(r['price'])
        except Exception:
            pass

    if 'us' in needed_mkts:
        us_syms = sorted(set(s for m, s in pairs if m == 'us'))
        for sym in us_syms:
            try:
                m = fetch_us_quote(sym, prepost=True)
                if m and m.get('lastPrice'):
                    price_map[('us', sym)] = float(m['lastPrice'])
            except Exception:
                pass

    for stk_mkt in ('hk', 'cn'):
        if stk_mkt in needed_mkts:
            stk_syms = sorted(set(s for m, s in pairs if m == stk_mkt))
            try:
                qmap = fetch_tencent_quotes_batch(stk_mkt, stk_syms)
                for sym, q in qmap.items():
                    if q and q.get('lastPrice'):
                        price_map[(stk_mkt, sym)] = float(q['lastPrice'])
            except Exception:
                pass

    return price_map


def _get_open_plan_profiles():
    """Returns list of (market, symbol, profile_dict) for every symbol whose R/R box is marked isOpen=True."""
    profs = load_profiles()
    out = []
    for k, v in profs.items():
        if not isinstance(k, str) or k.startswith('__') or ':' not in k or not isinstance(v, dict):
            continue
        tool = v.get('tool')
        if not isinstance(tool, dict) or not tool.get('isOpen'):
            continue
        try:
            entry = float(tool.get('entry', 0))
            sl = float(tool.get('sl', 0))
            tp = float(tool.get('tp', 0))
        except Exception:
            continue
        if entry <= 0 or sl <= 0 or tp <= 0 or abs(entry - sl) <= 1e-12:
            continue
        mkt, sym = k.split(':', 1)
        if mkt in ALL_MARKETS and sym:
            out.append((mkt, sym, v))
    return out


def _compute_plan_pyramid_numbers(prof, tool):
    """Matches frontend 5:3:2 pyramid sizing & merged breakeven math exactly."""
    side = 'short' if tool.get('side') == 'short' else 'long'
    entry = float(tool['entry'])
    sl = float(tool['sl'])
    tp = float(tool['tp'])
    d = 1.0 if side == 'long' else -1.0
    r_dist = abs(entry - sl)
    p2r = max(1e-9, entry + d * 2.0 * r_dist)
    p3r = max(1e-9, entry + d * 3.0 * r_dist)

    sizing = prof.get('sizingType') or 'notional'
    lev = max(1.0, float(prof.get('leverage') or 1))
    if sizing == 'margin':
        base_notional = max(1.0, float(prof.get('margin') or 100) * lev)
    elif sizing == 'qty':
        base_notional = max(1.0, float(prof.get('fixedQty') or 0.01) * entry)
    else:
        base_notional = max(1.0, float(prof.get('notional') or prof.get('accountBalance') or 1000))

    ratio_str = str(prof.get('pyrRatio') or '5:3:2')
    parts = [float(x) for x in ratio_str.split(':') if x.replace('.', '', 1).isdigit()]
    if len(parts) != 3 or parts[0] <= 0:
        parts = [5.0, 3.0, 2.0]
    r1, r2, r3 = parts
    add2 = base_notional * (r2 / r1)
    add3 = base_notional * (r3 / r1)

    q1 = base_notional / entry
    q2 = add2 / p2r
    q3 = add3 / p3r
    be2 = (base_notional + add2) / max(1e-12, q1 + q2)
    be3 = (base_notional + add2 + add3) / max(1e-12, q1 + q2 + q3)
    return {
        'side': side, 'entry': entry, 'sl': sl, 'tp': tp,
        'r_dist': r_dist, 'p2r': p2r, 'p3r': p3r,
        'add2': add2, 'add3': add3, 'be2': be2, 'be3': be3,
    }


def _check_open_plan_alerts_once(cfg, price_map=None):
    open_plans = _get_open_plan_profiles()
    if not open_plans:
        return
    pairs = [(m, s) for m, s, _ in open_plans]
    pm = price_map if price_map is not None else _fetch_live_prices_for_pairs(pairs)
    seen = load_tg_seen()
    seen_changed = False
    now_ms = int(time.time() * 1000)

    for mkt, sym, prof in open_plans:
        cur_p = pm.get((mkt, sym))
        if cur_p is None or cur_p <= 0:
            continue
        tool = prof['tool']
        info = _compute_plan_pyramid_numbers(prof, tool)
        is_long = info['side'] == 'long'
        signed_move = (cur_p - info['entry']) if is_long else (info['entry'] - cur_p)
        cur_r = signed_move / max(1e-12, info['r_dist'])

        # Trade fingerprint resets automatically when user changes Entry/SL or creates a new trade box
        fp = f'{mkt}:{sym}:{info["side"]}:{info["entry"]:.6g}:{info["sl"]:.6g}'
        dir_txt = '🔵 <b>做多</b>' if is_long else '🟠 <b>做空</b>'
        sym_e = html.escape(sym)
        mkt_s = _mkt_cn(mkt)

        events = []
        hit_tp = (is_long and cur_p >= info['tp']) or ((not is_long) and cur_p <= info['tp'])
        hit_sl = (is_long and cur_p <= info['sl']) or ((not is_long) and cur_p >= info['sl'])
        if hit_tp:
            events.append(('tp', (
                f'🏆 <b>触及止盈 TP</b>  ·  <b>{sym_e}</b> {mkt_s}\n\n'
                f'{dir_txt}  ·  目标 <code>{_fmt_price_str(info["tp"])}</code>\n'
                f'现价  <code>{_fmt_price_str(cur_p)}</code>'
            )))
        if hit_sl:
            events.append(('sl', (
                f'🛑 <b>触及止损 SL</b>  ·  <b>{sym_e}</b> {mkt_s}\n\n'
                f'{dir_txt}  ·  止损 <code>{_fmt_price_str(info["sl"])}</code>\n'
                f'现价  <code>{_fmt_price_str(cur_p)}</code>'
            )))
        if cur_r >= 3.0:
            events.append(('3r', (
                f'🎯 <b>+3R 滚仓到位</b>  ·  <b>{sym_e}</b> {mkt_s}\n\n'
                f'{dir_txt}  ·  建议加仓 <b>{info["add3"]:,.0f} U</b>\n'
                f'现价  <code>{_fmt_price_str(cur_p)}</code>\n'
                f'加后保本  <code>{_fmt_price_str(info["be3"])}</code>'
            )))
        elif cur_r >= 2.0:
            events.append(('2r', (
                f'🎯 <b>+2R 滚仓到位</b>  ·  <b>{sym_e}</b> {mkt_s}\n\n'
                f'{dir_txt}  ·  建议加仓 <b>{info["add2"]:,.0f} U</b>\n'
                f'现价  <code>{_fmt_price_str(cur_p)}</code>\n'
                f'加后保本  <code>{_fmt_price_str(info["be2"])}</code>'
            )))

        for ev_code, msg in events:
            sig_key = f'plan:{fp}:{ev_code}'
            if sig_key in seen:
                continue
            _send_tg_idempotent(cfg, sig_key, msg, f'{sym} {ev_code.upper()}', f'{sym} {ev_code}')
            seen[sig_key] = now_ms


def _check_price_alerts_once(cfg, price_map=None):
    alerts = load_alerts()
    active = [a for a in alerts if not a.get('triggered')]
    if not active:
        return

    pairs = [(a['market'], a['symbol']) for a in active]
    pm = price_map if price_map is not None else _fetch_live_prices_for_pairs(pairs)

    changed = False
    now_ms = int(time.time() * 1000)
    for al in alerts:
        if al.get('triggered'):
            continue
        cur_p = pm.get((al['market'], al['symbol']))
        if cur_p is None or cur_p <= 0:
            continue
        target_p = float(al['price'])
        hit = (al['dir'] == 'above' and cur_p >= target_p) or (al['dir'] == 'below' and cur_p <= target_p)
        if not hit:
            continue
        al['triggered'] = True
        al['triggeredAt'] = now_ms
        changed = True
        arrow = '↗ 涨破' if al['dir'] == 'above' else '↘ 跌破'
        note_line = f'\n备注  {html.escape(al["note"])}' if al.get('note') else ''
        msg = (
            f'🔔 <b>到价预警</b>  ·  <b>{html.escape(al["symbol"])}</b> {_mkt_cn(al["market"])}\n\n'
            f'<b>{arrow}</b>  <code>{_fmt_price_str(target_p)}</code>\n'
            f'现价  <code>{_fmt_price_str(cur_p)}</code>'
            f'{note_line}'
        )
        try:
            send_telegram_text(cfg['botToken'], cfg['chatId'], msg)
            _tg_runtime['lastSignalText'] = f'到价 {al["symbol"]} {arrow} {_fmt_price_str(target_p)}'
            _tg_runtime['lastError'] = ''
        except Exception as e:
            _tg_runtime['lastError'] = str(e)

    if changed:
        save_alerts(alerts)


def _scan_ema_cross_once(cfg, target_tfs=None):
    allowed = target_tfs if target_tfs is not None else VALID_EMA_TFS
    tfs = [tf for tf in (cfg.get('emaTimeframes') or list(VALID_EMA_TFS)) if tf in allowed]
    if not tfs:
        return
    push_list = _get_monitored_watchlist()
    if not push_list:
        return
    seen = load_tg_seen()
    seen_changed = False
    now_ms = int(time.time() * 1000)
    include_pre = bool(cfg.get('includePreAlert', False))

    for mkt, sym in push_list:
        for tf in tfs:
            try:
                bars = _fetch_bars_for_ema(mkt, sym, tf)
                if len(bars) < 205:
                    continue
                closes = [b[4] for b in bars]
                e21 = _compute_ema_series(closes, 21)
                e200 = _compute_ema_series(closes, 200)
                # Inspect the most recently CLOSED candle (index -2) so signals are 100% confirmed
                i = len(bars) - 2
                if e21[i] is None or e200[i] is None or e21[i - 1] is None or e200[i - 1] is None:
                    continue

                tf_ms = INTERVAL_MS.get(tf, 3600_000)
                bar_open_ts = int(bars[i][0])
                bar_close_ts = bar_open_ts + tf_ms
                max_age = max(2 * tf_ms, 4 * 86400_000 if (mkt == 'us' and tf == '1d') else 2 * tf_ms)
                if now_ms - bar_close_ts > max_age:
                    continue

                is_golden = (e21[i - 1] <= e200[i - 1]) and (e21[i] > e200[i])
                is_dead = (e21[i - 1] >= e200[i - 1]) and (e21[i] < e200[i])

                sig_type = None
                if is_golden:
                    sig_type = 'golden'
                elif is_dead:
                    sig_type = 'dead'
                elif include_pre and i >= 3 and e200[i - 3] is not None:
                    price_up = (
                        closes[i] > e200[i]
                        and closes[i - 1] > e200[i - 1]
                        and closes[i - 2] > e200[i - 2]
                        and closes[i - 3] <= e200[i - 3]
                    )
                    price_dn = (
                        closes[i] < e200[i]
                        and closes[i - 1] < e200[i - 1]
                        and closes[i - 2] < e200[i - 2]
                        and closes[i - 3] >= e200[i - 3]
                    )
                    if price_up:
                        sig_type = 'dot_up'
                    elif price_dn:
                        sig_type = 'dot_down'

                if not sig_type:
                    continue

                sig_key = f'{mkt}:{sym}:{tf}:{bar_open_ts}:{sig_type}'
                if sig_key in seen:
                    continue

                sig_ctx = _build_signal_context(mkt, sym, tf, sig_type in ('golden', 'dot_up'))
                msg = _format_ema_signal_message(mkt, sym, tf, sig_type, closes[i], e21[i], e200[i], bar_close_ts, ctx=sig_ctx)
                lbl_map = {'golden': '▲多', 'dead': '▼空', 'dot_up': '●多预警', 'dot_down': '●空预警'}
                _send_tg_idempotent(cfg, sig_key, msg, f'{sym} {tf} {lbl_map.get(sig_type, sig_type)}', f'{sym} {tf}')
                seen[sig_key] = now_ms
            except Exception as e:
                _tg_runtime['lastError'] = f'{sym} {tf}: {e}'
            time.sleep(0.08)


def _py_weighted_quantile(items, q):
    n = len(items)
    if n == 0:
        return 0.0
    if n == 1:
        return items[0][0]
    tw = sum(w for _, w in items)
    if tw <= 0:
        return items[int((n - 1) * q)][0]
    target = q * tw
    cum = 0.0
    for i, (v, w) in enumerate(items):
        nc = cum + w
        if nc >= target:
            if i == 0:
                return v
            frac = (target - cum) / max(1e-9, w)
            pv = items[i - 1][0]
            return pv + (v - pv) * max(0.0, min(1.0, frac))
        cum = nc
    return items[-1][0]


def _compute_sim_summary_py(raw):
    """Server-side mirror of app.js price-anchored simulator (with causal weekly trend matching)."""
    if not raw or not raw.get('today') or not isinstance(raw.get('days'), list) or len(raw['days']) < 10:
        return None
    horizon = raw.get('horizon') or 'day'
    slots = int(raw.get('slotsPerDay') or 24)
    today_bars = raw['today'].get('bars') or []
    t_open = float(raw['today'].get('o') or 0)
    if not today_bars or t_open <= 0:
        return None
    cut_slot = max(1, min(slots - 1, len(today_bars)))
    eff_len = min(cut_slot, len(today_bars))
    t_high = max(b[0] for b in today_bars[:eff_len])
    t_low = min(b[1] for b in today_bars[:eff_len])
    t_hi_s = max(range(eff_len), key=lambda s: today_bars[s][0])
    t_lo_s = min(range(eff_len), key=lambda s: today_bars[s][1])
    t_ord = t_hi_s >= t_lo_s
    t_close = today_bars[eff_len - 1][2]
    today_atr = max(0.002, float(raw.get('todayAtrPct') or 0.025))
    norm = max(0.003, today_atr)
    cp_idx = [max(0, min(eff_len - 1, round((eff_len - 1) * f))) for f in (0.0, 0.25, 0.5, 0.75, 1.0)]

    days = raw['days']
    trend_feat = None
    today_zf = 0.0
    today_zs = 0.0
    if horizon == 'week' and len(days) >= 25:
        opens = [float(d.get('o') or 0) for d in days]
        trend_feat = []
        for i, d in enumerate(days):
            oi = opens[i]
            ai = max(0.002, float(d.get('a') or today_atr))
            if i < 5 or oi <= 0:
                trend_feat.append((0.0, 0.0))
                continue
            hf = [x for x in opens[max(0, i - 6):i] if x > 0]
            hs = [x for x in opens[max(0, i - 20):i] if x > 0]
            mf = sum(hf) / len(hf) if hf else oi
            ms = sum(hs) / len(hs) if hs else oi
            zf = max(-3.0, min(3.0, ((oi - mf) / mf) / (ai * 2.5)))
            zs = max(-3.0, min(3.0, ((oi - ms) / ms) / (ai * 4.0)))
            trend_feat.append((zf, zs))
        hf = [x for x in opens[max(0, len(opens) - 6):] if x > 0]
        hs = [x for x in opens[max(0, len(opens) - 20):] if x > 0]
        mf = sum(hf) / len(hf) if hf else t_open
        ms = sum(hs) / len(hs) if hs else t_open
        today_zf = max(-3.0, min(3.0, ((t_open - mf) / mf) / (today_atr * 2.5)))
        today_zs = max(-3.0, min(3.0, ((t_open - ms) / ms) / (today_atr * 4.0)))

    scored = []
    for i, day in enumerate(days):
        h = day.get('h')
        if not isinstance(h, list) or len(h) < slots:
            continue
        datr = max(0.0015, float(day.get('a') or today_atr))
        sc = max(0.45, min(2.2, today_atr / datr))
        dh = max(h[s][0] * sc for s in range(cut_slot))
        dl = min(h[s][1] * sc for s in range(cut_slot))
        dhi_s = max(range(cut_slot), key=lambda s: h[s][0])
        dlo_s = min(range(cut_slot), key=lambda s: h[s][1])
        dc = h[cut_slot - 1][2] * sc
        shift = t_close - dc
        full_hi_r = dh
        full_lo_r = dl
        full_hi_s = dhi_s
        full_lo_s = dlo_s
        post_h = -1e9
        post_l = 1e9
        for s in range(cut_slot, slots):
            hv = h[s][0] * sc
            lv = h[s][1] * sc
            if hv > post_h:
                post_h = hv
            if lv < post_l:
                post_l = lv
            if hv > full_hi_r:
                full_hi_r = hv
                full_hi_s = s
            if lv < full_lo_r:
                full_lo_r = lv
                full_lo_s = s
        anch_c = h[slots - 1][2] * sc + shift
        anch_hi = max(t_close, post_h + shift)
        anch_lo = min(t_close, post_l + shift)
        perr = sum(abs(h[idx][2] * sc - today_bars[idx][2]) for idx in cp_idx) / len(cp_idx)
        ord_p = 0.10 if (eff_len >= 2 and ((dhi_s >= dlo_s) != t_ord)) else 0.0
        tr_p = (0.18 * (0.5 * abs(trend_feat[i][0] - today_zf) + 0.5 * abs(trend_feat[i][1] - today_zs))) if trend_feat else 0.0
        dist = (
            0.32 * abs(dc - t_close) / norm
            + 0.23 * abs(dh - t_high) / norm
            + 0.23 * abs(dl - t_low) / norm
            + 0.22 * perr / norm
            + ord_p
            + tr_p
        )
        scored.append((dist, anch_c, anch_hi, anch_lo, full_hi_s < cut_slot, full_lo_s < cut_slot))

    if len(scored) < 10:
        return None
    scored.sort(key=lambda x: x[0])
    ratio = 0.22 if horizon == 'week' else 0.16
    tk = min(len(scored), max(26, min(120, round(len(scored) * ratio))))
    matched = scored[:tk]
    md = max(0.14, matched[len(matched) // 2][0] or 0.25)
    ws = [math.exp(-0.5 * (x[0] / md) ** 2) for x in matched]
    tw = max(1e-9, sum(ws))
    pct_up = int(round(sum(w for x, w in zip(matched, ws) if x[1] >= 0) / tw * 100))
    pct_dn = 100 - pct_up
    kept_hi_pct = int(round(sum(w for x, w in zip(matched, ws) if x[4]) / tw * 100))
    kept_lo_pct = int(round(sum(w for x, w in zip(matched, ws) if x[5]) / tw * 100))
    highs = sorted([(x[2], w) for x, w in zip(matched, ws)], key=lambda kv: kv[0])
    lows = sorted([(x[3], w) for x, w in zip(matched, ws)], key=lambda kv: kv[0])
    closes_w = sorted([(x[1], w) for x, w in zip(matched, ws)], key=lambda kv: kv[0])
    hi50 = _py_weighted_quantile(highs, 0.50)
    lo50 = _py_weighted_quantile(lows, 0.50)
    close_med = _py_weighted_quantile(closes_w, 0.50)
    cur_price = t_open * (1.0 + t_close)
    close_med_price = t_open * (1.0 + close_med)
    rem_close_pct = ((close_med_price - cur_price) / cur_price) * 100.0 if cur_price > 0 else 0.0
    return {
        'curPrice': cur_price,
        'pctUp': pct_up,
        'pctDn': pct_dn,
        'keptHighPct': kept_hi_pct,
        'keptLowPct': kept_lo_pct,
        'remClosePct': rem_close_pct,
        'hi50Price': t_open * (1.0 + hi50),
        'lo50Price': t_open * (1.0 + lo50),
        'matched': len(matched),
    }


def _build_sim_digest_message(push_items, slot_label=''):
    items = (push_items or [])[:10]
    if not items:
        return None
    tz = datetime.timezone(datetime.timedelta(hours=8))
    now_dt = datetime.datetime.now(tz)
    tag = slot_label or now_dt.strftime('%H:%M')
    blocks = []
    for mkt, sym in items:
        if mkt not in ('futures', 'spot', 'us'):
            continue
        try:
            wk_raw = build_weekly_sim(mkt, sym)
            dy_raw = build_daily_sim(mkt, sym)
            wk = _compute_sim_summary_py(wk_raw)
            dy = _compute_sim_summary_py(dy_raw)
            if not wk and not dy:
                continue
            cur_p = (dy or wk)['curPrice']
            primary = wk or dy
            if primary['pctUp'] >= 56:
                dot = '🔵'
            elif primary['pctDn'] >= 56:
                dot = '🟠'
            else:
                dot = '⚪️'
            short_sym = sym[:-4] if sym.endswith('USDT') and len(sym) > 4 else sym
            lines = [f'{dot} <b>{html.escape(short_sym)}</b> {_mkt_cn(mkt)}  <code>{_fmt_price_str(cur_p)}</code>']
            if wk:
                w_dir = f'涨 {wk["pctUp"]}%' if wk['pctUp'] >= wk['pctDn'] else f'跌 {wk["pctDn"]}%'
                lines.append(f'   本周  <b>{w_dir}</b>  ·  中位 <code>{_fmt_price_str(wk["lo50Price"])}</code> ~ <code>{_fmt_price_str(wk["hi50Price"])}</code>')
            if dy:
                d_dir = f'涨 {dy["pctUp"]}%' if dy['pctUp'] >= dy['pctDn'] else f'跌 {dy["pctDn"]}%'
                lines.append(f'   今日  <b>{d_dir}</b>  ·  中位 <code>{_fmt_price_str(dy["lo50Price"])}</code> ~ <code>{_fmt_price_str(dy["hi50Price"])}</code>')
            blocks.append('\n'.join(lines))
        except Exception:
            continue
    if not blocks:
        return None
    header = (
        f'📊 <b>概率速报 · {html.escape(tag)}</b> (UTC+8)\n'
        f'监控 {len(blocks)} 品种 · 4h 本周7天 / 1h 今日24h'
    )
    footer = f'🕒 {now_dt.strftime("%m-%d %H:%M")}  ·  🔵偏多  🟠偏空  ⚪️均衡'
    return header + '\n\n' + '\n\n'.join(blocks) + '\n\n' + footer


def _check_sim_digest_once(cfg):
    if not cfg.get('simDigest'):
        return
    dtimes = [t for t in (cfg.get('simDigestTimes') or []) if t in VALID_DIGEST_TIMES]
    if not dtimes:
        return
    tz = datetime.timezone(datetime.timedelta(hours=8))
    now_dt = datetime.datetime.now(tz)
    cur_min = now_dt.hour * 60 + now_dt.minute
    date_str = now_dt.strftime('%Y-%m-%d')
    seen = load_tg_seen()
    for slot_str in dtimes:
        try:
            hh, mm = [int(x) for x in slot_str.split(':')]
            target_min = hh * 60 + mm
        except Exception:
            continue
        if not (target_min <= cur_min <= target_min + 25):
            continue
        sig_key = f'sim_digest:{date_str}:{slot_str}'
        if sig_key in seen:
            continue
        push_items = _get_monitored_watchlist()
        if not push_items:
            continue
        msg = _build_sim_digest_message(push_items, slot_str)
        if not msg:
            continue
        _send_tg_idempotent(cfg, sig_key, msg, f'概率速报 {slot_str} ({len(push_items)}品种)', '概率速报')
        seen[sig_key] = int(time.time() * 1000)


def _prune_disk_cache_and_state():
    """Keep VPS disk & tg_state bounded: delete >14d stale cache files & >30d seen entries."""
    now = time.time()
    cache_cutoff = now - 14 * 86400
    try:
        if os.path.isdir(CACHE_DIR):
            for name in os.listdir(CACHE_DIR):
                if not name.endswith('.json'):
                    continue
                fp = os.path.join(CACHE_DIR, name)
                try:
                    if os.path.isfile(fp) and os.path.getmtime(fp) < cache_cutoff:
                        os.unlink(fp)
                except Exception:
                    pass
    except Exception:
        pass

    try:
        seen = load_tg_seen()
        if isinstance(seen, dict) and seen:
            cutoff_ms = int((now - 30 * 86400) * 1000)
            pruned = {k: v for k, v in seen.items() if isinstance(v, (int, float)) and v >= cutoff_ms}
            if len(pruned) != len(seen):
                save_tg_seen(pruned)
    except Exception:
        pass

    try:
        with _cache_lock:
            stale_keys = [k for k, v in _mem_cache.items() if isinstance(v, tuple) and len(v) >= 1 and (now - v[0]) > 3600]
            for k in stale_keys:
                _mem_cache.pop(k, None)
    except Exception:
        pass


_TG_CLOSE_OFFSET_SEC = 5.0
_TG_TF_SEC = {
    '15m': 900,
    '1h': 3600,
    '4h': 14400,
    '1d': 86400,
}


def _compute_close_aligned_tfs(now_ts, last_close_slots, enabled_tfs):
    """Return EMA timeframes that just passed (candle_close + 3s) and update slot cursors."""
    due = []
    for tf in enabled_tfs:
        sec = _TG_TF_SEC.get(tf)
        if not sec:
            continue
        slot = int((now_ts - _TG_CLOSE_OFFSET_SEC) // sec)
        prev = last_close_slots.get(tf)
        if prev is None:
            last_close_slots[tf] = slot
        elif slot > prev:
            last_close_slots[tf] = slot
            due.append(tf)
    return due


def _seconds_until_next_close_trigger(now_ts, enabled_tfs, max_wait=10.0):
    """Wake up right at (next candle close + 3s) so confirmed EMA crosses push within ~3-5s."""
    wait = float(max_wait)
    for tf in enabled_tfs:
        sec = _TG_TF_SEC.get(tf)
        if not sec:
            continue
        # Next trigger timestamp strictly after now_ts: k * sec + offset
        slot = int((now_ts - _TG_CLOSE_OFFSET_SEC) // sec)
        next_ts = (slot + 1) * sec + _TG_CLOSE_OFFSET_SEC
        delta = next_ts - now_ts
        if 0.0 < delta < wait:
            wait = delta
    return max(0.25, wait)


def _telegram_monitor_loop():
    last_fast_ema = 0.0
    last_slow_ema = 0.0
    last_close_slots = {}
    last_digest_chk = 0.0
    last_prune_ts = 0.0
    while True:
        sleep_sec = 10.0
        try:
            now_loop = time.time()
            if now_loop - last_prune_ts >= 6 * 3600.0:
                last_prune_ts = now_loop
                _prune_disk_cache_and_state()
            cfg = load_tg_config()
            if cfg.get('enabled') and cfg.get('botToken') and cfg.get('chatId'):
                now = now_loop
                _tg_runtime['lastCheckTs'] = int(now * 1000)
                need_price_alerts = bool(cfg.get('priceAlerts'))
                need_plan_alerts = bool(cfg.get('planAlerts', True))
                if need_price_alerts or need_plan_alerts:
                    pairs = []
                    if need_price_alerts:
                        pairs.extend((a['market'], a['symbol']) for a in load_alerts() if not a.get('triggered'))
                    if need_plan_alerts:
                        pairs.extend((m, s) for m, s, _ in _get_open_plan_profiles())
                    if pairs:
                        pm = _fetch_live_prices_for_pairs(pairs)
                        if need_price_alerts:
                            _check_price_alerts_once(cfg, pm)
                        if need_plan_alerts:
                            _check_open_plan_alerts_once(cfg, pm)
                if cfg.get('emaCross'):
                    enabled_tfs = [tf for tf in (cfg.get('emaTimeframes') or list(VALID_EMA_TFS)) if tf in _TG_TF_SEC]
                    due_tfs = _compute_close_aligned_tfs(now, last_close_slots, enabled_tfs)
                    if due_tfs:
                        _tg_runtime['lastEmaScanTs'] = int(now * 1000)
                        _scan_ema_cross_once(cfg, target_tfs=tuple(due_tfs))
                        if '15m' in due_tfs:
                            last_fast_ema = now
                        if any(tf in due_tfs for tf in ('1h', '4h', '1d')):
                            last_slow_ema = now
                    if now - last_fast_ema >= 30.0:
                        last_fast_ema = now
                        _tg_runtime['lastEmaScanTs'] = int(now * 1000)
                        _scan_ema_cross_once(cfg, target_tfs=('15m',))
                    if now - last_slow_ema >= 60.0:
                        last_slow_ema = now
                        _tg_runtime['lastEmaScanTs'] = int(now * 1000)
                        _scan_ema_cross_once(cfg, target_tfs=('1h', '4h', '1d'))
                    sleep_sec = _seconds_until_next_close_trigger(time.time(), enabled_tfs, max_wait=10.0)
                if cfg.get('simDigest') and (now - last_digest_chk >= 45.0):
                    last_digest_chk = now
                    _check_sim_digest_once(cfg)
        except Exception as e:
            _tg_runtime['lastError'] = str(e)
        _tg_wakeup.wait(timeout=sleep_sec)
        _tg_wakeup.clear()


def calc_ema_last(closes, period):
    if len(closes) < period:
        return None
    k = 2.0 / (period + 1)
    prev = sum(closes[:period]) / period
    for v in closes[period:]:
        prev = v * k + prev * (1.0 - k)
    return prev


def _trend_from_closes(closes):
    if not closes or len(closes) < 25:
        return None
    last_c = closes[-1]
    e21 = calc_ema_last(closes, 21)
    e55 = calc_ema_last(closes, 55)
    e200 = calc_ema_last(closes, 200)
    if e200 is not None:
        if last_c > e200 and (e21 is None or e21 > e200):
            return 'up'
        if last_c < e200 and (e21 is None or e21 < e200):
            return 'down'
        return 'neutral'
    if e55 is not None:
        return 'up' if last_c > e55 else 'down'
    return None


def _build_watchlist_overview_one(market, symbol):
    cache_key = f'wl_ov_v1_{market}_{symbol}'
    ttl = 180 if market in STOCK_MARKETS else 120
    with _cache_lock:
        cached = _mem_cache.get(cache_key)
        if cached and (time.time() - cached[0]) < ttl:
            return cached[1]

    mtf = {'1h': None, '4h': None, '1d': None}
    spark = []
    pct7d = None
    pct30d = None

    if market in STOCK_MARKETS:
        def _fetch_stk_ov(tf_kind):
            try:
                if market == 'us':
                    if tf_kind == '1d':
                        url = f'https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(symbol)}?interval=1d&range=5y'
                        data = fetch_json(url, timeout=9)
                        return parse_yahoo_chart_result(data['chart']['result'][0], normalize_day=True)
                    url = f'https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(symbol)}?interval=60m&range=730d'
                    data = fetch_json(url, timeout=9)
                    return parse_yahoo_chart_result(data['chart']['result'][0], normalize_day=False)
                res = fetch_hk_cn_history(market, symbol, '1d' if tf_kind == '1d' else '1h')
                return res.get('candles') or []
            except Exception:
                return []

        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as ex:
            f60 = ex.submit(_fetch_stk_ov, '60m')
            f1d = ex.submit(_fetch_stk_ov, '1d')
            bars_60 = f60.result() or []
            bars_1d = f1d.result() or []

        if bars_60:
            c60 = [float(b[4]) for b in bars_60]
            mtf['1h'] = _trend_from_closes(c60)
            bars_4h = _resample_cn_session_bars(bars_60, '4h') if market == 'cn' else (_resample_hk_session_bars(bars_60, '4h') if market == 'hk' else resample_intraday(bars_60, 4 * 3600_000))
            if bars_4h:
                mtf['4h'] = _trend_from_closes([float(b[4]) for b in bars_4h])
            tail_n = 20 if market == 'cn' else 35
            tail = c60[-tail_n:] if len(c60) >= tail_n else c60
            spark = [round(v, 5) for v in tail]
            if len(tail) >= 2 and tail[0] > 0:
                pct7d = round(((tail[-1] - tail[0]) / tail[0]) * 100.0, 2)
        if bars_1d:
            c1d = [float(b[4]) for b in bars_1d]
            mtf['1d'] = _trend_from_closes(c1d)
            if len(c1d) >= 6 and c1d[-6] > 0:
                pct7d = round(((c1d[-1] - c1d[-6]) / c1d[-6]) * 100.0, 2)
            if len(c1d) >= 22 and c1d[-22] > 0:
                pct30d = round(((c1d[-1] - c1d[-22]) / c1d[-22]) * 100.0, 2)
            if not spark:
                tail = c1d[-7:]
                spark = [round(v, 5) for v in tail]
    else:
        ep = 'fapi/v1/klines' if market == 'futures' else 'api/v3/klines'
        bases = (
            ['https://fapi.binance.com/']
            if market == 'futures'
            else ['https://api.binance.com/', 'https://data-api.binance.vision/']
        )

        def _fetch_crypto_ov(tf):
            q = f'{ep}?symbol={urllib.parse.quote(symbol)}&interval={tf}&limit=1000'
            try:
                raw = fetch_json([b + q for b in bases], timeout=7)
                if isinstance(raw, list):
                    return [float(k[4]) for k in raw]
            except Exception:
                pass
            return []

        with concurrent.futures.ThreadPoolExecutor(max_workers=3) as ex:
            f1h = ex.submit(_fetch_crypto_ov, '1h')
            f4h = ex.submit(_fetch_crypto_ov, '4h')
            f1d = ex.submit(_fetch_crypto_ov, '1d')
            c1h = f1h.result() or []
            c4h = f4h.result() or []
            c1d = f1d.result() or []

        if c1h:
            mtf['1h'] = _trend_from_closes(c1h)
        if c4h:
            mtf['4h'] = _trend_from_closes(c4h)
            tail = c4h[-42:] if len(c4h) >= 42 else c4h
            spark = [round(v, 6) for v in tail]
            if len(tail) >= 2 and tail[0] > 0:
                pct7d = round(((tail[-1] - tail[0]) / tail[0]) * 100.0, 2)
        if c1d:
            mtf['1d'] = _trend_from_closes(c1d)
            if len(c1d) >= 31 and c1d[-31] > 0:
                pct30d = round(((c1d[-1] - c1d[-31]) / c1d[-31]) * 100.0, 2)

    entry = {
        'pct7d': pct7d,
        'pct30d': pct30d,
        'mtf': mtf,
        'spark': spark,
    }
    if spark or any(mtf.values()):
        with _cache_lock:
            _mem_cache[cache_key] = (time.time(), entry)
    return entry


def build_watchlist_quotes(fut_syms, spot_syms, us_syms, prepost=False, hk_syms=None, cn_syms=None):
    fut_clean = []
    seen = set()
    for s in fut_syms[:40]:
        s = str(s or '').strip().upper()
        if s and s not in seen:
            seen.add(s)
            fut_clean.append(s)
    spot_clean = []
    seen = set()
    for s in spot_syms[:40]:
        s = str(s or '').strip().upper()
        if s and s not in seen:
            seen.add(s)
            spot_clean.append(s)
    us_clean = []
    seen = set()
    for s in us_syms[:40]:
        s = str(s or '').strip().upper()
        if s and s not in seen:
            seen.add(s)
            us_clean.append(s)
    hk_clean = []
    seen = set()
    for s in (hk_syms or [])[:40]:
        s = normalize_stock_symbol('hk', s)
        if s and s not in seen:
            seen.add(s)
            hk_clean.append(s)
    cn_clean = []
    seen = set()
    for s in (cn_syms or [])[:40]:
        s = normalize_stock_symbol('cn', s)
        if s and s not in seen:
            seen.add(s)
            cn_clean.append(s)

    cache_key = ('wl_quotes', tuple(fut_clean), tuple(spot_clean), tuple(us_clean), tuple(hk_clean), tuple(cn_clean), bool(prepost))
    now = time.time()
    with _cache_lock:
        cached = _mem_cache.get(cache_key)
        if cached and (now - cached[0]) < 3.0:
            return cached[1]

    out_map = {}
    out_lock = threading.Lock()
    threads = []

    def _put(mkt, sym, item):
        with out_lock:
            out_map[(mkt, sym)] = item

    def _parse_binance_ticker(mkt, t):
        sym = str(t.get('symbol') or '').upper()
        if not sym:
            return
        try:
            lp = float(t.get('lastPrice') or 0)
        except Exception:
            lp = 0.0
        if lp <= 0:
            return
        try:
            pct = float(t.get('priceChangePercent') or 0)
        except Exception:
            pct = 0.0
        try:
            hi = float(t.get('highPrice') or 0)
        except Exception:
            hi = 0.0
        try:
            lo = float(t.get('lowPrice') or 0)
        except Exception:
            lo = 0.0
        try:
            vol = float(t.get('quoteVolume') or 0)
        except Exception:
            vol = 0.0
        _put(mkt, sym, {
            'market': mkt,
            'symbol': sym,
            'lastPrice': lp,
            'priceChangePct': pct,
            'highPrice': hi,
            'lowPrice': lo,
            'quoteVolume': vol,
        })

    if fut_clean:
        if len(fut_clean) <= 12:
            def _load_fut_one(sym):
                try:
                    t = fetch_json(
                        f'https://fapi.binance.com/fapi/v1/ticker/24hr?symbol={urllib.parse.quote(sym)}',
                        timeout=4.0,
                    )
                    if isinstance(t, dict):
                        _parse_binance_ticker('futures', t)
                except Exception:
                    pass
            for s in fut_clean:
                threads.append(threading.Thread(target=_load_fut_one, args=(s,), daemon=True))
        else:
            def _load_fut_all():
                try:
                    raw = fetch_json('https://fapi.binance.com/fapi/v1/ticker/24hr', timeout=5.0)
                    if isinstance(raw, list):
                        want = set(fut_clean)
                        for t in raw:
                            if isinstance(t, dict) and str(t.get('symbol') or '').upper() in want:
                                _parse_binance_ticker('futures', t)
                except Exception:
                    pass
            threads.append(threading.Thread(target=_load_fut_all, daemon=True))

    if spot_clean:
        def _load_spot_batch():
            try:
                q = urllib.parse.quote(json.dumps(spot_clean, separators=(',', ':')))
                raw = fetch_json([
                    f'https://api.binance.com/api/v3/ticker/24hr?symbols={q}',
                    f'https://data-api.binance.vision/api/v3/ticker/24hr?symbols={q}',
                ], timeout=4.0)
                if isinstance(raw, list):
                    for t in raw:
                        if isinstance(t, dict):
                            _parse_binance_ticker('spot', t)
                    return
            except Exception:
                pass
            # Fallback if one symbol in batch is invalid: query individually in parallel
            sub_threads = []
            def _load_spot_one(sym):
                try:
                    t = fetch_json([
                        f'https://api.binance.com/api/v3/ticker/24hr?symbol={urllib.parse.quote(sym)}',
                        f'https://data-api.binance.vision/api/v3/ticker/24hr?symbol={urllib.parse.quote(sym)}',
                    ], timeout=3.5)
                    if isinstance(t, dict):
                        _parse_binance_ticker('spot', t)
                except Exception:
                    pass
            for s in spot_clean:
                st = threading.Thread(target=_load_spot_one, args=(s,), daemon=True)
                st.start()
                sub_threads.append(st)
            deadline_sub = time.time() + 3.5
            for st in sub_threads:
                st.join(timeout=max(0.05, deadline_sub - time.time()))
        threads.append(threading.Thread(target=_load_spot_batch, daemon=True))

    if us_clean:
        cn_lookup = {s: cn for s, cn, _ in US_CURATED}
        def _load_us_one(sym):
            try:
                m = fetch_us_quote(sym, prepost=prepost)
                if m and m.get('lastPrice'):
                    _put('us', sym, {
                        'market': 'us',
                        'symbol': sym,
                        'lastPrice': m.get('lastPrice', 0),
                        'priceChangePct': m.get('priceChangePct', 0),
                        'highPrice': m.get('highPrice', 0),
                        'lowPrice': m.get('lowPrice', 0),
                        'quoteVolume': m.get('quoteVolume', 0),
                        'cnName': cn_lookup.get(sym) or m.get('shortName') or '',
                    })
            except Exception:
                pass
        for s in us_clean:
            threads.append(threading.Thread(target=_load_us_one, args=(s,), daemon=True))

    if hk_clean:
        def _load_hk_batch():
            try:
                qmap = fetch_tencent_quotes_batch('hk', hk_clean)
                for s, m in qmap.items():
                    if m and m.get('lastPrice'):
                        _put('hk', s, {
                            'market': 'hk',
                            'symbol': s,
                            'lastPrice': m.get('lastPrice', 0),
                            'priceChangePct': m.get('priceChangePct', 0),
                            'highPrice': m.get('highPrice', 0),
                            'lowPrice': m.get('lowPrice', 0),
                            'quoteVolume': m.get('quoteVolume', 0),
                            'cnName': m.get('cnName') or stock_display_name('hk', s),
                        })
            except Exception:
                pass
        threads.append(threading.Thread(target=_load_hk_batch, daemon=True))

    if cn_clean:
        def _load_cn_batch():
            try:
                qmap = fetch_tencent_quotes_batch('cn', cn_clean)
                for s, m in qmap.items():
                    if m and m.get('lastPrice'):
                        _put('cn', s, {
                            'market': 'cn',
                            'symbol': s,
                            'lastPrice': m.get('lastPrice', 0),
                            'priceChangePct': m.get('priceChangePct', 0),
                            'highPrice': m.get('highPrice', 0),
                            'lowPrice': m.get('lowPrice', 0),
                            'quoteVolume': m.get('quoteVolume', 0),
                            'cnName': m.get('cnName') or stock_display_name('cn', s),
                        })
            except Exception:
                pass
        threads.append(threading.Thread(target=_load_cn_batch, daemon=True))

    for t in threads:
        t.start()
    deadline = time.time() + 4.5
    for t in threads:
        t.join(timeout=max(0.05, deadline - time.time()))

    items = []
    for s in fut_clean:
        if ('futures', s) in out_map:
            items.append(out_map[('futures', s)])
    for s in spot_clean:
        if ('spot', s) in out_map:
            items.append(out_map[('spot', s)])
    for s in us_clean:
        if ('us', s) in out_map:
            items.append(out_map[('us', s)])
    for s in hk_clean:
        if ('hk', s) in out_map:
            items.append(out_map[('hk', s)])
    for s in cn_clean:
        if ('cn', s) in out_map:
            items.append(out_map[('cn', s)])

    payload = json.dumps({'items': items}, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    if items:
        with _cache_lock:
            _mem_cache[cache_key] = (time.time(), payload)
    return payload


def build_watchlist_overview(pairs):
    out = {}
    unique = []
    seen = set()
    for mkt, sym in pairs:
        if mkt not in ALL_MARKETS or not sym:
            continue
        k = f'{mkt}:{sym}'
        if k in seen:
            continue
        seen.add(k)
        unique.append((mkt, sym, k))
        if len(unique) >= 32:
            break

    if not unique:
        return json.dumps({'items': {}}, separators=(',', ':')).encode('utf-8')

    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as ex:
        futs = {ex.submit(_build_watchlist_overview_one, mkt, sym): k for mkt, sym, k in unique}
        for fut in concurrent.futures.as_completed(futs):
            k = futs[fut]
            try:
                out[k] = fut.result()
            except Exception:
                pass
    return json.dumps({'items': out}, separators=(',', ':')).encode('utf-8')


def build_mtf_status(market, symbol):
    """Fetch 15m / 1h / 4h / 1d EMA21/55/200 trend status + Previous Day High/Low (PDH/PDL)."""
    cache_key = f'mtf_{market}_{symbol}'
    mtf_ttl = 30 if market in STOCK_MARKETS else 20
    now = time.time()
    with _cache_lock:
        cached = _mem_cache.get(cache_key)
        if cached and (now - cached[0]) < mtf_ttl:
            return cached[1]

    tfs = ['15m', '1h', '4h', '1d']
    results = {}
    pdh_pdl = {'pdh': None, 'pdl': None, 'dayTime': None}
    missing_tfs = []

    # First reuse per-timeframe EMA summaries already warmed by the 24/7 Telegram monitor (0 extra upstream calls!)
    with _cache_lock:
        for tf in tfs:
            tf_ttl = 35 if tf == '15m' else 65
            hit = _mem_cache.get(f'mtf_tf_{market}_{symbol}_{tf}')
            if hit and (now - hit[0]) < tf_ttl and isinstance(hit[1], dict):
                results[tf] = hit[1]
                if tf == '1d':
                    pdh_pdl['pdh'] = hit[2]
                    pdh_pdl['pdl'] = hit[3]
            else:
                missing_tfs.append(tf)

    def summarize_bars(tf, bars):
        entry, pdh, pdl = _summarize_mtf_bars(tf, bars)
        if not entry:
            return
        results[tf] = entry
        if tf == '1d':
            pdh_pdl['pdh'] = pdh
            pdh_pdl['pdl'] = pdl
        _mem_cache_put(f'mtf_tf_{market}_{symbol}_{tf}', (time.time(), entry, pdh, pdl))

    if missing_tfs:
        if market in STOCK_MARKETS:
            # Share one 60m series across BOTH 1h and 4h (eliminates duplicate upstream pull!)
            need_stk = []
            if '15m' in missing_tfs:
                need_stk.append('15m')
            if '1h' in missing_tfs or '4h' in missing_tfs:
                need_stk.append('1h')
            if '1d' in missing_tfs:
                need_stk.append('1d')

            def fetch_stk_tf(tf):
                try:
                    res = fetch_us_history(symbol, tf) if market == 'us' else fetch_hk_cn_history(market, symbol, tf)
                    bars = res.get('candles') or []
                    if tf in missing_tfs:
                        summarize_bars(tf, bars)
                    if tf == '1h' and '4h' in missing_tfs and bars:
                        bars_4h = _resample_cn_session_bars(bars, '4h') if market == 'cn' else (_resample_hk_session_bars(bars, '4h') if market == 'hk' else resample_intraday(bars, INTERVAL_MS['4h']))
                        summarize_bars('4h', bars_4h)
                except Exception:
                    pass
            threads = [threading.Thread(target=fetch_stk_tf, args=(tf,)) for tf in need_stk]
            for t in threads:
                t.start()
            for t in threads:
                t.join(timeout=10)
        else:
            ep = 'fapi/v1/klines' if market == 'futures' else 'api/v3/klines'
            bases = (
                ['https://fapi.binance.com/']
                if market == 'futures'
                else ['https://api.binance.com/', 'https://data-api.binance.vision/']
            )

            def fetch_one(tf):
                q = f'{ep}?symbol={urllib.parse.quote(symbol)}&interval={tf}&limit=1000'
                try:
                    raw = fetch_json([b + q for b in bases], timeout=7)
                    if isinstance(raw, list):
                        bars = parse_binance_klines(raw)
                        summarize_bars(tf, bars)
                except Exception:
                    pass

            threads = [threading.Thread(target=fetch_one, args=(tf,)) for tf in missing_tfs]
            for t in threads:
                t.start()
            for t in threads:
                t.join(timeout=8)

    payload = {
        'symbol': symbol,
        'market': market,
        'timeframes': [results[tf] for tf in tfs if tf in results],
        'pdh': pdh_pdl['pdh'],
        'pdl': pdh_pdl['pdl'],
    }
    encoded = json.dumps(payload, separators=(',', ':')).encode('utf-8')
    _mem_cache_put(cache_key, (time.time(), encoded))
    return encoded


class RiskChartHandler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    disable_nagle_algorithm = True

    def log_message(self, fmt, *args):
        pass

    def _send_bytes(self, status, data, content_type, cache_control='no-cache'):
        use_gzip = (
            len(data) > 1024
            and 'gzip' in (self.headers.get('Accept-Encoding') or '').lower()
        )
        body = gzip.compress(data, compresslevel=3) if use_gzip else data
        self.send_response(status)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(body)))
        if use_gzip:
            self.send_header('Content-Encoding', 'gzip')
        self.send_header('Cache-Control', cache_control)
        self.send_header('Connection', 'keep-alive')
        self.send_header('Keep-Alive', 'timeout=60, max=1000')
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type')
        self.end_headers()
        self.wfile.write(body)

    VERSIONED_ASSETS = ('styles.css', 'binance.js', 'indicators.js', 'sim-math.js', 'app.js')

    def _asset_ver_token(self, filename):
        fp = os.path.join(ROOT_DIR, filename)
        try:
            st = os.stat(fp)
            return f'{st.st_mtime_ns:x}-{st.st_size:x}'
        except Exception:
            return '0'

    def _send_static_cached(self, full_path, mime, query=''):
        st = os.stat(full_path)
        ver_tok = f'{st.st_mtime_ns:x}-{st.st_size:x}'
        is_index = os.path.basename(full_path) == 'index.html'
        if is_index:
            asset_vers = tuple(self._asset_ver_token(name) for name in self.VERSIONED_ASSETS)
            sig = (st.st_mtime_ns, st.st_size) + asset_vers
        else:
            asset_vers = ()
            sig = (st.st_mtime_ns, st.st_size)
        with _cache_lock:
            entry = _static_file_cache.get(full_path)
        if not entry or entry[0] != sig:
            with open(full_path, 'rb') as f:
                raw = f.read()
            if is_index:
                html_str = raw.decode('utf-8')
                for name, tok in zip(self.VERSIONED_ASSETS, asset_vers):
                    attr = 'href' if name.endswith('.css') else 'src'
                    html_str = html_str.replace(f'{attr}="./{name}"', f'{attr}="./{name}?v={tok}"')
                raw = html_str.encode('utf-8')
            gz = gzip.compress(raw, compresslevel=6) if len(raw) > 512 else None
            etag = f'"{ver_tok}"' if not is_index else f'"{ver_tok}-{"-".join(asset_vers)}"'
            entry = (sig, etag, raw, gz)
            with _cache_lock:
                _static_file_cache[full_path] = entry
        _, etag, raw, gz = entry

        qs = urllib.parse.parse_qs(query) if query else {}
        is_immutable_hit = (not is_index) and (qs.get('v', [''])[0] == ver_tok)
        cache_hdr = 'public, max-age=31536000, immutable' if is_immutable_hit else 'no-cache'

        inm = (self.headers.get('If-None-Match') or '').strip()
        if inm and (inm == etag or inm == f'W/{etag}'):
            self.send_response(304)
            self.send_header('ETag', etag)
            self.send_header('Cache-Control', cache_hdr)
            self.send_header('Vary', 'Accept-Encoding')
            self.end_headers()
            return

        use_gzip = gz is not None and 'gzip' in (self.headers.get('Accept-Encoding') or '').lower()
        body = gz if use_gzip else raw
        self.send_response(200)
        self.send_header('Content-Type', mime)
        self.send_header('Content-Length', str(len(body)))
        if use_gzip:
            self.send_header('Content-Encoding', 'gzip')
        self.send_header('ETag', etag)
        self.send_header('Cache-Control', cache_hdr)
        self.send_header('Vary', 'Accept-Encoding')
        self.send_header('Access-Control-Allow-Origin', '*')
        self.end_headers()
        self.wfile.write(body)

    def _send_precompressed(self, status, raw_data, gz_data, content_type, cache_control='no-cache'):
        use_gzip = (
            gz_data is not None
            and 'gzip' in (self.headers.get('Accept-Encoding') or '').lower()
        )
        body = gz_data if use_gzip else raw_data
        self.send_response(status)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(body)))
        if use_gzip:
            self.send_header('Content-Encoding', 'gzip')
        self.send_header('Cache-Control', cache_control)
        self.send_header('Connection', 'keep-alive')
        self.send_header('Keep-Alive', 'timeout=60, max=1000')
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type')
        self.end_headers()
        self.wfile.write(body)

    def _read_json_body(self):
        length = int(self.headers.get('Content-Length', '0') or '0')
        if length <= 0 or length > 1_000_000:
            return {}
        raw = self.rfile.read(length)
        return json.loads(raw.decode('utf-8'))

    def do_OPTIONS(self):
        self._send_bytes(204, b'', 'text/plain')

    def do_POST(self):
        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path == '/api/profiles':
            try:
                body = self._read_json_body()
                profiles = body.get('profiles') if isinstance(body, dict) and 'profiles' in body else body
                merged = save_profiles(profiles)
                self._send_bytes(200, json.dumps({'ok': True, 'count': len(merged)}, ensure_ascii=False).encode('utf-8'), 'application/json; charset=utf-8')
            except Exception as e:
                self._send_bytes(400, json.dumps({'error': str(e)}).encode('utf-8'), 'application/json')
            return
        if parsed.path == '/api/alerts':
            try:
                body = self._read_json_body()
                items = body.get('items') if isinstance(body, dict) else body
                saved = save_alerts(items)
                self._send_bytes(200, json.dumps({'ok': True, 'items': saved}, ensure_ascii=False, separators=(',', ':')).encode('utf-8'), 'application/json; charset=utf-8')
            except Exception as e:
                self._send_bytes(400, json.dumps({'error': str(e)}).encode('utf-8'), 'application/json')
            return
        if parsed.path == '/api/telegram/config':
            try:
                body = self._read_json_body()
                cfg = save_tg_config(body)
                self._send_bytes(200, json.dumps({
                    'ok': True,
                    'config': {
                        'enabled': cfg['enabled'],
                        'hasToken': bool(cfg['botToken']),
                        'maskedToken': mask_tg_token(cfg['botToken']),
                        'chatId': cfg['chatId'],
                        'priceAlerts': cfg['priceAlerts'],
                        'planAlerts': cfg.get('planAlerts', True),
                        'emaCross': cfg['emaCross'],
                        'emaTimeframes': cfg['emaTimeframes'],
                        'includePreAlert': cfg['includePreAlert'],
                        'simDigest': cfg.get('simDigest', False),
                        'simDigestTimes': cfg.get('simDigestTimes', ['08:15', '20:15']),
                    },
                }, ensure_ascii=False).encode('utf-8'), 'application/json; charset=utf-8')
            except Exception as e:
                self._send_bytes(400, json.dumps({'error': str(e)}).encode('utf-8'), 'application/json')
            return
        if parsed.path == '/api/telegram/sim-digest':
            try:
                body = self._read_json_body() or {}
                cfg = load_tg_config()
                tok = str(body.get('botToken') or '').strip() or cfg.get('botToken', '')
                cid = str(body.get('chatId') or '').strip() or cfg.get('chatId', '')
                dry_run = bool(body.get('dryRun'))
                push_items = _get_monitored_watchlist()
                if not push_items:
                    raise RuntimeError('推送列表为空，请先在自选列表中勾选监控品种')
                msg = _build_sim_digest_message(push_items, '手动试发')
                if not msg:
                    raise RuntimeError('暂无足够历史数据生成概率速报')
                if not dry_run:
                    if not tok or not cid:
                        raise RuntimeError('请先填写 Bot Token 和 Chat ID')
                    send_telegram_text(tok, cid, msg)
                    _tg_runtime['lastSignalText'] = f'概率速报试发 ({len(push_items)}品种)'
                    _tg_runtime['lastError'] = ''
                self._send_bytes(200, json.dumps({'ok': True, 'count': len(push_items), 'preview': msg}, ensure_ascii=False).encode('utf-8'), 'application/json; charset=utf-8')
            except Exception as e:
                self._send_bytes(400, json.dumps({'error': str(e)}, ensure_ascii=False).encode('utf-8'), 'application/json; charset=utf-8')
            return
        if parsed.path == '/api/telegram/detect-chat':
            try:
                body = self._read_json_body()
                cfg = load_tg_config()
                tok = str((body or {}).get('botToken') or '').strip() or cfg.get('botToken', '')
                if not tok:
                    raise RuntimeError('请先填写 Bot Token')
                chat_id, label = detect_telegram_chat(tok)
                self._send_bytes(200, json.dumps({'ok': True, 'chatId': chat_id, 'label': label}, ensure_ascii=False).encode('utf-8'), 'application/json; charset=utf-8')
            except Exception as e:
                self._send_bytes(400, json.dumps({'error': str(e)}, ensure_ascii=False).encode('utf-8'), 'application/json; charset=utf-8')
            return
        if parsed.path == '/api/telegram/test':
            try:
                body = self._read_json_body()
                cfg = load_tg_config()
                tok = str((body or {}).get('botToken') or '').strip() or cfg.get('botToken', '')
                cid = str((body or {}).get('chatId') or '').strip() or cfg.get('chatId', '')
                if not tok or not cid:
                    raise RuntimeError('请先填写 Bot Token 和 Chat ID')
                push_items = _get_monitored_watchlist()
                wl_cnt = len(push_items)
                active_al = len([a for a in load_alerts() if not a.get('triggered')])
                tfs = cfg.get('emaTimeframes') or list(VALID_EMA_TFS)
                tf_badges = {'15m': '⚪️15m', '1h': '🩵1h', '4h': '🟣4h', '1d': '🟨1d'}
                tf_line = '  '.join(tf_badges.get(t, t) for t in tfs) or '未勾选'
                preview_syms = ', '.join(f'{s.replace("USDT", "")}({_mkt_cn(m)})' for m, s in push_items[:6])
                if wl_cnt > 6:
                    preview_syms += f' 等{wl_cnt}个'
                msg = (
                    f'✅ <b>RiskChart Pro Telegram 推送连接成功！</b>\n'
                    f'📡 24h VPS 状态：{"🟢 运行中" if cfg.get("enabled") else "⚪️ 已就绪（请勾选开启并保存）"}\n'
                    f'🔔 价格预警：活跃 {active_al} 条\n'
                    f'📋 推送列表：{wl_cnt} 个品种' + (f'（{html.escape(preview_syms)}）' if preview_syms else '') + '\n'
                    f'🎨 周期色标：{tf_line}\n'
                    f'🧭 方向图标：🔵 ▲ 多头金叉  |  🟠 ▼ 空头死叉\n'
                    f'⏰ {_fmt_bj_time()}'
                )
                send_telegram_text(tok, cid, msg)
                self._send_bytes(200, json.dumps({'ok': True}, ensure_ascii=False).encode('utf-8'), 'application/json; charset=utf-8')
            except Exception as e:
                self._send_bytes(400, json.dumps({'error': str(e)}, ensure_ascii=False).encode('utf-8'), 'application/json; charset=utf-8')
            return
        if parsed.path == '/api/journal':
            try:
                body = self._read_json_body()
                items = load_journal()
                entry = {
                    'id': body.get('id') or f'j_{int(time.time() * 1000)}',
                    'createdAt': body.get('createdAt') or int(time.time() * 1000),
                    'symbol': str(body.get('symbol', 'BTCUSDT'))[:20],
                    'market': str(body.get('market', 'futures'))[:12],
                    'interval': str(body.get('interval', '1h'))[:8],
                    'side': str(body.get('side', 'long'))[:8],
                    'entry': float(body.get('entry', 0)),
                    'sl': float(body.get('sl', 0)),
                    'tp': float(body.get('tp', 0)),
                    'notional': float(body.get('notional', 0)),
                    'riskUsdt': float(body.get('riskUsdt', 0)),
                    'rr': float(body.get('rr', 0)),
                    'pyrRatio': str(body.get('pyrRatio', '5:3:2'))[:12],
                    'note': str(body.get('note', ''))[:240],
                    'status': str(body.get('status', 'open'))[:12],
                    'realizedR': body.get('realizedR', None),
                    'realizedUsdt': body.get('realizedUsdt', None),
                }
                items.insert(0, entry)
                if len(items) > 500:
                    items = items[:500]
                save_journal(items)
                self._send_bytes(200, json.dumps({'ok': True, 'entry': entry}, ensure_ascii=False).encode('utf-8'), 'application/json; charset=utf-8')
            except Exception as e:
                self._send_bytes(400, json.dumps({'error': str(e)}).encode('utf-8'), 'application/json')
            return
        self._send_bytes(404, b'{"error":"not found"}', 'application/json')

    def do_PATCH(self):
        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path.startswith('/api/journal/'):
            item_id = parsed.path[len('/api/journal/'):]
            try:
                body = self._read_json_body()
                items = load_journal()
                updated = None
                for it in items:
                    if it.get('id') == item_id:
                        for k in ('status', 'realizedR', 'realizedUsdt', 'note'):
                            if k in body:
                                it[k] = body[k]
                        it['updatedAt'] = int(time.time() * 1000)
                        updated = it
                        break
                if not updated:
                    self._send_bytes(404, b'{"error":"not found"}', 'application/json')
                    return
                save_journal(items)
                self._send_bytes(200, json.dumps({'ok': True, 'entry': updated}, ensure_ascii=False).encode('utf-8'), 'application/json; charset=utf-8')
            except Exception as e:
                self._send_bytes(400, json.dumps({'error': str(e)}).encode('utf-8'), 'application/json')
            return
        self._send_bytes(404, b'{"error":"not found"}', 'application/json')

    def do_DELETE(self):
        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path.startswith('/api/journal/'):
            item_id = parsed.path[len('/api/journal/'):]
            items = load_journal()
            next_items = [it for it in items if it.get('id') != item_id]
            save_journal(next_items)
            self._send_bytes(200, b'{"ok":true}', 'application/json')
            return
        self._send_bytes(404, b'{"error":"not found"}', 'application/json')

    def do_GET(self):
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path

        if path == '/api/health':
            payload = json.dumps({'ok': True, 'ts': int(time.time() * 1000)}).encode('utf-8')
            self._send_bytes(200, payload, 'application/json; charset=utf-8')
            return

        if path == '/api/profiles':
            data = load_profiles()
            self._send_bytes(200, json.dumps({'profiles': data}, ensure_ascii=False, separators=(',', ':')).encode('utf-8'), 'application/json; charset=utf-8')
            return

        if path == '/api/alerts':
            items = load_alerts()
            self._send_bytes(200, json.dumps({'items': items}, ensure_ascii=False, separators=(',', ':')).encode('utf-8'), 'application/json; charset=utf-8')
            return

        if path == '/api/telegram/config':
            cfg = load_tg_config()
            active_alerts = len([a for a in load_alerts() if not a.get('triggered')])
            push_items = _get_monitored_watchlist()
            open_plans = _get_open_plan_profiles()
            self._send_bytes(200, json.dumps({
                'config': {
                    'enabled': cfg['enabled'],
                    'hasToken': bool(cfg['botToken']),
                    'maskedToken': mask_tg_token(cfg['botToken']),
                    'chatId': cfg['chatId'],
                    'priceAlerts': cfg['priceAlerts'],
                    'planAlerts': cfg.get('planAlerts', True),
                    'emaCross': cfg['emaCross'],
                    'emaTimeframes': cfg['emaTimeframes'],
                    'includePreAlert': cfg['includePreAlert'],
                    'simDigest': cfg.get('simDigest', False),
                    'simDigestTimes': cfg.get('simDigestTimes', ['08:15', '20:15']),
                },
                'stats': {
                    'activeAlerts': active_alerts,
                    'openPlanCount': len(open_plans),
                    'watchlistCount': len(push_items),
                    'pushItems': [{'market': m, 'symbol': s} for m, s in push_items],
                    'lastCheckTs': _tg_runtime['lastCheckTs'],
                    'lastEmaScanTs': _tg_runtime['lastEmaScanTs'],
                    'lastSignalText': _tg_runtime['lastSignalText'],
                    'lastError': _tg_runtime['lastError'],
                },
            }, ensure_ascii=False).encode('utf-8'), 'application/json; charset=utf-8')
            return

        if path == '/api/journal':
            items = load_journal()
            self._send_bytes(200, json.dumps({'items': items}, ensure_ascii=False).encode('utf-8'), 'application/json; charset=utf-8')
            return

        if path == '/api/oi':
            qs = urllib.parse.parse_qs(parsed.query)
            symbol = (qs.get('symbol', ['BTCUSDT'])[0] or 'BTCUSDT').upper().strip()
            interval = (qs.get('interval', ['1h'])[0] or '1h').strip()
            period_map = {
                '1m': '5m', '3m': '5m', '5m': '5m',
                '15m': '15m', '30m': '30m',
                '1h': '1h', '2h': '2h', '4h': '4h',
                '6h': '6h', '12h': '12h',
                '1d': '1d', '3d': '1d', '1w': '1d', '1M': '1d',
            }
            period = period_map.get(interval, '1h')
            cache_key = f'oi_{symbol}_{period}'
            with _cache_lock:
                cached = _mem_cache.get(cache_key)
                if cached and (time.time() - cached[0]) < 15:
                    self._send_bytes(200, cached[1], 'application/json; charset=utf-8')
                    return
            try:
                hist_url = f'https://fapi.binance.com/futures/data/openInterestHist?symbol={urllib.parse.quote(symbol)}&period={period}&limit=500'
                live_url = f'https://fapi.binance.com/fapi/v1/openInterest?symbol={urllib.parse.quote(symbol)}'
                res_box = {'hist': [], 'live': None}

                def _fetch_hist():
                    try:
                        raw = fetch_json(hist_url, timeout=8)
                        if isinstance(raw, list):
                            res_box['hist'] = raw
                    except Exception:
                        pass

                def _fetch_live():
                    try:
                        raw = fetch_json(live_url, timeout=6)
                        if isinstance(raw, dict):
                            res_box['live'] = raw
                    except Exception:
                        pass

                t1 = threading.Thread(target=_fetch_hist)
                t2 = threading.Thread(target=_fetch_live)
                t1.start()
                t2.start()
                t1.join(timeout=8.5)
                t2.join(timeout=6.5)

                items = []
                for row in res_box['hist']:
                    try:
                        ts = int(row.get('timestamp', 0))
                        qty = float(row.get('sumOpenInterest', 0))
                        val = float(row.get('sumOpenInterestValue', 0))
                        if ts > 0 and (qty > 0 or val > 0):
                            items.append([ts, qty, val])
                    except Exception:
                        continue
                items.sort(key=lambda x: x[0])

                live_qty = None
                live_time = None
                if res_box['live'] and res_box['live'].get('openInterest') is not None:
                    try:
                        live_qty = float(res_box['live']['openInterest'])
                        live_time = int(res_box['live'].get('time') or int(time.time() * 1000))
                    except Exception:
                        pass

                payload = json.dumps({
                    'symbol': symbol,
                    'period': period,
                    'liveQty': live_qty,
                    'liveTime': live_time,
                    'items': items,
                }, separators=(',', ':')).encode('utf-8')
                with _cache_lock:
                    _mem_cache[cache_key] = (time.time(), payload)
                self._send_bytes(200, payload, 'application/json; charset=utf-8')
            except Exception as e:
                self._send_bytes(502, json.dumps({'error': str(e)}).encode('utf-8'), 'application/json')
            return

        if path == '/api/watchlist/quotes':
            qs = urllib.parse.parse_qs(parsed.query)
            fut_syms = [s.strip().upper() for s in (qs.get('futures', [''])[0] or '').split(',') if s.strip()]
            spot_syms = [s.strip().upper() for s in (qs.get('spot', [''])[0] or '').split(',') if s.strip()]
            us_syms = [s.strip().upper() for s in (qs.get('us', [''])[0] or '').split(',') if s.strip()]
            hk_syms = [s.strip().upper() for s in (qs.get('hk', [''])[0] or '').split(',') if s.strip()]
            cn_syms = [s.strip().upper() for s in (qs.get('cn', [''])[0] or '').split(',') if s.strip()]
            prepost = (qs.get('prepost', ['0'])[0] or '0') in ('1', 'true', 'yes')
            try:
                data = build_watchlist_quotes(fut_syms, spot_syms, us_syms, prepost=prepost, hk_syms=hk_syms, cn_syms=cn_syms)
                self._send_bytes(200, data, 'application/json; charset=utf-8')
            except Exception as e:
                self._send_bytes(502, json.dumps({'error': str(e)}).encode('utf-8'), 'application/json')
            return

        if path == '/api/watchlist/overview':
            qs = urllib.parse.parse_qs(parsed.query)
            raw_items = (qs.get('items', [''])[0] or '').strip()
            pairs = []
            for tok in raw_items.split(','):
                tok = tok.strip()
                if ':' not in tok:
                    continue
                mkt, sym = tok.split(':', 1)
                m_clean = mkt.strip().lower()
                s_clean = normalize_stock_symbol(m_clean, sym) if m_clean in ('hk', 'cn') else sym.strip().upper()
                pairs.append((m_clean, s_clean))
            try:
                data = build_watchlist_overview(pairs)
                self._send_bytes(200, data, 'application/json; charset=utf-8')
            except Exception as e:
                self._send_bytes(502, json.dumps({'error': str(e)}).encode('utf-8'), 'application/json')
            return

        if path == '/api/mtf':
            qs = urllib.parse.parse_qs(parsed.query)
            market = (qs.get('market', ['futures'])[0] or 'futures').lower()
            symbol = (qs.get('symbol', ['BTCUSDT'])[0] or 'BTCUSDT').upper()
            if market in ('hk', 'cn'):
                symbol = normalize_stock_symbol(market, symbol)
            try:
                data = build_mtf_status(market, symbol)
                self._send_bytes(200, data, 'application/json; charset=utf-8')
            except Exception as e:
                self._send_bytes(502, json.dumps({'error': str(e)}).encode('utf-8'), 'application/json')
            return

        if path == '/api/daily_sim':
            qs = urllib.parse.parse_qs(parsed.query)
            market = (qs.get('market', ['futures'])[0] or 'futures').lower()
            symbol = (qs.get('symbol', ['BTCUSDT'])[0] or 'BTCUSDT').upper()
            horizon = (qs.get('horizon', ['day'])[0] or 'day').lower()
            summary_only = (qs.get('summary', ['0'])[0] or '0') in ('1', 'true', 'yes')
            if horizon not in ('day', 'week'):
                horizon = 'day'
            if market not in ('futures', 'spot', 'us') or not symbol:
                self._send_bytes(400, b'{"error":"invalid parameters"}', 'application/json')
                return
            sim_ram_key = f'sim_ram_{horizon}_{market}_{symbol}'
            with _cache_lock:
                cached = _mem_cache.get(sim_ram_key)
                if cached and (time.time() - cached[0]) < 60:
                    if summary_only:
                        sum_bytes = cached[3] if len(cached) > 3 else None
                        if sum_bytes is not None:
                            self._send_bytes(200, sum_bytes, 'application/json; charset=utf-8')
                            return
                    else:
                        self._send_precompressed(200, cached[1], cached[2], 'application/json; charset=utf-8')
                        return
            owner = False
            with _inflight_lock:
                ev = _inflight_history.get(sim_ram_key)
                if ev is None:
                    ev = threading.Event()
                    _inflight_history[sim_ram_key] = ev
                    owner = True
            if not owner:
                ev.wait(timeout=20.0)
                with _cache_lock:
                    cached = _mem_cache.get(sim_ram_key)
                    if cached and (time.time() - cached[0]) < 60:
                        if summary_only and len(cached) > 3 and cached[3] is not None:
                            self._send_bytes(200, cached[3], 'application/json; charset=utf-8')
                            return
                        if not summary_only:
                            self._send_precompressed(200, cached[1], cached[2], 'application/json; charset=utf-8')
                            return
            try:
                if horizon == 'week':
                    res = build_weekly_sim(market, symbol)
                else:
                    res = build_daily_sim(market, symbol)
                payload = json.dumps(res, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
                gz_payload = gzip.compress(payload, compresslevel=3) if len(payload) > 1024 else None
                sum_obj = _compute_sim_summary_py(res)
                sum_bytes = json.dumps({
                    'symbol': symbol,
                    'market': market,
                    'horizon': horizon,
                    'summary': sum_obj,
                }, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
                _mem_cache_put(sim_ram_key, (time.time(), payload, gz_payload, sum_bytes))
                if summary_only:
                    self._send_bytes(200, sum_bytes, 'application/json; charset=utf-8')
                else:
                    self._send_precompressed(200, payload, gz_payload, 'application/json; charset=utf-8')
            except Exception as e:
                self._send_bytes(502, json.dumps({'error': str(e)}).encode('utf-8'), 'application/json')
            finally:
                if owner:
                    with _inflight_lock:
                        ev_done = _inflight_history.pop(sim_ram_key, None)
                        if ev_done:
                            ev_done.set()
            return

        if path == '/api/crypto/catalog':
            qs = urllib.parse.parse_qs(parsed.query)
            mkt = (qs.get('market', ['futures'])[0] or 'futures').lower()
            mkt = 'spot' if mkt == 'spot' else 'futures'
            force = (qs.get('force', ['0'])[0] or '0') in ('1', 'true', 'yes')
            try:
                items = build_crypto_catalog(mkt, force_refresh=force)
                raw_b, gz_b = _get_catalog_bytes(f'crypto_catalog_{mkt}_v1', items)
                self._send_precompressed(200, raw_b, gz_b, 'application/json; charset=utf-8')
            except Exception as e:
                self._send_bytes(502, json.dumps({'error': str(e)}).encode('utf-8'), 'application/json')
            return

        if path == '/api/us/catalog':
            try:
                items = build_us_catalog()
                raw_b, gz_b = _get_catalog_bytes('us_catalog_v1', items)
                self._send_precompressed(200, raw_b, gz_b, 'application/json; charset=utf-8')
            except Exception as e:
                self._send_bytes(502, json.dumps({'error': str(e)}).encode('utf-8'), 'application/json')
            return

        if path == '/api/stock/catalog':
            qs = urllib.parse.parse_qs(parsed.query)
            mkt = (qs.get('market', ['us'])[0] or 'us').lower()
            if mkt not in STOCK_MARKETS:
                self._send_bytes(400, b'{"error":"invalid stock market"}', 'application/json')
                return
            try:
                items = build_us_catalog() if mkt == 'us' else build_hk_cn_catalog(mkt)
                raw_b, gz_b = _get_catalog_bytes(f'{mkt}_catalog_v1', items)
                self._send_precompressed(200, raw_b, gz_b, 'application/json; charset=utf-8')
            except Exception as e:
                self._send_bytes(502, json.dumps({'error': str(e)}).encode('utf-8'), 'application/json')
            return

        if path == '/api/stock/search':
            qs = urllib.parse.parse_qs(parsed.query)
            mkt = (qs.get('market', ['us'])[0] or 'us').lower()
            q = (qs.get('q', [''])[0] or '').strip()
            if mkt not in STOCK_MARKETS:
                self._send_bytes(400, b'{"error":"invalid stock market"}', 'application/json')
                return
            try:
                items = search_us_symbols(q) if mkt == 'us' else search_hk_cn_symbols(mkt, q)
                self._send_bytes(200, json.dumps({'items': items}, ensure_ascii=False, separators=(',', ':')).encode('utf-8'), 'application/json; charset=utf-8')
            except Exception as e:
                self._send_bytes(502, json.dumps({'error': str(e)}).encode('utf-8'), 'application/json')
            return

        if path == '/api/stock/quote':
            qs = urllib.parse.parse_qs(parsed.query)
            mkt = (qs.get('market', ['us'])[0] or 'us').lower()
            symbol = (qs.get('symbol', [''])[0] or '').upper()
            prepost = (qs.get('prepost', ['0'])[0] or '0') in ('1', 'true', 'yes')
            if mkt not in STOCK_MARKETS or not symbol:
                self._send_bytes(400, b'{"error":"invalid parameters"}', 'application/json')
                return
            try:
                meta = fetch_stock_quote(mkt, symbol, prepost=prepost)
                self._send_bytes(200, json.dumps(meta, ensure_ascii=False, separators=(',', ':')).encode('utf-8'), 'application/json; charset=utf-8')
            except Exception as e:
                self._send_bytes(502, json.dumps({'error': str(e)}).encode('utf-8'), 'application/json')
            return

        if path == '/api/stock/quotes':
            qs = urllib.parse.parse_qs(parsed.query)
            mkt = (qs.get('market', ['us'])[0] or 'us').lower()
            raw_syms = (qs.get('symbols', [''])[0] or '').strip()
            prepost = (qs.get('prepost', ['0'])[0] or '0') in ('1', 'true', 'yes')
            syms = [s.strip().upper() for s in raw_syms.split(',') if s.strip()][:40]
            if mkt not in STOCK_MARKETS:
                self._send_bytes(400, b'{"error":"invalid stock market"}', 'application/json')
                return
            if not syms:
                self._send_bytes(200, b'{"items":[]}', 'application/json; charset=utf-8')
                return
            try:
                if mkt == 'us':
                    data = build_watchlist_quotes([], [], syms, prepost=prepost)
                elif mkt == 'hk':
                    data = build_watchlist_quotes([], [], [], hk_syms=syms)
                else:
                    data = build_watchlist_quotes([], [], [], cn_syms=syms)
                self._send_bytes(200, data, 'application/json; charset=utf-8')
            except Exception as e:
                self._send_bytes(502, json.dumps({'error': str(e)}).encode('utf-8'), 'application/json')
            return

        if path == '/api/us/search':
            qs = urllib.parse.parse_qs(parsed.query)
            q = (qs.get('q', [''])[0] or '').strip()
            try:
                items = search_us_symbols(q)
                self._send_bytes(200, json.dumps({'items': items}, ensure_ascii=False, separators=(',', ':')).encode('utf-8'), 'application/json; charset=utf-8')
            except Exception as e:
                self._send_bytes(502, json.dumps({'error': str(e)}).encode('utf-8'), 'application/json')
            return

        if path == '/api/us/quote':
            qs = urllib.parse.parse_qs(parsed.query)
            symbol = (qs.get('symbol', ['NVDA'])[0] or 'NVDA').upper()
            prepost = (qs.get('prepost', ['0'])[0] or '0') in ('1', 'true', 'yes')
            try:
                meta = fetch_us_quote(symbol, prepost=prepost)
                self._send_bytes(200, json.dumps(meta, ensure_ascii=False, separators=(',', ':')).encode('utf-8'), 'application/json; charset=utf-8')
            except Exception as e:
                self._send_bytes(502, json.dumps({'error': str(e)}).encode('utf-8'), 'application/json')
            return

        if path == '/api/us/quotes':
            qs = urllib.parse.parse_qs(parsed.query)
            raw_syms = (qs.get('symbols', [''])[0] or '').strip()
            prepost = (qs.get('prepost', ['0'])[0] or '0') in ('1', 'true', 'yes')
            syms = [s.strip().upper() for s in raw_syms.split(',') if s.strip()][:40]
            if not syms:
                self._send_bytes(200, b'{"items":[]}', 'application/json; charset=utf-8')
                return
            cn_lookup = {s: cn for s, cn, _ in US_CURATED}
            results = {}

            def _load_us_one(sym):
                try:
                    m = fetch_us_quote(sym, prepost=prepost)
                    if m and m.get('lastPrice'):
                        results[sym] = {
                            'symbol': sym,
                            'lastPrice': m.get('lastPrice', 0),
                            'priceChangePct': m.get('priceChangePct', 0),
                            'highPrice': m.get('highPrice', 0),
                            'lowPrice': m.get('lowPrice', 0),
                            'quoteVolume': m.get('quoteVolume', 0),
                            'cnName': cn_lookup.get(sym) or m.get('shortName') or '',
                            'marketState': m.get('marketState') or '',
                        }
                except Exception:
                    pass

            threads = [threading.Thread(target=_load_us_one, args=(s,)) for s in syms]
            for t in threads:
                t.start()
            for t in threads:
                t.join(timeout=4.5)
            ordered = [results[s] for s in syms if s in results]
            self._send_bytes(200, json.dumps({'items': ordered}, ensure_ascii=False, separators=(',', ':')).encode('utf-8'), 'application/json; charset=utf-8')
            return

        # Full / Fast-Tail / Incremental history endpoint (pre-gzipped RAM cache + in-flight deduplication)
        if path == '/api/history':
            qs = urllib.parse.parse_qs(parsed.query)
            market = (qs.get('market', ['futures'])[0] or 'futures').lower()
            symbol = (qs.get('symbol', ['BTCUSDT'])[0] or 'BTCUSDT').upper()
            interval = qs.get('interval', ['1h'])[0] or '1h'
            prepost = (qs.get('prepost', ['0'])[0] or '0') in ('1', 'true', 'yes')
            raw_limit = (qs.get('limit', [''])[0] or '').strip()
            raw_since = (qs.get('since', [''])[0] or '').strip()
            req_limit = None
            req_since = None
            if raw_limit.isdigit():
                req_limit = max(60, min(1500, int(raw_limit)))
            if raw_since.isdigit():
                req_since = int(raw_since)
            if market not in ALL_MARKETS or interval not in INTERVAL_MS:
                self._send_bytes(400, b'{"error":"invalid parameters"}', 'application/json')
                return
            if market in ('hk', 'cn'):
                symbol = normalize_stock_symbol(market, symbol)
                prepost = False
            hist_ram_key = f'hist_ram_{market}_{symbol}_{interval}_{int(prepost)}'
            ram_ttl = 90 if interval in ('1d', '3d', '1w', '1M') else (45 if interval in ('30m', '1h', '2h', '4h', '6h', '12h') else 15)

            with _cache_lock:
                cached = _mem_cache.get(hist_ram_key)
                if cached and (time.time() - cached[0]) < ram_ttl:
                    if req_since is not None and len(cached) > 3 and isinstance(cached[3], dict):
                        res_obj = cached[3]
                        cutoff = req_since - INTERVAL_MS.get(interval, 3_600_000)
                        delta = [b for b in (res_obj.get('candles') or []) if b[0] >= cutoff]
                        out = {
                            'symbol': symbol,
                            'market': market,
                            'interval': interval,
                            'incremental': True,
                            'sources': res_obj.get('sources') or [],
                            'count': len(delta),
                            'candles': delta,
                        }
                        if res_obj.get('meta'):
                            out['meta'] = res_obj['meta']
                        self._send_bytes(200, json.dumps(out, ensure_ascii=False, separators=(',', ':')).encode('utf-8'), 'application/json; charset=utf-8')
                        return
                    if req_limit is not None and len(cached) > 3 and isinstance(cached[3], dict):
                        res_obj = cached[3]
                        all_bars = res_obj.get('candles') or []
                        sliced = all_bars[-req_limit:] if len(all_bars) > req_limit else all_bars
                        out = {
                            'symbol': symbol,
                            'market': market,
                            'interval': interval,
                            'partial': len(all_bars) > len(sliced),
                            'totalCount': len(all_bars),
                            'sources': res_obj.get('sources') or [],
                            'count': len(sliced),
                            'candles': sliced,
                        }
                        if res_obj.get('meta'):
                            out['meta'] = res_obj['meta']
                        self._send_bytes(200, json.dumps(out, ensure_ascii=False, separators=(',', ':')).encode('utf-8'), 'application/json; charset=utf-8')
                        return
                    if req_since is None and req_limit is None:
                        self._send_precompressed(200, cached[1], cached[2], 'application/json; charset=utf-8')
                        return

            # Fast incremental delta or compact first-paint request (bypasses multi-batch stitching!)
            if req_since is not None or req_limit is not None:
                try:
                    fast_res = build_fast_history_tail(
                        market, symbol, interval,
                        limit=req_limit or 300,
                        prepost=prepost,
                        since_ms=req_since,
                    )
                    payload = json.dumps(fast_res, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
                    self._send_bytes(200, payload, 'application/json; charset=utf-8')

                    # If cold fast first-paint was partial, warm full stitched history in background so stage-2 hits RAM in <1ms
                    if req_limit is not None and fast_res.get('partial'):
                        def _bg_warm_full():
                            with _inflight_lock:
                                if hist_ram_key in _inflight_history:
                                    return
                                ev_bg = threading.Event()
                                _inflight_history[hist_ram_key] = ev_bg
                            try:
                                if market == 'us':
                                    full_r = fetch_us_history(symbol, interval, prepost=prepost)
                                elif market in ('hk', 'cn'):
                                    full_r = fetch_hk_cn_history(market, symbol, interval)
                                else:
                                    full_r = build_full_history(market, symbol, interval)
                                p_full = json.dumps(full_r, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
                                gz_full = gzip.compress(p_full, compresslevel=3) if len(p_full) > 1024 else None
                                _mem_cache_put(hist_ram_key, (time.time(), p_full, gz_full, full_r))
                            except Exception:
                                pass
                            finally:
                                with _inflight_lock:
                                    ev_d = _inflight_history.pop(hist_ram_key, None)
                                    if ev_d:
                                        ev_d.set()
                        threading.Thread(target=_bg_warm_full, daemon=True).start()
                except Exception as e:
                    err = json.dumps({'error': str(e)}).encode('utf-8')
                    self._send_bytes(502, err, 'application/json; charset=utf-8')
                return

            # In-flight deduplication: if hover-prefetch or another request is already building this key, wait & share
            owner = False
            with _inflight_lock:
                ev = _inflight_history.get(hist_ram_key)
                if ev is None:
                    ev = threading.Event()
                    _inflight_history[hist_ram_key] = ev
                    owner = True
            if not owner:
                ev.wait(timeout=16.0)
                with _cache_lock:
                    cached = _mem_cache.get(hist_ram_key)
                    if cached and (time.time() - cached[0]) < ram_ttl:
                        self._send_precompressed(200, cached[1], cached[2], 'application/json; charset=utf-8')
                        return

            try:
                if market == 'us':
                    res = fetch_us_history(symbol, interval, prepost=prepost)
                elif market in ('hk', 'cn'):
                    res = fetch_hk_cn_history(market, symbol, interval)
                else:
                    res = build_full_history(market, symbol, interval)
                payload = json.dumps(res, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
                gz_payload = gzip.compress(payload, compresslevel=3) if len(payload) > 1024 else None
                _mem_cache_put(hist_ram_key, (time.time(), payload, gz_payload, res))
                self._send_precompressed(200, payload, gz_payload, 'application/json; charset=utf-8')
            except Exception as e:
                err = json.dumps({'error': str(e)}).encode('utf-8')
                self._send_bytes(502, err, 'application/json; charset=utf-8')
            finally:
                if owner:
                    with _inflight_lock:
                        ev_done = _inflight_history.pop(hist_ram_key, None)
                        if ev_done:
                            ev_done.set()
            return

        # Proxy Binance public market APIs
        for prefix, bases in ALLOWED_PREFIXES.items():
            if path.startswith(prefix):
                subpath = path[len(prefix):].lstrip('/')
                if subpath not in ALLOWED_PATHS:
                    self._send_bytes(403, b'{"error":"endpoint not allowed"}', 'application/json')
                    return
                query = f'?{parsed.query}' if parsed.query else ''
                cache_key = f'{prefix}{subpath}{query}'
                ttl = CACHE_TTL.get(subpath, 0)

                if ttl > 0:
                    with _cache_lock:
                        cached = _mem_cache.get(cache_key)
                        if cached and (time.time() - cached[0]) < ttl:
                            self._send_bytes(200, cached[1], 'application/json; charset=utf-8')
                            return

                urls = [f'{base}{subpath}{query}' for base in bases]
                try:
                    status, data = fetch_upstream(urls)
                    if ttl > 0 and status == 200:
                        with _cache_lock:
                            _mem_cache[cache_key] = (time.time(), data)
                    self._send_bytes(status, data, 'application/json; charset=utf-8')
                except Exception as e:
                    err_body = json.dumps({'error': str(e)}).encode('utf-8')
                    self._send_bytes(502, err_body, 'application/json; charset=utf-8')
                return

        # Static file serving
        rel_path = 'index.html' if path in ('/', '') else path.lstrip('/')
        full_path = os.path.abspath(os.path.join(ROOT_DIR, rel_path))
        if not full_path.startswith(ROOT_DIR) or not os.path.isfile(full_path):
            self._send_bytes(404, b'Not Found', 'text/plain; charset=utf-8')
            return

        mime, _ = mimetypes.guess_type(full_path)
        if not mime:
            mime = 'application/octet-stream'
        if mime.startswith('text/') or mime in ('application/javascript', 'application/json'):
            mime += '; charset=utf-8'

        self._send_static_cached(full_path, mime, parsed.query)


class RiskChartHTTPServer(ThreadingHTTPServer):
    # Prevent Linux TCP SYN 1s retransmits under concurrent burst loads (default backlog is only 5)
    request_queue_size = 128
    daemon_threads = True
    allow_reuse_address = True


def main():
    parser = argparse.ArgumentParser(description='Binance RiskChart Pro Server')
    parser.add_argument('--host', default='0.0.0.0', help='Bind host')
    parser.add_argument('--port', type=int, default=3100, help='Bind port')
    args = parser.parse_args()

    server = RiskChartHTTPServer((args.host, args.port), RiskChartHandler)
    print(f'RiskChart Pro v3 listening on http://{args.host}:{args.port}/', flush=True)
    # Warm US, HK, CN & crypto catalog caches asynchronously on startup so search is instant
    threading.Thread(target=build_us_catalog, daemon=True).start()
    threading.Thread(target=build_hk_cn_catalog, args=('hk',), daemon=True).start()
    threading.Thread(target=build_hk_cn_catalog, args=('cn',), daemon=True).start()
    threading.Thread(target=build_crypto_catalog, args=('futures',), daemon=True).start()
    threading.Thread(target=build_crypto_catalog, args=('spot',), daemon=True).start()
    # Start 24/7 Telegram price alert & 4h/1d EMA21xEMA200 cross monitor daemon
    threading.Thread(target=_telegram_monitor_loop, daemon=True).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == '__main__':
    main()
