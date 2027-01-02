/**
 * Binance Public Market Data Client v2 (Zero API Key required)
 * - Auto-uses same-origin /api/binance proxy when hosted on RiskChart server (eliminates CORS & regional blocks)
 * - Automatically falls back to direct Binance public endpoints when opened via file://
 * - Supports full Binance USDT-M Futures & Spot symbol catalogs, 24h tickers, funding rate,
 *   infinite historical kline pagination (endTime), live WebSocket stream + REST polling fallback.
 */
(function (global) {
  const IS_HTTP_ORIGIN =
    typeof window !== 'undefined' &&
    (window.location.protocol === 'http:' || window.location.protocol === 'https:');

  const VALID_MARKETS = new Set(['futures', 'spot', 'us', 'hk', 'cn']);
  function normMarket(m) {
    return VALID_MARKETS.has(m) ? m : 'futures';
  }
  function isStockMarket(m) {
    return m === 'us' || m === 'hk' || m === 'cn';
  }

  function getRestBases(market) {
    const bases = [];
    if (IS_HTTP_ORIGIN) {
      bases.push(market === 'futures' ? '/api/binance/futures' : '/api/binance/spot');
    }
    if (market === 'futures') {
      bases.push('https://fapi.binance.com');
    } else {
      bases.push('https://api.binance.com', 'https://data-api.binance.vision');
    }
    return bases;
  }

  function getCombinedWsUrl(market, symbol, interval) {
    const sym = symbol.toLowerCase();
    if (market === 'futures') {
      // Binance Futures @kline pushes every 250ms with exact live OHLCV (avoids 100msg/s @aggTrade CPU/IPC flood)
      return `wss://fstream.binance.com/market/stream?streams=${sym}@kline_${interval}`;
    }
    // Spot @kline + 1Hz @miniTicker keeps live price snappy without high-frequency @aggTrade churn
    return `wss://stream.binance.com:9443/stream?streams=${sym}@kline_${interval}/${sym}@miniTicker`;
  }

  function intervalToMs(interval) {
    const map = {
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
    };
    return map[interval] || 3_600_000;
  }

  async function fetchJsonWithTimeout(url, timeoutMs = 8000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchMarketEndpoint(market, pathWithQuery, timeoutMs = 8000) {
    const bases = getRestBases(market);
    let lastErr = null;
    for (const base of bases) {
      try {
        return await fetchJsonWithTimeout(`${base}/${pathWithQuery}`, timeoutMs);
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error('All endpoints failed');
  }

  function parseKlines(raw) {
    return raw.map((k) => ({
      time: Number(k[0]),
      open: Number(k[1]),
      high: Number(k[2]),
      low: Number(k[3]),
      close: Number(k[4]),
      volume: Number(k[5]),
    }));
  }

  function generateDemoCandles(symbol, interval, count = 320) {
    const basePrices = {
      BTCUSDT: 86500,
      ETHUSDT: 3120,
      SOLUSDT: 185,
      BNBUSDT: 640,
      XRPUSDT: 2.18,
      DOGEUSDT: 0.315,
      SUIUSDT: 3.45,
    };
    const startPrice = basePrices[symbol] || 100;
    const stepMs = intervalToMs(interval);
    const now = Math.floor(Date.now() / stepMs) * stepMs;
    const candles = [];
    let price = startPrice * 0.94;
    let drift = 0.0002;
    let seed = symbol.split('').reduce((acc, c) => acc + c.charCodeAt(0), 0) + stepMs;

    function rand() {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    }

    for (let i = count - 1; i >= 0; i--) {
      const time = now - i * stepMs;
      if (i % 28 === 0) drift = (rand() - 0.48) * 0.0022;
      const vol = 0.0085 + rand() * 0.014;
      const open = price;
      const change = (rand() - 0.495 + drift * 5) * vol;
      const close = Math.max(open * 0.5, open * (1 + change));
      const high = Math.max(open, close) * (1 + rand() * vol * 0.65);
      const low = Math.min(open, close) * (1 - rand() * vol * 0.65);
      const volume = (0.4 + rand() * 2.2) * (1000000 / Math.max(1, startPrice));
      candles.push({ time, open, high, low, close, volume });
      price = close;
    }
    return candles;
  }

  const DIRECT_FAST_INTERVALS = new Set(['1m', '3m', '5m', '15m', '30m', '1h', '2h']);

  function mergeCandlesByTime(base, incoming) {
    if (!Array.isArray(base) || !base.length) return Array.isArray(incoming) ? incoming.map((c) => ({ ...c })) : [];
    if (!Array.isArray(incoming) || !incoming.length) return base.map((c) => ({ ...c }));
    const byT = new Map();
    for (let i = 0; i < base.length; i++) byT.set(base[i].time, { ...base[i] });
    for (let i = 0; i < incoming.length; i++) byT.set(incoming[i].time, { ...incoming[i] });
    return Array.from(byT.values()).sort((a, b) => a.time - b.time);
  }

  /**
   * Persistent IndexedDB K-line cache (60 most recent charts, compact 2D numeric arrays).
   * Enables ~2-5ms instant switching across sessions & page reloads, paired with <1KB ?since= delta sync.
   */
  const ChartCacheDB = (() => {
    const DB_NAME = 'riskchart_kline_cache_v1';
    const STORE = 'charts';
    const MAX_ENTRIES = 60;
    const MAX_AGE_MS = 7 * 86400_000;
    let dbPromise = null;
    let writeCounter = 0;

    function openDb() {
      if (dbPromise) return dbPromise;
      if (typeof indexedDB === 'undefined') return Promise.resolve(null);
      dbPromise = new Promise((resolve) => {
        try {
          const req = indexedDB.open(DB_NAME, 1);
          req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(STORE)) {
              db.createObjectStore(STORE, { keyPath: 'k' });
            }
          };
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => resolve(null);
        } catch (_) {
          resolve(null);
        }
      });
      return dbPromise;
    }

    async function get(key) {
      const db = await openDb();
      if (!db) return null;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(STORE, 'readonly');
          const req = tx.objectStore(STORE).get(key);
          req.onsuccess = () => {
            const rec = req.result;
            if (!rec || !Array.isArray(rec.b) || !rec.b.length) {
              resolve(null);
              return;
            }
            if (Date.now() - (rec.ts || 0) > MAX_AGE_MS) {
              resolve(null);
              return;
            }
            const needsCnDeepUpgrade = (key.startsWith('cn_') || key.startsWith('hk_')) && Number(rec.v || 0) < 4;
            resolve({
              ts: Number(rec.ts) || 0,
              candles: rec.b.map((r) => ({
                time: r[0],
                open: r[1],
                high: r[2],
                low: r[3],
                close: r[4],
                volume: r[5],
              })),
              sources: Array.isArray(rec.s) ? rec.s : [],
              meta: rec.m || null,
              isFull: Boolean(rec.f) && !needsCnDeepUpgrade,
            });
          };
          req.onerror = () => resolve(null);
        } catch (_) {
          resolve(null);
        }
      });
    }

    async function prune(db) {
      try {
        const tx = db.transaction(STORE, 'readwrite');
        const store = tx.objectStore(STORE);
        const allReq = store.getAll();
        allReq.onsuccess = () => {
          const rows = Array.isArray(allReq.result) ? allReq.result : [];
          if (rows.length <= MAX_ENTRIES) return;
          rows.sort((a, b) => (a.at || a.ts || 0) - (b.at || b.ts || 0));
          const toDel = rows.slice(0, rows.length - MAX_ENTRIES);
          for (const row of toDel) {
            try { store.delete(row.k); } catch (_) {}
          }
        };
      } catch (_) {}
    }

    function put(key, entry) {
      if (!entry || !Array.isArray(entry.candles) || !entry.candles.length) return;
      openDb().then((db) => {
        if (!db) return;
        try {
          const bars = entry.candles.length > 6000 ? entry.candles.slice(-6000) : entry.candles;
          const compact = bars.map((c) => [c.time, c.open, c.high, c.low, c.close, c.volume]);
          const tx = db.transaction(STORE, 'readwrite');
          tx.objectStore(STORE).put({
            k: key,
            v: 4,
            ts: entry.ts || Date.now(),
            at: Date.now(),
            b: compact,
            s: Array.isArray(entry.sources) ? entry.sources : [],
            m: entry.meta || null,
            f: Boolean(entry.isFull),
          });
          writeCounter += 1;
          if (writeCounter % 10 === 0) prune(db);
        } catch (_) {}
      });
    }

    return { get, put };
  })();

  class BinanceFeed {
    constructor() {
      this.ws = null;
      this.pollTimer = null;
      this.tickerTimer = null;
      this.wsReconnectTimer = null;
      this.stage2Timer = null;
      this.currentReqId = 0;
      this.catalogCache = {
        futures: { ts: 0, list: [] },
        spot: { ts: 0, list: [] },
        us: { ts: 0, list: [] },
        hk: { ts: 0, list: [] },
        cn: { ts: 0, list: [] },
      };
      this.catalogInFlight = {
        futures: null,
        spot: null,
        us: null,
        hk: null,
        cn: null,
      };
      // Instant client-side chart LRU cache (key -> { ts, candles, sources, meta })
      this.historyCache = new Map();
      // In-flight history fetch deduplication (hover-prefetch & click share one request)
      this.inflightHistory = new Map();
      this.prefetchActive = 0;
      // Watchlist real-time multi-market stream state
      this.wlSubId = 0;
      this.wlSockets = [];
      this.wlTimers = [];
    }

    unsubscribeWatchlist() {
      this.wlSubId += 1;
      for (const ws of this.wlSockets) {
        try {
          ws.onopen = null;
          ws.onmessage = null;
          ws.onerror = null;
          ws.onclose = null;
          ws.close();
        } catch (_) {}
      }
      this.wlSockets = [];
      for (const t of this.wlTimers) {
        clearInterval(t);
        clearTimeout(t);
      }
      this.wlTimers = [];
    }

    /**
     * Subscribes to live real-time ticker updates for ALL watchlist items across Futures, Spot & US Stocks.
     * - Crypto Futures & Spot: Binance combined @ticker WebSocket streams (~500ms-1s live ticks) with automatic VPS REST 2.5s fallback
     * - US Stocks: parallel batch /api/us/quotes every 4s (with optional extended hours)
     */
    subscribeWatchlist(items, prepost, onTick, onStatus) {
      this.unsubscribeWatchlist();
      const subId = this.wlSubId;
      if (!Array.isArray(items) || !items.length) {
        if (onStatus) onStatus('idle', '');
        return;
      }

      const futSyms = [];
      const spotSyms = [];
      const usSyms = [];
      const hkSyms = [];
      const cnSyms = [];
      for (const it of items) {
        if (!it || !it.symbol) continue;
        const sym = String(it.symbol).toUpperCase();
        if (it.market === 'futures') futSyms.push(sym);
        else if (it.market === 'spot') spotSyms.push(sym);
        else if (it.market === 'us') usSyms.push(sym);
        else if (it.market === 'hk') hkSyms.push(sym);
        else if (it.market === 'cn') cnSyms.push(sym);
      }

      const fetchFastCryptoQuotes = async (fSyms, sSyms, isSnapshot = false) => {
        if (!fSyms.length && !sSyms.length) return false;
        if (IS_HTTP_ORIGIN) {
          try {
            const qp = [];
            if (fSyms.length) qp.push(`futures=${encodeURIComponent(fSyms.join(','))}`);
            if (sSyms.length) qp.push(`spot=${encodeURIComponent(sSyms.join(','))}`);
            const res = await fetchJsonWithTimeout(`/api/watchlist/quotes?${qp.join('&')}`, 5500);
            if (subId !== this.wlSubId) return true;
            if (Array.isArray(res?.items) && res.items.length) {
              for (const item of res.items) {
                const lp = Number(item.lastPrice);
                if (!Number.isFinite(lp) || lp <= 0) continue;
                if (onTick) {
                  onTick(item.market, String(item.symbol).toUpperCase(), {
                    lastPrice: lp,
                    priceChangePct: Number(item.priceChangePct) || 0,
                    highPrice: Number(item.highPrice) || 0,
                    lowPrice: Number(item.lowPrice) || 0,
                    quoteVolume: Number(item.quoteVolume) || 0,
                    isSnapshot,
                  });
                }
              }
              return true;
            }
          } catch (_) {}
        }
        return false;
      };

      const startCryptoRestFallback = (market, syms) => {
        if (subId !== this.wlSubId) return;
        const symSet = new Set(syms);
        const tickerPath = market === 'futures' ? 'fapi/v1/ticker/24hr' : 'api/v3/ticker/24hr';
        let inFlight = false;
        const pollOnce = async () => {
          if (subId !== this.wlSubId || inFlight) return;
          inFlight = true;
          try {
            const okFast = await fetchFastCryptoQuotes(
              market === 'futures' ? syms : [],
              market === 'spot' ? syms : [],
              false
            );
            if (okFast) {
              if (onStatus) onStatus('live', '实时');
              return;
            }
            const list = await fetchMarketEndpoint(market, tickerPath, 6000);
            if (subId !== this.wlSubId || !Array.isArray(list)) return;
            for (const t of list) {
              if (!symSet.has(t.symbol)) continue;
              const lastPrice = Number(t.lastPrice);
              if (!Number.isFinite(lastPrice) || lastPrice <= 0) continue;
              if (onTick) {
                onTick(market, t.symbol, {
                  lastPrice,
                  priceChangePct: Number(t.priceChangePercent) || 0,
                  highPrice: Number(t.highPrice) || 0,
                  lowPrice: Number(t.lowPrice) || 0,
                  quoteVolume: Number(t.quoteVolume) || 0,
                });
              }
            }
            if (onStatus) onStatus('live', '实时');
          } catch (_) {
          } finally {
            inFlight = false;
          }
        };
        pollOnce();
        const tid = setInterval(pollOnce, 2500);
        this.wlTimers.push(tid);
      };

      const startCryptoWs = (market, syms) => {
        if (!syms.length) return;
        const streams = syms.map((s) => `${s.toLowerCase()}@ticker`).join('/');
        const urls = market === 'futures'
          ? [
              `wss://fstream.binance.com/market/stream?streams=${streams}`,
              `wss://fstream.binance.com/stream?streams=${streams}`,
            ]
          : [`wss://stream.binance.com:9443/stream?streams=${streams}`];

        let urlIdx = 0;
        let received = false;
        let fallbackStarted = false;

        const triggerFallback = () => {
          if (fallbackStarted || subId !== this.wlSubId) return;
          fallbackStarted = true;
          startCryptoRestFallback(market, syms);
        };

        const openSocket = () => {
          if (subId !== this.wlSubId) return;
          const wsUrl = urls[urlIdx];
          let ws;
          try {
            ws = new WebSocket(wsUrl);
          } catch (_) {
            triggerFallback();
            return;
          }
          this.wlSockets.push(ws);

          const watchdog = setTimeout(() => {
            if (received || subId !== this.wlSubId) return;
            try { ws.close(); } catch (_) {}
            if (urlIdx + 1 < urls.length) {
              urlIdx += 1;
              openSocket();
            } else {
              triggerFallback();
            }
          }, 3000);
          this.wlTimers.push(watchdog);

          ws.onmessage = (evt) => {
            if (subId !== this.wlSubId) return;
            if (!received) {
              received = true;
              clearTimeout(watchdog);
              if (onStatus) onStatus('ws', 'WS实时');
            }
            try {
              const env = JSON.parse(evt.data);
              const msg = env.data || env;
              if (!msg || !msg.s || !msg.c) return;
              const lastPrice = Number(msg.c);
              if (!Number.isFinite(lastPrice) || lastPrice <= 0) return;
              if (onTick) {
                onTick(market, String(msg.s).toUpperCase(), {
                  lastPrice,
                  priceChangePct: Number(msg.P) || 0,
                  highPrice: Number(msg.h) || 0,
                  lowPrice: Number(msg.l) || 0,
                  quoteVolume: Number(msg.q) || 0,
                });
              }
            } catch (_) {}
          };

          ws.onerror = () => {
            if (subId !== this.wlSubId) return;
            if (!received) {
              clearTimeout(watchdog);
              if (urlIdx + 1 < urls.length) {
                urlIdx += 1;
                openSocket();
              } else {
                triggerFallback();
              }
            }
          };

          ws.onclose = () => {
            if (subId !== this.wlSubId) return;
            if (received) {
              // Reconnect cleanly after brief backoff
              const reconn = setTimeout(() => {
                if (subId !== this.wlSubId) return;
                received = false;
                openSocket();
              }, 2000);
              this.wlTimers.push(reconn);
            }
          };
        };

        openSocket();
      };

      // Prime ALL crypto watchlist snapshots in ONE ultra-compact (<1.5 KB) targeted request (~250ms)
      if (futSyms.length || spotSyms.length) {
        fetchFastCryptoQuotes(futSyms, spotSyms, true).then((ok) => {
          if (ok || subId !== this.wlSubId) return;
          // Legacy fallback only when running standalone (file://) without RiskChart server
          for (const [market, syms] of [['futures', futSyms], ['spot', spotSyms]]) {
            if (!syms.length) continue;
            const initTickerPath = market === 'futures' ? 'fapi/v1/ticker/24hr' : 'api/v3/ticker/24hr';
            const symSet = new Set(syms);
            fetchMarketEndpoint(market, initTickerPath, 6000)
              .then((list) => {
                if (subId !== this.wlSubId || !Array.isArray(list)) return;
                for (const t of list) {
                  if (!symSet.has(t.symbol)) continue;
                  const lastPrice = Number(t.lastPrice);
                  if (!Number.isFinite(lastPrice) || lastPrice <= 0) continue;
                  if (onTick) {
                    onTick(market, t.symbol, {
                      lastPrice,
                      priceChangePct: Number(t.priceChangePercent) || 0,
                      highPrice: Number(t.highPrice) || 0,
                      lowPrice: Number(t.lowPrice) || 0,
                      quoteVolume: Number(t.quoteVolume) || 0,
                      isSnapshot: true,
                    });
                  }
                }
              })
              .catch(() => {});
          }
        });
      }

      const startUsPoller = (syms) => {
        if (!syms.length) return;
        let inFlight = false;
        const pollUs = async (isInitial = false) => {
          if (subId !== this.wlSubId || inFlight) return;
          inFlight = true;
          try {
            const url = `/api/us/quotes?symbols=${encodeURIComponent(syms.join(','))}&prepost=${prepost ? '1' : '0'}`;
            const res = await fetchJsonWithTimeout(url, 8000);
            if (subId !== this.wlSubId || !Array.isArray(res?.items)) return;
            for (const item of res.items) {
              const lastPrice = Number(item.lastPrice);
              if (!Number.isFinite(lastPrice) || lastPrice <= 0) continue;
              if (onTick) {
                onTick('us', String(item.symbol).toUpperCase(), {
                  lastPrice,
                  priceChangePct: Number(item.priceChangePct) || 0,
                  highPrice: Number(item.highPrice) || 0,
                  lowPrice: Number(item.lowPrice) || 0,
                  quoteVolume: Number(item.quoteVolume) || 0,
                  cnName: item.cnName || '',
                  isSnapshot: isInitial,
                });
              }
            }
            if (onStatus && !futSyms.length && !spotSyms.length) onStatus('live', '实时');
          } catch (_) {
          } finally {
            inFlight = false;
          }
        };
        pollUs(true);
        const tid = setInterval(() => pollUs(false), 4000);
        this.wlTimers.push(tid);
      };

      const startHkCnPoller = (hSyms, cSyms) => {
        if (!hSyms.length && !cSyms.length) return;
        let inFlight = false;
        const pollHkCn = async (isInitial = false) => {
          if (subId !== this.wlSubId || inFlight) return;
          inFlight = true;
          try {
            const qp = [];
            if (hSyms.length) qp.push(`hk=${encodeURIComponent(hSyms.join(','))}`);
            if (cSyms.length) qp.push(`cn=${encodeURIComponent(cSyms.join(','))}`);
            const res = await fetchJsonWithTimeout(`/api/watchlist/quotes?${qp.join('&')}`, 8000);
            if (subId !== this.wlSubId || !Array.isArray(res?.items)) return;
            for (const item of res.items) {
              const lastPrice = Number(item.lastPrice);
              if (!Number.isFinite(lastPrice) || lastPrice <= 0) continue;
              if (onTick) {
                onTick(item.market, String(item.symbol).toUpperCase(), {
                  lastPrice,
                  priceChangePct: Number(item.priceChangePct) || 0,
                  highPrice: Number(item.highPrice) || 0,
                  lowPrice: Number(item.lowPrice) || 0,
                  quoteVolume: Number(item.quoteVolume) || 0,
                  cnName: item.cnName || '',
                  isSnapshot: isInitial,
                });
              }
            }
            if (onStatus && !futSyms.length && !spotSyms.length && !usSyms.length) onStatus('live', '实时');
          } catch (_) {
          } finally {
            inFlight = false;
          }
        };
        pollHkCn(true);
        const tid = setInterval(() => pollHkCn(false), 4000);
        this.wlTimers.push(tid);
      };

      if (onStatus) onStatus('connecting', '连接中');
      startCryptoWs('futures', futSyms);
      startCryptoWs('spot', spotSyms);
      startUsPoller(usSyms);
      startHkCnPoller(hkSyms, cnSyms);
    }

    disconnect() {
      if (this.wsReconnectTimer) {
        clearTimeout(this.wsReconnectTimer);
        this.wsReconnectTimer = null;
      }
      if (this.stage2Timer) {
        clearTimeout(this.stage2Timer);
        this.stage2Timer = null;
      }
      if (this.ws) {
        this.ws.onclose = null;
        this.ws.onerror = null;
        this.ws.onmessage = null;
        try {
          this.ws.close();
        } catch (_) {}
        this.ws = null;
      }
      if (this.pollTimer) {
        clearInterval(this.pollTimer);
        this.pollTimer = null;
      }
      if (this.tickerTimer) {
        clearInterval(this.tickerTimer);
        this.tickerTimer = null;
      }
    }

    /**
     * Synchronously returns memory or localStorage catalog snapshot for 0ms modal open.
     */
    getCachedCatalog(market) {
      const mkt = normMarket(market);
      const mem = this.catalogCache[mkt];
      if (mem && mem.list && mem.list.length > 0) {
        return { list: mem.list, ts: mem.ts, fresh: Date.now() - mem.ts < 30_000 };
      }
      try {
        const raw = localStorage.getItem(`rc_catalog_v1_${mkt}`);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.list) && parsed.list.length > 0) {
          const ts = Number(parsed.ts) || 0;
          if (Date.now() - ts < 12 * 3600_000) {
            this.catalogCache[mkt] = { ts, list: parsed.list };
            return { list: parsed.list, ts, fresh: Date.now() - ts < 30_000 };
          }
        }
      } catch (_) {}
      return null;
    }

    _saveCatalogCache(market, list) {
      const mkt = normMarket(market);
      const ts = Date.now();
      this.catalogCache[mkt] = { ts, list };
      try {
        localStorage.setItem(`rc_catalog_v1_${mkt}`, JSON.stringify({ ts, list }));
      } catch (_) {}
    }

    /**
     * Fetches the FULL list of Binance USDT trading pairs or curated Stock catalogs (US / HK / CN).
     */
    async fetchAllSymbols(market, forceRefresh = false) {
      const mkt = normMarket(market);
      const cached = this.catalogCache[mkt];
      if (!forceRefresh && cached && cached.list.length > 0 && Date.now() - cached.ts < 30_000) {
        return cached.list;
      }
      if (!forceRefresh && this.catalogInFlight[mkt]) {
        return this.catalogInFlight[mkt];
      }

      const task = (async () => {
        if (isStockMarket(mkt)) {
          const url = mkt === 'us' ? '/api/us/catalog' : `/api/stock/catalog?market=${encodeURIComponent(mkt)}`;
          const res = await fetchJsonWithTimeout(url, 15000);
          const list = Array.isArray(res?.items) ? res.items : [];
          if (list.length) this._saveCatalogCache(mkt, list);
          return list;
        }

        // Fast server-side aggregated catalog (~13KB gzip vs 2-18MB raw exchangeInfo + ticker/24hr)
        if (IS_HTTP_ORIGIN) {
          try {
            const url = `/api/crypto/catalog?market=${encodeURIComponent(mkt)}${forceRefresh ? '&force=1' : ''}`;
            const res = await fetchJsonWithTimeout(url, 12000);
            if (res && Array.isArray(res.items) && res.items.length > 0) {
              this._saveCatalogCache(mkt, res.items);
              return res.items;
            }
          } catch (_) {
            // Fall through to direct Binance endpoints if server endpoint unavailable
          }
        }

        const infoPath = mkt === 'futures' ? 'fapi/v1/exchangeInfo' : 'api/v3/exchangeInfo';
        const tickerPath = mkt === 'futures' ? 'fapi/v1/ticker/24hr' : 'api/v3/ticker/24hr';

        const [infoRes, tickerRes] = await Promise.all([
          fetchMarketEndpoint(mkt, infoPath, 10000),
          fetchMarketEndpoint(mkt, tickerPath, 10000),
        ]);

        const tickerMap = new Map();
        if (Array.isArray(tickerRes)) {
          for (const t of tickerRes) {
            tickerMap.set(t.symbol, t);
          }
        }

        const symbols = [];
        const rawSymbols = Array.isArray(infoRes?.symbols) ? infoRes.symbols : [];
        for (const s of rawSymbols) {
          const isActive = s.status === 'TRADING';
          const isUsdt = s.quoteAsset === 'USDT';
          const isPerpOk =
            mkt !== 'futures' ||
            s.contractType === 'PERPETUAL' ||
            s.contractType === 'TRADIFI_PERPETUAL';
          if (!isActive || !isUsdt || !isPerpOk) continue;

          const t = tickerMap.get(s.symbol);
          if (!t) continue;
          const lastPrice = Number(t.lastPrice) || 0;
          const priceChangePct = Number(t.priceChangePercent) || 0;
          const quoteVolume = Number(t.quoteVolume) || 0;
          const highPrice = Number(t.highPrice) || 0;
          const lowPrice = Number(t.lowPrice) || 0;

          let tickSize = null;
          if (Array.isArray(s.filters)) {
            const pf = s.filters.find((f) => f.filterType === 'PRICE_FILTER');
            if (pf && pf.tickSize) tickSize = Number(pf.tickSize);
          }

          symbols.push({
            symbol: s.symbol,
            baseAsset: s.baseAsset,
            quoteAsset: s.quoteAsset,
            contractType: s.contractType || 'SPOT',
            isTradFi: s.contractType === 'TRADIFI_PERPETUAL' || s.symbol === 'XAUTUSDT' || s.symbol === 'PAXGUSDT',
            lastPrice,
            priceChangePct,
            quoteVolume,
            highPrice,
            lowPrice,
            tickSize,
          });
        }

        symbols.sort((a, b) => b.quoteVolume - a.quoteVolume);
        if (symbols.length) this._saveCatalogCache(mkt, symbols);
        return symbols;
      })();

      this.catalogInFlight[mkt] = task;
      try {
        return await task;
      } finally {
        if (this.catalogInFlight[mkt] === task) {
          this.catalogInFlight[mkt] = null;
        }
      }
    }

    async searchUsSymbols(query) {
      return this.searchStockSymbols('us', query);
    }

    async searchStockSymbols(market, query) {
      if (!query || !query.trim() || !isStockMarket(market)) return [];
      const url = market === 'us'
        ? `/api/us/search?q=${encodeURIComponent(query.trim())}`
        : `/api/stock/search?market=${encodeURIComponent(market)}&q=${encodeURIComponent(query.trim())}`;
      const res = await fetchJsonWithTimeout(url, 8000);
      return Array.isArray(res?.items) ? res.items : [];
    }

    async fetchTickerMeta(market, symbol, prepost = false) {
      if (isStockMarket(market)) {
        const url = market === 'us'
          ? `/api/us/quote?symbol=${encodeURIComponent(symbol)}&prepost=${prepost ? '1' : '0'}`
          : `/api/stock/quote?market=${encodeURIComponent(market)}&symbol=${encodeURIComponent(symbol)}`;
        const m = await fetchJsonWithTimeout(url, 8000);
        return {
          lastPrice: Number(m?.lastPrice) || 0,
          priceChangePct: Number(m?.priceChangePct) || 0,
          highPrice: Number(m?.highPrice) || 0,
          lowPrice: Number(m?.lowPrice) || 0,
          quoteVolume: Number(m?.quoteVolume) || 0,
          fundingRate: null,
          nextFundingTime: null,
          markPrice: null,
          marketState: m?.marketState || '',
          shortName: m?.shortName || m?.cnName || '',
          cnName: m?.cnName || m?.shortName || '',
          currency: m?.currency || (market === 'hk' ? 'HKD' : market === 'cn' ? 'CNY' : 'USD'),
        };
      }
      const tickerPath =
        market === 'futures'
          ? `fapi/v1/ticker/24hr?symbol=${encodeURIComponent(symbol)}`
          : `api/v3/ticker/24hr?symbol=${encodeURIComponent(symbol)}`;

      const promises = [fetchMarketEndpoint(market, tickerPath, 6000)];
      if (market === 'futures') {
        promises.push(
          fetchMarketEndpoint(market, `fapi/v1/premiumIndex?symbol=${encodeURIComponent(symbol)}`, 6000).catch(
            () => null
          )
        );
      }

      const [t, prem] = await Promise.all(promises);
      return {
        lastPrice: Number(t?.lastPrice) || 0,
        priceChangePct: Number(t?.priceChangePercent) || 0,
        highPrice: Number(t?.highPrice) || 0,
        lowPrice: Number(t?.lowPrice) || 0,
        quoteVolume: Number(t?.quoteVolume) || 0,
        fundingRate: prem ? Number(prem.lastFundingRate) : null,
        nextFundingTime: prem ? Number(prem.nextFundingTime) : null,
        markPrice: prem ? Number(prem.markPrice) : null,
      };
    }

    async fetchOlderKlines(market, symbol, interval, endTimeMs, limit = 400, refFirstCandle = null) {
      if (isStockMarket(market)) {
        // Stock full history is loaded in full on initial /api/history call
        return [];
      }
      const ep = market === 'futures' ? 'fapi/v1/klines' : 'api/v3/klines';
      const query = `${ep}?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&endTime=${Math.floor(endTimeMs)}&limit=${limit}`;
      const raw = await fetchMarketEndpoint(market, query, 8000);
      if (Array.isArray(raw) && raw.length > 0) {
        return parseKlines(raw);
      }
      // If futures hit its listing date, seamlessly continue loading older candles from Binance Spot
      // ONLY if the Spot history is contiguous in time & price (prevents ticker-reuse mismatches like ANTUSDT)
      if (market === 'futures') {
        const spotSym = symbol === 'XAUUSDT' || symbol === 'XAUTUSDT' ? 'PAXGUSDT' : symbol;
        const spotQuery = `api/v3/klines?symbol=${encodeURIComponent(spotSym)}&interval=${encodeURIComponent(interval)}&endTime=${Math.floor(endTimeMs)}&limit=${limit}`;
        try {
          const spotRaw = await fetchMarketEndpoint('spot', spotQuery, 8000);
          if (Array.isArray(spotRaw) && spotRaw.length > 0) {
            const spotBars = parseKlines(spotRaw).filter((b) => b.time <= endTimeMs);
            if (spotBars.length > 0) {
              const lastSpot = spotBars[spotBars.length - 1];
              const refTime = refFirstCandle && Number.isFinite(refFirstCandle.time) ? refFirstCandle.time : endTimeMs + 1;
              const maxGapMs = Math.max(intervalToMs(interval) * 5, 14 * 86400_000);
              if (refTime - lastSpot.time > maxGapMs) {
                return [];
              }
              if (refFirstCandle && refFirstCandle.open > 0 && lastSpot.close > 0) {
                const ratio = lastSpot.close / refFirstCandle.open;
                if (ratio < 0.45 || ratio > 2.25) {
                  return [];
                }
              }
              return spotBars;
            }
          }
        } catch (_) {}
      }
      return [];
    }

    _saveHistoryCache(cacheKey, entry, persistIdb = true) {
      this.historyCache.delete(cacheKey);
      this.historyCache.set(cacheKey, entry);
      if (this.historyCache.size > 64) {
        const firstKey = this.historyCache.keys().next().value;
        this.historyCache.delete(firstKey);
      }
      if (persistIdb) {
        ChartCacheDB.put(cacheKey, entry);
      }
    }

    getCachedChart(market, symbol, interval, prepost = false) {
      const key = `${market}_${symbol}_${interval}_${prepost ? 1 : 0}`;
      const hit = this.historyCache.get(key);
      if (hit && Date.now() - hit.ts < 600_000) return hit;
      return null;
    }

    async _fetchBinanceDirectKlines(market, symbol, interval, limit = 300, timeoutMs = 2600) {
      const ep = market === 'futures' ? 'fapi/v1/klines' : 'api/v3/klines';
      const bases = market === 'futures'
        ? ['https://fapi.binance.com']
        : ['https://api.binance.com', 'https://data-api.binance.vision'];
      const q = `${ep}?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&limit=${Math.max(4, Math.min(1000, Math.round(limit)))}`;
      for (const base of bases) {
        try {
          const raw = await fetchJsonWithTimeout(`${base}/${q}`, timeoutMs);
          if (Array.isArray(raw) && raw.length > 0) {
            return parseKlines(raw);
          }
        } catch (_) {}
      }
      return null;
    }

    async fetchHistoryFast(market, symbol, interval, prepost = false, limit = 420) {
      const cacheKey = `${market}_${symbol}_${interval}_${prepost ? 1 : 0}`;
      const fastKey = `fast:${cacheKey}:${limit}`;
      const existing = this.inflightHistory.get(fastKey);
      if (existing) return existing;

      const promise = (async () => {
        let candles = null;
        let historySources = [];
        let usMeta = null;
        let partial = false;

        // 1. For crypto short/mid timeframes (no Yahoo 2011+ stitch needed), race direct Binance CORS API first (~220ms via VLESS!)
        if ((market === 'futures' || market === 'spot') && DIRECT_FAST_INTERVALS.has(interval)) {
          const directBars = await this._fetchBinanceDirectKlines(market, symbol, interval, limit, 2600);
          if (directBars && directBars.length) {
            candles = directBars;
            historySources = [`Binance ${market}`];
            partial = directBars.length >= limit;
          }
        }

        // 2. Fallback / US / Macro: lightweight server /api/history?limit=300 (~5-8KB gzip)
        if (!candles && IS_HTTP_ORIGIN) {
          try {
            const histUrl = `/api/history?market=${encodeURIComponent(market)}&symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&limit=${limit}${market === 'us' ? `&prepost=${prepost ? '1' : '0'}` : ''}`;
            const data = await fetchJsonWithTimeout(histUrl, 12000);
            if (data && Array.isArray(data.candles) && data.candles.length > 0) {
              candles = parseKlines(data.candles);
              historySources = data.sources || [];
              if (data.meta) usMeta = data.meta;
              partial = Boolean(data.partial);
            }
          } catch (err) {
            console.warn('[BinanceFeed] fast /api/history failed:', err.message);
          }
        }

        if (!candles && !isStockMarket(market)) {
          const ep = market === 'futures' ? 'fapi/v1/klines' : 'api/v3/klines';
          const query = `${ep}?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&limit=${limit}`;
          try {
            const raw = await fetchMarketEndpoint(market, query, 8000);
            if (Array.isArray(raw) && raw.length > 0) {
              candles = parseKlines(raw);
              historySources = [`Binance ${market}`];
              partial = candles.length >= limit;
            }
          } catch (_) {}
        }

        if (candles && candles.length > 0) {
          const prev = this.historyCache.get(cacheKey);
          const merged = (prev && prev.candles && prev.candles.length > candles.length)
            ? mergeCandlesByTime(prev.candles, candles)
            : candles;
          const isFull = Boolean(prev?.isFull) || !partial;
          this._saveHistoryCache(cacheKey, {
            ts: Date.now(),
            candles: merged.map((c) => ({ ...c })),
            sources: historySources.length ? historySources : (prev?.sources || []),
            meta: usMeta || prev?.meta || null,
            isFull,
          });
          return { candles: merged, sources: historySources, meta: usMeta, partial: !isFull };
        }
        return null;
      })();

      this.inflightHistory.set(fastKey, promise);
      promise.finally(() => {
        if (this.inflightHistory.get(fastKey) === promise) {
          this.inflightHistory.delete(fastKey);
        }
      });
      return promise;
    }

    async fetchHistoryDelta(market, symbol, interval, sinceMs, prepost = false) {
      if (!Number.isFinite(sinceMs) || sinceMs <= 0) return null;
      const ivMs = intervalToMs(interval);
      // For crypto short/mid intervals, fetch just the missing bars directly from Binance (~200B-2KB)
      if ((market === 'futures' || market === 'spot') && DIRECT_FAST_INTERVALS.has(interval)) {
        const barsNeeded = Math.max(4, Math.min(400, Math.ceil((Date.now() - sinceMs) / ivMs) + 4));
        const directBars = await this._fetchBinanceDirectKlines(market, symbol, interval, barsNeeded, 2400);
        if (directBars && directBars.length) {
          const cutoff = sinceMs - ivMs;
          return {
            candles: directBars.filter((b) => b.time >= cutoff),
            sources: [`Binance ${market}`],
            meta: null,
          };
        }
      }
      if (IS_HTTP_ORIGIN) {
        try {
          const url = `/api/history?market=${encodeURIComponent(market)}&symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&since=${Math.floor(sinceMs)}${market === 'us' ? `&prepost=${prepost ? '1' : '0'}` : ''}`;
          const data = await fetchJsonWithTimeout(url, 10000);
          if (data && Array.isArray(data.candles)) {
            return {
              candles: parseKlines(data.candles),
              sources: data.sources || [],
              meta: data.meta || null,
            };
          }
        } catch (_) {}
      }
      return null;
    }

    fetchHistoryOnce(market, symbol, interval, prepost = false, limit = 500) {
      const cacheKey = `${market}_${symbol}_${interval}_${prepost ? 1 : 0}`;
      const existing = this.inflightHistory.get(cacheKey);
      if (existing) return existing;

      const promise = (async () => {
        let candles = null;
        let historySources = [];
        let usMeta = null;

        // For short/mid crypto timeframes, direct 1000-bar Binance fetch avoids Tailscale bottleneck
        if ((market === 'futures' || market === 'spot') && DIRECT_FAST_INTERVALS.has(interval)) {
          const directFull = await this._fetchBinanceDirectKlines(market, symbol, interval, 1000, 3500);
          if (directFull && directFull.length) {
            candles = directFull;
            historySources = [`Binance ${market}`];
          }
        }

        if (!candles && IS_HTTP_ORIGIN) {
          try {
            const histUrl = `/api/history?market=${encodeURIComponent(market)}&symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}${market === 'us' ? `&prepost=${prepost ? '1' : '0'}` : ''}`;
            const data = await fetchJsonWithTimeout(histUrl, 18000);
            if (data && Array.isArray(data.candles) && data.candles.length > 0) {
              candles = parseKlines(data.candles);
              historySources = data.sources || [];
              if (data.meta) usMeta = data.meta;
            }
          } catch (err) {
            console.warn('[BinanceFeed] /api/history fallback to direct klines:', err.message);
          }
        }

        if (!candles && !isStockMarket(market)) {
          const ep = market === 'futures' ? 'fapi/v1/klines' : 'api/v3/klines';
          const query = `${ep}?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&limit=${limit}`;
          try {
            const raw = await fetchMarketEndpoint(market, query, 8000);
            if (Array.isArray(raw) && raw.length > 0) {
              candles = parseKlines(raw);
            }
          } catch (err) {
            console.warn('[BinanceFeed] klines fetch failed:', err.message);
          }
        }

        if (candles && candles.length > 0) {
          this._saveHistoryCache(cacheKey, {
            ts: Date.now(),
            candles: candles.map((c) => ({ ...c })),
            sources: historySources,
            meta: usMeta,
            isFull: true,
          });
          return { candles, sources: historySources, meta: usMeta };
        }
        return null;
      })();

      this.inflightHistory.set(cacheKey, promise);
      promise.finally(() => {
        if (this.inflightHistory.get(cacheKey) === promise) {
          this.inflightHistory.delete(cacheKey);
        }
      });
      return promise;
    }

    prefetchChart(market, symbol, interval, prepost = false) {
      if (!market || !symbol || !interval) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      const cacheKey = `${market}_${symbol}_${interval}_${prepost ? 1 : 0}`;
      const hit = this.historyCache.get(cacheKey);
      if (hit && Date.now() - hit.ts < 90_000) return;
      if (this.inflightHistory.has(cacheKey) || this.inflightHistory.has(`fast:${cacheKey}:420`)) return;
      if (this.prefetchActive >= 1) return;
      this.prefetchActive += 1;
      // Lightweight 420-bar prefetch (~9KB, enough for EMA200 + BOLL 400) instead of 150KB full histories
      ChartCacheDB.get(cacheKey)
        .then((idbHit) => {
          if (idbHit && idbHit.candles && idbHit.candles.length) {
            this._saveHistoryCache(cacheKey, idbHit, false);
            return null;
          }
          return this.fetchHistoryFast(market, symbol, interval, prepost, 420);
        })
        .catch(() => {})
        .finally(() => {
          this.prefetchActive = Math.max(0, this.prefetchActive - 1);
        });
    }

    async load({ market, symbol, interval, prepost = false, limit = 420, onStatus, onCandleUpdate, onTradeTick, onTickerMeta, onBackgroundRefresh }) {
      this.disconnect();
      const reqId = ++this.currentReqId;
      const cacheKey = `${market}_${symbol}_${interval}_${prepost ? 1 : 0}`;

      const freshTtl = isStockMarket(market) ? 90_000 : (interval === '1d' || interval === '1w' || interval === '1M' ? 90_000 : 45_000);
      const warmTtl = 600_000;

      let candles = null;
      let historySources = [];
      let usMeta = null;
      let fromCache = false;
      let needsDeltaRefresh = false;
      let needsFullUpgrade = false;

      // Layer 0: Synchronous RAM LRU cache (<1ms)
      const freshHit = this.historyCache.get(cacheKey);
      const ageMs = freshHit ? Date.now() - freshHit.ts : Infinity;
      if (freshHit && ageMs < warmTtl && freshHit.candles && freshHit.candles.length) {
        candles = freshHit.candles.map((c) => ({ ...c }));
        historySources = freshHit.sources || [];
        usMeta = freshHit.meta || null;
        fromCache = true;
        needsDeltaRefresh = ageMs >= freshTtl;
        needsFullUpgrade = !freshHit.isFull;
      } else {
        // Layer 1: Persistent IndexedDB cache (~2-5ms instant paint across sessions!)
        const idbHit = await ChartCacheDB.get(cacheKey);
        if (reqId !== this.currentReqId) return null;
        if (idbHit && idbHit.candles && idbHit.candles.length) {
          candles = idbHit.candles.map((c) => ({ ...c }));
          historySources = idbHit.sources || [];
          usMeta = idbHit.meta || null;
          this._saveHistoryCache(cacheKey, idbHit, false);
          // fromCache stays false so app.js renders the IndexedDB hit immediately if memory missed
          fromCache = false;
          needsDeltaRefresh = true;
          needsFullUpgrade = !idbHit.isFull;
        } else {
          // Layer 2 (Stage 1): Cold symbol -> ultra-fast 420-bar first paint (~9KB, covers EMA200 & BOLL 400)
          if (onStatus) onStatus('connecting', '加载K线...');
          const fast = await this.fetchHistoryFast(market, symbol, interval, prepost, limit || 420);
          if (reqId !== this.currentReqId) return null;
          if (fast && fast.candles && fast.candles.length) {
            candles = fast.candles.map((c) => ({ ...c }));
            historySources = fast.sources || [];
            usMeta = fast.meta || null;
            needsFullUpgrade = Boolean(fast.partial);
          }
        }
      }

      if (reqId !== this.currentReqId) return null;

      if (!candles) {
        candles = generateDemoCandles(symbol, interval, 360);
        if (onStatus) onStatus('demo', '离线模拟行情（点击重连）');
        this.startDemoTicker(candles, onCandleUpdate, reqId);
        return { candles, isLive: false, sources: ['Demo'], fromCache: false };
      }

      // Stage 2A: Tiny incremental delta sync (<1KB) to fill any bars elapsed since local cache
      if (needsDeltaRefresh && candles.length) {
        const lastTs = candles[candles.length - 1].time;
        this.fetchHistoryDelta(market, symbol, interval, lastTs, prepost)
          .then((delta) => {
            if (reqId !== this.currentReqId || !delta) return;
            if (delta.meta && onTickerMeta) onTickerMeta(delta.meta);
            if (!delta.candles || !delta.candles.length) return;
            const curEntry = this.historyCache.get(cacheKey);
            const baseList = curEntry?.candles || candles;
            const merged = mergeCandlesByTime(baseList, delta.candles);
            this._saveHistoryCache(cacheKey, {
              ts: Date.now(),
              candles: merged.map((c) => ({ ...c })),
              sources: curEntry?.sources || historySources,
              meta: delta.meta || curEntry?.meta || usMeta,
              isFull: Boolean(curEntry?.isFull),
            });
            if (onBackgroundRefresh) {
              onBackgroundRefresh({
                candles: merged,
                sources: curEntry?.sources || historySources,
                meta: delta.meta || curEntry?.meta || usMeta,
              });
            }
          })
          .catch(() => {});
      }

      // Stage 2B: Silent background full-history upgrade (stitched multi-year / 1000+ bars) after first paint settles
      if (needsFullUpgrade) {
        this.stage2Timer = setTimeout(() => {
          this.stage2Timer = null;
          if (reqId !== this.currentReqId) return;
          this.fetchHistoryOnce(market, symbol, interval, prepost, 1000)
            .then((full) => {
              if (reqId !== this.currentReqId || !full || !full.candles || !full.candles.length) return;
              if (full.meta && onTickerMeta) onTickerMeta(full.meta);
              if (onBackgroundRefresh) {
                onBackgroundRefresh({
                  candles: full.candles.map((c) => ({ ...c })),
                  sources: full.sources || [],
                  meta: full.meta || null,
                });
              }
            })
            .catch(() => {});
        }, 420);
      }

      if (isStockMarket(market)) {
        if (usMeta && onTickerMeta) onTickerMeta(usMeta);
        const stateText = market === 'hk'
          ? '港股实时行情'
          : market === 'cn'
            ? 'A股实时行情'
            : prepost
              ? '美股含盘前盘后'
              : usMeta?.marketState === 'REGULAR'
                ? '美股盘中实时'
                : usMeta?.marketState === 'PRE'
                  ? '美股盘前'
                  : usMeta?.marketState === 'POST'
                    ? '美股盘后'
                    : '美股 Yahoo 行情';
        if (onStatus) onStatus('live', stateText);
        // Poll live stock quote every 6s when visible, or gently every ~12s when hidden (keeps tab title & price alerts live)
        let stkPollInFlight = false;
        let lastStkPollTs = Date.now();
        this.pollTimer = setInterval(async () => {
          if (reqId !== this.currentReqId || stkPollInFlight) return;
          const hidden = typeof document !== 'undefined' && document.hidden;
          const now = Date.now();
          if (hidden && now - lastStkPollTs < 11_500) return;
          stkPollInFlight = true;
          lastStkPollTs = now;
          try {
            const m = await this.fetchTickerMeta(market, symbol, prepost);
            if (reqId !== this.currentReqId || !m || !m.lastPrice) return;
            if (onTickerMeta) onTickerMeta(m);
            if (onTradeTick) onTradeTick(m.lastPrice, 0, Date.now());
          } catch (_) {
          } finally {
            stkPollInFlight = false;
          }
        }, 6000);
        return { candles, isLive: true, sources: historySources, meta: usMeta, fromCache };
      }

      const refreshMeta = async () => {
        if (reqId !== this.currentReqId || (typeof document !== 'undefined' && document.hidden)) return;
        try {
          const meta = await this.fetchTickerMeta(market, symbol);
          if (reqId === this.currentReqId && onTickerMeta) onTickerMeta(meta);
        } catch (_) {}
      };
      refreshMeta();
      this.tickerTimer = setInterval(refreshMeta, 10_000);

      if (onStatus) {
        onStatus('live', market === 'futures' ? '币安合约 · 连接WS...' : '币安现货 · 连接WS...');
      }

      this.connectWsOrPoll(market, symbol, interval, onCandleUpdate, onTradeTick, onStatus, reqId);
      return { candles, isLive: true, sources: historySources, meta: usMeta, fromCache };
    }

    connectWsOrPoll(market, symbol, interval, onCandleUpdate, onTradeTick, onStatus, reqId) {
      let receivedFirstMsg = false;

      // Silent-WS watchdog: if no actual data frame arrives within 3.5s, fall back to VPS proxy polling
      const wsFallbackTimer = setTimeout(() => {
        if (!receivedFirstMsg && reqId === this.currentReqId) {
          this.startRestPoller(market, symbol, interval, onCandleUpdate, onStatus, reqId);
        }
      }, 3500);

      try {
        const ws = new WebSocket(getCombinedWsUrl(market, symbol, interval));
        this.ws = ws;
        ws.onopen = () => {
          if (reqId !== this.currentReqId) return;
          if (onStatus && !receivedFirstMsg) {
            onStatus('live', market === 'futures' ? 'WS 已连 · 等待推送...' : '现货 WS 已连...');
          }
        };
        ws.onmessage = (evt) => {
          if (reqId !== this.currentReqId) return;
          if (!receivedFirstMsg) {
            receivedFirstMsg = true;
            clearTimeout(wsFallbackTimer);
            if (this.pollTimer) {
              clearInterval(this.pollTimer);
              this.pollTimer = null;
            }
            if (onStatus) onStatus('live', market === 'futures' ? 'WS 毫秒实时' : '现货 WS 实时');
          }
          try {
            const envelope = JSON.parse(evt.data);
            const msg = envelope.data || envelope;
            if (msg.e === '24hrMiniTicker' && msg.c) {
              if (onTradeTick) {
                onTradeTick(Number(msg.c), Number(msg.v) || 0, Number(msg.E) || Date.now());
              }
              return;
            }
            if (msg.e === 'aggTrade' && msg.p) {
              if (onTradeTick) {
                onTradeTick(Number(msg.p), Number(msg.q) || 0, Number(msg.T) || Date.now());
              }
              return;
            }
            const k = msg.k;
            if (!k) return;
            onCandleUpdate({
              time: Number(k.t),
              open: Number(k.o),
              high: Number(k.h),
              low: Number(k.l),
              close: Number(k.c),
              volume: Number(k.v),
            });
          } catch (_) {}
        };
        ws.onerror = () => {
          if (reqId !== this.currentReqId) return;
          if (!receivedFirstMsg) {
            this.startRestPoller(market, symbol, interval, onCandleUpdate, onStatus, reqId);
          }
        };
        ws.onclose = () => {
          if (reqId !== this.currentReqId) return;
          if (!this.pollTimer) {
            this.startRestPoller(market, symbol, interval, onCandleUpdate, onStatus, reqId);
          }
          if (!this.wsReconnectTimer) {
            this.wsReconnectTimer = setTimeout(() => {
              this.wsReconnectTimer = null;
              if (reqId !== this.currentReqId) return;
              if (typeof document !== 'undefined' && document.hidden) {
                this.wsReconnectTimer = setTimeout(() => {
                  this.wsReconnectTimer = null;
                  if (reqId === this.currentReqId) {
                    this.connectWsOrPoll(market, symbol, interval, onCandleUpdate, onTradeTick, onStatus, reqId);
                  }
                }, 15_000);
                return;
              }
              this.connectWsOrPoll(market, symbol, interval, onCandleUpdate, onTradeTick, onStatus, reqId);
            }, 15_000);
          }
        };
      } catch (_) {
        this.startRestPoller(market, symbol, interval, onCandleUpdate, onStatus, reqId);
      }
    }

    startRestPoller(market, symbol, interval, onCandleUpdate, onStatus, reqId) {
      if (this.pollTimer || reqId !== this.currentReqId) return;
      const ep = market === 'futures' ? 'fapi/v1/klines' : 'api/v3/klines';
      const query = `${ep}?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&limit=2`;
      if (onStatus) onStatus('live', market === 'futures' ? '代理高速实时' : '现货代理实时');
      let inFlight = false;
      let lastPollTs = 0;
      this.pollTimer = setInterval(async () => {
        if (reqId !== this.currentReqId || inFlight) return;
        const hidden = typeof document !== 'undefined' && document.hidden;
        const now = Date.now();
        if (hidden && now - lastPollTs < 2800) return;
        inFlight = true;
        lastPollTs = now;
        try {
          const raw = await fetchMarketEndpoint(market, query, 3500);
          if (reqId !== this.currentReqId || !Array.isArray(raw)) return;
          for (const k of parseKlines(raw)) {
            onCandleUpdate(k);
          }
        } catch (_) {
        } finally {
          inFlight = false;
        }
      }, 1000);
    }

    startDemoTicker(candles, onCandleUpdate, reqId) {
      this.pollTimer = setInterval(() => {
        if (reqId !== this.currentReqId || !candles.length) return;
        const last = candles[candles.length - 1];
        const jitter = (Math.random() - 0.498) * last.close * 0.0014;
        const nextClose = Math.max(0.000001, last.close + jitter);
        onCandleUpdate({
          time: last.time,
          open: last.open,
          high: Math.max(last.high, nextClose),
          low: Math.min(last.low, nextClose),
          close: nextClose,
          volume: last.volume + Math.random() * 2,
        });
      }, 1500);
    }
  }

  global.BinanceFeed = BinanceFeed;
  global.BinanceIntervalMs = intervalToMs;
})(window);
