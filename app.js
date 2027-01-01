/**
 * RiskChart Pro v2 — Full Binance Charts + OpenMarket-inspired Terminal + Variable-Loss Risk Control
 * Features:
 * - Full Binance Futures & Spot USDT symbol search (300-400+ live pairs, volume sorted, favorites)
 * - Linear & Logarithmic (对数) Y-axis + Smart Auto (自动) scaling + smooth X/Y/2D zoom & pan
 * - Seamless left-scroll historical kline lazy loading
 * - EMA 21/55/200 + Bollinger Bands (20,2) + Visible High/Low markers + Live candle countdown
 * - Magnet snap, horizontal support/resistance lines, Fixed-Position Variable-Loss R/R tool
 */
(function () {
  const canvas = document.getElementById('chartCanvas');
  const ctx = canvas.getContext('2d', { alpha: false });
  const chartStage = document.getElementById('chartStage');
  const feed = new window.BinanceFeed();

  const STORAGE_KEY = 'riskchart_pro_prefs_v2';
  const PROFILES_KEY = 'riskchart_symbol_profiles_v1';

  function loadSavedPrefs() {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    } catch (_) {
      return {};
    }
  }

  function loadSavedProfiles() {
    try {
      const parsed = JSON.parse(localStorage.getItem(PROFILES_KEY) || '{}');
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_) {
      return {};
    }
  }

  const saved = loadSavedPrefs();
  let symbolProfiles = loadSavedProfiles();
  let isHydratingSymbol = false;
  let vpsProfileSyncTimer = null;

  function normalizeWatchlistItems(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const mkt = item.market === 'spot' || item.market === 'us' ? item.market : 'futures';
      const sym = String(item.symbol || '').trim().toUpperCase();
      if (!sym) continue;
      const key = `${mkt}:${sym}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ market: mkt, symbol: sym });
    }
    return out;
  }

  function buildInitialWatchlist(savedObj, profilesObj) {
    const remoteWl = profilesObj && profilesObj.__watchlist__;
    const savedTs = Number(savedObj.watchlistUpdatedAt) || 0;
    const remoteTs = Number(remoteWl && remoteWl.updatedAt) || 0;
    if (remoteWl && Array.isArray(remoteWl.items) && remoteTs >= savedTs && (remoteWl.items.length || savedObj.watchlist !== undefined)) {
      return normalizeWatchlistItems(remoteWl.items);
    }
    if (Array.isArray(savedObj.watchlist)) {
      return normalizeWatchlistItems(savedObj.watchlist);
    }
    const seed = [];
    const futTabs = Array.isArray(savedObj.pinnedTabs) && savedObj.pinnedTabs.length
      ? savedObj.pinnedTabs
      : ['BTCUSDT', 'XAUUSDT', 'ETHUSDT', 'SOLUSDT'];
    futTabs.forEach((sym) => seed.push({ market: 'futures', symbol: sym }));
    ['BTCUSDT', 'ETHUSDT'].forEach((sym) => seed.push({ market: 'spot', symbol: sym }));
    if (profilesObj && typeof profilesObj === 'object') {
      Object.keys(profilesObj).forEach((k) => {
        if (k.startsWith('spot:')) seed.push({ market: 'spot', symbol: k.slice(5) });
      });
    }
    const usTabs = Array.isArray(savedObj.usPinnedTabs) && savedObj.usPinnedTabs.length
      ? savedObj.usPinnedTabs
      : ['NVDA', 'AAPL', 'TSLA', 'SPY', 'QQQ'];
    usTabs.forEach((sym) => seed.push({ market: 'us', symbol: sym }));
    return normalizeWatchlistItems(seed);
  }

  function buildInitialPushList(savedObj, profilesObj) {
    const remotePl = profilesObj && profilesObj.__pushlist__;
    const savedTs = Number(savedObj.pushListUpdatedAt) || 0;
    const remoteTs = Number(remotePl && remotePl.updatedAt) || 0;
    if (remotePl && Array.isArray(remotePl.items) && remoteTs >= savedTs && (remotePl.items.length || savedObj.pushList !== undefined)) {
      return normalizeWatchlistItems(remotePl.items);
    }
    if (Array.isArray(savedObj.pushList)) {
      return normalizeWatchlistItems(savedObj.pushList);
    }
    return normalizeWatchlistItems([
      { market: 'futures', symbol: 'BTCUSDT' },
      { market: 'futures', symbol: 'ETHUSDT' },
      { market: 'futures', symbol: 'SOLUSDT' },
      { market: 'futures', symbol: 'XAUUSDT' },
    ]);
  }

  // ---------------- State ----------------
  const state = {
    market: saved.market || 'futures',
    symbol: saved.symbol || 'BTCUSDT',
    lastCryptoSymbol: saved.lastCryptoSymbol || (saved.market === 'us' ? 'BTCUSDT' : saved.symbol || 'BTCUSDT'),
    lastUsSymbol: saved.lastUsSymbol || 'NVDA',
    interval: saved.interval || '1h',
    candleStyle: saved.candleStyleV3 || 'hollow', // 'hollow' (绿空心涨/红实心跌) | 'classic' | 'mono'
    chartTheme: saved.chartTheme || 'dark', // 'dark' | 'light'
    showGrid: saved.showGrid !== undefined ? Boolean(saved.showGrid) : true,
    panelState: saved.panelState === 'hidden' ? 'hidden' : 'expanded', // derived aggregate state
    panelWidth: saved.panelWidth || 312,
    drawerWidth: saved.drawerWidth || 306,
    wlDockOpen: saved.wlDockOpen !== undefined ? Boolean(saved.wlDockOpen) : (saved.panelState !== 'hidden'),
    drawerTab: ['main', 'tools'].includes(saved.drawerTab) ? saved.drawerTab : null, // left slide-out drawer: null | 'main' | 'tools'
    lastDrawerTab: ['main', 'tools'].includes(saved.drawerTab) ? saved.drawerTab : 'main',
    simDrawerOpen: false, // pull-up bottom simulator drawer (never auto-open on page refresh)
    wlSplitPct: Number.isFinite(Number(saved.wlSplitPct)) ? Math.max(22, Math.min(68, Number(saved.wlSplitPct))) : 37,
    wlFullscreen: false, // FastBull-style fullscreen watchlist overview (never persisted)
    activeRailTab: 'watchlist', // legacy alias kept synced with layout state
    sim: {
      showOverlay: false,
      outcomeFilter: 'all', // 'all' | 'a' | 'b'
      raw: null,
      rawKey: '',
      cache: new Map(), // `${horizon}:${market}:${symbol}` -> { ts, data }
      peekCache: new Map(), // `${horizon}:${market}:${symbol}` -> { ts, summary }
      peekSummary: null,
      peekKey: '',
      inflight: new Map(), // `${horizon}:${market}:${symbol}` -> Promise
      prefetchTimers: [],
      result: null,
      loading: false,
      error: '',
      pendingFocus: false,
      lastLiveSyncTs: 0,
      headerClearance: 64,
    },
    candles: [],
    isLive: false,
    loadingOlder: false,
    noMoreHistory: false,

    // All Binance symbols catalog & dynamic bottom watchlist tabs
    symbolCatalog: [],
    catalogLoadedMarket: null,
    catalogLoadingMarket: null,
    modalMarket: saved.market || 'futures',
    symbolFilter: 'all',
    pinnedTabs: Array.isArray(saved.pinnedTabs) && saved.pinnedTabs.length
      ? saved.pinnedTabs
      : ['BTCUSDT', 'XAUUSDT', 'ETHUSDT', 'SOLUSDT'],
    usPinnedTabs: Array.isArray(saved.usPinnedTabs) && saved.usPinnedTabs.length
      ? saved.usPinnedTabs
      : ['NVDA', 'AAPL', 'TSLA', 'SPY', 'QQQ', 'COIN'],
    watchlist: buildInitialWatchlist(saved, symbolProfiles),
    watchlistFilter: ['all', 'futures', 'spot', 'us', 'push'].includes(saved.watchlistFilter) ? saved.watchlistFilter : 'all',
    watchlistSort: 'none', // 'none' | 'desc' | 'asc'
    watchlistUpdatedAt: Number(saved.watchlistUpdatedAt) || Number(symbolProfiles.__watchlist__?.updatedAt) || 0,
    pushList: buildInitialPushList(saved, symbolProfiles),
    pushListUpdatedAt: Number(saved.pushListUpdatedAt) || Number(symbolProfiles.__pushlist__?.updatedAt) || 0,
    usRemoteSearch: [],
    symbolModalAddMode: false,
    symbolModalWatchlistMode: false,
    symbolModalPushMode: false,
    tickerMeta: null,
    tickSize: null,

    // Indicators
    ema21: [],
    ema55: [],
    ema200: [],
    boll: { mid: [], up: [], dn: [] },
    vwap: { line: [], up1: [], dn1: [], up2: [], dn2: [], resets: new Set(), anchorLabel: 'D' },
    obv: [],
    obvMa: [],
    rsiSeries: [[], [], []],
    oiRaw: null, // { symbol, period, liveQty, liveTime, items: [[ts, qty, usdtVal]] }
    oiSeries: [],
    oiMa: [],
    oiLoading: false,
    macroSignals: [], // [{ idx, type: 'golden'|'dead'|'dot_up'|'dot_down', price }]
    td9Signals: [], // [{ idx, num: 9|13, dir: 'up'|'down', price }]
    pdh: null,
    pdl: null,
    mtfList: [],
    showEma: {
      21: saved.ema21 !== undefined ? saved.ema21 : true,
      55: saved.ema55 !== undefined ? saved.ema55 : true,
      200: saved.ema200 !== undefined ? saved.ema200 : true,
    },
    showMacroSignals: saved.showMacroSignals !== undefined ? Boolean(saved.showMacroSignals) : true,
    showTd9: saved.showTd9 !== undefined ? saved.showTd9 : true,
    showPdh: Boolean(saved.showPdh),
    showBoll: Boolean(saved.showBoll),
    bollParams: saved.bollParams || { period: 400, mult: 2 },
    showVwap: Boolean(saved.showVwap),
    vwapParams: saved.vwapParams || { anchor: 'auto', period: 20, band1: false, band2: false },
    usPrePost: Boolean(saved.usPrePost),
    showObv: Boolean(saved.showObv),
    showRsi: Boolean(saved.showRsi),
    showOi: Boolean(saved.showOi),
    obvParams: saved.obvParams || { showMa: true, maType: 'EMA', maPeriod: 20 },
    oiParams: saved.oiParams || { unit: 'usdt', showMa: true, maPeriod: 20 },
    rsiParams: saved.rsiParams || {
      lines: [
        { enabled: true, period: 8, color: '#a855f7' },
        { enabled: false, period: 6, color: '#f59e0b' },
        { enabled: false, period: 24, color: '#06b6d4' },
      ],
      ob: 80,
      os: 20,
    },
    prefsUpdatedAt: Number(saved.prefsUpdatedAt) || (Object.keys(saved).length > 0 ? 1 : 0),

    // Viewport & Scaling (Linear + Log transformed space)
    barSpacing: 10.5,
    rightOffsetBars: 54,
    scrollRightIdx: 0,
    autoScaleY: true,
    scaleMode: saved.scaleMode || 'linear', // 'linear' | 'log'
    tMin: 0, // min in transformed Y space
    tMax: 100, // max in transformed Y space

    // Crosshair & Drawing Modes
    mouseX: -1,
    mouseY: -1,
    hoverBarIdx: -1,
    inspectedBarIdx: -1,
    inspectedClickY: -1,
    drawMode: 'pointer', // 'pointer' | 'trendline' | 'hline' | 'fib' | 'rect' | 'measure' | 'text' | 'alert'
    magnet: Boolean(saved.magnet),
    hlines: [], // [{ id, price }]
    drawings: [], // [{ id, type: 'trendline'|'fib'|'rect'|'text', ... }]
    pendingDraw: null, // 2-point drawing in progress
    measureBox: null, // { idx1, p1, idx2, p2, locked }
    alerts: Array.isArray(saved.alerts) ? saved.alerts : [], // [{ id, symbol, market, price, dir: 'above'|'below', triggered: false, note }]
    lastTickPrice: null,

    // Risk & Position Settings
    calcMode: saved.calcMode || 'fixed_position', // 'fixed_position' | 'fixed_risk'
    exceedMode: saved.exceedMode || 'warn', // 'warn' | 'clamp'
    sizingType: saved.sizingType || 'margin', // 'margin' | 'notional' | 'qty'
    accountBalance: saved.accountBalance || 1000,
    syncBalanceToPos: saved.syncBalanceToPos !== undefined ? Boolean(saved.syncBalanceToPos) : true,
    riskLimitPct: saved.riskLimitPct || 5,
    margin: saved.margin || 100,
    leverage: saved.leverage || 10,
    notional: saved.notional || 1000,
    fixedQty: saved.fixedQty || 0.011,
    includeFee: Boolean(saved.includeFee),
    feeRatePct: saved.feeRatePct !== undefined ? saved.feeRatePct : 0.05,
    showLiq: saved.showLiq !== undefined ? saved.showLiq : true,
    showRiskLine: saved.showRiskLine !== undefined ? saved.showRiskLine : true,
    showRRuler: saved.showRRuler !== undefined ? saved.showRRuler : true,
    pyrRatio: saved.pyrRatio || '5:3:2', // e.g. '5:3:2' -> Base 1000U, +2R add 600U, +3R add 400U
    toolLayer: saved.toolLayer === 'behind' ? 'behind' : 'front', // 'front' (置于K线上层) | 'behind' (置于K线下层)
    toolHidden: Boolean(saved.toolHidden), // Quick temporary hide without deleting plan

    // Active Position Drawing Tool
    tool: null, // { side: 'long'|'short', entry, tp, sl, startIdx, endIdx, locked: false, shot2: { ... } }

    // Interaction Drag State
    drag: null,
  };

  function getProfileKey(market = state.market, symbol = state.symbol) {
    return `${market}:${symbol}`;
  }

  function getDefaultProfileForMarket(market) {
    if (market === 'us') {
      return {
        accountBalance: 1000,
        syncBalanceToPos: true,
        calcMode: 'fixed_position',
        exceedMode: 'warn',
        sizingType: 'notional',
        riskLimitPct: 5,
        margin: 1000,
        leverage: 1,
        notional: 1000,
        fixedQty: 1,
        includeFee: false,
        feeRatePct: 0.05,
        pyrRatio: '5:3:2',
      };
    }
    if (market === 'spot') {
      return {
        accountBalance: 1000,
        syncBalanceToPos: true,
        calcMode: 'fixed_position',
        exceedMode: 'warn',
        sizingType: 'notional',
        riskLimitPct: 5,
        margin: 1000,
        leverage: 1,
        notional: 1000,
        fixedQty: 0.01,
        includeFee: false,
        feeRatePct: 0.1,
        pyrRatio: '5:3:2',
      };
    }
    return {
      accountBalance: 1000,
      syncBalanceToPos: true,
      calcMode: 'fixed_position',
      exceedMode: 'warn',
      sizingType: 'notional',
      riskLimitPct: 5,
      margin: 100,
      leverage: 10,
      notional: 1000,
      fixedQty: 0.011,
      includeFee: false,
      feeRatePct: 0.05,
      pyrRatio: '5:3:2',
    };
  }

  function idxToTimeMs(idx) {
    const n = state.candles.length;
    if (!n) return Date.now();
    const stepMs = window.BinanceIntervalMs(state.interval);
    if (idx <= 0) return state.candles[0].time + idx * stepMs;
    if (idx >= n - 1) return state.candles[n - 1].time + (idx - (n - 1)) * stepMs;
    const i0 = Math.floor(idx);
    const frac = idx - i0;
    const c0 = state.candles[i0];
    const c1 = state.candles[Math.min(n - 1, i0 + 1)];
    return c0.time + frac * (c1.time - c0.time);
  }

  function barIdxToAxisTimeMs(idx) {
    const n = state.candles.length;
    if (!n) return null;
    if (idx >= 0 && idx < n) return state.candles[idx].time;
    if (state.market === 'us' && state.interval === '1d' && idx >= n) {
      let curMs = state.candles[n - 1].time;
      let rem = Math.round(idx - (n - 1));
      while (rem > 0) {
        curMs += 86_400_000;
        const wd = new Date(curMs).getUTCDay();
        if (wd !== 0 && wd !== 6) rem--;
      }
      return curMs;
    }
    return idxToTimeMs(idx);
  }

  function timeMsToIdx(tMs) {
    const n = state.candles.length;
    if (!n) return 0;
    const stepMs = window.BinanceIntervalMs(state.interval);
    if (tMs <= state.candles[0].time) {
      return (tMs - state.candles[0].time) / stepMs;
    }
    if (tMs >= state.candles[n - 1].time) {
      return (n - 1) + (tMs - state.candles[n - 1].time) / stepMs;
    }
    let lo = 0;
    let hi = n - 1;
    while (lo < hi - 1) {
      const mid = (lo + hi) >> 1;
      if (state.candles[mid].time <= tMs) lo = mid;
      else hi = mid;
    }
    const span = Math.max(1, state.candles[hi].time - state.candles[lo].time);
    return lo + (tMs - state.candles[lo].time) / span;
  }

  function serializeTool(tool) {
    if (!tool || !Number.isFinite(tool.entry) || !Number.isFinite(tool.tp) || !Number.isFinite(tool.sl)) {
      return null;
    }
    const lastIdx = Math.max(0, state.candles.length - 1);
    const isFuture = !state.candles.length || tool.startIdx >= lastIdx - 2;
    return {
      side: tool.side,
      entry: tool.entry,
      tp: tool.tp,
      sl: tool.sl,
      locked: Boolean(tool.locked),
      hidden: Boolean(tool.hidden),
      isOpen: Boolean(tool.isOpen),
      visMode: tool.visMode || 'all',
      visAnchorMs: tool.visAnchorMs || null,
      visAnchorLabel: tool.visAnchorLabel || null,
      isFuture,
      offsetStart: Math.max(-20, Math.min(80, tool.startIdx - lastIdx)),
      offsetEnd: Math.max(6, Math.min(160, tool.endIdx - lastIdx)),
      startTime: idxToTimeMs(tool.startIdx),
      endTime: idxToTimeMs(tool.endIdx),
    };
  }

  function hydrateTool(savedTool) {
    if (!savedTool || !state.candles.length) return null;
    if (!Number.isFinite(savedTool.entry) || !Number.isFinite(savedTool.tp) || !Number.isFinite(savedTool.sl)) {
      return null;
    }
    const lastIdx = state.candles.length - 1;
    let startIdx;
    let endIdx;
    if (savedTool.isFuture || !savedTool.startTime) {
      startIdx = lastIdx + (Number.isFinite(savedTool.offsetStart) ? savedTool.offsetStart : 8);
      endIdx = lastIdx + (Number.isFinite(savedTool.offsetEnd) ? savedTool.offsetEnd : 50);
    } else {
      startIdx = timeMsToIdx(savedTool.startTime);
      endIdx = timeMsToIdx(savedTool.endTime);
      if (endIdx - startIdx < 6) endIdx = startIdx + 36;
    }
    const side = savedTool.side === 'short' ? 'short' : 'long';
    const entry = savedTool.entry;
    const d = side === 'long' ? 1 : -1;
    let tp = savedTool.tp;
    let sl = savedTool.sl;
    // Self-heal any previously inverted TP/SL saved before manual Entry bounds protection
    if (d * (tp - entry) <= 0) {
      tp = side === 'long' ? entry * 1.04 : Math.max(MIN_LOG_PRICE, entry * 0.96);
    }
    if (d * (entry - sl) <= 0) {
      sl = side === 'long' ? Math.max(MIN_LOG_PRICE, entry * 0.98) : entry * 1.02;
    }
    const hydrated = {
      side,
      entry,
      tp,
      sl,
      locked: Boolean(savedTool.locked),
      hidden: Boolean(savedTool.hidden),
      isOpen: Boolean(savedTool.isOpen),
      visMode: savedTool.visMode || 'all',
      visAnchorMs: Number.isFinite(Number(savedTool.visAnchorMs)) ? Number(savedTool.visAnchorMs) : null,
      visAnchorLabel: savedTool.visAnchorLabel || null,
      startIdx,
      endIdx,
    };
    hydrated.shot2 = defaultShot2ForTool(hydrated);
    return hydrated;
  }

  function serializeDrawings(drawings) {
    if (!Array.isArray(drawings)) return [];
    return drawings.map((d) => {
      if (d.type === 'text') {
        return {
          id: d.id,
          type: 'text',
          t: idxToTimeMs(d.idx),
          price: d.price,
          text: d.text,
          color: d.color,
        };
      }
      if (d.type === 'rangehl') {
        return {
          id: d.id,
          type: 'rangehl',
          t1: idxToTimeMs(d.idx1),
          p1: d.p1,
          t2: idxToTimeMs(d.idx2),
          p2: d.p2,
          th: idxToTimeMs(Number.isFinite(d.highIdx) ? d.highIdx : d.idx1),
          tl: idxToTimeMs(Number.isFinite(d.lowIdx) ? d.lowIdx : d.idx2),
          color: d.color,
        };
      }
      return {
        id: d.id,
        type: d.type,
        t1: idxToTimeMs(d.idx1),
        p1: d.p1,
        t2: idxToTimeMs(d.idx2),
        p2: d.p2,
        color: d.color,
      };
    });
  }

  function computeRangeHighLow(idx1, idx2) {
    const n = state.candles.length;
    if (!n) return null;
    const i1 = Math.max(0, Math.min(n - 1, Math.round(Math.min(idx1, idx2))));
    const i2 = Math.max(0, Math.min(n - 1, Math.round(Math.max(idx1, idx2))));
    let high = -Infinity;
    let highIdx = i1;
    let low = Infinity;
    let lowIdx = i1;
    for (let i = i1; i <= i2; i++) {
      const c = state.candles[i];
      if (!c) continue;
      if (c.high > high) {
        high = c.high;
        highIdx = i;
      }
      if (c.low < low) {
        low = c.low;
        lowIdx = i;
      }
    }
    if (!Number.isFinite(high) || !Number.isFinite(low)) return null;
    return { i1, i2, high, highIdx, low, lowIdx, bars: i2 - i1 + 1 };
  }

  function applyRangeHighLowToDrawing(d, idxA, idxB) {
    const res = computeRangeHighLow(idxA, idxB);
    if (!res) return false;
    d.idx1 = res.i1;
    d.idx2 = res.i2;
    d.p1 = res.high;
    d.p2 = res.low;
    d.highIdx = res.highIdx;
    d.lowIdx = res.lowIdx;
    return true;
  }

  function hydrateDrawings(savedList) {
    if (!Array.isArray(savedList) || !state.candles.length) return [];
    return savedList
      .map((d) => {
        if (!d || !d.type) return null;
        if (d.type === 'text') {
          return {
            id: d.id || Date.now() + Math.random(),
            type: 'text',
            idx: timeMsToIdx(d.t || Date.now()),
            price: d.price,
            text: d.text || '',
            color: d.color,
          };
        }
        if (d.type === 'rangehl') {
          const i1 = timeMsToIdx(d.t1 || Date.now());
          const i2 = timeMsToIdx(d.t2 || Date.now());
          const hasStored = Number.isFinite(d.p1) && d.p1 > 0 && Number.isFinite(d.p2) && d.p2 > 0;
          const fallback = !hasStored ? computeRangeHighLow(i1, i2) : null;
          return {
            id: d.id || Date.now() + Math.random(),
            type: 'rangehl',
            idx1: Math.min(i1, i2),
            idx2: Math.max(i1, i2),
            p1: hasStored ? Math.max(d.p1, d.p2) : (fallback ? fallback.high : d.p1),
            p2: hasStored ? Math.min(d.p1, d.p2) : (fallback ? fallback.low : d.p2),
            highIdx: Number.isFinite(d.th) ? timeMsToIdx(d.th) : (fallback ? fallback.highIdx : Math.min(i1, i2)),
            lowIdx: Number.isFinite(d.tl) ? timeMsToIdx(d.tl) : (fallback ? fallback.lowIdx : Math.max(i1, i2)),
            color: d.color,
          };
        }
        return {
          id: d.id || Date.now() + Math.random(),
          type: d.type,
          idx1: timeMsToIdx(d.t1 || Date.now()),
          p1: d.p1,
          idx2: timeMsToIdx(d.t2 || Date.now()),
          p2: d.p2,
          color: d.color,
        };
      })
      .filter(Boolean);
  }

  const pendingVpsSyncKeys = new Set();
  let syncAllProfilesToVps = false;

  function flushProfilesToVps(keyToSync) {
    if (window.location.protocol !== 'http:' && window.location.protocol !== 'https:') return;
    if (keyToSync) pendingVpsSyncKeys.add(keyToSync);
    else syncAllProfilesToVps = true;
    clearTimeout(vpsProfileSyncTimer);
    vpsProfileSyncTimer = setTimeout(() => {
      let payload;
      if (syncAllProfilesToVps) {
        payload = symbolProfiles;
      } else {
        payload = {};
        pendingVpsSyncKeys.forEach((k) => {
          if (symbolProfiles[k]) payload[k] = symbolProfiles[k];
        });
      }
      pendingVpsSyncKeys.clear();
      syncAllProfilesToVps = false;
      if (!Object.keys(payload).length) return;
      fetch('/api/profiles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profiles: payload }),
      }).catch(() => {});
    }, 500);
  }

  function saveCurrentSymbolProfile(markToolCustom = false) {
    if (isHydratingSymbol) return;
    const key = getProfileKey();
    const prev = symbolProfiles[key] || {};
    const candlesMatch = state.candles.length > 0 && state.candlesSymbolKey === key;
    symbolProfiles[key] = {
      updatedAt: Date.now(),
      accountBalance: state.accountBalance,
      syncBalanceToPos: Boolean(state.syncBalanceToPos),
      calcMode: state.calcMode,
      exceedMode: state.exceedMode,
      sizingType: state.sizingType,
      riskLimitPct: state.riskLimitPct,
      margin: state.margin,
      leverage: state.leverage,
      notional: state.notional,
      fixedQty: state.fixedQty,
      includeFee: state.includeFee,
      feeRatePct: state.feeRatePct,
      pyrRatio: state.pyrRatio,
      hasCustomTool: markToolCustom ? true : Boolean(prev.hasCustomTool || (candlesMatch && state.tool)),
      tool: candlesMatch ? serializeTool(state.tool) : (prev.tool ?? null),
      hlines: state.hlines.map((h) => ({ id: h.id, price: h.price })),
      drawings: candlesMatch ? serializeDrawings(state.drawings) : (prev.drawings || []),
    };
    try {
      localStorage.setItem(PROFILES_KEY, JSON.stringify(symbolProfiles));
    } catch (_) {}
    flushProfilesToVps(key);
  }

  function updateProfileBadge() {
    if (!el.activeProfileBadge) return;
    el.activeProfileBadge.textContent = `${getTabDisplayLabel(state.symbol)} 独立配置`;
    el.activeProfileBadge.title = `${state.symbol} 的总本金、仓位、杠杆、风控框与画线均已独立自动保存，切换品种互不覆盖`;
  }

  function applySymbolProfileSettings(market, symbol) {
    isHydratingSymbol = true;
    try {
      const key = getProfileKey(market, symbol);
      const prof = symbolProfiles[key];
      const def = getDefaultProfileForMarket(market);
      const src = prof || def;
      state.calcMode = src.calcMode || def.calcMode;
      state.exceedMode = src.exceedMode || def.exceedMode;
      state.sizingType = src.sizingType || def.sizingType;
      if (market === 'spot' && state.sizingType === 'margin') state.sizingType = 'notional';
      state.riskLimitPct = Number.isFinite(Number(src.riskLimitPct)) ? Number(src.riskLimitPct) : def.riskLimitPct;
      state.margin = Number.isFinite(Number(src.margin)) ? Number(src.margin) : def.margin;
      state.leverage = Number.isFinite(Number(src.leverage)) ? Number(src.leverage) : def.leverage;
      state.notional = Number.isFinite(Number(src.notional)) ? Number(src.notional) : def.notional;
      state.fixedQty = Number.isFinite(Number(src.fixedQty)) ? Number(src.fixedQty) : def.fixedQty;
      state.syncBalanceToPos = true;
      const lev = Math.max(1, market === 'spot' ? 1 : (Number(state.leverage) || 1));
      const rawBal = Number.isFinite(Number(src.accountBalance)) && Number(src.accountBalance) > 0
        ? Number(src.accountBalance)
        : def.accountBalance;
      const calcFromMargin = (Number(state.margin) || 0) * lev;
      const savedNotional = Number(state.notional) || 0;
      const mappedNotional =
        state.sizingType === 'margin'
          ? (savedNotional > 0 && Math.abs(calcFromMargin - savedNotional) < 0.05 * lev ? savedNotional : calcFromMargin)
          : state.sizingType === 'notional'
            ? savedNotional
            : rawBal;
      const finalBal = mappedNotional > 0 && Number.isFinite(mappedNotional) ? Number(mappedNotional.toFixed(2)) : rawBal;
      state.accountBalance = finalBal;
      state.notional = finalBal;
      state.margin = Number((finalBal / lev).toFixed(2));
      state.includeFee = Boolean(src.includeFee);
      state.feeRatePct = Number.isFinite(Number(src.feeRatePct)) ? Number(src.feeRatePct) : def.feeRatePct;
      state.pyrRatio = src.pyrRatio || def.pyrRatio;
      state.hlines = Array.isArray(prof?.hlines) ? prof.hlines.map((h) => ({ id: h.id, price: h.price })) : [];
      state.drawings = [];
      state.pendingDraw = null;
      state.measureBox = null;
      state.tool = null;
      syncInputsFromState();
      updateProfileBadge();
      syncRangeHlBtnUI();
    } finally {
      isHydratingSymbol = false;
    }
  }

  function restoreSymbolProfileGeometry(market, symbol) {
    const key = getProfileKey(market, symbol);
    const prof = symbolProfiles[key];
    isHydratingSymbol = true;
    try {
      if (prof && Array.isArray(prof.drawings)) {
        state.drawings = hydrateDrawings(prof.drawings);
      } else {
        state.drawings = [];
      }
      if (prof && Array.isArray(prof.hlines)) {
        state.hlines = prof.hlines.map((h) => ({ id: h.id, price: h.price }));
      }
      if (prof && prof.tool) {
        state.tool = hydrateTool(prof.tool);
        state.toolHidden = Boolean(state.tool && state.tool.hidden);
      } else {
        state.tool = null;
        state.toolHidden = false;
      }
      updateProfileBadge();
      updatePanelUI();
      syncRangeHlBtnUI();
    } finally {
      isHydratingSymbol = false;
    }
  }

  function buildGlobalPrefsPayload() {
    return {
      updatedAt: state.prefsUpdatedAt || Date.now(),
      candleStyleV3: state.candleStyle,
      chartTheme: state.chartTheme,
      showGrid: state.showGrid,
      ema21: state.showEma[21],
      ema55: state.showEma[55],
      ema200: state.showEma[200],
      showMacroSignals: state.showMacroSignals,
      showTd9: state.showTd9,
      showPdh: state.showPdh,
      showBoll: state.showBoll,
      bollParams: {
        period: Math.max(2, Math.min(1000, Math.round(Number(state.bollParams?.period) || 400))),
        mult: Math.max(0.5, Math.min(5, Number(state.bollParams?.mult) || 2)),
      },
      showVwap: state.showVwap,
      vwapParams: { ...(state.vwapParams || { anchor: 'auto', period: 20, band1: false, band2: false }) },
      usPrePost: state.usPrePost,
      showObv: state.showObv,
      showRsi: state.showRsi,
      showOi: state.showOi,
      obvParams: {
        showMa: Boolean(state.obvParams?.showMa),
        maType: state.obvParams?.maType === 'SMA' ? 'SMA' : 'EMA',
        maPeriod: Math.max(2, Math.min(500, Math.round(Number(state.obvParams?.maPeriod) || 20))),
      },
      oiParams: { ...(state.oiParams || { unit: 'usdt', showMa: true, maPeriod: 20 }) },
      rsiParams: {
        lines: (state.rsiParams?.lines || []).map((l) => ({ ...l })),
        ob: Math.max(50, Math.min(95, Math.round(Number(state.rsiParams?.ob) || 80))),
        os: Math.max(5, Math.min(50, Math.round(Number(state.rsiParams?.os) || 20))),
      },
      scaleMode: state.scaleMode,
      magnet: state.magnet,
      toolLayer: state.toolLayer,
    };
  }

  function applyGlobalPrefs(p) {
    if (!p || typeof p !== 'object') return;
    if (p.chartTheme === 'light' || p.chartTheme === 'dark') {
      state.chartTheme = p.chartTheme;
      document.body.dataset.theme = state.chartTheme;
    }
    if (p.showGrid !== undefined) state.showGrid = Boolean(p.showGrid);
    if (p.candleStyleV3) state.candleStyle = p.candleStyleV3;
    if (p.ema21 !== undefined) state.showEma[21] = Boolean(p.ema21);
    if (p.ema55 !== undefined) state.showEma[55] = Boolean(p.ema55);
    if (p.ema200 !== undefined) state.showEma[200] = Boolean(p.ema200);
    if (p.showMacroSignals !== undefined) state.showMacroSignals = Boolean(p.showMacroSignals);
    if (p.showTd9 !== undefined) state.showTd9 = Boolean(p.showTd9);
    if (p.showPdh !== undefined) state.showPdh = Boolean(p.showPdh);
    if (p.showBoll !== undefined) state.showBoll = Boolean(p.showBoll);
    if (p.bollParams && typeof p.bollParams === 'object') {
      state.bollParams = {
        period: Math.max(2, Math.min(1000, Math.round(Number(p.bollParams.period) || 400))),
        mult: Math.max(0.5, Math.min(5, Number(p.bollParams.mult) || 2)),
      };
    }
    if (p.showVwap !== undefined) state.showVwap = Boolean(p.showVwap);
    if (p.vwapParams && typeof p.vwapParams === 'object') state.vwapParams = { ...p.vwapParams };
    if (p.usPrePost !== undefined) state.usPrePost = Boolean(p.usPrePost);
    if (p.showObv !== undefined) state.showObv = Boolean(p.showObv);
    if (p.showRsi !== undefined) state.showRsi = Boolean(p.showRsi);
    if (p.showOi !== undefined) state.showOi = Boolean(p.showOi);
    if (p.obvParams && typeof p.obvParams === 'object') {
      state.obvParams = {
        showMa: Boolean(p.obvParams.showMa),
        maType: p.obvParams.maType === 'SMA' ? 'SMA' : 'EMA',
        maPeriod: Math.max(2, Math.min(500, Math.round(Number(p.obvParams.maPeriod) || 20))),
      };
    }
    if (p.oiParams && typeof p.oiParams === 'object') state.oiParams = { ...p.oiParams };
    if (p.rsiParams && typeof p.rsiParams === 'object' && Array.isArray(p.rsiParams.lines)) {
      state.rsiParams = {
        lines: p.rsiParams.lines.map((l) => ({ ...l })),
        ob: Math.max(50, Math.min(95, Math.round(Number(p.rsiParams.ob) || 80))),
        os: Math.max(5, Math.min(50, Math.round(Number(p.rsiParams.os) || 20))),
      };
    }
    if (p.scaleMode === 'log' || p.scaleMode === 'linear') state.scaleMode = p.scaleMode;
    if (p.magnet !== undefined) state.magnet = Boolean(p.magnet);
    if (p.toolLayer === 'behind' || p.toolLayer === 'front') state.toolLayer = p.toolLayer;
    if (p.updatedAt) state.prefsUpdatedAt = Number(p.updatedAt);
  }

  async function pullProfilesFromVps() {
    if (window.location.protocol !== 'http:' && window.location.protocol !== 'https:') return;
    try {
      const res = await fetch('/api/profiles');
      if (!res.ok) return;
      const data = await res.json();
      const remote = data && typeof data.profiles === 'object' ? data.profiles : null;
      if (!remote) return;
      let changed = false;
      const curKey = getProfileKey();
      let curUpdated = false;
      let wlUpdated = false;
      let plUpdated = false;
      let prefsUpdated = false;
      Object.entries(remote).forEach(([k, v]) => {
        if (!v || typeof v !== 'object') return;
        const local = symbolProfiles[k];
        if (!local || (v.updatedAt || 0) > (local.updatedAt || 0)) {
          symbolProfiles[k] = v;
          changed = true;
          if (k === curKey) curUpdated = true;
          if (k === '__watchlist__' && Array.isArray(v.items) && (v.updatedAt || 0) > (state.watchlistUpdatedAt || 0)) {
            state.watchlist = normalizeWatchlistItems(v.items);
            state.watchlistUpdatedAt = v.updatedAt || Date.now();
            wlUpdated = true;
          }
          if (k === '__pushlist__' && Array.isArray(v.items) && (v.updatedAt || 0) > (state.pushListUpdatedAt || 0)) {
            state.pushList = normalizeWatchlistItems(v.items);
            state.pushListUpdatedAt = v.updatedAt || Date.now();
            plUpdated = true;
          }
          if (k === '__prefs__' && (v.updatedAt || 0) > (state.prefsUpdatedAt || 0)) {
            applyGlobalPrefs(v);
            prefsUpdated = true;
          }
        }
      });

      // First-time migration: if browser has saved prefs and VPS __prefs__ is absent/older, push up to VPS
      const remotePrefsTs = Number(remote.__prefs__?.updatedAt) || 0;
      if (!prefsUpdated && (state.prefsUpdatedAt || 0) > remotePrefsTs) {
        state.prefsUpdatedAt = Date.now();
        symbolProfiles.__prefs__ = buildGlobalPrefsPayload();
        changed = true;
        persistPrefs(false, false);
        flushProfilesToVps('__prefs__');
      }

      if (changed) {
        try {
          localStorage.setItem(PROFILES_KEY, JSON.stringify(symbolProfiles));
        } catch (_) {}
        if (prefsUpdated) {
          persistPrefs(false, false);
          syncInputsFromState();
          if (state.candles.length) {
            recalcIndicators();
            updateOhlcBar(state.hoverBarIdx >= 0 ? state.hoverBarIdx : state.candles.length - 1);
            render();
          }
        }
        if (wlUpdated || plUpdated) {
          persistPrefs(false, false);
          renderWatchlistPanel();
          renderTgPushChips();
          if (state.wlDockOpen) {
            syncWatchlistLiveStream();
          }
        }
        if (curUpdated && state.candles.length) {
          applySymbolProfileSettings(state.market, state.symbol);
          restoreSymbolProfileGeometry(state.market, state.symbol);
          render();
        }
      }
    } catch (_) {}
  }

  function persistPrefs(alsoSaveProfile = true, syncVps = true) {
    if (syncVps) {
      state.prefsUpdatedAt = Date.now();
    }
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          prefsUpdatedAt: state.prefsUpdatedAt,
          market: state.market,
          symbol: state.symbol,
          lastCryptoSymbol: state.lastCryptoSymbol,
          lastUsSymbol: state.lastUsSymbol,
          interval: state.interval,
          candleStyleV3: state.candleStyle,
          chartTheme: state.chartTheme,
          showGrid: state.showGrid,
          panelState: (state.wlDockOpen || state.drawerTab) ? 'expanded' : 'hidden',
          panelWidth: state.panelWidth,
          drawerWidth: state.drawerWidth,
          wlDockOpen: state.wlDockOpen,
          drawerTab: state.drawerTab,
          wlSplitPct: state.wlSplitPct,
          activeRailTab: state.drawerTab || 'watchlist',
          pinnedTabs: state.pinnedTabs,
          usPinnedTabs: state.usPinnedTabs,
          watchlist: state.watchlist,
          watchlistFilter: state.watchlistFilter,
          watchlistUpdatedAt: state.watchlistUpdatedAt,
          pushList: state.pushList,
          pushListUpdatedAt: state.pushListUpdatedAt,
          ema21: state.showEma[21],
          ema55: state.showEma[55],
          ema200: state.showEma[200],
          showMacroSignals: state.showMacroSignals,
          showTd9: state.showTd9,
          showPdh: state.showPdh,
          showBoll: state.showBoll,
          bollParams: state.bollParams,
          showVwap: state.showVwap,
          vwapParams: state.vwapParams,
          usPrePost: state.usPrePost,
          showObv: state.showObv,
          showRsi: state.showRsi,
          showOi: state.showOi,
          obvParams: state.obvParams,
          oiParams: state.oiParams,
          rsiParams: state.rsiParams,
          alerts: state.alerts,
          scaleMode: state.scaleMode,
          magnet: state.magnet,
          showLiq: state.showLiq,
          showRiskLine: state.showRiskLine,
          showRRuler: state.showRRuler,
          toolLayer: state.toolLayer,
          toolHidden: state.toolHidden,
        })
      );
    } catch (_) {}
    if (syncVps) {
      symbolProfiles.__prefs__ = buildGlobalPrefsPayload();
      try {
        localStorage.setItem(PROFILES_KEY, JSON.stringify(symbolProfiles));
      } catch (_) {}
      flushProfilesToVps('__prefs__');
    }
    if (alsoSaveProfile && !isHydratingSymbol) {
      saveCurrentSymbolProfile(false);
    }
  }

  const AXIS_RIGHT_W = 90;
  const AXIS_BOTTOM_H = 26;

  // ---------------- DOM Refs ----------------
  const el = {
    marketTypeGroup: document.getElementById('marketTypeGroup'),
    coreWatchlist: document.getElementById('coreWatchlist'),
    symbolModalTrigger: document.getElementById('symbolModalTrigger'),
    activeSymbolName: document.getElementById('activeSymbolName'),
    activeProfileBadge: document.getElementById('activeProfileBadge'),
    symbolCountBadge: document.getElementById('symbolCountBadge'),
    tickerLastPrice: document.getElementById('tickerLastPrice'),
    tickerChangePct: document.getElementById('tickerChangePct'),
    tickerHigh24: document.getElementById('tickerHigh24'),
    tickerLow24: document.getElementById('tickerLow24'),
    tickerVol24: document.getElementById('tickerVol24'),
    tickerFundingWrap: document.getElementById('tickerFundingWrap'),
    tickerFunding: document.getElementById('tickerFunding'),

    intervalGroup: document.getElementById('intervalGroup'),
    extraIntervalSelect: document.getElementById('extraIntervalSelect'),
    ema21Toggle: document.getElementById('ema21Toggle'),
    ema55Toggle: document.getElementById('ema55Toggle'),
    ema200Toggle: document.getElementById('ema200Toggle'),
    td9Toggle: document.getElementById('td9Toggle'),
    pdhToggle: document.getElementById('pdhToggle'),
    rangeHlBtn: document.getElementById('rangeHlBtn'),
    bollToggle: document.getElementById('bollToggle'),
    bollCfgBtn: document.getElementById('bollCfgBtn'),
    bollParamMenu: document.getElementById('bollParamMenu'),
    bollPeriodInput: document.getElementById('bollPeriodInput'),
    bollMultInput: document.getElementById('bollMultInput'),
    bollResetBtn: document.getElementById('bollResetBtn'),
    vwapToggle: document.getElementById('vwapToggle'),
    vwapCfgBtn: document.getElementById('vwapCfgBtn'),
    vwapParamMenu: document.getElementById('vwapParamMenu'),
    vwapAnchorSelect: document.getElementById('vwapAnchorSelect'),
    vwapPeriodField: document.getElementById('vwapPeriodField'),
    vwapPeriodInput: document.getElementById('vwapPeriodInput'),
    vwapBand1Toggle: document.getElementById('vwapBand1Toggle'),
    vwapBand2Toggle: document.getElementById('vwapBand2Toggle'),
    vwapResetBtn: document.getElementById('vwapResetBtn'),
    oiWrap: document.getElementById('oiWrap'),
    oiToggle: document.getElementById('oiToggle'),
    oiCfgBtn: document.getElementById('oiCfgBtn'),
    oiParamMenu: document.getElementById('oiParamMenu'),
    oiUnitSelect: document.getElementById('oiUnitSelect'),
    oiMaToggle: document.getElementById('oiMaToggle'),
    oiMaPeriodInput: document.getElementById('oiMaPeriodInput'),
    oiResetBtn: document.getElementById('oiResetBtn'),
    usPrePostWrap: document.getElementById('usPrePostWrap'),
    usPrePostToggle: document.getElementById('usPrePostToggle'),
    obvToggle: document.getElementById('obvToggle'),
    rsiToggle: document.getElementById('rsiToggle'),
    obvCfgBtn: document.getElementById('obvCfgBtn'),
    rsiCfgBtn: document.getElementById('rsiCfgBtn'),
    obvParamMenu: document.getElementById('obvParamMenu'),
    rsiParamMenu: document.getElementById('rsiParamMenu'),
    obvMaToggle: document.getElementById('obvMaToggle'),
    obvMaTypeSelect: document.getElementById('obvMaTypeSelect'),
    obvMaPeriodInput: document.getElementById('obvMaPeriodInput'),
    obvResetBtn: document.getElementById('obvResetBtn'),
    rsi1Toggle: document.getElementById('rsi1Toggle'),
    rsi1PeriodInput: document.getElementById('rsi1PeriodInput'),
    rsi2Toggle: document.getElementById('rsi2Toggle'),
    rsi2PeriodInput: document.getElementById('rsi2PeriodInput'),
    rsi3Toggle: document.getElementById('rsi3Toggle'),
    rsi3PeriodInput: document.getElementById('rsi3PeriodInput'),
    rsiObInput: document.getElementById('rsiObInput'),
    rsiOsInput: document.getElementById('rsiOsInput'),
    rsiResetBtn: document.getElementById('rsiResetBtn'),
    alertListBtn: document.getElementById('alertListBtn'),
    alertCountBadge: document.getElementById('alertCountBadge'),
    mtfStrip: document.getElementById('mtfStrip'),
    createLongBtn: document.getElementById('createLongBtn'),
    createShortBtn: document.getElementById('createShortBtn'),
    candleStyleBtn: document.getElementById('candleStyleBtn'),
    gridToggleBtn: document.getElementById('gridToggleBtn'),
    themeToggleBtn: document.getElementById('themeToggleBtn'),
    clearToolBtn: document.getElementById('clearToolBtn'),
    connectionStatus: document.getElementById('connectionStatus'),
    netLatencyText: document.getElementById('netLatencyText'),
    netStatusPopover: document.getElementById('netStatusPopover'),
    netPopTitle: document.getElementById('netPopTitle'),
    netPopSub: document.getElementById('netPopSub'),
    netPopMs: document.getElementById('netPopMs'),
    netPopBars: document.getElementById('netPopBars'),
    netPopFeed: document.getElementById('netPopFeed'),
    netReconnectBtn: document.getElementById('netReconnectBtn'),
    historyLoader: document.getElementById('historyLoader'),
    chartToast: document.getElementById('chartToast'),
    candleDetailCard: document.getElementById('candleDetailCard'),
    cdcTime: document.getElementById('cdcTime'),
    cdcOpen: document.getElementById('cdcOpen'),
    cdcHigh: document.getElementById('cdcHigh'),
    cdcLow: document.getElementById('cdcLow'),
    cdcClose: document.getElementById('cdcClose'),
    cdcChgAmt: document.getElementById('cdcChgAmt'),
    cdcChgPct: document.getElementById('cdcChgPct'),
    cdcAmp: document.getElementById('cdcAmp'),
    cdcToNow: document.getElementById('cdcToNow'),
    cdcVol: document.getElementById('cdcVol'),

    railPointerBtn: document.getElementById('railPointerBtn'),
    railLongBtn: document.getElementById('railLongBtn'),
    railShortBtn: document.getElementById('railShortBtn'),
    railTrendBtn: document.getElementById('railTrendBtn'),
    railHLineBtn: document.getElementById('railHLineBtn'),
    railFibBtn: document.getElementById('railFibBtn'),
    railRectBtn: document.getElementById('railRectBtn'),
    railMeasureBtn: document.getElementById('railMeasureBtn'),
    railTextBtn: document.getElementById('railTextBtn'),
    railAlertBtn: document.getElementById('railAlertBtn'),
    railMagnetBtn: document.getElementById('railMagnetBtn'),
    railFitBtn: document.getElementById('railFitBtn'),
    railUndoBtn: document.getElementById('railUndoBtn'),
    railClearLinesBtn: document.getElementById('railClearLinesBtn'),
    toolLockBtn: document.getElementById('toolLockBtn'),
    toolRestorePill: document.getElementById('toolRestorePill'),
    toolCtxMenu: document.getElementById('toolCtxMenu'),
    ctxOpenPosBtn: document.getElementById('ctxOpenPosBtn'),
    ctxOpenPosLabel: document.getElementById('ctxOpenPosLabel'),
    ctxSnapEntryBtn: document.getElementById('ctxSnapEntryBtn'),
    ctxSnapSlBtn: document.getElementById('ctxSnapSlBtn'),
    ctxSnapSlLabel: document.getElementById('ctxSnapSlLabel'),
    ctxFlipBtn: document.getElementById('ctxFlipBtn'),
    ctxFlipLabel: document.getElementById('ctxFlipLabel'),
    ctxLockBtn: document.getElementById('ctxLockBtn'),
    ctxLockLabel: document.getElementById('ctxLockLabel'),
    ctxLayerBtn: document.getElementById('ctxLayerBtn'),
    ctxLayerLabel: document.getElementById('ctxLayerLabel'),
    ctxVisGteLabel: document.getElementById('ctxVisGteLabel'),
    ctxVisLteLabel: document.getElementById('ctxVisLteLabel'),
    ctxVisOnlyLabel: document.getElementById('ctxVisOnlyLabel'),
    ctxHideBtn: document.getElementById('ctxHideBtn'),
    ctxHideLabel: document.getElementById('ctxHideLabel'),
    ctxDeleteBtn: document.getElementById('ctxDeleteBtn'),

    autoScaleBtn: document.getElementById('autoScaleBtn'),
    logScaleBtn: document.getElementById('logScaleBtn'),

    ohlcBar: document.getElementById('ohlcBar'),
    ohlcSymbol: document.getElementById('ohlcSymbol'),
    ohlcO: document.getElementById('ohlcO'),
    ohlcH: document.getElementById('ohlcH'),
    ohlcL: document.getElementById('ohlcL'),
    ohlcC: document.getElementById('ohlcC'),
    ohlcV: document.getElementById('ohlcV'),
    ohlcChg: document.getElementById('ohlcChg'),
    legendEma21: document.getElementById('legendEma21'),
    legendEma55: document.getElementById('legendEma55'),
    legendEma200: document.getElementById('legendEma200'),
    legendBoll: document.getElementById('legendBoll'),
    legendVwap: document.getElementById('legendVwap'),
    historySpanBadge: document.getElementById('historySpanBadge'),

    calcModeGroup: document.getElementById('calcModeGroup'),
    modeBadge: document.getElementById('modeBadge'),
    accountBalance: document.getElementById('accountBalance'),
    balanceAnchorTag: document.getElementById('balanceAnchorTag'),
    notionalMarginHint: document.getElementById('notionalMarginHint'),
    marginNotionalHint: document.getElementById('marginNotionalHint'),
    qtyNotionalHint: document.getElementById('qtyNotionalHint'),
    riskLimitPct: document.getElementById('riskLimitPct'),
    maxRiskUsdtLabel: document.getElementById('maxRiskUsdtLabel'),
    riskQuickPills: document.getElementById('riskQuickPills'),
    exceedBehaviorBox: document.getElementById('exceedBehaviorBox'),
    exceedModeGroup: document.getElementById('exceedModeGroup'),
    positionConfigCard: document.getElementById('positionConfigCard'),
    posNotionalPreview: document.getElementById('posNotionalPreview'),
    sizingTypeGroup: document.getElementById('sizingTypeGroup'),
    paneMargin: document.getElementById('paneMargin'),
    paneNotional: document.getElementById('paneNotional'),
    paneQty: document.getElementById('paneQty'),
    sharedLeverageBox: document.getElementById('sharedLeverageBox'),
    marginInput: document.getElementById('marginInput'),
    leverageInput: document.getElementById('leverageInput'),
    levQuickPills: document.getElementById('levQuickPills'),
    notionalInput: document.getElementById('notionalInput'),
    qtyInput: document.getElementById('qtyInput'),
    includeFeeToggle: document.getElementById('includeFeeToggle'),
    feeRateInput: document.getElementById('feeRateInput'),
    showLiqToggle: document.getElementById('showLiqToggle'),
    showRiskLineToggle: document.getElementById('showRiskLineToggle'),
    showRRulerToggle: document.getElementById('showRRulerToggle'),
    exportBackupBtn: document.getElementById('exportBackupBtn'),
    importBackupBtn: document.getElementById('importBackupBtn'),
    importBackupInput: document.getElementById('importBackupInput'),
    atrStopBadge: document.getElementById('atrStopBadge'),

    riskStatusTag: document.getElementById('riskStatusTag'),
    riskPctDisplay: document.getElementById('riskPctDisplay'),
    riskMeterFill: document.getElementById('riskMeterFill'),
    riskMeterThreshold: document.getElementById('riskMeterThreshold'),
    riskAlertBanner: document.getElementById('riskAlertBanner'),
    tpPriceInput: document.getElementById('tpPriceInput'),
    entryPriceInput: document.getElementById('entryPriceInput'),
    slPriceInput: document.getElementById('slPriceInput'),
    metricSideRR: document.getElementById('metricSideRR'),
    metricQty: document.getElementById('metricQty'),
    metricLev: document.getElementById('metricLev'),
    metricTp: document.getElementById('metricTp'),
    metricSl: document.getElementById('metricSl'),
    riskLinePriceLabel: document.getElementById('riskLinePriceLabel'),
    metricRiskPrice: document.getElementById('metricRiskPrice'),
    snapToRiskBtn: document.getElementById('snapToRiskBtn'),
    metricLiqRow: document.getElementById('metricLiqRow'),
    metricLiq: document.getElementById('metricLiq'),
    metricFeeRow: document.getElementById('metricFeeRow'),
    metricFee: document.getElementById('metricFee'),

    rollUnlockBadge: document.getElementById('rollUnlockBadge'),
    heroRollBadge: document.getElementById('heroRollBadge'),
    railRollBadge: document.getElementById('railRollBadge'),
    pyrRatioPills: document.getElementById('pyrRatioPills'),
    pyrRow2: document.getElementById('pyrRow2'),
    pyrRow3: document.getElementById('pyrRow3'),
    pyrTag1: document.getElementById('pyrTag1'),
    pyrTag2: document.getElementById('pyrTag2'),
    pyrTag3: document.getElementById('pyrTag3'),
    pyrP1: document.getElementById('pyrP1'),
    pyrN1: document.getElementById('pyrN1'),
    pyrAvg1: document.getElementById('pyrAvg1'),
    pyrP2: document.getElementById('pyrP2'),
    pyrN2: document.getElementById('pyrN2'),
    pyrAvg2: document.getElementById('pyrAvg2'),
    pyrP3: document.getElementById('pyrP3'),
    pyrN3: document.getElementById('pyrN3'),
    pyrAvg3: document.getElementById('pyrAvg3'),
    pyrTotalPos: document.getElementById('pyrTotalPos'),
    pyrBreakeven: document.getElementById('pyrBreakeven'),
    pyrCombinedTp: document.getElementById('pyrCombinedTp'),

    symbolModalBackdrop: document.getElementById('symbolModalBackdrop'),
    openMoreSymBtn: document.getElementById('openMoreSymBtn'),
    panelToggleBtn: document.getElementById('panelToggleBtn'),
    panelResizer: document.getElementById('panelResizer'),
    workspace: document.querySelector('.workspace'),
    chartDrawerToggleBtn: document.getElementById('chartDrawerToggleBtn'),
    riskDock: document.getElementById('riskDock'),
    riskDrawerTitle: document.getElementById('riskDrawerTitle'),
    wlSimDock: document.getElementById('wlSimDock'),
    wlFullscreenBtn: document.getElementById('wlFullscreenBtn'),
    simDockPeekBar: document.getElementById('simDockPeekBar'),
    simPeekDot: document.getElementById('simPeekDot'),
    simPeekHorizon: document.getElementById('simPeekHorizon'),
    simPeekSummary: document.getElementById('simPeekSummary'),
    simBottomSheet: document.getElementById('simBottomSheet'),
    simDrawerCloseBtn: document.getElementById('simDrawerCloseBtn'),
    riskPanel: document.getElementById('riskPanel'),
    panelRestoreFab: document.getElementById('panelRestoreFab'),
    fabRiskText: document.getElementById('fabRiskText'),
    panelBody: document.getElementById('panelBody'),
    rightToolRail: document.getElementById('rightToolRail'),
    wlCountBadge: document.getElementById('wlCountBadge'),
    wlAddBtn: document.getElementById('wlAddBtn'),
    wlFilterGroup: document.getElementById('wlFilterGroup'),
    wlPushTabCnt: document.getElementById('wlPushTabCnt'),
    wlResTabCnt: document.getElementById('wlResTabCnt'),
    wlSortChgBtn: document.getElementById('wlSortChgBtn'),
    wlSort7dBtn: document.getElementById('wlSort7dBtn'),
    wlSort30dBtn: document.getElementById('wlSort30dBtn'),
    wlSortVolBtn: document.getElementById('wlSortVolBtn'),
    wlList: document.getElementById('wlList'),
    railSimDot: document.getElementById('railSimDot'),
    simPanel: document.getElementById('simPanel'),
    simTotalDaysBadge: document.getElementById('simTotalDaysBadge'),
    simEmptyState: document.getElementById('simEmptyState'),
    simQuickTfs: document.getElementById('simQuickTfs'),
    simContent: document.getElementById('simContent'),
    simStatusBanner: document.getElementById('simStatusBanner'),
    simVerdictBox: document.getElementById('simVerdictBox'),
    simVerdictMain: document.getElementById('simVerdictMain'),
    simVerdictSub: document.getElementById('simVerdictSub'),
    simOutcomeHead: document.getElementById('simOutcomeHead'),
    simOutcomeResetBtn: document.getElementById('simOutcomeResetBtn'),
    simOutcomeBtnA: document.getElementById('simOutcomeBtnA'),
    simOutcomeBtnB: document.getElementById('simOutcomeBtnB'),
    simOutcomeLabelA: document.getElementById('simOutcomeLabelA'),
    simOutcomeLabelB: document.getElementById('simOutcomeLabelB'),
    simOutcomePctA: document.getElementById('simOutcomePctA'),
    simOutcomePctB: document.getElementById('simOutcomePctB'),
    simOutcomeDaysA: document.getElementById('simOutcomeDaysA'),
    simOutcomeDaysB: document.getElementById('simOutcomeDaysB'),
    simProbBarA: document.getElementById('simProbBarA'),
    simProbBarB: document.getElementById('simProbBarB'),
    simOutcomeHint: document.getElementById('simOutcomeHint'),
    simTargetsTitle: document.getElementById('simTargetsTitle'),
    simOpenRef: document.getElementById('simOpenRef'),
    simHi80Price: document.getElementById('simHi80Price'),
    simHi80Pct: document.getElementById('simHi80Pct'),
    simHi50Price: document.getElementById('simHi50Price'),
    simHi50Pct: document.getElementById('simHi50Pct'),
    simHi20Price: document.getElementById('simHi20Price'),
    simHi20Pct: document.getElementById('simHi20Pct'),
    simLo80Price: document.getElementById('simLo80Price'),
    simLo80Pct: document.getElementById('simLo80Pct'),
    simLo50Price: document.getElementById('simLo50Price'),
    simLo50Pct: document.getElementById('simLo50Pct'),
    simLo20Price: document.getElementById('simLo20Price'),
    simLo20Pct: document.getElementById('simLo20Pct'),
    simHiTimingTag: document.getElementById('simHiTimingTag'),
    simLoTimingTag: document.getElementById('simLoTimingTag'),
    simHiTimingText: document.getElementById('simHiTimingText'),
    simLoTimingText: document.getElementById('simLoTimingText'),
    liveClock: document.getElementById('liveClock'),
    symbolSearchInput: document.getElementById('symbolSearchInput'),
    symbolModalClose: document.getElementById('symbolModalClose'),
    modalMarketGroup: document.getElementById('modalMarketGroup'),
    symbolFilterTabs: document.getElementById('symbolFilterTabs'),
    symbolListContainer: document.getElementById('symbolListContainer'),

    alertsModalBackdrop: document.getElementById('alertsModalBackdrop'),
    alertsModalClose: document.getElementById('alertsModalClose'),
    alertsModalTabs: document.getElementById('alertsModalTabs'),
    tgTabDot: document.getElementById('tgTabDot'),
    alertsTabPane: document.getElementById('alertsTabPane'),
    telegramTabPane: document.getElementById('telegramTabPane'),
    alertsScopeGroup: document.getElementById('alertsScopeGroup'),
    alertPriceInput: document.getElementById('alertPriceInput'),
    addAlertPriceBtn: document.getElementById('addAlertPriceBtn'),
    addEntryAlertBtn: document.getElementById('addEntryAlertBtn'),
    add2RAlertBtn: document.getElementById('add2RAlertBtn'),
    alertsListContainer: document.getElementById('alertsListContainer'),
    tgEnabledToggle: document.getElementById('tgEnabledToggle'),
    tgModeBadge: document.getElementById('tgModeBadge'),
    tgTokenInput: document.getElementById('tgTokenInput'),
    tgChatIdInput: document.getElementById('tgChatIdInput'),
    tgDetectChatBtn: document.getElementById('tgDetectChatBtn'),
    tgPlanAlertsToggle: document.getElementById('tgPlanAlertsToggle'),
    tgPriceAlertsToggle: document.getElementById('tgPriceAlertsToggle'),
    tgEmaCrossToggle: document.getElementById('tgEmaCrossToggle'),
    tgTf15m: document.getElementById('tgTf15m'),
    tgTf1h: document.getElementById('tgTf1h'),
    tgTf4h: document.getElementById('tgTf4h'),
    tgTf1d: document.getElementById('tgTf1d'),
    tgPreAlertToggle: document.getElementById('tgPreAlertToggle'),
    tgSimDigestToggle: document.getElementById('tgSimDigestToggle'),
    tgDigest0815: document.getElementById('tgDigest0815'),
    tgDigest1215: document.getElementById('tgDigest1215'),
    tgDigest2015: document.getElementById('tgDigest2015'),
    tgDigestTestBtn: document.getElementById('tgDigestTestBtn'),
    tgPushCountLabel: document.getElementById('tgPushCountLabel'),
    tgPushPreviewChips: document.getElementById('tgPushPreviewChips'),
    tgManagePushListBtn: document.getElementById('tgManagePushListBtn'),
    tgSaveBtn: document.getElementById('tgSaveBtn'),
    tgTestBtn: document.getElementById('tgTestBtn'),
    tgStatusBar: document.getElementById('tgStatusBar'),
  };

  // ---------------- Formatting Helpers ----------------
  function getPriceDecimals(price) {
    if (state.tickSize && state.tickSize > 0 && state.tickSize < 1) {
      const dec = Math.round(-Math.log10(state.tickSize));
      if (dec >= 0 && dec <= 8) return dec;
    }
    const p = Math.abs(price || 0);
    if (p >= 1000) return 2;
    if (p >= 100) return 2;
    if (p >= 10) return 3;
    if (p >= 1) return 4;
    if (p >= 0.01) return 5;
    if (p >= 0.0001) return 6;
    return 8;
  }

  function fmtPrice(p) {
    if (!Number.isFinite(p)) return '--';
    const d = getPriceDecimals(p);
    return p.toLocaleString('en-US', {
      minimumFractionDigits: d,
      maximumFractionDigits: d,
    });
  }

  function fmtPriceRaw(p) {
    if (!Number.isFinite(p)) return '';
    return Number(p.toFixed(getPriceDecimals(p))).toString();
  }

  function fmtUsdt(v, withSign = false) {
    if (!Number.isFinite(v)) return '--';
    const sign = withSign ? (v > 0 ? '+' : v < 0 ? '-' : '') : v < 0 ? '-' : '';
    return `${sign}${Math.abs(v).toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`;
  }

  function fmtUsdtCompact(v, withSign = false) {
    if (!Number.isFinite(v)) return '--';
    const sign = withSign ? (v > 0 ? '+' : v < 0 ? '-' : '') : v < 0 ? '-' : '';
    const abs = Math.abs(v);
    const isInt = Math.abs(abs - Math.round(abs)) < 0.01;
    return `${sign}${abs.toLocaleString('en-US', {
      minimumFractionDigits: isInt ? 0 : 2,
      maximumFractionDigits: isInt ? 0 : 2,
    })}`;
  }

  function fmtCompact(v) {
    if (!Number.isFinite(v)) return '--';
    const a = Math.abs(v);
    if (a >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
    if (a >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
    if (a >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
    return v.toFixed(2);
  }

  function fmtQty(q) {
    if (!Number.isFinite(q) || q <= 0) return '0';
    let s;
    if (q >= 10000) s = q.toFixed(0);
    else if (q >= 1000) s = q.toFixed(1);
    else if (q >= 10) s = q.toFixed(2);
    else if (q >= 1) s = q.toFixed(3);
    else if (q >= 0.01) s = q.toFixed(4);
    else s = q.toFixed(6);
    return s.includes('.') ? s.replace(/\.?0+$/, '') : s;
  }

  function getBaseAssetUnit() {
    if (state.market === 'us') return '股';
    const sym = String(state.symbol || '');
    return sym.endsWith('USDT') ? sym.slice(0, -4) : sym;
  }

  // Official Binance USDT-M Isolated Margin Maintenance Margin Rate & Maintenance Amount (cum)
  function getBinanceIsolatedMmrTier(symbol, notional) {
    const sym = String(symbol || '').toUpperCase();
    const isMajor = sym === 'BTCUSDT' || sym === 'ETHUSDT';
    if (isMajor) {
      if (notional <= 50_000) return { mmr: 0.004, cum: 0 };
      if (notional <= 250_000) return { mmr: 0.005, cum: 50 };
      if (notional <= 1_000_000) return { mmr: 0.01, cum: 1300 };
      return { mmr: 0.025, cum: 16300 };
    }
    if (notional <= 50_000) return { mmr: 0.005, cum: 0 };
    if (notional <= 250_000) return { mmr: 0.01, cum: 250 };
    return { mmr: 0.025, cum: 4000 };
  }

  function fmtCountdown(msLeft) {
    if (msLeft <= 0) return '00:00';
    const sec = Math.floor(msLeft / 1000);
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const p2 = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${p2(h)}:${p2(m)}:${p2(s)}` : `${p2(m)}:${p2(s)}`;
  }

  // ---------------- Technical Indicators (Delegated to indicators.js) ----------------
  function computeEMA(candles, period) {
    return window.RiskIndicators.computeEMA(candles, period);
  }
  function computeBOLL(candles, period = 400, mult = 2) {
    return window.RiskIndicators.computeBOLL(candles, period, mult);
  }
  function computeLatestATR(period = 14) {
    return window.RiskIndicators.computeLatestATR(state.candles, period);
  }
  function computeMacroSignals() {
    state.macroSignals = window.RiskIndicators.computeMacroSignals(state.candles, state.ema21, state.ema200);
  }
  function computeTD9() {
    state.td9Signals = window.RiskIndicators.computeTD9(state.candles);
  }
  function computeOBV(candles, params) {
    return window.RiskIndicators.computeOBV(candles, params);
  }
  function computeRSI(candles, period) {
    return window.RiskIndicators.computeRSI(candles, period);
  }
  function getEffectiveVwapAnchor(params, interval) {
    return window.RiskIndicators.getEffectiveVwapAnchor(params, interval);
  }
  function computeVWAP(candles, params, market, interval) {
    return window.RiskIndicators.computeVWAP(candles, params, market, interval);
  }

  let oiFetchReqId = 0;
  function alignOiToCandles() {
    const n = state.candles.length;
    const series = new Array(n).fill(null);
    const ma = new Array(n).fill(null);
    const raw = state.oiRaw;
    if (state.market !== 'futures' || !n || !raw || raw.symbol !== state.symbol) {
      state.oiSeries = series;
      state.oiMa = ma;
      return;
    }

    const useUsdt = (state.oiParams?.unit || 'usdt') === 'usdt';
    const items = Array.isArray(raw.items) ? raw.items : [];
    const stepMs = window.BinanceIntervalMs(state.interval);
    const oiStepMs = window.BinanceIntervalMs(raw.period || '1h');
    const maxGap = Math.max(stepMs, oiStepMs) * 1.6;

    if (items.length) {
      let j = 0;
      const firstTs = items[0][0];
      for (let i = 0; i < n; i++) {
        const ct = state.candles[i].time;
        if (ct + maxGap < firstTs) continue;
        while (j + 1 < items.length && items[j + 1][0] <= ct + stepMs * 0.5) {
          j++;
        }
        if (Math.abs(items[j][0] - ct) <= maxGap || (items[j][0] <= ct && ct - items[j][0] <= maxGap)) {
          const val = useUsdt ? items[j][2] : items[j][1];
          if (Number.isFinite(val) && val > 0) series[i] = val;
        }
      }
    }

    // Patch latest candle with live /fapi/v1/openInterest reading
    if (Number.isFinite(raw.liveQty) && raw.liveQty > 0 && n > 0) {
      const lastClose = state.candles[n - 1].close;
      series[n - 1] = useUsdt ? raw.liveQty * lastClose : raw.liveQty;
    }

    // Optional SMA over valid OI points
    const maP = Math.max(2, Math.min(120, Math.round(Number(state.oiParams?.maPeriod) || 20)));
    if (state.oiParams?.showMa) {
      const win = [];
      let sum = 0;
      for (let i = 0; i < n; i++) {
        const v = series[i];
        if (!Number.isFinite(v)) continue;
        win.push(v);
        sum += v;
        if (win.length > maP) sum -= win.shift();
        if (win.length === maP) ma[i] = sum / maP;
      }
    }

    state.oiSeries = series;
    state.oiMa = ma;
  }

  async function loadOiData() {
    if (state.market !== 'futures' || !state.showOi) return;
    const reqId = ++oiFetchReqId;
    const targetSym = state.symbol;
    const targetIv = state.interval;
    state.oiLoading = true;
    try {
      const res = await fetch(`/api/oi?symbol=${encodeURIComponent(targetSym)}&interval=${encodeURIComponent(targetIv)}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (reqId !== oiFetchReqId || state.market !== 'futures' || state.symbol !== targetSym || state.interval !== targetIv) {
        return;
      }
      state.oiRaw = data;
      state.oiLoading = false;
      alignOiToCandles();
      render();
    } catch (_) {
      if (reqId === oiFetchReqId) {
        state.oiLoading = false;
        render();
      }
    }
  }

  function recalcSubIndicators() {
    const obvRes = computeOBV(state.candles, state.obvParams);
    state.obv = obvRes.obv;
    state.obvMa = obvRes.ma;
    state.rsiSeries = state.rsiParams.lines.map((line) =>
      line.enabled ? computeRSI(state.candles, line.period) : []
    );
    if (state.market === 'futures' && state.showOi) {
      alignOiToCandles();
    }
  }

  function recalcIndicators() {
    state.ema21 = computeEMA(state.candles, 21);
    state.ema55 = computeEMA(state.candles, 55);
    state.ema200 = computeEMA(state.candles, 200);
    if (state.showBoll) {
      const bp = Math.max(2, Math.min(1000, Math.round(Number(state.bollParams?.period) || 400)));
      const bm = Math.max(0.5, Math.min(5, Number(state.bollParams?.mult) || 2));
      state.boll = computeBOLL(state.candles, bp, bm);
    }
    if (state.showVwap) {
      state.vwap = computeVWAP(state.candles, state.vwapParams, state.market, state.interval);
    }
    if (state.showObv || state.showRsi || (state.market === 'futures' && state.showOi)) {
      recalcSubIndicators();
    }
    if (state.showMacroSignals) {
      computeMacroSignals();
    } else {
      state.macroSignals = [];
    }
    if (state.showTd9) {
      computeTD9();
    } else {
      state.td9Signals = [];
    }
  }

  // O(1) incremental update of last bar indicators for zero-lag real-time ticks
  let lastHeavyTickCalcAt = 0;
  function updateLastBarIndicators() {
    const n = state.candles.length;
    if (n < 2) return;
    const i = n - 1;
    const close = state.candles[i].close;
    [
      [state.ema21, 21],
      [state.ema55, 55],
      [state.ema200, 200],
    ].forEach(([arr, period]) => {
      if (i >= period && arr[i - 1] !== null && arr[i - 1] !== undefined) {
        const k = 2 / (period + 1);
        arr[i] = close * k + arr[i - 1] * (1 - k);
      }
    });
    const bp = Math.max(2, Math.min(1000, Math.round(Number(state.bollParams?.period) || 400)));
    const bm = Math.max(0.5, Math.min(5, Number(state.bollParams?.mult) || 2));
    if (state.showBoll && n >= bp) {
      let sum = 0;
      for (let j = n - bp; j < n; j++) sum += state.candles[j].close;
      const mean = sum / bp;
      let varSum = 0;
      for (let j = n - bp; j < n; j++) {
        const diff = state.candles[j].close - mean;
        varSum += diff * diff;
      }
      const sd = Math.sqrt(varSum / bp);
      state.boll.mid[i] = mean;
      state.boll.up[i] = mean + bm * sd;
      state.boll.dn[i] = Math.max(1e-9, mean - bm * sd);
    }
    const nowTs = Date.now();
    if (nowTs - lastHeavyTickCalcAt < 1000) return;
    lastHeavyTickCalcAt = nowTs;
    if (state.showVwap) {
      state.vwap = computeVWAP(state.candles, state.vwapParams, state.market, state.interval);
    }
    if (state.showObv || state.showRsi || (state.market === 'futures' && state.showOi)) {
      recalcSubIndicators();
    }
    if (state.showMacroSignals) {
      const prevLast = state.macroSignals.length ? state.macroSignals[state.macroSignals.length - 1] : null;
      computeMacroSignals();
      const nextLast = state.macroSignals.length ? state.macroSignals[state.macroSignals.length - 1] : null;
      if (
        nextLast &&
        nextLast.idx === i &&
        (!prevLast || prevLast.idx !== nextLast.idx || prevLast.type !== nextLast.type)
      ) {
        const titles = {
          golden: '▲ 多 · EMA21 金叉 EMA200 做多信号！',
          dead: '▼ 空 · EMA21 死叉 EMA200 做空信号！',
          dot_up: '● 价格连续3根站稳 EMA200 · 多头先行预警',
          dot_down: '● 价格连续3根跌破 EMA200 · 空头先行预警',
        };
        showToast(titles[nextLast.type] || '趋势信号触发', nextLast.type === 'dead' || nextLast.type === 'dot_down');
      }
    }
  }

  let rafPending = false;
  function scheduleRender() {
    if (document.hidden || rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      if (!document.hidden) render();
    });
  }

  function getCanvasPalette() {
    if (state.chartTheme === 'light') {
      return {
        bg: '#ffffff',
        grid: 'rgba(148, 163, 184, 0.28)',
        axisLine: '#d1d5db',
        axisText: '#4b5563',
        hiloText: 'rgba(55, 65, 81, 0.85)',
        crosshair: 'rgba(100, 116, 139, 0.55)',
        entryLine: 'rgba(51, 65, 85, 0.7)',
        ema200Color: 'rgba(0, 75, 145, 1)',
        ema21Color: 'rgba(230, 159, 0, 1)',
        ema55Color: 'rgba(165, 85, 185, 1)',
      };
    }
    return {
      bg: '#0d1118',
      grid: 'rgba(30, 38, 52, 0.52)',
      axisLine: '#1e2634',
      axisText: '#687385',
      hiloText: 'rgba(203, 213, 225, 0.78)',
      crosshair: 'rgba(148, 163, 184, 0.36)',
      entryLine: 'rgba(226, 232, 240, 0.72)',
      ema200Color: 'rgba(24, 116, 205, 1)',
      ema21Color: 'rgba(230, 159, 0, 1)',
      ema55Color: 'rgba(165, 85, 185, 1)',
    };
  }

  let toastTimer = null;
  function showToast(msg, isWarn = false, action = null) {
    el.chartToast.innerHTML = '';
    const txt = document.createElement('span');
    txt.textContent = msg;
    el.chartToast.appendChild(txt);
    const hasAct = Boolean(action && action.label && typeof action.onClick === 'function');
    el.chartToast.classList.toggle('has-action', hasAct);
    if (hasAct) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'toast-undo-btn';
      btn.textContent = action.label;
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        clearTimeout(toastTimer);
        el.chartToast.classList.remove('show', 'has-action');
        action.onClick();
      });
      el.chartToast.appendChild(btn);
    }
    el.chartToast.classList.toggle('warn', isWarn);
    el.chartToast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.chartToast.classList.remove('show', 'has-action');
    }, hasAct ? (action.duration || 4000) : 2200);
  }

  // ---------------- Linear & Logarithmic Coordinate Engine ----------------
  const MIN_LOG_PRICE = 1e-10;

  function toScale(price) {
    if (state.scaleMode === 'log') {
      return Math.log(Math.max(MIN_LOG_PRICE, price));
    }
    return price;
  }

  function fromScale(val) {
    if (state.scaleMode === 'log') {
      return Math.exp(val);
    }
    return Math.max(0, val);
  }

  function getChartDims() {
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.width / dpr;
    const h = canvas.height / dpr;
    const plotW = Math.max(100, w - AXIS_RIGHT_W);
    const totalPlotH = Math.max(120, h - AXIS_BOTTOM_H);
    const activeIds = [];
    if (state.showObv) activeIds.push('obv');
    if (state.showRsi) activeIds.push('rsi');
    if (state.market === 'futures' && state.showOi) activeIds.push('oi');
    const subH = activeIds.length >= 3
      ? Math.max(66, Math.min(82, Math.floor(totalPlotH * 0.14)))
      : activeIds.length === 2
        ? Math.max(72, Math.min(96, Math.floor(totalPlotH * 0.165)))
        : activeIds.length === 1
          ? Math.max(82, Math.min(114, Math.floor(totalPlotH * 0.19)))
          : 0;
    const totalSubH = activeIds.length * subH;
    const plotH = Math.max(120, totalPlotH - totalSubH);
    const subPanes = activeIds.map((id, idx) => {
      const top = plotH + idx * subH;
      return { id, top, bottom: top + subH, height: subH };
    });
    return { dpr, w, h, plotW, plotH, totalPlotH, subPanes };
  }

  function idxToX(idx, plotW) {
    return plotW - (state.scrollRightIdx - idx) * state.barSpacing;
  }

  function xToIdx(x, plotW) {
    return state.scrollRightIdx - (plotW - x) / state.barSpacing;
  }

  function priceToY(price, plotH) {
    const tv = toScale(price);
    const range = Math.max(1e-12, state.tMax - state.tMin);
    return plotH - ((tv - state.tMin) / range) * plotH;
  }

  function yToPrice(y, plotH) {
    const range = Math.max(1e-12, state.tMax - state.tMin);
    const tv = state.tMin + ((plotH - y) / plotH) * range;
    return fromScale(tv);
  }

  function computeAutoScaleY(includeTool = false) {
    const { plotW } = getChartDims();
    const visibleBars = Math.ceil(plotW / state.barSpacing) + 2;
    const rightIdx = Math.floor(state.scrollRightIdx);
    const leftIdx = Math.max(0, rightIdx - visibleBars);
    const endIdx = Math.min(state.candles.length - 1, rightIdx);

    let hi = -Infinity;
    let lo = Infinity;

    for (let i = leftIdx; i <= endIdx; i++) {
      const c = state.candles[i];
      if (!c) continue;
      if (c.high > hi) hi = c.high;
      if (c.low < lo) lo = c.low;
    }

    if (includeTool && state.tool) {
      hi = Math.max(hi, state.tool.tp, state.tool.sl, state.tool.entry);
      lo = Math.min(lo, state.tool.tp, state.tool.sl, state.tool.entry);
    }

    if (state.sim.showOverlay && state.sim.result && isSimSupportedInterval(state.interval)) {
      const sr = state.sim.result;
      const indices = getSimSlotIndices(sr);
      const openIdx = indices[0];
      const closeIdx = indices[sr.slotsPerDay];
      if (closeIdx >= leftIdx - 4 && openIdx <= rightIdx + 4) {
        if (Number.isFinite(sr.targets.hi20Price)) hi = Math.max(hi, sr.targets.hi20Price);
        if (Number.isFinite(sr.targets.lo20Price)) lo = Math.min(lo, sr.targets.lo20Price);
      }
    }

    if (!Number.isFinite(hi) || !Number.isFinite(lo) || hi <= lo) {
      const ref = state.candles.length ? state.candles[state.candles.length - 1].close : 100;
      hi = ref * 1.05;
      lo = Math.max(MIN_LOG_PRICE, ref * 0.95);
    }

    const tHi = toScale(hi);
    const tLo = toScale(Math.max(MIN_LOG_PRICE, lo));
    const pad = Math.max(1e-9, (tHi - tLo) * 0.13);
    state.tMax = tHi + pad;
    state.tMin = state.scaleMode === 'log' ? tLo - pad : Math.max(0, tLo - pad);
  }

  function setAutoScale(enabled) {
    state.autoScaleY = enabled;
    el.autoScaleBtn.classList.toggle('active', enabled);
    if (enabled) {
      computeAutoScaleY(false);
    }
    render();
  }

  function setScaleMode(mode) {
    if (state.scaleMode === mode) return;
    // Preserve current visible min/max price smoothly when toggling Linear <-> Log
    const curMinP = Math.max(MIN_LOG_PRICE, fromScale(state.tMin));
    const curMaxP = Math.max(curMinP * 1.0001, fromScale(state.tMax));
    state.scaleMode = mode;
    el.logScaleBtn.classList.toggle('active', mode === 'log');
    if (state.autoScaleY) {
      computeAutoScaleY(false);
    } else {
      state.tMin = toScale(curMinP);
      state.tMax = toScale(curMaxP);
    }
    persistPrefs();
    showToast(mode === 'log' ? '已切换：对数坐标 (Log)' : '已切换：线性坐标 (Linear)');
    render();
  }

  function fitView(includeTool = true) {
    state.barSpacing = 10.5;
    const { plotW } = getChartDims();
    const visibleBars = plotW > 80 ? Math.floor(plotW / state.barSpacing) : 120;
    const effRightOffset = Math.min(state.rightOffsetBars, Math.max(8, Math.floor(visibleBars * 0.36)));
    state.scrollRightIdx = state.candles.length - 1 + effRightOffset;
    state.autoScaleY = true;
    el.autoScaleBtn.classList.add('active');
    computeAutoScaleY(includeTool);
    render();
  }

  // ---------------- Magnet Snap Helper ----------------
  function snapPriceWithMagnet(rawPrice, mx, plotW, plotH) {
    if (!state.magnet || !state.candles.length) return rawPrice;
    const idx = Math.round(xToIdx(mx, plotW));
    const candidates = [];
    for (let i = Math.max(0, idx - 2); i <= Math.min(state.candles.length - 1, idx + 2); i++) {
      const c = state.candles[i];
      if (!c) continue;
      candidates.push(c.high, c.low, c.open, c.close);
    }
    if (!candidates.length) return rawPrice;
    const rawY = priceToY(rawPrice, plotH);
    let bestP = rawPrice;
    let bestDist = 16; // 16px magnetic threshold
    for (const p of candidates) {
      const dist = Math.abs(priceToY(p, plotH) - rawY);
      if (dist < bestDist) {
        bestDist = dist;
        bestP = p;
      }
    }
    return bestP;
  }

  // ---------------- Risk & Position Math Engine ----------------
  function computeMetrics() {
    const tool = state.tool;
    if (!tool) return null;

    const { side, entry, tp, sl } = tool;
    const d = side === 'long' ? 1 : -1;
    const riskLimitPct = Math.max(0.1, Number(state.riskLimitPct) || 5);
    const f = state.includeFee ? Math.max(0, Number(state.feeRatePct) || 0) / 100 : 0;

    const tpDelta = d * (tp - entry);
    const slDelta = d * (entry - sl);
    const tpMovePct = (tpDelta / entry) * 100;
    const slMovePct = (slDelta / entry) * 100;

    let qty = 0;
    let notional = 0;
    const isSpot = state.market === 'spot';
    const userLev = isSpot ? 1 : Math.max(1, Number(state.leverage) || 1);
    let effLeverage = userLev;
    let balance = Math.max(1, Number(state.accountBalance) || 1000);
    let maxRiskUsdt = balance * (riskLimitPct / 100);

    if (state.calcMode === 'fixed_position') {
      if (state.sizingType === 'margin') {
        const margin = Math.max(0.01, Number(state.margin) || 100);
        const calcNotional = margin * userLev;
        // Avoid pure 1-cent rounding drift (e.g. 1000 / 3 = 333.33 -> 999.99) without ignoring genuine margin tweaks
        const savedNotional = Number(state.notional) || 0;
        notional = savedNotional > 0 && Math.abs(calcNotional - savedNotional) < 0.006 * userLev
          ? savedNotional
          : calcNotional;
        qty = notional / entry;
      } else if (state.sizingType === 'notional') {
        notional = Math.max(0.01, Number(state.notional) || 500);
        qty = notional / entry;
      } else {
        qty = Math.max(0.0000001, Number(state.fixedQty) || 0.01);
        notional = qty * entry;
      }
      // Always map Total Balance 1:1 to Notional Position Value so % risk & price move % never drift
      balance = Math.max(0.01, notional);
      maxRiskUsdt = balance * (riskLimitPct / 100);
      effLeverage = userLev;
    } else {
      const lossPerUnit = Math.max(1e-9, slDelta + (entry + sl) * f);
      qty = maxRiskUsdt / lossPerUnit;
      notional = qty * entry;
      effLeverage = isSpot ? 1 : Math.max(userLev, notional / balance);
    }

    const requiredMargin = notional / Math.max(1, effLeverage);

    const tpFee = qty * (entry + tp) * f;
    const slFee = qty * (entry + sl) * f;
    const tpNet = qty * tpDelta - tpFee;
    const slLossNet = qty * slDelta + slFee;

    const tpAccPct = (tpNet / balance) * 100;
    const slAccPct = (slLossNet / balance) * 100;
    const rr = slLossNet > 0 ? tpNet / slLossNet : 0;

    let riskLimitPrice = null;
    if (qty > 0) {
      if (side === 'long') {
        riskLimitPrice = (entry * (1 + f) - maxRiskUsdt / qty) / Math.max(0.0001, 1 - f);
        if (riskLimitPrice < 0) riskLimitPrice = 0;
      } else {
        riskLimitPrice = (entry * (1 - f) + maxRiskUsdt / qty) / (1 + f);
      }
    }

    let liqPrice = null;
    if (!isSpot && qty > 0) {
      const { mmr, cum } = getBinanceIsolatedMmrTier(state.symbol, notional);
      const wb = requiredMargin; // Isolated initial wallet balance for this position
      if (side === 'long') {
        if (effLeverage > 1.01) {
          liqPrice = Math.max(0, (entry * qty - wb - cum) / Math.max(1e-9, qty * (1 - mmr)));
        }
      } else {
        liqPrice = (wb + entry * qty + cum) / Math.max(1e-9, qty * (1 + mmr));
      }
    }

    const lastClose = state.candles.length ? state.candles[state.candles.length - 1].close : entry;
    const liveMarkNotional = qty * lastClose;
    const livePnlGross = qty * d * (lastClose - entry);
    const liveFee = qty * (entry + lastClose) * f;
    const livePnlNet = livePnlGross - liveFee;
    const liveRoePct = requiredMargin > 0 ? (livePnlNet / requiredMargin) * 100 : 0;

    const liqBeforeSl =
      liqPrice !== null &&
      ((side === 'long' && sl <= liqPrice) || (side === 'short' && sl >= liqPrice));

    const overRiskUsdt = slLossNet - maxRiskUsdt;
    const isOverRisk = state.calcMode === 'fixed_position' && overRiskUsdt > 0.02;

    // 1R ALWAYS tracks the trader's ACTUAL SL line dynamically (|Entry - SL| & actual SL loss)!
    const rDist = Math.max(1e-8, Math.abs(entry - sl));
    const unitR = Math.max(0.01, slLossNet); // dynamic 1R in USDT matching current SL
    const tpInR = rr; // TP in R === exact R/R (always consistent with middle bar!)
    const slInR = 1.0; // Current SL is always -1.00R of this trade!
    const overRiskR = Math.max(0, overRiskUsdt / Math.max(0.01, maxRiskUsdt));

    // Dynamic +kR price strictly following SL distance: Entry ± k * |Entry - SL|
    const priceForProfitR = (k) => Math.max(MIN_LOG_PRICE, entry + d * k * rDist);

    const price1R = priceForProfitR(1);
    const price2R = priceForProfitR(2);
    const price3R = priceForProfitR(3);

    // Check if market price since tool start has touched the dynamic +2R line
    let is2RUnlocked = false;
    let currentR = 0;
    if (state.candles.length) {
      const lastClose = state.candles[state.candles.length - 1].close;
      currentR = (d * (lastClose - entry)) / rDist;
      const startCheckIdx = Math.max(0, Math.min(state.candles.length - 1, Math.floor(tool.startIdx)));
      for (let i = startCheckIdx; i < state.candles.length; i++) {
        const c = state.candles[i];
        if ((side === 'long' && c.high >= price2R) || (side === 'short' && c.low <= price2R)) {
          is2RUnlocked = true;
          break;
        }
      }
    }

    // ATR stop width ratio
    const atr14 = computeLatestATR(14);
    const slAtrRatio = atr14 && atr14 > 0 ? rDist / atr14 : null;

    // 3-Tier Pyramid Scaling-In Plan (fixed +2R / +3R triggers, default 5:3:2)
    const parts = (state.pyrRatio || '5:3:2').split(':').map((n) => Math.max(1, Number(n) || 1));
    const [w1, w2, w3] = parts.length === 3 ? parts : [5, 3, 2];
    const k2 = 2;
    const k3 = 3;

    const p2 = priceForProfitR(k2);
    const p3 = priceForProfitR(k3);
    const n1 = notional;
    const n2 = n1 * (w2 / w1);
    const n3 = n1 * (w3 / w1);
    const q1 = qty;
    const q2 = p2 > 0 ? n2 / p2 : 0;
    const q3 = p3 > 0 ? n3 / p3 : 0;

    const totalN2 = n1 + n2;
    const avg2 = q1 + q2 > 0 ? totalN2 / (q1 + q2) : entry;
    const totalN3 = n1 + n2 + n3;
    const avg3 = q1 + q2 + q3 > 0 ? totalN3 / (q1 + q2 + q3) : entry;

    // Real unrealized profit when price reaches +2R (Shot 1) and +3R (pure Shot 1 & Shot 1 + Shot 2)
    const pnlAt2R = q1 * d * (p2 - entry) - q1 * (entry + p2) * f;
    const pnlBaseAt3R = q1 * d * (p3 - entry) - q1 * (entry + p3) * f;
    const pnlAt3R = pnlBaseAt3R + (q2 * d * (p3 - p2) - q2 * (p2 + p3) * f);
    const movePct2R = ((d * (p2 - entry)) / entry) * 100;
    const movePct3R = ((d * (p3 - entry)) / entry) * 100;

    let s2Unlocked = false;
    let s3Unlocked = false;
    if (state.candles.length) {
      const startCheckIdx = Math.max(0, Math.min(state.candles.length - 1, Math.floor(tool.startIdx)));
      for (let i = startCheckIdx; i < state.candles.length; i++) {
        const c = state.candles[i];
        if ((side === 'long' && c.high >= p2) || (side === 'short' && c.low <= p2)) s2Unlocked = true;
        if ((side === 'long' && c.high >= p3) || (side === 'short' && c.low <= p3)) s3Unlocked = true;
      }
    }

    // Combined Profit if riding pyramid all the way to TP (plus each tier's individual gain to TP)
    let combinedTpPnl = tpNet;
    let activeTiersAtTp = 1;
    let s2PnlToTp = null;
    let s3PnlToTp = null;
    if (d * (tp - p2) > 0) {
      s2PnlToTp = q2 * d * (tp - p2) - q2 * (p2 + tp) * f;
      combinedTpPnl += s2PnlToTp;
      activeTiersAtTp = 2;
    }
    if (d * (tp - p3) > 0) {
      s3PnlToTp = q3 * d * (tp - p3) - q3 * (p3 + tp) * f;
      combinedTpPnl += s3PnlToTp;
      activeTiersAtTp = 3;
    }
    const combinedTpR = combinedTpPnl / unitR;

    const pyramid = {
      ratioText: `${w1}:${w2}:${w3}`,
      k2,
      k3,
      s1: { share: w1, price: entry, addUsdt: n1, totalUsdt: n1, avgPrice: entry, pnlToTp: tpNet },
      s2: {
        share: w2,
        k: k2,
        price: p2,
        addUsdt: n2,
        totalUsdt: totalN2,
        avgPrice: avg2,
        pnlAtTrigger: pnlAt2R,
        pnlToTp: s2PnlToTp,
        movePct: movePct2R,
        unlocked: s2Unlocked,
      },
      s3: {
        share: w3,
        k: k3,
        price: p3,
        addUsdt: n3,
        totalUsdt: totalN3,
        avgPrice: avg3,
        pnlBaseAtTrigger: pnlBaseAt3R,
        pnlAtTrigger: pnlAt3R,
        pnlToTp: s3PnlToTp,
        movePct: movePct3R,
        unlocked: s3Unlocked,
      },
      totalUsdt: totalN3,
      totalMargin: totalN3 / Math.max(1, effLeverage),
      combinedTpPnl,
      combinedTpR,
      activeTiersAtTp,
    };

    return {
      side,
      entry,
      tp,
      sl,
      balance,
      riskLimitPct,
      maxRiskUsdt,
      unitR,
      tpInR,
      slInR,
      overRiskR,
      qty,
      notional,
      requiredMargin,
      effLeverage,
      tpDelta,
      slDelta,
      tpMovePct,
      slMovePct,
      tpFee,
      slFee,
      tpNet,
      slLossNet,
      tpAccPct,
      slAccPct,
      rr,
      riskLimitPrice,
      liqPrice,
      liqBeforeSl,
      liveMarkNotional,
      livePnlGross,
      livePnlNet,
      liveRoePct,
      overRiskUsdt,
      isOverRisk,
      rDist,
      price1R,
      price2R,
      price3R,
      is2RUnlocked,
      currentR,
      atr14,
      slAtrRatio,
      pyramid,
    };
  }

  function clampSlToRiskLimit(side, entry, proposedSl) {
    const m = computeMetrics();
    if (!m || m.riskLimitPrice === null) return proposedSl;
    return side === 'long' ? Math.max(proposedSl, m.riskLimitPrice) : Math.min(proposedSl, m.riskLimitPrice);
  }

  function defaultShot2ForTool(tool) {
    const m = computeMetrics();
    const d = tool.side === 'long' ? 1 : -1;
    // Anchor default Shot 2 pullback cleanly between Entry and +2R (unified 1R space)
    const span1R = m ? Math.abs(m.price1R - tool.entry) : Math.max(1e-7, Math.abs(tool.entry - tool.sl));
    return {
      enabled: false,
      bePrice: Math.max(MIN_LOG_PRICE, tool.entry + d * span1R * 0.15),
      entry2: Math.max(MIN_LOG_PRICE, tool.entry + d * span1R * 1.35),
      sl2: Math.max(MIN_LOG_PRICE, tool.entry + d * span1R * 0.65),
    };
  }

  // ---------------- Position Tool Creation ----------------
  function createPositionTool(side = 'long', saveProfile = true) {
    if (!state.candles.length) return;
    if (state.tool && state.tool.locked) {
      showToast('🔒 风控框已锁定，请先解锁再重新创建', true);
      return;
    }
    const lastIdx = state.candles.length - 1;
    const last = state.candles[lastIdx];
    const entry = last.close;

    const slice = state.candles.slice(Math.max(0, lastIdx - 30));
    const avgRange = slice.reduce((acc, c) => acc + (c.high - c.low), 0) / Math.max(1, slice.length);
    const slDist = Math.max(entry * 0.025, avgRange * 2.2);
    const tpDist = slDist * 2.4;

    const sl = side === 'long' ? Math.max(entry * 0.05, entry - slDist) : entry + slDist;
    const tp = side === 'long' ? entry + tpDist : Math.max(entry * 0.05, entry - tpDist);

    // Start box at lastIdx + 8 so EMA badges have generous clearance & 5 aligned columns fit cleanly
    const nextTool = {
      side,
      entry,
      tp,
      sl,
      locked: false,
      hidden: false,
      visMode: 'all',
      visAnchorMs: null,
      visAnchorLabel: null,
      startIdx: lastIdx + 8,
      endIdx: lastIdx + 50,
    };
    state.tool = nextTool;
    state.toolHidden = false;
    nextTool.shot2 = defaultShot2ForTool(nextTool);

    const lev = Math.max(1, state.market === 'spot' ? 1 : (Number(state.leverage) || 1));
    if (state.sizingType === 'margin') {
      const n = Number((state.margin * lev).toFixed(2));
      state.notional = n;
      state.accountBalance = n;
      state.fixedQty = Number((n / entry).toFixed(6));
    } else if (state.sizingType === 'notional') {
      const n = Number((state.notional || 1000).toFixed(2));
      state.accountBalance = n;
      state.margin = Number((n / lev).toFixed(2));
      state.fixedQty = Number((n / entry).toFixed(6));
    } else {
      const n = Number(((state.fixedQty || 0.01) * entry).toFixed(2));
      if (n > 0) {
        state.notional = n;
        state.accountBalance = n;
        state.margin = Number((n / lev).toFixed(2));
      }
    }
    syncInputsFromState();

    if (state.calcMode === 'fixed_position' && state.exceedMode === 'clamp') {
      state.tool.sl = clampSlToRiskLimit(side, entry, state.tool.sl);
    }

    if (state.autoScaleY) computeAutoScaleY(true);
    if (saveProfile) saveCurrentSymbolProfile(true);
    updatePanelUI();
    render();
  }

  // ---------------- Infinite Historical Lazy Load ----------------
  async function maybeLoadOlderHistory() {
    if (state.loadingOlder || state.noMoreHistory || !state.isLive || !state.candles.length) return;
    const { plotW } = getChartDims();
    const visibleBars = Math.ceil(plotW / state.barSpacing);
    const leftVisibleIdx = state.scrollRightIdx - visibleBars;
    if (leftVisibleIdx > 30) return;

    state.loadingOlder = true;
    el.historyLoader.classList.remove('hidden');
    try {
      const oldestTime = state.candles[0].time;
      const older = await feed.fetchOlderKlines(state.market, state.symbol, state.interval, oldestTime - 1, 400, state.candles[0]);
      if (!older.length) {
        state.noMoreHistory = true;
      } else {
        const filtered = older.filter((c) => c.time < oldestTime);
        if (!filtered.length) {
          state.noMoreHistory = true;
        } else {
          const added = filtered.length;
          state.candles = filtered.concat(state.candles);
          state.scrollRightIdx += added;
          if (state.tool) {
            state.tool.startIdx += added;
            state.tool.endIdx += added;
          }
          recalcIndicators();
          render();
        }
      }
    } catch (err) {
      console.warn('[HistoryLoad]', err.message);
    } finally {
      state.loadingOlder = false;
      el.historyLoader.classList.add('hidden');
    }
  }

  // ---------------- Canvas Drawing Helpers ----------------
  function drawRoundRect(c, x, y, w, h, r) {
    const rad = Math.min(r, w / 2, h / 2);
    c.beginPath();
    c.moveTo(x + rad, y);
    c.arcTo(x + w, y, x + w, y + h, rad);
    c.arcTo(x + w, y + h, x, y + h, rad);
    c.arcTo(x, y + h, x, y, rad);
    c.arcTo(x, y, x + w, y, rad);
    c.closePath();
  }

  function drawPill(c, x, y, text, bgColor, textColor, borderColor = null, align = 'left') {
    c.font = '600 11px -apple-system, BlinkMacSystemFont, "SF Mono", monospace';
    const padX = 7;
    const h = 20;
    const tw = c.measureText(text).width;
    const w = tw + padX * 2;
    const px = align === 'right' ? x - w : align === 'center' ? x - w / 2 : x;
    const py = y - h / 2;

    drawRoundRect(c, px, py, w, h, 5);
    c.fillStyle = bgColor;
    c.fill();
    if (borderColor) {
      c.strokeStyle = borderColor;
      c.lineWidth = 1;
      c.stroke();
    }
    c.fillStyle = textColor;
    c.textAlign = 'left';
    c.textBaseline = 'middle';
    c.fillText(text, px + padX, y + 0.5);
    return { x: px, y: py, w, h };
  }

  function drawSplitPill(c, rightX, y, tagText, tagBg, tagColor, mainText, mainBg, mainColor, borderColor = null, minLeftX = -Infinity) {
    c.font = '700 11px -apple-system, BlinkMacSystemFont, sans-serif';
    const tagW = c.measureText(tagText).width + 14;
    c.font = '600 11px "SF Mono", Menlo, Consolas, monospace';
    const mainW = c.measureText(mainText).width + 15;
    const totalW = tagW + mainW;
    const h = 22;
    const x = Math.max(minLeftX, rightX - totalW);
    const py = y - h / 2;

    drawRoundRect(c, x, py, totalW, h, 6);
    c.fillStyle = mainBg;
    c.fill();
    if (borderColor) {
      c.strokeStyle = borderColor;
      c.lineWidth = 1.2;
      c.stroke();
    }

    drawRoundRect(c, x, py, tagW, h, 6);
    c.fillStyle = tagBg;
    c.fill();

    c.font = '700 11px -apple-system, BlinkMacSystemFont, sans-serif';
    c.fillStyle = tagColor;
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillText(tagText, x + tagW / 2, y + 0.5);

    c.font = '600 11px "SF Mono", Menlo, Consolas, monospace';
    c.fillStyle = mainColor;
    c.textAlign = 'left';
    c.fillText(mainText, x + tagW + 7, y + 0.5);
  }

  function drawAlignedBar(c, x, y, tagW, colWidths, tagText, tagBg, tagColor, cells, mainBg, mainColor, borderColor = null, tagFontSize = 11) {
    const h = 23;
    const py = y - h / 2;
    const totalW = tagW + colWidths.reduce((a, b) => a + b, 0) + 4;

    // Outer container
    drawRoundRect(c, x, py, totalW, h, 6);
    c.fillStyle = mainBg;
    c.fill();
    if (borderColor) {
      c.strokeStyle = borderColor;
      c.lineWidth = 1.2;
      c.stroke();
    }

    // Left fixed-width tag badge
    drawRoundRect(c, x, py, tagW, h, 6);
    c.fillStyle = tagBg;
    c.fill();

    c.font = `${tagFontSize > 11 ? 800 : 700} ${tagFontSize}px -apple-system, BlinkMacSystemFont, sans-serif`;
    c.fillStyle = tagColor;
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillText(tagText, x + tagW / 2, y + 0.5);

    // Aligned columns separated by crisp "|" (supports dual sub-aligned cell { left, rightTag, rightVal, leftW })
    c.font = '600 11px "SF Mono", Menlo, Consolas, monospace';
    const divColor = state.chartTheme === 'light' ? 'rgba(15, 23, 42, 0.24)' : 'rgba(255, 255, 255, 0.28)';
    const subDivColor = state.chartTheme === 'light' ? 'rgba(15, 23, 42, 0.22)' : 'rgba(255, 255, 255, 0.22)';
    let curX = x + tagW + 2;
    for (let i = 0; i < colWidths.length; i++) {
      const cw = colWidths[i];
      if (i > 0) {
        c.fillStyle = divColor;
        c.textAlign = 'center';
        c.fillText('|', curX, y + 0.5);
      }
      const cell = cells[i];
      if (cell && typeof cell === 'object' && cell.dual) {
        if (cell.rightVal) {
          const splitX = curX + cell.leftW;
          c.fillStyle = cell.leftColor || mainColor;
          c.textAlign = 'right';
          c.fillText(cell.left || '', splitX - 6, y + 0.5);
          c.fillStyle = subDivColor;
          c.textAlign = 'center';
          c.fillText('/', splitX, y + 0.5);
          c.fillStyle = cell.rightColor || mainColor;
          c.textAlign = 'right';
          c.fillText(cell.rightVal, curX + cw - 6, y + 0.5);
        } else if (cell.badgeBg) {
          // High-contrast colorblind-safe solid LED pill centered inside Entry bar's Col 3
          const txt = cell.left || '';
          c.save();
          c.font = '800 11.5px "SF Mono", Menlo, Consolas, monospace';
          const tw = Math.ceil(c.measureText(txt).width);
          const pw = Math.min(cw - 6, tw + 14);
          const ph = 19;
          const bx = curX + (cw - pw) / 2;
          const by = y - ph / 2;
          drawRoundRect(c, bx, by, pw, ph, 4.5);
          c.fillStyle = cell.badgeBg;
          c.fill();
          if (cell.badgeBorder) {
            c.strokeStyle = cell.badgeBorder;
            c.lineWidth = cell.badgeBorderW || 1.25;
            c.stroke();
          }
          c.fillStyle = cell.leftColor || mainColor;
          c.textAlign = 'center';
          c.fillText(txt, curX + cw / 2, y + 0.5);
          c.restore();
        } else {
          // Single-value rows (SL / non-pyramid TP) center cleanly with zero lopsided blank space
          c.fillStyle = cell.leftColor || mainColor;
          c.textAlign = 'center';
          c.fillText(cell.left || '', curX + cw / 2, y + 0.5);
        }
      } else {
        c.fillStyle = mainColor;
        c.textAlign = 'center';
        c.fillText(cell || '', curX + cw / 2, y + 0.5);
      }
      curX += cw;
    }
  }

  function drawHandle(c, x, y, active = false) {
    c.beginPath();
    c.arc(x, y, active ? 6.5 : 5.2, 0, Math.PI * 2);
    c.fillStyle = active ? '#60a5fa' : '#4a6b8a';
    c.fill();
    c.lineWidth = 2;
    c.strokeStyle = active ? '#ffffff' : '#93c5fd';
    c.stroke();
  }

  function getLiveCandleColors(isUp) {
    const isLight = state.chartTheme === 'light';
    if (state.candleStyle === 'mono') {
      return isUp
        ? { fill: isLight ? '#d15a3b' : '#df6d4c', line: isLight ? '#d15a3b' : '#df6d4c', text: isLight ? '#ffffff' : '#0f172a' }
        : { fill: isLight ? '#334155' : '#e2e8f0', line: isLight ? '#475569' : '#d8dde6', text: isLight ? '#ffffff' : '#0f172a' };
    }
    if (state.candleStyle === 'classic') {
      return isUp
        ? { fill: isLight ? '#059669' : '#0ea870', line: isLight ? '#059669' : '#0ecb81' }
        : { fill: isLight ? '#e11d48' : '#e54258', line: isLight ? '#e11d48' : '#f6465d' };
    }
    // Default 'hollow' style: matches exact K-line Teal-Green (#12a87e) & Coral-Red (#ec4858)
    return isUp
      ? { fill: isLight ? '#0d9670' : '#12a87e', line: isLight ? '#0d9670' : '#12a87e' }
      : { fill: isLight ? '#dc3c50' : '#ec4858', line: isLight ? '#dc3c50' : '#ec4858' };
  }

  function drawPriceAxisTag(c, plotW, y, price, accentDark, accentLight = null, solid = false) {
    const isLight = state.chartTheme === 'light';
    const label = fmtPrice(price);
    const h = 18;
    const py = Math.round(y - h / 2);
    const rx = plotW + 1;
    const rw = AXIS_RIGHT_W - 2;

    c.save();
    if (solid) {
      // Crosshair hover price pill — harmonized with Live Price & High/Low axis badges
      const pillH = 20;
      const clampedY = Math.max(pillH / 2 + 2, Math.min(y, y));
      const pillY = Math.round(clampedY - pillH / 2);
      const pillX = plotW + 3;
      const pillW = AXIS_RIGHT_W - 6;
      const bg = isLight ? '#334155' : '#263142';
      const border = isLight ? 'rgba(15, 23, 42, 0.22)' : 'rgba(148, 163, 184, 0.42)';
      const fg = '#f8fafc';

      c.fillStyle = bg;
      drawRoundRect(c, pillX, pillY, pillW, pillH, 5);
      c.fill();

      c.strokeStyle = border;
      c.lineWidth = 1;
      drawRoundRect(c, pillX + 0.5, pillY + 0.5, pillW - 1, pillH - 1, 5);
      c.stroke();

      const fontPx = label.length >= 10 ? 10 : 11;
      c.fillStyle = fg;
      c.font = `600 ${fontPx}px -apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Mono", sans-serif`;
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.fillText(label, pillX + pillW / 2, pillY + pillH / 2 + 0.5);
      c.restore();
      return;
    }

    // Refined secondary outlined axis pill — cleanly masks grid labels without competing with Live Price
    const color = isLight ? (accentLight || accentDark) : accentDark;
    c.fillStyle = isLight ? '#f8fafc' : '#121722';
    c.fillRect(rx, py, rw, h);

    c.fillStyle = color;
    c.globalAlpha = isLight ? 0.09 : 0.14;
    c.fillRect(rx, py, rw, h);

    c.globalAlpha = isLight ? 0.5 : 0.45;
    c.strokeStyle = color;
    c.lineWidth = 1;
    c.strokeRect(rx + 0.5, py + 0.5, rw - 1, h - 1);

    // Crisp 2.5px left color accent strip
    c.globalAlpha = 0.95;
    c.fillStyle = color;
    c.fillRect(rx, py, 2.5, h);

    c.globalAlpha = 1;
    c.fillStyle = color;
    c.font = '600 10px "SF Mono", Menlo, monospace';
    c.textAlign = 'left';
    c.textBaseline = 'middle';
    c.fillText(label, rx + 6, py + h / 2 + 0.5);
    c.restore();
  }

  function drawAxisHiLoBadge(c, plotW, plotH, y, price, tagText, isHigh) {
    if (!Number.isFinite(price)) return;
    const isLight = state.chartTheme === 'light';
    const h = 20;
    const clampedY = Math.max(h / 2 + 4, Math.min(plotH - h / 2 - 4, y));
    const py = Math.round(clampedY - h / 2);
    const midY = py + h / 2;

    const lblW = 36;
    const rx = plotW;
    const rw = AXIS_RIGHT_W - 4;
    const lx = plotW - lblW;
    const r = 4;

    // Exact OpenMarket High/Low pairing: warm copper-terracotta High (white text) + matte silver Low (dark text)
    const bg = isHigh
      ? (isLight ? '#be6c47' : '#b57052')
      : (isLight ? '#64748b' : '#a8aeb8');
    const txtCol = isHigh
      ? '#ffffff'
      : (isLight ? '#ffffff' : '#111827');
    const sepCol = isHigh
      ? (isLight ? 'rgba(255, 255, 255, 0.28)' : 'rgba(15, 23, 42, 0.24)')
      : (isLight ? 'rgba(255, 255, 255, 0.28)' : 'rgba(15, 23, 42, 0.22)');

    c.save();

    // Unified rounded pill straddling the right price axis border (◀ High | 50304.00)
    c.fillStyle = bg;
    drawRoundRect(c, lx, py, lblW + rw, h, r);
    c.fill();

    // Left-pointing triangle pointer on the chart side
    c.beginPath();
    c.moveTo(lx + 1, midY - 4.5);
    c.lineTo(lx - 5, midY);
    c.lineTo(lx + 1, midY + 4.5);
    c.closePath();
    c.fill();

    // Crisp 1px vertical seam right along the price-axis divider
    c.fillStyle = sepCol;
    c.fillRect(Math.round(plotW), py + 1, 1, h - 2);

    // Left text: High / Low
    c.fillStyle = txtCol;
    c.font = '700 11px -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif';
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillText(tagText, lx + lblW / 2, midY + 0.5);

    // Right text: formatted price inside right price axis
    const label = fmtPrice(price);
    const fontPx = label.length >= 10 ? 10 : 11;
    c.font = `700 ${fontPx}px -apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Mono", sans-serif`;
    c.textAlign = 'left';
    c.fillText(label, rx + 6, midY + 0.5);

    c.restore();
  }

  function drawLivePriceAxisTag(c, plotW, plotH, y, price, isUp, countdown = null) {
    const isLight = state.chartTheme === 'light';
    const label = fmtPrice(price);
    const hasSub = Boolean(countdown);
    const pillH = 21;
    const totalH = hasSub ? 36 : pillH;
    const py = Math.max(2, Math.min(plotH - totalH - 2, Math.round(y - pillH / 2)));
    const rx = plotW + 3;
    const rw = AXIS_RIGHT_W - 6;
    const liveColors = getLiveCandleColors(isUp);
    const fill = liveColors.fill;
    const textCol = liveColors.text || '#ffffff';

    c.save();
    // Clean mask behind capsule + countdown so background grid labels never bleed through
    c.fillStyle = isLight ? '#ffffff' : '#0d1118';
    c.fillRect(plotW + 1, py - 2, AXIS_RIGHT_W - 2, totalH + 4);

    // OpenMarket-style full rounded capsule for Live Price (no shadowBlur to save GPU on Retina displays)
    c.fillStyle = fill;
    drawRoundRect(c, rx, py, rw, pillH, pillH / 2);
    c.fill();

    // Bold live price centered inside the capsule
    const fontPx = label.length >= 10 ? 10.5 : 11.5;
    c.fillStyle = textCol;
    c.font = `700 ${fontPx}px -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif`;
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillText(label, rx + rw / 2, py + pillH / 2 + 0.5);

    // Clean colored countdown directly beneath the capsule (matches OpenMarket layout)
    if (hasSub) {
      c.fillStyle = liveColors.line || fill;
      c.font = '700 10.5px "SF Mono", Menlo, monospace';
      c.textAlign = 'center';
      c.textBaseline = 'top';
      c.fillText(countdown, rx + rw / 2, py + pillH + 3);
    }
    c.restore();
  }

  function drawDangerZoneFill(c, x, y, w, h) {
    if (w <= 0 || h <= 0) return;
    const isLight = state.chartTheme === 'light';
    c.save();
    // Clean, flat high-contrast crimson wash (zero messy diagonal hatch lines!)
    c.fillStyle = isLight ? 'rgba(220, 38, 38, 0.22)' : 'rgba(220, 38, 38, 0.30)';
    c.fillRect(x, y, w, h);
    c.fillStyle = isLight ? '#dc2626' : '#f87171';
    c.fillRect(x, y, 3, h);
    c.restore();
  }

  // ---------------- Smart Linear & Log Grid Ticks ----------------
  function generatePriceTicks(plotH) {
    const targetTicks = Math.max(4, Math.floor(plotH / 64));
    const minP = Math.max(MIN_LOG_PRICE, fromScale(state.tMin));
    const maxP = Math.max(minP * 1.0001, fromScale(state.tMax));

    if (state.scaleMode === 'linear') {
      const range = maxP - minP;
      const rawStep = range / targetTicks;
      const pow10 = Math.pow(10, Math.floor(Math.log10(rawStep)));
      const norm = rawStep / pow10;
      let step = pow10;
      if (norm > 5) step = 10 * pow10;
      else if (norm > 2) step = 5 * pow10;
      else if (norm > 1) step = 2 * pow10;
      const ticks = [];
      const start = Math.ceil(minP / step) * step;
      for (let p = start; p <= maxP && ticks.length < 40; p += step) {
        ticks.push(p);
      }
      return ticks;
    }

    // Logarithmic ticks: evenly spaced in log space rounded to clean 1-2-5 numbers
    const ticks = [];
    const logMin = Math.log10(minP);
    const logMax = Math.log10(maxP);
    const decades = logMax - logMin;

    if (decades < 0.35) {
      // Zoomed in tightly: use clean linear steps inside log view
      const range = maxP - minP;
      const rawStep = range / targetTicks;
      const pow10 = Math.pow(10, Math.floor(Math.log10(rawStep)));
      const norm = rawStep / pow10;
      let step = pow10;
      if (norm > 5) step = 10 * pow10;
      else if (norm > 2) step = 5 * pow10;
      else if (norm > 1) step = 2 * pow10;
      const start = Math.ceil(minP / step) * step;
      for (let p = start; p <= maxP && ticks.length < 40; p += step) {
        ticks.push(p);
      }
      return ticks;
    }

    const mults = decades > 1.5 ? [1, 2, 5] : [1, 1.5, 2, 3, 4, 5, 6, 8];
    const startExp = Math.floor(logMin) - 1;
    const endExp = Math.ceil(logMax) + 1;
    let lastY = Infinity;
    for (let e = startExp; e <= endExp; e++) {
      const base = Math.pow(10, e);
      for (const m of mults) {
        const p = base * m;
        if (p < minP || p > maxP) continue;
        const y = priceToY(p, plotH);
        if (Math.abs(lastY - y) >= 34) {
          ticks.push(p);
          lastY = y;
        }
      }
    }
    return ticks;
  }

  // ---------------- Main Render Loop ----------------
  function render() {
    const { dpr, w, h, plotW, plotH, totalPlotH, subPanes } = getChartDims();
    const pal = getCanvasPalette();
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    ctx.fillStyle = pal.bg;
    ctx.fillRect(0, 0, w, h);

    // CRITICAL FIX: only auto-scale when NOT actively dragging tool handles!
    const isDraggingTool =
      state.drag &&
      ['tp', 'sl', 'entry', 'move', 'right', 'hline', 'alert'].includes(state.drag.type);
    if (state.autoScaleY && !isDraggingTool) {
      computeAutoScaleY(false);
    }

    // 1. Grid & Axes
    drawGridAndAxes(plotW, plotH, totalPlotH, w, h, pal);

    // 2. Plot Area Clipped
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, plotW, plotH);
    ctx.clip();

    const metrics = computeMetrics();
    const hasVisibleTool = Boolean(state.tool && metrics && isToolVisibleInCurrentInterval());

    drawVolume(plotW, plotH);
    if (state.showBoll) drawBOLL(plotW, plotH);
    if (state.showPdh) drawPdhPdl(plotW, plotH);
    if (state.sim.showOverlay && state.sim.result) {
      drawDailySimOverlay(plotW, plotH, pal);
    }
    if (hasVisibleTool && state.toolLayer === 'behind') {
      ctx.save();
      if (state.sim.showOverlay && state.sim.result) ctx.globalAlpha = 0.46;
      drawPositionTool(plotW, plotH, metrics);
      ctx.restore();
    }
    if (state.inspectedBarIdx >= 0 && state.inspectedBarIdx < state.candles.length) {
      const ix = idxToX(state.inspectedBarIdx, plotW);
      if (ix >= -20 && ix <= plotW + 20) {
        const colW = Math.max(state.barSpacing, 8);
        ctx.save();
        ctx.fillStyle = state.chartTheme === 'light'
          ? 'rgba(15, 23, 42, 0.065)'
          : 'rgba(148, 163, 184, 0.11)';
        ctx.fillRect(ix - colW / 2, 0, colW, plotH);
        ctx.strokeStyle = state.chartTheme === 'light'
          ? 'rgba(15, 23, 42, 0.22)'
          : 'rgba(148, 163, 184, 0.34)';
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(Math.round(ix) + 0.5, 0);
        ctx.lineTo(Math.round(ix) + 0.5, plotH);
        ctx.stroke();
        ctx.restore();
      }
    }
    const visHiLo = drawCandlesAndHiLo(plotW, plotH, pal);
    drawEMAs(plotW, plotH, pal);
    if (state.showVwap) drawVWAP(plotW, plotH);
    if (state.showTd9) drawTD9(plotW, plotH);
    if (state.showEma[21] && state.showEma[200]) drawMacroSignals(plotW, plotH);
    drawVisibleHiLoCallouts(plotW, plotH, visHiLo);
    if (state.sim.showOverlay && state.sim.result) {
      drawDailySimTopBar(plotW, plotH, pal);
    }
    drawHLines(plotW, plotH);
    drawUserDrawings(plotW, plotH, pal);
    drawAlertLines(plotW, plotH);

    if (hasVisibleTool && state.toolLayer !== 'behind') {
      ctx.save();
      if (state.sim.showOverlay && state.sim.result) ctx.globalAlpha = 0.46;
      drawPositionTool(plotW, plotH, metrics);
      ctx.restore();
    }

    // Draw live price line ABOVE position box so current market price is never obscured
    drawLastPriceLine(plotW, plotH);

    // Main-chart Crosshair horizontal line
    if (state.mouseX >= 0 && state.mouseX <= plotW && state.mouseY >= 0 && state.mouseY <= plotH) {
      ctx.strokeStyle = pal.crosshair;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(0, state.mouseY);
      ctx.lineTo(plotW, state.mouseY);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    ctx.restore();

    // 2.5 Sub-Indicator Panes (OBV, RSI & Futures OI)
    for (const pane of subPanes) {
      if (pane.id === 'obv') drawObvPane(pane, plotW, w, pal);
      else if (pane.id === 'rsi') drawRsiPane(pane, plotW, w, pal);
      else if (pane.id === 'oi') drawOiPane(pane, plotW, w, pal);
    }

    // Full-height vertical crosshair across main chart + all sub-panes
    if (state.mouseX >= 0 && state.mouseX <= plotW && state.mouseY >= 0 && state.mouseY <= totalPlotH) {
      ctx.strokeStyle = pal.crosshair;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(state.mouseX, 0);
      ctx.lineTo(state.mouseX, totalPlotH);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // 3. Right Price Axis Tags
    let lastPriceY = -999;
    if (state.candles.length) {
      const last = state.candles[state.candles.length - 1];
      lastPriceY = priceToY(last.close, plotH);
    }

    // OpenMarket-style visible High / Low split badges straddling the right price axis
    if (visHiLo && visHiLo.visHiIdx >= 0) {
      const hiY = priceToY(visHiLo.visHi, plotH);
      if (hiY >= -10 && hiY <= plotH + 10) {
        drawAxisHiLoBadge(ctx, plotW, plotH, hiY, visHiLo.visHi, 'High', true);
      }
    }
    if (visHiLo && visHiLo.visLoIdx >= 0) {
      const loY = priceToY(visHiLo.visLo, plotH);
      if (loY >= -10 && loY <= plotH + 10) {
        drawAxisHiLoBadge(ctx, plotW, plotH, loY, visHiLo.visLo, 'Low', false);
      }
    }

    state.hlines.forEach((hl) => {
      const y = priceToY(hl.price, plotH);
      if (y >= 0 && y <= plotH) {
        drawPriceAxisTag(ctx, plotW, y, hl.price, '#60a5fa', '#2563eb');
      }
    });

    getActiveSymbolAlerts().forEach((al) => {
      if (al.triggered) return;
      const y = priceToY(al.price, plotH);
      if (y >= 0 && y <= plotH) {
        drawPriceAxisTag(ctx, plotW, y, al.price, '#facc15', '#b45309');
      }
    });

    if (hasVisibleTool) {
      const tpY = priceToY(state.tool.tp, plotH);
      const entryY = priceToY(state.tool.entry, plotH);
      const slY = priceToY(state.tool.sl, plotH);

      if (state.showRiskLine && metrics.riskLimitPrice !== null) {
        const rlY = priceToY(metrics.riskLimitPrice, plotH);
        if (rlY >= 0 && rlY <= plotH) {
          drawPriceAxisTag(ctx, plotW, rlY, metrics.riskLimitPrice, '#eab308', '#a16207');
        }
      }
      if (state.showRRuler && metrics.pyramid) {
        const yS2 = priceToY(metrics.pyramid.s2.price, plotH);
        const yS3 = priceToY(metrics.pyramid.s3.price, plotH);
        const yBe2 = priceToY(metrics.pyramid.s2.avgPrice, plotH);
        const yBe3 = priceToY(metrics.pyramid.s3.avgPrice, plotH);
        const busyY = [tpY, entryY, slY, lastPriceY, yS2, yS3];
        const isFree = (y) => y >= 10 && y <= plotH - 10 && busyY.every((by) => Math.abs(y - by) > 20);

        if (isFree(yBe2)) {
          drawPriceAxisTag(ctx, plotW, yBe2, metrics.pyramid.s2.avgPrice, '#f59e0b', '#b45309');
          busyY.push(yBe2);
        }
        if (isFree(yBe3)) {
          drawPriceAxisTag(ctx, plotW, yBe3, metrics.pyramid.s3.avgPrice, '#a78bfa', '#6d28d9');
        }
        if (yS2 >= 0 && yS2 <= plotH) drawPriceAxisTag(ctx, plotW, yS2, metrics.pyramid.s2.price, '#fbbf24', '#b45309');
        if (yS3 >= 0 && yS3 <= plotH) drawPriceAxisTag(ctx, plotW, yS3, metrics.pyramid.s3.price, '#c084fc', '#7c3aed');
      }
      if (tpY >= 0 && tpY <= plotH) drawPriceAxisTag(ctx, plotW, tpY, state.tool.tp, '#38bdf8', '#0284c7');
      if (entryY >= 0 && entryY <= plotH && Math.abs(entryY - lastPriceY) > 24) {
        drawPriceAxisTag(ctx, plotW, entryY, state.tool.entry, '#94a3b8', '#475569');
      }
      if (slY >= 0 && slY <= plotH) {
        drawPriceAxisTag(ctx, plotW, slY, state.tool.sl, metrics.isOverRisk ? '#f87171' : '#fb923c', metrics.isOverRisk ? '#dc2626' : '#c2410c');
      }
    }

    // Draw solid K-line-colored live price + countdown badge ALWAYS on top
    if (state.candles.length && lastPriceY >= 0 && lastPriceY <= plotH) {
      const last = state.candles[state.candles.length - 1];
      const barMs = window.BinanceIntervalMs(state.interval);
      const msLeft = last.time + barMs - Date.now();
      const countdown = state.isLive && msLeft > 0 ? fmtCountdown(msLeft) : null;
      drawLivePriceAxisTag(
        ctx,
        plotW,
        plotH,
        lastPriceY,
        last.close,
        last.close >= last.open,
        countdown
      );
    }

    // Crosshair Price & Time Axis Tooltips
    if (state.mouseX >= 0 && state.mouseX <= plotW && state.mouseY >= 0 && state.mouseY <= totalPlotH) {
      if (state.mouseY <= plotH) {
        const hoverPrice = yToPrice(state.mouseY, plotH);
        drawPriceAxisTag(ctx, plotW, state.mouseY, hoverPrice, '#2a3444', '#f8fafc', true);
      }

      const barIdx = Math.round(xToIdx(state.mouseX, plotW));
      const tMs = state.candles.length ? barIdxToAxisTimeMs(barIdx) : null;
      if (tMs !== null) {
        const isLight = state.chartTheme === 'light';
        const dt = new Date(tMs);
        const tStr =
          state.interval === '1d' || state.interval === '3d' || state.interval === '1w' || state.interval === '1M'
            ? `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`
            : `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')} ${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
        ctx.save();
        ctx.font = '600 11px -apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Mono", sans-serif';
        const pillH = 20;
        const tw = Math.ceil(ctx.measureText(tStr).width) + 20;
        const tx = Math.round(Math.max(4, Math.min(plotW - tw - 4, state.mouseX - tw / 2)));
        const ty = Math.round(totalPlotH + (AXIS_BOTTOM_H - pillH) / 2);

        ctx.fillStyle = isLight ? '#334155' : '#263142';
        drawRoundRect(ctx, tx, ty, tw, pillH, 5);
        ctx.fill();

        ctx.strokeStyle = isLight ? 'rgba(15, 23, 42, 0.22)' : 'rgba(148, 163, 184, 0.42)';
        ctx.lineWidth = 1;
        drawRoundRect(ctx, tx + 0.5, ty + 0.5, tw - 1, pillH - 1, 5);
        ctx.stroke();

        ctx.fillStyle = '#f8fafc';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(tStr, tx + tw / 2, ty + pillH / 2 + 0.5);
        ctx.restore();
      }
    }

    ctx.restore();
  }

  function fmtSignedCompact(v) {
    if (!Number.isFinite(v)) return '--';
    const sign = v < 0 ? '-' : '';
    const abs = Math.abs(v);
    if (abs >= 1e9) return `${sign}${(abs / 1e9).toFixed(2)}B`;
    if (abs >= 1e6) return `${sign}${(abs / 1e6).toFixed(2)}M`;
    if (abs >= 1e3) return `${sign}${(abs / 1e3).toFixed(1)}K`;
    return `${sign}${abs.toFixed(0)}`;
  }

  function drawSubAxisTag(plotW, y, label, bg, fg) {
    const th = 18;
    const py = Math.round(y - th / 2);
    const px = plotW + 3;
    const pw = AXIS_RIGHT_W - 6;
    ctx.save();
    ctx.fillStyle = bg;
    drawRoundRect(ctx, px, py, pw, th, 4);
    ctx.fill();
    ctx.fillStyle = fg;
    ctx.font = '600 10px -apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Mono", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, px + pw / 2, py + th / 2 + 0.5);
    ctx.restore();
  }

  function drawObvPane(pane, plotW, w, pal) {
    const { top, bottom, height } = pane;
    const padT = 20;
    const padB = 7;
    const innerH = Math.max(20, height - padT - padB);

    // Top divider
    ctx.strokeStyle = pal.axisLine;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, top + 0.5);
    ctx.lineTo(w, top + 0.5);
    ctx.stroke();

    const visibleBars = Math.ceil(plotW / state.barSpacing) + 2;
    const rightIdx = Math.floor(state.scrollRightIdx);
    const leftIdx = Math.max(0, rightIdx - visibleBars);
    const endIdx = Math.min(state.candles.length - 1, rightIdx);

    let lo = Infinity;
    let hi = -Infinity;
    for (let i = leftIdx; i <= endIdx; i++) {
      const v = state.obv[i];
      if (Number.isFinite(v)) {
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      const m = state.obvMa[i];
      if (state.obvParams.showMa && Number.isFinite(m)) {
        if (m < lo) lo = m;
        if (m > hi) hi = m;
      }
    }
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
      lo = -1;
      hi = 1;
    }
    if (hi === lo) {
      hi += 1;
      lo -= 1;
    }
    const pad = (hi - lo) * 0.08;
    lo -= pad;
    hi += pad;
    const valToY = (v) => top + padT + ((hi - v) / (hi - lo)) * innerH;

    // Horizontal mid grid + right axis labels
    ctx.strokeStyle = pal.grid;
    ctx.lineWidth = 1;
    const mid = (hi + lo) / 2;
    [hi - pad, mid, lo + pad].forEach((val) => {
      const y = Math.round(valToY(val)) + 0.5;
      if (state.showGrid) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(plotW, y);
        ctx.stroke();
      }
      ctx.fillStyle = pal.axisText;
      ctx.font = '10px "SF Mono", Menlo, monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(fmtSignedCompact(val), plotW + 6, y);
    });

    // Clipped plot lines
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, top + 1, plotW, height - 1);
    ctx.clip();

    // OBV line
    ctx.beginPath();
    let started = false;
    for (let i = Math.max(0, leftIdx - 1); i <= endIdx; i++) {
      const v = state.obv[i];
      if (!Number.isFinite(v)) continue;
      const x = idxToX(i, plotW);
      const y = valToY(v);
      if (!started) {
        ctx.moveTo(x, y);
        started = true;
      } else {
        ctx.lineTo(x, y);
      }
    }
    ctx.strokeStyle = state.chartTheme === 'light' ? '#0284c7' : '#38bdf8';
    ctx.lineWidth = 1.45;
    ctx.stroke();

    // OBV MA line
    if (state.obvParams.showMa) {
      ctx.beginPath();
      started = false;
      for (let i = Math.max(0, leftIdx - 1); i <= endIdx; i++) {
        const m = state.obvMa[i];
        if (!Number.isFinite(m)) continue;
        const x = idxToX(i, plotW);
        const y = valToY(m);
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      ctx.strokeStyle = '#f59e0b';
      ctx.lineWidth = 1.25;
      ctx.setLineDash([4, 3]);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Hover horizontal crosshair inside OBV pane
    if (state.mouseX >= 0 && state.mouseX <= plotW && state.mouseY >= top && state.mouseY <= bottom) {
      ctx.strokeStyle = pal.crosshair;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(0, state.mouseY);
      ctx.lineTo(plotW, state.mouseY);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.restore();

    // Sub-pane top-left live legend (clickable to open OBV params!)
    const readIdx = state.hoverBarIdx >= 0 && state.hoverBarIdx < state.candles.length
      ? state.hoverBarIdx
      : state.candles.length - 1;
    const obvVal = state.obv[readIdx];
    const maVal = state.obvMa[readIdx];
    ctx.font = '600 10.5px "SF Mono", Menlo, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    let lx = 10;
    const ly = top + 5;
    const titleStr = `OBV ${fmtSignedCompact(obvVal)}`;
    ctx.fillStyle = state.chartTheme === 'light' ? '#0284c7' : '#38bdf8';
    ctx.fillText(titleStr, lx, ly);
    lx += ctx.measureText(titleStr).width + 10;
    if (state.obvParams.showMa) {
      const maStr = `${state.obvParams.maType}(${state.obvParams.maPeriod}) ${fmtSignedCompact(maVal)}`;
      ctx.fillStyle = '#f59e0b';
      ctx.fillText(maStr, lx, ly);
      lx += ctx.measureText(maStr).width + 8;
    }
    ctx.fillStyle = pal.axisText;
    ctx.fillText('⚙', lx, ly);

    // Last value right-axis tag
    const lastV = state.obv[state.candles.length - 1];
    if (Number.isFinite(lastV)) {
      const lyTag = Math.max(top + 10, Math.min(bottom - 10, valToY(lastV)));
      drawSubAxisTag(plotW, lyTag, fmtSignedCompact(lastV), '#0369a1', '#ffffff');
    }
    if (state.mouseX >= 0 && state.mouseX <= plotW && state.mouseY >= top && state.mouseY <= bottom) {
      const hv = hi - ((state.mouseY - (top + padT)) / innerH) * (hi - lo);
      drawSubAxisTag(plotW, state.mouseY, fmtSignedCompact(hv), '#2a3444', '#f8fafc');
    }
  }

  function drawRsiPane(pane, plotW, w, pal) {
    const { top, bottom, height } = pane;
    const padT = 20;
    const padB = 7;
    const innerH = Math.max(20, height - padT - padB);
    const valToY = (v) => top + padT + ((100 - v) / 100) * innerH;

    // Top divider
    ctx.strokeStyle = pal.axisLine;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, top + 0.5);
    ctx.lineTo(w, top + 0.5);
    ctx.stroke();

    const ob = Math.max(50, Math.min(95, Number(state.rsiParams.ob) || 80));
    const os = Math.max(5, Math.min(50, Number(state.rsiParams.os) || 20));
    const yOb = valToY(ob);
    const yOs = valToY(os);
    const yMid = valToY(50);

    // Subtle shaded OB-OS band
    ctx.fillStyle = state.chartTheme === 'light' ? 'rgba(124, 58, 237, 0.055)' : 'rgba(168, 85, 247, 0.07)';
    ctx.fillRect(0, yOb, plotW, Math.max(1, yOs - yOb));

    // OB / 50 / OS guide lines + right-axis labels
    [
      { v: ob, y: yOb, col: 'rgba(246, 70, 93, 0.45)' },
      { v: 50, y: yMid, col: pal.grid },
      { v: os, y: yOs, col: 'rgba(14, 203, 129, 0.45)' },
    ].forEach(({ v, y, col }) => {
      const ry = Math.round(y) + 0.5;
      ctx.strokeStyle = col;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(0, ry);
      ctx.lineTo(plotW, ry);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.fillStyle = pal.axisText;
      ctx.font = '10px "SF Mono", Menlo, monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(v), plotW + 6, ry);
    });

    const visibleBars = Math.ceil(plotW / state.barSpacing) + 2;
    const rightIdx = Math.floor(state.scrollRightIdx);
    const leftIdx = Math.max(0, rightIdx - visibleBars);
    const endIdx = Math.min(state.candles.length - 1, rightIdx);

    // Clipped RSI lines
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, top + 1, plotW, height - 1);
    ctx.clip();

    state.rsiParams.lines.forEach((line, idx) => {
      if (!line.enabled) return;
      const arr = state.rsiSeries[idx] || [];
      ctx.beginPath();
      let started = false;
      for (let i = Math.max(0, leftIdx - 1); i <= endIdx; i++) {
        const v = arr[i];
        if (v === null || v === undefined || !Number.isFinite(v)) continue;
        const x = idxToX(i, plotW);
        const y = valToY(v);
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      ctx.strokeStyle = line.color;
      ctx.lineWidth = idx === 0 ? 1.5 : 1.25;
      ctx.stroke();
    });

    // Hover horizontal crosshair inside RSI pane
    if (state.mouseX >= 0 && state.mouseX <= plotW && state.mouseY >= top && state.mouseY <= bottom) {
      ctx.strokeStyle = pal.crosshair;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(0, state.mouseY);
      ctx.lineTo(plotW, state.mouseY);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.restore();

    // Sub-pane top-left live legend (clickable to open RSI params!)
    const readIdx = state.hoverBarIdx >= 0 && state.hoverBarIdx < state.candles.length
      ? state.hoverBarIdx
      : state.candles.length - 1;
    ctx.font = '600 10.5px "SF Mono", Menlo, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    let lx = 10;
    const ly = top + 5;
    let drewAny = false;
    state.rsiParams.lines.forEach((line, idx) => {
      if (!line.enabled) return;
      drewAny = true;
      const val = (state.rsiSeries[idx] || [])[readIdx];
      const txt = `RSI(${line.period}) ${Number.isFinite(val) ? val.toFixed(1) : '--'}`;
      ctx.fillStyle = line.color;
      ctx.fillText(txt, lx, ly);
      lx += ctx.measureText(txt).width + 10;
    });
    if (!drewAny) {
      ctx.fillStyle = pal.axisText;
      ctx.fillText('RSI (未启用曲线)', lx, ly);
      lx += 110;
    }
    ctx.fillStyle = pal.axisText;
    ctx.fillText('⚙', lx, ly);

    // Last primary RSI right-axis tag
    const primaryIdx = state.rsiParams.lines.findIndex((l) => l.enabled);
    if (primaryIdx >= 0) {
      const lastRsi = (state.rsiSeries[primaryIdx] || [])[state.candles.length - 1];
      if (Number.isFinite(lastRsi)) {
        const ryTag = Math.max(top + 10, Math.min(bottom - 10, valToY(lastRsi)));
        drawSubAxisTag(plotW, ryTag, lastRsi.toFixed(1), state.rsiParams.lines[primaryIdx].color, '#ffffff');
      }
    }
    if (state.mouseX >= 0 && state.mouseX <= plotW && state.mouseY >= top && state.mouseY <= bottom) {
      const hr = Math.max(0, Math.min(100, 100 - ((state.mouseY - (top + padT)) / innerH) * 100));
      drawSubAxisTag(plotW, state.mouseY, hr.toFixed(1), '#2a3444', '#f8fafc');
    }
  }

  function drawOiPane(pane, plotW, w, pal) {
    const { top, bottom, height } = pane;
    const padT = 20;
    const padB = 7;
    const innerH = Math.max(20, height - padT - padB);
    const isLight = state.chartTheme === 'light';
    const useUsdt = (state.oiParams?.unit || 'usdt') === 'usdt';
    const fmtOi = (v) => (Number.isFinite(v) ? (useUsdt ? `$${fmtCompact(v)}` : fmtCompact(v)) : '--');

    // Top divider
    ctx.strokeStyle = pal.axisLine;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, top + 0.5);
    ctx.lineTo(w, top + 0.5);
    ctx.stroke();

    const visibleBars = Math.ceil(plotW / state.barSpacing) + 2;
    const rightIdx = Math.floor(state.scrollRightIdx);
    const leftIdx = Math.max(0, rightIdx - visibleBars);
    const endIdx = Math.min(state.candles.length - 1, rightIdx);

    let lo = Infinity;
    let hi = -Infinity;
    for (let i = leftIdx; i <= endIdx; i++) {
      const v = state.oiSeries[i];
      if (Number.isFinite(v)) {
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      const m = state.oiMa[i];
      if (state.oiParams?.showMa && Number.isFinite(m)) {
        if (m < lo) lo = m;
        if (m > hi) hi = m;
      }
    }

    const hasData = Number.isFinite(lo) && Number.isFinite(hi);
    if (!hasData) {
      ctx.font = '600 10.5px "SF Mono", Menlo, monospace';
      ctx.fillStyle = pal.axisText;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      const msg = state.oiLoading ? 'OI 持仓量 · 正在加载...' : 'OI 持仓量 · 当前视角无持仓历史（币安保留近30天）';
      ctx.fillText(msg, 10, top + 5);
      return;
    }

    if (hi === lo) {
      hi *= 1.01;
      lo *= 0.99;
    }
    const pad = (hi - lo) * 0.1;
    lo = Math.max(0, lo - pad);
    hi += pad;
    const valToY = (v) => top + padT + ((hi - v) / Math.max(1e-9, hi - lo)) * innerH;

    // Grid & right-axis tick labels
    ctx.strokeStyle = pal.grid;
    ctx.lineWidth = 1;
    const mid = (hi + lo) / 2;
    [hi - pad, mid, lo + pad].forEach((val) => {
      const y = Math.round(valToY(val)) + 0.5;
      if (y > top + 14 && y < bottom - 4) {
        if (state.showGrid) {
          ctx.beginPath();
          ctx.moveTo(0, y);
          ctx.lineTo(plotW, y);
          ctx.stroke();
        }
        ctx.fillStyle = pal.axisText;
        ctx.font = '10px "SF Mono", Menlo, monospace';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(fmtOi(val), plotW + 6, y);
      }
    });

    // Clipped OI area + line + MA
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, top + 1, plotW, height - 1);
    ctx.clip();

    const mainCol = isLight ? '#d97706' : '#f59e0b';
    const pts = [];
    for (let i = Math.max(0, leftIdx - 1); i <= endIdx; i++) {
      const v = state.oiSeries[i];
      if (!Number.isFinite(v)) continue;
      pts.push([idxToX(i, plotW), valToY(v)]);
    }

    if (pts.length >= 2) {
      // Soft vertical area fill
      const grad = ctx.createLinearGradient(0, top + padT, 0, bottom);
      grad.addColorStop(0, isLight ? 'rgba(217, 119, 6, 0.20)' : 'rgba(245, 158, 11, 0.24)');
      grad.addColorStop(1, 'rgba(245, 158, 11, 0.01)');
      ctx.beginPath();
      ctx.moveTo(pts[0][0], bottom);
      pts.forEach(([x, y]) => ctx.lineTo(x, y));
      ctx.lineTo(pts[pts.length - 1][0], bottom);
      ctx.closePath();
      ctx.fillStyle = grad;
      ctx.fill();

      // Main OI line
      ctx.beginPath();
      pts.forEach(([x, y], idx) => (idx === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
      ctx.strokeStyle = mainCol;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }

    // Optional OI MA line
    if (state.oiParams?.showMa) {
      ctx.beginPath();
      let started = false;
      for (let i = Math.max(0, leftIdx - 1); i <= endIdx; i++) {
        const m = state.oiMa[i];
        if (!Number.isFinite(m)) continue;
        const x = idxToX(i, plotW);
        const y = valToY(m);
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      ctx.strokeStyle = isLight ? 'rgba(71, 85, 105, 0.72)' : 'rgba(148, 163, 184, 0.75)';
      ctx.lineWidth = 1.15;
      ctx.setLineDash([4, 3]);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Hover horizontal crosshair inside OI pane
    if (state.mouseX >= 0 && state.mouseX <= plotW && state.mouseY >= top && state.mouseY <= bottom) {
      ctx.strokeStyle = pal.crosshair;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(0, state.mouseY);
      ctx.lineTo(plotW, state.mouseY);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.restore();

    // Top-left live legend (clickable to open OI params!)
    const readIdx = state.hoverBarIdx >= 0 && state.hoverBarIdx < state.candles.length
      ? state.hoverBarIdx
      : state.candles.length - 1;
    const val = state.oiSeries[readIdx];
    const prevVal = readIdx > 0 ? state.oiSeries[readIdx - 1] : null;
    const chgPct = Number.isFinite(val) && Number.isFinite(prevVal) && prevVal > 0
      ? ((val - prevVal) / prevVal) * 100
      : null;
    const maVal = state.oiMa[readIdx];
    const periodLbl = state.oiRaw?.period || state.interval;
    const unitLbl = useUsdt ? 'USDT' : state.symbol.replace(/USDT$/, '');

    ctx.font = '600 10.5px "SF Mono", Menlo, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    let lx = 10;
    const ly = top + 5;
    const t1 = `OI(${unitLbl}·${periodLbl}) ${fmtOi(val)}`;
    ctx.fillStyle = mainCol;
    ctx.fillText(t1, lx, ly);
    lx += ctx.measureText(t1).width + 8;

    if (chgPct !== null) {
      const tChg = `${chgPct >= 0 ? '+' : ''}${chgPct.toFixed(2)}%`;
      ctx.fillStyle = chgPct >= 0 ? '#10b981' : '#f43f5e';
      ctx.fillText(tChg, lx, ly);
      lx += ctx.measureText(tChg).width + 8;
    }

    if (state.oiParams?.showMa && Number.isFinite(maVal)) {
      const tMa = `MA${state.oiParams.maPeriod || 20} ${fmtOi(maVal)}`;
      ctx.fillStyle = pal.axisText;
      ctx.fillText(tMa, lx, ly);
      lx += ctx.measureText(tMa).width + 8;
    }
    ctx.fillStyle = pal.axisText;
    ctx.fillText('⚙', lx, ly);

    // Right-axis live OI tag
    const lastOi = state.oiSeries[state.candles.length - 1];
    if (Number.isFinite(lastOi)) {
      const yTag = Math.max(top + 10, Math.min(bottom - 10, valToY(lastOi)));
      drawSubAxisTag(plotW, yTag, fmtOi(lastOi), isLight ? '#b45309' : '#d97706', '#ffffff');
    }
    if (state.mouseX >= 0 && state.mouseX <= plotW && state.mouseY >= top && state.mouseY <= bottom) {
      const hv = hi - ((state.mouseY - (top + padT)) / innerH) * (hi - lo);
      drawSubAxisTag(plotW, state.mouseY, fmtOi(Math.max(0, hv)), '#2a3444', '#f8fafc');
    }
  }

  function drawGridAndAxes(plotW, plotH, totalPlotH, w, h, pal) {
    const ticks = generatePriceTicks(plotH);

    ctx.strokeStyle = pal.grid;
    ctx.lineWidth = 1;
    ctx.font = '10.5px "SF Mono", Menlo, monospace';
    ctx.fillStyle = pal.axisText;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';

    for (const p of ticks) {
      const y = Math.round(priceToY(p, plotH)) + 0.5;
      if (y < 8 || y > plotH - 8) continue;
      if (state.showGrid) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(plotW, y);
        ctx.stroke();
      }
      ctx.fillText(fmtPrice(p), plotW + 6, y);
    }

    // Vertical time ticks (span full chart + future right margin + sub-panes cleanly)
    const stepBars = Math.max(4, Math.round(115 / state.barSpacing));
    const visibleBars = Math.ceil(plotW / state.barSpacing) + 2;
    const rightIdx = Math.floor(state.scrollRightIdx);
    const leftIdx = Math.max(0, rightIdx - visibleBars);
    const firstBar = Math.ceil(leftIdx / stepBars) * stepBars;

    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    if (state.candles.length) {
      for (let i = firstBar; i <= rightIdx; i += stepBars) {
        const tMs = barIdxToAxisTimeMs(i);
        if (tMs === null) continue;
        const x = Math.round(idxToX(i, plotW)) + 0.5;
        if (x < 24 || x > plotW - 24) continue;
        if (state.showGrid) {
          ctx.beginPath();
          ctx.moveTo(x, 0);
          ctx.lineTo(x, totalPlotH);
          ctx.stroke();
        }

        const dt = new Date(tMs);
        const label =
          state.interval === '1M'
            ? `${dt.getFullYear()}/${String(dt.getMonth() + 1).padStart(2, '0')}`
            : state.interval === '1d' || state.interval === '3d' || state.interval === '1w'
              ? `${dt.getFullYear()}/${dt.getMonth() + 1}/${dt.getDate()}`
              : `${dt.getMonth() + 1}/${dt.getDate()} ${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
        ctx.fillText(label, x, totalPlotH + 7);
      }
    }

    ctx.strokeStyle = pal.axisLine;
    ctx.beginPath();
    ctx.moveTo(plotW + 0.5, 0);
    ctx.lineTo(plotW + 0.5, h);
    ctx.moveTo(0, totalPlotH + 0.5);
    ctx.lineTo(w, totalPlotH + 0.5);
    ctx.stroke();
  }

  function drawVolume(plotW, plotH) {
    const visibleBars = Math.ceil(plotW / state.barSpacing) + 2;
    const rightIdx = Math.floor(state.scrollRightIdx);
    const leftIdx = Math.max(0, rightIdx - visibleBars);
    const endIdx = Math.min(state.candles.length - 1, rightIdx);

    let maxVol = 0;
    for (let i = leftIdx; i <= endIdx; i++) {
      if (state.candles[i].volume > maxVol) maxVol = state.candles[i].volume;
    }
    if (maxVol <= 0) return;

    const maxH = plotH * 0.15;
    const barW = Math.max(1.4, state.barSpacing * 0.64);

    for (let i = leftIdx; i <= endIdx; i++) {
      const c = state.candles[i];
      const x = idxToX(i, plotW);
      const vh = (c.volume / maxVol) * maxH;
      const isUp = c.close >= c.open;
      if (state.candleStyle === 'mono') {
        ctx.fillStyle = isUp ? 'rgba(203, 213, 225, 0.14)' : 'rgba(217, 107, 82, 0.14)';
      } else {
        ctx.fillStyle = isUp ? 'rgba(14, 203, 129, 0.16)' : 'rgba(246, 70, 93, 0.16)';
      }
      ctx.fillRect(x - barW / 2, plotH - vh, barW, vh);
    }
  }

  function drawBOLL(plotW, plotH) {
    const visibleBars = Math.ceil(plotW / state.barSpacing) + 4;
    const rightIdx = Math.floor(state.scrollRightIdx);
    const leftIdx = Math.max(0, rightIdx - visibleBars);
    const endIdx = Math.min(state.candles.length - 1, rightIdx);

    const ptsUp = [];
    const ptsDn = [];
    for (let i = leftIdx; i <= endIdx; i++) {
      const u = state.boll.up[i];
      const d = state.boll.dn[i];
      if (u === null || d === null) continue;
      const x = idxToX(i, plotW);
      ptsUp.push([x, priceToY(u, plotH)]);
      ptsDn.push([x, priceToY(d, plotH)]);
    }
    if (ptsUp.length < 2) return;

    // Cloud fill
    ctx.save();
    ctx.beginPath();
    ptsUp.forEach(([x, y], idx) => (idx === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
    for (let i = ptsDn.length - 1; i >= 0; i--) ctx.lineTo(ptsDn[i][0], ptsDn[i][1]);
    ctx.closePath();
    ctx.fillStyle = 'rgba(34, 211, 238, 0.055)';
    ctx.fill();

    // Upper & Lower strokes
    ctx.strokeStyle = 'rgba(34, 211, 238, 0.42)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ptsUp.forEach(([x, y], idx) => (idx === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
    ctx.stroke();

    ctx.beginPath();
    ptsDn.forEach(([x, y], idx) => (idx === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
    ctx.stroke();

    // Middle band
    ctx.strokeStyle = 'rgba(34, 211, 238, 0.65)';
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    let started = false;
    for (let i = leftIdx; i <= endIdx; i++) {
      const m = state.boll.mid[i];
      if (m === null) continue;
      const x = idxToX(i, plotW);
      const y = priceToY(m, plotH);
      if (!started) {
        ctx.moveTo(x, y);
        started = true;
      } else {
        ctx.lineTo(x, y);
      }
    }
    ctx.stroke();
    ctx.restore();
  }

  function drawVWAP(plotW, plotH) {
    const vw = state.vwap;
    if (!vw || !vw.line || !vw.line.length) return;
    const isLight = state.chartTheme === 'light';
    const visibleBars = Math.ceil(plotW / state.barSpacing) + 4;
    const rightIdx = Math.floor(state.scrollRightIdx);
    const leftIdx = Math.max(0, rightIdx - visibleBars);
    const endIdx = Math.min(state.candles.length - 1, rightIdx);

    const drawSegmentedSeries = (arr, color, lineWidth, dash = []) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = lineWidth;
      ctx.setLineDash(dash);
      ctx.beginPath();
      let started = false;
      for (let i = leftIdx; i <= endIdx; i++) {
        const val = arr[i];
        if (!Number.isFinite(val)) {
          started = false;
          continue;
        }
        const x = idxToX(i, plotW);
        const y = priceToY(val, plotH);
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      ctx.stroke();
      ctx.setLineDash([]);
    };

    ctx.save();
    if (state.vwapParams?.band2) {
      const c2 = isLight ? 'rgba(219, 39, 119, 0.34)' : 'rgba(244, 114, 182, 0.36)';
      drawSegmentedSeries(vw.up2, c2, 1, [3, 4]);
      drawSegmentedSeries(vw.dn2, c2, 1, [3, 4]);
    }
    if (state.vwapParams?.band1) {
      const c1 = isLight ? 'rgba(219, 39, 119, 0.52)' : 'rgba(244, 114, 182, 0.52)';
      drawSegmentedSeries(vw.up1, c1, 1.1, [4, 3]);
      drawSegmentedSeries(vw.dn1, c1, 1.1, [4, 3]);
    }
    const mainCol = isLight ? '#db2777' : '#f472b6';
    drawSegmentedSeries(vw.line, mainCol, 1.65, []);
    ctx.restore();
  }

  function drawCandlesAndHiLo(plotW, plotH, pal) {
    const visibleBars = Math.ceil(plotW / state.barSpacing) + 2;
    const rightIdx = Math.floor(state.scrollRightIdx);
    const leftIdx = Math.max(0, rightIdx - visibleBars);
    const endIdx = Math.min(state.candles.length - 1, rightIdx);

    const bodyW = Math.max(1.8, Math.min(24, state.barSpacing * 0.68));
    let visHi = -Infinity;
    let visHiIdx = -1;
    let visLo = Infinity;
    let visLoIdx = -1;

    for (let i = leftIdx; i <= endIdx; i++) {
      const c = state.candles[i];
      const x = Math.round(idxToX(i, plotW));
      if (x >= 10 && x <= plotW - 10) {
        if (c.high > visHi) {
          visHi = c.high;
          visHiIdx = i;
        }
        if (c.low < visLo) {
          visLo = c.low;
          visLoIdx = i;
        }
      }

      const yO = priceToY(c.open, plotH);
      const yC = priceToY(c.close, plotH);
      const yH = priceToY(c.high, plotH);
      const yL = priceToY(c.low, plotH);
      const isUp = c.close >= c.open;

      const top = Math.min(yO, yC);
      const bottom = Math.max(yO, yC);
      const bh = Math.max(1.5, bottom - top);
      const halfW = bodyW / 2;

      if (state.candleStyle === 'hollow') {
        // User's preferred style: 涨 = 绿空心 (wicks clipped cleanly outside hollow body), 跌 = 红实心
        if (isUp) {
          const color = '#12a87e';
          ctx.strokeStyle = color;
          ctx.lineWidth = 1.25;
          ctx.beginPath();
          if (yH < top) {
            ctx.moveTo(x + 0.5, yH);
            ctx.lineTo(x + 0.5, top);
          }
          if (yL > bottom) {
            ctx.moveTo(x + 0.5, bottom);
            ctx.lineTo(x + 0.5, yL);
          }
          ctx.stroke();

          ctx.fillStyle = pal.bg;
          ctx.fillRect(x - halfW, top, bodyW, bh);
          ctx.strokeStyle = color;
          ctx.lineWidth = 1.25;
          ctx.strokeRect(
            Math.round(x - halfW) + 0.5,
            Math.round(top) + 0.5,
            Math.max(1, Math.round(bodyW) - 1),
            Math.max(1, Math.round(bh) - 1)
          );
        } else {
          const color = '#ec4858';
          ctx.strokeStyle = color;
          ctx.fillStyle = color;
          ctx.lineWidth = 1.25;
          ctx.beginPath();
          ctx.moveTo(x + 0.5, yH);
          ctx.lineTo(x + 0.5, yL);
          ctx.stroke();
          ctx.fillRect(
            Math.round(x - halfW),
            Math.round(top),
            Math.max(1.5, Math.round(bodyW)),
            Math.max(1.5, Math.round(bh))
          );
        }
      } else if (state.candleStyle === 'mono') {
        const isLight = state.chartTheme === 'light';
        if (isUp) {
          // 涨 = 空心暖红框（影线裁切在实体外，不穿心）
          const color = isLight ? '#c9543c' : '#d96b52';
          ctx.strokeStyle = color;
          ctx.lineWidth = 1.25;
          ctx.beginPath();
          if (yH < top) {
            ctx.moveTo(x + 0.5, yH);
            ctx.lineTo(x + 0.5, top);
          }
          if (yL > bottom) {
            ctx.moveTo(x + 0.5, bottom);
            ctx.lineTo(x + 0.5, yL);
          }
          ctx.stroke();

          ctx.fillStyle = pal.bg;
          ctx.fillRect(x - halfW, top, bodyW, bh);
          ctx.strokeStyle = color;
          ctx.strokeRect(
            Math.round(x - halfW) + 0.5,
            Math.round(top) + 0.5,
            Math.max(1, Math.round(bodyW) - 1),
            Math.max(1, Math.round(bh) - 1)
          );
        } else {
          // 跌 = 实心银白（夜间）/ 实心深灰（日间）
          const color = isLight ? '#334155' : '#d8dde6';
          ctx.strokeStyle = color;
          ctx.fillStyle = color;
          ctx.lineWidth = 1.25;
          ctx.beginPath();
          ctx.moveTo(x + 0.5, yH);
          ctx.lineTo(x + 0.5, yL);
          ctx.stroke();
          ctx.fillRect(
            Math.round(x - halfW),
            Math.round(top),
            Math.max(1.5, Math.round(bodyW)),
            Math.max(1.5, Math.round(bh))
          );
        }
      } else {
        const color = isUp ? '#0ecb81' : '#f6465d';
        ctx.strokeStyle = color;
        ctx.fillStyle = color;
        ctx.lineWidth = 1.15;
        ctx.beginPath();
        ctx.moveTo(x + 0.5, yH);
        ctx.lineTo(x + 0.5, yL);
        ctx.stroke();
        ctx.fillRect(x - halfW, top, bodyW, bh);
      }
    }

    return { visHi, visHiIdx, visLo, visLoIdx };
  }

  function drawVisibleHiLoCallouts(plotW, plotH, hiLo) {
    if (!hiLo) return;
    const isLight = state.chartTheme === 'light';
    const dotCol = isLight ? '#1e293b' : '#f1f5f9';
    const lineCol = isLight ? 'rgba(30, 41, 59, 0.72)' : 'rgba(241, 245, 249, 0.78)';
    const pillBg = isLight ? 'rgba(255, 255, 255, 0.94)' : 'rgba(24, 30, 40, 0.92)';
    const pillBorder = isLight ? 'rgba(15, 23, 42, 0.16)' : 'rgba(226, 232, 240, 0.16)';
    const textCol = isLight ? '#0f172a' : '#f8fafc';

    const drawOne = (idx, price, isHigh) => {
      if (idx < 0 || !Number.isFinite(price)) return;
      const anchorX = Math.round(idxToX(idx, plotW)) + 0.5;
      const rawY = priceToY(price, plotH);
      if (anchorX < 6 || anchorX > plotW - 6) return;

      const label = fmtPrice(price);
      ctx.save();
      ctx.font = '700 12px -apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Mono", sans-serif';
      const txtW = ctx.measureText(label).width;
      const padX = 8;
      const pillW = Math.ceil(txtW + padX * 2);
      const pillH = 22;
      const stemLen = 22;

      // Prefer extending toward whichever side has more breathing room
      const onRight = anchorX < plotW * 0.55;
      const pillY = isHigh
        ? Math.max(46, Math.min(plotH - pillH - 12, rawY))
        : Math.max(46, Math.min(plotH - pillH / 2 - 10, rawY));
      const lineY = Math.round(pillY) + 0.5;
      const dotY = Math.max(6, Math.min(plotH - 6, rawY));

      let lineEndX = onRight ? anchorX + stemLen : anchorX - stemLen;
      let pillX = onRight ? lineEndX + 2 : lineEndX - pillW - 2;
      if (pillX < 8) {
        pillX = 8;
        lineEndX = pillX + pillW + 2;
      } else if (pillX + pillW > plotW - 8) {
        pillX = plotW - pillW - 8;
        lineEndX = pillX - 2;
      }

      // Leader line (straight horizontal, or crisp L-elbow if clamped vertically)
      ctx.strokeStyle = lineCol;
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.moveTo(anchorX, dotY);
      if (Math.abs(lineY - dotY) > 1.5) {
        ctx.lineTo(anchorX, lineY);
      }
      ctx.lineTo(lineEndX, lineY);
      ctx.stroke();

      // Anchor dot right on the wick tip
      ctx.fillStyle = dotCol;
      ctx.beginPath();
      ctx.arc(anchorX, dotY, 2.5, 0, Math.PI * 2);
      ctx.fill();

      // Rounded high-contrast price pill
      const boxTop = Math.round(lineY - pillH / 2);
      ctx.fillStyle = pillBg;
      drawRoundRect(ctx, pillX, boxTop, pillW, pillH, 5);
      ctx.fill();
      ctx.strokeStyle = pillBorder;
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.fillStyle = textCol;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, pillX + pillW / 2, boxTop + pillH / 2 + 0.5);
      ctx.restore();
    };

    drawOne(hiLo.visHiIdx, hiLo.visHi, true);
    drawOne(hiLo.visLoIdx, hiLo.visLo, false);
  }

  function drawEMAs(plotW, plotH, pal) {
    // Exact AICoin line widths & dashes: EMA21 (3px solid), EMA55 (2px [8,4] dash), EMA200 (4px solid)
    const configs = [
      { key: 21, arr: state.ema21, color: pal.ema21Color, width: 2.6, dash: [], badgeBg: 'rgba(230, 159, 0, 1)', badgeFg: '#080a0e' },
      { key: 55, arr: state.ema55, color: pal.ema55Color, width: 1.9, dash: [8, 4], badgeBg: 'rgba(165, 85, 185, 1)', badgeFg: '#fff' },
      { key: 200, arr: state.ema200, color: pal.ema200Color, width: 3.4, dash: [], badgeBg: pal.ema200Color, badgeFg: '#fff' },
    ];

    const visibleBars = Math.ceil(plotW / state.barSpacing) + 4;
    const rightIdx = Math.floor(state.scrollRightIdx);
    const leftIdx = Math.max(0, rightIdx - visibleBars);
    const endIdx = Math.min(state.candles.length - 1, rightIdx);

    const placedBadges = [];
    configs.forEach((cfg) => {
      if (!state.showEma[cfg.key]) return;
      ctx.save();
      ctx.strokeStyle = cfg.color;
      ctx.lineWidth = cfg.width;
      ctx.setLineDash(cfg.dash);
      ctx.beginPath();
      let started = false;
      let lastX = 0;
      let lastY = 0;
      for (let i = leftIdx; i <= endIdx; i++) {
        const val = cfg.arr[i];
        if (val === null || val === undefined) continue;
        const x = idxToX(i, plotW);
        const y = priceToY(val, plotH);
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
        lastX = x;
        lastY = y;
      }
      ctx.stroke();
      ctx.restore();

      if (started && lastX > 20 && lastX < plotW - 40 && lastY > 24 && lastY < plotH - 20) {
        let bx = lastX + 8;
        let by = lastY;
        let guard = 0;
        while (
          placedBadges.some((b) => Math.abs(b.y - by) < 22 && Math.abs(b.x - bx) < 34) &&
          guard < 4
        ) {
          bx += 36;
          guard++;
        }
        placedBadges.push({ x: bx, y: by });
        drawPill(ctx, bx, by, String(cfg.key), cfg.badgeBg, cfg.badgeFg);
      }
    });
  }

  function drawTD9(plotW, plotH) {
    if (!state.td9Signals.length) return;
    const visibleBars = Math.ceil(plotW / state.barSpacing) + 4;
    const rightIdx = Math.floor(state.scrollRightIdx);
    const leftIdx = Math.max(0, rightIdx - visibleBars);

    ctx.font = '700 10px "SF Mono", Menlo, monospace';
    for (const s of state.td9Signals) {
      if (s.idx < leftIdx || s.idx > rightIdx) continue;
      const x = Math.round(idxToX(s.idx, plotW));
      const baseY = priceToY(s.price, plotH);
      const isUp = s.dir === 'up';
      const y = isUp ? baseY - 14 : baseY + 14;
      if (y < 10 || y > plotH - 10) continue;

      const label = String(s.num);
      const w = s.num === 13 ? 19 : 14;
      const h = 15;
      drawRoundRect(ctx, x - w / 2, y - h / 2, w, h, 3);
      ctx.fillStyle = isUp ? '#10b981' : '#ef4456';
      ctx.fill();

      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, x, y + 0.5);
    }
  }

  function drawPdhPdl(plotW, plotH) {
    const drawRef = (price, label, color) => {
      if (!price) return;
      const y = Math.round(priceToY(price, plotH)) + 0.5;
      if (y < 10 || y > plotH - 10) return;
      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.1;
      ctx.setLineDash([5, 5]);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(plotW, y);
      ctx.stroke();
      ctx.restore();
      drawPill(ctx, 10, y - 10, `${label} ${fmtPrice(price)}`, 'rgba(20, 26, 36, 0.85)', color, color);
    };
    drawRef(state.pdh, 'PDH 昨高', '#fbbf24');
    drawRef(state.pdl, 'PDL 昨低', '#38bdf8');
  }

  function drawAlertLines(plotW, plotH) {
    const list = getActiveSymbolAlerts();
    list.forEach((al) => {
      if (al.triggered) return;
      const y = Math.round(priceToY(al.price, plotH)) + 0.5;
      if (y < 6 || y > plotH - 6) return;
      ctx.save();
      ctx.strokeStyle = 'rgba(250, 204, 21, 0.82)';
      ctx.lineWidth = 1.3;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(plotW, y);
      ctx.stroke();
      ctx.restore();
      const arrow = al.dir === 'above' ? '↗' : '↘';
      drawPill(
        ctx,
        12,
        y - 11,
        `🔔 预警 ${arrow} ${fmtPrice(al.price)}`,
        'rgba(113, 63, 18, 0.92)',
        '#fef08a',
        '#facc15'
      );
    });
  }

  function drawMacroSignals(plotW, plotH) {
    if (!state.macroSignals.length) return;
    const visibleBars = Math.ceil(plotW / state.barSpacing) + 6;
    const rightIdx = Math.floor(state.scrollRightIdx);
    const leftIdx = Math.max(0, rightIdx - visibleBars);

    const visible = state.macroSignals.filter((s) => s.idx >= leftIdx && s.idx <= rightIdx);
    if (!visible.length) return;

    const COLOR_BULL = 'rgba(0, 114, 178, 1)'; // 亮海蓝 (colorblind-friendly bull)
    const COLOR_BEAR = 'rgba(213, 94, 0, 1)'; // 朱橙红 (colorblind-friendly bear)

    // Layer 1 (Bottom): Early warning dots (3 consecutive closes above/below EMA200)
    for (const s of visible) {
      if (s.type !== 'dot_up' && s.type !== 'dot_down') continue;
      const x = Math.round(idxToX(s.idx, plotW));
      const baseY = priceToY(s.price, plotH);
      const y = s.type === 'dot_up' ? baseY + 12 : baseY - 12;
      if (y < 6 || y > plotH - 6) continue;

      ctx.beginPath();
      ctx.arc(x + 0.5, y, 4.8, 0, Math.PI * 2);
      ctx.fillStyle = s.type === 'dot_up' ? COLOR_BULL : COLOR_BEAR;
      ctx.fill();
      ctx.lineWidth = 1.2;
      ctx.strokeStyle = state.chartTheme === 'light' ? 'rgba(255,255,255,0.9)' : 'rgba(8,10,14,0.85)';
      ctx.stroke();
    }

    // Layer 2 (Top): Macro main signals ▲ 多 / ▼ 空 (always on top, never covered by dots)
    for (const s of visible) {
      if (s.type !== 'golden' && s.type !== 'dead') continue;
      const x = Math.round(idxToX(s.idx, plotW));
      const baseY = priceToY(s.price, plotH);
      const isBull = s.type === 'golden';
      const y = isBull ? baseY + 20 : baseY - 20;
      if (y < 14 || y > plotH - 14) continue;

      const text = isBull ? '▲ 多' : '▼ 空';
      const bg = isBull ? COLOR_BULL : COLOR_BEAR;
      ctx.font = '700 12px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
      const tw = ctx.measureText(text).width;
      const padX = 7;
      const w = tw + padX * 2;
      const h = 22;
      const px = x - w / 2;
      const py = y - h / 2;

      drawRoundRect(ctx, px, py, w, h, 4);
      ctx.fillStyle = bg;
      ctx.fill();

      // Subtle pointer notch towards EMA21 cross point
      ctx.beginPath();
      if (isBull) {
        ctx.moveTo(x - 4, py);
        ctx.lineTo(x + 4, py);
        ctx.lineTo(x, py - 5);
      } else {
        ctx.moveTo(x - 4, py + h);
        ctx.lineTo(x + 4, py + h);
        ctx.lineTo(x, py + h + 5);
      }
      ctx.closePath();
      ctx.fillStyle = bg;
      ctx.fill();

      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, x, y + 0.5);
    }
  }

  function drawHLines(plotW, plotH) {
    state.hlines.forEach((hl) => {
      const y = Math.round(priceToY(hl.price, plotH)) + 0.5;
      if (y < 0 || y > plotH) return;
      ctx.save();
      ctx.strokeStyle = 'rgba(96, 165, 250, 0.78)';
      ctx.lineWidth = 1.3;
      ctx.setLineDash([6, 3]);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(plotW, y);
      ctx.stroke();
      ctx.restore();
      drawPill(ctx, 12, y - 11, `价位线 ${fmtPrice(hl.price)}`, 'rgba(30, 58, 95, 0.85)', '#bfdbfe', 'rgba(96,165,250,0.4)');
    });
  }

  // ---------------- TradingView Drawing Tools Renderer ----------------
  const FIB_LEVELS = [
    { r: 0, col: '#94a3b8' },
    { r: 0.236, col: '#38bdf8' },
    { r: 0.382, col: '#34d399' },
    { r: 0.5, col: '#a855f7' },
    { r: 0.618, col: '#f0b90b' },
    { r: 0.786, col: '#fb923c' },
    { r: 1, col: '#94a3b8' },
  ];

  function fmtBarSpan(barCount) {
    const absBars = Math.max(0, Math.round(Math.abs(barCount)));
    const totalMin = Math.round((absBars * window.BinanceIntervalMs(state.interval)) / 60000);
    if (totalMin >= 1440) {
      const d = Math.floor(totalMin / 1440);
      const h = Math.floor((totalMin % 1440) / 60);
      return h > 0 ? `${d}天${h}时` : `${d}天`;
    }
    if (totalMin >= 60) {
      const h = Math.floor(totalMin / 60);
      const m = totalMin % 60;
      return m > 0 ? `${h}时${m}分` : `${h}小时`;
    }
    return `${totalMin}分钟`;
  }

  function drawSingleDrawing(d, plotW, plotH, pal, isPreview = false) {
    const isLight = state.chartTheme === 'light';
    if (d.type === 'rangehl') {
      const high = Math.max(d.p1, d.p2);
      const low = Math.min(d.p1, d.p2);
      if (!Number.isFinite(high) || !Number.isFinite(low) || high <= 0 || low <= 0) return;
      const mid = (high + low) / 2;
      const leftIdx = Math.min(d.idx1, d.idx2);
      const rightIdx = Math.max(d.idx1, d.idx2);
      const halfBar = Math.max(3, state.barSpacing * 0.45);
      const xLeft = idxToX(leftIdx, plotW) - halfBar;
      const xRight = Math.max(xLeft + 8, idxToX(rightIdx, plotW) + halfBar);
      const yHigh = Math.round(priceToY(high, plotH)) + 0.5;
      const yLow = Math.round(priceToY(low, plotH)) + 0.5;
      const yMid = Math.round(priceToY(mid, plotH)) + 0.5;
      const highCol = isLight ? '#b45309' : '#fbbf24';
      const lowCol = isLight ? '#0284c7' : '#38bdf8';
      const midCol = isLight ? 'rgba(100, 116, 139, 0.44)' : 'rgba(148, 163, 184, 0.46)';
      const sideCol = isLight ? 'rgba(100, 116, 139, 0.36)' : 'rgba(148, 163, 184, 0.34)';
      const fillCol = isLight ? 'rgba(2, 132, 199, 0.055)' : 'rgba(56, 189, 248, 0.055)';
      const pillBg = isLight ? 'rgba(255, 255, 255, 0.94)' : 'rgba(15, 22, 34, 0.9)';

      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, plotW, plotH);
      ctx.clip();

      // Tactile vertical selection wash during live drag/preview
      if (isPreview) {
        const vx1 = Math.max(0, xLeft);
        const vx2 = Math.min(plotW, xRight);
        if (vx2 > vx1) {
          ctx.fillStyle = isLight ? 'rgba(2, 132, 199, 0.04)' : 'rgba(56, 189, 248, 0.04)';
          ctx.fillRect(vx1, 0, vx2 - vx1, plotH);
        }
        ctx.strokeStyle = sideCol;
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);
        [xLeft, xRight].forEach((gx) => {
          if (gx >= 0 && gx <= plotW) {
            ctx.beginPath();
            ctx.moveTo(Math.round(gx) + 0.5, 0);
            ctx.lineTo(Math.round(gx) + 0.5, plotH);
            ctx.stroke();
          }
        });
        ctx.setLineDash([]);
      }

      // 1. Shaded range box & solid top/bottom boundaries over the selected segment
      const visLeft = Math.max(0, xLeft);
      const visRight = Math.min(plotW, xRight);
      const visTop = Math.max(0, yHigh);
      const visBot = Math.min(plotH, yLow);
      if (visRight > visLeft && visBot > visTop) {
        ctx.fillStyle = fillCol;
        ctx.fillRect(visLeft, visTop, visRight - visLeft, visBot - visTop);
      }

      if (xRight >= 0 && xLeft <= plotW) {
        const segL = Math.max(0, xLeft);
        const segR = Math.min(plotW, xRight);
        // Subtle vertical left/right walls
        ctx.strokeStyle = sideCol;
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);
        [xLeft, xRight].forEach((bx) => {
          if (bx >= 0 && bx <= plotW && visBot > visTop) {
            ctx.beginPath();
            ctx.moveTo(Math.round(bx) + 0.5, visTop);
            ctx.lineTo(Math.round(bx) + 0.5, visBot);
            ctx.stroke();
          }
        });
        ctx.setLineDash([]);

        // Crisp solid High & Low caps over the range
        if (yHigh >= 0 && yHigh <= plotH && segR > segL) {
          ctx.strokeStyle = highCol;
          ctx.lineWidth = 1.65;
          ctx.beginPath();
          ctx.moveTo(segL, yHigh);
          ctx.lineTo(segR, yHigh);
          ctx.stroke();
        }
        if (yLow >= 0 && yLow <= plotH && segR > segL) {
          ctx.strokeStyle = lowCol;
          ctx.lineWidth = 1.65;
          ctx.beginPath();
          ctx.moveTo(segL, yLow);
          ctx.lineTo(segR, yLow);
          ctx.stroke();
        }
        // Subtle 50% equilibrium midline inside range
        if (yMid >= 2 && yMid <= plotH - 2 && segR > segL && yLow - yHigh >= 18) {
          ctx.strokeStyle = midCol;
          ctx.lineWidth = 1;
          ctx.setLineDash([4, 4]);
          ctx.beginPath();
          ctx.moveTo(segL, yMid);
          ctx.lineTo(segR, yMid);
          ctx.stroke();
          ctx.setLineDash([]);
        }

        // Exact peak & trough candle markers
        const hIdx = Number.isFinite(d.highIdx) ? d.highIdx : leftIdx;
        const lIdx = Number.isFinite(d.lowIdx) ? d.lowIdx : rightIdx;
        const hx = idxToX(hIdx, plotW);
        const lx = idxToX(lIdx, plotW);
        if (hx >= 0 && hx <= plotW && yHigh >= 2 && yHigh <= plotH - 2) {
          ctx.fillStyle = highCol;
          ctx.strokeStyle = pal.bg;
          ctx.lineWidth = 1.4;
          ctx.beginPath();
          ctx.arc(hx, yHigh, 3.3, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
        if (lx >= 0 && lx <= plotW && yLow >= 2 && yLow <= plotH - 2) {
          ctx.fillStyle = lowCol;
          ctx.strokeStyle = pal.bg;
          ctx.lineWidth = 1.4;
          ctx.beginPath();
          ctx.arc(lx, yLow, 3.3, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }

        // Compact range stats (bars + amplitude %) inside box when roomy
        const rw = visRight - visLeft;
        const rh = yLow - yHigh;
        const bars = Math.max(1, Math.round(rightIdx - leftIdx) + 1);
        const ampPct = low > 0 ? ((high - low) / low) * 100 : 0;
        if (rw >= 92 && rh >= 28 && yHigh + 14 < plotH) {
          ctx.font = '600 10px "SF Mono", Menlo, monospace';
          ctx.fillStyle = isLight ? 'rgba(51, 65, 85, 0.78)' : 'rgba(203, 213, 225, 0.74)';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'top';
          ctx.fillText(`${bars}根 · 振幅 ${ampPct.toFixed(2)}%`, visLeft + 6, Math.max(4, yHigh + 5));
        }
        if (rw >= 86 && rh >= 52 && yMid >= 12 && yMid <= plotH - 12) {
          ctx.font = '500 9.5px "SF Mono", Menlo, monospace';
          ctx.fillStyle = isLight ? 'rgba(71, 85, 105, 0.76)' : 'rgba(148, 163, 184, 0.8)';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'bottom';
          ctx.fillText(`50% ${fmtPrice(mid)}`, visLeft + 6, yMid - 2);
        }

        // Left & right resize handles (mid-height) when finalized
        if (!isPreview && yMid >= 6 && yMid <= plotH - 6) {
          [xLeft, xRight].forEach((gx) => {
            if (gx >= 2 && gx <= plotW - 2) {
              ctx.fillStyle = pal.bg;
              ctx.strokeStyle = lowCol;
              ctx.lineWidth = 1.45;
              ctx.beginPath();
              ctx.arc(gx, yMid, 3.4, 0, Math.PI * 2);
              ctx.fill();
              ctx.stroke();
            }
          });
        }
      }

      // 2. Rightward extended dashed reference lines (Style A — PDH/PDL style)
      const extStart = Math.max(0, xRight);
      if (extStart < plotW) {
        if (yHigh >= 2 && yHigh <= plotH - 2) {
          ctx.strokeStyle = highCol;
          ctx.lineWidth = 1.2;
          ctx.setLineDash([5, 4]);
          ctx.beginPath();
          ctx.moveTo(extStart, yHigh);
          ctx.lineTo(plotW, yHigh);
          ctx.stroke();
        }
        if (yLow >= 2 && yLow <= plotH - 2) {
          ctx.strokeStyle = lowCol;
          ctx.lineWidth = 1.2;
          ctx.setLineDash([5, 4]);
          ctx.beginPath();
          ctx.moveTo(extStart, yLow);
          ctx.lineTo(plotW, yLow);
          ctx.stroke();
        }
        if (yMid >= 2 && yMid <= plotH - 2 && yLow - yHigh >= 18) {
          ctx.save();
          ctx.globalAlpha = 0.34;
          ctx.strokeStyle = midCol;
          ctx.lineWidth = 1;
          ctx.setLineDash([3, 5]);
          ctx.beginPath();
          ctx.moveTo(extStart, yMid);
          ctx.lineTo(plotW, yMid);
          ctx.stroke();
          ctx.restore();
        }
        ctx.setLineDash([]);
      }

      // 3. Clean High / Low price pills (never covering dashed lines or candles)
      const highTxt = `区间高 ${fmtPrice(high)}`;
      const lowTxt = `区间低 ${fmtPrice(low)}`;
      ctx.font = '600 11px -apple-system, BlinkMacSystemFont, "SF Mono", monospace';
      const maxPillW = Math.max(ctx.measureText(highTxt).width, ctx.measureText(lowTxt).width) + 14;
      const pillX =
        xRight + 8 + maxPillW <= plotW - 6
          ? Math.max(10, xRight + 8)
          : Math.max(10, plotW - maxPillW - 8);

      d._pillRects = [];
      if (yHigh >= 2 && yHigh <= plotH - 2) {
        const pyHigh = yHigh - 13 >= 12 ? yHigh - 13 : Math.min(plotH - 12, yHigh + 13);
        d._pillRects.push(drawPill(ctx, pillX, pyHigh, highTxt, pillBg, highCol, highCol));
      }
      if (yLow >= 2 && yLow <= plotH - 2) {
        const pyLow = yLow + 13 <= plotH - 12 ? yLow + 13 : Math.max(12, yLow - 13);
        d._pillRects.push(drawPill(ctx, pillX, pyLow, lowTxt, pillBg, lowCol, lowCol));
      }

      ctx.restore();
      return;
    }

    if (d.type === 'trendline') {
      const x1 = idxToX(d.idx1, plotW);
      const y1 = priceToY(d.p1, plotH);
      const x2 = idxToX(d.idx2, plotW);
      const y2 = priceToY(d.p2, plotH);
      ctx.strokeStyle = d.color || '#38bdf8';
      ctx.lineWidth = isPreview ? 1.5 : 1.8;
      if (isPreview) ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      ctx.setLineDash([]);

      [[x1, y1], [x2, y2]].forEach(([px, py]) => {
        ctx.fillStyle = pal.bg;
        ctx.strokeStyle = d.color || '#38bdf8';
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.arc(px, py, 3.8, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      });

      if (isPreview) {
        const pct = ((d.p2 - d.p1) / Math.max(1e-9, d.p1)) * 100;
        const txt = `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}% · ${Math.abs(Math.round(d.idx2 - d.idx1))}根`;
        ctx.font = '600 10.5px "SF Mono", Menlo, monospace';
        const tw = ctx.measureText(txt).width + 12;
        const bx = Math.min(plotW - tw - 6, Math.max(6, (x1 + x2) / 2 - tw / 2));
        const by = Math.max(8, Math.min(plotH - 26, (y1 + y2) / 2 - 22));
        drawRoundRect(ctx, bx, by, tw, 18, 4);
        ctx.fillStyle = 'rgba(15, 23, 42, 0.9)';
        ctx.fill();
        ctx.fillStyle = '#38bdf8';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(txt, bx + tw / 2, by + 9);
      }
      return;
    }

    if (d.type === 'rect') {
      const x1 = idxToX(d.idx1, plotW);
      const y1 = priceToY(d.p1, plotH);
      const x2 = idxToX(d.idx2, plotW);
      const y2 = priceToY(d.p2, plotH);
      const rx = Math.min(x1, x2);
      const ry = Math.min(y1, y2);
      const rw = Math.max(2, Math.abs(x2 - x1));
      const rh = Math.max(2, Math.abs(y2 - y1));

      ctx.fillStyle = isLight ? 'rgba(139, 92, 246, 0.11)' : 'rgba(168, 85, 247, 0.14)';
      ctx.fillRect(rx, ry, rw, rh);
      ctx.strokeStyle = isLight ? 'rgba(124, 58, 237, 0.85)' : 'rgba(192, 132, 252, 0.88)';
      ctx.lineWidth = 1.35;
      ctx.strokeRect(rx, ry, rw, rh);

      ctx.strokeStyle = isLight ? 'rgba(124, 58, 237, 0.35)' : 'rgba(192, 132, 252, 0.35)';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(rx, ry + rh / 2);
      ctx.lineTo(rx + rw, ry + rh / 2);
      ctx.stroke();
      ctx.setLineDash([]);

      [[x1, y1], [x2, y2]].forEach(([px, py]) => {
        ctx.fillStyle = pal.bg;
        ctx.strokeStyle = '#c084fc';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(px, py, 3.6, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      });
      return;
    }

    if (d.type === 'fib') {
      const x1 = idxToX(d.idx1, plotW);
      const y1 = priceToY(d.p1, plotH);
      const x2 = idxToX(d.idx2, plotW);
      const y2 = priceToY(d.p2, plotH);
      const lx = Math.min(x1, x2);
      const rx = Math.max(x1, x2);
      const spanW = Math.max(40, rx - lx);

      ctx.strokeStyle = 'rgba(148, 163, 184, 0.45)';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      ctx.setLineDash([]);

      const p50 = d.p2 + (d.p1 - d.p2) * 0.5;
      const p618 = d.p2 + (d.p1 - d.p2) * 0.618;
      const y50 = priceToY(p50, plotH);
      const y618 = priceToY(p618, plotH);
      ctx.fillStyle = 'rgba(240, 185, 11, 0.09)';
      ctx.fillRect(lx, Math.min(y50, y618), spanW, Math.abs(y618 - y50));

      ctx.font = '600 10px "SF Mono", Menlo, monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'bottom';
      FIB_LEVELS.forEach(({ r, col }) => {
        const lvPrice = d.p2 + (d.p1 - d.p2) * r;
        const ly = Math.round(priceToY(lvPrice, plotH)) + 0.5;
        if (ly < 2 || ly > plotH - 2) return;
        ctx.strokeStyle = col;
        ctx.lineWidth = r === 0.618 || r === 0.5 ? 1.45 : 1.05;
        ctx.beginPath();
        ctx.moveTo(lx, ly);
        ctx.lineTo(lx + spanW, ly);
        ctx.stroke();

        ctx.fillStyle = col;
        ctx.fillText(`${r} (${fmtPrice(lvPrice)})`, lx + 4, ly - 2);
      });

      [[x1, y1], [x2, y2]].forEach(([px, py]) => {
        ctx.fillStyle = pal.bg;
        ctx.strokeStyle = '#f0b90b';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(px, py, 3.6, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      });
      return;
    }

    if (d.type === 'text') {
      const x = idxToX(d.idx, plotW);
      const y = priceToY(d.price, plotH);
      if (y < 6 || y > plotH - 6) return;
      ctx.font = '600 11.5px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
      const label = d.text || '标注';
      const tw = ctx.measureText(label).width + 14;
      const th = 22;
      drawRoundRect(ctx, x - tw / 2, y - th / 2, tw, th, 5);
      ctx.fillStyle = isLight ? 'rgba(255, 251, 235, 0.96)' : 'rgba(24, 30, 42, 0.94)';
      ctx.fill();
      ctx.strokeStyle = d.color || '#f0b90b';
      ctx.lineWidth = 1.25;
      ctx.stroke();
      ctx.fillStyle = isLight ? '#92400e' : '#fde047';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, x, y + 0.5);
    }
  }

  function drawMeasureBox(m, plotW, plotH) {
    const x1 = idxToX(m.idx1, plotW);
    const y1 = priceToY(m.p1, plotH);
    const x2 = idxToX(m.idx2, plotW);
    const y2 = priceToY(m.p2, plotH);
    const rx = Math.min(x1, x2);
    const ry = Math.min(y1, y2);
    const rw = Math.max(2, Math.abs(x2 - x1));
    const rh = Math.max(2, Math.abs(y2 - y1));
    const isUp = m.p2 >= m.p1;
    const isLight = state.chartTheme === 'light';
    const fillCol = isUp
      ? (isLight ? 'rgba(2, 132, 199, 0.14)' : 'rgba(14, 165, 233, 0.18)')
      : (isLight ? 'rgba(220, 38, 38, 0.14)' : 'rgba(239, 68, 68, 0.19)');
    const strokeCol = isUp ? (isLight ? '#0284c7' : '#38bdf8') : (isLight ? '#dc2626' : '#f87171');

    ctx.save();
    ctx.fillStyle = fillCol;
    ctx.fillRect(rx, ry, rw, rh);

    // Crisp start/end horizontal boundary lines
    ctx.strokeStyle = strokeCol;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(rx, y1);
    ctx.lineTo(rx + rw, y1);
    ctx.moveTo(rx, y2);
    ctx.lineTo(rx + rw, y2);
    ctx.stroke();

    // Subtle side box border
    ctx.strokeStyle = isUp ? 'rgba(56, 189, 248, 0.42)' : 'rgba(248, 113, 113, 0.42)';
    ctx.lineWidth = 1;
    ctx.strokeRect(rx, ry, rw, rh);

    // Directional vertical & horizontal guide arrows inside box
    const midX = rx + rw / 2;
    const midY = ry + rh / 2;
    ctx.strokeStyle = strokeCol;
    ctx.fillStyle = strokeCol;
    ctx.lineWidth = 1.5;

    if (rh > 14) {
      ctx.beginPath();
      ctx.moveTo(midX, y1);
      ctx.lineTo(midX, y2);
      ctx.stroke();
      const vy = y2 > y1 ? 1 : -1;
      ctx.beginPath();
      ctx.moveTo(midX, y2);
      ctx.lineTo(midX - 4.5, y2 - vy * 7);
      ctx.lineTo(midX + 4.5, y2 - vy * 7);
      ctx.closePath();
      ctx.fill();
    }
    if (rw > 20) {
      ctx.save();
      ctx.globalAlpha = 0.72;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(x1, midY);
      ctx.lineTo(x2, midY);
      ctx.stroke();
      ctx.setLineDash([]);
      const hx = x2 >= x1 ? 1 : -1;
      ctx.beginPath();
      ctx.moveTo(x2, midY);
      ctx.lineTo(x2 - hx * 6, midY - 3.5);
      ctx.lineTo(x2 - hx * 6, midY + 3.5);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }

    const diff = m.p2 - m.p1;
    const pct = (diff / Math.max(1e-9, m.p1)) * 100;
    const bars = Math.round(Math.abs(m.idx2 - m.idx1));
    const pctStr = `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`;
    const deltaStr = `(${diff >= 0 ? '+' : '-'}${fmtPrice(Math.abs(diff))})`;
    const line1 = `${pctStr}  ${deltaStr}`;
    const line2 = bars > 0
      ? `${fmtPrice(m.p1)} → ${fmtPrice(m.p2)} · ${bars}根 (${fmtBarSpan(bars)})`
      : `${fmtPrice(m.p1)} → ${fmtPrice(m.p2)}`;

    ctx.font = '700 12.5px "SF Mono", Menlo, Consolas, monospace';
    const w1 = ctx.measureText(line1).width;
    ctx.font = '500 10px "SF Mono", Menlo, Consolas, monospace';
    const w2 = ctx.measureText(line2).width;
    const tw = Math.max(w1, w2) + 22;
    const th = 40;
    const bx = Math.max(6, Math.min(plotW - tw - 6, midX - tw / 2));
    const by = isUp ? Math.max(8, ry - th - 8) : Math.min(plotH - th - 8, ry + rh + 8);

    drawRoundRect(ctx, bx, by, tw, th, 7);
    ctx.fillStyle = isUp ? 'rgba(3, 105, 161, 0.96)' : 'rgba(185, 28, 28, 0.96)';
    ctx.fill();
    ctx.strokeStyle = isUp ? 'rgba(125, 211, 252, 0.55)' : 'rgba(252, 165, 165, 0.55)';
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '700 12.5px "SF Mono", Menlo, Consolas, monospace';
    ctx.fillStyle = '#ffffff';
    ctx.fillText(line1, bx + tw / 2, by + 13);
    ctx.font = '500 10px "SF Mono", Menlo, Consolas, monospace';
    ctx.fillStyle = 'rgba(255, 255, 255, 0.88)';
    ctx.fillText(line2, bx + tw / 2, by + 29);
    ctx.restore();
  }

  function drawUserDrawings(plotW, plotH, pal) {
    state.drawings.forEach((d) => drawSingleDrawing(d, plotW, plotH, pal, false));
    if (state.pendingDraw) drawSingleDrawing(state.pendingDraw, plotW, plotH, pal, true);
    if (state.measureBox) drawMeasureBox(state.measureBox, plotW, plotH);
  }

  function distPointToSeg(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len2 = dx * dx + dy * dy;
    if (len2 <= 1e-6) return Math.hypot(px - x1, py - y1);
    let t = ((px - x1) * dx + (py - y1) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
  }

  function hitTestDrawing(mx, my, plotW, plotH) {
    for (let i = state.drawings.length - 1; i >= 0; i--) {
      const d = state.drawings[i];
      if (d.type === 'text') {
        const x = idxToX(d.idx, plotW);
        const y = priceToY(d.price, plotH);
        if (Math.abs(mx - x) <= 44 && Math.abs(my - y) <= 13) {
          return { drawing: d, part: 'move' };
        }
        continue;
      }
      if (d.type === 'rangehl') {
        const halfBar = Math.max(3, state.barSpacing * 0.45);
        const xLeft = idxToX(Math.min(d.idx1, d.idx2), plotW) - halfBar;
        const xRight = Math.max(xLeft + 8, idxToX(Math.max(d.idx1, d.idx2), plotW) + halfBar);
        const yHigh = priceToY(Math.max(d.p1, d.p2), plotH);
        const yLow = priceToY(Math.min(d.p1, d.p2), plotH);
        const yMid = (yHigh + yLow) / 2;
        if (Math.hypot(mx - xLeft, my - yMid) <= 9) return { drawing: d, part: 'left' };
        if (Math.hypot(mx - xRight, my - yMid) <= 9) return { drawing: d, part: 'right' };
        if (my >= yHigh - 6 && my <= yLow + 6) {
          if (Math.abs(mx - xLeft) <= 7) return { drawing: d, part: 'left' };
          if (Math.abs(mx - xRight) <= 7) return { drawing: d, part: 'right' };
        }
        const hitXStart = Math.max(0, xLeft) - 6;
        if (mx >= hitXStart && mx <= plotW && (Math.abs(my - yHigh) <= 8 || Math.abs(my - yLow) <= 8)) {
          return { drawing: d, part: 'move' };
        }
        if (Array.isArray(d._pillRects)) {
          for (const pr of d._pillRects) {
            if (pr && mx >= pr.x - 2 && mx <= pr.x + pr.w + 2 && my >= pr.y - 2 && my <= pr.y + pr.h + 2) {
              return { drawing: d, part: 'move' };
            }
          }
        }
        continue;
      }
      const x1 = idxToX(d.idx1, plotW);
      const y1 = priceToY(d.p1, plotH);
      const x2 = idxToX(d.idx2, plotW);
      const y2 = priceToY(d.p2, plotH);
      if (Math.hypot(mx - x1, my - y1) <= 8) return { drawing: d, part: 'p1' };
      if (Math.hypot(mx - x2, my - y2) <= 8) return { drawing: d, part: 'p2' };
      if (d.type === 'trendline') {
        if (distPointToSeg(mx, my, x1, y1, x2, y2) <= 7) return { drawing: d, part: 'move' };
      } else if (d.type === 'rect' || d.type === 'fib') {
        const minX = Math.min(x1, x2);
        const maxX = Math.max(x1, x2);
        const minY = Math.min(y1, y2);
        const maxY = Math.max(y1, y2);
        const nearBorder =
          (mx >= minX - 6 && mx <= maxX + 6 && (Math.abs(my - minY) <= 7 || Math.abs(my - maxY) <= 7)) ||
          (my >= minY - 6 && my <= maxY + 6 && (Math.abs(mx - minX) <= 7 || Math.abs(mx - maxX) <= 7));
        if (nearBorder) return { drawing: d, part: 'move' };
      }
    }
    return null;
  }

  function drawLastPriceLine(plotW, plotH) {
    if (!state.candles.length) return;
    const lastIdx = state.candles.length - 1;
    const last = state.candles[lastIdx];
    const y = Math.round(priceToY(last.close, plotH)) + 0.5;
    if (y < 0 || y > plotH) return;
    const isUp = last.close >= last.open;
    const lastX = idxToX(lastIdx, plotW);
    const { line } = getLiveCandleColors(isUp);

    ctx.save();
    // Single uniform dashed live-price line across the entire chart (TradingView / OpenMarket style)
    ctx.strokeStyle = line;
    ctx.lineWidth = 1.15;
    ctx.globalAlpha = 0.72;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(plotW, y);
    ctx.stroke();
    ctx.setLineDash([]);

    // Clean subtle dot right on the latest candle close price
    if (lastX >= 0 && lastX <= plotW) {
      ctx.globalAlpha = 0.22;
      ctx.fillStyle = line;
      ctx.beginPath();
      ctx.arc(lastX, y, 5, 0, Math.PI * 2);
      ctx.fill();

      ctx.globalAlpha = 1;
      ctx.fillStyle = line;
      ctx.beginPath();
      ctx.arc(lastX, y, 2.6, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  function drawPositionTool(plotW, plotH, m) {
    const tool = state.tool;
    const isLight = state.chartTheme === 'light';

    // Pre-measure the 5-column aligned bars so the box always guarantees a clean minimum width:
    // Col 0: 价格 | Col 1: 仓位/加仓 | Col 2: 底仓盈利 / 加仓到TP盈利 | Col 3: R/盈亏比 | Col 4: 百分比/杠杆
    const sideLabel = tool.side === 'long' ? 'Long' : 'Short';
    const pyr = m.pyramid;
    const basePosStr = `${fmtUsdtCompact(m.notional)}U`;
    const canMeasureDualPnl = pyr.s2.pnlToTp !== null;
    const showDualRight = Boolean(state.showRRuler && canMeasureDualPnl);

    const tpLeftTxt = `${fmtUsdt(m.tpNet, true)}U`;
    const slLeftTxt = `-${fmtUsdt(m.slLossNet)}U`;
    const isLiveProfit = m.livePnlNet > 0.005;
    const isLiveLoss = m.livePnlNet < -0.005;
    const livePnlTxt = isLiveProfit
      ? `▲ 盈 +${fmtUsdt(m.livePnlNet)}U`
      : isLiveLoss
        ? `▼ 亏 -${fmtUsdt(Math.abs(m.livePnlNet))}U`
        : '＝ 0.00U';
    const livePnlRawTxt = Math.abs(m.livePnlNet) < 0.005 ? '0.00U' : `${fmtUsdt(m.livePnlNet, true)}U`;
    const s2LeftTxt = `${fmtUsdt(pyr.s2.pnlAtTrigger, true)}U`;
    const s3LeftTxt = `${fmtUsdt(pyr.s3.pnlBaseAtTrigger, true)}U`;

    // Measure full dual width consistently even when showRRuler is toggled OFF so bars stay 0px-jitter fixed size
    const s2RightMeasure = pyr.s2.pnlToTp !== null ? `${fmtUsdt(pyr.s2.pnlToTp, true)}U` : '';
    const s3RightMeasure = pyr.s3.pnlToTp !== null ? `${fmtUsdt(pyr.s3.pnlToTp, true)}U` : '';
    const tpRightMeasure = pyr.activeTiersAtTp > 1 ? `${fmtUsdt(pyr.combinedTpPnl, true)}U` : '';

    const s2RightVal = showDualRight ? s2RightMeasure : '';
    const s3RightVal = showDualRight ? s3RightMeasure : '';
    const tpRightVal = showDualRight ? tpRightMeasure : '';

    ctx.font = '600 11px "SF Mono", Menlo, Consolas, monospace';
    const pnlLeftCandidates = [tpLeftTxt, slLeftTxt, livePnlRawTxt, s2LeftTxt, s3LeftTxt];
    const pnlLeftW = Math.ceil(Math.max(...pnlLeftCandidates.map((s) => ctx.measureText(s).width))) + 14;
    let pnlRightW = 0;
    if (canMeasureDualPnl) {
      const rightValCandidates = [s2RightMeasure, s3RightMeasure, tpRightMeasure].filter(Boolean);
      const maxRightValW = rightValCandidates.length
        ? Math.ceil(Math.max(...rightValCandidates.map((s) => ctx.measureText(s).width)))
        : 0;
      pnlRightW = maxRightValW + 14;
    }
    const dualLeftColor = isLight ? '#0369a1' : '#67e8f9'; // Base-position PnL (Ice Cyan / Deep Ocean Blue)
    const dualRightColor = isLight ? '#b45309' : '#fbbf24'; // Scale-in / Full-TP PnL (Warm Gold / Deep Amber)
    const makePnlCell = (left, rightVal = '') =>
      canMeasureDualPnl
        ? {
            dual: true,
            left,
            rightVal,
            leftW: pnlLeftW,
            leftColor: rightVal ? dualLeftColor : null,
            rightColor: rightVal ? dualRightColor : null,
          }
        : left;

    // Colorblind-safe Okabe-Ito solid badge: Cobalt Blue (▲ 盈) vs Bright Vermilion-Orange + Gold Rim (▼ 亏)
    const entryLiveCell = {
      dual: true,
      left: livePnlTxt,
      rightVal: '',
      leftW: pnlLeftW,
      leftColor: isLiveProfit || isLiveLoss
        ? '#ffffff'
        : (isLight ? '#475569' : '#cbd5e1'),
      badgeBg: isLiveProfit
        ? (isLight ? '#0284c7' : '#0284c7')
        : isLiveLoss
          ? (isLight ? '#ea580c' : '#ea580c')
          : (isLight ? 'rgba(100, 116, 139, 0.14)' : 'rgba(148, 163, 184, 0.18)'),
      badgeBorder: isLiveProfit
        ? (isLight ? '#0369a1' : '#7dd3fc')
        : isLiveLoss
          ? (isLight ? '#9a3412' : '#fde047')
          : (isLight ? 'rgba(100, 116, 139, 0.32)' : 'rgba(148, 163, 184, 0.35)'),
      badgeBorderW: isLiveLoss ? 1.5 : 1.2,
    };

    const tpCells = [
      fmtPrice(m.tp),
      basePosStr,
      makePnlCell(tpLeftTxt, tpRightVal),
      `${m.tpInR >= 0 ? '+' : ''}${m.tpInR.toFixed(2)}R`,
      `+${Math.abs(m.tpMovePct).toFixed(2)}%`,
    ];
    const baseEntryTag =
      state.calcMode === 'fixed_position'
        ? state.market === 'spot'
          ? '现货 1x'
          : state.market === 'us'
            ? `美股 ${m.effLeverage.toFixed(0)}x`
            : `永续 ${m.effLeverage.toFixed(0)}x`
        : '自动仓';
    const openPrefix = tool.isOpen ? '🔔 ' : '';
    const lockPrefix = tool.locked ? '🔒 ' : '';
    const entryStatus = `${lockPrefix}${openPrefix}${baseEntryTag}`;
    const entryCells = [
      fmtPrice(m.entry),
      basePosStr,
      entryLiveCell,
      `R/R ${m.rr.toFixed(2)}`,
      entryStatus,
    ];
    const slCells = [
      fmtPrice(m.sl),
      basePosStr,
      makePnlCell(slLeftTxt),
      `-${m.slInR.toFixed(2)}R`,
      `-${Math.abs(m.slMovePct).toFixed(2)}%`,
    ];

    const s2Tag = pyr.s2.unlocked ? '✓2R已触' : '+2R加';
    const s3Tag = pyr.s3.unlocked ? '✓3R已触' : '+3R加';
    const s2Cells = [
      fmtPrice(pyr.s2.price),
      `+${fmtUsdtCompact(pyr.s2.addUsdt)}U`,
      makePnlCell(s2LeftTxt, s2RightVal),
      '+2.00R',
      `+${Math.abs(pyr.s2.movePct).toFixed(2)}%`,
    ];
    const s3Cells = [
      fmtPrice(pyr.s3.price),
      `+${fmtUsdtCompact(pyr.s3.addUsdt)}U`,
      makePnlCell(s3LeftTxt, s3RightVal),
      '+3.00R',
      `+${Math.abs(pyr.s3.movePct).toFixed(2)}%`,
    ];

    // Always measure across all possible tags & rows (including +2R/+3R & lock/push states)
    // so toggling 金字塔加仓线 / 锁定 / 推送 / 多空反转 NEVER shifts the bars horizontally.
    ctx.font = '700 11px -apple-system, BlinkMacSystemFont, sans-serif';
    const allTagCandidates = ['TP', 'SL', '+2R加', '+3R加', '✓2R已触', '✓3R已触'];
    let tagW = Math.max(58, ...allTagCandidates.map((t) => Math.ceil(ctx.measureText(t).width) + 14));
    ctx.font = '800 13px -apple-system, BlinkMacSystemFont, sans-serif';
    tagW = Math.max(
      tagW,
      Math.ceil(ctx.measureText('Long').width) + 16,
      Math.ceil(ctx.measureText('Short').width) + 16
    );

    ctx.font = '600 11px "SF Mono", Menlo, Consolas, monospace';
    const maxEntryStatus = `🔒 🔔 ${baseEntryTag}`;
    const measureEntryCells = [
      entryCells[0],
      entryCells[1],
      entryCells[2],
      entryCells[3],
      maxEntryStatus,
    ];
    const allRows = [tpCells, measureEntryCells, slCells, s2Cells, s3Cells];
    const colWidths = [0, 1, 2, 3, 4].map((colIdx) => {
      if (colIdx === 2 && canMeasureDualPnl) {
        ctx.font = '800 11.5px "SF Mono", Menlo, Consolas, monospace';
        const liveBadgeMinW = Math.ceil(ctx.measureText(livePnlTxt).width) + 22;
        ctx.font = '600 11px "SF Mono", Menlo, Consolas, monospace';
        return Math.max(pnlLeftW + pnlRightW, liveBadgeMinW);
      }
      let maxW = 0;
      for (const row of allRows) {
        const cVal = row[colIdx];
        const txt = cVal && typeof cVal === 'object' ? (cVal.left || '') : (cVal || '');
        const w = ctx.measureText(txt).width;
        if (w > maxW) maxW = w;
      }
      return Math.ceil(maxW) + (colIdx === 2 ? 22 : 14);
    });

    const totalBarW = tagW + colWidths.reduce((a, b) => a + b, 0) + 4;
    // Dynamic minimum width: 36px left clearance (handles/EMA tags) + bars + 16px right clearance before right drag handle
    const minBoxW = totalBarW + 52;
    state._lastToolMinBoxW = minBoxW;

    const x1 = idxToX(tool.startIdx, plotW);
    const x2 = idxToX(tool.endIdx, plotW);
    const leftX = Math.min(x1, x2);
    const boxW = Math.max(Math.max(x1, x2) - leftX, minBoxW);
    const rightX = leftX + boxW;
    const barX = rightX - 16 - totalBarW;
    const barRightX = barX + totalBarW;

    const yEntry = priceToY(tool.entry, plotH);
    const yTp = priceToY(tool.tp, plotH);
    const ySl = priceToY(tool.sl, plotH);

    // Okabe-Ito Colorblind-Safe & Low-Eye-Strain Palette (Ocean Blue TP vs Vermilion-Orange SL)
    // When placed behind candles ('behind'), soften fill alpha slightly so candlesticks & EMAs pop out ultra-crisp
    const behindMode = state.toolLayer === 'behind';
    const tpZoneFill = behindMode
      ? (isLight ? 'rgba(2, 132, 199, 0.09)' : 'rgba(14, 165, 233, 0.11)')
      : (isLight ? 'rgba(2, 132, 199, 0.13)' : 'rgba(14, 165, 233, 0.16)');
    const tpAccent = isLight ? '#0284c7' : '#38bdf8';
    const slAccent = m.isOverRisk
      ? (isLight ? '#dc2626' : '#f87171')
      : (isLight ? '#d55e00' : '#fb923c');

    // TP Region (Smooth Calm Ocean-Blue + Crisp 3px Left Accent Stripe)
    const tpTop = Math.min(yEntry, yTp);
    const tpH = Math.abs(yEntry - yTp);
    ctx.fillStyle = tpZoneFill;
    ctx.fillRect(leftX, tpTop, boxW, tpH);
    ctx.fillStyle = tpAccent;
    ctx.fillRect(leftX, tpTop, 3, tpH);

    // SL Region (Clean Solid Warm Vermilion-Orange — Zero Hatch Stripes!)
    const slTop = Math.min(yEntry, ySl);
    const slH = Math.abs(yEntry - ySl);
    ctx.fillStyle = behindMode
      ? (isLight ? 'rgba(213, 94, 0, 0.09)' : 'rgba(234, 88, 12, 0.11)')
      : (isLight ? 'rgba(213, 94, 0, 0.13)' : 'rgba(234, 88, 12, 0.16)');
    ctx.fillRect(leftX, slTop, boxW, slH);
    ctx.fillStyle = isLight ? '#d55e00' : '#fb923c';
    ctx.fillRect(leftX, slTop, 3, slH);

    // Over-risk clean layered crimson band & 5% Risk Limit Dashed Line
    if (state.showRiskLine && m.riskLimitPrice !== null) {
      const yRisk = priceToY(m.riskLimitPrice, plotH);

      if (m.isOverRisk) {
        drawDangerZoneFill(ctx, leftX, Math.min(yRisk, ySl), boxW, Math.abs(ySl - yRisk));
      }

      ctx.save();
      ctx.strokeStyle = m.isOverRisk ? (isLight ? '#dc2626' : '#f87171') : (isLight ? '#b45309' : '#f0b90b');
      ctx.lineWidth = 1.6;
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      ctx.moveTo(leftX, yRisk);
      ctx.lineTo(rightX, yRisk);
      ctx.stroke();
      ctx.restore();

      // Account Max Risk Limit Line (e.g. 5% = -50.00 U)
      const riskLabel = `${m.riskLimitPct}% 风险上限 (-${fmtUsdt(m.maxRiskUsdt)} U)`;
      const riskLabelY = Math.abs(yRisk - ySl) < 26 ? yRisk - 18 : yRisk;
      drawPill(
        ctx,
        leftX + 14,
        riskLabelY,
        riskLabel,
        m.isOverRisk
          ? (isLight ? 'rgba(254, 226, 226, 0.96)' : 'rgba(153, 27, 27, 0.94)')
          : (isLight ? 'rgba(254, 243, 199, 0.96)' : 'rgba(120, 88, 6, 0.94)'),
        m.isOverRisk
          ? (isLight ? '#991b1b' : '#fecaca')
          : (isLight ? '#92400e' : '#fef08a'),
        m.isOverRisk
          ? (isLight ? '#dc2626' : '#f87171')
          : (isLight ? '#d97706' : '#f0b90b')
      );
    }

    // Liquidation Line (Always shown when liquidation happens BEFORE SL — hard safety warning!)
    if ((state.showLiq || m.liqBeforeSl) && m.liqPrice !== null) {
      const yLiq = priceToY(m.liqPrice, plotH);
      if (yLiq >= 0 && yLiq <= plotH) {
        ctx.save();
        ctx.strokeStyle = m.liqBeforeSl
          ? (isLight ? '#dc2626' : '#f87171')
          : (isLight ? '#c2410c' : '#fb923c');
        ctx.lineWidth = m.liqBeforeSl ? 1.85 : 1.25;
        ctx.setLineDash(m.liqBeforeSl ? [5, 3] : [2, 3]);
        ctx.beginPath();
        ctx.moveTo(leftX, yLiq);
        ctx.lineTo(rightX, yLiq);
        ctx.stroke();
        ctx.restore();

        drawPill(
          ctx,
          leftX + 14,
          yLiq,
          m.liqBeforeSl
            ? `⚡ 先强平后止损 ${fmtPrice(m.liqPrice)}`
            : `⚡ 预估强平 ${fmtPrice(m.liqPrice)}`,
          m.liqBeforeSl
            ? '#dc2626'
            : (isLight ? 'rgba(255, 237, 213, 0.96)' : 'rgba(124, 45, 18, 0.90)'),
          m.liqBeforeSl
            ? '#ffffff'
            : (isLight ? '#9a3412' : '#fed7aa'),
          m.liqBeforeSl
            ? '#f87171'
            : (isLight ? '#ea580c' : '#fb923c')
        );
      }
    }

    // Entry / TP / SL Horizontal Lines (Crisp in Both Day & Night Modes)
    ctx.strokeStyle = isLight ? 'rgba(51, 65, 85, 0.78)' : 'rgba(226, 232, 240, 0.78)';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(leftX, yEntry);
    ctx.lineTo(rightX, yEntry);
    ctx.stroke();

    ctx.strokeStyle = tpAccent;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(leftX, yTp);
    ctx.lineTo(rightX, yTp);
    ctx.stroke();

    ctx.strokeStyle = slAccent;
    ctx.lineWidth = m.isOverRisk ? 2.1 : 1.6;
    ctx.beginPath();
    ctx.moveTo(leftX, ySl);
    ctx.lineTo(rightX, ySl);
    ctx.stroke();

    // Draw Pyramid Scaling-In Lines (+2R / +3R) + True-Price Merged Breakeven Lines!
    if (state.showRRuler) {
      // 1. Draw the 2 Merged Breakeven Lines at their EXACT true Y-axis prices (color-paired with +2R orange & +3R cyan!)
      const yBe2 = priceToY(pyr.s2.avgPrice, plotH);
      const yBe3 = priceToY(pyr.s3.avgPrice, plotH);
      const beTooClose = Math.abs(yBe3 - yBe2) < 23;
      const be2LabelY = beTooClose ? (yBe2 > yBe3 ? yBe2 + 8 : yBe2 - 8) : yBe2;
      const be3LabelY = beTooClose ? (yBe3 < yBe2 ? yBe3 - 8 : yBe3 + 8) : yBe3;

      const drawBreakevenLine = (exactY, labelY, tagText, price, lineColor, tagBg, bodyBg, bodyFg, border) => {
        if (exactY < 8 || exactY > plotH - 8) return;
        ctx.save();
        ctx.strokeStyle = lineColor;
        ctx.lineWidth = 1.25;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(leftX, exactY);
        ctx.lineTo(rightX, exactY);
        ctx.stroke();
        ctx.restore();

        // Right-aligned split pill sharing the exact right edge (barRightX) of all 5 main bars!
        if (Math.abs(labelY - yEntry) > 20 && Math.abs(labelY - yTp) > 20 && Math.abs(labelY - ySl) > 20) {
          drawSplitPill(
            ctx,
            barRightX,
            labelY,
            tagText,
            tagBg,
            '#ffffff',
            fmtPrice(price),
            bodyBg,
            bodyFg,
            border,
            leftX + 16
          );
        }
      };

      drawBreakevenLine(
        yBe2,
        be2LabelY,
        '2R保本',
        pyr.s2.avgPrice,
        isLight ? 'rgba(217, 119, 6, 0.78)' : 'rgba(245, 158, 11, 0.72)',
        '#b45309',
        isLight ? 'rgba(255, 251, 235, 0.96)' : 'rgba(69, 26, 3, 0.92)',
        isLight ? '#92400e' : '#fde047',
        isLight ? '#d97706' : 'rgba(245, 158, 11, 0.65)'
      );
      drawBreakevenLine(
        yBe3,
        be3LabelY,
        '3R保本',
        pyr.s3.avgPrice,
        isLight ? 'rgba(124, 58, 237, 0.75)' : 'rgba(168, 85, 247, 0.75)',
        '#6d28d9',
        isLight ? 'rgba(245, 243, 255, 0.96)' : 'rgba(46, 16, 101, 0.92)',
        isLight ? '#5b21b6' : '#e9d5ff',
        isLight ? '#7c3aed' : 'rgba(168, 85, 247, 0.68)'
      );

      // 2. Draw the +2R and +3R Add-Position Lines (Amber Gold & Royal Violet — distinct from Blue TP & Orange SL)
      const drawPyrTier = (tier, tag, lineColor, tagBg, mainBg, mainFg, border) => {
        const y = priceToY(tier.price, plotH);
        if (y < 10 || y > plotH - 10) return;
        ctx.save();
        ctx.strokeStyle = tier.unlocked ? tpAccent : lineColor;
        ctx.lineWidth = 1.5;
        ctx.setLineDash([7, 4]);
        ctx.beginPath();
        ctx.moveTo(leftX, y);
        ctx.lineTo(rightX, y);
        ctx.stroke();
        ctx.restore();

        if (Math.abs(y - yTp) > 25 && Math.abs(y - yEntry) > 25 && Math.abs(y - ySl) > 25) {
          const cells = tier === pyr.s2 ? s2Cells : s3Cells;
          drawAlignedBar(
            ctx,
            barX,
            y,
            tagW,
            colWidths,
            tag,
            tier.unlocked ? '#0284c7' : tagBg,
            '#ffffff',
            cells,
            tier.unlocked
              ? (isLight ? 'rgba(240, 249, 255, 0.97)' : 'rgba(12, 42, 68, 0.94)')
              : mainBg,
            tier.unlocked
              ? (isLight ? '#0c4a6e' : '#bae6fd')
              : mainFg,
            tier.unlocked ? tpAccent : border
          );
        }
      };

      drawPyrTier(
        pyr.s2,
        s2Tag,
        isLight ? '#d97706' : '#f59e0b',
        '#d97706',
        isLight ? 'rgba(255, 251, 235, 0.97)' : 'rgba(69, 34, 6, 0.94)',
        isLight ? '#78350f' : '#fef3c7',
        isLight ? '#d97706' : 'rgba(245, 158, 11, 0.6)'
      );
      drawPyrTier(
        pyr.s3,
        s3Tag,
        isLight ? '#7c3aed' : '#a855f7',
        '#7c3aed',
        isLight ? 'rgba(245, 243, 255, 0.97)' : 'rgba(46, 16, 101, 0.94)',
        isLight ? '#4c1d95' : '#ede9fe',
        isLight ? '#7c3aed' : 'rgba(168, 85, 247, 0.62)'
      );
    }

    // TP Bar (High-Contrast Ocean Blue — Day & Night)
    drawAlignedBar(
      ctx,
      barX,
      yTp,
      tagW,
      colWidths,
      'TP',
      isLight ? '#0369a1' : '#0284c7',
      '#ffffff',
      tpCells,
      isLight ? 'rgba(240, 249, 255, 0.97)' : 'rgba(10, 32, 52, 0.95)',
      isLight ? '#0c4a6e' : '#e0f2fe',
      isLight ? '#0284c7' : 'rgba(56, 189, 248, 0.65)'
    );

    // Entry Bar (Clean High-Contrast Slate — Prominent 13px Long/Short Tag)
    drawAlignedBar(
      ctx,
      barX,
      yEntry,
      tagW,
      colWidths,
      sideLabel,
      isLight ? '#334155' : '#475569',
      '#ffffff',
      entryCells,
      isLight ? 'rgba(248, 250, 252, 0.97)' : 'rgba(24, 31, 44, 0.96)',
      isLight ? '#0f172a' : '#f1f5f9',
      isLight ? '#64748b' : 'rgba(148, 163, 184, 0.48)',
      13
    );

    // SL Bar (High-Contrast Vermilion Orange / Crimson Over-Risk or Liq-Before-SL — Day & Night)
    const slDanger = Boolean(m.isOverRisk || m.liqBeforeSl);
    drawAlignedBar(
      ctx,
      barX,
      ySl,
      tagW,
      colWidths,
      'SL',
      slDanger ? '#dc2626' : (isLight ? '#c2410c' : '#d55e00'),
      '#ffffff',
      slCells,
      slDanger
        ? (isLight ? 'rgba(254, 242, 242, 0.97)' : 'rgba(92, 16, 26, 0.96)')
        : (isLight ? 'rgba(255, 247, 237, 0.97)' : 'rgba(54, 22, 8, 0.95)'),
      slDanger
        ? (isLight ? '#991b1b' : '#fecaca')
        : (isLight ? '#7c2d12' : '#ffedd5'),
      slDanger
        ? (isLight ? '#dc2626' : '#f87171')
        : (isLight ? '#d55e00' : 'rgba(251, 146, 60, 0.65)')
    );

    if (slDanger) {
      const overRiskPct = Math.max(0, m.slAccPct - m.riskLimitPct);
      const warnText = m.liqBeforeSl && m.isOverRisk
        ? `⚡ 先强平后止损 · 超限 -${overRiskPct.toFixed(2)}% (-${fmtUsdt(m.overRiskUsdt)} U)`
        : m.liqBeforeSl
          ? `⚡ 先强平后止损 (强平 ${fmtPrice(m.liqPrice)})`
          : `⚠️ 超限 -${overRiskPct.toFixed(2)}% (-${fmtUsdt(m.overRiskUsdt)} U)`;
      ctx.font = '600 11px "SF Mono", Menlo, Consolas, monospace';
      const warnTextW = ctx.measureText(warnText).width + 16;
      const canSitLeft = barX - leftX > warnTextW + 20;
      const outY = tool.side === 'short' ? ySl - 22 : ySl + 22;
      drawPill(
        ctx,
        canSitLeft ? barX - 8 : leftX + 14,
        canSitLeft ? ySl : outY,
        warnText,
        '#dc2626',
        '#ffffff',
        '#f87171',
        canSitLeft ? 'right' : 'left'
      );
    }

    if (!tool.locked) {
      const activeHandle = state.drag ? state.drag.type : null;
      drawHandle(ctx, leftX, yTp, activeHandle === 'tp');
      drawHandle(ctx, leftX, yEntry, activeHandle === 'entry');
      drawHandle(ctx, leftX, ySl, activeHandle === 'sl');
      drawHandle(ctx, rightX, yEntry, activeHandle === 'right');
    }
  }

  // ---------------- Hit Testing ----------------
  function hitTestHLine(my, plotH) {
    for (let i = state.hlines.length - 1; i >= 0; i--) {
      if (Math.abs(my - priceToY(state.hlines[i].price, plotH)) <= 6) {
        return state.hlines[i];
      }
    }
    return null;
  }

  function hitTestAlert(my, plotH) {
    const list = getActiveSymbolAlerts();
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].triggered) continue;
      if (Math.abs(my - priceToY(list[i].price, plotH)) <= 7) {
        return list[i];
      }
    }
    return null;
  }

  function hitTestToolRaw(mx, my) {
    if (!state.tool || !isToolVisibleInCurrentInterval()) return null;
    const { plotW, plotH } = getChartDims();
    const x1 = idxToX(state.tool.startIdx, plotW);
    const x2 = idxToX(state.tool.endIdx, plotW);
    const leftX = Math.min(x1, x2);
    const rightX = Math.max(Math.max(x1, x2), leftX + (state._lastToolMinBoxW || 40));
    const yEntry = priceToY(state.tool.entry, plotH);
    const yTp = priceToY(state.tool.tp, plotH);
    const ySl = priceToY(state.tool.sl, plotH);

    const near = (x, y, r = 12) => Math.hypot(mx - x, my - y) <= r;

    // Check Shot 2 handles first (positioned on rightX so they never collide with Shot 1 handles!)
    if (state.tool.shot2 && state.tool.shot2.enabled) {
      const yBe = priceToY(state.tool.shot2.bePrice, plotH);
      const yE2 = priceToY(state.tool.shot2.entry2, plotH);
      const ySl2 = priceToY(state.tool.shot2.sl2, plotH);
      if (near(rightX, yE2, 13)) return 's2_entry';
      if (near(rightX, ySl2, 13)) return 's2_sl';
      if (near(rightX, yBe, 13)) return 's2_be';
      if (mx >= leftX + (rightX - leftX) * 0.45 && mx <= rightX) {
        if (Math.abs(my - yE2) <= 7) return 's2_entry';
        if (Math.abs(my - ySl2) <= 7) return 's2_sl';
      }
      if (mx >= leftX && mx <= rightX && Math.abs(my - yBe) <= 7) return 's2_be';
    }

    if (near(leftX, yTp)) return 'tp';
    if (near(leftX, ySl)) return 'sl';
    if (near(leftX, yEntry)) return 'entry';
    if (near(rightX, yEntry)) return 'right';

    if (mx >= leftX && mx <= rightX) {
      if (Math.abs(my - yTp) <= 8) return 'tp';
      if (Math.abs(my - ySl) <= 8) return 'sl';
      if (Math.abs(my - yEntry) <= 8) return 'entry';
      const minY = Math.min(yTp, ySl, yEntry);
      const maxY = Math.max(yTp, ySl, yEntry);
      if (my >= minY && my <= maxY) return 'move';
    }
    return null;
  }

  function hitTestTool(mx, my) {
    if (!state.tool || state.tool.locked || !isToolVisibleInCurrentInterval()) return null;
    return hitTestToolRaw(mx, my);
  }

  // ---------------- Mouse & Wheel Interactions ----------------
  function getMousePos(e) {
    const rect = canvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  canvas.addEventListener('mousedown', (e) => {
    closeToolCtxMenu();
    if (e.button === 2) return; // handled by contextmenu
    const { x, y } = getMousePos(e);
    const { plotW, plotH, totalPlotH, subPanes } = getChartDims();

    // Clicking on OBV / RSI sub-pane top-left label is handled on click (don't start pan drag)
    for (const pane of subPanes) {
      if (y >= pane.top && y <= pane.top + 22 && x >= 6 && x <= 260) {
        return;
      }
    }

    // Right price axis: vertical zoom (disables Auto cleanly)
    if (x > plotW && y < plotH) {
      state.autoScaleY = false;
      el.autoScaleBtn.classList.remove('active');
      state.drag = {
        type: 'yscale',
        startY: y,
        origTMin: state.tMin,
        origTMax: state.tMax,
      };
      return;
    }

    // Bottom time axis: horizontal time zoom
    if (y >= totalPlotH && x <= plotW) {
      state.drag = {
        type: 'xscale',
        startX: x,
        origSpacing: state.barSpacing,
        origScrollRightIdx: state.scrollRightIdx,
      };
      return;
    }

    // If an unlocked measurement is following the mouse, ANY click immediately locks & releases it!
    if (state.measureBox && !state.measureBox.locked) {
      const clampedY = Math.min(plotH, Math.max(0, y));
      state.measureBox.idx2 = xToIdx(x, plotW);
      state.measureBox.p2 = Math.max(MIN_LOG_PRICE, snapPriceWithMagnet(yToPrice(clampedY, plotH), x, plotW, plotH));
      state.measureBox.locked = true;
      state.drag = null;
      setDrawMode('pointer');
      render();
      return;
    }

    // TradingView-style instant measure: Shift + Click/Drag anytime, OR Ruler tool ('measure', shortcut M)
    if ((e.shiftKey || state.drawMode === 'measure') && y <= plotH) {
      const idx = xToIdx(x, plotW);
      const price = Math.max(MIN_LOG_PRICE, snapPriceWithMagnet(yToPrice(y, plotH), x, plotW, plotH));
      state.measureBox = { idx1: idx, p1: price, idx2: idx, p2: price, locked: false };
      state.drag = { type: 'measure', startX: x, startY: y };
      render();
      return;
    }

    // Range High/Low auto-scanner mode (supports both drag-release & click-click!)
    if (state.drawMode === 'rangehl' && y <= plotH) {
      const idx = xToIdx(x, plotW);
      if (!state.pendingDraw) {
        const nextRange = {
          id: Date.now() + Math.random(),
          type: 'rangehl',
          anchorIdx: idx,
          idx1: idx,
          idx2: idx,
          p1: 0,
          p2: 0,
          highIdx: idx,
          lowIdx: idx,
        };
        if (applyRangeHighLowToDrawing(nextRange, idx, idx)) {
          state.pendingDraw = nextRange;
          state.drag = { type: 'rangehl_create', startX: x, startY: y };
        }
      } else {
        applyRangeHighLowToDrawing(state.pendingDraw, state.pendingDraw.anchorIdx, idx);
        const finalized = { ...state.pendingDraw };
        delete finalized.anchorIdx;
        state.drawings.push(finalized);
        state.pendingDraw = null;
        state.drag = null;
        setDrawMode('pointer');
        syncRangeHlBtnUI();
        saveCurrentSymbolProfile(false);
        const amp = finalized.p2 > 0 ? (((finalized.p1 - finalized.p2) / finalized.p2) * 100).toFixed(2) : '0.00';
        showToast(`已标出区间高低：高 ${fmtPrice(finalized.p1)} / 低 ${fmtPrice(finalized.p2)}（振幅 ${amp}%）· 拖动左右边可重算，右键可删`);
      }
      render();
      return;
    }

    // 2-Point TradingView Drawing Modes (Trendline / Fib / Rect)
    if (['trendline', 'fib', 'rect'].includes(state.drawMode) && y <= plotH) {
      const idx = xToIdx(x, plotW);
      const price = Math.max(MIN_LOG_PRICE, snapPriceWithMagnet(yToPrice(y, plotH), x, plotW, plotH));
      if (!state.pendingDraw) {
        state.pendingDraw = {
          id: Date.now() + Math.random(),
          type: state.drawMode,
          idx1: idx,
          p1: price,
          idx2: idx,
          p2: price,
        };
      } else {
        state.pendingDraw.idx2 = idx;
        state.pendingDraw.p2 = price;
        state.drawings.push(state.pendingDraw);
        state.pendingDraw = null;
        setDrawMode('pointer');
        saveCurrentSymbolProfile(false);
        showToast('画线已固定（拖动端点可调整，右键可删除）');
      }
      render();
      return;
    }

    // Text Note Placement Mode
    if (state.drawMode === 'text' && y <= plotH) {
      const idx = xToIdx(x, plotW);
      const price = Math.max(MIN_LOG_PRICE, snapPriceWithMagnet(yToPrice(y, plotH), x, plotW, plotH));
      setDrawMode('pointer');
      const note = window.prompt('输入图表文字标注（如：假突破 / 日线支撑）：', '');
      if (note && note.trim()) {
        state.drawings.push({
          id: Date.now() + Math.random(),
          type: 'text',
          idx,
          price,
          text: note.trim().slice(0, 48),
        });
        saveCurrentSymbolProfile(false);
        render();
      }
      return;
    }

    // Dismiss frozen measure box when clicking in pointer mode
    if (state.measureBox && state.measureBox.locked && state.drawMode === 'pointer') {
      state.measureBox = null;
      render();
    }

    // H-Line placement mode (main chart only)
    if (state.drawMode === 'hline' && y <= plotH) {
      const price = snapPriceWithMagnet(yToPrice(y, plotH), x, plotW, plotH);
      state.hlines.push({ id: Date.now() + Math.random(), price });
      setDrawMode('pointer');
      saveCurrentSymbolProfile(false);
      showToast(`已添加水平价位线 ${fmtPrice(price)}（右键价位线可删除）`);
      render();
      return;
    }

    // Price Alert placement mode (main chart only)
    if (state.drawMode === 'alert' && y <= plotH) {
      const price = snapPriceWithMagnet(yToPrice(y, plotH), x, plotW, plotH);
      addPriceAlert(price);
      setDrawMode('pointer');
      return;
    }

    if (y <= plotH) {
      const hitDraw = hitTestDrawing(x, y, plotW, plotH);
      if (hitDraw) {
        state.drag = {
          type: 'drawing',
          drawing: hitDraw.drawing,
          part: hitDraw.part,
          startX: x,
          startY: y,
          orig: { ...hitDraw.drawing },
        };
        return;
      }

      const hit = hitTestTool(x, y);
      if (hit && state.tool) {
        state.drag = {
          type: hit,
          startX: x,
          startY: y,
          origTool: {
            ...state.tool,
            shot2: state.tool.shot2 ? { ...state.tool.shot2 } : null,
          },
          clampedNotified: false,
        };
        return;
      }

      const al = hitTestAlert(y, plotH);
      if (al) {
        state.drag = { type: 'alert', alertObj: al };
        return;
      }

      const hl = hitTestHLine(y, plotH);
      if (hl) {
        state.drag = { type: 'hline', line: hl };
        return;
      }
    }

    // Pan chart (horizontal if Auto ON, full 2D if Auto OFF)
    state.drag = {
      type: 'pan',
      startX: x,
      startY: y,
      origScrollRightIdx: state.scrollRightIdx,
      origTMin: state.tMin,
      origTMax: state.tMax,
    };
  });

  canvas.addEventListener('click', (e) => {
    const { x, y } = getMousePos(e);
    const { subPanes } = getChartDims();
    for (const pane of subPanes) {
      if (y >= pane.top && y <= pane.top + 22 && x >= 6 && x <= 260) {
        e.stopPropagation();
        openParamPopover(pane.id);
        return;
      }
    }
  });

  function formatCandleDetailTime(ms) {
    const dt = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    if (state.interval === '1M') {
      return `${dt.getFullYear()}/${pad(dt.getMonth() + 1)}`;
    }
    if (state.interval === '1d' || state.interval === '3d' || state.interval === '1w') {
      return `${dt.getFullYear()}/${pad(dt.getMonth() + 1)}/${pad(dt.getDate())}`;
    }
    return `${pad(dt.getMonth() + 1)}/${pad(dt.getDate())} ${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
  }

  function closeCandleDetailCard() {
    if (state.inspectedBarIdx < 0 && (!el.candleDetailCard || el.candleDetailCard.classList.contains('hidden'))) return;
    state.inspectedBarIdx = -1;
    state.inspectedClickY = -1;
    if (el.candleDetailCard) el.candleDetailCard.classList.add('hidden');
  }

  function updateCandleDetailCard(reposition = false) {
    if (!el.candleDetailCard) return;
    const idx = state.inspectedBarIdx;
    if (idx < 0 || idx >= state.candles.length) {
      closeCandleDetailCard();
      return;
    }
    const bar = state.candles[idx];
    const latest = state.candles[state.candles.length - 1];
    const chgAmt = bar.close - bar.open;
    const chgPct = bar.open > 0 ? (chgAmt / bar.open) * 100 : 0;
    const ampPct = bar.open > 0 ? ((bar.high - bar.low) / bar.open) * 100 : 0;
    const toNowPct = latest && bar.close > 0 ? ((latest.close - bar.close) / bar.close) * 100 : 0;

    if (el.cdcTime) el.cdcTime.textContent = formatCandleDetailTime(bar.time);
    if (el.cdcOpen) el.cdcOpen.textContent = fmtPrice(bar.open);
    if (el.cdcHigh) el.cdcHigh.textContent = fmtPrice(bar.high);
    if (el.cdcLow) el.cdcLow.textContent = fmtPrice(bar.low);
    if (el.cdcClose) el.cdcClose.textContent = fmtPrice(bar.close);
    if (el.cdcChgAmt) {
      el.cdcChgAmt.textContent = `${chgAmt >= 0 ? '+' : '-'}${fmtPrice(Math.abs(chgAmt))}`;
      el.cdcChgAmt.className = `cdc-val ${chgAmt >= 0 ? 'up' : 'down'}`;
    }
    if (el.cdcChgPct) {
      el.cdcChgPct.textContent = `${chgPct >= 0 ? '+' : ''}${chgPct.toFixed(2)}%`;
      el.cdcChgPct.className = `cdc-val ${chgPct >= 0 ? 'up' : 'down'}`;
    }
    if (el.cdcAmp) el.cdcAmp.textContent = `${ampPct.toFixed(2)}%`;
    if (el.cdcToNow) {
      el.cdcToNow.textContent = `${toNowPct >= 0 ? '+' : ''}${toNowPct.toFixed(2)}%`;
      el.cdcToNow.className = `cdc-val ${toNowPct >= 0 ? 'up' : 'down'}`;
    }
    if (el.cdcVol) el.cdcVol.textContent = fmtCompact(bar.volume);

    el.candleDetailCard.classList.remove('hidden');

    if (reposition) {
      const { plotW, plotH } = getChartDims();
      const cardW = el.candleDetailCard.offsetWidth || 208;
      const cardH = el.candleDetailCard.offsetHeight || 256;
      const cx = idxToX(idx, plotW);
      let left = cx > plotW * 0.52 ? cx - cardW - 18 : cx + 18;
      left = Math.max(12, Math.min(plotW - cardW - 12, left));
      const anchorY = state.inspectedClickY >= 0
        ? state.inspectedClickY - cardH * 0.38
        : priceToY((bar.high + bar.low) / 2, plotH) - cardH * 0.5;
      const top = Math.max(48, Math.min(plotH - cardH - 12, anchorY));
      el.candleDetailCard.style.left = `${Math.round(left)}px`;
      el.candleDetailCard.style.top = `${Math.round(top)}px`;
    }
  }

  canvas.addEventListener('contextmenu', (e) => {
    closeCandleDetailCard();
    if (state.measureBox || state.pendingDraw) {
      e.preventDefault();
      state.measureBox = null;
      state.pendingDraw = null;
      state.drag = null;
      setDrawMode('pointer');
      render();
      return;
    }
    const { x, y } = getMousePos(e);
    const { plotW, plotH } = getChartDims();
    const hitDraw = hitTestDrawing(x, y, plotW, plotH);
    if (hitDraw) {
      e.preventDefault();
      state.drawings = state.drawings.filter((item) => item.id !== hitDraw.drawing.id);
      syncRangeHlBtnUI();
      saveCurrentSymbolProfile(false);
      showToast(hitDraw.drawing.type === 'rangehl' ? '已删除该区间高低点' : '已删除该画线');
      render();
      return;
    }
    const al = hitTestAlert(y, plotH);
    if (al) {
      e.preventDefault();
      state.alerts = state.alerts.filter((item) => item.id !== al.id);
      persistPrefs();
      syncAlertsToVps();
      updateAlertBadge();
      showToast('已删除该到价预警线');
      render();
      return;
    }
    const hl = hitTestHLine(y, plotH);
    if (hl) {
      e.preventDefault();
      state.hlines = state.hlines.filter((item) => item.id !== hl.id);
      saveCurrentSymbolProfile(false);
      showToast('已删除该水平价位线');
      render();
      return;
    }
    if (hitTestToolRaw(x, y)) {
      e.preventDefault();
      openToolCtxMenu(x, y);
    }
  });

  window.addEventListener('mousemove', (e) => {
    const { x, y } = getMousePos(e);
    const { w, h, plotW, plotH, totalPlotH, subPanes } = getChartDims();

    if (!state.drag) {
      const inside = x >= 0 && x <= w && y >= 0 && y <= h;
      if (!inside) {
        if (state.mouseX >= 0 || state.mouseY >= 0 || state.hoverBarIdx !== -1) {
          state.mouseX = -1;
          state.mouseY = -1;
          if (state.hoverBarIdx !== -1) {
            state.hoverBarIdx = -1;
            if (state.candles.length) updateOhlcBar(state.candles.length - 1);
          }
          scheduleRender();
        }
        return;
      }
      state.mouseX = x;
      state.mouseY = y;

      // Live preview for 2-point TradingView drawings & measure ruler
      if (state.pendingDraw && y <= plotH) {
        if (state.pendingDraw.type === 'rangehl') {
          applyRangeHighLowToDrawing(state.pendingDraw, state.pendingDraw.anchorIdx, xToIdx(x, plotW));
        } else {
          state.pendingDraw.idx2 = xToIdx(x, plotW);
          state.pendingDraw.p2 = Math.max(MIN_LOG_PRICE, snapPriceWithMagnet(yToPrice(y, plotH), x, plotW, plotH));
        }
      }
      if (state.measureBox && !state.measureBox.locked && y <= plotH) {
        state.measureBox.idx2 = xToIdx(x, plotW);
        state.measureBox.p2 = Math.max(MIN_LOG_PRICE, snapPriceWithMagnet(yToPrice(y, plotH), x, plotW, plotH));
      }

      const overSubTitle = subPanes.some((p) => y >= p.top && y <= p.top + 22 && x >= 6 && x <= 260);
      if (overSubTitle) {
        canvas.style.cursor = 'pointer';
      } else if (x > plotW && y < plotH) {
        canvas.style.cursor = 'ns-resize';
      } else if (y >= totalPlotH && x <= plotW) {
        canvas.style.cursor = 'ew-resize';
      } else if (state.drawMode !== 'pointer' && y <= plotH) {
        canvas.style.cursor = 'crosshair';
      } else if (y <= plotH) {
        const hitDraw = hitTestDrawing(x, y, plotW, plotH);
        const hit = hitTestTool(x, y);
        if (hitDraw) {
          canvas.style.cursor =
            hitDraw.part === 'left' || hitDraw.part === 'right'
              ? 'ew-resize'
              : hitDraw.part === 'move'
                ? 'grab'
                : 'pointer';
        }
        else if (['tp', 'sl', 'entry', 's2_be', 's2_entry', 's2_sl'].includes(hit)) canvas.style.cursor = 'ns-resize';
        else if (hit === 'right') canvas.style.cursor = 'ew-resize';
        else if (hit === 'move') canvas.style.cursor = 'grab';
        else if (hitTestHLine(y, plotH)) canvas.style.cursor = 'ns-resize';
        else canvas.style.cursor = 'crosshair';
      } else {
        canvas.style.cursor = 'crosshair';
      }

      const barIdx = Math.round(xToIdx(x, plotW));
      const nextHoverIdx = (barIdx >= 0 && barIdx < state.candles.length) ? barIdx : -1;
      if (nextHoverIdx !== state.hoverBarIdx) {
        state.hoverBarIdx = nextHoverIdx;
        if (state.candles.length) {
          updateOhlcBar(nextHoverIdx >= 0 ? nextHoverIdx : state.candles.length - 1);
        }
      }
      scheduleRender();
      return;
    }

    state.mouseX = x;
    state.mouseY = y;
    const d = state.drag;

    if (d.type === 'rangehl_create' && state.pendingDraw) {
      applyRangeHighLowToDrawing(state.pendingDraw, state.pendingDraw.anchorIdx, xToIdx(x, plotW));
      scheduleRender();
      return;
    }

    if (d.type === 'measure' && state.measureBox) {
      state.measureBox.idx2 = xToIdx(x, plotW);
      state.measureBox.p2 = Math.max(MIN_LOG_PRICE, snapPriceWithMagnet(yToPrice(Math.min(plotH, Math.max(0, y)), plotH), x, plotW, plotH));
      scheduleRender();
      return;
    }

    if (d.type === 'pan') {
      const dx = x - d.startX;
      if (Math.hypot(dx, y - d.startY) > 4) {
        closeCandleDetailCard();
      }
      state.scrollRightIdx = d.origScrollRightIdx - dx / state.barSpacing;
      if (!state.autoScaleY) {
        const dy = y - d.startY;
        const tPerPx = (d.origTMax - d.origTMin) / plotH;
        state.tMin = d.origTMin + dy * tPerPx;
        state.tMax = d.origTMax + dy * tPerPx;
      }
      maybeLoadOlderHistory();
      scheduleRender();
      return;
    }

    if (d.type === 'yscale') {
      const dy = y - d.startY;
      const factor = Math.exp(dy * 0.006);
      const mid = (d.origTMax + d.origTMin) / 2;
      const half = Math.max(1e-9, ((d.origTMax - d.origTMin) / 2) * factor);
      state.tMin = state.scaleMode === 'log' ? mid - half : Math.max(0, mid - half);
      state.tMax = mid + half;
      scheduleRender();
      return;
    }

    if (d.type === 'xscale') {
      const dx = x - d.startX;
      const factor = Math.exp(dx * 0.005);
      state.barSpacing = Math.max(0.35, Math.min(60, d.origSpacing * factor));
      scheduleRender();
      return;
    }

    if (d.type === 'drawing') {
      const dr = d.drawing;
      if (dr.type === 'rangehl') {
        if (d.part === 'left') {
          applyRangeHighLowToDrawing(dr, xToIdx(x, plotW), d.orig.idx2);
        } else if (d.part === 'right') {
          applyRangeHighLowToDrawing(dr, d.orig.idx1, xToIdx(x, plotW));
        } else if (d.part === 'move') {
          const dxBars = Math.round((x - d.startX) / Math.max(1, state.barSpacing));
          applyRangeHighLowToDrawing(dr, d.orig.idx1 + dxBars, d.orig.idx2 + dxBars);
        }
      } else if (dr.type === 'text') {
        dr.idx = xToIdx(x, plotW);
        dr.price = Math.max(MIN_LOG_PRICE, snapPriceWithMagnet(yToPrice(y, plotH), x, plotW, plotH));
      } else if (d.part === 'p1') {
        dr.idx1 = xToIdx(x, plotW);
        dr.p1 = Math.max(MIN_LOG_PRICE, snapPriceWithMagnet(yToPrice(y, plotH), x, plotW, plotH));
      } else if (d.part === 'p2') {
        dr.idx2 = xToIdx(x, plotW);
        dr.p2 = Math.max(MIN_LOG_PRICE, snapPriceWithMagnet(yToPrice(y, plotH), x, plotW, plotH));
      } else if (d.part === 'move') {
        const dxBars = (x - d.startX) / state.barSpacing;
        dr.idx1 = d.orig.idx1 + dxBars;
        dr.idx2 = d.orig.idx2 + dxBars;
        if (state.scaleMode === 'log') {
          const ratio = yToPrice(y, plotH) / Math.max(MIN_LOG_PRICE, yToPrice(d.startY, plotH));
          dr.p1 = Math.max(MIN_LOG_PRICE, d.orig.p1 * ratio);
          dr.p2 = Math.max(MIN_LOG_PRICE, d.orig.p2 * ratio);
        } else {
          const dyPrice = yToPrice(y, plotH) - yToPrice(d.startY, plotH);
          dr.p1 = Math.max(MIN_LOG_PRICE, d.orig.p1 + dyPrice);
          dr.p2 = Math.max(MIN_LOG_PRICE, d.orig.p2 + dyPrice);
        }
      }
      scheduleRender();
      return;
    }

    if (d.type === 'hline') {
      d.line.price = Math.max(MIN_LOG_PRICE, snapPriceWithMagnet(yToPrice(y, plotH), x, plotW, plotH));
      scheduleRender();
      return;
    }

    if (d.type === 'alert') {
      const nextP = Math.max(MIN_LOG_PRICE, snapPriceWithMagnet(yToPrice(y, plotH), x, plotW, plotH));
      const curLast = state.candles.length ? state.candles[state.candles.length - 1].close : nextP;
      d.alertObj.price = nextP;
      d.alertObj.dir = nextP >= curLast ? 'above' : 'below';
      d.alertObj.triggered = false;
      persistPrefs();
      syncAlertsToVps();
      scheduleRender();
      return;
    }

    if (state.tool) {
      const t = state.tool;
      const minGap = Math.max(1e-8, t.entry * 0.0005);
      const curPrice = Math.max(MIN_LOG_PRICE, snapPriceWithMagnet(yToPrice(y, plotH), x, plotW, plotH));

      if (d.type === 'tp') {
        t.tp = t.side === 'long' ? Math.max(t.entry + minGap, curPrice) : Math.min(t.entry - minGap, curPrice);
      } else if (d.type === 'sl') {
        let nextSl = t.side === 'long' ? Math.min(t.entry - minGap, curPrice) : Math.max(t.entry + minGap, curPrice);
        if (state.calcMode === 'fixed_position' && state.exceedMode === 'clamp') {
          const clamped = clampSlToRiskLimit(t.side, t.entry, nextSl);
          if (clamped !== nextSl && !d.clampedNotified) {
            showToast(`🛑 已硬卡在 ${state.riskLimitPct}% 风控红线，无法继续拉大止损`, true);
            d.clampedNotified = true;
          }
          nextSl = clamped;
        }
        t.sl = nextSl;
      } else if (d.type === 'entry') {
        const lowBound = t.side === 'long' ? t.sl + minGap : t.tp + minGap;
        const highBound = t.side === 'long' ? t.tp - minGap : t.sl - minGap;
        t.entry = Math.min(highBound, Math.max(lowBound, curPrice));
      } else if (d.type === 's2_be' && t.shot2) {
        t.shot2.bePrice = t.side === 'long' ? Math.max(t.sl, Math.min(t.tp, curPrice)) : Math.min(t.sl, Math.max(t.tp, curPrice));
      } else if (d.type === 's2_entry' && t.shot2) {
        t.shot2.entry2 =
          t.side === 'long'
            ? Math.max(t.shot2.sl2 + minGap, Math.min(t.tp - minGap, curPrice))
            : Math.min(t.shot2.sl2 - minGap, Math.max(t.tp + minGap, curPrice));
      } else if (d.type === 's2_sl' && t.shot2) {
        t.shot2.sl2 =
          t.side === 'long'
            ? Math.min(t.shot2.entry2 - minGap, Math.max(t.sl, curPrice))
            : Math.max(t.shot2.entry2 + minGap, Math.min(t.sl, curPrice));
      } else if (d.type === 'right') {
        const minBars = Math.max(6, (state._lastToolMinBoxW || 360) / Math.max(2, state.barSpacing));
        t.endIdx = Math.max(t.startIdx + minBars, xToIdx(x, plotW));
      } else if (d.type === 'move') {
        const dxBars = (x - d.startX) / state.barSpacing;
        t.startIdx = d.origTool.startIdx + dxBars;
        t.endIdx = d.origTool.endIdx + dxBars;
        if (state.scaleMode === 'log') {
          const ratio = yToPrice(y, plotH) / Math.max(MIN_LOG_PRICE, yToPrice(d.startY, plotH));
          t.entry = d.origTool.entry * ratio;
          t.tp = d.origTool.tp * ratio;
          t.sl = d.origTool.sl * ratio;
          if (t.shot2 && d.origTool.shot2) {
            t.shot2.bePrice = d.origTool.shot2.bePrice * ratio;
            t.shot2.entry2 = d.origTool.shot2.entry2 * ratio;
            t.shot2.sl2 = d.origTool.shot2.sl2 * ratio;
          }
        } else {
          const dyPrice = yToPrice(y, plotH) - yToPrice(d.startY, plotH);
          const minShift = -Math.min(d.origTool.entry, d.origTool.tp, d.origTool.sl) + 1e-7;
          const shift = Math.max(minShift, dyPrice);
          t.entry = d.origTool.entry + shift;
          t.tp = d.origTool.tp + shift;
          t.sl = d.origTool.sl + shift;
          if (t.shot2 && d.origTool.shot2) {
            t.shot2.bePrice = Math.max(MIN_LOG_PRICE, d.origTool.shot2.bePrice + shift);
            t.shot2.entry2 = Math.max(MIN_LOG_PRICE, d.origTool.shot2.entry2 + shift);
            t.shot2.sl2 = Math.max(MIN_LOG_PRICE, d.origTool.shot2.sl2 + shift);
          }
        }
      }

      updatePanelUI();
      scheduleRender();
    }
  });

  window.addEventListener('mouseup', (e) => {
    if (state.drag && state.drag.type === 'rangehl_create' && state.pendingDraw) {
      const { x } = getMousePos(e);
      const { plotW } = getChartDims();
      const dx = Math.abs(x - state.drag.startX);
      if (dx >= 8) {
        applyRangeHighLowToDrawing(state.pendingDraw, state.pendingDraw.anchorIdx, xToIdx(x, plotW));
        const finalized = { ...state.pendingDraw };
        delete finalized.anchorIdx;
        state.drawings.push(finalized);
        state.pendingDraw = null;
        state.drag = null;
        setDrawMode('pointer');
        syncRangeHlBtnUI();
        saveCurrentSymbolProfile(false);
        const amp = finalized.p2 > 0 ? (((finalized.p1 - finalized.p2) / finalized.p2) * 100).toFixed(2) : '0.00';
        showToast(`已标出区间高低：高 ${fmtPrice(finalized.p1)} / 低 ${fmtPrice(finalized.p2)}（振幅 ${amp}%）· 拖动左右边可重算，右键可删`);
      } else {
        state.drag = null;
      }
      render();
      return;
    }
    if (state.drag && state.drag.type === 'measure' && state.measureBox) {
      const { x, y } = getMousePos(e);
      const dist = Math.hypot(x - state.drag.startX, y - state.drag.startY);
      if (dist >= 8) {
        state.measureBox.locked = true;
        setDrawMode('pointer');
      }
      state.drag = null;
      render();
      return;
    }
    if (state.drag && (state.drag.type === 'pan' || state.drag.type === 'move')) {
      const { x, y } = getMousePos(e);
      const dist = Math.hypot(x - state.drag.startX, y - state.drag.startY);
      if (dist <= 4 && state.drawMode === 'pointer') {
        const { plotW, plotH } = getChartDims();
        if (x >= 0 && x < plotW && y >= 0 && y < plotH && state.candles.length) {
          const idx = Math.round(xToIdx(x, plotW));
          if (idx >= 0 && idx < state.candles.length) {
            if (state.inspectedBarIdx === idx) {
              closeCandleDetailCard();
            } else {
              state.inspectedBarIdx = idx;
              state.inspectedClickY = y;
              updateCandleDetailCard(true);
            }
          } else {
            closeCandleDetailCard();
          }
        } else {
          closeCandleDetailCard();
        }
        state.drag = null;
        render();
        return;
      }
    }
    if (
      state.drag &&
      ['tp', 'sl', 'entry', 'move', 'right', 'hline', 'drawing', 's2_be', 's2_entry', 's2_sl'].includes(state.drag.type)
    ) {
      saveCurrentSymbolProfile(true);
    }
    state.drag = null;
  });

  canvas.addEventListener('mouseleave', () => {
    state.mouseX = -1;
    state.mouseY = -1;
    if (!state.drag) render();
  });

  // Smooth Wheel / Trackpad Zoom (supports Shift+Wheel horizontal pan & normal smooth zoom)
  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      closeCandleDetailCard();
      const { x, y } = getMousePos(e);
      const { plotW, plotH } = getChartDims();

      // Horizontal trackpad swipe -> pan smoothly!
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY) * 1.15) {
        state.scrollRightIdx += e.deltaX / Math.max(4, state.barSpacing);
        maybeLoadOlderHistory();
        render();
        return;
      }

      // Wheel over Right Y-Axis -> zoom Y-axis directly!
      if (x > plotW && y < plotH) {
        state.autoScaleY = false;
        el.autoScaleBtn.classList.remove('active');
        const clampedDelta = Math.max(-120, Math.min(120, e.deltaY));
        const factor = Math.exp(clampedDelta * 0.0022);
        const mid = (state.tMax + state.tMin) / 2;
        const half = Math.max(1e-9, ((state.tMax - state.tMin) / 2) * factor);
        state.tMin = state.scaleMode === 'log' ? mid - half : Math.max(0, mid - half);
        state.tMax = mid + half;
        render();
        return;
      }

      // Smooth X-axis zoom anchored cleanly under cursor (min 0.35px allows viewing full 15-26yr macro history!)
      const clampedDelta = Math.max(-120, Math.min(120, e.deltaY));
      const factor = Math.exp(-clampedDelta * 0.002);
      const anchorIdx = xToIdx(x, plotW);
      state.barSpacing = Math.max(0.35, Math.min(60, state.barSpacing * factor));
      state.scrollRightIdx = anchorIdx + (plotW - x) / state.barSpacing;
      maybeLoadOlderHistory();
      render();
    },
    { passive: false }
  );

  canvas.addEventListener('dblclick', (e) => {
    const { x } = getMousePos(e);
    const { plotW } = getChartDims();
    if (x > plotW) {
      setAutoScale(true);
    } else {
      fitView(true);
    }
  });

  // ---------------- Ticker & OHLC Bar ----------------
  let lastDocTitle = '';
  let lastDocTitleSymbol = '';
  let lastDocTitleTs = 0;
  let pendingDocTitlePrice = null;
  let pendingDocTitleSymbol = '';
  let docTitleTimer = null;
  let lastActiveWlSyncTs = 0;
  function syncLiveDocTitle(price, force = false) {
    if (!Number.isFinite(price) || price <= 0) return;
    const sym = state.symbol;
    const nextTitle = `${fmtPrice(price)} · ${sym} · RiskChart Pro`;
    if (nextTitle === lastDocTitle) {
      pendingDocTitlePrice = null;
      return;
    }
    const nowTs = Date.now();
    // Keep WindowServer quiet: <=2Hz while visible, <=1Hz while backgrounded for tab-bar price watching
    const minInterval = document.hidden ? 1000 : 500;
    const elapsed = nowTs - lastDocTitleTs;
    if (force || sym !== lastDocTitleSymbol || elapsed >= minInterval) {
      if (docTitleTimer) {
        clearTimeout(docTitleTimer);
        docTitleTimer = null;
      }
      pendingDocTitlePrice = null;
      document.title = nextTitle;
      lastDocTitle = nextTitle;
      lastDocTitleSymbol = sym;
      lastDocTitleTs = nowTs;
      return;
    }
    pendingDocTitlePrice = price;
    pendingDocTitleSymbol = sym;
    if (!docTitleTimer) {
      docTitleTimer = setTimeout(() => {
        docTitleTimer = null;
        if (pendingDocTitlePrice !== null && pendingDocTitleSymbol === state.symbol) {
          const p = pendingDocTitlePrice;
          pendingDocTitlePrice = null;
          syncLiveDocTitle(p, true);
        }
      }, Math.max(16, minInterval - elapsed));
    }
  }
  function updateTickerStrip(forceTitle = false) {
    const meta = state.tickerMeta;
    const lastCandle = state.candles.length ? state.candles[state.candles.length - 1] : null;
    const price = lastCandle ? lastCandle.close : meta?.lastPrice;

    if (price) {
      const pTxt = fmtPrice(price);
      if (el.tickerLastPrice.textContent !== pTxt) el.tickerLastPrice.textContent = pTxt;
      if (lastCandle) {
        const nextCls = `ticker-last ${lastCandle.close >= lastCandle.open ? 'up' : 'down'}`;
        if (el.tickerLastPrice.className !== nextCls) el.tickerLastPrice.className = nextCls;
      }
      syncLiveDocTitle(price, forceTitle);
    }

    if (meta) {
      const pct = meta.priceChangePct || 0;
      el.tickerChangePct.textContent = `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`;
      el.tickerChangePct.className = `ticker-pct ${pct >= 0 ? 'up' : 'down'}`;
      el.tickerHigh24.textContent = fmtPrice(meta.highPrice);
      el.tickerLow24.textContent = fmtPrice(meta.lowPrice);
      el.tickerVol24.textContent = `$${fmtCompact(meta.quoteVolume)}`;

      if (state.market === 'futures' && meta.fundingRate !== null) {
        el.tickerFundingWrap.classList.remove('hidden');
        const fr = (meta.fundingRate * 100).toFixed(4);
        const cd = meta.nextFundingTime ? fmtCountdown(meta.nextFundingTime - Date.now()) : '';
        el.tickerFunding.textContent = `${meta.fundingRate >= 0 ? '+' : ''}${fr}%${cd ? ` · ${cd}` : ''}`;
        el.tickerFunding.style.color = meta.fundingRate >= 0 ? '#f0b90b' : '#22d3ee';
      } else {
        el.tickerFundingWrap.classList.add('hidden');
      }
    }

    if (price) {
      const nowTs2 = Date.now();
      if (forceTitle || nowTs2 - lastActiveWlSyncTs >= 450) {
        lastActiveWlSyncTs = nowTs2;
        updateActiveWatchlistRowQuote(price, meta ? meta.priceChangePct : null);
      }
    }
  }

  function updateOhlcBar(idx) {
    const mktLabel = state.market === 'futures' ? '永续' : state.market === 'us' ? '美股' : '现货';
    el.ohlcSymbol.textContent = `${state.symbol} · ${state.interval} (${mktLabel})`;
    const c = state.candles[idx];
    if (!c) return;
    el.ohlcO.textContent = fmtPrice(c.open);
    el.ohlcH.textContent = fmtPrice(c.high);
    el.ohlcL.textContent = fmtPrice(c.low);
    el.ohlcC.textContent = fmtPrice(c.close);
    el.ohlcV.textContent = fmtCompact(c.volume);

    const chg = ((c.close - c.open) / c.open) * 100;
    el.ohlcChg.textContent = `${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%`;
    el.ohlcChg.className = `ohlc-chg ${chg >= 0 ? 'up' : 'down'}`;

    const e21 = state.ema21[idx];
    const e55 = state.ema55[idx];
    const e200 = state.ema200[idx];
    const bUp = state.boll.up[idx];
    const bDn = state.boll.dn[idx];
    el.legendEma21.textContent = state.showEma[21] && e21 ? `EMA21 ${fmtPrice(e21)}` : '';
    el.legendEma55.textContent = state.showEma[55] && e55 ? `EMA55 ${fmtPrice(e55)}` : '';
    el.legendEma200.textContent = state.showEma[200] && e200 ? `EMA200 ${fmtPrice(e200)}` : '';
    const bp = state.bollParams?.period || 400;
    const bm = state.bollParams?.mult || 2;
    el.legendBoll.textContent = state.showBoll && bUp && bDn ? `BOLL(${bp},${bm}) ${fmtPrice(bUp)} / ${fmtPrice(bDn)}` : '';
    const vwapVal = state.vwap?.line ? state.vwap.line[idx] : null;
    if (el.legendVwap) {
      el.legendVwap.textContent = state.showVwap && Number.isFinite(vwapVal)
        ? `VWAP(${state.vwap.anchorLabel || 'D'}) ${fmtPrice(vwapVal)}`
        : '';
    }
  }

  // ---------------- Watchlist & All-Binance Symbol Search Modal ----------------
  const WL_QUOTES_SNAP_KEY = 'rc_wl_quotes_v1';
  const wlQuoteMap = new Map();
  const wlRowDomMap = new Map(); // key -> { row, priceEl, chgEl, flashTimer }
  let wlStreamSig = '';
  let wlQuotesSaveTimer = null;

  // Hydrate watchlist quotes synchronously (0ms) so refresh never flashes '--' rows
  (function hydrateWlQuotesSnap() {
    try {
      const raw = sessionStorage.getItem(WL_QUOTES_SNAP_KEY);
      if (!raw) return;
      const snap = JSON.parse(raw);
      if (!snap || !snap.q || typeof snap.q !== 'object') return;
      if ((Date.now() - (Number(snap.ts) || 0)) > 1_800_000) return;
      for (const [k, v] of Object.entries(snap.q)) {
        if (!v || !(Number(v.p) > 0)) continue;
        wlQuoteMap.set(k, {
          lastPrice: Number(v.p),
          priceChangePct: Number.isFinite(v.c) ? Number(v.c) : undefined,
          highPrice: Number(v.h) > 0 ? Number(v.h) : undefined,
          lowPrice: Number(v.l) > 0 ? Number(v.l) : undefined,
          quoteVolume: Number(v.v) > 0 ? Number(v.v) : undefined,
          cnName: v.n || '',
        });
      }
    } catch (_) {}
  })();

  function flushWlQuotesSnap() {
    clearTimeout(wlQuotesSaveTimer);
    wlQuotesSaveTimer = null;
    if (!wlQuoteMap.size) return;
    try {
      const q = {};
      for (const [k, v] of wlQuoteMap.entries()) {
        if (!v || !(Number(v.lastPrice) > 0)) continue;
        const rec = { p: v.lastPrice };
        if (Number.isFinite(v.priceChangePct)) rec.c = v.priceChangePct;
        if (Number(v.highPrice) > 0) rec.h = v.highPrice;
        if (Number(v.lowPrice) > 0) rec.l = v.lowPrice;
        if (Number(v.quoteVolume) > 0) rec.v = v.quoteVolume;
        if (v.cnName) rec.n = v.cnName;
        q[k] = rec;
      }
      sessionStorage.setItem(WL_QUOTES_SNAP_KEY, JSON.stringify({ ts: Date.now(), q }));
    } catch (_) {}
  }

  function scheduleSaveWlQuotesSnap() {
    if (wlQuotesSaveTimer) return;
    wlQuotesSaveTimer = setTimeout(flushWlQuotesSnap, 800);
  }

  window.addEventListener('pagehide', flushWlQuotesSnap);

  function getMarketDisplayLabel(mkt) {
    if (mkt === 'futures') return '永续';
    if (mkt === 'spot') return '现货';
    return '美股';
  }

  function isInWatchlist(market, symbol) {
    const sym = String(symbol || '').toUpperCase();
    return state.watchlist.some((x) => x.market === market && x.symbol === sym);
  }

  function isInPushList(market, symbol) {
    const sym = String(symbol || '').toUpperCase();
    return state.pushList.some((x) => x.market === market && x.symbol === sym);
  }

  function savePushListAndSync() {
    state.pushListUpdatedAt = Date.now();
    symbolProfiles.__pushlist__ = {
      items: state.pushList.slice(),
      updatedAt: state.pushListUpdatedAt,
    };
    try {
      localStorage.setItem(PROFILES_KEY, JSON.stringify(symbolProfiles));
    } catch (_) {}
    persistPrefs(false);
    flushProfilesToVps('__pushlist__');
  }

  function addToPushList(market, symbol, silent = false) {
    const mkt = market === 'spot' || market === 'us' ? market : 'futures';
    const sym = String(symbol || '').trim().toUpperCase();
    if (!sym || isInPushList(mkt, sym)) return false;
    state.pushList.push({ market: mkt, symbol: sym });
    if (!isInWatchlist(mkt, sym)) {
      state.watchlist.push({ market: mkt, symbol: sym });
      saveWatchlistAndSync();
    }
    savePushListAndSync();
    renderWatchlistPanel();
    renderTgPushChips();
    syncWatchlistLiveStream();
    if (!silent) {
      showToast(`🔔 已加入推送列表：${getTabDisplayLabel(sym)}（${getMarketDisplayLabel(mkt)}）`);
    }
    return true;
  }

  function removeFromPushList(market, symbol, silent = false) {
    const mkt = market === 'spot' || market === 'us' ? market : 'futures';
    const sym = String(symbol || '').trim().toUpperCase();
    const prevLen = state.pushList.length;
    state.pushList = state.pushList.filter((x) => !(x.market === mkt && x.symbol === sym));
    if (state.pushList.length === prevLen) return false;
    savePushListAndSync();
    renderWatchlistPanel();
    renderTgPushChips();
    syncWatchlistLiveStream();
    if (!silent) {
      showToast(`已移出推送列表：${getTabDisplayLabel(sym)}（${getMarketDisplayLabel(mkt)}）`);
    }
    return true;
  }

  function togglePushListItem(market, symbol) {
    if (isInPushList(market, symbol)) {
      removeFromPushList(market, symbol);
      return false;
    }
    addToPushList(market, symbol);
    return true;
  }

  function saveWatchlistAndSync() {
    state.watchlistUpdatedAt = Date.now();
    symbolProfiles.__watchlist__ = {
      items: state.watchlist.slice(),
      updatedAt: state.watchlistUpdatedAt,
    };
    try {
      localStorage.setItem(PROFILES_KEY, JSON.stringify(symbolProfiles));
    } catch (_) {}
    persistPrefs(false);
    flushProfilesToVps('__watchlist__');
  }

  function stopWatchlistLiveStream() {
    wlStreamSig = '';
    feed.unsubscribeWatchlist();
  }

  function syncWatchlistLiveStream(forceRestart = false) {
    const shouldRun = (state.wlDockOpen || state.wlFullscreen) && !document.hidden;
    if (!shouldRun) {
      if (wlStreamSig) stopWatchlistLiveStream();
      return;
    }
    const union = normalizeWatchlistItems([...state.watchlist, ...state.pushList]);
    const sig = `${state.usPrePost ? 1 : 0}|${union.map((x) => `${x.market}:${x.symbol}`).join(',')}`;
    if (!forceRestart && sig === wlStreamSig) return;
    wlStreamSig = sig;
    feed.subscribeWatchlist(
      union,
      state.usPrePost,
      (mkt, sym, tick) => {
        patchWatchlistRowQuote(mkt, sym, tick);
      },
      null
    );
  }

  function addToWatchlist(market, symbol, silent = false) {
    const mkt = market === 'spot' || market === 'us' ? market : 'futures';
    const sym = String(symbol || '').trim().toUpperCase();
    if (!sym || isInWatchlist(mkt, sym)) return false;
    state.watchlist.push({ market: mkt, symbol: sym });
    saveWatchlistAndSync();
    renderWatchlistPanel();
    syncWatchlistLiveStream();
    if (!silent) {
      showToast(`★ 已收藏 ${getTabDisplayLabel(sym)}（${getMarketDisplayLabel(mkt)}）`);
    }
    return true;
  }

  function removeFromWatchlist(market, symbol, silent = false) {
    const mkt = market === 'spot' || market === 'us' ? market : 'futures';
    const sym = String(symbol || '').trim().toUpperCase();
    const removedIdx = state.watchlist.findIndex((x) => x.market === mkt && x.symbol === sym);
    if (removedIdx < 0) return false;
    state.watchlist.splice(removedIdx, 1);
    saveWatchlistAndSync();
    renderWatchlistPanel();
    syncWatchlistLiveStream();
    if (!silent) {
      showToast(
        `已取消收藏 ${getTabDisplayLabel(sym)}（${getMarketDisplayLabel(mkt)}）`,
        false,
        {
          label: '撤销',
          duration: 4200,
          onClick: () => {
            if (!isInWatchlist(mkt, sym)) {
              const idx = Math.max(0, Math.min(state.watchlist.length, removedIdx));
              state.watchlist.splice(idx, 0, { market: mkt, symbol: sym });
              saveWatchlistAndSync();
              renderWatchlistPanel();
              syncWatchlistLiveStream();
              showToast(`已恢复自选 ${getTabDisplayLabel(sym)}（${getMarketDisplayLabel(mkt)}）`);
            }
          },
        }
      );
    }
    return true;
  }

  function toggleWatchlistItem(market, symbol) {
    if (isInWatchlist(market, symbol)) {
      removeFromWatchlist(market, symbol);
      return false;
    }
    addToWatchlist(market, symbol);
    return true;
  }

  function formatWlPrice(price, market = '') {
    const n = Number(price);
    if (!Number.isFinite(n) || n <= 0) return '--';
    if (market === 'us') {
      if (n >= 1000) return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      if (n >= 1) return n.toFixed(2);
      return n.toFixed(4);
    }
    if (n >= 1000) return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    if (n >= 10) return n.toFixed(2);
    if (n >= 1) return n.toFixed(3);
    if (n >= 0.01) return n.toFixed(4);
    return n.toFixed(6);
  }

  function getWatchlistTool(market, symbol) {
    if (market === state.market && symbol === state.symbol) {
      return state.tool;
    }
    const prof = symbolProfiles[`${market}:${symbol}`];
    return prof && prof.tool ? prof.tool : null;
  }

  function computeWatchlistSignal(market, symbol) {
    const tool = getWatchlistTool(market, symbol);
    if (!tool || !Number.isFinite(tool.entry) || !Number.isFinite(tool.sl) || !Number.isFinite(tool.tp)) {
      return null;
    }
    const isLong = tool.side !== 'short';
    const sideStr = isLong ? 'Long' : 'Short';
    if (tool.isOpen) {
      return {
        kind: 'push',
        title: `已开启仓位推送 (${sideStr} @ ${fmtPrice(tool.entry)} · VPS 24h 监控 +2R/+3R/止盈止损)`,
      };
    }
    return {
      kind: 'sim',
      title: `模拟风控框 (${sideStr} @ ${fmtPrice(tool.entry)} · 右键风控框可开启推送)`,
    };
  }

  function applyWatchlistSignalDom(sigEl, sig) {
    if (!sigEl) return;
    if (!sig) {
      if (sigEl.dataset.sigKey !== '') {
        sigEl.dataset.sigKey = '';
        sigEl.innerHTML = '';
      }
      return;
    }
    const inPushView = state.watchlistFilter === 'push';
    const sigKey = `${sig.kind}:${inPushView ? 'p' : 'n'}`;
    if (sigEl.dataset.sigKey === sigKey) {
      const child = sigEl.firstElementChild;
      if (child) child.title = sig.title;
      return;
    }
    sigEl.dataset.sigKey = sigKey;
    if (sig.kind === 'push') {
      sigEl.innerHTML = inPushView
        ? `<span class="wl-plan-dot is-push" title="${sig.title}"></span><span class="wl-pos-mark" title="${sig.title}" aria-label="已开启仓位推送">⚡</span>`
        : `<span class="wl-plan-dot is-push" title="${sig.title}"></span>`;
    } else {
      sigEl.innerHTML = `<span class="wl-plan-dot is-sim" title="${sig.title}"></span>`;
    }
  }

  const wlOverviewMap = new Map(); // `${market}:${symbol}` -> { pct7d, mtf, spark, ts }
  let wlOverviewInflight = false;

  function getWlMtfResonance(mtf) {
    if (!mtf) return null;
    if (mtf['1h'] === 'up' && mtf['4h'] === 'up' && mtf['1d'] === 'up') return 'up';
    if (mtf['1h'] === 'down' && mtf['4h'] === 'down' && mtf['1d'] === 'down') return 'down';
    return null;
  }

  function updateWlResonanceTabCount() {
    if (!el.wlResTabCnt) return;
    let cnt = 0;
    for (const it of state.watchlist) {
      const ov = wlOverviewMap.get(`${it.market}:${it.symbol}`);
      if (ov && getWlMtfResonance(ov.mtf)) cnt += 1;
    }
    el.wlResTabCnt.textContent = cnt > 0 ? String(cnt) : '';
  }

  function renderWlMtfHtml(mtf) {
    if (!mtf) return '<span class="wl-fs-risk-badge is-none">--</span>';
    const res = getWlMtfResonance(mtf);
    const parts = ['1h', '4h', '1d'].map((tf) => {
      const t = mtf[tf];
      const cls = t === 'up' ? 'up' : t === 'down' ? 'down' : '';
      const arrow = t === 'up' ? '↑' : t === 'down' ? '↓' : '–';
      return `<span class="wl-mtf-pill ${cls}">${tf}${arrow}</span>`;
    });
    const resBadge = res === 'up'
      ? '<span class="wl-mtf-res-tag up">多共振</span>'
      : res === 'down'
        ? '<span class="wl-mtf-res-tag down">空共振</span>'
        : '';
    const wrapCls = res === 'up' ? 'wl-mtf-chips is-res-up' : res === 'down' ? 'wl-mtf-chips is-res-down' : 'wl-mtf-chips';
    const title = res === 'up'
      ? '1h / 4h / 1d 三周期多头共振（均站上 EMA200）'
      : res === 'down'
        ? '1h / 4h / 1d 三周期空头共振（均处于 EMA200 下方）'
        : 'EMA200 多周期趋势 (1h / 4h / 1d)';
    return `<span class="${wrapCls}" title="${title}">${parts.join('')}${resBadge}</span>`;
  }

  function renderWlSparkSvg(points, pct7d, keyId) {
    if (!Array.isArray(points) || points.length < 2) {
      return '<span class="wl-spark-placeholder"></span>';
    }
    const w = 112;
    const h = 28;
    const padY = 3;
    let minV = Infinity;
    let maxV = -Infinity;
    for (let i = 0; i < points.length; i++) {
      const v = Number(points[i]);
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }
    if (!Number.isFinite(minV) || !Number.isFinite(maxV)) {
      return '<span class="wl-spark-placeholder"></span>';
    }
    const span = Math.max(1e-9, maxV - minV);
    const isUp = Number.isFinite(pct7d) ? pct7d >= 0 : points[points.length - 1] >= points[0];
    const stroke = isUp ? '#10b981' : '#f43f5e';
    const gradId = `spg_${String(keyId).replace(/[^a-zA-Z0-9]/g, '_')}`;
    const coords = points.map((v, idx) => {
      const x = (idx / (points.length - 1)) * w;
      const y = padY + (1 - (Number(v) - minV) / span) * (h - padY * 2);
      return [x.toFixed(1), y.toFixed(1)];
    });
    const linePath = coords.map((p, i) => `${i === 0 ? 'M' : 'L'}${p[0]},${p[1]}`).join(' ');
    const areaPath = `${linePath} L${w.toFixed(1)},${h} L0,${h} Z`;
    return `<svg class="wl-spark-svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="${stroke}" stop-opacity="0.22"/>
          <stop offset="100%" stop-color="${stroke}" stop-opacity="0"/>
        </linearGradient>
      </defs>
      <path d="${areaPath}" fill="url(#${gradId})"/>
      <path d="${linePath}" fill="none" stroke="${stroke}" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>`;
  }

  const CRYPTO_CN_NAMES = {
    BTCUSDT: '比特币',
    ETHUSDT: '以太坊',
    SOLUSDT: 'Solana',
    BNBUSDT: '币安币',
    XAUUSDT: '黄金',
    XAUTUSDT: '黄金',
    PAXGUSDT: '黄金',
    XAGUSDT: '白银',
    ANTUSDT: 'Anthropic',
    XRPUSDT: '瑞波币',
    DOGEUSDT: '狗狗币',
    ADAUSDT: '艾达币',
    SUIUSDT: 'Sui',
    AVAXUSDT: '雪崩',
    LINKUSDT: 'Chainlink',
    LTCUSDT: '莱特币',
    TRXUSDT: '波场',
    TONUSDT: 'Toncoin',
    HYPEUSDT: 'Hyperliquid',
    ZECUSDT: '大零币',
    AAVEUSDT: 'Aave',
    UNIUSDT: 'Uniswap',
    NEARUSDT: 'Near',
    WLDUSDT: '世界币',
    PEPEUSDT: 'Pepe',
    '1000PEPEUSDT': 'Pepe',
  };

  function getWatchlistDisplayCn(market, symbol, quoteCn) {
    if (quoteCn) return quoteCn;
    if (market === 'us') {
      const usFallback = { COIN: 'Coinbase', ANT: 'Anthropic', NVDA: '英伟达', AAPL: '苹果', TSLA: '特斯拉', SPY: '标普500 ETF', QQQ: '纳斯达克100 ETF' };
      return usFallback[symbol] || '--';
    }
    return CRYPTO_CN_NAMES[symbol] || '--';
  }

  function applyWatchlistOverviewToDom(key, ov) {
    const domRef = wlRowDomMap.get(key);
    if (!domRef || !ov) return;
    const setPct = (elNode, val) => {
      if (!elNode) return;
      if (Number.isFinite(val)) {
        elNode.textContent = `${val >= 0 ? '+' : ''}${val.toFixed(2)}%`;
        elNode.className = `wl-fs-col wl-7d-val ${val >= 0 ? 'up' : 'down'}`;
      } else {
        elNode.textContent = '--';
        elNode.className = 'wl-fs-col wl-7d-val';
      }
    };
    setPct(domRef.pct7dEl, ov.pct7d);
    setPct(domRef.pct30dEl, ov.pct30d);
    if (domRef.mtfEl) domRef.mtfEl.innerHTML = renderWlMtfHtml(ov.mtf);
    if (domRef.sparkEl) domRef.sparkEl.innerHTML = renderWlSparkSvg(ov.spark, ov.pct7d, key);
    const res = getWlMtfResonance(ov.mtf);
    if (domRef.row) {
      domRef.row.classList.toggle('is-res-up', res === 'up');
      domRef.row.classList.toggle('is-res-down', res === 'down');
    }
  }

  async function fetchWatchlistOverview(force = false) {
    if (wlOverviewInflight || !state.wlFullscreen) return;
    const union = normalizeWatchlistItems([...state.watchlist, ...state.pushList]);
    if (!union.length) return;
    const now = Date.now();
    const missing = force
      ? union
      : union.filter((it) => {
          const cached = wlOverviewMap.get(`${it.market}:${it.symbol}`);
          return !cached || (now - cached.ts) > 90_000;
        });
    if (!missing.length) return;
    wlOverviewInflight = true;
    try {
      const itemsParam = missing.map((it) => `${it.market}:${it.symbol}`).join(',');
      const res = await fetch(`/api/watchlist/overview?items=${encodeURIComponent(itemsParam)}`);
      if (!res.ok) return;
      const data = await res.json();
      const mapObj = data && data.items ? data.items : {};
      const stamp = Date.now();
      Object.entries(mapObj).forEach(([k, v]) => {
        if (!v || typeof v !== 'object') return;
        const entry = { pct7d: v.pct7d, pct30d: v.pct30d, mtf: v.mtf, spark: v.spark, ts: stamp };
        wlOverviewMap.set(k, entry);
        applyWatchlistOverviewToDom(k, entry);
      });
      updateWlResonanceTabCount();
      if (state.watchlistFilter === 'resonance' || ['7d_desc', '7d_asc', '30d_desc', '30d_asc'].includes(state.watchlistSort)) {
        renderWatchlistPanel();
      }
    } catch (_) {
    } finally {
      wlOverviewInflight = false;
    }
  }

  function formatWlRiskFsHtml(sig) {
    if (!sig) return '<span class="wl-fs-risk-badge is-none">--</span>';
    if (sig.kind === 'push') {
      return `<span class="wl-fs-risk-badge is-push" title="${sig.title}">⚡ 实盘监控</span>`;
    }
    return `<span class="wl-fs-risk-badge is-sim" title="${sig.title}">○ 模拟风控</span>`;
  }

  function patchWatchlistRowQuote(market, symbol, tick) {
    const key = `${market}:${symbol}`;
    const prev = wlQuoteMap.get(key) || {};
    const prevPrice = Number(prev.lastPrice) || 0;
    const nextPrice = Number(tick.lastPrice) || prevPrice;
    const nextPct = tick.priceChangePct !== null && tick.priceChangePct !== undefined && Number.isFinite(tick.priceChangePct)
      ? tick.priceChangePct
      : prev.priceChangePct;
    const nextHigh = Number.isFinite(tick.highPrice) && tick.highPrice > 0 ? tick.highPrice : prev.highPrice;
    const nextLow = Number.isFinite(tick.lowPrice) && tick.lowPrice > 0 ? tick.lowPrice : prev.lowPrice;
    const nextVol = Number.isFinite(tick.quoteVolume) && tick.quoteVolume > 0 ? tick.quoteVolume : prev.quoteVolume;
    const nextCn = tick.cnName || prev.cnName || '';

    wlQuoteMap.set(key, {
      ...prev,
      lastPrice: nextPrice,
      priceChangePct: nextPct,
      highPrice: nextHigh,
      lowPrice: nextLow,
      quoteVolume: nextVol,
      cnName: nextCn,
    });
    scheduleSaveWlQuotesSnap();

    const domRef = wlRowDomMap.get(key);
    if (!domRef) return;

    if (nextPrice > 0) {
      const pText = formatWlPrice(nextPrice, market);
      if (domRef.priceEl.textContent !== pText) {
        domRef.priceEl.textContent = pText;
      }
      if (!tick.isSnapshot && prevPrice > 0 && nextPrice !== prevPrice) {
        const nowF = Date.now();
        if (!domRef.lastFlashTs || nowF - domRef.lastFlashTs >= 600) {
          domRef.lastFlashTs = nowF;
          const cls = nextPrice > prevPrice ? 'tick-up' : 'tick-down';
          domRef.priceEl.classList.remove('tick-up', 'tick-down');
          domRef.priceEl.classList.add(cls);
          clearTimeout(domRef.flashTimer);
          domRef.flashTimer = setTimeout(() => {
            domRef.priceEl.classList.remove('tick-up', 'tick-down');
          }, 260);
        }
      }
    }

    if (Number.isFinite(nextPct) && nextPrice > 0) {
      const pctText = `${nextPct >= 0 ? '+' : ''}${nextPct.toFixed(2)}%`;
      const pctCls = `wl-chg-pill ${nextPct >= 0 ? 'up' : 'down'}`;
      if (domRef.chgEl.textContent !== pctText) domRef.chgEl.textContent = pctText;
      if (domRef.chgEl.className !== pctCls) domRef.chgEl.className = pctCls;
    }

    if (domRef.hiEl && nextHigh > 0) {
      const s = formatWlPrice(nextHigh, market);
      if (domRef.hiEl.textContent !== s) domRef.hiEl.textContent = s;
    }
    if (domRef.loEl && nextLow > 0) {
      const s = formatWlPrice(nextLow, market);
      if (domRef.loEl.textContent !== s) domRef.loEl.textContent = s;
    }
    if (domRef.volEl && nextVol > 0) {
      const s = `$${fmtCompact(nextVol)}`;
      if (domRef.volEl.textContent !== s) domRef.volEl.textContent = s;
    }
    if (domRef.cnEl && nextCn && domRef.cnEl.textContent !== nextCn) {
      domRef.cnEl.textContent = nextCn;
    }

    const sig = computeWatchlistSignal(market, symbol);
    const sigKey = sig ? `${sig.kind}:${sig.title}` : '';
    applyWatchlistSignalDom(domRef.sigEl, sig);
    if (domRef.riskFsEl && domRef.riskFsEl.dataset.sigKey !== sigKey) {
      domRef.riskFsEl.dataset.sigKey = sigKey;
      domRef.riskFsEl.innerHTML = formatWlRiskFsHtml(sig);
    }

    if (nextVol || nextCn) {
      const volTip = nextVol ? ` · 24h额 $${fmtCompact(nextVol)}` : '';
      const cnTip = nextCn ? ` ${nextCn}` : '';
      const nextTitle = `${symbol}${cnTip} (${getMarketDisplayLabel(market)})${volTip}`;
      if (domRef.row.title !== nextTitle) domRef.row.title = nextTitle;
    }
  }

  function updateActiveWatchlistRowQuote(price, pct) {
    patchWatchlistRowQuote(state.market, state.symbol, {
      lastPrice: price,
      priceChangePct: pct,
      isSnapshot: false,
    });
  }

  let dragWlKey = null;
  function createWatchlistRowEl(item) {
    const key = `${item.market}:${item.symbol}`;
    const quote = wlQuoteMap.get(key);
    const isCurrent = item.market === state.market && item.symbol === state.symbol;

    const row = document.createElement('div');
    const ovInit = wlOverviewMap.get(key);
    const resInit = ovInit ? getWlMtfResonance(ovInit.mtf) : null;
    row.className = `wl-row${isCurrent ? ' active' : ''}${resInit === 'up' ? ' is-res-up' : resInit === 'down' ? ' is-res-down' : ''}`;
    row.dataset.wlKey = key;
    row.dataset.wlMarket = item.market;
    row.dataset.wlSymbol = item.symbol;
    row.draggable = state.watchlistSort === 'none';

    const baseText = item.market === 'us'
      ? item.symbol
      : (item.symbol.endsWith('USDT') ? item.symbol.slice(0, -4) : item.symbol);
    const cnTip = quote?.cnName ? ` ${quote.cnName}` : '';
    const volTip = quote?.quoteVolume ? ` · 24h额 $${fmtCompact(quote.quoteVolume)}` : '';
    row.title = `${item.symbol}${cnTip} (${getMarketDisplayLabel(item.market)})${volTip}`;

    const priceStr = quote && quote.lastPrice ? formatWlPrice(quote.lastPrice, item.market) : '--';
    const hasPct = quote && Number.isFinite(quote.priceChangePct) && quote.lastPrice > 0;
    const chgClass = hasPct ? (quote.priceChangePct >= 0 ? 'up' : 'down') : '';
    const chgStr = hasPct ? `${quote.priceChangePct >= 0 ? '+' : ''}${quote.priceChangePct.toFixed(2)}%` : '--';

    const isFav = isInWatchlist(item.market, item.symbol);
    const isPush = isInPushList(item.market, item.symbol);
    const hiStr = quote && quote.highPrice > 0 ? formatWlPrice(quote.highPrice, item.market) : '--';
    const loStr = quote && quote.lowPrice > 0 ? formatWlPrice(quote.lowPrice, item.market) : '--';
    const volStr = quote && quote.quoteVolume > 0 ? `$${fmtCompact(quote.quoteVolume)}` : '--';
    const cnText = getWatchlistDisplayCn(item.market, item.symbol, quote?.cnName || '');
    const sig = computeWatchlistSignal(item.market, item.symbol);
    const ov = wlOverviewMap.get(key);
    const has7d = ov && Number.isFinite(ov.pct7d);
    const pct7dStr = has7d ? `${ov.pct7d >= 0 ? '+' : ''}${ov.pct7d.toFixed(2)}%` : '--';
    const pct7dCls = has7d ? (ov.pct7d >= 0 ? 'up' : 'down') : '';
    const has30d = ov && Number.isFinite(ov.pct30d);
    const pct30dStr = has30d ? `${ov.pct30d >= 0 ? '+' : ''}${ov.pct30d.toFixed(2)}%` : '--';
    const pct30dCls = has30d ? (ov.pct30d >= 0 ? 'up' : 'down') : '';
    row.innerHTML = `
      <div class="wl-row-left">
        <button type="button" class="wl-star-btn ${isFav ? 'is-fav' : ''}" data-wl-star="${key}" title="${isFav ? '点击取消收藏（移出自选）' : '点击加入自选'}">
          <svg viewBox="0 0 16 16" width="11.5" height="11.5" fill="${isFav ? 'currentColor' : 'none'}">
            <path d="M8 2.1l1.78 3.6 3.97.58-2.88 2.8.68 3.96L8 11.17l-3.55 1.87.68-3.96-2.88-2.8 3.97-.58L8 2.1z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>
          </svg>
        </button>
        <button type="button" class="wl-push-btn ${isPush ? 'active' : ''}" data-wl-push="${key}" title="${isPush ? '已开启 TG 信号推送（点击取消）' : '加入 TG 信号推送列表'}">
          <svg viewBox="0 0 16 16" width="11.5" height="11.5" fill="${isPush ? 'currentColor' : 'none'}">
            <path d="M8 2.2a3.6 3.6 0 00-3.6 3.6v2.3L3.2 10.2h9.6l-1.2-2.1V5.8A3.6 3.6 0 008 2.2zM6.6 12.2a1.4 1.4 0 002.8 0" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </button>
        <span class="wl-base">${baseText}</span>
        <span class="wl-mkt-tag ${item.market}">${getMarketDisplayLabel(item.market)}</span>
        <span class="wl-sig-slot"></span>
      </div>
      <span class="wl-fs-col left wl-cn-col">${cnText}</span>
      <span class="wl-price">${priceStr}</span>
      <span class="wl-chg-pill ${chgClass}">${chgStr}</span>
      <span class="wl-fs-col wl-7d-val ${pct7dCls}">${pct7dStr}</span>
      <span class="wl-fs-col wl-30d-val wl-7d-val ${pct30dCls}">${pct30dStr}</span>
      <span class="wl-fs-col wl-fs-hl wl-hi">${hiStr}</span>
      <span class="wl-fs-col wl-fs-hl wl-lo">${loStr}</span>
      <span class="wl-fs-col center wl-mtf-col">${renderWlMtfHtml(ov ? ov.mtf : null)}</span>
      <span class="wl-fs-col wl-vol">${volStr}</span>
      <span class="wl-fs-col center wl-risk-col">${formatWlRiskFsHtml(sig)}</span>
      <span class="wl-fs-col wl-spark-cell">${renderWlSparkSvg(ov ? ov.spark : null, ov ? ov.pct7d : null, key)}</span>
    `;

    const priceEl = row.querySelector('.wl-price');
    const chgEl = row.querySelector('.wl-chg-pill');
    const sigEl = row.querySelector('.wl-sig-slot');
    const pct7dEl = row.querySelector('.wl-7d-val');
    const pct30dEl = row.querySelector('.wl-30d-val');
    const hiEl = row.querySelector('.wl-hi');
    const loEl = row.querySelector('.wl-lo');
    const mtfEl = row.querySelector('.wl-mtf-col');
    const volEl = row.querySelector('.wl-vol');
    const riskFsEl = row.querySelector('.wl-risk-col');
    const sparkEl = row.querySelector('.wl-spark-cell');
    const cnEl = row.querySelector('.wl-cn-col');
    applyWatchlistSignalDom(sigEl, sig);
    wlRowDomMap.set(key, { row, priceEl, chgEl, sigEl, pct7dEl, pct30dEl, hiEl, loEl, mtfEl, volEl, riskFsEl, sparkEl, cnEl, flashTimer: null });

    row.addEventListener('pointerenter', () => {
      feed.prefetchChart(item.market, item.symbol, state.interval, state.usPrePost);
    });
    row.addEventListener('click', (e) => {
      const starBtn = e.target.closest('.wl-star-btn');
      if (starBtn) {
        e.stopPropagation();
        toggleWatchlistItem(item.market, item.symbol);
        return;
      }
      const pushBtn = e.target.closest('.wl-push-btn');
      if (pushBtn) {
        e.stopPropagation();
        togglePushListItem(item.market, item.symbol);
        return;
      }
      if (state.wlFullscreen) {
        state.wlFullscreen = false;
        syncRightLayout(false);
      }
      switchMarketAndSymbol(item.market, item.symbol, quote ? quote.tickSize : null);
    });

    if (state.watchlistSort === 'none') {
      row.addEventListener('dragstart', (e) => {
        dragWlKey = key;
        row.classList.add('dragging');
        e.dataTransfer.effectAllowed = 'move';
        try { e.dataTransfer.setData('text/plain', key); } catch (_) {}
      });
      row.addEventListener('dragover', (e) => {
        if (!dragWlKey || dragWlKey === key) return;
        const [srcMkt] = dragWlKey.split(':');
        if (state.watchlistFilter === 'all' && srcMkt !== item.market) return;
        e.preventDefault();
        row.classList.add('drag-over');
      });
      row.addEventListener('dragleave', () => row.classList.remove('drag-over'));
      row.addEventListener('drop', (e) => {
        e.preventDefault();
        row.classList.remove('drag-over');
        if (!dragWlKey || dragWlKey === key) return;
        const listArr = state.watchlistFilter === 'push' ? state.pushList : state.watchlist;
        const fromIdx = listArr.findIndex((x) => `${x.market}:${x.symbol}` === dragWlKey);
        const toIdx = listArr.findIndex((x) => `${x.market}:${x.symbol}` === key);
        if (fromIdx < 0 || toIdx < 0) return;
        const [moved] = listArr.splice(fromIdx, 1);
        listArr.splice(toIdx, 0, moved);
        if (state.watchlistFilter === 'push') savePushListAndSync();
        else saveWatchlistAndSync();
        renderWatchlistPanel();
      });
      row.addEventListener('dragend', () => {
        dragWlKey = null;
        if (el.wlList) el.wlList.querySelectorAll('.wl-row').forEach((r) => r.classList.remove('dragging', 'drag-over'));
      });
    }

    return row;
  }

  function sortWatchlistSlice(arr) {
    const s = state.watchlistSort;
    if (s === 'none') return arr;
    if (s === '7d_desc' || s === '7d_asc') {
      const dir = s === '7d_desc' ? -1 : 1;
      return arr.slice().sort((a, b) => {
        const oa = wlOverviewMap.get(`${a.market}:${a.symbol}`);
        const ob = wlOverviewMap.get(`${b.market}:${b.symbol}`);
        const pa = oa && Number.isFinite(oa.pct7d) ? oa.pct7d : -999999;
        const pb = ob && Number.isFinite(ob.pct7d) ? ob.pct7d : -999999;
        return (pa - pb) * dir;
      });
    }
    if (s === '30d_desc' || s === '30d_asc') {
      const dir = s === '30d_desc' ? -1 : 1;
      return arr.slice().sort((a, b) => {
        const oa = wlOverviewMap.get(`${a.market}:${a.symbol}`);
        const ob = wlOverviewMap.get(`${b.market}:${b.symbol}`);
        const pa = oa && Number.isFinite(oa.pct30d) ? oa.pct30d : -999999;
        const pb = ob && Number.isFinite(ob.pct30d) ? ob.pct30d : -999999;
        return (pa - pb) * dir;
      });
    }
    if (s === 'vol_desc' || s === 'vol_asc') {
      const dir = s === 'vol_desc' ? -1 : 1;
      return arr.slice().sort((a, b) => {
        const qa = wlQuoteMap.get(`${a.market}:${a.symbol}`);
        const qb = wlQuoteMap.get(`${b.market}:${b.symbol}`);
        const va = qa && Number.isFinite(qa.quoteVolume) && qa.quoteVolume > 0 ? qa.quoteVolume : -1;
        const vb = qb && Number.isFinite(qb.quoteVolume) && qb.quoteVolume > 0 ? qb.quoteVolume : -1;
        return (va - vb) * dir;
      });
    }
    const dir = s === 'desc' ? -1 : 1;
    return arr.slice().sort((a, b) => {
      const qa = wlQuoteMap.get(`${a.market}:${a.symbol}`);
      const qb = wlQuoteMap.get(`${b.market}:${b.symbol}`);
      const pa = qa && Number.isFinite(qa.priceChangePct) ? qa.priceChangePct : -999999;
      const pb = qb && Number.isFinite(qb.priceChangePct) ? qb.priceChangePct : -999999;
      return (pa - pb) * dir;
    });
  }

  function renderWatchlistPanel() {
    if (!el.wlList) return;
    if (el.wlCountBadge) el.wlCountBadge.textContent = String(state.watchlist.length);
    if (el.wlPushTabCnt) el.wlPushTabCnt.textContent = state.pushList.length ? String(state.pushList.length) : '';
    if (!state.wlFullscreen && state.watchlistFilter === 'resonance') {
      state.watchlistFilter = 'all';
    }
    updateWlResonanceTabCount();
    if (el.wlFilterGroup) {
      el.wlFilterGroup.querySelectorAll('button').forEach((b) => {
        b.classList.toggle('active', b.dataset.wlFilter === state.watchlistFilter);
      });
    }
    if (el.wlSortChgBtn) {
      const s = state.watchlistSort;
      const activeChg = s === 'desc' || s === 'asc';
      el.wlSortChgBtn.classList.toggle('active', activeChg);
      el.wlSortChgBtn.textContent = s === 'desc' ? '24h涨跌 ↓' : s === 'asc' ? '24h涨跌 ↑' : '24h涨跌 ⇅';
    }
    if (el.wlSort7dBtn) {
      const s = state.watchlistSort;
      const active7d = s === '7d_desc' || s === '7d_asc';
      el.wlSort7dBtn.classList.toggle('active', active7d);
      el.wlSort7dBtn.textContent = s === '7d_desc' ? '7天涨跌 ↓' : s === '7d_asc' ? '7天涨跌 ↑' : '7天涨跌 ⇅';
    }
    if (el.wlSort30dBtn) {
      const s = state.watchlistSort;
      const active30d = s === '30d_desc' || s === '30d_asc';
      el.wlSort30dBtn.classList.toggle('active', active30d);
      el.wlSort30dBtn.textContent = s === '30d_desc' ? '30天涨跌 ↓' : s === '30d_asc' ? '30天涨跌 ↑' : '30天涨跌 ⇅';
    }
    if (el.wlSortVolBtn) {
      const s = state.watchlistSort;
      const activeVol = s === 'vol_desc' || s === 'vol_asc';
      el.wlSortVolBtn.classList.toggle('active', activeVol);
      el.wlSortVolBtn.textContent = s === 'vol_desc' ? '24h成交额 ↓' : s === 'vol_asc' ? '24h成交额 ↑' : '24h成交额 ⇅';
    }

    // Clear existing flash timers & DOM cache before rebuild
    wlRowDomMap.forEach((ref) => clearTimeout(ref.flashTimer));
    wlRowDomMap.clear();

    const filter = state.watchlistFilter;
    const filtered = filter === 'push'
      ? state.pushList
      : filter === 'resonance'
        ? state.watchlist.filter((x) => {
            const ov = wlOverviewMap.get(`${x.market}:${x.symbol}`);
            return Boolean(ov && getWlMtfResonance(ov.mtf));
          })
        : filter === 'all'
          ? state.watchlist
          : state.watchlist.filter((x) => x.market === filter);

    el.wlList.innerHTML = '';
    if (!filtered.length) {
      const mktLabel = filter === 'push'
        ? '推送品种'
        : filter === 'resonance'
          ? '三周期共振标的'
          : filter === 'all'
            ? '交易对'
            : `${getMarketDisplayLabel(filter)}品种`;
      const empty = document.createElement('div');
      empty.className = 'wl-empty';
      if (filter === 'resonance') {
        empty.innerHTML = `<span>当前自选暂无 1h / 4h / 1d 三周期同向共振标的</span>`;
      } else {
        empty.innerHTML = filter === 'push'
          ? `<span>推送列表为空（点自选行左侧 🔔 即可加入 TG 推送）</span><button type="button" class="wl-empty-btn">＋ 添加品种到推送列表</button>`
          : `<span>暂无收藏的${mktLabel}</span><button type="button" class="wl-empty-btn">＋ 添加${mktLabel}</button>`;
        empty.querySelector('.wl-empty-btn').addEventListener('click', () => {
          const preset = (filter === 'all' || filter === 'push') ? state.market : filter;
          openSymbolModal(false, true, preset, filter === 'push');
        });
      }
      el.wlList.appendChild(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    if (filter === 'resonance') {
      const upItems = sortWatchlistSlice(filtered.filter((x) => getWlMtfResonance(wlOverviewMap.get(`${x.market}:${x.symbol}`)?.mtf) === 'up'));
      const dnItems = sortWatchlistSlice(filtered.filter((x) => getWlMtfResonance(wlOverviewMap.get(`${x.market}:${x.symbol}`)?.mtf) === 'down'));
      [
        { items: upItems, dotCls: 'spot', title: '三周期多头共振 (1h / 4h / 1d ↑)' },
        { items: dnItems, dotCls: 'futures', title: '三周期空头共振 (1h / 4h / 1d ↓)' },
      ].forEach((g) => {
        if (!g.items.length) return;
        const hdr = document.createElement('div');
        hdr.className = 'wl-group-hdr';
        hdr.innerHTML = `
          <span class="wl-group-hdr-left">
            <span class="wl-group-dot ${g.dotCls}"></span>
            <span>${g.title}</span>
          </span>
          <span class="wl-group-cnt">${g.items.length}</span>
        `;
        frag.appendChild(hdr);
        g.items.forEach((it) => frag.appendChild(createWatchlistRowEl(it)));
      });
    } else if (filter === 'all' || filter === 'push') {
      const groups = [
        { market: 'futures', title: '永续合约' },
        { market: 'spot', title: '币安现货' },
        { market: 'us', title: '美股 / ETF' },
      ];
      groups.forEach((g) => {
        const items = sortWatchlistSlice(filtered.filter((x) => x.market === g.market));
        if (!items.length) return;
        const hdr = document.createElement('div');
        hdr.className = 'wl-group-hdr';
        hdr.innerHTML = `
          <span class="wl-group-hdr-left">
            <span class="wl-group-dot ${g.market}"></span>
            <span>${g.title}</span>
          </span>
          <span class="wl-group-cnt">${items.length}</span>
        `;
        frag.appendChild(hdr);
        items.forEach((it) => frag.appendChild(createWatchlistRowEl(it)));
      });
    } else {
      sortWatchlistSlice(filtered).forEach((it) => frag.appendChild(createWatchlistRowEl(it)));
    }
    el.wlList.appendChild(frag);
  }

  function syncActiveWatchlistRow() {
    const activeKey = `${state.market}:${state.symbol}`;
    wlRowDomMap.forEach((ref, key) => {
      ref.row.classList.toggle('active', key === activeKey);
    });
  }

  function syncActivePinnedTab() {
    if (!el.coreWatchlist) return;
    el.coreWatchlist.querySelectorAll('.core-tab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.sym === state.symbol);
    });
  }

  function switchMarketAndSymbol(targetMarket, targetSymbol, tickSize = null) {
    const mkt = targetMarket === 'spot' || targetMarket === 'us' ? targetMarket : 'futures';
    const sym = String(targetSymbol || '').trim().toUpperCase();
    if (!sym) return;
    if (mkt === state.market && sym === state.symbol) return;

    const prevMarket = state.market;
    saveCurrentSymbolProfile(false);
    if (prevMarket === 'us') state.lastUsSymbol = state.symbol;
    else state.lastCryptoSymbol = state.symbol;

    state.market = mkt;
    state.symbol = sym;
    if (mkt === 'us') state.lastUsSymbol = sym;
    else state.lastCryptoSymbol = sym;
    state.tickSize = tickSize;

    if (mkt !== prevMarket) {
      state.symbolFilter = 'all';
      el.symbolFilterTabs.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.filter === 'all'));
      el.marketTypeGroup.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.market === mkt));
      el.symbolCountBadge.textContent = mkt === 'us' ? '全美股' : '全部';
      if (el.usPrePostWrap) el.usPrePostWrap.classList.toggle('hidden', mkt !== 'us');
      if (el.oiWrap) el.oiWrap.classList.toggle('hidden', mkt !== 'futures');
      state.catalogLoadedMarket = null;
      renderPinnedTabs();
    } else {
      syncActivePinnedTab();
    }

    el.activeSymbolName.textContent = formatDisplaySymbol(sym);
    updateToolControlStates();
    applySymbolProfileSettings(state.market, state.symbol);
    syncActiveWatchlistRow();
    persistPrefs(false);
    loadMarket();
  }

  function applyCatalogToState(mkt, list) {
    state.symbolCatalog = list;
    state.catalogLoadedMarket = mkt;
    state.catalogLoadingMarket = null;
    if (mkt === state.market) {
      el.symbolCountBadge.textContent = mkt === 'us' ? '全美股' : `${list.length} 对`;
      const cur = list.find((s) => s.symbol === state.symbol);
      if (cur && cur.tickSize) state.tickSize = cur.tickSize;
    }
    for (const s of list) {
      wlQuoteMap.set(`${mkt}:${s.symbol}`, {
        lastPrice: s.lastPrice,
        priceChangePct: s.priceChangePct,
        cnName: s.cnName || '',
        tickSize: s.tickSize || null,
      });
    }
  }

  async function ensureSymbolCatalog(forceRefresh = false, targetMarket = state.modalMarket || state.market) {
    const mkt = targetMarket === 'spot' || targetMarket === 'us' ? targetMarket : 'futures';
    const snap = !forceRefresh && typeof feed.getCachedCatalog === 'function' ? feed.getCachedCatalog(mkt) : null;
    const hasInstantSnap = Boolean(snap && snap.list && snap.list.length > 0);

    if (hasInstantSnap) {
      applyCatalogToState(mkt, snap.list);
      renderSymbolList();
      if (snap.fresh) return;
      // Stale-while-revalidate: quietly refresh live prices without flashing empty/loading state
    } else if (!forceRefresh && state.catalogLoadedMarket === mkt && state.symbolCatalog.length > 0) {
      renderSymbolList();
      return;
    } else {
      state.symbolCatalog = [];
      state.catalogLoadedMarket = null;
      state.catalogLoadingMarket = mkt;
      renderSymbolList();
    }

    try {
      const list = await feed.fetchAllSymbols(mkt, forceRefresh);
      if ((state.modalMarket || state.market) !== mkt) return;
      applyCatalogToState(mkt, list);
      renderSymbolList();
    } catch (err) {
      if (state.catalogLoadingMarket === mkt) state.catalogLoadingMarket = null;
      if (!hasInstantSnap) {
        const emptyDiv = document.createElement('div');
        emptyDiv.className = 'symbol-list-empty';
        emptyDiv.textContent = `拉取失败 (${err?.message || '网络异常'})，请检查网络或重试`;
        el.symbolListContainer.innerHTML = '';
        el.symbolListContainer.appendChild(emptyDiv);
      }
    }
  }

  function getActivePinnedTabs() {
    return state.market === 'us' ? state.usPinnedTabs : state.pinnedTabs;
  }

  function setActivePinnedTabs(nextArr) {
    if (state.market === 'us') state.usPinnedTabs = nextArr;
    else state.pinnedTabs = nextArr;
  }

  function getTabDisplayLabel(sym) {
    if (sym === 'XAUUSDT') return '黄金 XAU';
    if (sym === 'XAGUSDT') return '白银 XAG';
    if (sym === '^IXIC') return '纳指';
    if (sym === '^GSPC') return '标普500';
    if (sym === '^DJI') return '道琼斯';
    return sym.endsWith('USDT') ? sym.slice(0, -4) : sym;
  }

  let dragTabSym = null;
  function renderPinnedTabs() {
    if (!el.coreWatchlist) return;
    const tabs = getActivePinnedTabs();
    const frag = document.createDocumentFragment();
    tabs.forEach((sym) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `core-tab${sym === state.symbol ? ' active' : ''}${sym === 'XAUUSDT' ? ' gold-tab' : ''}`;
      btn.dataset.sym = sym;
      btn.draggable = true;
      btn.title = `${sym}（拖动可排序，点 × 可移除）`;

      const lbl = document.createElement('span');
      lbl.textContent = getTabDisplayLabel(sym);
      btn.appendChild(lbl);

      if (tabs.length > 1) {
        const closeEl = document.createElement('span');
        closeEl.className = 'tab-close';
        closeEl.dataset.removeSym = sym;
        closeEl.title = `从标签栏移除 ${sym}`;
        closeEl.textContent = '×';
        btn.appendChild(closeEl);
      }

      btn.addEventListener('dragstart', (e) => {
        dragTabSym = sym;
        btn.classList.add('dragging');
        e.dataTransfer.effectAllowed = 'move';
        try { e.dataTransfer.setData('text/plain', sym); } catch (_) {}
      });
      btn.addEventListener('dragover', (e) => {
        e.preventDefault();
        if (dragTabSym && dragTabSym !== sym) {
          btn.classList.add('drag-over');
        }
      });
      btn.addEventListener('dragleave', () => {
        btn.classList.remove('drag-over');
      });
      btn.addEventListener('drop', (e) => {
        e.preventDefault();
        btn.classList.remove('drag-over');
        if (!dragTabSym || dragTabSym === sym) return;
        const arr = getActivePinnedTabs();
        const fromIdx = arr.indexOf(dragTabSym);
        const toIdx = arr.indexOf(sym);
        if (fromIdx < 0 || toIdx < 0) return;
        arr.splice(fromIdx, 1);
        arr.splice(toIdx, 0, dragTabSym);
        persistPrefs();
        renderPinnedTabs();
      });
      btn.addEventListener('dragend', () => {
        dragTabSym = null;
        el.coreWatchlist.querySelectorAll('.core-tab').forEach((b) => b.classList.remove('dragging', 'drag-over'));
      });

      frag.appendChild(btn);
    });
    el.coreWatchlist.innerHTML = '';
    el.coreWatchlist.appendChild(frag);
  }

  function removePinnedTab(sym) {
    const arr = getActivePinnedTabs();
    if (arr.length <= 1) {
      showToast('至少保留 1 个快捷标签', true);
      return;
    }
    const nextArr = arr.filter((s) => s !== sym);
    setActivePinnedTabs(nextArr);
    persistPrefs();
    renderPinnedTabs();
    if (state.symbol === sym && nextArr.length) {
      const next = nextArr[0];
      const found = state.symbolCatalog.find((s) => s.symbol === next);
      selectSymbol(next, found ? found.tickSize : null);
    }
  }

  function renderSymbolList() {
    const query = el.symbolSearchInput.value.trim().toUpperCase();
    const mkt = state.modalMarket || state.market;
    if (state.catalogLoadingMarket === mkt && !state.symbolCatalog.length) {
      el.symbolListContainer.innerHTML = `<div class="symbol-list-empty">${mkt === 'us' ? '正在加载热门美股 / ETF 行情...' : '正在加载币安全量交易对...'}</div>`;
      return;
    }
    let items = state.symbolCatalog.slice();

    if (mkt === 'us' && query && state.usRemoteSearch.length) {
      const seen = new Set(items.map((x) => x.symbol));
      state.usRemoteSearch.forEach((r) => {
        if (!seen.has(r.symbol)) {
          items.push(r);
          seen.add(r.symbol);
        }
      });
    }

    if (state.symbolFilter === 'tradfi') {
      items = items.filter((s) => s.isTradFi);
    } else if (state.symbolFilter === 'gainers') {
      items.sort((a, b) => b.priceChangePct - a.priceChangePct);
    } else if (state.symbolFilter === 'losers') {
      items.sort((a, b) => a.priceChangePct - b.priceChangePct);
    }

    if (query) {
      items = items.filter(
        (s) =>
          s.symbol.includes(query) ||
          s.baseAsset.includes(query) ||
          (s.cnName && s.cnName.toUpperCase().includes(query))
      );
      items.sort((a, b) => {
        const aExact = a.baseAsset === query || a.symbol === query ? 2 : a.baseAsset.startsWith(query) ? 1 : 0;
        const bExact = b.baseAsset === query || b.symbol === query ? 2 : b.baseAsset.startsWith(query) ? 1 : 0;
        if (aExact !== bExact) return bExact - aExact;
        return (b.quoteVolume || 0) - (a.quoteVolume || 0);
      });
    }

    if (!items.length) {
      el.symbolListContainer.innerHTML = `<div class="symbol-list-empty">${mkt === 'us' ? '正在全网搜索美股代码，请稍候或输入准确美股代码（如 NVDA / AAPL / SPY）...' : '未找到匹配的币安交易对'}</div>`;
      return;
    }

    const activeTabs = mkt === 'us' ? state.usPinnedTabs : state.pinnedTabs;
    const fragment = document.createDocumentFragment();
    const slice = items.slice(0, 150);
    for (const s of slice) {
      const row = document.createElement('div');
      row.className = `symbol-row ${mkt === state.market && s.symbol === state.symbol ? 'selected' : ''}`;
      const isPinned = activeTabs.includes(s.symbol);
      const isFav = isInWatchlist(mkt, s.symbol);
      const chgClass = s.priceChangePct >= 0 ? 'up' : 'down';
      const priceStr = !s.lastPrice
        ? '--'
        : s.lastPrice >= 100
          ? s.lastPrice.toFixed(2)
          : s.lastPrice >= 1
            ? s.lastPrice.toFixed(4)
            : s.lastPrice.toFixed(6);
      const subQuote = mkt === 'us' ? (s.cnName || 'USD') : '/USDT';
      const chgTxt = s.lastPrice ? `${s.priceChangePct >= 0 ? '+' : ''}${s.priceChangePct.toFixed(2)}%` : '--';
      const volTxt = s.quoteVolume ? `$${fmtCompact(s.quoteVolume)}` : (s.category || 'US');

      row.innerHTML = `
        <div class="sym-name-cell">
          <button type="button" class="fav-wl-btn ${isFav ? 'active' : ''}" data-fav="${s.symbol}" title="${isFav ? '从自选移除' : '加入右侧自选'}">${isFav ? '★' : '☆'}</button>
          <button type="button" class="pin-tab-btn ${isPinned ? 'pinned' : ''}" data-pin="${s.symbol}" title="${isPinned ? '从底部标签栏移除' : '添加到下方快捷标签栏'}">${isPinned ? '✓' : '＋'}</button>
          <span class="sym-base">${s.baseAsset}</span>
          <span class="sym-quote">${subQuote}</span>
        </div>
        <div class="right">${priceStr}</div>
        <div class="right sym-chg ${chgClass}">${chgTxt}</div>
        <div class="right sym-vol">${volTxt}</div>
      `;

      row.addEventListener('pointerenter', () => {
        feed.prefetchChart(mkt, s.symbol, state.interval, state.usPrePost);
      });
    row.addEventListener('click', (e) => {
        const favBtn = e.target.closest('.fav-wl-btn');
        if (favBtn) {
          e.stopPropagation();
          toggleWatchlistItem(mkt, favBtn.dataset.fav);
          renderSymbolList();
          return;
        }
        const pinBtn = e.target.closest('.pin-tab-btn');
        if (pinBtn) {
          e.stopPropagation();
          const sym = pinBtn.dataset.pin;
          const arr = mkt === 'us' ? state.usPinnedTabs : state.pinnedTabs;
          if (arr.includes(sym)) {
            if (arr.length <= 1) {
              showToast('至少保留 1 个快捷标签', true);
            } else {
              const nextArr = arr.filter((x) => x !== sym);
              if (mkt === 'us') state.usPinnedTabs = nextArr;
              else state.pinnedTabs = nextArr;
              persistPrefs();
              renderPinnedTabs();
            }
          } else {
            arr.push(sym);
            persistPrefs();
            renderPinnedTabs();
            showToast(`已将 ${getTabDisplayLabel(sym)} 添加到下方标签栏`);
          }
          renderSymbolList();
          return;
        }
        if (state.symbolModalPushMode) {
          addToPushList(mkt, s.symbol);
        } else if (state.symbolModalWatchlistMode) {
          addToWatchlist(mkt, s.symbol);
        }
        if (state.symbolModalAddMode) {
          const arr = mkt === 'us' ? state.usPinnedTabs : state.pinnedTabs;
          if (!arr.includes(s.symbol)) {
            arr.push(s.symbol);
            persistPrefs();
            renderPinnedTabs();
            showToast(`已添加 ${getTabDisplayLabel(s.symbol)} 到下方快捷标签`);
          }
        }
        if (mkt !== state.market) {
          switchMarketAndSymbol(mkt, s.symbol, s.tickSize);
        } else {
          selectSymbol(s.symbol, s.tickSize);
        }
        closeSymbolModal();
      });
      fragment.appendChild(row);
    }

    el.symbolListContainer.innerHTML = '';
    el.symbolListContainer.appendChild(fragment);
  }

  function updateSymbolModalPlaceholder() {
    const mkt = state.modalMarket || state.market;
    if (state.symbolModalPushMode) {
      el.symbolSearchInput.placeholder = mkt === 'us'
        ? '搜索美股/ETF 加入 Telegram 推送列表...'
        : `搜索币安${getMarketDisplayLabel(mkt)}交易对加入 Telegram 推送列表...`;
    } else if (state.symbolModalWatchlistMode) {
      el.symbolSearchInput.placeholder = mkt === 'us'
        ? '搜索美股/ETF 加入自选（点 ★ 批量收藏，或点击直接切换）...'
        : `搜索币安${getMarketDisplayLabel(mkt)}交易对加入自选（点 ★ 批量收藏）...`;
    } else if (state.symbolModalAddMode) {
      el.symbolSearchInput.placeholder = mkt === 'us'
        ? '搜索任意美股/ETF 添加到下方标签（如 NVDA / AAPL / 英伟达 / SPY）...'
        : '搜索并点击交易对，直接添加到下方快捷标签栏...';
    } else {
      el.symbolSearchInput.placeholder = mkt === 'us'
        ? '搜索全部美股/ETF/指数，如 NVDA / AAPL / TSLA / SPY / 英伟达...'
        : `搜索全部币安${getMarketDisplayLabel(mkt)}交易对，如 BTC / XAU / ETH / SOL / PEPE...`;
    }
  }

  function openSymbolModal(addToTab = false, forWatchlist = false, presetMarket = null, forPush = false) {
    state.symbolModalAddMode = Boolean(addToTab);
    state.symbolModalWatchlistMode = Boolean(forWatchlist);
    state.symbolModalPushMode = Boolean(forPush);
    state.modalMarket = presetMarket && ['futures', 'spot', 'us'].includes(presetMarket) ? presetMarket : state.market;
    state.usRemoteSearch = [];
    if (el.modalMarketGroup) {
      el.modalMarketGroup.querySelectorAll('button').forEach((b) => {
        b.classList.toggle('active', b.dataset.modalMarket === state.modalMarket);
      });
    }
    updateSymbolModalPlaceholder();
    el.symbolModalBackdrop.classList.remove('hidden');
    el.symbolSearchInput.value = '';
    el.symbolSearchInput.focus();
    ensureSymbolCatalog(false, state.modalMarket);
  }

  function closeSymbolModal() {
    state.symbolModalAddMode = false;
    state.symbolModalWatchlistMode = false;
    state.symbolModalPushMode = false;
    el.symbolModalBackdrop.classList.add('hidden');
  }

  function formatDisplaySymbol(sym) {
    if (state.market === 'us') return sym;
    return sym.endsWith('USDT') ? `${sym.slice(0, -4)}/USDT` : sym;
  }

  function selectSymbol(symbol, tickSize = null, skipSavePrev = false) {
    if (!skipSavePrev && state.symbol !== symbol) {
      saveCurrentSymbolProfile(false);
    }
    state.symbol = symbol;
    if (state.market === 'us') state.lastUsSymbol = symbol;
    else state.lastCryptoSymbol = symbol;
    state.tickSize = tickSize;
    el.activeSymbolName.textContent = formatDisplaySymbol(symbol);
    applySymbolProfileSettings(state.market, state.symbol);
    syncActivePinnedTab();
    syncActiveWatchlistRow();
    persistPrefs(false);
    loadMarket();
  }

  // ---------------- Panel UI Sync ----------------
  function syncInputsFromState() {
    el.accountBalance.value = state.accountBalance;
    el.riskLimitPct.value = state.riskLimitPct;
    el.marginInput.value = state.margin;
    el.leverageInput.value = state.leverage;
    el.notionalInput.value = state.notional;
    el.qtyInput.value = state.fixedQty;
    el.feeRateInput.value = state.feeRatePct;
    el.includeFeeToggle.checked = state.includeFee;
    el.showLiqToggle.checked = state.showLiq;
    el.showRiskLineToggle.checked = state.showRiskLine;
    el.showRRulerToggle.checked = state.showRRuler;
    el.pyrRatioPills.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.ratio === state.pyrRatio));
    el.ema21Toggle.checked = state.showEma[21];
    el.ema55Toggle.checked = state.showEma[55];
    el.ema200Toggle.checked = state.showEma[200];
    el.td9Toggle.checked = state.showTd9;
    el.pdhToggle.checked = state.showPdh;
    el.bollToggle.checked = state.showBoll;
    if (el.bollPeriodInput) el.bollPeriodInput.value = state.bollParams?.period || 400;
    if (el.bollMultInput) el.bollMultInput.value = state.bollParams?.mult || 2;
    if (el.vwapToggle) el.vwapToggle.checked = state.showVwap;
    if (el.vwapAnchorSelect) el.vwapAnchorSelect.value = state.vwapParams?.anchor || 'auto';
    if (el.vwapPeriodInput) el.vwapPeriodInput.value = state.vwapParams?.period || 20;
    if (el.vwapPeriodField) el.vwapPeriodField.classList.toggle('hidden', (state.vwapParams?.anchor || 'auto') !== 'rolling');
    if (el.vwapBand1Toggle) el.vwapBand1Toggle.checked = Boolean(state.vwapParams?.band1);
    if (el.vwapBand2Toggle) el.vwapBand2Toggle.checked = Boolean(state.vwapParams?.band2);
    if (el.oiWrap) el.oiWrap.classList.toggle('hidden', state.market !== 'futures');
    if (el.oiToggle) el.oiToggle.checked = state.showOi;
    if (el.oiUnitSelect) el.oiUnitSelect.value = state.oiParams?.unit || 'usdt';
    if (el.oiMaToggle) el.oiMaToggle.checked = Boolean(state.oiParams?.showMa);
    if (el.oiMaPeriodInput) el.oiMaPeriodInput.value = state.oiParams?.maPeriod || 20;
    if (el.usPrePostToggle) el.usPrePostToggle.checked = Boolean(state.usPrePost);
    if (el.usPrePostWrap) el.usPrePostWrap.classList.toggle('hidden', state.market !== 'us');
    if (el.obvToggle) el.obvToggle.checked = state.showObv;
    if (el.rsiToggle) el.rsiToggle.checked = state.showRsi;
    if (el.obvMaToggle) el.obvMaToggle.checked = Boolean(state.obvParams.showMa);
    if (el.obvMaTypeSelect) el.obvMaTypeSelect.value = state.obvParams.maType || 'EMA';
    if (el.obvMaPeriodInput) el.obvMaPeriodInput.value = state.obvParams.maPeriod || 20;
    const rLines = state.rsiParams.lines || [];
    if (el.rsi1Toggle && rLines[0]) { el.rsi1Toggle.checked = Boolean(rLines[0].enabled); el.rsi1PeriodInput.value = rLines[0].period; }
    if (el.rsi2Toggle && rLines[1]) { el.rsi2Toggle.checked = Boolean(rLines[1].enabled); el.rsi2PeriodInput.value = rLines[1].period; }
    if (el.rsi3Toggle && rLines[2]) { el.rsi3Toggle.checked = Boolean(rLines[2].enabled); el.rsi3PeriodInput.value = rLines[2].period; }
    if (el.rsiObInput) el.rsiObInput.value = state.rsiParams.ob ?? 80;
    if (el.rsiOsInput) el.rsiOsInput.value = state.rsiParams.os ?? 20;
    el.logScaleBtn.classList.toggle('active', state.scaleMode === 'log');
    el.autoScaleBtn.classList.toggle('active', state.autoScaleY);
    el.railMagnetBtn.classList.toggle('active', state.magnet);
    updateCandleStyleBtnUI();
    document.body.dataset.theme = state.chartTheme;
    el.themeToggleBtn.textContent = state.chartTheme === 'light' ? '☀️' : '🌙';
    if (el.gridToggleBtn) {
      el.gridToggleBtn.classList.toggle('active', state.showGrid);
      el.gridToggleBtn.title = state.showGrid ? '隐藏 K 线背景网格线' : '显示 K 线背景网格线';
    }
    syncRightLayout(false);
    el.activeSymbolName.textContent = formatDisplaySymbol(state.symbol);
    updateToolControlStates();

    // Sync active buttons from saved prefs
    el.marketTypeGroup.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.market === state.market));
    renderPinnedTabs();
    renderWatchlistPanel();
    el.calcModeGroup.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.mode === state.calcMode));
    el.exceedModeGroup.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.exceed === state.exceedMode));
    el.sizingTypeGroup.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.sizing === state.sizingType));
    el.riskQuickPills.querySelectorAll('button').forEach((b) => b.classList.toggle('active', Number(b.dataset.risk) === state.riskLimitPct));
    el.levQuickPills.querySelectorAll('button').forEach((b) => b.classList.toggle('active', Number(b.dataset.lev) === state.leverage));

    // Sync interval buttons + extra select
    let matchedPrimary = false;
    el.intervalGroup.querySelectorAll('button').forEach((b) => {
      const match = b.dataset.interval === state.interval;
      b.classList.toggle('active', match);
      if (match) matchedPrimary = true;
    });
    if (!matchedPrimary) {
      el.extraIntervalSelect.value = state.interval;
      el.extraIntervalSelect.classList.add('active');
    } else {
      el.extraIntervalSelect.value = '';
      el.extraIntervalSelect.classList.remove('active');
    }
  }

  function updatePanelUI() {
    const balance = Math.max(1, Number(state.accountBalance) || 1000);
    const riskPct = Math.max(0.1, Number(state.riskLimitPct) || 5);
    const maxRiskU = balance * (riskPct / 100);
    el.maxRiskUsdtLabel.textContent = `${fmtUsdt(maxRiskU)} U`;
    el.riskLinePriceLabel.textContent = `${riskPct}% 风险上限价`;

    const isFixedPos = state.calcMode === 'fixed_position';
    el.modeBadge.textContent = isFixedPos ? '仓位锁定 · 亏损可变' : '风险锁定 · Qty自动';
    el.exceedBehaviorBox.classList.toggle('hidden', !isFixedPos);
    el.positionConfigCard.classList.toggle('dimmed', !isFixedPos);
    if (el.accountBalance) {
      el.accountBalance.readOnly = isFixedPos;
      el.accountBalance.classList.toggle('readonly-anchored', isFixedPos);
    }
    if (el.balanceAnchorTag) {
      el.balanceAnchorTag.textContent = isFixedPos ? '锚定仓位' : '可编辑';
    }
    const isSpotMarket = state.market === 'spot';
    if (isSpotMarket && state.sizingType === 'margin') {
      state.sizingType = 'notional';
      el.sizingTypeGroup.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.sizing === 'notional'));
    }
    const marginTabBtn = el.sizingTypeGroup.querySelector('[data-sizing="margin"]');
    if (marginTabBtn) marginTabBtn.classList.toggle('hidden', isSpotMarket);

    el.paneMargin.classList.toggle('hidden', state.sizingType !== 'margin');
    el.paneNotional.classList.toggle('hidden', state.sizingType !== 'notional');
    el.paneQty.classList.toggle('hidden', state.sizingType !== 'qty');
    el.sharedLeverageBox.classList.toggle('hidden', isSpotMarket);

    const m = computeMetrics();
    if (m) el.maxRiskUsdtLabel.textContent = `${fmtUsdt(m.maxRiskUsdt)} U`;
    const levNow = Math.max(1, isSpotMarket ? 1 : (Number(state.leverage) || 1));
    const refPriceNow = m ? m.entry : (state.candles.length ? state.candles[state.candles.length - 1].close : 0);
    const notionalNow = m ? m.notional : (Number(state.notional) || Number(state.accountBalance) || 0);
    const marginNow = m ? m.requiredMargin : (notionalNow / levNow);
    const qtyNow = m ? m.qty : (refPriceNow > 0 ? notionalNow / refPriceNow : 0);
    const unitNow = getBaseAssetUnit();
    const qtyTagNow = qtyNow > 0 ? ` · ${fmtQty(qtyNow)} ${unitNow}` : '';
    if (el.notionalMarginHint) {
      el.notionalMarginHint.textContent = isSpotMarket
        ? `1x 全额 ${fmtUsdt(marginNow)} U${qtyTagNow}`
        : `保证金 ${fmtUsdt(marginNow)} U${qtyTagNow}`;
    }
    if (el.marginNotionalHint) {
      el.marginNotionalHint.textContent = `开仓 ${fmtUsdt(notionalNow)} U${qtyTagNow}`;
    }
    if (el.qtyNotionalHint) {
      el.qtyNotionalHint.textContent = isSpotMarket
        ? `开仓 ${fmtUsdt(notionalNow)} U`
        : `开仓 ${fmtUsdt(notionalNow)} U · 保 ${fmtUsdt(marginNow)} U`;
    }
    // Keep synced inputs fresh when sizingType === 'qty' and Entry price changes
    if (m && isFixedPos && state.sizingType === 'qty') {
      const rNotional = Number(m.notional.toFixed(2));
      const rMargin = Number(m.requiredMargin.toFixed(2));
      state.notional = rNotional;
      state.accountBalance = rNotional;
      state.margin = rMargin;
      if (document.activeElement !== el.accountBalance) el.accountBalance.value = rNotional;
      if (document.activeElement !== el.notionalInput) el.notionalInput.value = rNotional;
      if (document.activeElement !== el.marginInput) el.marginInput.value = rMargin;
    }

    updateToolControlStates();
    if (!m) {
      el.posNotionalPreview.textContent = '名义 ≈ -- U';
      el.riskStatusTag.textContent = '未画框';
      el.riskStatusTag.className = 'risk-status-tag safe';
      el.riskPctDisplay.textContent = '--';
      el.riskPctDisplay.style.color = '';
      el.riskMeterFill.style.width = '0%';
      el.riskAlertBanner.className = 'risk-alert-banner';
      el.riskAlertBanner.textContent = '点击「做多 / 做空」放置风控框';
      el.tpPriceInput.value = '';
      el.entryPriceInput.value = '';
      el.slPriceInput.value = '';
      el.tpPriceInput.classList.remove('is-invalid');
      el.entryPriceInput.classList.remove('is-invalid');
      el.slPriceInput.classList.remove('is-invalid');
      el.metricSideRR.textContent = '--';
      el.metricQty.textContent = '--';
      if (el.metricLev) el.metricLev.textContent = '--';
      el.metricTp.textContent = '--';
      el.metricSl.textContent = '--';
      el.metricRiskPrice.textContent = '--';
      el.metricLiq.textContent = '--';
      el.metricLiq.className = '';
      el.metricFee.textContent = '--';
      if (el.atrStopBadge) {
        el.atrStopBadge.textContent = '--';
        el.atrStopBadge.style.color = '';
        el.atrStopBadge.title = '当前止损距离与 ATR(14) 比值';
      }
      if (el.pyrP1) {
        el.pyrP1.textContent = '--';
        el.pyrN1.textContent = '--';
        el.pyrAvg1.textContent = '--';
        el.pyrP2.textContent = '--';
        el.pyrN2.textContent = '--';
        el.pyrAvg2.textContent = '--';
        el.pyrP3.textContent = '--';
        el.pyrN3.textContent = '--';
        el.pyrAvg3.textContent = '--';
        el.pyrRow2.classList.remove('unlocked');
        el.pyrRow3.classList.remove('unlocked');
        el.rollUnlockBadge.textContent = '未画框';
        el.rollUnlockBadge.className = 'roll-badge locked';
        if (el.heroRollBadge) el.heroRollBadge.className = 'hero-roll-pill hidden';
        if (el.railRollBadge) el.railRollBadge.className = 'rail-badge hidden';
        el.pyrTotalPos.textContent = '--';
        el.pyrBreakeven.textContent = '--';
        el.pyrCombinedTp.textContent = '--';
      }
      if (el.fabRiskText) el.fabRiskText.textContent = '风控';
      if (el.panelRestoreFab) el.panelRestoreFab.classList.remove('danger');
      const curWlRef = wlRowDomMap.get(`${state.market}:${state.symbol}`);
      if (curWlRef) applyWatchlistSignalDom(curWlRef.sigEl, null);
      return;
    }

    if (isSpotMarket) {
      el.posNotionalPreview.textContent = `1x 现货 · ${fmtUsdtCompact(m.notional)} U`;
    } else if (state.sizingType === 'margin') {
      el.posNotionalPreview.textContent = `名义 ≈ ${fmtUsdtCompact(m.notional)} U (${m.effLeverage.toFixed(0)}x)`;
    } else {
      el.posNotionalPreview.textContent = `保证金 ≈ ${fmtUsdtCompact(m.requiredMargin)} U (${m.effLeverage.toFixed(0)}x)`;
    }

    if (document.activeElement !== el.tpPriceInput) {
      el.tpPriceInput.value = fmtPriceRaw(m.tp);
      el.tpPriceInput.classList.remove('is-invalid');
    }
    if (document.activeElement !== el.entryPriceInput) {
      el.entryPriceInput.value = fmtPriceRaw(m.entry);
      el.entryPriceInput.classList.remove('is-invalid');
    }
    if (document.activeElement !== el.slPriceInput) {
      el.slPriceInput.value = fmtPriceRaw(m.sl);
      el.slPriceInput.classList.remove('is-invalid');
    }

    // Risk Gauge vs Account Max Risk Limit (threshold sits at 50% = riskLimitPct)
    const gaugeMaxPct = Math.max(riskPct * 2, 1);
    const fillRatio = Math.min(100, Math.max(0, (m.slAccPct / gaugeMaxPct) * 100));
    el.riskMeterThreshold.style.left = '50%';
    el.riskMeterFill.style.width = `${fillRatio}%`;
    el.riskPctDisplay.textContent = `-${m.slAccPct.toFixed(2)}% (-${fmtUsdt(m.slLossNet)} U)`;

    if (m.liqBeforeSl && m.isOverRisk) {
      const overRiskPct = Math.max(0, m.slAccPct - riskPct);
      el.riskMeterFill.style.background = '#f6465d';
      el.riskPctDisplay.style.color = '#f6465d';
      el.riskStatusTag.textContent = '⚡ 先强平后止损';
      el.riskStatusTag.className = 'risk-status-tag danger';
      el.riskAlertBanner.className = 'risk-alert-banner danger';
      el.riskAlertBanner.textContent = `⚡ 强平(${fmtPrice(m.liqPrice)})早于止损 · 超限 -${overRiskPct.toFixed(2)}%`;
    } else if (m.liqBeforeSl) {
      el.riskMeterFill.style.background = '#f6465d';
      el.riskPctDisplay.style.color = '#f6465d';
      el.riskStatusTag.textContent = '⚡ 先强平后止损';
      el.riskStatusTag.className = 'risk-status-tag danger';
      el.riskAlertBanner.className = 'risk-alert-banner danger';
      el.riskAlertBanner.textContent = `⚡ 强平价 (${fmtPrice(m.liqPrice)}) 早于止损，将先爆仓！`;
    } else if (m.isOverRisk) {
      const overRiskPct = Math.max(0, m.slAccPct - riskPct);
      el.riskMeterFill.style.background = '#f6465d';
      el.riskPctDisplay.style.color = '#f6465d';
      el.riskStatusTag.textContent = `⚠️ 超限 -${overRiskPct.toFixed(2)}%`;
      el.riskStatusTag.className = 'risk-status-tag danger';
      el.riskAlertBanner.className = 'risk-alert-banner danger';
      el.riskAlertBanner.textContent = `⚠️ 超出 ${riskPct}% 上限 -${overRiskPct.toFixed(2)}% (-${fmtUsdt(m.overRiskUsdt)} U)`;
    } else if (m.slAccPct >= riskPct * 0.85) {
      el.riskMeterFill.style.background = '#f0b90b';
      el.riskPctDisplay.style.color = '#f0b90b';
      el.riskStatusTag.textContent = '接近上限';
      el.riskStatusTag.className = 'risk-status-tag warn';
      const remainU = Math.max(0, m.maxRiskUsdt - m.slLossNet);
      el.riskAlertBanner.className = 'risk-alert-banner warn';
      el.riskAlertBanner.textContent = `接近 ${riskPct}% 上限 · 余 ${fmtUsdt(remainU)} U`;
    } else {
      el.riskMeterFill.style.background = '#0ecb81';
      el.riskPctDisplay.style.color = '#0ecb81';
      el.riskStatusTag.textContent = '安全范围';
      el.riskStatusTag.className = 'risk-status-tag safe';
      const remainU = Math.max(0, m.maxRiskUsdt - m.slLossNet);
      el.riskAlertBanner.className = 'risk-alert-banner';
      el.riskAlertBanner.textContent = `距 ${riskPct}% 上限余 ${fmtUsdt(remainU)} U`;
    }

    el.metricSideRR.textContent = `${m.side === 'long' ? '做多 Long' : '做空 Short'} · R/R ${m.rr.toFixed(2)}`;
    if (el.fabRiskText) el.fabRiskText.textContent = `-${m.slAccPct.toFixed(1)}% · ${m.rr.toFixed(1)}R`;
    if (el.panelRestoreFab) el.panelRestoreFab.classList.toggle('danger', Boolean(m.isOverRisk || m.liqBeforeSl));
    el.metricQty.textContent = `${fmtUsdtCompact(m.notional)} U (${fmtQty(m.qty)} ${unitNow})`;
    el.metricQty.title = `开仓名义 ${fmtUsdt(m.notional)} U · 数量 ${fmtQty(m.qty)} ${unitNow} · 现价市值 ${fmtUsdt(m.liveMarkNotional)} U · 实时浮盈 ${fmtUsdt(m.livePnlNet, true)} U (${m.liveRoePct >= 0 ? '+' : ''}${m.liveRoePct.toFixed(2)}% ROE)`;
    if (el.metricLev) {
      const levVal = state.market === 'spot' ? 1 : Math.max(1, Number(m.effLeverage || state.leverage || 1));
      const levStr = Number.isInteger(levVal) ? String(levVal) : levVal.toFixed(1);
      el.metricLev.textContent = state.market === 'spot'
        ? `1x 现货 (保证金 ${fmtUsdtCompact(m.requiredMargin)} U)`
        : `${levStr}x (保证金 ${fmtUsdtCompact(m.requiredMargin)} U)`;
      el.metricLev.title = `杠杆 ${levStr}x · 所需保证金 ${fmtUsdt(m.requiredMargin)} U`;
    }
    el.metricTp.textContent = `${fmtUsdt(m.tpNet, true)}U · ${m.tpInR >= 0 ? '+' : ''}${m.tpInR.toFixed(2)}R (+${Math.abs(m.tpMovePct).toFixed(2)}%)`;
    el.metricTp.title = el.metricTp.textContent;
    el.metricSl.textContent = `-${fmtUsdt(m.slLossNet)}U · -${m.slInR.toFixed(2)}R (-${Math.abs(m.slMovePct).toFixed(2)}%)`;
    el.metricSl.title = el.metricSl.textContent;
    el.metricRiskPrice.textContent = m.riskLimitPrice !== null ? fmtPrice(m.riskLimitPrice) : '--';

    // Always reveal Liq row when liquidation precedes SL (hard safety override!)
    el.metricLiqRow.classList.toggle('hidden', !state.showLiq && !m.liqBeforeSl);
    if (m.liqPrice !== null) {
      el.metricLiq.textContent = m.liqBeforeSl ? `⚠️ ${fmtPrice(m.liqPrice)} (先强平!)` : fmtPrice(m.liqPrice);
      el.metricLiq.className = m.liqBeforeSl ? 'text-red' : 'text-amber';
    } else {
      el.metricLiq.textContent = state.market === 'spot' ? '现货无强平' : '无强平 (1x)';
      el.metricLiq.className = 'muted-val';
    }

    // Keep active symbol's watchlist signal badge synced in real time when dragging TP/Entry/SL
    const curWlRef = wlRowDomMap.get(`${state.market}:${state.symbol}`);
    if (curWlRef) {
      const lastP = state.candles.length ? state.candles[state.candles.length - 1].close : (wlQuoteMap.get(`${state.market}:${state.symbol}`)?.lastPrice || 0);
      applyWatchlistSignalDom(curWlRef.sigEl, computeWatchlistSignal(state.market, state.symbol, lastP));
    }

    el.metricFeeRow.classList.toggle('hidden', !state.includeFee);
    el.metricFee.textContent = `SL端 ${fmtUsdt(m.slFee)} U / TP端 ${fmtUsdt(m.tpFee)} U`;

    // ATR Stop Width Badge
    if (m.slAtrRatio !== null) {
      el.atrStopBadge.textContent = `SL ≈ ${m.slAtrRatio.toFixed(1)}×ATR`;
      el.atrStopBadge.style.color = m.slAtrRatio < 0.8 ? '#f6465d' : m.slAtrRatio < 1.2 ? '#f0b90b' : '#0ecb81';
      el.atrStopBadge.title =
        m.slAtrRatio < 0.8
          ? `当前止损偏窄 (${m.slAtrRatio.toFixed(2)}×ATR14)，易被正常波动插针扫损`
          : `当前止损宽度为 ${m.slAtrRatio.toFixed(2)} 倍 ATR(14) (${fmtPrice(m.atr14)})`;
    } else {
      el.atrStopBadge.textContent = 'ATR: --';
      el.atrStopBadge.style.color = '';
    }

    // Update 5:3:2 Pyramid Rolling Plan Card
    const pyr = m.pyramid;
    const fmtPyrAmt = (v, prefix = '') => {
      if (!Number.isFinite(v)) return '--';
      // Drop cents for >=10,000 U so 4-column table stays crisp without clipping (exact value in title)
      if (Math.abs(v) >= 10000) {
        return `${prefix}${Math.round(v).toLocaleString('en-US')}U`;
      }
      return `${prefix}${fmtUsdtCompact(v)}U`;
    };
    el.pyrTag1.textContent = `①底仓(${pyr.s1.share})`;
    el.pyrP1.textContent = fmtPrice(pyr.s1.price);
    el.pyrN1.textContent = fmtPyrAmt(pyr.s1.addUsdt);
    el.pyrN1.title = `底仓名义价值 ${fmtUsdt(pyr.s1.addUsdt)} U`;
    el.pyrAvg1.textContent = fmtPrice(pyr.s1.avgPrice);

    el.pyrTag2.textContent = `②+${pyr.s2.k}R(${pyr.s2.share})`;
    el.pyrP2.textContent = fmtPrice(pyr.s2.price);
    el.pyrN2.textContent = fmtPyrAmt(pyr.s2.addUsdt, '+');
    el.pyrN2.title = `+${pyr.s2.k}R 加仓 ${fmtUsdt(pyr.s2.addUsdt)} U`;
    el.pyrAvg2.textContent = fmtPrice(pyr.s2.avgPrice);
    el.pyrRow2.classList.toggle('unlocked', pyr.s2.unlocked);

    el.pyrTag3.textContent = `③+${pyr.s3.k}R(${pyr.s3.share})`;
    el.pyrP3.textContent = fmtPrice(pyr.s3.price);
    el.pyrN3.textContent = fmtPyrAmt(pyr.s3.addUsdt, '+');
    el.pyrN3.title = `+${pyr.s3.k}R 加仓 ${fmtUsdt(pyr.s3.addUsdt)} U`;
    el.pyrAvg3.textContent = fmtPrice(pyr.s3.avgPrice);
    el.pyrRow3.classList.toggle('unlocked', pyr.s3.unlocked);

    if (pyr.s3.unlocked) {
      el.rollUnlockBadge.textContent = `已触及 +${pyr.s3.k}R`;
      el.rollUnlockBadge.className = 'roll-badge unlocked';
      if (el.heroRollBadge) {
        el.heroRollBadge.textContent = `+${pyr.s3.k}R可加`;
        el.heroRollBadge.className = 'hero-roll-pill tier-3r';
      }
      if (el.railRollBadge) {
        el.railRollBadge.textContent = `${pyr.s3.k}R`;
        el.railRollBadge.className = 'rail-badge tier-3r';
      }
    } else if (pyr.s2.unlocked) {
      el.rollUnlockBadge.textContent = `已触及 +${pyr.s2.k}R`;
      el.rollUnlockBadge.className = 'roll-badge unlocked';
      if (el.heroRollBadge) {
        el.heroRollBadge.textContent = `+${pyr.s2.k}R可加`;
        el.heroRollBadge.className = 'hero-roll-pill tier-2r';
      }
      if (el.railRollBadge) {
        el.railRollBadge.textContent = `${pyr.s2.k}R`;
        el.railRollBadge.className = 'rail-badge tier-2r';
      }
    } else {
      el.rollUnlockBadge.textContent = `等待 +${pyr.s2.k}R`;
      el.rollUnlockBadge.className = 'roll-badge locked';
      if (el.heroRollBadge) el.heroRollBadge.className = 'hero-roll-pill hidden';
      if (el.railRollBadge) el.railRollBadge.className = 'rail-badge hidden';
    }

    el.pyrTotalPos.textContent = `${fmtUsdtCompact(pyr.totalUsdt)}U / 保 ${fmtUsdtCompact(pyr.totalMargin)}U`;
    el.pyrTotalPos.title = `满仓总仓位 ${fmtUsdt(pyr.totalUsdt)} U · 保证金 ${fmtUsdt(pyr.totalMargin)} U`;
    el.pyrBreakeven.textContent = `${fmtPrice(pyr.s2.avgPrice)} / ${fmtPrice(pyr.s3.avgPrice)}`;
    el.pyrBreakeven.title = `二枪均价 ${fmtPrice(pyr.s2.avgPrice)} · 三枪均价 ${fmtPrice(pyr.s3.avgPrice)}`;
    el.pyrCombinedTp.textContent = `${fmtUsdt(pyr.combinedTpPnl, true)}U · +${pyr.combinedTpR.toFixed(1)}R (${pyr.activeTiersAtTp}枪)`;
    el.pyrCombinedTp.title = el.pyrCombinedTp.textContent;
  }

  function syncRangeHlBtnUI() {
    if (!el.rangeHlBtn) return;
    el.rangeHlBtn.classList.toggle('active', state.drawMode === 'rangehl');
    el.rangeHlBtn.classList.toggle('has-items', state.drawings.some((d) => d.type === 'rangehl'));
  }

  function setDrawMode(mode) {
    state.drawMode = mode;
    if (mode !== 'trendline' && mode !== 'fib' && mode !== 'rect' && mode !== 'rangehl') state.pendingDraw = null;
    if (mode !== 'measure' && state.measureBox && !state.measureBox.locked) state.measureBox = null;
    el.railPointerBtn.classList.toggle('active', mode === 'pointer');
    if (el.railTrendBtn) el.railTrendBtn.classList.toggle('active', mode === 'trendline');
    el.railHLineBtn.classList.toggle('active', mode === 'hline');
    if (el.railFibBtn) el.railFibBtn.classList.toggle('active', mode === 'fib');
    if (el.railRectBtn) el.railRectBtn.classList.toggle('active', mode === 'rect');
    if (el.railMeasureBtn) el.railMeasureBtn.classList.toggle('active', mode === 'measure');
    if (el.railTextBtn) el.railTextBtn.classList.toggle('active', mode === 'text');
    el.railAlertBtn.classList.toggle('active', mode === 'alert');
    syncRangeHlBtnUI();
  }

  function undoLastDrawing() {
    if (state.pendingDraw) {
      state.pendingDraw = null;
      setDrawMode('pointer');
      render();
      return;
    }
    if (state.drawings.length) {
      state.drawings.pop();
      syncRangeHlBtnUI();
      saveCurrentSymbolProfile(false);
      showToast('已撤销上一笔画线');
      render();
    } else if (state.hlines.length) {
      state.hlines.pop();
      saveCurrentSymbolProfile(false);
      showToast('已撤销上一条水平线');
      render();
    } else {
      showToast('没有可撤销的画线');
    }
  }

  // ---------------- Price Alerts (Sound + Desktop Notification) ----------------
  function getActiveSymbolAlerts() {
    return state.alerts.filter((a) => a.symbol === state.symbol && a.market === state.market);
  }

  function updateAlertBadge() {
    const activeCount = getActiveSymbolAlerts().filter((a) => !a.triggered).length;
    el.alertCountBadge.textContent = String(activeCount);
  }

  function playAlertChime() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ac = new AudioCtx();
      const now = ac.currentTime;
      [880, 1174.66].forEach((freq, idx) => {
        const osc = ac.createOscillator();
        const gain = ac.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, now + idx * 0.16);
        gain.gain.setValueAtTime(0.001, now + idx * 0.16);
        gain.gain.exponentialRampToValueAtTime(0.18, now + idx * 0.16 + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.16 + 0.28);
        osc.connect(gain);
        gain.connect(ac.destination);
        osc.start(now + idx * 0.16);
        osc.stop(now + idx * 0.16 + 0.3);
      });
    } catch (_) {}
  }

  let alertsSyncTimer = null;
  let alertsViewScope = 'current'; // 'current' | 'all'

  function syncAlertsToVps() {
    if (window.location.protocol !== 'http:' && window.location.protocol !== 'https:') return;
    clearTimeout(alertsSyncTimer);
    alertsSyncTimer = setTimeout(() => {
      fetch('/api/alerts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: state.alerts }),
      }).catch(() => {});
    }, 200);
  }

  async function pullAlertsFromVps() {
    if (window.location.protocol !== 'http:' && window.location.protocol !== 'https:') return;
    try {
      const res = await fetch('/api/alerts');
      if (!res.ok) return;
      const data = await res.json();
      const remote = Array.isArray(data?.items) ? data.items : null;
      if (!remote) return;
      if (remote.length === 0 && state.alerts.length > 0) {
        // First migration: push existing local alerts up to VPS
        syncAlertsToVps();
        return;
      }
      // Merge: VPS is authoritative for triggered state when browser was closed
      const map = new Map();
      state.alerts.forEach((a) => map.set(a.id, a));
      remote.forEach((r) => {
        const prev = map.get(r.id);
        if (!prev || r.triggered) {
          map.set(r.id, r);
        }
      });
      // Keep remote deletions if remote already had entries
      const remoteIds = new Set(remote.map((r) => r.id));
      state.alerts = remote.map((r) => {
        const local = map.get(r.id);
        return local && local.triggered && !r.triggered ? local : r;
      });
      if (state.alerts.some((a) => a.triggered && !remote.find((r) => r.id === a.id && r.triggered))) {
        syncAlertsToVps();
      }
      if (remoteIds.size >= 0) {
        persistPrefs(false);
        updateAlertBadge();
        if (!el.alertsModalBackdrop.classList.contains('hidden')) renderAlertsList();
        render();
      }
    } catch (_) {}
  }

  function addPriceAlert(price, note = '') {
    if (!Number.isFinite(price) || price <= 0) return;
    if ('Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission().catch(() => {});
    }
    const lastClose = state.candles.length ? state.candles[state.candles.length - 1].close : price;
    const dir = price >= lastClose ? 'above' : 'below';
    state.alerts.unshift({
      id: `al_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      symbol: state.symbol,
      market: state.market,
      price,
      dir,
      triggered: false,
      note,
    });
    persistPrefs();
    syncAlertsToVps();
    updateAlertBadge();
    showToast(`🔔 已设预警：${state.symbol} ${dir === 'above' ? '涨破' : '跌破'} ${fmtPrice(price)}`);
    render();
    if (!el.alertsModalBackdrop.classList.contains('hidden')) renderAlertsList();
  }

  function checkAlertsOnPrice(price) {
    if (!Number.isFinite(price) || price <= 0) return;
    let changed = false;
    for (const al of state.alerts) {
      if (al.triggered || al.symbol !== state.symbol || al.market !== state.market) continue;
      const hit = (al.dir === 'above' && price >= al.price) || (al.dir === 'below' && price <= al.price);
      if (hit) {
        al.triggered = true;
        al.triggeredAt = Date.now();
        changed = true;
        const msg = `🔔 ${state.symbol} 已${al.dir === 'above' ? '涨破' : '跌破'} ${fmtPrice(al.price)} (现价 ${fmtPrice(price)})${al.note ? ' · ' + al.note : ''}`;
        playAlertChime();
        showToast(msg, false);
        if ('Notification' in window && Notification.permission === 'granted') {
          try {
            new Notification(`RiskChart 到价预警 · ${state.symbol}`, { body: msg });
          } catch (_) {}
        }
      }
    }
    if (changed) {
      persistPrefs();
      syncAlertsToVps();
      updateAlertBadge();
      if (!el.alertsModalBackdrop.classList.contains('hidden')) renderAlertsList();
      scheduleRender();
    }
  }

  function renderAlertsList() {
    const list = alertsViewScope === 'all' ? state.alerts : getActiveSymbolAlerts();
    if (!list.length) {
      el.alertsListContainer.innerHTML = alertsViewScope === 'all'
        ? '<div class="symbol-list-empty">暂无任何到价预警，可在上方输入价位或点左侧 🔔 在图表放线</div>'
        : '<div class="symbol-list-empty">当前品种暂无到价预警，可在上方输入价位或点左侧 🔔 在图表放线</div>';
      return;
    }
    const frag = document.createDocumentFragment();
    list.forEach((al) => {
      const row = document.createElement('div');
      row.className = `alert-row ${al.triggered ? 'triggered' : ''}`;
      const symTag = alertsViewScope === 'all'
        ? `<span class="wl-mkt-tag ${al.market}" style="margin-right:6px">${getMarketDisplayLabel(al.market)}</span><strong style="margin-right:6px;cursor:pointer" data-jump="1" title="点击切换到该品种">${getTabDisplayLabel(al.symbol)}</strong>`
        : '';
      row.innerHTML = `
        <div style="display:flex;align-items:center;flex-wrap:wrap;gap:2px">
          ${symTag}
          <strong>${al.dir === 'above' ? '↗ 涨破' : '↘ 跌破'} ${fmtPrice(al.price)}</strong>
          ${al.note ? `<span style="color:#94a3b8;margin-left:6px;font-size:11px">${al.note}</span>` : ''}
          ${al.triggered ? '<span style="color:#0ecb81;margin-left:6px;font-size:11px">✓ 已触发</span>' : ''}
        </div>
        <button class="j-btn" data-del="${al.id}">删除</button>
      `;
      const jumpEl = row.querySelector('[data-jump]');
      if (jumpEl) {
        jumpEl.addEventListener('click', () => {
          switchMarketAndSymbol(al.market, al.symbol);
          el.alertsModalBackdrop.classList.add('hidden');
        });
      }
      row.querySelector('[data-del]').addEventListener('click', () => {
        state.alerts = state.alerts.filter((x) => x.id !== al.id);
        persistPrefs();
        syncAlertsToVps();
        updateAlertBadge();
        renderAlertsList();
        render();
      });
      frag.appendChild(row);
    });
    el.alertsListContainer.innerHTML = '';
    el.alertsListContainer.appendChild(frag);
  }

  function renderTgPushChips() {
    if (el.tgPushCountLabel) el.tgPushCountLabel.textContent = String(state.pushList.length);
    if (!el.tgPushPreviewChips) return;
    el.tgPushPreviewChips.innerHTML = '';
    if (!state.pushList.length) {
      el.tgPushPreviewChips.innerHTML = '<span class="tg-push-empty">暂无品种，请在右侧「自选」点击交易对前的 🔔 加入</span>';
      return;
    }
    const frag = document.createDocumentFragment();
    state.pushList.forEach((item) => {
      const tool = getWatchlistTool(item.market, item.symbol);
      const hasPosPush = Boolean(tool && tool.isOpen);
      const chip = document.createElement('span');
      chip.className = `tg-push-chip${hasPosPush ? ' has-pos-push' : ''}`;
      if (hasPosPush) {
        chip.title = '已开启风控框仓位推送 (+2R / +3R / 止盈止损)';
      }
      const markHtml = hasPosPush ? '<span class="tg-chip-pos-mark" aria-label="仓位推送">⚡</span>' : '';
      chip.innerHTML = `${markHtml}${getTabDisplayLabel(item.symbol)} <em>${getMarketDisplayLabel(item.market)}</em><button type="button" title="移出推送列表">×</button>`;
      chip.querySelector('button').addEventListener('click', () => {
        removeFromPushList(item.market, item.symbol);
      });
      frag.appendChild(chip);
    });
    el.tgPushPreviewChips.appendChild(frag);
  }

  function renderTgStatus(cfg, stats, customMsg = null, customType = null) {
    if (cfg) {
      const isRunning = Boolean(cfg.enabled && cfg.hasToken && cfg.chatId);
      if (el.tgTabDot) {
        el.tgTabDot.classList.toggle('active', isRunning);
      }
      if (el.tgModeBadge) {
        el.tgModeBadge.classList.toggle('on', isRunning);
        el.tgModeBadge.textContent = isRunning ? '运行中' : '已暂停';
      }
    }
    if (!el.tgStatusBar) return;
    if (customMsg) {
      el.tgStatusBar.className = `tg-footer-status ${customType || ''}`.trim();
      el.tgStatusBar.textContent = customMsg;
      el.tgStatusBar.title = customMsg;
      return;
    }
    if (!cfg || !cfg.hasToken || !cfg.chatId) {
      el.tgStatusBar.className = 'tg-footer-status';
      el.tgStatusBar.textContent = '未配置 · 填入 Token 与 Chat ID 后保存';
      el.tgStatusBar.title = el.tgStatusBar.textContent;
      return;
    }
    if (!cfg.enabled) {
      el.tgStatusBar.className = 'tg-footer-status';
      el.tgStatusBar.textContent = `已暂停 · 预警 ${stats?.activeAlerts ?? 0} 条 · 监控 ${state.pushList.length} 品种`;
      el.tgStatusBar.title = el.tgStatusBar.textContent;
      return;
    }
    if (stats?.lastError) {
      el.tgStatusBar.className = 'tg-footer-status err';
      el.tgStatusBar.textContent = `推送异常：${stats.lastError}`;
      el.tgStatusBar.title = el.tgStatusBar.textContent;
      return;
    }
    const lastCheckStr = stats?.lastCheckTs
      ? new Date(stats.lastCheckTs).toLocaleTimeString('zh-CN', { hour12: false })
      : '就绪';
    const openCnt = Number(stats?.openPlanCount) || 0;
    const openPart = openCnt > 0 ? ` · 推送框 ${openCnt} 个` : '';
    el.tgStatusBar.className = 'tg-footer-status ok';
    el.tgStatusBar.textContent = `运行中 · 巡检 ${lastCheckStr}${openPart} · 监控 ${state.pushList.length} 品种`;
    el.tgStatusBar.title = `${el.tgStatusBar.textContent}${stats?.lastSignalText ? ` · 最近推送：${stats.lastSignalText}` : ''}`;
  }

  async function loadTelegramConfig(silent = false) {
    if (window.location.protocol !== 'http:' && window.location.protocol !== 'https:') return;
    try {
      const res = await fetch('/api/telegram/config');
      if (!res.ok) return;
      const data = await res.json();
      const cfg = data?.config;
      const stats = data?.stats;
      if (!cfg) return;
      if (el.tgEnabledToggle) el.tgEnabledToggle.checked = Boolean(cfg.enabled);
      if (el.tgTokenInput) {
        el.tgTokenInput.value = '';
        el.tgTokenInput.placeholder = cfg.hasToken
          ? `已保存 (${cfg.maskedToken})，留空即保持不变`
          : '粘贴 7123456789:AAHxxx...（来自 @BotFather）';
      }
      if (el.tgChatIdInput) el.tgChatIdInput.value = cfg.chatId || '';
      if (el.tgPlanAlertsToggle) el.tgPlanAlertsToggle.checked = cfg.planAlerts !== undefined ? Boolean(cfg.planAlerts) : true;
      if (el.tgPriceAlertsToggle) el.tgPriceAlertsToggle.checked = Boolean(cfg.priceAlerts);
      if (el.tgEmaCrossToggle) el.tgEmaCrossToggle.checked = Boolean(cfg.emaCross);
      if (el.tgPreAlertToggle) el.tgPreAlertToggle.checked = Boolean(cfg.includePreAlert);
      if (el.tgSimDigestToggle) el.tgSimDigestToggle.checked = Boolean(cfg.simDigest);
      const dtimes = Array.isArray(cfg.simDigestTimes) ? cfg.simDigestTimes : ['08:15', '20:15'];
      if (el.tgDigest0815) el.tgDigest0815.checked = dtimes.includes('08:15');
      if (el.tgDigest1215) el.tgDigest1215.checked = dtimes.includes('12:15');
      if (el.tgDigest2015) el.tgDigest2015.checked = dtimes.includes('20:15');
      const tfs = Array.isArray(cfg.emaTimeframes) ? cfg.emaTimeframes : ['15m', '1h', '4h', '1d'];
      if (el.tgTf15m) el.tgTf15m.checked = tfs.includes('15m');
      if (el.tgTf1h) el.tgTf1h.checked = tfs.includes('1h');
      if (el.tgTf4h) el.tgTf4h.checked = tfs.includes('4h');
      if (el.tgTf1d) el.tgTf1d.checked = tfs.includes('1d');
      renderTgPushChips();
      renderTgStatus(cfg, stats);
    } catch (err) {
      if (!silent) showToast(`读取 Telegram 配置失败: ${err.message}`, true);
    }
  }

  function collectTgFormPayload() {
    const tfs = [];
    if (el.tgTf15m && el.tgTf15m.checked) tfs.push('15m');
    if (el.tgTf1h && el.tgTf1h.checked) tfs.push('1h');
    if (el.tgTf4h && el.tgTf4h.checked) tfs.push('4h');
    if (el.tgTf1d && el.tgTf1d.checked) tfs.push('1d');
    const dtimes = [];
    if (el.tgDigest0815 && el.tgDigest0815.checked) dtimes.push('08:15');
    if (el.tgDigest1215 && el.tgDigest1215.checked) dtimes.push('12:15');
    if (el.tgDigest2015 && el.tgDigest2015.checked) dtimes.push('20:15');
    return {
      enabled: Boolean(el.tgEnabledToggle && el.tgEnabledToggle.checked),
      botToken: (el.tgTokenInput?.value || '').trim(),
      chatId: (el.tgChatIdInput?.value || '').trim(),
      planAlerts: Boolean(el.tgPlanAlertsToggle ? el.tgPlanAlertsToggle.checked : true),
      priceAlerts: Boolean(el.tgPriceAlertsToggle && el.tgPriceAlertsToggle.checked),
      emaCross: Boolean(el.tgEmaCrossToggle && el.tgEmaCrossToggle.checked),
      emaTimeframes: tfs,
      includePreAlert: Boolean(el.tgPreAlertToggle && el.tgPreAlertToggle.checked),
      simDigest: Boolean(el.tgSimDigestToggle && el.tgSimDigestToggle.checked),
      simDigestTimes: dtimes.length ? dtimes : ['08:15', '20:15'],
    };
  }

  let tgSaveBtnTimer = null;
  let tgTestBtnTimer = null;

  async function saveTelegramConfig() {
    const payload = collectTgFormPayload();
    if (el.tgSaveBtn) {
      el.tgSaveBtn.disabled = true;
      el.tgSaveBtn.classList.remove('saved');
      el.tgSaveBtn.textContent = '保存中...';
    }
    try {
      savePushListAndSync();
      await fetch('/api/profiles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profiles: { __pushlist__: symbolProfiles.__pushlist__ } }),
      }).catch(() => {});
      syncAlertsToVps();
      const res = await fetch('/api/telegram/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
      await loadTelegramConfig(true);
      const tNow = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      renderTgStatus(data.config, null, `✓ 已保存并同步至 VPS (${tNow})`, 'ok');
      if (el.tgSaveBtn) {
        el.tgSaveBtn.classList.add('saved');
        el.tgSaveBtn.textContent = '✓ 已保存';
        clearTimeout(tgSaveBtnTimer);
        tgSaveBtnTimer = setTimeout(() => {
          el.tgSaveBtn.classList.remove('saved');
          el.tgSaveBtn.textContent = '保存配置';
        }, 2200);
      }
      showToast('✅ Telegram 推送配置已保存到 VPS');
    } catch (err) {
      renderTgStatus(null, null, `保存失败：${err.message}`, 'err');
      if (el.tgSaveBtn) el.tgSaveBtn.textContent = '保存配置';
      showToast(`保存失败：${err.message}`, true);
    } finally {
      if (el.tgSaveBtn) el.tgSaveBtn.disabled = false;
    }
  }

  async function detectTelegramChatId() {
    const tok = (el.tgTokenInput?.value || '').trim();
    if (el.tgDetectChatBtn) {
      el.tgDetectChatBtn.disabled = true;
      el.tgDetectChatBtn.textContent = '获取中...';
    }
    try {
      const res = await fetch('/api/telegram/detect-chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ botToken: tok }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
      if (el.tgChatIdInput) el.tgChatIdInput.value = data.chatId;
      renderTgStatus(null, null, `✓ 已识别 Chat ID：${data.chatId} (${data.label})`, 'ok');
      showToast(`✅ 已自动识别 Chat ID: ${data.chatId}`);
    } catch (err) {
      renderTgStatus(null, null, err.message, 'err');
      showToast(err.message, true);
    } finally {
      if (el.tgDetectChatBtn) {
        el.tgDetectChatBtn.disabled = false;
        el.tgDetectChatBtn.textContent = '自动获取';
      }
    }
  }

  async function sendTelegramTestMsg() {
    const payload = collectTgFormPayload();
    if (el.tgTestBtn) {
      el.tgTestBtn.disabled = true;
      el.tgTestBtn.classList.remove('sent');
      el.tgTestBtn.textContent = '发送中...';
    }
    try {
      const res = await fetch('/api/telegram/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ botToken: payload.botToken, chatId: payload.chatId }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
      renderTgStatus(null, null, '✓ 测试消息已发送，请查看 Telegram', 'ok');
      if (el.tgTestBtn) {
        el.tgTestBtn.classList.add('sent');
        el.tgTestBtn.textContent = '✓ 已发送';
        clearTimeout(tgTestBtnTimer);
        tgTestBtnTimer = setTimeout(() => {
          el.tgTestBtn.classList.remove('sent');
          el.tgTestBtn.textContent = '发送测试';
        }, 2200);
      }
      showToast('✈️ 测试消息已发送，请查看 Telegram');
    } catch (err) {
      renderTgStatus(null, null, `发送失败：${err.message}`, 'err');
      if (el.tgTestBtn) el.tgTestBtn.textContent = '发送测试';
      showToast(`测试发送失败：${err.message}`, true);
    } finally {
      if (el.tgTestBtn) el.tgTestBtn.disabled = false;
    }
  }

  async function sendTelegramSimDigestNow() {
    const payload = collectTgFormPayload();
    if (el.tgDigestTestBtn) {
      el.tgDigestTestBtn.disabled = true;
      el.tgDigestTestBtn.textContent = '生成中...';
    }
    try {
      savePushListAndSync();
      await fetch('/api/profiles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profiles: { __pushlist__: symbolProfiles.__pushlist__ } }),
      }).catch(() => {});
      const res = await fetch('/api/telegram/sim-digest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ botToken: payload.botToken, chatId: payload.chatId }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
      renderTgStatus(null, null, `✓ 已发送概率速报（${data.count} 品种），请查看 Telegram`, 'ok');
      showToast(`📊 概率速报已发送（${data.count} 品种）`);
    } catch (err) {
      renderTgStatus(null, null, `速报失败：${err.message}`, 'err');
      showToast(`速报失败：${err.message}`, true);
    } finally {
      if (el.tgDigestTestBtn) {
        el.tgDigestTestBtn.disabled = false;
        el.tgDigestTestBtn.textContent = '立即试发 →';
      }
    }
  }

  // ---------------- MTF Trend Status Strip + PDH/PDL ----------------
  async function loadMtfStatus() {
    if (window.location.protocol !== 'http:' && window.location.protocol !== 'https:') return;
    try {
      const url = `/api/mtf?market=${encodeURIComponent(state.market)}&symbol=${encodeURIComponent(state.symbol)}`;
      const res = await fetch(url);
      if (!res.ok) return;
      const data = await res.json();
      state.mtfList = Array.isArray(data.timeframes) ? data.timeframes : [];
      state.pdh = data.pdh || null;
      state.pdl = data.pdl || null;
      renderMtfStrip();
      render();
    } catch (_) {}
  }

  function renderMtfStrip() {
    if (!state.mtfList.length) {
      el.mtfStrip.innerHTML = '';
      return;
    }
    const MTF_ICONS = {
      up: '<svg class="mtf-ico" viewBox="0 0 12 12" width="12" height="12" fill="none" aria-hidden="true"><path d="M6 10V2.2M2.7 5.5L6 2.2l3.3 3.3" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg>',
      down: '<svg class="mtf-ico" viewBox="0 0 12 12" width="12" height="12" fill="none" aria-hidden="true"><path d="M6 2v7.8M2.7 6.5L6 9.8l3.3-3.3" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg>',
      neutral: '<svg class="mtf-ico" viewBox="0 0 12 12" width="12" height="12" fill="none" aria-hidden="true"><path d="M1.8 6h8.4M4.1 3.7L1.8 6l2.3 2.3M7.9 3.7L10.2 6L7.9 8.3" stroke="currentColor" stroke-width="1.95" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    };
    const frag = document.createDocumentFragment();
    state.mtfList.forEach((item) => {
      const btn = document.createElement('button');
      const iconSvg = MTF_ICONS[item.trend] || MTF_ICONS.neutral;
      const label = item.trend === 'up' ? '多头' : item.trend === 'down' ? '空头' : '震荡过渡（价格与EMA21分居EMA200两侧）';
      btn.className = `mtf-chip ${item.trend} ${item.tf === state.interval ? 'current' : ''}`;
      btn.innerHTML = `<span class="mtf-tf">${item.tf}</span>${iconSvg}`;
      btn.title = `${item.tf} 宏观状态：${label} (收盘 ${fmtPrice(item.close)}${item.ema200 ? ` / EMA200 ${fmtPrice(item.ema200)}` : ''}) · 点击切周期`;
      btn.addEventListener('click', () => {
        state.interval = item.tf;
        syncInputsFromState();
        persistPrefs();
        loadMarket();
      });
      frag.appendChild(btn);
    });
    el.mtfStrip.innerHTML = '';
    el.mtfStrip.appendChild(frag);
  }

  function toggleMagnet() {
    state.magnet = !state.magnet;
    el.railMagnetBtn.classList.toggle('active', state.magnet);
    persistPrefs();
    showToast(state.magnet ? '🧲 磁铁吸附已开启（自动贴合K线高低点）' : '磁铁吸附已关闭');
  }

  function isToolVisibleInCurrentInterval() {
    if (!state.tool || state.toolHidden) return false;
    const mode = state.tool.visMode || 'all';
    if (mode === 'all' || !state.tool.visAnchorMs) return true;
    const curMs = window.BinanceIntervalMs(state.interval);
    if (mode === 'only') return curMs === state.tool.visAnchorMs;
    if (mode === 'lte') return curMs <= state.tool.visAnchorMs;
    if (mode === 'gte') return curMs >= state.tool.visAnchorMs;
    return true;
  }

  function isToolLocked() {
    return Boolean(state.tool && state.tool.locked);
  }

  function setButtonsDisabled(container, disabled) {
    if (!container) return;
    container.querySelectorAll('button').forEach((b) => {
      b.disabled = disabled;
    });
  }

  function updateToolControlStates() {
    const hasTool = Boolean(state.tool);
    const isLongActive = hasTool && state.tool.side === 'long';
    const isShortActive = hasTool && state.tool.side === 'short';
    const locked = Boolean(state.tool && state.tool.locked);
    const hiddenByManual = Boolean(state.toolHidden);
    const hiddenByTf = hasTool && !hiddenByManual && !isToolVisibleInCurrentInterval();
    const isEffectivelyHidden = hasTool && (hiddenByManual || hiddenByTf);

    if (el.createLongBtn) {
      el.createLongBtn.classList.toggle('active', isLongActive);
      el.createLongBtn.classList.toggle('inactive-side', isShortActive);
      el.createLongBtn.textContent = isLongActive ? '● 做多 Long' : '+ 做多 Long';
    }
    if (el.createShortBtn) {
      el.createShortBtn.classList.toggle('active', isShortActive);
      el.createShortBtn.classList.toggle('inactive-side', isLongActive);
      el.createShortBtn.textContent = isShortActive ? '● 做空 Short' : '+ 做空 Short';
    }
    if (el.railLongBtn) el.railLongBtn.classList.toggle('active', isLongActive);
    if (el.railShortBtn) el.railShortBtn.classList.toggle('active', isShortActive);

    if (el.toolLockBtn) {
      el.toolLockBtn.classList.toggle('hidden', !hasTool);
      el.toolLockBtn.classList.toggle('locked', locked);
      el.toolLockBtn.disabled = isEffectivelyHidden;
      el.toolLockBtn.title = isEffectivelyHidden
        ? '风控框已隐藏，锁定状态不可编辑（请先恢复显示）'
        : locked
          ? '风控框与仓位已锁定（点击解锁，快捷键 L）'
          : '锁定风控框与仓位参数，防误触修改 (快捷键 L)';
    }
    if (el.clearToolBtn) {
      el.clearToolBtn.classList.toggle('hidden', !hasTool);
    }
    if (el.toolRestorePill) {
      el.toolRestorePill.classList.toggle('hidden', !hasTool);
      el.toolRestorePill.classList.toggle('active', hasTool && !isEffectivelyHidden);
      el.toolRestorePill.classList.toggle('is-hidden', hasTool && isEffectivelyHidden);
      if (hiddenByManual) {
        el.toolRestorePill.title = '风控框已隐藏（点击原位恢复显示，快捷键 H）';
      } else if (hiddenByTf) {
        const anc = state.tool.visAnchorLabel || '';
        const ruleName =
          state.tool.visMode === 'lte'
            ? `≤ ${anc}`
            : state.tool.visMode === 'gte'
              ? `≥ ${anc}`
              : `仅 ${anc}`;
        el.toolRestorePill.title = `当前周期 (${state.interval}) 按「${ruleName}」自动隐藏（点击恢复所有周期显示）`;
      } else {
        el.toolRestorePill.title = '隐藏风控框，原位秒切纯 K 线 (快捷键 H)';
      }
    }
    const cannotEditPrice = !hasTool || locked || isEffectivelyHidden;
    if (el.tpPriceInput) el.tpPriceInput.disabled = cannotEditPrice;
    if (el.entryPriceInput) el.entryPriceInput.disabled = cannotEditPrice;
    if (el.slPriceInput) el.slPriceInput.disabled = cannotEditPrice;
    if (el.snapToRiskBtn) el.snapToRiskBtn.disabled = cannotEditPrice;

    // Lock all position sizing, leverage, risk limit, pyramid ratio, mode & fee controls when tool is locked
    const lockParams = Boolean(hasTool && locked);
    if (el.accountBalance) el.accountBalance.disabled = lockParams;
    if (el.riskLimitPct) el.riskLimitPct.disabled = lockParams;
    if (el.notionalInput) el.notionalInput.disabled = lockParams;
    if (el.marginInput) el.marginInput.disabled = lockParams;
    if (el.qtyInput) el.qtyInput.disabled = lockParams;
    if (el.leverageInput) el.leverageInput.disabled = lockParams;
    if (el.includeFeeToggle) el.includeFeeToggle.disabled = lockParams;
    if (el.feeRateInput) el.feeRateInput.disabled = lockParams;
    setButtonsDisabled(el.riskQuickPills, lockParams);
    setButtonsDisabled(el.sizingTypeGroup, lockParams);
    setButtonsDisabled(el.levQuickPills, lockParams);
    setButtonsDisabled(el.pyrRatioPills, lockParams);
    setButtonsDisabled(el.calcModeGroup, lockParams);
    setButtonsDisabled(el.exceedModeGroup, lockParams);
  }

  function closeToolCtxMenu() {
    if (el.toolCtxMenu) el.toolCtxMenu.classList.add('hidden');
  }

  function openToolCtxMenu(x, y) {
    if (!el.toolCtxMenu || !state.tool) return;
    const locked = Boolean(state.tool.locked);
    const isOpen = Boolean(state.tool.isOpen);
    const behind = state.toolLayer === 'behind';
    const curMode = state.tool.visMode || 'all';
    const iv = state.interval;
    const anc = state.tool.visAnchorLabel || iv;

    if (el.ctxOpenPosLabel) {
      el.ctxOpenPosLabel.textContent = isOpen ? '关闭推送 (恢复纯模拟)' : '开启推送 (+2R / +3R / 止盈止损)';
    }
    if (el.ctxOpenPosBtn) {
      const ico = el.ctxOpenPosBtn.querySelector('.ctx-ico');
      if (ico) {
        ico.textContent = isOpen ? '🔕' : '🔔';
        ico.style.color = '';
      }
    }
    if (el.ctxSnapSlLabel) {
      const riskPct = Math.max(0.1, Number(state.riskLimitPct) || 5);
      el.ctxSnapSlLabel.textContent = `止损对齐风险上限 (${riskPct}%)`;
    }
    if (el.ctxFlipLabel) {
      el.ctxFlipLabel.textContent = state.tool.side === 'long' ? '反转为空单 (Long → Short)' : '反转为多单 (Short → Long)';
    }
    if (el.ctxLockLabel) el.ctxLockLabel.textContent = locked ? '解锁风控框与仓位' : '锁定风控框与仓位';
    if (el.ctxLockBtn) el.ctxLockBtn.querySelector('.ctx-ico').textContent = locked ? '🔓' : '🔒';
    [el.ctxSnapEntryBtn, el.ctxSnapSlBtn, el.ctxFlipBtn, el.ctxDeleteBtn].forEach((b) => {
      if (b) b.classList.toggle('is-locked-action', locked);
    });
    if (el.ctxLayerLabel) el.ctxLayerLabel.textContent = behind ? '置于 K 线上层' : '置于 K 线下层';
    if (el.ctxLayerBtn) el.ctxLayerBtn.querySelector('.ctx-ico').textContent = behind ? '⬆' : '⬇';
    if (el.ctxHideLabel) el.ctxHideLabel.textContent = state.toolHidden ? '显示风控框' : '临时隐藏风控框';

    if (el.ctxVisGteLabel) el.ctxVisGteLabel.textContent = `当前及以上 (≥ ${curMode === 'gte' ? anc : iv})`;
    if (el.ctxVisLteLabel) el.ctxVisLteLabel.textContent = `当前及以下 (≤ ${curMode === 'lte' ? anc : iv})`;
    if (el.ctxVisOnlyLabel) el.ctxVisOnlyLabel.textContent = `仅当前 (${curMode === 'only' ? anc : iv})`;

    el.toolCtxMenu.querySelectorAll('.ctx-vis-item').forEach((btn) => {
      const active = btn.dataset.vis === curMode;
      btn.classList.toggle('active-vis', active);
      const chk = btn.querySelector('.ctx-check');
      if (chk) chk.textContent = active ? '✓' : '';
    });

    el.toolCtxMenu.classList.remove('hidden');
    const stageW = chartStage.clientWidth || 600;
    const stageH = chartStage.clientHeight || 400;
    const menuW = el.toolCtxMenu.offsetWidth || 210;
    const menuH = el.toolCtxMenu.offsetHeight || 280;
    const left = Math.max(8, Math.min(stageW - menuW - 8, x + 6));
    const top = Math.max(8, Math.min(stageH - menuH - 8, y + 6));
    el.toolCtxMenu.style.left = `${left}px`;
    el.toolCtxMenu.style.top = `${top}px`;
  }

  function snapEntryToLivePrice() {
    if (!state.tool || !state.candles.length) return;
    if (state.tool.locked) {
      showToast('🔒 风控框已锁定，请先解锁再对齐现价');
      return;
    }
    const lastPrice = state.candles[state.candles.length - 1].close;
    if (!Number.isFinite(lastPrice) || lastPrice <= 0) return;
    const t = state.tool;
    const minGap = Math.max(1e-7, lastPrice * 0.0002);
    const insideBounds =
      t.side === 'long'
        ? lastPrice > t.sl + minGap && lastPrice < t.tp - minGap
        : lastPrice < t.sl - minGap && lastPrice > t.tp + minGap;

    if (insideBounds) {
      t.entry = lastPrice;
      if (state.calcMode === 'fixed_position' && state.exceedMode === 'clamp') {
        t.sl = clampSlToRiskLimit(t.side, t.entry, t.sl);
      }
      t.shot2 = defaultShot2ForTool(t);
      saveCurrentSymbolProfile(true);
      updatePanelUI();
      render();
      showToast(`🎯 开仓价已对齐现价 ${fmtPrice(lastPrice)}（保留原结构 TP/SL）`);
    } else {
      const tpDist = Math.abs(t.tp - t.entry);
      const slDist = Math.abs(t.entry - t.sl);
      t.entry = lastPrice;
      if (t.side === 'long') {
        t.tp = lastPrice + tpDist;
        t.sl = Math.max(MIN_LOG_PRICE, lastPrice - slDist);
      } else {
        t.tp = Math.max(MIN_LOG_PRICE, lastPrice - tpDist);
        t.sl = lastPrice + slDist;
      }
      if (state.calcMode === 'fixed_position' && state.exceedMode === 'clamp') {
        t.sl = clampSlToRiskLimit(t.side, t.entry, t.sl);
      }
      t.shot2 = defaultShot2ForTool(t);
      saveCurrentSymbolProfile(true);
      updatePanelUI();
      render();
      showToast(`🎯 现价已超出原区间，已整体平移对齐现价 ${fmtPrice(lastPrice)}`);
    }
  }

  function exportConfigBackup() {
    saveCurrentSymbolProfile(false);
    persistPrefs(false);
    let prefsObj = {};
    try {
      prefsObj = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    } catch (_) {}
    const payload = {
      app: 'RiskChart Pro',
      version: 1,
      exportedAt: new Date().toISOString(),
      prefs: prefsObj,
      profiles: symbolProfiles,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
    const dt = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const fname = `riskchart-backup-${dt.getFullYear()}${pad(dt.getMonth() + 1)}${pad(dt.getDate())}-${pad(dt.getHours())}${pad(dt.getMinutes())}.json`;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fname;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    const count = Object.keys(symbolProfiles || {}).filter((k) => !k.startsWith('__')).length;
    showToast(`⬇ 已导出配置备份（含 ${count} 个品种独立配置）`);
  }

  function importConfigBackup(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result || '{}'));
        if (!parsed || typeof parsed !== 'object' || (!parsed.profiles && !parsed.prefs)) {
          throw new Error('不是有效的 RiskChart 备份文件');
        }
        let restoredCount = 0;
        if (parsed.profiles && typeof parsed.profiles === 'object') {
          Object.entries(parsed.profiles).forEach(([k, v]) => {
            if (v && typeof v === 'object') {
              symbolProfiles[k] = { ...v, updatedAt: Date.now() };
              if (!k.startsWith('__')) restoredCount++;
            }
          });
          localStorage.setItem(PROFILES_KEY, JSON.stringify(symbolProfiles));
          flushProfilesToVps(null);
        }
        if (parsed.prefs && typeof parsed.prefs === 'object') {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(parsed.prefs));
          const p = parsed.prefs;
          if (Array.isArray(p.pinnedTabs) && p.pinnedTabs.length) state.pinnedTabs = p.pinnedTabs;
          if (Array.isArray(p.usPinnedTabs) && p.usPinnedTabs.length) state.usPinnedTabs = p.usPinnedTabs;
          if (Array.isArray(p.watchlist)) {
            state.watchlist = normalizeWatchlistItems(p.watchlist);
            state.watchlistUpdatedAt = Date.now();
          }
          if (Array.isArray(p.pushList)) {
            state.pushList = normalizeWatchlistItems(p.pushList);
            state.pushListUpdatedAt = Date.now();
          }
          if (['all', 'futures', 'spot', 'us', 'push'].includes(p.watchlistFilter)) {
            state.watchlistFilter = p.watchlistFilter;
          }
          if (p.chartTheme === 'light' || p.chartTheme === 'dark') {
            state.chartTheme = p.chartTheme;
            document.body.dataset.theme = state.chartTheme;
            el.themeToggleBtn.textContent = state.chartTheme === 'light' ? '☀️' : '🌙';
          }
          if (p.showGrid !== undefined) {
            state.showGrid = Boolean(p.showGrid);
            if (el.gridToggleBtn) {
              el.gridToggleBtn.classList.toggle('active', state.showGrid);
              el.gridToggleBtn.title = state.showGrid ? '隐藏 K 线背景网格线' : '显示 K 线背景网格线';
            }
          }
          if (p.candleStyleV3) state.candleStyle = p.candleStyleV3;
          if (p.toolLayer === 'behind' || p.toolLayer === 'front') state.toolLayer = p.toolLayer;
          if (p.bollParams) state.bollParams = p.bollParams;
          if (p.vwapParams) state.vwapParams = p.vwapParams;
          if (p.showVwap !== undefined) state.showVwap = Boolean(p.showVwap);
          if (p.oiParams) state.oiParams = p.oiParams;
          if (p.showOi !== undefined) state.showOi = Boolean(p.showOi);
          if (p.obvParams) state.obvParams = p.obvParams;
          if (p.rsiParams) state.rsiParams = p.rsiParams;
          if (Array.isArray(p.alerts)) {
            state.alerts = p.alerts;
            syncAlertsToVps();
          }
        }
        applySymbolProfileSettings(state.market, state.symbol);
        if (state.candles.length) {
          recalcIndicators();
          restoreSymbolProfileGeometry(state.market, state.symbol);
        }
        syncInputsFromState();
        renderPinnedTabs();
        renderWatchlistPanel();
        updateAlertBadge();
        updatePanelUI();
        render();
        showToast(`✅ 已成功恢复 ${restoredCount} 个品种配置并同步至 VPS`);
      } catch (err) {
        showToast(`导入失败：${err.message}`, true);
      }
    };
    reader.readAsText(file);
  }

  function flipPositionToolSide() {
    if (!state.tool) return;
    if (state.tool.locked) {
      showToast('🔒 风控框已锁定，请先解锁再反转方向');
      return;
    }
    const t = state.tool;
    const tpDist = Math.abs(t.tp - t.entry);
    const slDist = Math.abs(t.entry - t.sl);
    t.side = t.side === 'long' ? 'short' : 'long';
    if (t.side === 'long') {
      t.tp = t.entry + tpDist;
      t.sl = Math.max(MIN_LOG_PRICE, t.entry - slDist);
    } else {
      t.tp = Math.max(MIN_LOG_PRICE, t.entry - tpDist);
      t.sl = t.entry + slDist;
    }
    if (state.calcMode === 'fixed_position' && state.exceedMode === 'clamp') {
      t.sl = clampSlToRiskLimit(t.side, t.entry, t.sl);
    }
    t.shot2 = defaultShot2ForTool(t);
    saveCurrentSymbolProfile(true);
    updatePanelUI();
    render();
    showToast(t.side === 'long' ? '⇅ 已镜像反转为做多 Long' : '⇅ 已镜像反转为做空 Short');
  }

  function setToolVisibilityMode(mode) {
    if (!state.tool) return;
    state.tool.visMode = mode;
    if (mode === 'all') {
      state.tool.visAnchorMs = null;
      state.tool.visAnchorLabel = null;
    } else {
      state.tool.visAnchorMs = window.BinanceIntervalMs(state.interval);
      state.tool.visAnchorLabel = state.interval;
    }
    state.tool.hidden = false;
    state.toolHidden = false;
    saveCurrentSymbolProfile(true);
    updateToolControlStates();
    render();
    const labelMap = {
      all: '所有周期均显示风控框',
      gte: `仅在 ${state.interval} 及以上大周期显示`,
      lte: `仅在 ${state.interval} 及以下周期显示（切更大周期自动隐藏）`,
      only: `仅在当前 ${state.interval} 周期显示`,
    };
    showToast(`👁 显示规则：${labelMap[mode] || labelMap.all}`);
  }

  function toggleToolOpenPos() {
    if (!state.tool) {
      showToast('当前还没有放置风控框');
      return;
    }
    state.tool.isOpen = !state.tool.isOpen;
    saveCurrentSymbolProfile(true);
    // Push immediately to VPS so 24/7 +2R/+3R monitor starts/stops within 1s
    const key = getProfileKey();
    if (symbolProfiles[key] && (window.location.protocol === 'http:' || window.location.protocol === 'https:')) {
      fetch('/api/profiles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profiles: { [key]: symbolProfiles[key] } }),
      }).catch(() => {});
    }
    updateToolControlStates();
    updatePanelUI();
    renderWatchlistPanel();
    renderTgPushChips();
    render();
    showToast(
      state.tool.isOpen
        ? '🔔 已开启该风控框推送：VPS 将 24h 监控 +2R / +3R / 止盈止损（删框即停）'
        : '🔕 已关闭该风控框推送（恢复纯模拟）'
    );
  }

  function toggleToolLock() {
    if (!state.tool) {
      showToast('当前还没有放置风控框');
      return;
    }
    if (!isToolVisibleInCurrentInterval()) {
      showToast('👁 风控框已隐藏，请先点击眼睛恢复显示后再操作锁定');
      return;
    }
    const nextLocked = !state.tool.locked;
    if (nextLocked && document.activeElement && document.activeElement.tagName === 'INPUT') {
      document.activeElement.blur();
    }
    state.tool.locked = nextLocked;
    saveCurrentSymbolProfile(true);
    updateToolControlStates();
    render();
    showToast(
      state.tool.locked
        ? '🔒 风控框与仓位参数已全面锁定（按 L 或点锁图标随时解锁）'
        : '🔓 风控框已解锁，可自由拖动与修改参数'
    );
  }

  function toggleToolLayer() {
    state.toolLayer = state.toolLayer === 'behind' ? 'front' : 'behind';
    persistPrefs(false);
    updateToolControlStates();
    render();
    showToast(
      state.toolLayer === 'behind'
        ? '⬇ 已置于 K 线下层：K 线与 EMA 均线优先在最前显示'
        : '⬆ 已置于 K 线上层：风控信息栏优先显示'
    );
  }

  function toggleToolHidden() {
    if (!state.tool) {
      showToast('当前还没有放置风控框');
      return;
    }
    if (state.toolHidden || state.tool.hidden) {
      state.tool.hidden = false;
      state.toolHidden = false;
      saveCurrentSymbolProfile(true);
      updateToolControlStates();
      render();
      showToast('👁 已恢复显示风控框');
      return;
    }
    if (!isToolVisibleInCurrentInterval()) {
      state.tool.visMode = 'all';
      state.tool.visAnchorMs = null;
      state.tool.visAnchorLabel = null;
      state.tool.hidden = false;
      state.toolHidden = false;
      saveCurrentSymbolProfile(true);
      updateToolControlStates();
      render();
      showToast('👁 已恢复为「所有周期」显示风控框');
      return;
    }
    state.tool.hidden = true;
    state.toolHidden = true;
    saveCurrentSymbolProfile(true);
    updateToolControlStates();
    render();
    showToast('👁 已临时隐藏风控框（配置保留，点眼睛或按 H 随时恢复）');
  }

  // ---------------- FastBull-Style Layout Controls (Panel Dock, Resize, Tabs, Popover, Clock) ----------------
  const WIDE_DUAL_MIN_W = 1450;
  let lastWideDualMode = window.innerWidth >= WIDE_DUAL_MIN_W;
  let savedDockBeforeHideAll = { wlDockOpen: true, drawerTab: null };

  function isWideDualViewport() {
    return window.innerWidth >= WIDE_DUAL_MIN_W;
  }

  function updateSimPeekBar() {
    if (!el.simDockPeekBar) return;
    const supported = isSimSupportedInterval(state.interval);
    if (!supported) return;
    const horizon = getSimHorizonForInterval(state.interval);
    const curKey = `${horizon}:${state.market}:${state.symbol}`;
    if (el.simPeekHorizon) {
      el.simPeekHorizon.textContent = horizon === 'week' ? '本周 7天' : '今日 24h';
    }
    const r = state.sim.result;
    const matchesFull = r && r.horizon === horizon && state.sim.rawKey === curKey;
    const ps = !matchesFull && state.sim.peekKey === curKey ? state.sim.peekSummary : null;
    const pctA = matchesFull ? r.pctA : (ps ? ps.pctUp : null);
    const pctB = matchesFull ? r.pctB : (ps ? ps.pctDn : null);
    if (el.simPeekSummary && el.simPeekDot) {
      el.simPeekSummary.classList.remove('bull', 'bear');
      el.simPeekDot.classList.remove('bull', 'bear');
      if (Number.isFinite(pctA) && Number.isFinite(pctB)) {
        if (pctA >= 56) {
          el.simPeekSummary.textContent = `偏多 ${pctA}%`;
          el.simPeekSummary.classList.add('bull');
          el.simPeekDot.classList.add('bull');
        } else if (pctB >= 56) {
          el.simPeekSummary.textContent = `偏空 ${pctB}%`;
          el.simPeekSummary.classList.add('bear');
          el.simPeekDot.classList.add('bear');
        } else {
          el.simPeekSummary.textContent = `均衡 ${pctA}/${pctB}`;
        }
      } else {
        el.simPeekSummary.textContent = '';
      }
    }
  }

  function syncRightLayout(save = true, opts = {}) {
    const { skipSimFetch = false, skipWatchlistRender = false } = opts;
    const simSupported = isSimSupportedInterval(state.interval);
    if (!simSupported && (state.simDrawerOpen || state.sim.showOverlay)) {
      state.simDrawerOpen = false;
      state.sim.showOverlay = false;
      state.sim.pendingFocus = false;
    }

    const isFs = Boolean(state.wlFullscreen);
    if (isFs) {
      state.wlDockOpen = true;
    }

    const isWide = isWideDualViewport();
    lastWideDualMode = isWide;

    const hasDrawer = Boolean(state.drawerTab) && !isFs;
    const isWlOpen = Boolean(state.wlDockOpen);
    const isOverlay = hasDrawer && isWlOpen && !isWide;
    const wantSim = Boolean(state.simDrawerOpen && isWlOpen && simSupported && !isFs);

    // Derived legacy aliases
    state.panelState = (isWlOpen || hasDrawer) ? 'expanded' : 'hidden';
    state.activeRailTab = hasDrawer ? state.drawerTab : (wantSim ? 'sim' : 'watchlist');

    if (el.workspace) {
      el.workspace.classList.toggle('wl-fullscreen-active', isFs);
    }

    // 1. Left Slide-Out Secondary Column (#riskDock: 风控 / 滚仓)
    if (el.riskDock) {
      el.riskDock.dataset.state = hasDrawer ? 'expanded' : 'hidden';
      el.riskDock.classList.toggle('is-overlay', isOverlay);
      if (hasDrawer) {
        const w = Math.max(276, Math.min(420, state.drawerWidth || 306));
        el.riskDock.style.width = `${w}px`;
      }
    }
    if (el.riskDrawerTitle) {
      el.riskDrawerTitle.textContent = state.drawerTab === 'tools' ? '金字塔滚仓' : '风控终端';
    }
    if (el.riskPanel) {
      el.riskPanel.dataset.railMode = 'risk';
    }
    if (el.panelBody && hasDrawer) {
      el.panelBody.querySelectorAll('.rail-group').forEach((grp) => {
        grp.classList.toggle('hidden', grp.dataset.railGroup !== state.drawerTab);
      });
    }

    // 2. Primary Persistent Right Column (#wlSimDock: Full-Height Watchlist + GPU Pull-Up Sim Sheet)
    if (el.wlSimDock) {
      el.wlSimDock.dataset.state = isWlOpen ? 'expanded' : 'hidden';
      el.wlSimDock.classList.toggle('is-fullscreen', isFs);
      el.wlSimDock.classList.toggle('sim-split-open', wantSim);
      const splitTopPct = Math.max(22, Math.min(68, state.wlSplitPct || 37));
      const sheetPct = Math.round((100 - splitTopPct) * 10) / 10;
      el.wlSimDock.style.setProperty('--wl-split-pct', `${splitTopPct}%`);
      el.wlSimDock.style.setProperty('--sim-sheet-pct', `${sheetPct}%`);
      const dockH = el.wlSimDock.clientHeight || 760;
      el.wlSimDock.style.setProperty('--sim-sheet-pad', `${Math.round((dockH * sheetPct) / 100 + 16)}px`);
      if (isWlOpen && !isFs) {
        const w = Math.max(272, Math.min(440, state.panelWidth || 312));
        el.wlSimDock.style.width = `${w}px`;
      } else if (isFs) {
        el.wlSimDock.style.width = '';
      }
    }

    // 3. Collapsed Peek Bar & GPU Bottom Sheet
    const showPeek = isWlOpen && simSupported && !isFs;
    if (el.simDockPeekBar) el.simDockPeekBar.classList.toggle('hidden', !showPeek);
    if (el.simBottomSheet) {
      el.simBottomSheet.classList.toggle('hidden', !isWlOpen || !simSupported || isFs);
      el.simBottomSheet.classList.toggle('is-open', wantSim);
    }
    updateSimPeekBar();

    // 4. Splitter & Chart Edge Toggle & Top Bar Collapse Toggle
    if (el.panelResizer) {
      el.panelResizer.classList.toggle('hidden', isFs || (!isWlOpen && !hasDrawer));
    }
    if (el.chartDrawerToggleBtn) {
      el.chartDrawerToggleBtn.classList.toggle('hidden', isFs);
      el.chartDrawerToggleBtn.classList.toggle('is-open', hasDrawer);
      el.chartDrawerToggleBtn.title = hasDrawer ? '向右收起风控 / 滚仓面板' : '向左侧滑出风控 / 滚仓面板';
    }
    if (el.wlFullscreenBtn) {
      el.wlFullscreenBtn.classList.toggle('active', isFs);
      el.wlFullscreenBtn.title = isFs ? '还原侧栏自选（Esc）' : '全屏展开自选总览扫描表';
    }
    if (el.panelToggleBtn) {
      el.panelToggleBtn.classList.toggle('collapsed', !isWlOpen && !hasDrawer);
    }
    if (el.panelRestoreFab) el.panelRestoreFab.classList.add('hidden');

    // 5. Far-Right 4-Icon Activity Rail Active States
    if (el.rightToolRail) {
      el.rightToolRail.querySelectorAll('.right-rail-item').forEach((btn) => {
        const tab = btn.dataset.railTab;
        if (tab === 'sim') {
          btn.classList.toggle('hidden', !simSupported);
          btn.classList.toggle('active', wantSim);
        } else if (tab === 'watchlist') {
          btn.classList.toggle('active', isWlOpen && (!wantSim || isFs) && (!isOverlay || isFs));
        } else if (tab === 'main' || tab === 'tools') {
          btn.classList.toggle('active', !isFs && state.drawerTab === tab);
        }
      });
    }

    // 6. Keep Watchlist Rendered & Live Whenever Open
    if (isWlOpen) {
      if (!skipWatchlistRender) renderWatchlistPanel();
      syncWatchlistLiveStream();
      if (isFs) fetchWatchlistOverview(false);
    } else {
      syncWatchlistLiveStream();
    }

    // 7. Sync Chart Simulation Cloud With Pull-Up Sim Drawer
    const prevShowOverlay = state.sim.showOverlay;
    state.sim.showOverlay = wantSim;
    if (el.railSimDot) el.railSimDot.classList.toggle('hidden', !wantSim);
    if (wantSim) {
      if (!prevShowOverlay) state.sim.pendingFocus = true;
      if (!skipSimFetch) ensureDailySimLoaded(false);
    } else if (prevShowOverlay) {
      state.sim.pendingFocus = false;
      if (state.autoScaleY) computeAutoScaleY(false);
      render();
    }

    if (save) persistPrefs(false);
    if (!isFs) {
      requestAnimationFrame(resizeCanvas);
    }
  }

  function applyPanelState(nextState, save = true) {
    if (nextState === 'hidden') {
      savedDockBeforeHideAll = {
        wlDockOpen: Boolean(state.wlDockOpen),
        drawerTab: state.drawerTab,
      };
      state.wlFullscreen = false;
      state.wlDockOpen = false;
      state.drawerTab = null;
      state.simDrawerOpen = false;
    } else {
      state.wlDockOpen = Boolean(savedDockBeforeHideAll.wlDockOpen);
      state.drawerTab = savedDockBeforeHideAll.drawerTab || null;
      if (!state.wlDockOpen && !state.drawerTab) state.wlDockOpen = true;
    }
    syncRightLayout(save);
  }

  function syncSimRailVisibility() {
    syncRightLayout(false, { skipSimFetch: true, skipWatchlistRender: true });
  }

  function updateLiveClock() {
    if (!el.liveClock) return;
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    const ss = String(now.getSeconds()).padStart(2, '0');
    const offsetH = -now.getTimezoneOffset() / 60;
    const tz = `UTC${offsetH >= 0 ? '+' : ''}${offsetH}`;
    el.liveClock.textContent = `${hh}:${mm}:${ss} ${tz}`;
  }

  // ---------------- Event Wiring ----------------
  function bindSegGroup(container, attr, onChange) {
    container.addEventListener('click', (e) => {
      const btn = e.target.closest('button');
      if (!btn || btn.disabled || !btn.dataset[attr]) return;
      container.querySelectorAll('button').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      onChange(btn.dataset[attr]);
    });
  }

  bindSegGroup(el.marketTypeGroup, 'market', (val) => {
    const prevMarket = state.market;
    saveCurrentSymbolProfile(false);
    state.market = val;
    if (val === 'us' && prevMarket !== 'us') {
      state.lastCryptoSymbol = state.symbol;
      state.symbol = state.lastUsSymbol || 'NVDA';
    } else if (val !== 'us' && prevMarket === 'us') {
      state.lastUsSymbol = state.symbol;
      state.symbol = state.lastCryptoSymbol || 'BTCUSDT';
    }
    state.symbolFilter = 'all';
    el.symbolFilterTabs.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.filter === 'all'));
    el.activeSymbolName.textContent = formatDisplaySymbol(state.symbol);
    updateToolControlStates();
    el.symbolCountBadge.textContent = state.market === 'us' ? '全美股' : '全部';
    if (el.usPrePostWrap) el.usPrePostWrap.classList.toggle('hidden', state.market !== 'us');
    if (el.oiWrap) el.oiWrap.classList.toggle('hidden', state.market !== 'futures');
    applySymbolProfileSettings(state.market, state.symbol);
    renderPinnedTabs();
    renderWatchlistPanel();
    state.catalogLoadedMarket = null;
    persistPrefs(false);
    loadMarket();
  });

  bindSegGroup(el.intervalGroup, 'interval', (val) => {
    saveCurrentSymbolProfile(false);
    state.interval = val;
    el.extraIntervalSelect.value = '';
    el.extraIntervalSelect.classList.remove('active');
    if (state.sim.showOverlay) state.sim.pendingFocus = true;
    persistPrefs();
    loadMarket();
  });

  // Hover-to-prefetch timeframes & bottom tabs for 0ms instant switching
  el.intervalGroup.addEventListener('pointerover', (e) => {
    const btn = e.target.closest('button[data-interval]');
    if (!btn || btn.dataset.interval === state.interval) return;
    feed.prefetchChart(state.market, state.symbol, btn.dataset.interval, state.usPrePost);
    if (isSimSupportedInterval(btn.dataset.interval) && (state.sim.showOverlay || state.simDrawerOpen)) {
      prefetchDailySim(state.market, state.symbol, getSimHorizonForInterval(btn.dataset.interval));
    }
  });

  el.coreWatchlist.addEventListener('pointerover', (e) => {
    const btn = e.target.closest('button[data-sym]');
    if (!btn || btn.dataset.sym === state.symbol) return;
    const sym = btn.dataset.sym;
    const mkt = (sym === 'XAUUSDT' || sym === 'XAUTUSDT') ? 'futures' : state.market;
    feed.prefetchChart(mkt, sym, state.interval, state.usPrePost);
  });

  el.extraIntervalSelect.addEventListener('change', () => {
    const val = el.extraIntervalSelect.value;
    if (!val) return;
    saveCurrentSymbolProfile(false);
    state.interval = val;
    el.intervalGroup.querySelectorAll('button').forEach((b) => b.classList.remove('active'));
    el.extraIntervalSelect.classList.add('active');
    persistPrefs();
    loadMarket();
  });

  bindSegGroup(el.calcModeGroup, 'mode', (val) => {
    if (isToolLocked()) {
      updatePanelUI();
      showToast('🔒 风控框已锁定，请先解锁再切换模式', true);
      return;
    }
    state.calcMode = val;
    if (val === 'fixed_position' && state.exceedMode === 'clamp' && state.tool) {
      state.tool.sl = clampSlToRiskLimit(state.tool.side, state.tool.entry, state.tool.sl);
    }
    persistPrefs();
    showToast(
      val === 'fixed_position'
        ? '已切换：锁仓位 · 亏损可变（拖动 SL 实时计算真实亏损）'
        : '已切换：以损定仓（拖动 SL 将自动缩放 Qty）'
    );
    updatePanelUI();
    render();
  });

  bindSegGroup(el.exceedModeGroup, 'exceed', (val) => {
    if (isToolLocked()) {
      updatePanelUI();
      showToast('🔒 风控框已锁定，请先解锁再切换风控行为', true);
      return;
    }
    state.exceedMode = val;
    if (val === 'clamp' && state.calcMode === 'fixed_position' && state.tool) {
      state.tool.sl = clampSlToRiskLimit(state.tool.side, state.tool.entry, state.tool.sl);
      showToast('已开启硬卡模式：止损线无法拖过风控红线');
    }
    persistPrefs();
    updatePanelUI();
    render();
  });

  // Dynamic Bottom Watchlist Tabs (Click to Switch, × to Delete, Drag to Reorder)
  el.coreWatchlist.addEventListener('click', (e) => {
    const closeEl = e.target.closest('.tab-close');
    if (closeEl && closeEl.dataset.removeSym) {
      e.stopPropagation();
      removePinnedTab(closeEl.dataset.removeSym);
      return;
    }
    const btn = e.target.closest('button');
    if (!btn || !btn.dataset.sym) return;
    const sym = btn.dataset.sym;
    let switchedMarket = false;
    if ((sym === 'XAUUSDT' || sym === 'XAUTUSDT') && state.market !== 'futures') {
      saveCurrentSymbolProfile(false);
      switchedMarket = true;
      state.market = 'futures';
      el.marketTypeGroup.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.market === 'futures'));
      if (el.usPrePostWrap) el.usPrePostWrap.classList.add('hidden');
      if (el.oiWrap) el.oiWrap.classList.remove('hidden');
      state.catalogLoadedMarket = null;
    }
    const found = state.symbolCatalog.find((s) => s.symbol === sym);
    selectSymbol(sym, found ? found.tickSize : null, switchedMarket);
  });

  bindSegGroup(el.sizingTypeGroup, 'sizing', (val) => {
    if (isToolLocked()) {
      updatePanelUI();
      showToast('🔒 风控框已锁定，请先解锁再切换仓位方式', true);
      return;
    }
    const m = computeMetrics();
    // Set state.sizingType FIRST so UI & button active class are always 100% in sync!
    state.sizingType = val;
    if (m) {
      state.fixedQty = Number(m.qty.toFixed(6));
      state.notional = Number(m.notional.toFixed(2));
      state.margin = Number((m.notional / Math.max(1, state.leverage)).toFixed(2));
      el.qtyInput.value = state.fixedQty;
      el.notionalInput.value = state.notional;
      el.marginInput.value = state.margin;
    }
    persistPrefs();
    updatePanelUI();
    render();
  });

  // Symbol Modal Events
  el.symbolModalTrigger.addEventListener('click', () => openSymbolModal(false));
  if (el.openMoreSymBtn) el.openMoreSymBtn.addEventListener('click', () => openSymbolModal(true));

  function openParamPopover(which) {
    if (el.bollParamMenu) el.bollParamMenu.classList.toggle('hidden', which !== 'boll');
    if (el.vwapParamMenu) el.vwapParamMenu.classList.toggle('hidden', which !== 'vwap');
    if (el.obvParamMenu) el.obvParamMenu.classList.toggle('hidden', which !== 'obv');
    if (el.rsiParamMenu) el.rsiParamMenu.classList.toggle('hidden', which !== 'rsi');
    if (el.oiParamMenu) el.oiParamMenu.classList.toggle('hidden', which !== 'oi');
  }

  function closeParamPopovers() {
    if (el.bollParamMenu) el.bollParamMenu.classList.add('hidden');
    if (el.vwapParamMenu) el.vwapParamMenu.classList.add('hidden');
    if (el.obvParamMenu) el.obvParamMenu.classList.add('hidden');
    if (el.rsiParamMenu) el.rsiParamMenu.classList.add('hidden');
    if (el.oiParamMenu) el.oiParamMenu.classList.add('hidden');
  }

  if (el.bollCfgBtn && el.bollParamMenu) {
    el.bollCfgBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const willOpen = el.bollParamMenu.classList.contains('hidden');
      openParamPopover(willOpen ? 'boll' : null);
    });
    el.bollParamMenu.addEventListener('click', (e) => e.stopPropagation());
  }
  if (el.vwapCfgBtn && el.vwapParamMenu) {
    el.vwapCfgBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const willOpen = el.vwapParamMenu.classList.contains('hidden');
      openParamPopover(willOpen ? 'vwap' : null);
    });
    el.vwapParamMenu.addEventListener('click', (e) => e.stopPropagation());
  }
  if (el.oiCfgBtn && el.oiParamMenu) {
    el.oiCfgBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const willOpen = el.oiParamMenu.classList.contains('hidden');
      openParamPopover(willOpen ? 'oi' : null);
    });
    el.oiParamMenu.addEventListener('click', (e) => e.stopPropagation());
  }
  if (el.obvCfgBtn && el.obvParamMenu) {
    el.obvCfgBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const willOpen = el.obvParamMenu.classList.contains('hidden');
      openParamPopover(willOpen ? 'obv' : null);
    });
    el.obvParamMenu.addEventListener('click', (e) => e.stopPropagation());
  }
  if (el.rsiCfgBtn && el.rsiParamMenu) {
    el.rsiCfgBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const willOpen = el.rsiParamMenu.classList.contains('hidden');
      openParamPopover(willOpen ? 'rsi' : null);
    });
    el.rsiParamMenu.addEventListener('click', (e) => e.stopPropagation());
  }
  document.addEventListener('click', () => {
    closeParamPopovers();
    closeToolCtxMenu();
  });

  // Clicking EMA legend items on chart top-left toggles the matching topbar EMA checkbox
  [
    [el.legendEma21, el.ema21Toggle],
    [el.legendEma55, el.ema55Toggle],
    [el.legendEma200, el.ema200Toggle],
  ].forEach(([lbl, chk]) => {
    if (lbl && chk) {
      lbl.addEventListener('click', () => {
        chk.checked = !chk.checked;
        chk.dispatchEvent(new Event('change'));
      });
    }
  });

  // Right Panel Simple Collapse/Expand Toggle (Collapse All / Restore)
  if (el.panelToggleBtn) {
    el.panelToggleBtn.addEventListener('click', () => {
      applyPanelState((state.wlDockOpen || state.drawerTab) ? 'hidden' : 'expanded');
    });
  }
  if (el.panelRestoreFab) el.panelRestoreFab.addEventListener('click', () => applyPanelState('expanded'));

  if (el.heroRollBadge) {
    el.heroRollBadge.addEventListener('click', () => {
      state.wlFullscreen = false;
      state.drawerTab = 'tools';
      state.lastDrawerTab = 'tools';
      syncRightLayout(true);
    });
  }

  // FastBull-style Chart Top-Right Drawer Toggle & Drawer Header Close
  if (el.chartDrawerToggleBtn) {
    el.chartDrawerToggleBtn.addEventListener('click', () => {
      if (state.drawerTab) {
        state.drawerTab = null;
      } else {
        state.drawerTab = state.lastDrawerTab || 'main';
      }
      syncRightLayout(true);
    });
  }

  // OpenMarket-style Collapsed Sim Peek Bar & Sim Drawer Collapse Chevron
  if (el.simDockPeekBar) {
    el.simDockPeekBar.addEventListener('click', () => {
      if (!isSimSupportedInterval(state.interval)) return;
      state.wlFullscreen = false;
      state.wlDockOpen = true;
      state.simDrawerOpen = true;
      if (!isWideDualViewport()) state.drawerTab = null;
      syncRightLayout(true);
    });
  }
  if (el.simDrawerCloseBtn) {
    el.simDrawerCloseBtn.addEventListener('click', () => {
      state.simDrawerOpen = false;
      syncRightLayout(true);
    });
  }

  // FastBull-style Fullscreen Watchlist Scanner Toggle
  if (el.wlFullscreenBtn) {
    el.wlFullscreenBtn.addEventListener('click', () => {
      state.wlFullscreen = !state.wlFullscreen;
      syncRightLayout(false);
    });
  }

  if (el.wlAddBtn) {
    el.wlAddBtn.addEventListener('click', () => {
      const isPush = state.watchlistFilter === 'push';
      const preset = (state.watchlistFilter === 'all' || isPush) ? state.market : state.watchlistFilter;
      openSymbolModal(false, true, preset, isPush);
    });
  }

  if (el.wlFilterGroup) {
    el.wlFilterGroup.addEventListener('click', (e) => {
      const btn = e.target.closest('button');
      if (!btn || !btn.dataset.wlFilter) return;
      state.watchlistFilter = btn.dataset.wlFilter;
      persistPrefs(false);
      renderWatchlistPanel();
    });
  }

  if (el.wlSortChgBtn) {
    el.wlSortChgBtn.addEventListener('click', () => {
      state.watchlistSort = state.watchlistSort === 'desc' ? 'asc' : state.watchlistSort === 'asc' ? 'none' : 'desc';
      renderWatchlistPanel();
    });
  }
  if (el.wlSort7dBtn) {
    el.wlSort7dBtn.addEventListener('click', () => {
      state.watchlistSort = state.watchlistSort === '7d_desc' ? '7d_asc' : state.watchlistSort === '7d_asc' ? 'none' : '7d_desc';
      renderWatchlistPanel();
    });
  }
  if (el.wlSort30dBtn) {
    el.wlSort30dBtn.addEventListener('click', () => {
      state.watchlistSort = state.watchlistSort === '30d_desc' ? '30d_asc' : state.watchlistSort === '30d_asc' ? 'none' : '30d_desc';
      renderWatchlistPanel();
    });
  }
  if (el.wlSortVolBtn) {
    el.wlSortVolBtn.addEventListener('click', () => {
      state.watchlistSort = state.watchlistSort === 'vol_desc' ? 'vol_asc' : state.watchlistSort === 'vol_asc' ? 'none' : 'vol_desc';
      renderWatchlistPanel();
    });
  }

  document.addEventListener('visibilitychange', () => {
    syncWatchlistLiveStream();
    if (!document.hidden && state.candles.length) {
      updateLiveClock();
      updateLastBarIndicators();
      updateTickerStrip(true);
      if (state.hoverBarIdx < 0) updateOhlcBar(state.candles.length - 1);
      if (state.inspectedBarIdx >= 0) updateCandleDetailCard(false);
      updateSimLiveTick(state.candles[state.candles.length - 1].close, false);
      scheduleRender();
    }
  });

  if (el.modalMarketGroup) {
    el.modalMarketGroup.addEventListener('click', (e) => {
      const btn = e.target.closest('button');
      if (!btn || !btn.dataset.modalMarket) return;
      const nextMkt = btn.dataset.modalMarket;
      if (state.modalMarket === nextMkt) return;
      state.modalMarket = nextMkt;
      state.usRemoteSearch = [];
      state.symbolFilter = 'all';
      el.symbolFilterTabs.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.filter === 'all'));
      el.modalMarketGroup.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.modalMarket === nextMkt));
      updateSymbolModalPlaceholder();
      ensureSymbolCatalog(false, nextMkt);
    });
  }

  if (el.rightToolRail) {
    el.rightToolRail.addEventListener('click', (e) => {
      const btn = e.target.closest('.right-rail-item');
      if (!btn || !btn.dataset.railTab) return;
      const targetTab = btn.dataset.railTab;
      if (targetTab === 'main' || targetTab === 'tools') {
        state.wlFullscreen = false;
        if (state.drawerTab === targetTab) {
          state.drawerTab = null;
        } else {
          state.drawerTab = targetTab;
          state.lastDrawerTab = targetTab;
        }
        syncRightLayout(true);
      } else if (targetTab === 'watchlist') {
        if (state.wlFullscreen) {
          state.wlFullscreen = false;
          syncRightLayout(false);
          return;
        }
        if (state.simDrawerOpen && state.wlDockOpen) {
          // Full-height sim sheet is covering watchlist -> slide sim sheet down to reveal watchlist
          state.simDrawerOpen = false;
          if (!isWideDualViewport()) state.drawerTab = null;
          syncRightLayout(true);
          return;
        }
        if (!isWideDualViewport() && state.drawerTab && state.wlDockOpen) {
          // Narrow screen: drawer is overlaying watchlist -> dismiss drawer to reveal watchlist
          state.drawerTab = null;
          syncRightLayout(true);
          return;
        }
        state.wlDockOpen = !state.wlDockOpen;
        if (!state.wlDockOpen) state.simDrawerOpen = false;
        syncRightLayout(true);
      } else if (targetTab === 'sim') {
        if (!isSimSupportedInterval(state.interval)) return;
        state.wlFullscreen = false;
        if (state.simDrawerOpen && state.wlDockOpen) {
          if (!isWideDualViewport() && state.drawerTab) {
            state.drawerTab = null;
          } else {
            state.simDrawerOpen = false;
          }
        } else {
          state.wlDockOpen = true;
          state.simDrawerOpen = true;
          if (!isWideDualViewport()) state.drawerTab = null;
        }
        syncRightLayout(true);
      }
    });
  }

  // Left-Edge Drag Resizer for Primary Right Column (or Risk Drawer when Watchlist is Closed)
  if (el.panelResizer && (el.wlSimDock || el.riskDock)) {
    let resizingPanel = false;
    let resizeTarget = null;
    el.panelResizer.addEventListener('mousedown', (e) => {
      if (state.wlFullscreen || (!state.wlDockOpen && !state.drawerTab)) return;
      resizingPanel = true;
      resizeTarget = state.wlDockOpen ? 'wl' : 'drawer';
      el.panelResizer.classList.add('dragging');
      if (resizeTarget === 'wl' && el.wlSimDock) el.wlSimDock.classList.add('resizing');
      if (resizeTarget === 'drawer' && el.riskDock) el.riskDock.classList.add('resizing');
      document.body.style.cursor = 'col-resize';
      e.preventDefault();
    });
    window.addEventListener('mousemove', (e) => {
      if (!resizingPanel) return;
      const newW = Math.max(272, Math.min(440, window.innerWidth - e.clientX - 58));
      if (resizeTarget === 'wl') {
        state.panelWidth = Math.round(newW);
        if (el.wlSimDock) el.wlSimDock.style.width = `${state.panelWidth}px`;
      } else {
        state.drawerWidth = Math.round(Math.min(420, Math.max(276, newW)));
        if (el.riskDock) el.riskDock.style.width = `${state.drawerWidth}px`;
      }
    });
    window.addEventListener('mouseup', () => {
      if (!resizingPanel) return;
      resizingPanel = false;
      el.panelResizer.classList.remove('dragging');
      if (el.wlSimDock) el.wlSimDock.classList.remove('resizing');
      if (el.riskDock) el.riskDock.classList.remove('resizing');
      document.body.style.cursor = '';
      persistPrefs(false);
      resizeCanvas();
    });
  }
  el.symbolModalClose.addEventListener('click', closeSymbolModal);
  el.symbolModalBackdrop.addEventListener('click', (e) => {
    if (e.target === el.symbolModalBackdrop) closeSymbolModal();
  });
  let usSearchTimer = null;
  el.symbolSearchInput.addEventListener('input', () => {
    renderSymbolList();
    if ((state.modalMarket || state.market) === 'us') {
      const q = el.symbolSearchInput.value.trim();
      clearTimeout(usSearchTimer);
      if (!q) {
        state.usRemoteSearch = [];
        renderSymbolList();
        return;
      }
      usSearchTimer = setTimeout(async () => {
        try {
          const found = await feed.searchUsSymbols(q);
          if ((state.modalMarket || state.market) === 'us' && el.symbolSearchInput.value.trim() === q) {
            state.usRemoteSearch = found;
            renderSymbolList();
          }
        } catch (_) {}
      }, 280);
    }
  });
  el.symbolFilterTabs.addEventListener('click', (e) => {
    const tab = e.target.closest('button');
    if (!tab || !tab.dataset.filter) return;
    state.symbolFilter = tab.dataset.filter;
    el.symbolFilterTabs.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === tab));
    renderSymbolList();
  });

  window.addEventListener('keydown', (e) => {
    const tag = document.activeElement ? document.activeElement.tagName : '';
    const isTyping = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
    if (e.key === 'Escape') {
      closeSymbolModal();
      el.alertsModalBackdrop.classList.add('hidden');
      closeParamPopovers();
      if (el.netStatusPopover && !el.netStatusPopover.classList.contains('hidden')) {
        el.netStatusPopover.classList.add('hidden');
        if (el.connectionStatus) el.connectionStatus.classList.remove('open');
        return;
      }
      if (state.wlFullscreen) {
        state.wlFullscreen = false;
        syncRightLayout(false);
        return;
      }
      closeToolCtxMenu();
      closeCandleDetailCard();
      state.pendingDraw = null;
      state.measureBox = null;
      setDrawMode('pointer');
      render();
    } else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !isTyping && state.inspectedBarIdx >= 0 && state.candles.length) {
      e.preventDefault();
      const step = e.key === 'ArrowLeft' ? -1 : 1;
      const nextIdx = Math.max(0, Math.min(state.candles.length - 1, state.inspectedBarIdx + step));
      if (nextIdx !== state.inspectedBarIdx) {
        state.inspectedBarIdx = nextIdx;
        state.inspectedClickY = -1;
        updateCandleDetailCard(true);
        render();
      }
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !isTyping) {
      e.preventDefault();
      undoLastDrawing();
    } else if (e.key === '/' && !isTyping) {
      e.preventDefault();
      openSymbolModal(false);
    } else if (e.key === ']' && !isTyping) {
      e.preventDefault();
      applyPanelState((state.wlDockOpen || state.drawerTab) ? 'hidden' : 'expanded');
    } else if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === 'l' && !isTyping) {
      e.preventDefault();
      toggleToolLock();
    } else if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === 'h' && !isTyping) {
      e.preventDefault();
      toggleToolHidden();
    } else if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === 'm' && !isTyping) {
      e.preventDefault();
      const next = state.drawMode === 'measure' ? 'pointer' : 'measure';
      setDrawMode(next);
      if (next === 'measure') showToast('📏 标尺测距：直接拖动或点两点速算区间涨跌幅（按住 Shift 随时拖动也可测距）');
    }
  });

  // Scale Controls (Auto & Log)
  el.autoScaleBtn.addEventListener('click', () => setAutoScale(!state.autoScaleY));
  el.logScaleBtn.addEventListener('click', () => setScaleMode(state.scaleMode === 'log' ? 'linear' : 'log'));

  // Indicators
  [
    [el.ema21Toggle, 21],
    [el.ema55Toggle, 55],
    [el.ema200Toggle, 200],
  ].forEach(([chk, period]) => {
    chk.addEventListener('change', () => {
      state.showEma[period] = chk.checked;
      persistPrefs();
      updateOhlcBar(state.hoverBarIdx >= 0 ? state.hoverBarIdx : state.candles.length - 1);
      render();
    });
  });

  // OBV Toggle & Live Parameter Controls
  if (el.obvToggle) {
    el.obvToggle.addEventListener('change', () => {
      state.showObv = el.obvToggle.checked;
      if (state.showObv) recalcSubIndicators();
      persistPrefs();
      render();
    });
  }
  const onObvParamChange = () => {
    state.obvParams.showMa = Boolean(el.obvMaToggle.checked);
    state.obvParams.maType = el.obvMaTypeSelect.value === 'SMA' ? 'SMA' : 'EMA';
    const p = Math.max(2, Math.min(500, Math.round(Number(el.obvMaPeriodInput.value) || 20)));
    state.obvParams.maPeriod = p;
    if (!state.showObv) {
      state.showObv = true;
      el.obvToggle.checked = true;
    }
    recalcSubIndicators();
    persistPrefs();
    render();
  };
  if (el.obvMaToggle) el.obvMaToggle.addEventListener('change', onObvParamChange);
  if (el.obvMaTypeSelect) el.obvMaTypeSelect.addEventListener('change', onObvParamChange);
  if (el.obvMaPeriodInput) {
    el.obvMaPeriodInput.addEventListener('input', onObvParamChange);
    el.obvMaPeriodInput.addEventListener('change', onObvParamChange);
  }
  if (el.obvResetBtn) {
    el.obvResetBtn.addEventListener('click', () => {
      state.obvParams = { showMa: true, maType: 'EMA', maPeriod: 20 };
      syncInputsFromState();
      recalcSubIndicators();
      persistPrefs();
      render();
      showToast('OBV 参数已重置为默认 (EMA 20)');
    });
  }

  // RSI Toggle & Live Parameter Controls
  if (el.rsiToggle) {
    el.rsiToggle.addEventListener('change', () => {
      state.showRsi = el.rsiToggle.checked;
      if (state.showRsi) recalcSubIndicators();
      persistPrefs();
      render();
    });
  }
  const onRsiParamChange = () => {
    state.rsiParams.lines[0].enabled = Boolean(el.rsi1Toggle.checked);
    state.rsiParams.lines[0].period = Math.max(2, Math.min(100, Math.round(Number(el.rsi1PeriodInput.value) || 8)));
    state.rsiParams.lines[1].enabled = Boolean(el.rsi2Toggle.checked);
    state.rsiParams.lines[1].period = Math.max(2, Math.min(100, Math.round(Number(el.rsi2PeriodInput.value) || 6)));
    state.rsiParams.lines[2].enabled = Boolean(el.rsi3Toggle.checked);
    state.rsiParams.lines[2].period = Math.max(2, Math.min(100, Math.round(Number(el.rsi3PeriodInput.value) || 24)));
    state.rsiParams.ob = Math.max(50, Math.min(95, Math.round(Number(el.rsiObInput.value) || 80)));
    state.rsiParams.os = Math.max(5, Math.min(50, Math.round(Number(el.rsiOsInput.value) || 20)));
    if (!state.showRsi) {
      state.showRsi = true;
      el.rsiToggle.checked = true;
    }
    recalcSubIndicators();
    persistPrefs();
    render();
  };
  [el.rsi1Toggle, el.rsi2Toggle, el.rsi3Toggle].forEach((c) => c && c.addEventListener('change', onRsiParamChange));
  [el.rsi1PeriodInput, el.rsi2PeriodInput, el.rsi3PeriodInput, el.rsiObInput, el.rsiOsInput].forEach((inp) => {
    if (!inp) return;
    inp.addEventListener('input', onRsiParamChange);
    inp.addEventListener('change', onRsiParamChange);
  });
  if (el.rsiResetBtn) {
    el.rsiResetBtn.addEventListener('click', () => {
      state.rsiParams = {
        lines: [
          { enabled: true, period: 8, color: '#a855f7' },
          { enabled: false, period: 6, color: '#f59e0b' },
          { enabled: false, period: 24, color: '#06b6d4' },
        ],
        ob: 80,
        os: 20,
      };
      syncInputsFromState();
      recalcSubIndicators();
      persistPrefs();
      render();
      showToast('RSI 参数已重置为默认 (RSI 8 · 80/20)');
    });
  }

  el.td9Toggle.addEventListener('change', () => {
    state.showTd9 = el.td9Toggle.checked;
    if (state.showTd9) computeTD9();
    else state.td9Signals = [];
    persistPrefs();
    render();
  });

  el.pdhToggle.addEventListener('change', () => {
    state.showPdh = el.pdhToggle.checked;
    persistPrefs();
    if (state.showPdh && !state.pdh) loadMtfStatus();
    render();
  });

  if (el.rangeHlBtn) {
    el.rangeHlBtn.addEventListener('click', () => {
      if (!state.candles.length) return;
      const next = state.drawMode === 'rangehl' ? 'pointer' : 'rangehl';
      setDrawMode(next);
      if (next === 'rangehl') {
        showToast('框选区间高低点：拖动或点选一段 K 线，自动标出最高/最低点并向右延伸（Esc 取消）');
      }
    });
  }

  el.bollToggle.addEventListener('change', () => {
    state.showBoll = el.bollToggle.checked;
    if (state.showBoll) {
      const bp = Math.max(2, Math.min(1000, Math.round(Number(state.bollParams?.period) || 400)));
      const bm = Math.max(0.5, Math.min(5, Number(state.bollParams?.mult) || 2));
      state.boll = computeBOLL(state.candles, bp, bm);
    }
    persistPrefs();
    updateOhlcBar(state.hoverBarIdx >= 0 ? state.hoverBarIdx : state.candles.length - 1);
    render();
  });

  const onBollParamChange = () => {
    const bp = Math.max(2, Math.min(1000, Math.round(Number(el.bollPeriodInput.value) || 400)));
    const bm = Math.max(0.5, Math.min(5, parseFloat(el.bollMultInput.value) || 2));
    state.bollParams = { period: bp, mult: Number(bm.toFixed(2)) };
    if (!state.showBoll) {
      state.showBoll = true;
      el.bollToggle.checked = true;
    }
    state.boll = computeBOLL(state.candles, bp, bm);
    persistPrefs();
    updateOhlcBar(state.hoverBarIdx >= 0 ? state.hoverBarIdx : state.candles.length - 1);
    render();
  };
  if (el.bollPeriodInput) {
    el.bollPeriodInput.addEventListener('input', onBollParamChange);
    el.bollPeriodInput.addEventListener('change', onBollParamChange);
  }
  if (el.bollMultInput) {
    el.bollMultInput.addEventListener('input', onBollParamChange);
    el.bollMultInput.addEventListener('change', onBollParamChange);
  }
  if (el.bollResetBtn) {
    el.bollResetBtn.addEventListener('click', () => {
      state.bollParams = { period: 400, mult: 2 };
      syncInputsFromState();
      state.boll = computeBOLL(state.candles, 400, 2);
      persistPrefs();
      updateOhlcBar(state.hoverBarIdx >= 0 ? state.hoverBarIdx : state.candles.length - 1);
      render();
      showToast('BOLL 参数已重置为默认 (400, 2)');
    });
  }

  // VWAP Toggle & Live Parameter Controls
  if (el.vwapToggle) {
    el.vwapToggle.addEventListener('change', () => {
      state.showVwap = el.vwapToggle.checked;
      if (state.showVwap) {
        state.vwap = computeVWAP(state.candles, state.vwapParams, state.market, state.interval);
      }
      persistPrefs();
      updateOhlcBar(state.hoverBarIdx >= 0 ? state.hoverBarIdx : state.candles.length - 1);
      render();
    });
  }
  const onVwapParamChange = () => {
    const anchor = el.vwapAnchorSelect ? el.vwapAnchorSelect.value : 'auto';
    const validAnchor = ['auto', 'rolling', 'D', 'W', 'M'].includes(anchor) ? anchor : 'auto';
    const period = Math.max(2, Math.min(500, Math.round(Number(el.vwapPeriodInput?.value) || 20)));
    state.vwapParams = {
      anchor: validAnchor,
      period,
      band1: Boolean(el.vwapBand1Toggle && el.vwapBand1Toggle.checked),
      band2: Boolean(el.vwapBand2Toggle && el.vwapBand2Toggle.checked),
    };
    if (el.vwapPeriodField) el.vwapPeriodField.classList.toggle('hidden', validAnchor !== 'rolling');
    if (!state.showVwap && el.vwapToggle) {
      state.showVwap = true;
      el.vwapToggle.checked = true;
    }
    state.vwap = computeVWAP(state.candles, state.vwapParams, state.market, state.interval);
    persistPrefs();
    updateOhlcBar(state.hoverBarIdx >= 0 ? state.hoverBarIdx : state.candles.length - 1);
    render();
  };
  if (el.vwapAnchorSelect) el.vwapAnchorSelect.addEventListener('change', onVwapParamChange);
  if (el.vwapPeriodInput) el.vwapPeriodInput.addEventListener('input', onVwapParamChange);
  if (el.vwapBand1Toggle) el.vwapBand1Toggle.addEventListener('change', onVwapParamChange);
  if (el.vwapBand2Toggle) el.vwapBand2Toggle.addEventListener('change', onVwapParamChange);
  if (el.vwapResetBtn) {
    el.vwapResetBtn.addEventListener('click', () => {
      state.vwapParams = { anchor: 'auto', period: 20, band1: false, band2: false };
      syncInputsFromState();
      state.vwap = computeVWAP(state.candles, state.vwapParams, state.market, state.interval);
      persistPrefs();
      updateOhlcBar(state.hoverBarIdx >= 0 ? state.hoverBarIdx : state.candles.length - 1);
      render();
      showToast('VWAP 参数已重置为默认');
    });
  }

  // OI (Open Interest — Futures Only) Toggle & Parameter Controls
  if (el.oiToggle) {
    el.oiToggle.addEventListener('change', () => {
      state.showOi = el.oiToggle.checked;
      persistPrefs();
      if (state.showOi && state.market === 'futures') {
        loadOiData();
      }
      render();
    });
  }
  const onOiParamChange = () => {
    const unit = el.oiUnitSelect && el.oiUnitSelect.value === 'qty' ? 'qty' : 'usdt';
    const showMa = Boolean(el.oiMaToggle && el.oiMaToggle.checked);
    const maPeriod = Math.max(2, Math.min(120, Math.round(Number(el.oiMaPeriodInput?.value) || 20)));
    state.oiParams = { unit, showMa, maPeriod };
    if (!state.showOi && el.oiToggle) {
      state.showOi = true;
      el.oiToggle.checked = true;
    }
    if (state.market === 'futures') {
      if (!state.oiRaw || state.oiRaw.symbol !== state.symbol) {
        loadOiData();
      } else {
        alignOiToCandles();
      }
    }
    persistPrefs();
    render();
  };
  if (el.oiUnitSelect) el.oiUnitSelect.addEventListener('change', onOiParamChange);
  if (el.oiMaToggle) el.oiMaToggle.addEventListener('change', onOiParamChange);
  if (el.oiMaPeriodInput) el.oiMaPeriodInput.addEventListener('input', onOiParamChange);
  if (el.oiResetBtn) {
    el.oiResetBtn.addEventListener('click', () => {
      state.oiParams = { unit: 'usdt', showMa: true, maPeriod: 20 };
      syncInputsFromState();
      alignOiToCandles();
      persistPrefs();
      render();
      showToast('OI 持仓量参数已重置为默认 (USDT · MA20)');
    });
  }

  // US Pre-Market / After-Hours Extended K-lines Toggle
  if (el.usPrePostToggle) {
    el.usPrePostToggle.addEventListener('change', () => {
      state.usPrePost = el.usPrePostToggle.checked;
      persistPrefs();
      syncWatchlistLiveStream();
      if (state.market === 'us') {
        showToast(state.usPrePost ? '已开启美股盘前盘后延长时段 K 线' : '已切换为美股常规交易时段 K 线');
        loadMarket();
      }
    });
  }

  // Top & Rail Tool Actions
  el.createLongBtn.addEventListener('click', () => createPositionTool('long'));
  el.createShortBtn.addEventListener('click', () => createPositionTool('short'));
  el.railLongBtn.addEventListener('click', () => createPositionTool('long'));
  el.railShortBtn.addEventListener('click', () => createPositionTool('short'));
  el.railPointerBtn.addEventListener('click', () => setDrawMode('pointer'));
  if (el.railTrendBtn) {
    el.railTrendBtn.addEventListener('click', () => {
      const next = state.drawMode === 'trendline' ? 'pointer' : 'trendline';
      setDrawMode(next);
      if (next === 'trendline') showToast('趋势线：点击起点 → 点击终点（右键可删除）');
    });
  }
  el.railHLineBtn.addEventListener('click', () => {
    setDrawMode(state.drawMode === 'hline' ? 'pointer' : 'hline');
    if (state.drawMode === 'hline') showToast('点击图表任意位置放置水平支撑/阻力线');
  });
  if (el.railFibBtn) {
    el.railFibBtn.addEventListener('click', () => {
      const next = state.drawMode === 'fib' ? 'pointer' : 'fib';
      setDrawMode(next);
      if (next === 'fib') showToast('斐波那契回撤：点击波段起点 → 点击终点（自动画黄金分割）');
    });
  }
  if (el.railRectBtn) {
    el.railRectBtn.addEventListener('click', () => {
      const next = state.drawMode === 'rect' ? 'pointer' : 'rect';
      setDrawMode(next);
      if (next === 'rect') showToast('矩形箱体：点击对角起点 → 点击终点画供需区间');
    });
  }
  if (el.railMeasureBtn) {
    el.railMeasureBtn.addEventListener('click', () => {
      const next = state.drawMode === 'measure' ? 'pointer' : 'measure';
      setDrawMode(next);
      if (next === 'measure') showToast('📏 标尺测距：按下拖动或点两点速算涨跌幅%（平时按住 Shift 拖动也能秒测）');
    });
  }
  if (el.railTextBtn) {
    el.railTextBtn.addEventListener('click', () => {
      const next = state.drawMode === 'text' ? 'pointer' : 'text';
      setDrawMode(next);
      if (next === 'text') showToast('文字标注：点击图表任意位置添加便签注释');
    });
  }
  if (el.railUndoBtn) el.railUndoBtn.addEventListener('click', undoLastDrawing);
  el.railAlertBtn.addEventListener('click', () => {
    setDrawMode(state.drawMode === 'alert' ? 'pointer' : 'alert');
    if (state.drawMode === 'alert') showToast('🔔 点击图表任意价位放置到价预警线（到价自动响铃+弹窗）');
  });

  // Alerts & Telegram Modal Events
  el.alertListBtn.addEventListener('click', () => {
    el.alertsModalBackdrop.classList.remove('hidden');
    pullAlertsFromVps();
    renderAlertsList();
    loadTelegramConfig(true);
  });
  if (el.alertsModalTabs) {
    el.alertsModalTabs.addEventListener('click', (e) => {
      const tab = e.target.closest('button[data-alert-tab]');
      if (!tab) return;
      const which = tab.dataset.alertTab;
      el.alertsModalTabs.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === tab));
      if (el.alertsTabPane) el.alertsTabPane.classList.toggle('hidden', which !== 'alerts');
      if (el.telegramTabPane) el.telegramTabPane.classList.toggle('hidden', which !== 'telegram');
      if (which === 'telegram') loadTelegramConfig(true);
    });
  }
  if (el.alertsScopeGroup) {
    el.alertsScopeGroup.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-scope]');
      if (!btn) return;
      alertsViewScope = btn.dataset.scope === 'all' ? 'all' : 'current';
      el.alertsScopeGroup.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
      renderAlertsList();
    });
  }
  if (el.tgDetectChatBtn) el.tgDetectChatBtn.addEventListener('click', detectTelegramChatId);
  if (el.tgSaveBtn) el.tgSaveBtn.addEventListener('click', saveTelegramConfig);
  if (el.tgTestBtn) el.tgTestBtn.addEventListener('click', sendTelegramTestMsg);
  if (el.tgDigestTestBtn) el.tgDigestTestBtn.addEventListener('click', sendTelegramSimDigestNow);
  if (el.tgManagePushListBtn) {
    el.tgManagePushListBtn.addEventListener('click', () => {
      el.alertsModalBackdrop.classList.add('hidden');
      state.wlFullscreen = false;
      state.wlDockOpen = true;
      if (!isWideDualViewport()) state.drawerTab = null;
      state.watchlistFilter = 'push';
      persistPrefs(false);
      syncRightLayout(true);
      renderWatchlistPanel();
      syncWatchlistLiveStream();
    });
  }
  el.alertsModalClose.addEventListener('click', () => el.alertsModalBackdrop.classList.add('hidden'));
  el.alertsModalBackdrop.addEventListener('click', (e) => {
    if (e.target === el.alertsModalBackdrop) el.alertsModalBackdrop.classList.add('hidden');
  });
  el.addAlertPriceBtn.addEventListener('click', () => {
    const val = parseFloat(el.alertPriceInput.value);
    if (!Number.isFinite(val) || val <= 0) return;
    addPriceAlert(val);
    el.alertPriceInput.value = '';
  });
  el.addEntryAlertBtn.addEventListener('click', () => {
    if (!state.tool) return;
    addPriceAlert(state.tool.entry, '开仓位 Entry');
  });
  el.add2RAlertBtn.addEventListener('click', () => {
    const m = computeMetrics();
    if (!m || !m.pyramid) return;
    addPriceAlert(m.pyramid.s2.price, '+2R 加仓解锁');
  });

  el.railMagnetBtn.addEventListener('click', toggleMagnet);
  el.railFitBtn.addEventListener('click', () => fitView(true));
  if (el.clearToolBtn) {
    el.clearToolBtn.addEventListener('click', () => {
      if (isToolLocked()) {
        showToast('🔒 风控框已锁定，请先解锁再删除', true);
        return;
      }
      state.tool = null;
      state.toolHidden = false;
      saveCurrentSymbolProfile(true);
      updatePanelUI();
      render();
      showToast('已删除当前风控框');
    });
  }
  if (el.toolLockBtn) el.toolLockBtn.addEventListener('click', toggleToolLock);
  if (el.toolRestorePill) el.toolRestorePill.addEventListener('click', toggleToolHidden);
  if (el.toolCtxMenu) el.toolCtxMenu.addEventListener('click', (e) => e.stopPropagation());
  if (el.ctxSnapEntryBtn) {
    el.ctxSnapEntryBtn.addEventListener('click', () => {
      closeToolCtxMenu();
      snapEntryToLivePrice();
    });
  }
  if (el.ctxSnapSlBtn) {
    el.ctxSnapSlBtn.addEventListener('click', () => {
      closeToolCtxMenu();
      snapSlToRiskLimit();
    });
  }
  if (el.ctxFlipBtn) {
    el.ctxFlipBtn.addEventListener('click', () => {
      closeToolCtxMenu();
      flipPositionToolSide();
    });
  }
  if (el.toolCtxMenu) {
    el.toolCtxMenu.querySelectorAll('.ctx-vis-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        closeToolCtxMenu();
        setToolVisibilityMode(btn.dataset.vis || 'all');
      });
    });
  }
  if (el.ctxOpenPosBtn) {
    el.ctxOpenPosBtn.addEventListener('click', () => {
      closeToolCtxMenu();
      toggleToolOpenPos();
    });
  }
  if (el.ctxLockBtn) {
    el.ctxLockBtn.addEventListener('click', () => {
      closeToolCtxMenu();
      toggleToolLock();
    });
  }
  if (el.ctxLayerBtn) {
    el.ctxLayerBtn.addEventListener('click', () => {
      closeToolCtxMenu();
      toggleToolLayer();
    });
  }
  if (el.ctxHideBtn) {
    el.ctxHideBtn.addEventListener('click', () => {
      closeToolCtxMenu();
      toggleToolHidden();
    });
  }
  if (el.ctxDeleteBtn) {
    el.ctxDeleteBtn.addEventListener('click', () => {
      closeToolCtxMenu();
      if (isToolLocked()) {
        showToast('🔒 风控框已锁定，请先解锁再删除', true);
        return;
      }
      state.tool = null;
      state.toolHidden = false;
      saveCurrentSymbolProfile(true);
      updatePanelUI();
      render();
      showToast('已删除当前风控框');
    });
  }
  el.railClearLinesBtn.addEventListener('click', () => {
    state.hlines = [];
    state.drawings = [];
    state.pendingDraw = null;
    state.measureBox = null;
    syncRangeHlBtnUI();
    saveCurrentSymbolProfile(false);
    showToast('已清空全部画线');
    render();
  });

  function updateCandleStyleBtnUI() {
    if (!el.candleStyleBtn) return;
    const style = state.candleStyle || 'hollow';
    const labels = {
      hollow: '当前：空心K（绿空心涨 / 红实心跌）· 点击切换',
      classic: '当前：红绿K（红绿实心）· 点击切换',
      mono: '当前：黑白K（橙空心涨 / 灰实心跌）· 点击切换',
    };
    el.candleStyleBtn.dataset.style = style;
    el.candleStyleBtn.title = labels[style] || labels.hollow;
  }

  el.candleStyleBtn.addEventListener('click', () => {
    const order = ['hollow', 'classic', 'mono'];
    const next = order[(order.indexOf(state.candleStyle) + 1) % order.length];
    state.candleStyle = next;
    updateCandleStyleBtnUI();
    persistPrefs();
    showToast(
      next === 'hollow'
        ? 'K线样式：绿空心涨 / 红实心跌'
        : next === 'classic'
          ? 'K线样式：红绿实心'
          : 'K线样式：极简黑白'
    );
    render();
  });

  if (el.gridToggleBtn) {
    el.gridToggleBtn.addEventListener('click', () => {
      state.showGrid = !state.showGrid;
      el.gridToggleBtn.classList.toggle('active', state.showGrid);
      el.gridToggleBtn.title = state.showGrid ? '隐藏 K 线背景网格线' : '显示 K 线背景网格线';
      persistPrefs();
      showToast(state.showGrid ? '已显示背景网格线' : '已隐藏背景网格线');
      render();
    });
  }

  el.themeToggleBtn.addEventListener('click', () => {
    state.chartTheme = state.chartTheme === 'dark' ? 'light' : 'dark';
    document.body.dataset.theme = state.chartTheme;
    el.themeToggleBtn.textContent = state.chartTheme === 'light' ? '☀️' : '🌙';
    if (el.gridToggleBtn) {
      el.gridToggleBtn.classList.toggle('active', state.showGrid);
      el.gridToggleBtn.title = state.showGrid ? '隐藏 K 线背景网格线' : '显示 K 线背景网格线';
    }
    persistPrefs();
    render();
  });

  if (el.connectionStatus) {
    el.connectionStatus.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!el.netStatusPopover) return;
      const willOpen = el.netStatusPopover.classList.contains('hidden');
      el.netStatusPopover.classList.toggle('hidden', !willOpen);
      el.connectionStatus.classList.toggle('open', willOpen);
      if (willOpen) {
        renderNetLatencyPopover();
        probeNetworkLatency();
      }
    });
  }
  if (el.netReconnectBtn) {
    el.netReconnectBtn.addEventListener('click', () => {
      loadMarket();
      probeNetworkLatency();
      if (el.netStatusPopover) el.netStatusPopover.classList.add('hidden');
      if (el.connectionStatus) el.connectionStatus.classList.remove('open');
      showToast('正在重新连接行情...');
    });
  }
  document.addEventListener('pointerdown', (e) => {
    if (
      el.netStatusPopover &&
      !el.netStatusPopover.classList.contains('hidden') &&
      !el.netStatusPopover.contains(e.target) &&
      (!el.connectionStatus || !el.connectionStatus.contains(e.target))
    ) {
      el.netStatusPopover.classList.add('hidden');
      if (el.connectionStatus) el.connectionStatus.classList.remove('open');
    }
  });

  // Numeric Inputs
  function onNumericInput(inputEl, key, cb) {
    inputEl.addEventListener('input', () => {
      if (isToolLocked()) {
        inputEl.value = state[key];
        showToast('🔒 风控框已锁定，请先解锁再修改仓位参数', true);
        return;
      }
      const val = parseFloat(inputEl.value);
      if (!Number.isFinite(val) || val < 0) return;
      state[key] = val;
      if (cb) cb(val);
      if (state.calcMode === 'fixed_position' && state.exceedMode === 'clamp' && state.tool) {
        state.tool.sl = clampSlToRiskLimit(state.tool.side, state.tool.entry, state.tool.sl);
      }
      persistPrefs();
      updatePanelUI();
      render();
    });
  }

  function syncBalanceFromPosition() {
    const lev = Math.max(1, state.market === 'spot' ? 1 : (Number(state.leverage) || 1));
    const refPrice = state.tool ? state.tool.entry : (state.candles.length ? state.candles[state.candles.length - 1].close : 0);
    let posVal = Number(state.notional) || 0;
    if (state.sizingType === 'margin') {
      posVal = (Number(state.margin) || 0) * lev;
    } else if (state.sizingType === 'qty') {
      posVal = (Number(state.fixedQty) || 0) * refPrice;
    }
    if (posVal > 0 && Number.isFinite(posVal)) {
      const rounded = Number(posVal.toFixed(2));
      state.accountBalance = rounded;
      state.notional = rounded;
      if (state.sizingType !== 'margin') {
        state.margin = Number((rounded / lev).toFixed(2));
      }
      if (state.sizingType !== 'qty' && refPrice > 0) {
        state.fixedQty = Number((rounded / refPrice).toFixed(6));
      }
      if (document.activeElement !== el.accountBalance) el.accountBalance.value = state.accountBalance;
      if (document.activeElement !== el.notionalInput) el.notionalInput.value = state.notional;
      if (document.activeElement !== el.marginInput) el.marginInput.value = state.margin;
      if (document.activeElement !== el.qtyInput) el.qtyInput.value = state.fixedQty;
    }
  }

  function syncPositionFromBalance(val) {
    if (!(val > 0)) return;
    const lev = Math.max(1, state.market === 'spot' ? 1 : (Number(state.leverage) || 1));
    const rounded = Number(val.toFixed(2));
    state.accountBalance = rounded;
    state.notional = rounded;
    state.margin = Number((rounded / lev).toFixed(2));
    const refPrice = state.tool ? state.tool.entry : (state.candles.length ? state.candles[state.candles.length - 1].close : 0);
    if (refPrice > 0) state.fixedQty = Number((rounded / refPrice).toFixed(6));
    if (document.activeElement !== el.notionalInput) el.notionalInput.value = state.notional;
    if (document.activeElement !== el.marginInput) el.marginInput.value = state.margin;
    if (document.activeElement !== el.qtyInput) el.qtyInput.value = state.fixedQty;
  }

  // Changing leverage ALWAYS keeps current notional & anchored balance fixed, and reverse-calculates Margin = Notional / Leverage
  function syncMarginFromLeverage() {
    const lev = Math.max(1, state.market === 'spot' ? 1 : (Number(state.leverage) || 1));
    const baseNotional = Number(state.notional) || Number(state.accountBalance) || 1000;
    if (baseNotional > 0 && Number.isFinite(baseNotional)) {
      const roundedNotional = Number(baseNotional.toFixed(2));
      state.notional = roundedNotional;
      state.accountBalance = roundedNotional;
      state.margin = Number((roundedNotional / lev).toFixed(2));
      if (document.activeElement !== el.marginInput) el.marginInput.value = state.margin;
      if (document.activeElement !== el.notionalInput) el.notionalInput.value = state.notional;
      if (document.activeElement !== el.accountBalance) el.accountBalance.value = state.accountBalance;
    }
  }

  onNumericInput(el.accountBalance, 'accountBalance', (val) => {
    if (state.calcMode !== 'fixed_position') return;
    syncPositionFromBalance(val);
  });
  onNumericInput(el.riskLimitPct, 'riskLimitPct', (val) => {
    el.riskQuickPills.querySelectorAll('button').forEach((b) => b.classList.toggle('active', Number(b.dataset.risk) === val));
  });
  onNumericInput(el.marginInput, 'margin', () => {
    syncBalanceFromPosition();
  });
  onNumericInput(el.leverageInput, 'leverage', (val) => {
    el.levQuickPills.querySelectorAll('button').forEach((b) => b.classList.toggle('active', Number(b.dataset.lev) === val));
    syncMarginFromLeverage();
  });
  onNumericInput(el.notionalInput, 'notional', () => {
    syncBalanceFromPosition();
  });
  onNumericInput(el.qtyInput, 'fixedQty', () => {
    syncBalanceFromPosition();
  });
  onNumericInput(el.feeRateInput, 'feeRatePct');

  el.riskQuickPills.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn || !btn.dataset.risk) return;
    if (isToolLocked()) {
      showToast('🔒 风控框已锁定，请先解锁再修改风险上限', true);
      return;
    }
    state.riskLimitPct = Number(btn.dataset.risk);
    el.riskLimitPct.value = state.riskLimitPct;
    el.riskQuickPills.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
    if (state.calcMode === 'fixed_position' && state.exceedMode === 'clamp' && state.tool) {
      state.tool.sl = clampSlToRiskLimit(state.tool.side, state.tool.entry, state.tool.sl);
    }
    persistPrefs();
    updatePanelUI();
    render();
  });

  el.levQuickPills.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn || !btn.dataset.lev) return;
    if (isToolLocked()) {
      showToast('🔒 风控框已锁定，请先解锁再修改杠杆', true);
      return;
    }
    state.leverage = Number(btn.dataset.lev);
    el.leverageInput.value = state.leverage;
    el.levQuickPills.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
    syncMarginFromLeverage();
    persistPrefs();
    updatePanelUI();
    render();
  });

  el.includeFeeToggle.addEventListener('change', () => {
    if (isToolLocked()) {
      el.includeFeeToggle.checked = state.includeFee;
      showToast('🔒 风控框已锁定，请先解锁再修改手续费设置', true);
      return;
    }
    state.includeFee = el.includeFeeToggle.checked;
    persistPrefs();
    updatePanelUI();
    render();
  });

  el.showLiqToggle.addEventListener('change', () => {
    state.showLiq = el.showLiqToggle.checked;
    persistPrefs();
    updatePanelUI();
    render();
  });

  el.showRiskLineToggle.addEventListener('change', () => {
    state.showRiskLine = el.showRiskLineToggle.checked;
    persistPrefs();
    render();
  });

  el.showRRulerToggle.addEventListener('change', () => {
    state.showRRuler = el.showRRulerToggle.checked;
    persistPrefs();
    render();
  });

  if (el.exportBackupBtn) {
    el.exportBackupBtn.addEventListener('click', exportConfigBackup);
  }
  if (el.importBackupBtn && el.importBackupInput) {
    el.importBackupBtn.addEventListener('click', () => {
      el.importBackupInput.value = '';
      el.importBackupInput.click();
    });
    el.importBackupInput.addEventListener('change', () => {
      const f = el.importBackupInput.files && el.importBackupInput.files[0];
      if (f) importConfigBackup(f);
    });
  }

  // Pyramid 5:3:2 Rolling Plan Events (fixed +2R / +3R)
  el.pyrRatioPills.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn || !btn.dataset.ratio) return;
    if (isToolLocked()) {
      showToast('🔒 风控框已锁定，请先解锁再修改滚仓比例', true);
      return;
    }
    state.pyrRatio = btn.dataset.ratio;
    el.pyrRatioPills.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
    persistPrefs();
    updatePanelUI();
    render();
  });

  function parseUserPrice(raw) {
    // Normalize full-width digits/punctuation from Chinese IME (e.g. ５１１１９。６５ / 51，119.65)
    const normalized = String(raw || '')
      .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
      .replace(/[。．]/g, '.')
      .replace(/[，,]/g, '')
      .trim()
      .replace(/[\s$￥_]/g, '');
    if (!normalized) return NaN;
    if (!/^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(normalized)) return NaN;
    const val = Number(normalized);
    return Number.isFinite(val) && val > 0 ? val : NaN;
  }

  function validatePriceBoxValue(field, val, tool) {
    if (!Number.isFinite(val) || val <= 0) {
      return { ok: false, reason: '' };
    }
    if (!tool) return { ok: false, reason: '' };
    const isLong = tool.side === 'long';
    if (field === 'tp') {
      if (isLong && val <= tool.entry) {
        return { ok: false, reason: `做多止盈 TP 需高于开仓价 ${fmtPrice(tool.entry)}` };
      }
      if (!isLong && val >= tool.entry) {
        return { ok: false, reason: `做空止盈 TP 需低于开仓价 ${fmtPrice(tool.entry)}` };
      }
    } else if (field === 'sl') {
      if (isLong && val >= tool.entry) {
        return { ok: false, reason: `做多止损 SL 需低于开仓价 ${fmtPrice(tool.entry)}` };
      }
      if (!isLong && val <= tool.entry) {
        return { ok: false, reason: `做空止损 SL 需高于开仓价 ${fmtPrice(tool.entry)}` };
      }
    }
    return { ok: true, reason: '' };
  }

  function syncPriceInputsNow(tool) {
    if (!tool) return;
    if (el.tpPriceInput) {
      el.tpPriceInput.value = fmtPriceRaw(tool.tp);
      el.tpPriceInput.classList.remove('is-invalid');
      el.tpPriceInput.title = '';
    }
    if (el.entryPriceInput) {
      el.entryPriceInput.value = fmtPriceRaw(tool.entry);
      el.entryPriceInput.classList.remove('is-invalid');
      el.entryPriceInput.title = '';
    }
    if (el.slPriceInput) {
      el.slPriceInput.value = fmtPriceRaw(tool.sl);
      el.slPriceInput.classList.remove('is-invalid');
      el.slPriceInput.title = '';
    }
  }

  function applyPriceEditFromBase(t, base, field, val) {
    let shifted = false;
    let clamped = false;
    if (field === 'tp') {
      t.tp = val;
      if (!t.shot2 || !t.shot2.enabled) t.shot2 = defaultShot2ForTool(t);
    } else if (field === 'sl') {
      let nextSl = val;
      if (state.calcMode === 'fixed_position' && state.exceedMode === 'clamp') {
        const lim = clampSlToRiskLimit(t.side, base.entry, val);
        if (Math.abs(lim - val) > 1e-9) {
          nextSl = lim;
          clamped = true;
        }
      }
      t.sl = nextSl;
      if (!t.shot2 || !t.shot2.enabled) t.shot2 = defaultShot2ForTool(t);
    } else if (field === 'entry') {
      const insideBounds =
        t.side === 'long'
          ? val > base.sl && val < base.tp
          : val < base.sl && val > base.tp;
      t.entry = val;
      if (insideBounds) {
        t.tp = base.tp;
        t.sl = base.sl;
      } else {
        const tpDist = Math.max(val * 0.005, Math.abs(base.tp - base.entry));
        const slDist = Math.max(val * 0.002, Math.abs(base.entry - base.sl));
        if (t.side === 'long') {
          t.tp = val + tpDist;
          t.sl = Math.max(MIN_LOG_PRICE, val - slDist);
        } else {
          t.tp = Math.max(MIN_LOG_PRICE, val - tpDist);
          t.sl = val + slDist;
        }
        shifted = true;
      }
      if (state.calcMode === 'fixed_position' && state.exceedMode === 'clamp') {
        const lim = clampSlToRiskLimit(t.side, t.entry, t.sl);
        if (Math.abs(lim - t.sl) > 1e-9) {
          t.sl = lim;
          clamped = true;
        }
      }
      t.shot2 = defaultShot2ForTool(t);
    }
    return { shifted, clamped };
  }

  function onPriceBoxChange(inputEl, field) {
    if (!inputEl) return;
    let skipNextBlur = false;
    let selectOnMouseUp = false;
    let origSnap = null;
    let dirtyLive = false;
    let liveSaveTimer = null;

    const clearLiveSave = () => {
      if (liveSaveTimer) {
        clearTimeout(liveSaveTimer);
        liveSaveTimer = null;
      }
    };

    const captureOrig = () => {
      clearLiveSave();
      if (state.tool) {
        origSnap = { entry: state.tool.entry, tp: state.tool.tp, sl: state.tool.sl };
      } else {
        origSnap = null;
      }
      dirtyLive = false;
    };

    const restoreOrig = () => {
      clearLiveSave();
      if (state.tool && origSnap && dirtyLive) {
        state.tool.entry = origSnap.entry;
        state.tool.tp = origSnap.tp;
        state.tool.sl = origSnap.sl;
        state.tool.shot2 = defaultShot2ForTool(state.tool);
        saveCurrentSymbolProfile(true);
        updatePanelUI();
        render();
      }
      dirtyLive = false;
    };

    const commit = () => {
      clearLiveSave();
      inputEl.classList.remove('is-invalid');
      inputEl.title = '';
      if (!state.tool) {
        inputEl.value = '';
        origSnap = null;
        dirtyLive = false;
        return;
      }
      const t = state.tool;
      const base = origSnap || { entry: t.entry, tp: t.tp, sl: t.sl };
      if (!isToolVisibleInCurrentInterval()) {
        restoreOrig();
        syncPriceInputsNow(t);
        showToast('👁 风控框已隐藏，请先恢复显示后再修改价格');
        return;
      }
      if (t.locked) {
        restoreOrig();
        syncPriceInputsNow(t);
        showToast('🔒 风控框已锁定，请先解锁再修改价格');
        return;
      }

      const val = parseUserPrice(inputEl.value);
      const check = validatePriceBoxValue(field, val, { ...t, entry: base.entry, tp: base.tp, sl: base.sl });
      if (!check.ok) {
        restoreOrig();
        syncPriceInputsNow(t);
        if (check.reason) showToast(check.reason, true);
        origSnap = null;
        return;
      }

      if (!dirtyLive && Math.abs(val - base[field]) <= 1e-12) {
        inputEl.value = fmtPriceRaw(t[field]);
        origSnap = null;
        return;
      }

      const { shifted, clamped } = applyPriceEditFromBase(t, base, field, val);
      dirtyLive = false;
      origSnap = null;

      if (field === 'sl' && clamped) {
        showToast(`🛑 已硬卡在 ${state.riskLimitPct}% 风控红线，止损自动限制在 ${fmtPrice(t.sl)}`, true);
      } else if (field === 'entry') {
        if (shifted && clamped) {
          showToast(`开仓价超出原区间，已同步平移止盈/止损并卡齐 ${state.riskLimitPct}% 风控红线`);
        } else if (shifted) {
          showToast('开仓价超出原区间，已同步平移止盈/止损（保持原间距）');
        } else if (clamped) {
          showToast(`🛑 调整开仓价后，止损已同步卡齐 ${state.riskLimitPct}% 风控红线`);
        }
      }

      syncPriceInputsNow(t);
      saveCurrentSymbolProfile(true);
      updatePanelUI();
      render();
    };

    inputEl.addEventListener('mousedown', () => {
      if (document.activeElement !== inputEl) selectOnMouseUp = true;
    });
    inputEl.addEventListener('focus', () => {
      captureOrig();
      inputEl.select();
    });
    inputEl.addEventListener('mouseup', (e) => {
      if (selectOnMouseUp) {
        e.preventDefault();
        selectOnMouseUp = false;
      }
    });
    inputEl.addEventListener('input', () => {
      if (!state.tool || state.tool.locked || !isToolVisibleInCurrentInterval()) {
        inputEl.classList.remove('is-invalid');
        inputEl.title = '';
        return;
      }
      if (!origSnap) captureOrig();
      const base = origSnap;
      const raw = inputEl.value.trim();
      if (!raw) {
        inputEl.classList.remove('is-invalid');
        inputEl.title = '';
        return;
      }
      const val = parseUserPrice(raw);
      const check = validatePriceBoxValue(field, val, { ...state.tool, entry: base.entry, tp: base.tp, sl: base.sl });
      inputEl.classList.toggle('is-invalid', !check.ok);
      inputEl.title = check.ok ? '' : (check.reason || '请输入大于 0 的有效价格');

      // Safe live-typing update: apply immediately whenever typed price is valid & same magnitude (0.35x..3x)
      // so chart & metrics respond live as you type without jumping wildly mid-backspace!
      if (check.ok && base[field] > 0) {
        const ratio = val / base[field];
        if (ratio >= 0.35 && ratio <= 3.0) {
          applyPriceEditFromBase(state.tool, base, field, val);
          dirtyLive = true;
          updatePanelUI();
          render();
          clearLiveSave();
          liveSaveTimer = setTimeout(() => {
            liveSaveTimer = null;
            if (state.tool) saveCurrentSymbolProfile(true);
          }, 450);
        }
      }
    });
    inputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        skipNextBlur = true;
        commit();
        inputEl.blur();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        skipNextBlur = true;
        inputEl.classList.remove('is-invalid');
        inputEl.title = '';
        restoreOrig();
        if (state.tool) syncPriceInputsNow(state.tool);
        origSnap = null;
        inputEl.blur();
      }
    });
    inputEl.addEventListener('blur', () => {
      selectOnMouseUp = false;
      if (skipNextBlur) {
        skipNextBlur = false;
        return;
      }
      commit();
    });
  }

  onPriceBoxChange(el.tpPriceInput, 'tp');
  onPriceBoxChange(el.entryPriceInput, 'entry');
  onPriceBoxChange(el.slPriceInput, 'sl');

  function snapSlToRiskLimit() {
    const m = computeMetrics();
    if (!state.tool || !m || m.riskLimitPrice === null) {
      showToast('当前模式无可用风险上限价');
      return;
    }
    if (!isToolVisibleInCurrentInterval()) {
      showToast('👁 风控框已隐藏，请先恢复显示后再对齐止损');
      return;
    }
    if (state.tool.locked) {
      showToast('🔒 风控框已锁定，请先解锁再对齐止损');
      return;
    }
    state.tool.sl = m.riskLimitPrice;
    saveCurrentSymbolProfile(true);
    showToast(`止损已精确对齐至 ${m.riskLimitPct}% 风险上限价 (${fmtPrice(m.riskLimitPrice)})`);
    updatePanelUI();
    render();
  }

  el.snapToRiskBtn.addEventListener('click', snapSlToRiskLimit);

  // ---------------- Market Loading & Unified Network Latency ----------------
  let netFeedStatus = 'live';
  let netFeedLabel = 'WS 实时连接';
  const netLatencySamples = []; // last 10: { ms: number|null, ok: boolean }

  function renderNetLatencyUI() {
    const latest = netLatencySamples.length ? netLatencySamples[netLatencySamples.length - 1] : null;
    const ms = latest && latest.ok ? latest.ms : null;
    let mode = 'live';
    if (latest && !latest.ok) mode = 'offline';
    else if (netFeedStatus === 'demo') mode = 'demo';
    else if (ms !== null && ms >= 350) mode = 'slow';

    if (el.connectionStatus) {
      const isOpen = el.netStatusPopover && !el.netStatusPopover.classList.contains('hidden');
      el.connectionStatus.className = `status-pill ${mode}${isOpen ? ' open' : ''}`;
    }
    if (el.netLatencyText) {
      if (mode === 'offline') el.netLatencyText.textContent = '断开';
      else if (ms !== null) el.netLatencyText.textContent = `${ms}ms`;
      else el.netLatencyText.textContent = '--ms';
    }
    if (el.netStatusPopover && !el.netStatusPopover.classList.contains('hidden')) {
      renderNetLatencyPopover(mode, ms);
    }
  }

  function renderNetLatencyPopover(modeArg, msArg) {
    if (!el.netStatusPopover) return;
    const latest = netLatencySamples.length ? netLatencySamples[netLatencySamples.length - 1] : null;
    const ms = msArg !== undefined ? msArg : (latest && latest.ok ? latest.ms : null);
    let mode = modeArg;
    if (!mode) {
      if (latest && !latest.ok) mode = 'offline';
      else if (netFeedStatus === 'demo') mode = 'demo';
      else if (ms !== null && ms >= 350) mode = 'slow';
      else mode = 'live';
    }
    el.netStatusPopover.classList.remove('live', 'slow', 'demo', 'offline');
    el.netStatusPopover.classList.add(mode);

    if (el.netPopTitle) {
      el.netPopTitle.textContent = mode === 'offline' ? '连接中断' : mode === 'slow' ? '网络较慢' : '已连接';
    }
    if (el.netPopSub) {
      el.netPopSub.textContent =
        mode === 'offline'
          ? '无法连接服务器，请检查网络或点击重连。'
          : mode === 'slow'
            ? '当前延迟偏高，行情同步可能略有延迟。'
            : '行情和价格准时到达。';
    }
    if (el.netPopMs) {
      el.netPopMs.textContent = ms !== null ? `${ms} ms` : '-- ms';
    }
    if (el.netPopFeed) {
      el.netPopFeed.textContent = netFeedLabel || 'WS 实时连接';
    }
    if (el.netPopBars) {
      const slots = 10;
      const pad = Math.max(0, slots - netLatencySamples.length);
      let htmlStr = '';
      for (let i = 0; i < pad; i++) {
        htmlStr += '<span class="net-bar-cell"></span>';
      }
      netLatencySamples.forEach((s, idx) => {
        const isLast = idx === netLatencySamples.length - 1;
        const cls = !s.ok ? 'err' : s.ms >= 350 ? 'slow' : 'ok';
        const tip = s.ok ? `${s.ms} ms` : '超时/失败';
        htmlStr += `<span class="net-bar-cell ${cls}${isLast ? ' latest' : ''}" title="${tip}"></span>`;
      });
      el.netPopBars.innerHTML = htmlStr;
    }
  }

  let netProbeInflight = false;
  async function probeNetworkLatency(isRetry = false) {
    if (netProbeInflight || document.hidden) return;
    netProbeInflight = true;
    const t0 = performance.now();
    let measuredMs = null;
    let ok = false;
    try {
      const res = await fetch('/api/health', { cache: 'no-store' });
      await res.text();
      measuredMs = Math.max(1, Math.round(performance.now() - t0));
      ok = res.ok;
    } catch (_) {
      ok = false;
    } finally {
      netProbeInflight = false;
    }
    // If the very first cold/startup-burst sample is congested, silently re-probe once on the warm H2 stream
    if (!isRetry && netLatencySamples.length === 0 && ok && measuredMs >= 320) {
      setTimeout(() => probeNetworkLatency(true), 350);
      return;
    }
    netLatencySamples.push({ ms: measuredMs, ok });
    if (netLatencySamples.length > 10) netLatencySamples.shift();
    renderNetLatencyUI();
  }

  function setConnectionStatus(status, label) {
    netFeedStatus = status || 'live';
    if (label) netFeedLabel = label;
    renderNetLatencyUI();
  }

  let mtfDelayTimer = null;
  let prefetchTimers = [];

  function cancelSmartPrefetch() {
    while (prefetchTimers.length) clearTimeout(prefetchTimers.pop());
  }

  function scheduleSmartPrefetch() {
    cancelSmartPrefetch();
    const mkt = state.market;
    const sym = state.symbol;
    const iv = state.interval;
    const pp = state.usPrePost;

    const queue = [];
    // 1. Pre-warm nearest 2 core sibling timeframes (lightweight 300-bar fast tail only)
    const siblingOrder = iv === '1h' ? ['15m', '4h'] : (iv === '4h' ? ['1h', '1d'] : (iv === '15m' ? ['1h', '4h'] : ['1h', '4h']));
    for (const tf of siblingOrder) {
      if (tf !== iv) queue.push([mkt, sym, tf, pp]);
    }
    // 2. Pre-warm top 2 pinned tabs at the current timeframe
    const tabs = getActivePinnedTabs();
    let tabAdded = 0;
    for (const tSym of tabs) {
      if (tSym === sym) continue;
      const tMkt = (tSym === 'XAUUSDT' || tSym === 'XAUTUSDT') ? 'futures' : mkt;
      queue.push([tMkt, tSym, iv, pp]);
      if (++tabAdded >= 2) break;
    }

    queue.forEach((args, idx) => {
      const tid = setTimeout(() => {
        if (document.hidden || state.market !== mkt || state.symbol !== sym || state.interval !== iv) return;
        feed.prefetchChart(args[0], args[1], args[2], args[3]);
      }, 750 + idx * 450);
      prefetchTimers.push(tid);
    });
  }

  function updateHistorySpanBadge(sources) {
    if (state.candles.length) {
      const firstDt = new Date(state.candles[0].time);
      const startLabel = `${firstDt.getFullYear()}-${String(firstDt.getMonth() + 1).padStart(2, '0')}`;
      el.historySpanBadge.textContent = `历史 ${startLabel} 至今 · ${state.candles.length}根`;
      el.historySpanBadge.title = sources && sources.length
        ? `历史拼接来源：${sources.join(' → ')}`
        : '公开行情';
    } else {
      el.historySpanBadge.textContent = '';
      el.historySpanBadge.title = '';
    }
  }

  const SESSION_SNAP_KEY = 'rc_chart_snap_v1';

  function loadSessionChartSnap(market, symbol, interval, prepost) {
    try {
      const raw = sessionStorage.getItem(SESSION_SNAP_KEY);
      if (!raw) return null;
      const snap = JSON.parse(raw);
      const wantKey = `${market}:${symbol}:${interval}:${prepost ? 1 : 0}`;
      if (!snap || snap.k !== wantKey || !Array.isArray(snap.b) || !snap.b.length) return null;
      if ((Date.now() - (snap.ts || 0)) > 600_000) return null;
      return {
        candles: snap.b.map((r) => ({ time: r[0], open: r[1], high: r[2], low: r[3], close: r[4], volume: r[5] })),
        meta: snap.m || null,
        sources: snap.s || [],
      };
    } catch (_) {
      return null;
    }
  }

  function saveSessionChartSnap(market, symbol, interval, prepost, candles, meta, sources) {
    if (!Array.isArray(candles) || !candles.length) return;
    try {
      const tail = candles.slice(-450).map((c) => [c.time, c.open, c.high, c.low, c.close, c.volume]);
      sessionStorage.setItem(
        SESSION_SNAP_KEY,
        JSON.stringify({
          k: `${market}:${symbol}:${interval}:${prepost ? 1 : 0}`,
          ts: Date.now(),
          b: tail,
          m: meta || null,
          s: Array.isArray(sources) ? sources : [],
        })
      );
    } catch (_) {}
  }

  async function loadMarket() {
    closeCandleDetailCard();
    syncSimRailVisibility();
    state.noMoreHistory = false;
    state.loadingOlder = false;
    state.tickerMeta = null;
    clearTimeout(mtfDelayTimer);
    cancelSmartPrefetch();

    // Instant optimistic paint from client memory cache (<3ms) or sessionStorage refresh snapshot (0ms wait!)
    const targetKey = getProfileKey(state.market, state.symbol);
    const targetInterval = state.interval;
    const targetPrePost = state.usPrePost;
    const memCached = feed.getCachedChart(state.market, state.symbol, targetInterval, targetPrePost);
    const cached = (memCached && memCached.candles && memCached.candles.length)
      ? memCached
      : loadSessionChartSnap(state.market, state.symbol, targetInterval, targetPrePost);
    let paintedFromCache = false;
    let paintedFromSessionSnap = !memCached && Boolean(cached);
    if (cached && cached.candles && cached.candles.length) {
      state.candles = cached.candles.map((c) => ({ ...c }));
      state.candlesSymbolKey = targetKey;
      state.isLive = true;
      if (cached.meta) state.tickerMeta = cached.meta;
      recalcIndicators();
      restoreSymbolProfileGeometry(state.market, state.symbol);
      // Hydrate simulator synchronously from cache BEFORE first paint -> 1 single frame, zero viewport jump!
      const simHydrated = tryHydrateSimFromCacheSync();
      if (simHydrated && state.sim.showOverlay && state.sim.result) {
        state.sim.pendingFocus = false;
        applySimViewportOnly();
      } else {
        fitView(true);
      }
      updateTickerStrip();
      updateOhlcBar(state.candles.length - 1);
      updateAlertBadge();
      updateHistorySpanBadge(cached.sources);
      render();
      paintedFromCache = true;
    } else {
      el.tickerChangePct.textContent = '--';
      el.tickerHigh24.textContent = '--';
      el.tickerLow24.textContent = '--';
      el.tickerVol24.textContent = '--';
      el.tickerFunding.textContent = '--';
    }

    const result = await feed.load({
      market: state.market,
      symbol: state.symbol,
      interval: state.interval,
      prepost: state.usPrePost,
      limit: 420,
      onStatus: setConnectionStatus,
      onTickerMeta: (meta) => {
        state.tickerMeta = meta;
        if (document.hidden) {
          if (meta && meta.lastPrice) syncLiveDocTitle(meta.lastPrice, false);
          return;
        }
        updateTickerStrip();
      },
      onBackgroundRefresh: (fresh) => {
        if (!fresh || !fresh.candles || !fresh.candles.length) return;
        if (state.candlesSymbolKey !== targetKey || state.interval !== targetInterval || state.usPrePost !== targetPrePost) return;
        const prevLen = state.candles.length;
        const prevFirstTs = prevLen ? state.candles[0].time : null;
        const prevLast = prevLen ? state.candles[prevLen - 1] : null;
        const merged = fresh.candles;
        // Preserve any newer live WS tick on the latest bar
        if (prevLast && merged.length) {
          const mLast = merged[merged.length - 1];
          if (mLast.time === prevLast.time) {
            mLast.close = prevLast.close;
            mLast.high = Math.max(mLast.high, prevLast.high);
            mLast.low = Math.min(mLast.low, prevLast.low);
          }
        }
        // Compute exact left-prepend shift (so tail bar additions don't shift anchored tool/viewport)
        let prependDelta = 0;
        if (prevFirstTs !== null) {
          for (let i = 0; i < merged.length; i++) {
            if (merged[i].time >= prevFirstTs) {
              prependDelta = i;
              break;
            }
          }
        }
        const tailAdded = Math.max(0, (merged.length - prependDelta) - prevLen);
        state.candles = merged;
        if (prependDelta > 0) {
          state.scrollRightIdx += prependDelta;
          if (state.tool) {
            state.tool.startIdx += prependDelta;
            state.tool.endIdx += prependDelta;
          }
        } else if (tailAdded > 0 && state.scrollRightIdx >= prevLen - 3) {
          state.scrollRightIdx += tailAdded;
        }
        recalcIndicators();
        updateTickerStrip();
        if (state.hoverBarIdx < 0) updateOhlcBar(state.candles.length - 1);
        updateHistorySpanBadge(fresh.sources);
        saveSessionChartSnap(state.market, state.symbol, state.interval, state.usPrePost, state.candles, state.tickerMeta, fresh.sources);
        scheduleRender();
      },
      onTradeTick: (price) => {
        if (!state.candles.length || !Number.isFinite(price) || price <= 0) return;
        const last = state.candles[state.candles.length - 1];
        checkAlertsOnPrice(price);
        if (last.close === price) return;
        last.close = price;
        if (price > last.high) last.high = price;
        if (price < last.low) last.low = price;
        if (document.hidden) {
          // Keep tab title ticking at <=1Hz while Canvas/DOM stay asleep
          syncLiveDocTitle(price, false);
          return;
        }
        scheduleLiveTickFlush(price, false);
      },
      onCandleUpdate: (bar) => {
        if (!state.candles.length) return;
        const last = state.candles[state.candles.length - 1];
        checkAlertsOnPrice(bar.close);
        const isNewBar = bar.time > last.time;
        if (bar.time === last.time) {
          state.candles[state.candles.length - 1] = bar;
        } else if (isNewBar) {
          state.candles.push(bar);
          recalcIndicators();
        }
        if (document.hidden) {
          // Keep tab title ticking at <=1Hz while Canvas/DOM stay asleep
          syncLiveDocTitle(bar.close, isNewBar);
          return;
        }
        if (isNewBar) {
          flushLiveTickNow(bar.close, true);
        } else {
          scheduleLiveTickFlush(bar.close, false);
        }
      },
    });

    if (!result) return;
    state.isLive = result.isLive;

    // Skip redundant double-render & viewport reset when we already painted this exact cached snapshot
    if (!(paintedFromCache && result.fromCache)) {
      const prevLen = state.candles.length;
      const preserveView = paintedFromSessionSnap && prevLen > 0 && state.candlesSymbolKey === targetKey;
      const prevOffsetFromEnd = preserveView && Number.isFinite(state.scrollRightIdx)
        ? (state.scrollRightIdx - (prevLen - 1))
        : state.rightOffsetBars;
      const prevSpacing = preserveView && Number.isFinite(state.barSpacing) ? state.barSpacing : 10.5;

      // Never shrink bar count if session snapshot had slightly more bars than Stage-1 fast tail
      if (preserveView && result.candles.length < prevLen) {
        const byT = new Map();
        for (let i = 0; i < state.candles.length; i++) byT.set(state.candles[i].time, state.candles[i]);
        for (let i = 0; i < result.candles.length; i++) byT.set(result.candles[i].time, result.candles[i]);
        state.candles = Array.from(byT.values()).sort((a, b) => a.time - b.time);
      } else {
        state.candles = result.candles;
      }
      state.candlesSymbolKey = getProfileKey(state.market, state.symbol);
      recalcIndicators();
      restoreSymbolProfileGeometry(state.market, state.symbol);
      const simHydrated = tryHydrateSimFromCacheSync();
      if (simHydrated && state.sim.showOverlay && state.sim.result) {
        state.sim.pendingFocus = false;
        applySimViewportOnly();
      } else if (preserveView) {
        state.barSpacing = prevSpacing;
        state.scrollRightIdx = state.candles.length - 1 + prevOffsetFromEnd;
        if (state.autoScaleY) computeAutoScaleY(true);
      } else {
        fitView(true);
      }
      updateTickerStrip();
      updateOhlcBar(state.candles.length - 1);
      updateAlertBadge();
      updateHistorySpanBadge(result.sources);
      render();
    }
    saveSessionChartSnap(state.market, state.symbol, state.interval, state.usPrePost, state.candles, state.tickerMeta, result.sources);

    // Defer MTF strip slightly so primary chart paint & interaction stay zero-lag
    mtfDelayTimer = setTimeout(() => loadMtfStatus(), 140);

    // Load Futures Open Interest sub-pane data when enabled on Futures market
    if (state.market === 'futures' && state.showOi) {
      loadOiData();
    } else {
      state.oiSeries = [];
      state.oiMa = [];
    }

    // Quietly pre-warm sibling timeframes & pinned tabs in background
    scheduleSmartPrefetch();

    // Refresh MTF Recursive Probability Simulator (15m/1h -> 今日24h | 4h -> 本周7天)
    if (state.sim.showOverlay || state.simDrawerOpen) {
      ensureDailySimLoaded(false);
    } else {
      state.sim.result = null;
      const preMkt = state.market;
      const preSym = state.symbol;
      const preH = getSimHorizonForInterval(state.interval);
      const preKey = `${preH}:${preMkt}:${preSym}`;
      const cachedPeek = state.sim.peekCache.get(preKey);
      if (cachedPeek && (Date.now() - cachedPeek.ts) < 120_000) {
        state.sim.peekKey = preKey;
        state.sim.peekSummary = cachedPeek.summary;
      } else {
        state.sim.peekKey = '';
        state.sim.peekSummary = null;
      }
      updateSimPeekBar();
      // Ultra-lightweight (~180B) summary fetch replaces 173KB full-payload prefetch while warming server RAM!
      if (isSimSupportedInterval(state.interval) && (!cachedPeek || (Date.now() - cachedPeek.ts) >= 90_000)) {
        setTimeout(() => {
          if (document.hidden || state.market !== preMkt || state.symbol !== preSym || getSimHorizonForInterval(state.interval) !== preH) return;
          if (state.sim.showOverlay || state.simDrawerOpen) return;
          fetch(`/api/daily_sim?market=${encodeURIComponent(preMkt)}&symbol=${encodeURIComponent(preSym)}&horizon=${encodeURIComponent(preH)}&summary=1`)
            .then((resp) => (resp.ok ? resp.json() : null))
            .then((data) => {
              if (!data || !data.summary) return;
              state.sim.peekCache.set(preKey, { ts: Date.now(), summary: data.summary });
              if (state.sim.peekCache.size > 48) {
                const fk = state.sim.peekCache.keys().next().value;
                state.sim.peekCache.delete(fk);
              }
              if (state.market !== preMkt || state.symbol !== preSym || getSimHorizonForInterval(state.interval) !== preH) return;
              if (!state.sim.showOverlay && !state.simDrawerOpen) {
                state.sim.peekKey = preKey;
                state.sim.peekSummary = data.summary;
                updateSimPeekBar();
              }
            })
            .catch(() => {});
        }, 650);
      }
    }
  }

  // =========================================================================
  // MTF Recursive Full-Candle Probability Simulator (Core Math in sim-math.js)
  // =========================================================================
  function isSimSupportedInterval(interval) {
    const iv = interval || state.interval;
    return window.RiskSimMath ? window.RiskSimMath.isSimSupportedInterval(iv) : (iv === '15m' || iv === '1h' || iv === '4h');
  }

  function getSimHorizonForInterval(interval) {
    const iv = interval || state.interval;
    return window.RiskSimMath ? window.RiskSimMath.getSimHorizonForInterval(iv) : (iv === '4h' ? 'week' : 'day');
  }

  function getHorizonMeta(horizon, isUs) {
    return window.RiskSimMath.getHorizonMeta(horizon, isUs);
  }

  function computeDailySim() {
    const result = window.RiskSimMath.computeSimProjection(state.sim.raw, {
      interval: state.interval,
      outcomeFilter: state.sim.outcomeFilter,
      minLogPrice: MIN_LOG_PRICE,
    });
    state.sim.result = result;
    renderSimPanel();
    if (result) updateSimPeekBar();
    return result;
  }

  function renderSimPanel() {
    if (!el.simPanel) return;
    const supported = isSimSupportedInterval(state.interval);
    if (el.railSimDot) el.railSimDot.classList.toggle('hidden', !(state.sim.showOverlay && supported));

    if (el.simEmptyState) el.simEmptyState.classList.toggle('hidden', supported);
    if (el.simContent) el.simContent.classList.toggle('hidden', !supported);

    if (!supported) {
      if (el.simTotalDaysBadge) el.simTotalDaysBadge.textContent = state.interval;
      return;
    }

    const horizon = getSimHorizonForInterval(state.interval);
    const meta = getHorizonMeta(horizon, state.market === 'us');

    if (el.simStatusBanner) {
      if (state.sim.error) {
        el.simStatusBanner.textContent = `加载失败：${state.sim.error}`;
        el.simStatusBanner.classList.remove('hidden');
      } else {
        el.simStatusBanner.classList.add('hidden');
      }
    }

    const r = state.sim.result;
    if (!r) {
      if (el.simTotalDaysBadge) el.simTotalDaysBadge.textContent = state.sim.loading ? `${meta.badgeTitle} · 加载中` : meta.badgeTitle;
      if (el.simVerdictBox && !state.sim.loading) {
        el.simVerdictBox.className = 'sim-verdict neutral';
        if (el.simVerdictMain) el.simVerdictMain.textContent = '历史样本不足，暂无法统计';
        if (el.simVerdictSub) el.simVerdictSub.textContent = '该品种上市较短或暂无足够历史周期';
      }
      return;
    }

    const m = r.meta;
    const unitNoun = m.unit;
    if (el.simTotalDaysBadge) {
      el.simTotalDaysBadge.textContent = state.sim.loading
        ? `${m.badgeTitle} · 更新中`
        : `${m.badgeTitle} · 近${r.poolCount}${unitNoun}`;
    }
    if (el.simOutcomeHead) el.simOutcomeHead.textContent = m.outcomeHead;
    if (el.simTargetsTitle) el.simTargetsTitle.textContent = m.targetsTitle;
    const anchorPrice = Math.max(MIN_LOG_PRICE, r.todayOpen * (1 + (r.tClose || 0)));
    if (el.simOpenRef) el.simOpenRef.textContent = `现价 ${fmtPrice(anchorPrice)}`;

    const lowSample = r.activeCount < (r.horizon === 'week' ? 16 : 20);
    const closeMedPrice = Math.max(MIN_LOG_PRICE, r.todayOpen * (1 + (r.closeMed || 0)));
    const remClosePct = anchorPrice > 0 ? ((closeMedPrice - anchorPrice) / anchorPrice) * 100 : 0;
    const remCloseStr = `${remClosePct >= 0 ? '+' : ''}${remClosePct.toFixed(2)}%`;
    let vClass = 'neutral';
    let vMain = '';
    if (r.activeFilter === 'a') {
      vClass = lowSample ? 'warn' : 'bull';
      vMain = `🟢 仅看「${r.labelA}」 · 中位高点 ${fmtPrice(r.targets.hi50Price)}`;
    } else if (r.activeFilter === 'b') {
      vClass = lowSample ? 'warn' : 'bear';
      vMain = `🔴 仅看「${r.labelB}」 · 中位低点 ${fmtPrice(r.targets.lo50Price)}`;
    } else if (r.pctA >= 56) {
      vClass = lowSample ? 'warn' : 'bull';
      vMain = `🟢 历史偏多 · ${r.pctA}% 相似${unitNoun}「${r.labelA}」`;
    } else if (r.pctB >= 56) {
      vClass = lowSample ? 'warn' : 'bear';
      vMain = `🔴 历史偏空 · ${r.pctB}% 相似${unitNoun}「${r.labelB}」`;
    } else {
      vClass = lowSample ? 'warn' : 'neutral';
      vMain = `⚪ 多空均衡 · 收涨 ${r.pctA}% vs 收跌 ${r.pctB}%`;
    }
    const hiPhrase = r.keptHighAllPct >= 58
      ? `高点难破 ${r.keptHighAllPct}%`
      : (r.brokeHighAllPct >= 58 ? `高点易破 ${r.brokeHighAllPct}%` : `破高 ${r.brokeHighAllPct}%`);
    const loPhrase = r.keptLowAllPct >= 58
      ? `低点难破 ${r.keptLowAllPct}%`
      : (r.brokeLowAllPct >= 58 ? `低点易破 ${r.brokeLowAllPct}%` : `守低 ${r.keptLowAllPct}%`);
    const vSub = lowSample
      ? `⚠️ 样本偏少 (${r.activeCount}${unitNoun}) · 现价→收盘 ${remCloseStr}`
      : `匹配 ${r.activeCount}${unitNoun} · ${hiPhrase} · ${loPhrase} · 现价→收盘 ${remCloseStr}`;

    if (el.simVerdictBox) el.simVerdictBox.className = `sim-verdict ${vClass}`;
    if (el.simVerdictMain) el.simVerdictMain.textContent = vMain;
    if (el.simVerdictSub) el.simVerdictSub.textContent = vSub;

    if (el.simOutcomeLabelA) el.simOutcomeLabelA.textContent = r.labelA;
    if (el.simOutcomeLabelB) el.simOutcomeLabelB.textContent = r.labelB;
    if (el.simOutcomePctA) el.simOutcomePctA.textContent = `${r.pctA}%`;
    if (el.simOutcomePctB) el.simOutcomePctB.textContent = `${r.pctB}%`;
    if (el.simOutcomeDaysA) el.simOutcomeDaysA.textContent = `${r.countA} ${unitNoun}`;
    if (el.simOutcomeDaysB) el.simOutcomeDaysB.textContent = `${r.countB} ${unitNoun}`;
    if (el.simProbBarA) el.simProbBarA.style.width = `${r.pctA}%`;
    if (el.simProbBarB) el.simProbBarB.style.width = `${r.pctB}%`;

    if (el.simOutcomeBtnA) {
      el.simOutcomeBtnA.classList.toggle('active', r.activeFilter === 'a');
      el.simOutcomeBtnA.classList.toggle('dimmed', r.activeFilter === 'b');
    }
    if (el.simOutcomeBtnB) {
      el.simOutcomeBtnB.classList.toggle('active', r.activeFilter === 'b');
      el.simOutcomeBtnB.classList.toggle('dimmed', r.activeFilter === 'a');
    }
    if (el.simOutcomeResetBtn) {
      el.simOutcomeResetBtn.classList.toggle('hidden', r.activeFilter === 'all');
    }
    if (el.simOutcomeHint) {
      el.simOutcomeHint.textContent =
        r.activeFilter === 'all'
          ? '点上方卡片可单独查看涨/跌分支，再点恢复全部'
          : `当前仅展示「${r.activeFilter === 'a' ? r.labelA : r.labelB}」的 ${r.activeCount} ${unitNoun}路径`;
    }

    const curPrice = anchorPrice || (state.candles.length ? state.candles[state.candles.length - 1].close : r.todayOpen);
    const fmtMove = (targetPrice) => {
      if (!curPrice || curPrice <= 0) return '--';
      const pct = ((targetPrice - curPrice) / curPrice) * 100;
      return `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`;
    };
    const setTarget = (pEl, pctEl, price) => {
      if (pEl) pEl.textContent = fmtPrice(price);
      if (pctEl) pctEl.textContent = fmtMove(price);
    };
    setTarget(el.simHi80Price, el.simHi80Pct, r.targets.hi80Price);
    setTarget(el.simHi50Price, el.simHi50Pct, r.targets.hi50Price);
    setTarget(el.simHi20Price, el.simHi20Pct, r.targets.hi20Price);
    setTarget(el.simLo80Price, el.simLo80Pct, r.targets.lo80Price);
    setTarget(el.simLo50Price, el.simLo50Pct, r.targets.lo50Price);
    setTarget(el.simLo20Price, el.simLo20Pct, r.targets.lo20Price);

    if (el.simHiTimingTag) el.simHiTimingTag.textContent = m.hiTimingTag;
    if (el.simLoTimingTag) el.simLoTimingTag.textContent = m.loTimingTag;
    if (el.simHiTimingText) {
      el.simHiTimingText.textContent = `已出 ${r.pctHighIn}% · 后续 ${r.pctHighAfterNow}% · 高峰 ${r.hiPeakStr}`;
    }
    if (el.simLoTimingText) {
      el.simLoTimingText.textContent = `已出 ${r.pctLowIn}% · 后续 ${r.pctLowAfterNow}% · 高峰 ${r.loPeakStr}`;
    }
  }

  function measureSimHeaderClearance() {
    const ohlcBottom = el.ohlcBar ? (el.ohlcBar.offsetTop + el.ohlcBar.offsetHeight) : 46;
    const mtfBottom = el.mtfStrip ? (el.mtfStrip.offsetTop + el.mtfStrip.offsetHeight) : 34;
    const nextVal = Math.max(58, Math.max(ohlcBottom, mtfBottom) + 24);
    if (Math.abs((state.sim.headerClearance || 0) - nextVal) >= 2) {
      state.sim.headerClearance = nextVal;
      if (state.sim.showOverlay && state.sim.result) scheduleRender();
    }
  }

  if (typeof ResizeObserver !== 'undefined') {
    const simHdrObserver = new ResizeObserver(() => measureSimHeaderClearance());
    if (el.ohlcBar) simHdrObserver.observe(el.ohlcBar);
    if (el.mtfStrip) simHdrObserver.observe(el.mtfStrip);
  }

  function fetchDailySimShared(market, symbol, horizon) {
    const key = `${horizon}:${market}:${symbol}`;
    const existing = state.sim.inflight.get(key);
    if (existing) return existing;
    const p = fetch(`/api/daily_sim?market=${encodeURIComponent(market)}&symbol=${encodeURIComponent(symbol)}&horizon=${encodeURIComponent(horizon)}`)
      .then((resp) => {
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        return resp.json();
      })
      .then((data) => {
        state.sim.cache.set(key, { ts: Date.now(), data });
        if (state.sim.cache.size > 48) {
          const firstKey = state.sim.cache.keys().next().value;
          state.sim.cache.delete(firstKey);
        }
        return data;
      })
      .finally(() => {
        state.sim.inflight.delete(key);
      });
    state.sim.inflight.set(key, p);
    return p;
  }

  function prefetchDailySim(market, symbol, horizon) {
    const key = `${horizon}:${market}:${symbol}`;
    const cached = state.sim.cache.get(key);
    if (cached && (Date.now() - cached.ts) < 240_000) return;
    fetchDailySimShared(market, symbol, horizon).catch(() => {});
  }

  function scheduleSimSiblingPrefetch() {
    if (!state.sim.showOverlay && !state.simDrawerOpen) return;
    state.sim.prefetchTimers.forEach((id) => clearTimeout(id));
    state.sim.prefetchTimers = [];
    const curH = getSimHorizonForInterval(state.interval);
    const mkt = state.market;
    const sym = state.symbol;
    const others = ['day', 'week'].filter((h) => h !== curH);
    others.forEach((h, idx) => {
      const tid = setTimeout(() => {
        if (state.market !== mkt || state.symbol !== sym) return;
        prefetchDailySim(mkt, sym, h);
      }, 180 + idx * 220);
      state.sim.prefetchTimers.push(tid);
    });
  }

  function tryHydrateSimFromCacheSync() {
    if (!isSimSupportedInterval(state.interval)) {
      state.sim.result = null;
      if (state.simDrawerOpen) renderSimPanel();
      updateSimPeekBar();
      return false;
    }
    if (!state.sim.showOverlay && !state.simDrawerOpen) {
      return false;
    }
    const horizon = getSimHorizonForInterval(state.interval);
    const key = `${horizon}:${state.market}:${state.symbol}`;
    const cached = state.sim.cache.get(key);
    if (!cached || !cached.data) return false;
    state.sim.raw = cached.data;
    state.sim.rawKey = key;
    state.sim.loading = false;
    state.sim.error = '';
    syncSimTodayWithLiveCandles();
    computeDailySim();
    return Boolean(state.sim.result);
  }

  async function ensureDailySimLoaded(force = false, silent = false) {
    if (!isSimSupportedInterval(state.interval)) {
      state.sim.result = null;
      state.sim.loading = false;
      renderSimPanel();
      return;
    }

    const horizon = getSimHorizonForInterval(state.interval);
    const key = `${horizon}:${state.market}:${state.symbol}`;
    const cached = state.sim.cache.get(key);
    const ageMs = cached ? (Date.now() - cached.ts) : Infinity;

    // Stale-While-Revalidate: paint instantaneously from cache (<1ms!) and refresh quietly if stale
    if (!force && cached && cached.data) {
      const alreadyRenderedExact = state.sim.rawKey === key && state.sim.result && state.sim.result.horizon === horizon;
      if (!alreadyRenderedExact) {
        state.sim.raw = cached.data;
        state.sim.rawKey = key;
        state.sim.loading = false;
        state.sim.error = '';
        syncSimTodayWithLiveCandles();
        computeDailySim();
      }
      if (state.sim.pendingFocus && state.sim.showOverlay) {
        state.sim.pendingFocus = false;
        focusSimView();
      } else if (!alreadyRenderedExact && state.sim.showOverlay) {
        if (state.autoScaleY) computeAutoScaleY(false);
        render();
      }
      scheduleSimSiblingPrefetch();
      if (ageMs < 240_000) return;
      // Quiet background refresh when warm cache > 4m old
      silent = true;
    }

    if (!silent) {
      state.sim.loading = true;
      state.sim.error = '';
      renderSimPanel();
    }
    const reqMkt = state.market;
    const reqSym = state.symbol;
    const reqHorizon = horizon;
    try {
      const data = await fetchDailySimShared(reqMkt, reqSym, reqHorizon);
      if (state.market !== reqMkt || state.symbol !== reqSym || getSimHorizonForInterval(state.interval) !== reqHorizon) return;
      state.sim.raw = data;
      state.sim.rawKey = key;
      state.sim.loading = false;
      state.sim.error = '';
      syncSimTodayWithLiveCandles();
      computeDailySim();
      if (state.sim.pendingFocus && state.sim.showOverlay) {
        state.sim.pendingFocus = false;
        focusSimView();
      } else if (state.sim.showOverlay) {
        if (state.autoScaleY) computeAutoScaleY(false);
        render();
      }
      scheduleSimSiblingPrefetch();
    } catch (err) {
      if (state.market !== reqMkt || state.symbol !== reqSym || getSimHorizonForInterval(state.interval) !== reqHorizon) return;
      state.sim.loading = false;
      if (!state.sim.result) {
        state.sim.error = err.message || '网络异常';
        renderSimPanel();
      }
    }
  }

  function syncSimTodayWithLiveCandles() {
    const raw = state.sim.raw;
    const horizon = getSimHorizonForInterval(state.interval);
    if (!raw || !raw.today || !state.candles.length || state.sim.rawKey !== `${horizon}:${state.market}:${state.symbol}`) return;
    const last = state.candles[state.candles.length - 1];
    const open = raw.today.o;
    if (!last || !open || open <= 0 || !raw.today.bars || !raw.today.bars.length) return;
    const slotMs = raw.slotMs || 3_600_000;
    const slotIdx = raw.useBarIndex
      ? Math.min(raw.slotsPerDay - 1, Math.max(0, raw.today.bars.length - 1))
      : Math.floor((last.time - raw.today.d) / slotMs);
    if (slotIdx < 0 || slotIdx >= (raw.slotsPerDay || 24)) return;
    while (raw.today.bars.length <= slotIdx) {
      const prev = raw.today.bars[raw.today.bars.length - 1];
      raw.today.bars.push([prev[2], prev[2], prev[2]]);
    }
    const cur = raw.today.bars[slotIdx];
    // On finer charts (e.g. 15m showing daily 24h overlay), merge all live sub-bars in the active hourly slot
    const slotStartMs = raw.today.d + slotIdx * slotMs;
    const scanStart = Math.max(0, state.candles.length - 6);
    for (let i = scanStart; i < state.candles.length; i++) {
      const bar = state.candles[i];
      if (!raw.useBarIndex && bar.time < slotStartMs) continue;
      const rH = (bar.high - open) / open;
      const rL = (bar.low - open) / open;
      if (rH > cur[0]) cur[0] = rH;
      if (rL < cur[1]) cur[1] = rL;
    }
    cur[2] = (last.close - open) / open;
  }

  function updateSimLiveTick(price, isNewBar = false) {
    if (!isSimSupportedInterval(state.interval)) return;
    const horizon = getSimHorizonForInterval(state.interval);
    if (!state.sim.raw || state.sim.rawKey !== `${horizon}:${state.market}:${state.symbol}`) return;
    const raw = state.sim.raw;
    if (!raw.today || !raw.today.bars || !raw.today.bars.length || !raw.today.o) return;

    const now = Date.now();
    const slotMs = raw.slotMs || 3_600_000;
    const slotsPerDay = raw.slotsPerDay || 24;
    const lastBarTs = state.candles.length ? state.candles[state.candles.length - 1].time : now;

    // 1. Auto-rollover across 08:00 UTC+8 daily / weekly session boundary without manual page reload
    if (!raw.useBarIndex && Number.isFinite(raw.today.d)) {
      const slotIdx = Math.floor((lastBarTs - raw.today.d) / slotMs);
      if (slotIdx >= slotsPerDay) {
        if (!state.sim.loading && (now - (state.sim.lastRolloverReqTs || 0)) > 15_000) {
          state.sim.lastRolloverReqTs = now;
          ensureDailySimLoaded(true, true);
        }
        return;
      }
      // 2. Auto-advance into new hourly / 4h slot as soon as a new live candle opens
      if (isNewBar || slotIdx >= raw.today.bars.length) {
        syncSimTodayWithLiveCandles();
        state.sim.lastLiveSyncTs = now;
        computeDailySim();
        return;
      }
    }

    const ret = (price - raw.today.o) / raw.today.o;
    const lastSlot = raw.today.bars[raw.today.bars.length - 1];
    let changed = false;
    if (ret > lastSlot[0]) { lastSlot[0] = ret; changed = true; }
    if (ret < lastSlot[1]) { lastSlot[1] = ret; changed = true; }
    if (Math.abs(ret - lastSlot[2]) > 0.0002) { lastSlot[2] = ret; changed = true; }
    const isExpanded = Boolean(state.sim.showOverlay || state.simDrawerOpen);
    const minInterval = isExpanded ? 2500 : 60_000;
    if (changed && (now - state.sim.lastLiveSyncTs) > minInterval) {
      state.sim.lastLiveSyncTs = now;
      computeDailySim();
    }
  }

  function getSimSlotIndices(r) {
    const n = state.candles.length;
    const sig = `${n}:${state.interval}:${r.todayOpenTs}:${r.slotsPerDay}:${r.useBarIndex ? 1 : 0}`;
    if (r._slotSig === sig && r._slotIndices) return r._slotIndices;
    const arr = new Float64Array(r.slotsPerDay + 1);
    const openIdx = timeMsToIdx(r.todayOpenTs);
    if (r.useBarIndex || r.sessionType === 'crypto') {
      const stepBars = r.useBarIndex ? 1 : (r.slotMs / Math.max(1, window.BinanceIntervalMs(state.interval)));
      for (let s = 0; s <= r.slotsPerDay; s++) arr[s] = openIdx + s * stepBars;
    } else {
      for (let s = 0; s <= r.slotsPerDay; s++) arr[s] = timeMsToIdx(r.todayOpenTs + s * r.slotMs);
    }
    r._slotSig = sig;
    r._slotIndices = arr;
    return arr;
  }

  function getSimCutIdx(r, indices) {
    const anchorS = Math.max(0, Math.min(r.slotsPerDay - 1, r.anchorSlot !== undefined ? r.anchorSlot : Math.max(0, r.cutSlot - 1)));
    let cutIdx = indices[anchorS];
    // On finer charts (15m showing daily 24h), anchor directly onto the latest live 15m candle
    if (state.interval === '15m' && r.horizon === 'day' && state.candles.length) {
      const lastIdx = state.candles.length - 1;
      if (lastIdx >= indices[0] && lastIdx <= indices[r.slotsPerDay]) {
        cutIdx = lastIdx;
      }
    }
    return { anchorS, cutIdx };
  }

  function applySimViewportOnly() {
    const r = state.sim.result;
    if (!r || !state.candles.length || !isSimSupportedInterval(state.interval)) return;
    const { plotW } = getChartDims();
    const indices = getSimSlotIndices(r);
    const openIdx = indices[0];
    const closeIdx = indices[r.slotsPerDay];
    const spanBars = Math.max(8, closeIdx - openIdx);
    const leftPad = Math.max(4, spanBars * 0.22);
    const labelReservePx = Math.min(182, Math.max(162, plotW * 0.25));
    const availW = Math.max(180, plotW - labelReservePx);
    state.barSpacing = Math.max(2.6, Math.min(28, availW / (spanBars + leftPad)));
    const rightPad = Math.max(4, labelReservePx / state.barSpacing);
    state.scrollRightIdx = closeIdx + rightPad;
    state.autoScaleY = true;
    if (el.autoScaleBtn) el.autoScaleBtn.classList.add('active');
    computeAutoScaleY(false);
  }

  function focusSimView() {
    applySimViewportOnly();
    render();
  }

  function getSimPalette(r, isLight) {
    if (r.activeFilter === 'a') {
      return {
        outer: isLight ? 'rgba(16, 185, 129, 0.09)' : 'rgba(16, 185, 129, 0.10)',
        inner: isLight ? 'rgba(16, 185, 129, 0.17)' : 'rgba(16, 185, 129, 0.19)',
        median: isLight ? '#059669' : '#34d399',
        bandTint: isLight ? 'rgba(16, 185, 129, 0.08)' : 'rgba(16, 185, 129, 0.10)',
        heatRgb: '16, 185, 129',
      };
    }
    if (r.activeFilter === 'b') {
      return {
        outer: isLight ? 'rgba(225, 29, 72, 0.09)' : 'rgba(244, 63, 94, 0.11)',
        inner: isLight ? 'rgba(225, 29, 72, 0.17)' : 'rgba(244, 63, 94, 0.21)',
        median: isLight ? '#e11d48' : '#fb7185',
        bandTint: isLight ? 'rgba(225, 29, 72, 0.08)' : 'rgba(244, 63, 94, 0.10)',
        heatRgb: '244, 63, 94',
      };
    }
    return {
      outer: isLight ? 'rgba(217, 119, 6, 0.08)' : 'rgba(234, 88, 12, 0.11)',
      inner: isLight ? 'rgba(217, 119, 6, 0.16)' : 'rgba(249, 115, 22, 0.20)',
      median: isLight ? '#d97706' : '#fb923c',
      bandTint: isLight ? 'rgba(217, 119, 6, 0.08)' : 'rgba(245, 158, 11, 0.09)',
      heatRgb: '245, 158, 11',
    };
  }

  function drawDailySimOverlay(plotW, plotH, pal) {
    const r = state.sim.result;
    if (!r || !state.candles.length || !isSimSupportedInterval(state.interval)) return;

    const isLight = state.chartTheme === 'light';
    const sp = getSimPalette(r, isLight);
    const indices = getSimSlotIndices(r);
    const xAtSlot = (s) => idxToX(indices[s], plotW);
    const yAtRet = (ret) => priceToY(Math.max(MIN_LOG_PRICE, r.todayOpen * (1 + ret)), plotH);

    const { anchorS, cutIdx } = getSimCutIdx(r, indices);
    const xOpen = xAtSlot(0);
    const xCut = idxToX(cutIdx, plotW);
    const xClose = xAtSlot(r.slotsPerDay);
    if (xClose < -20 || xOpen > plotW + 20) return;

    ctx.save();

    const boxL = Math.max(0, xOpen);
    const boxR = Math.min(plotW, xClose);
    if (boxR > boxL) {
      ctx.fillStyle = isLight ? 'rgba(15, 23, 42, 0.025)' : 'rgba(148, 163, 184, 0.035)';
      ctx.fillRect(boxL, 0, boxR - boxL, plotH);
    }

    const focusDown = r.activeFilter === 'b' || (r.activeFilter === 'all' && r.pctB >= 56);
    const futureL = Math.max(0, xCut);
    const futureR = Math.min(plotW, xClose);
    const zoneTopY = focusDown ? yAtRet(r.targets.lo80) : yAtRet(r.targets.hi50);
    const zoneBotY = focusDown ? yAtRet(r.targets.lo50) : yAtRet(r.targets.hi80);
    if (futureR > futureL && Number.isFinite(zoneTopY) && Number.isFinite(zoneBotY)) {
      const zt = Math.min(zoneTopY, zoneBotY);
      const zh = Math.max(2, Math.abs(zoneBotY - zoneTopY));
      ctx.fillStyle = sp.bandTint;
      ctx.fillRect(futureL, zt, futureR - futureL, zh);
    }

    const futureSlots = [];
    for (let s = Math.max(anchorS + 1, r.cutSlot); s <= r.slotsPerDay; s++) {
      if (indices[s] > cutIdx + 0.05) futureSlots.push(s);
    }
    if (!futureSlots.length && indices[r.slotsPerDay] >= cutIdx) {
      futureSlots.push(r.slotsPerDay);
    }
    const anchorY = yAtRet(r.p50[anchorS]);

    const drawBand = (upperArr, lowerArr, fillCol) => {
      ctx.beginPath();
      ctx.moveTo(xCut, anchorY);
      for (let i = 0; i < futureSlots.length; i++) {
        const s = futureSlots[i];
        ctx.lineTo(xAtSlot(s), yAtRet(upperArr[s]));
      }
      for (let i = futureSlots.length - 1; i >= 0; i--) {
        const s = futureSlots[i];
        ctx.lineTo(xAtSlot(s), yAtRet(lowerArr[s]));
      }
      ctx.closePath();
      ctx.fillStyle = fillCol;
      ctx.fill();
    };
    drawBand(r.p90, r.p10, sp.outer);
    drawBand(r.p75, r.p25, sp.inner);

    ctx.beginPath();
    ctx.moveTo(xCut, anchorY);
    for (let i = 0; i < futureSlots.length; i++) {
      const s = futureSlots[i];
      ctx.lineTo(xAtSlot(s), yAtRet(r.p50[s]));
    }
    ctx.strokeStyle = sp.median;
    ctx.lineWidth = 2.0;
    ctx.lineJoin = 'round';
    ctx.stroke();

    // Anchor node right on the live candle close showing seamless continuation
    if (xCut >= 0 && xCut <= plotW && Number.isFinite(anchorY)) {
      ctx.beginPath();
      ctx.arc(xCut, anchorY, 4.2, 0, Math.PI * 2);
      ctx.fillStyle = sp.median;
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = isLight ? '#ffffff' : '#0b1017';
      ctx.stroke();
    }

    // Endpoint node right on the close dashed line marking projected median close
    const endCloseY = yAtRet(r.p50[r.slotsPerDay]);
    if (xClose >= 0 && xClose <= plotW && Number.isFinite(endCloseY)) {
      ctx.beginPath();
      ctx.arc(xClose, endCloseY, 3.4, 0, Math.PI * 2);
      ctx.fillStyle = sp.median;
      ctx.fill();
      ctx.lineWidth = 1.4;
      ctx.strokeStyle = isLight ? '#ffffff' : '#0b1017';
      ctx.stroke();
    }

    const lineList = focusDown
      ? [
          { ret: r.targets.lo80, strong: false },
          { ret: r.targets.lo50, strong: true },
          { ret: r.targets.lo20, strong: false },
        ]
      : [
          { ret: r.targets.hi80, strong: false },
          { ret: r.targets.hi50, strong: true },
          { ret: r.targets.hi20, strong: false },
        ];
    if (r.activeFilter === 'all') {
      lineList.push({ ret: focusDown ? r.targets.hi50 : r.targets.lo50, strong: false });
    }

    const lineStart = Math.max(0, xCut);
    const lineEnd = Math.min(plotW, xClose);
    lineList.forEach((item) => {
      const y = Math.round(yAtRet(item.ret)) + 0.5;
      if (y < 24 || y > plotH - 18) return;
      ctx.strokeStyle = item.strong
        ? (isLight ? 'rgba(30, 41, 59, 0.50)' : 'rgba(226, 232, 240, 0.50)')
        : (isLight ? 'rgba(71, 85, 105, 0.30)' : 'rgba(148, 163, 184, 0.30)');
      ctx.lineWidth = item.strong ? 1.25 : 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(lineStart, y);
      ctx.lineTo(lineEnd, y);
      ctx.stroke();
      ctx.setLineDash([]);
    });

    const drawVLine = (x, color, dash, width) => {
      if (x < -2 || x > plotW + 2) return;
      const rx = Math.round(x) + 0.5;
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.setLineDash(dash);
      ctx.beginPath();
      ctx.moveTo(rx, 0);
      ctx.lineTo(rx, plotH);
      ctx.stroke();
      ctx.setLineDash([]);
    };

    drawVLine(xOpen, isLight ? 'rgba(5, 150, 105, 0.65)' : 'rgba(16, 185, 129, 0.62)', [], 1.25);
    drawVLine(xCut, isLight ? 'rgba(2, 132, 199, 0.85)' : 'rgba(34, 211, 238, 0.82)', [], 1.5);
    drawVLine(xClose, isLight ? 'rgba(225, 29, 72, 0.55)' : 'rgba(249, 115, 22, 0.58)', [4, 3], 1.2);

    ctx.restore();
  }

  function drawDailySimTopBar(plotW, plotH, pal) {
    const r = state.sim.result;
    if (!r || !state.candles.length || !isSimSupportedInterval(state.interval)) return;

    const isLight = state.chartTheme === 'light';
    const sp = getSimPalette(r, isLight);
    const indices = getSimSlotIndices(r);
    const xAtSlot = (s) => idxToX(indices[s], plotW);
    const yAtRet = (ret) => priceToY(Math.max(MIN_LOG_PRICE, r.todayOpen * (1 + ret)), plotH);

    const { anchorS, cutIdx } = getSimCutIdx(r, indices);
    const xOpen = xAtSlot(0);
    const xCut = idxToX(cutIdx, plotW);
    const xClose = xAtSlot(r.slotsPerDay);
    if (xClose < -20 || xOpen > plotW + 20) return;

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, plotW, plotH);
    ctx.clip();

    const focusDown = r.activeFilter === 'b' || (r.activeFilter === 'all' && r.pctB >= 56);
    const lineList = focusDown
      ? [
          { ret: r.targets.lo80, label: '80% 浅踩', strong: false },
          { ret: r.targets.lo50, label: '50% 中位低', strong: true },
          { ret: r.targets.lo20, label: '20% 极端低', strong: false },
        ]
      : [
          { ret: r.targets.hi80, label: '80% 保守高', strong: false },
          { ret: r.targets.hi50, label: '50% 中位高', strong: true },
          { ret: r.targets.hi20, label: '20% 乐观高', strong: false },
        ];
    if (r.activeFilter === 'all') {
      if (focusDown) lineList.push({ ret: r.targets.hi50, label: '50% 中位高', strong: false });
      else lineList.push({ ret: r.targets.lo50, label: '50% 中位低', strong: false });
    }

    // Always place target labels cleanly to the RIGHT of the close dashed line (never flip left onto the cloud)
    if (xClose + 6 < plotW - 4) {
      ctx.font = '600 10.5px -apple-system, BlinkMacSystemFont, "SF Mono", sans-serif';
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      const tx = xClose + 6;
      const anchorPrice = Math.max(MIN_LOG_PRICE, r.todayOpen * (1 + (r.tClose || 0)));
      const closeRet = Number.isFinite(r.p50[r.slotsPerDay]) ? r.p50[r.slotsPerDay] : (r.closeMed || 0);
      const closePrice = Math.max(MIN_LOG_PRICE, r.todayOpen * (1 + closeRet));
      const remPct = anchorPrice > 0 ? ((closePrice - anchorPrice) / anchorPrice) * 100 : 0;
      const remStr = `${remPct >= 0 ? '+' : ''}${remPct.toFixed(2)}%`;

      const rightLabels = [];
      lineList.forEach((item) => {
        const y = yAtRet(item.ret);
        if (y < 68 || y > plotH - 28) return;
        const pVal = Math.max(MIN_LOG_PRICE, r.todayOpen * (1 + item.ret));
        rightLabels.push({
          y,
          txt: `${item.label} ${fmtPrice(pVal)}`,
          strong: item.strong,
          isClose: false,
        });
      });

      const yCloseEnd = yAtRet(closeRet);
      if (Number.isFinite(yCloseEnd) && yCloseEnd >= 68 && yCloseEnd <= plotH - 28) {
        rightLabels.push({
          y: yCloseEnd,
          txt: `预期收 ${fmtPrice(closePrice)} ${remStr}`,
          strong: true,
          isClose: true,
        });
      }

      // Vertical de-overlap so the projected-close pill never collides with 80%/50%/20% labels
      rightLabels.sort((a, b) => a.y - b.y);
      const minGap = 18;
      for (let i = 1; i < rightLabels.length; i++) {
        if (rightLabels[i].y - rightLabels[i - 1].y < minGap) {
          rightLabels[i].y = rightLabels[i - 1].y + minGap;
        }
      }
      for (let i = rightLabels.length - 1; i >= 0; i--) {
        const maxY = plotH - 28 - (rightLabels.length - 1 - i) * minGap;
        if (rightLabels[i].y > maxY) rightLabels[i].y = maxY;
      }

      rightLabels.forEach((item) => {
        const y = item.y;
        if (y < 66 || y > plotH - 24) return;
        const tw = ctx.measureText(item.txt).width;
        const bx = tx - 3;
        ctx.fillStyle = item.isClose
          ? (isLight ? 'rgba(255, 255, 255, 0.94)' : 'rgba(15, 23, 36, 0.90)')
          : (isLight ? 'rgba(255, 255, 255, 0.84)' : 'rgba(15, 23, 36, 0.78)');
        drawRoundRect(ctx, bx, y - 8, tw + 9, 16, 4);
        ctx.fill();
        if (item.isClose) {
          ctx.strokeStyle = sp.median;
          ctx.lineWidth = 1;
          drawRoundRect(ctx, bx, y - 8, tw + 9, 16, 4);
          ctx.stroke();
        }
        ctx.fillStyle = item.isClose
          ? sp.median
          : item.strong
            ? (isLight ? '#0f172a' : '#f1f5f9')
            : (isLight ? '#475569' : '#cbd5e1');
        ctx.fillText(item.txt, tx + 2, y + 0.5);
      });
    }

    const barW = xClose - xOpen;
    const barTop = Math.min(state.sim.headerClearance || 68, Math.max(72, plotH * 0.34));
    if (barW >= 60) {
      const barH = 11;
      const hist = focusDown ? r.loTimeHist : r.hiTimeHist;
      const maxVal = Math.max(1e-9, ...hist);

      ctx.fillStyle = isLight ? 'rgba(241, 245, 249, 0.90)' : 'rgba(18, 24, 34, 0.86)';
      drawRoundRect(ctx, xOpen, barTop, barW, barH, 3);
      ctx.fill();

      for (let s = 0; s < r.slotsPerDay; s++) {
        const v = hist[s] || 0;
        if (v <= 0) continue;
        const x1 = xAtSlot(s);
        const x2 = xAtSlot(s + 1);
        const alpha = 0.14 + 0.74 * (v / maxVal);
        ctx.fillStyle = `rgba(${sp.heatRgb}, ${alpha.toFixed(2)})`;
        ctx.fillRect(x1, barTop + 1, Math.max(1, x2 - x1), barH - 2);
      }

      ctx.strokeStyle = isLight ? 'rgba(15, 23, 42, 0.16)' : 'rgba(226, 232, 240, 0.20)';
      ctx.lineWidth = 1;
      drawRoundRect(ctx, xOpen, barTop, barW, barH, 3);
      ctx.stroke();

      const totalHits = hist.reduce((a, b) => a + b, 0) || 1;
      let cum = 0;
      const targets = [0.25, 0.50, 0.75];
      let nextIdx = 0;
      let lastLabelX = -999;
      ctx.font = '600 9.5px "SF Mono", Menlo, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      for (let s = 0; s < r.slotsPerDay && nextIdx < targets.length; s++) {
        cum += hist[s] || 0;
        const ratio = cum / totalHits;
        while (nextIdx < targets.length && ratio >= targets[nextIdx]) {
          const mx = xAtSlot(s + 1);
          if (mx - lastLabelX >= 28 && mx >= xOpen + 12 && mx <= xClose - 10) {
            ctx.strokeStyle = isLight ? 'rgba(15, 23, 42, 0.55)' : 'rgba(248, 250, 252, 0.75)';
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(Math.round(mx) + 0.5, barTop - 1);
            ctx.lineTo(Math.round(mx) + 0.5, barTop + barH + 2);
            ctx.stroke();
            ctx.fillStyle = isLight ? '#334155' : '#cbd5e1';
            ctx.fillText(`${Math.round(ratio * 100)}%`, mx, barTop + barH + 3);
            lastLabelX = mx;
          }
          nextIdx++;
        }
      }

      const cap = `${focusDown ? '低点' : '高点'}出没分布 · ${r.activeCount}${r.meta.unit}`;
      ctx.font = '600 10px -apple-system, BlinkMacSystemFont, sans-serif';
      const capW = ctx.measureText(cap).width;
      const capX = Math.max(8, xOpen);
      ctx.fillStyle = isLight ? 'rgba(255, 255, 255, 0.85)' : 'rgba(15, 23, 36, 0.78)';
      drawRoundRect(ctx, capX, barTop - 15, capW + 8, 13, 3);
      ctx.fill();
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = isLight ? '#334155' : '#cbd5e1';
      ctx.fillText(cap, capX + 4, barTop - 8);
    }

    const wdNames = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    const slotTimeMs = (s) => (
      r.useBarIndex
        ? barIdxToAxisTimeMs(Math.round(indices[s]))
        : (r.todayOpenTs + s * r.slotMs)
    );
    const fmtCutLabel = (ms) => {
      if (r.horizon === 'week' && ms) {
        return wdNames[new Date(ms).getDay()];
      }
      return '当前';
    };

    const measurePill = (x, text) => {
      ctx.font = '700 10px -apple-system, BlinkMacSystemFont, "SF Mono", sans-serif';
      const pw = Math.ceil(ctx.measureText(text).width + 12);
      const px = Math.max(6, Math.min(plotW - pw - 6, Math.round(x - pw / 2)));
      return { x, text, pw, ph: 18, px, right: px + pw };
    };

    const drawPillBox = (box, py, bg, fg) => {
      if (!box || box.x < -30 || box.x > plotW + 30) return;
      ctx.font = '700 10px -apple-system, BlinkMacSystemFont, "SF Mono", sans-serif';
      ctx.fillStyle = bg;
      drawRoundRect(ctx, box.px, py, box.pw, box.ph, 5);
      ctx.fill();
      ctx.fillStyle = fg;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(box.text, box.px + box.pw / 2, py + box.ph / 2 + 0.5);
    };

    const openText = r.meta.openTag;
    const cutText = fmtCutLabel(slotTimeMs(anchorS));
    const closeText = r.meta.closeTag;

    const openBox = xOpen >= -30 && xOpen <= plotW + 30 ? measurePill(xOpen, openText) : null;
    const closeBox = xClose >= -30 && xClose <= plotW + 30 ? measurePill(xClose, closeText) : null;
    const cutBox = xCut >= -30 && xCut <= plotW + 30 ? measurePill(xCut, cutText) : null;

    const basePy = plotH - 24;
    const overlaps = (a, b) => a && b && a.px < b.right + 5 && b.px < a.right + 5;

    if (openBox) drawPillBox(openBox, basePy, isLight ? '#059669' : '#10b981', '#ffffff');
    if (closeBox && !overlaps(openBox, closeBox)) {
      drawPillBox(closeBox, basePy, isLight ? '#e11d48' : '#ea580c', '#ffffff');
    }
    if (cutBox) {
      const cutPy = (overlaps(cutBox, openBox) || overlaps(cutBox, closeBox)) ? (basePy - 22) : basePy;
      drawPillBox(cutBox, cutPy, isLight ? '#0284c7' : '#06b6d4', '#ffffff');
    }

    ctx.restore();
  }

  // Wire Minimal Simulator Controls
  if (el.simQuickTfs) {
    el.simQuickTfs.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-tf]');
      if (!btn) return;
      const tf = btn.dataset.tf;
      saveCurrentSymbolProfile(false);
      state.interval = tf;
      el.intervalGroup.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.interval === tf));
      el.extraIntervalSelect.value = '';
      el.extraIntervalSelect.classList.remove('active');
      if (state.sim.showOverlay) state.sim.pendingFocus = true;
      persistPrefs();
      loadMarket();
    });
  }

  const toggleSimOutcome = (side) => {
    state.sim.outcomeFilter = state.sim.outcomeFilter === side ? 'all' : side;
    computeDailySim();
    if (state.sim.showOverlay) {
      if (state.autoScaleY) computeAutoScaleY(false);
      render();
    }
  };
  if (el.simOutcomeBtnA) el.simOutcomeBtnA.addEventListener('click', () => toggleSimOutcome('a'));
  if (el.simOutcomeBtnB) el.simOutcomeBtnB.addEventListener('click', () => toggleSimOutcome('b'));
  if (el.simOutcomeResetBtn) {
    el.simOutcomeResetBtn.addEventListener('click', () => {
      state.sim.outcomeFilter = 'all';
      computeDailySim();
      if (state.sim.showOverlay) {
        if (state.autoScaleY) computeAutoScaleY(false);
        render();
      }
    });
  }

  // Smart live tick throttling:
  // - Text price ticker updates every ~150ms (virtually 0 GPU cost)
  // - Heavy 4.4M-pixel Retina Canvas only redraws on new candle, >=0.8px visible price move (>=200ms), or 500ms floor
  // - User mouse/scroll/drag interactions still run at full 60 FPS via direct scheduleRender()
  let liveTickTimer = null;
  let lastLiveTickFlushTs = 0;
  let lastLiveCanvasTs = 0;
  let lastLiveCanvasPrice = null;
  let lastLiveDomTs = 0;
  let pendingTickPrice = null;
  function flushLiveTickNow(price, isNewBar = false) {
    if (liveTickTimer) {
      clearTimeout(liveTickTimer);
      liveTickTimer = null;
    }
    pendingTickPrice = null;
    const now = Date.now();
    lastLiveTickFlushTs = now;
    lastLiveDomTs = now;
    if (!state.candles.length || document.hidden) return;
    if (!isNewBar) updateLastBarIndicators();
    updateTickerStrip();
    if (state.hoverBarIdx < 0) updateOhlcBar(state.candles.length - 1);
    if (state.inspectedBarIdx >= 0) updateCandleDetailCard(false);
    updateSimLiveTick(price, isNewBar);

    const canvasElapsed = now - lastLiveCanvasTs;
    let movedPx = 999;
    if (!isNewBar && lastLiveCanvasPrice !== null && Number.isFinite(price)) {
      const { plotH } = getChartDims();
      movedPx = Math.abs(priceToY(price, plotH) - priceToY(lastLiveCanvasPrice, plotH));
    }
    if (isNewBar || canvasElapsed >= 500 || (canvasElapsed >= 200 && movedPx >= 0.8)) {
      lastLiveCanvasTs = now;
      lastLiveCanvasPrice = price;
      scheduleRender();
    }
  }
  function scheduleLiveTickFlush(price, isNewBar = false) {
    pendingTickPrice = price;
    const now = Date.now();
    const elapsed = now - lastLiveTickFlushTs;
    if (elapsed >= 200) {
      flushLiveTickNow(price, isNewBar);
      return;
    }
    if (now - lastLiveDomTs >= 150) {
      lastLiveDomTs = now;
      updateTickerStrip();
    }
    if (!liveTickTimer) {
      liveTickTimer = setTimeout(() => {
        liveTickTimer = null;
        if (pendingTickPrice !== null) flushLiveTickNow(pendingTickPrice, false);
      }, 200 - elapsed);
    }
  }

  // Tick countdown timer every second (paused when tab is hidden; skip redundant full canvas redraw if freshly painted)
  updateLiveClock();
  setInterval(() => {
    if (document.hidden) return;
    updateLiveClock();
    if (state.isLive && state.candles.length && state.market !== 'us') {
      const now = Date.now();
      if (now - lastLiveCanvasTs >= 900) {
        lastLiveCanvasTs = now;
        scheduleRender();
      }
    }
  }, 1000);

  // Refresh MTF trend chips every 30s, Futures OI every 25s, and Simulator every 3m (all paused when tab is hidden)
  setInterval(() => {
    if (!document.hidden && state.isLive) loadMtfStatus();
  }, 30_000);
  setInterval(() => {
    if (!document.hidden && state.market === 'futures' && state.showOi) {
      loadOiData();
    }
  }, 25_000);
  setInterval(() => {
    if (!document.hidden && isSimSupportedInterval(state.interval) && (state.sim.showOverlay || state.simDrawerOpen)) {
      ensureDailySimLoaded(true, true);
    }
  }, 180_000);

  // ---------------- Resize Handling ----------------
  function resizeCanvas() {
    const dpr = window.devicePixelRatio || 1;
    const rect = chartStage.getBoundingClientRect();
    const nextW = Math.max(1, Math.floor(rect.width * dpr));
    const nextH = Math.max(1, Math.floor(rect.height * dpr));
    if (canvas.width === nextW && canvas.height === nextH) return;
    canvas.width = nextW;
    canvas.height = nextH;
    measureSimHeaderClearance();
    render();
  }

  window.addEventListener('resize', () => {
    const nowWide = isWideDualViewport();
    if (nowWide !== lastWideDualMode) {
      syncRightLayout(false);
    } else {
      resizeCanvas();
    }
  });
  new ResizeObserver(resizeCanvas).observe(chartStage);

  // ---------------- Init ----------------
  resizeCanvas();
  applySymbolProfileSettings(state.market, state.symbol);
  syncInputsFromState();
  loadMarket();
  setTimeout(() => probeNetworkLatency(false), 1600);
  setInterval(() => {
    if (!document.hidden) probeNetworkLatency(false);
  }, 8000);
  document.body.classList.remove('app-booting');
  requestAnimationFrame(() => document.body.classList.add('app-ready'));
  pullProfilesFromVps();
  pullAlertsFromVps();
  loadTelegramConfig(true);
  // Idle background warmup for symbol search catalogs so clicking '+' opens in 0ms
  setTimeout(() => {
    const primary = state.market || 'futures';
    feed.fetchAllSymbols(primary, false).then((list) => {
      if (list && list.length && primary === state.market && el.symbolCountBadge) {
        el.symbolCountBadge.textContent = primary === 'us' ? '全美股' : `${list.length} 对`;
      }
    }).catch(() => {});
  }, 1200);
  setTimeout(() => {
    const others = ['futures', 'spot', 'us'].filter((m) => m !== (state.market || 'futures'));
    others.forEach((m) => {
      if (!feed.getCachedCatalog(m)) {
        feed.fetchAllSymbols(m, false).catch(() => {});
      }
    });
  }, 3200);
})();
