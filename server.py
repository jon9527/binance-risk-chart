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
import gzip
import json
import mimetypes
import os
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
os.makedirs(CACHE_DIR, exist_ok=True)
_journal_lock = threading.Lock()
_profiles_lock = threading.Lock()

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

_mem_cache = {}
_cache_lock = threading.Lock()


def fetch_upstream(urls, timeout=10):
    last_err = None
    for url in urls:
        req = urllib.request.Request(
            url,
            headers={
                'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
                'Accept': 'application/json',
                'Accept-Encoding': 'gzip',
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                data = resp.read()
                if resp.headers.get('Content-Encoding') == 'gzip':
                    data = gzip.decompress(data)
                return resp.status, data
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


def fetch_binance_all_klines(market, symbol, interval, max_batches=6, end_time=None):
    """Fetch paginated klines backwards from Binance up to max_batches * 1000 bars."""
    ep = 'fapi/v1/klines' if market == 'futures' else 'api/v3/klines'
    bases = (
        ['https://fapi.binance.com/']
        if market == 'futures'
        else ['https://api.binance.com/', 'https://data-api.binance.vision/']
    )
    limit = 1000
    all_bars = []
    cursor_end = end_time

    for _ in range(max_batches):
        q = f'{ep}?symbol={urllib.parse.quote(symbol)}&interval={urllib.parse.quote(interval)}&limit={limit}'
        if cursor_end is not None:
            q += f'&endTime={int(cursor_end)}'
        try:
            raw = fetch_json([b + q for b in bases], timeout=9)
        except Exception:
            break
        if not isinstance(raw, list) or not raw:
            break
        bars = parse_binance_klines(raw)
        all_bars = bars + all_bars
        if len(bars) < limit:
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
        if o <= 0 or h <= 0 or l <= 0 or c <= 0:
            continue
        # Normalize daily/weekly timestamp to UTC 00:00:00 ms for clean deduplication
        t_ms = int(ts) * 1000
        if yahoo_interval == '1d':
            t_ms = (t_ms // 86_400_000) * 86_400_000
        bars.append([t_ms, float(o), float(h), float(l), float(c), float(v or 0)])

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


def parse_yahoo_chart_result(result, normalize_day=False):
    timestamps = result.get('timestamp') or []
    quote = (result.get('indicators', {}).get('quote') or [{}])[0]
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
        if o <= 0 or h <= 0 or l <= 0 or c <= 0:
            continue
        t_ms = int(ts) * 1000
        if normalize_day:
            t_ms = (t_ms // 86_400_000) * 86_400_000
        bars.append([t_ms, float(o), float(h), float(l), float(c), float(v or 0)])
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


def fetch_us_history(symbol, interval, prepost=False):
    """
    Fetch complete US Stock / ETF / Index K-lines from Yahoo Finance (Zero API Key):
    - 1d / 3d / 1w / 1M: FULL IPO-to-present daily history (e.g. AAPL 1980+, NVDA 1999+, TSLA 2010+)
    - 1h / 2h / 4h / 6h / 12h: 2 full years (730d) of hourly bars + clean resampling
    - 5m / 15m / 30m: 60 full trading days
    - 1m / 3m: 7 full trading days
    - prepost=True adds Yahoo includePrePost=true for extended-hours intraday K-lines
    """
    sym = symbol.upper().strip()
    now = int(time.time())
    safe_sym = sym.replace('^', 'IDX_').replace('/', '_').replace('.', '_')
    pp_flag = 'true' if prepost else 'false'
    pp_tag = '_pp' if prepost else ''

    if interval in ('1d', '3d', '1w', '1M'):
        cache_key = f'us_1d_full_{safe_sym}'
        cached = load_disk_cache(cache_key, 120)
        if cached and cached.get('bars'):
            daily_bars = cached['bars']
            meta = cached.get('meta') or {}
        else:
            url = (
                f'https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(sym)}'
                f'?interval=1d&period1=0&period2={now}'
            )
            data = fetch_json(url, timeout=14)
            res = data['chart']['result'][0]
            daily_bars = parse_yahoo_chart_result(res, normalize_day=True)
            meta = extract_us_meta(res, daily_bars)
            if daily_bars:
                save_disk_cache(cache_key, {'bars': daily_bars, 'meta': meta})
        bars = resample_bars(daily_bars, interval)
        src = 'Yahoo 美股全历史(IPO至今)'
    elif interval in ('1h', '2h', '4h', '6h', '12h'):
        cache_key = f'us_1h_730d_{safe_sym}{pp_tag}'
        cached = load_disk_cache(cache_key, 45)
        if cached and cached.get('bars'):
            h_bars = cached['bars']
            meta = cached.get('meta') or {}
        else:
            url = (
                f'https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(sym)}'
                f'?interval=60m&range=730d&includePrePost={pp_flag}'
            )
            data = fetch_json(url, timeout=14)
            res = data['chart']['result'][0]
            h_bars = parse_yahoo_chart_result(res, normalize_day=False)
            meta = extract_us_meta(res, None)
            if h_bars:
                save_disk_cache(cache_key, {'bars': h_bars, 'meta': meta})
        bars = h_bars if interval == '1h' else resample_intraday(h_bars, INTERVAL_MS[interval])
        src = f'Yahoo 美股(2年小时线{"·含盘前盘后" if prepost else ""})'
    elif interval in ('5m', '15m', '30m'):
        cache_key = f'us_{interval}_60d_{safe_sym}{pp_tag}'
        cached = load_disk_cache(cache_key, 20)
        if cached and cached.get('bars'):
            bars = cached['bars']
            meta = cached.get('meta') or {}
        else:
            url = (
                f'https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(sym)}'
                f'?interval={interval}&range=60d&includePrePost={pp_flag}'
            )
            data = fetch_json(url, timeout=12)
            res = data['chart']['result'][0]
            bars = parse_yahoo_chart_result(res, normalize_day=False)
            meta = extract_us_meta(res, None)
            if bars:
                save_disk_cache(cache_key, {'bars': bars, 'meta': meta})
        src = f'Yahoo 美股(60日分钟线{"·含盘前盘后" if prepost else ""})'
    else:  # 1m / 3m
        url = (
            f'https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(sym)}'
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


_us_catalog_refreshing = False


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
    Uses disk cache for older historical batches so switching symbols/timeframes is near-instant (<100ms),
    while ALWAYS fetching the freshest recent bars live from Binance.
    """
    is_macro = interval in ('1d', '1w', '1M')
    is_mid = interval in ('4h', '6h', '12h', '3d')

    # 1. Fetch fresh live tail from Binance (fast single request: 300 bars)
    fresh = fetch_binance_all_klines(market, symbol, interval, max_batches=1)
    sources = [f'Binance {market}']

    if not fresh:
        return {'candles': [], 'sources': sources}

    # Load or build cached older Binance primary history (for macro/mid timeframes)
    primary = fresh
    if is_macro or is_mid:
        prim_cache_key = f'prim_{market}_{symbol}_{interval}'
        cached_prim = load_disk_cache(prim_cache_key, 21600)  # 6h cache for older bars
        if cached_prim:
            primary = stitch_bars(cached_prim, fresh)
        else:
            older_batches = 3 if is_macro else 1
            older_prim = fetch_binance_all_klines(
                market, symbol, interval, max_batches=older_batches, end_time=fresh[0][0] - 1
            )
            if older_prim:
                save_disk_cache(prim_cache_key, older_prim)
                primary = stitch_bars(older_prim, fresh)

    # 2. If futures, backfill pre-futures history from Binance Spot if the spot symbol exists
    if market == 'futures' and (is_macro or is_mid):
        spot_sym = 'PAXGUSDT' if symbol in GOLD_SYMBOLS else symbol
        spot_cache_key = f'spot_{spot_sym}_{interval}'
        spot_bars = load_disk_cache(spot_cache_key, 43200)
        if spot_bars is None:
            spot_batches = 4 if is_macro else 2
            spot_bars = fetch_binance_all_klines(
                'spot', spot_sym, interval, max_batches=spot_batches, end_time=primary[0][0] - 1
            )
            if spot_bars:
                save_disk_cache(spot_cache_key, spot_bars)
        if spot_bars:
            primary = stitch_bars(spot_bars, primary)
            sources.insert(0, f'Binance Spot {spot_sym}')

    # 3. For Macro timeframes (1d / 1w / 1M), stitch complete multi-decade / full-cycle history!
    if is_macro:
        if symbol == 'BTCUSDT':
            try:
                y_daily = fetch_yahoo_ohlc('BTC-USD', '1d', 1410912000)  # 2014-09-17+
                bs_daily = fetch_bitstamp_btc_early()  # 2011-08-18 ~ 2014-09-16
                full_daily = stitch_bars(bs_daily, y_daily)
                older = resample_bars(full_daily, interval)
                if older:
                    primary = stitch_bars(older, primary)
                    sources.insert(0, 'Bitstamp+Yahoo BTC(2011+)')
            except Exception as e:
                print(f'[History] BTC macro stitch warn: {e}', flush=True)

        elif symbol in GOLD_SYMBOLS:
            try:
                y_daily = fetch_yahoo_ohlc('GC=F', '1d', 946684800)  # 2000-01-01+
                older = resample_bars(y_daily, interval)
                if older:
                    primary = stitch_bars(older, primary)
                    sources.insert(0, 'COMEX Gold(2000+)')
            except Exception as e:
                print(f'[History] Gold macro stitch warn: {e}', flush=True)

        elif symbol in SILVER_SYMBOLS:
            try:
                y_daily = fetch_yahoo_ohlc('SI=F', '1d', 946684800)  # 2000-01-01+
                older = resample_bars(y_daily, interval)
                if older:
                    primary = stitch_bars(older, primary)
                    sources.insert(0, 'COMEX Silver(2000+)')
            except Exception as e:
                print(f'[History] Silver macro stitch warn: {e}', flush=True)

        elif symbol == 'ETHUSDT':
            try:
                y_daily = fetch_yahoo_ohlc('ETH-USD', '1d', 1483228800)
                older = resample_bars(y_daily, interval)
                if older:
                    primary = stitch_bars(older, primary)
                    sources.insert(0, 'Yahoo ETH(2017+)')
            except Exception:
                pass

    return {
        'symbol': symbol,
        'market': market,
        'interval': interval,
        'sources': sources,
        'count': len(primary),
        'candles': primary,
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


def calc_ema_last(closes, period):
    if len(closes) < period:
        return None
    k = 2.0 / (period + 1)
    prev = sum(closes[:period]) / period
    for v in closes[period:]:
        prev = v * k + prev * (1.0 - k)
    return prev


def build_mtf_status(market, symbol):
    """Fetch 15m / 1h / 4h / 1d EMA21/55/200 trend status + Previous Day High/Low (PDH/PDL)."""
    cache_key = f'mtf_{market}_{symbol}'
    with _cache_lock:
        cached = _mem_cache.get(cache_key)
        if cached and (time.time() - cached[0]) < 15:
            return cached[1]

    tfs = ['15m', '1h', '4h', '1d']
    results = {}
    pdh_pdl = {'pdh': None, 'pdl': None, 'dayTime': None}

    def summarize_bars(tf, bars):
        if not bars or len(bars) < 25:
            return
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
        results[tf] = {
            'tf': tf,
            'close': last_c,
            'ema21': e21,
            'ema55': e55,
            'ema200': e200,
            'trend': trend,
        }
        if tf == '1d' and len(bars) >= 2:
            prev_day = bars[-2]
            pdh_pdl['pdh'] = float(prev_day[2])
            pdh_pdl['pdl'] = float(prev_day[3])
            pdh_pdl['dayTime'] = int(prev_day[0])

    if market == 'us':
        def fetch_us_tf(tf):
            try:
                res = fetch_us_history(symbol, tf)
                summarize_bars(tf, res.get('candles') or [])
            except Exception:
                pass
        threads = [threading.Thread(target=fetch_us_tf, args=(tf,)) for tf in tfs]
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
            q = f'{ep}?symbol={urllib.parse.quote(symbol)}&interval={tf}&limit=240'
            try:
                raw = fetch_json([b + q for b in bases], timeout=7)
                if isinstance(raw, list):
                    summarize_bars(tf, raw)
            except Exception:
                pass

        threads = [threading.Thread(target=fetch_one, args=(tf,)) for tf in tfs]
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
    with _cache_lock:
        _mem_cache[cache_key] = (time.time(), encoded)
    return encoded


class RiskChartHandler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, fmt, *args):
        pass

    def _send_bytes(self, status, data, content_type, cache_control='no-cache'):
        use_gzip = (
            len(data) > 1024
            and 'gzip' in (self.headers.get('Accept-Encoding') or '').lower()
        )
        body = gzip.compress(data, compresslevel=5) if use_gzip else data
        self.send_response(status)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(body)))
        if use_gzip:
            self.send_header('Content-Encoding', 'gzip')
        self.send_header('Cache-Control', cache_control)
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

        if path == '/api/mtf':
            qs = urllib.parse.parse_qs(parsed.query)
            market = (qs.get('market', ['futures'])[0] or 'futures').lower()
            symbol = (qs.get('symbol', ['BTCUSDT'])[0] or 'BTCUSDT').upper()
            try:
                data = build_mtf_status(market, symbol)
                self._send_bytes(200, data, 'application/json; charset=utf-8')
            except Exception as e:
                self._send_bytes(502, json.dumps({'error': str(e)}).encode('utf-8'), 'application/json')
            return

        if path == '/api/us/catalog':
            try:
                items = build_us_catalog()
                self._send_bytes(200, json.dumps({'items': items}, ensure_ascii=False, separators=(',', ':')).encode('utf-8'), 'application/json; charset=utf-8')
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

        # Full stitched history endpoint (with short 10s RAM cache + gzip for instant switching)
        if path == '/api/history':
            qs = urllib.parse.parse_qs(parsed.query)
            market = (qs.get('market', ['futures'])[0] or 'futures').lower()
            symbol = (qs.get('symbol', ['BTCUSDT'])[0] or 'BTCUSDT').upper()
            interval = qs.get('interval', ['1h'])[0] or '1h'
            prepost = (qs.get('prepost', ['0'])[0] or '0') in ('1', 'true', 'yes')
            if market not in ('futures', 'spot', 'us') or interval not in INTERVAL_MS:
                self._send_bytes(400, b'{"error":"invalid parameters"}', 'application/json')
                return
            hist_ram_key = f'hist_ram_{market}_{symbol}_{interval}_{int(prepost)}'
            with _cache_lock:
                cached = _mem_cache.get(hist_ram_key)
                if cached and (time.time() - cached[0]) < 12:
                    self._send_bytes(200, cached[1], 'application/json; charset=utf-8')
                    return
            try:
                res = fetch_us_history(symbol, interval, prepost=prepost) if market == 'us' else build_full_history(market, symbol, interval)
                payload = json.dumps(res, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
                with _cache_lock:
                    _mem_cache[hist_ram_key] = (time.time(), payload)
                self._send_bytes(200, payload, 'application/json; charset=utf-8')
            except Exception as e:
                err = json.dumps({'error': str(e)}).encode('utf-8')
                self._send_bytes(502, err, 'application/json; charset=utf-8')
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

        with open(full_path, 'rb') as f:
            content = f.read()
        self._send_bytes(200, content, mime, cache_control='no-cache')


def main():
    parser = argparse.ArgumentParser(description='Binance RiskChart Pro Server')
    parser.add_argument('--host', default='0.0.0.0', help='Bind host')
    parser.add_argument('--port', type=int, default=3100, help='Bind port')
    args = parser.parse_args()

    server = ThreadingHTTPServer((args.host, args.port), RiskChartHandler)
    print(f'RiskChart Pro v3 listening on http://{args.host}:{args.port}/', flush=True)
    # Warm US catalog cache asynchronously on startup so search is instant
    threading.Thread(target=build_us_catalog, daemon=True).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == '__main__':
    main()
