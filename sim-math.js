/**
 * RiskChart Pro — Price-Anchored Probability Simulator Core Math Engine (Zero DOM / Zero Build)
 * Strictly synchronized with server.py _compute_sim_summary_py():
 * - 15m / 1h -> 今日 24h (day, no macro trend penalty)
 * - 4h       -> 本周 7天 (week, causal 6w/20w opening-price trend matching with 0.18 weight)
 * - ATR volatility calibration + Gaussian kernel distance weighting + price-anchored continuation
 */
(function (global) {
  function isSimSupportedInterval(interval) {
    return interval === '15m' || interval === '1h' || interval === '4h';
  }

  function getSimHorizonForInterval(interval) {
    return interval === '4h' ? 'week' : 'day';
  }

  function simWeightedQuantile(items, q) {
    const n = items.length;
    if (!n) return 0;
    if (n === 1) return items[0].v;
    let totalW = 0;
    for (let i = 0; i < n; i++) totalW += items[i].w;
    if (totalW <= 0) return items[Math.floor((n - 1) * q)].v;
    const target = q * totalW;
    let cum = 0;
    for (let i = 0; i < n; i++) {
      const nextCum = cum + items[i].w;
      if (nextCum >= target) {
        if (i === 0) return items[0].v;
        const frac = (target - cum) / Math.max(1e-9, items[i].w);
        return items[i - 1].v + (items[i].v - items[i - 1].v) * Math.max(0, Math.min(1, frac));
      }
      cum = nextCum;
    }
    return items[n - 1].v;
  }

  function findPeakWindow(hist, slotsPerDay) {
    const win = slotsPerDay >= 30 ? 6 : (slotsPerDay >= 20 ? 4 : 3);
    let bestStart = 0;
    let bestSum = -1;
    for (let s = 0; s <= Math.max(0, slotsPerDay - win); s++) {
      let sum = 0;
      for (let k = 0; k < win && (s + k) < slotsPerDay; k++) sum += hist[s + k] || 0;
      if (sum > bestSum) {
        bestSum = sum;
        bestStart = s;
      }
    }
    return { start: bestStart, span: Math.min(win, slotsPerDay) };
  }

  function formatSimPeakRange(todayOpenTs, slotMs, startSlot, spanSlots, horizon, isUs) {
    if (horizon === 'month') {
      const d1 = startSlot + 1;
      const d2 = Math.min(isUs ? 21 : 30, startSlot + spanSlots);
      return isUs ? `第${d1}–${d2}交易日` : `${d1}日–${d2}日`;
    }
    if (horizon === 'week') {
      if (isUs) {
        const names = ['周一', '周二', '周三', '周四', '周五'];
        const a = names[Math.min(4, startSlot)] || '周一';
        const b = names[Math.min(4, startSlot + spanSlots - 1)] || '周五';
        return a === b ? a : `${a}–${b}`;
      }
      const wdNames = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
      const t1 = new Date(todayOpenTs + startSlot * slotMs + 8 * 3600_000);
      const t2 = new Date(todayOpenTs + (startSlot + spanSlots) * slotMs + 8 * 3600_000);
      const d1 = wdNames[t1.getUTCDay()];
      const d2 = wdNames[t2.getUTCDay()];
      return d1 === d2 ? d1 : `${d1}–${d2}`;
    }
    const fmt = (ms) => {
      const dt = new Date(ms + 8 * 3600_000);
      const hh = String(dt.getUTCHours()).padStart(2, '0');
      const mm = String(dt.getUTCMinutes()).padStart(2, '0');
      return `${hh}:${mm}`;
    };
    return `${fmt(todayOpenTs + startSlot * slotMs)}–${fmt(todayOpenTs + (startSlot + spanSlots) * slotMs)}`;
  }

  function getHorizonMeta(horizon, isUs) {
    if (horizon === '4h') {
      return {
        unit: '段',
        badgeTitle: isUs ? '当前半日盘' : '当前 4h',
        outcomeHead: isUs ? '本半日收盘方向概率' : '本根 4h 收盘方向概率',
        labelA: '本段收涨',
        labelB: '本段收跌',
        targetsTitle: isUs ? '当前半日盘目标参考' : '当前 4h 目标参考',
        openTag: '段开',
        closeTag: '段收',
        hiTimingTag: '▲ 本段高点节奏',
        loTimingTag: '▼ 本段低点节奏',
        tzNote: ' (UTC+8)',
      };
    }
    if (horizon === 'week') {
      return {
        unit: '周',
        badgeTitle: '本周 7天',
        outcomeHead: '本周收盘方向概率',
        labelA: '本周收涨',
        labelB: '本周收跌',
        targetsTitle: '本周 7天 目标参考',
        openTag: '周开',
        closeTag: '周收',
        hiTimingTag: '▲ 本周高点节奏',
        loTimingTag: '▼ 本周低点节奏',
        tzNote: '',
      };
    }
    if (horizon === 'month') {
      return {
        unit: '月',
        badgeTitle: '本月 1M',
        outcomeHead: '本月收盘方向概率',
        labelA: '本月收涨',
        labelB: '本月收跌',
        targetsTitle: '本月 1M 目标参考',
        openTag: '月开',
        closeTag: '月收',
        hiTimingTag: '▲ 本月高点节奏',
        loTimingTag: '▼ 本月低点节奏',
        tzNote: '',
      };
    }
    return {
      unit: '天',
      badgeTitle: isUs ? '今日盘中' : '今日 24h',
      outcomeHead: '今日收盘方向概率',
      labelA: '当日收涨',
      labelB: '当日收跌',
      targetsTitle: isUs ? '今日盘中目标参考' : '今日 24h 目标参考',
      openTag: '今开',
      closeTag: '今收',
      hiTimingTag: '▲ 今日高点节奏',
      loTimingTag: '▼ 今日低点节奏',
      tzNote: ' (UTC+8)',
    };
  }

  function computeSimProjection(raw, opts) {
    const interval = opts?.interval || '1h';
    const outcomeFilter = opts?.outcomeFilter || 'all';
    const minLogPrice = Number.isFinite(opts?.minLogPrice) ? opts.minLogPrice : 1e-8;

    if (!isSimSupportedInterval(interval)) return null;
    if (!raw || !raw.today || !Array.isArray(raw.days) || raw.days.length < 5) return null;

    const horizon = raw.horizon || getSimHorizonForInterval(interval);
    const slotsPerDay = raw.slotsPerDay || 24;
    const slotMs = raw.slotMs || 3_600_000;
    const todayBars = raw.today.bars || [];
    const cutSlot = Math.max(1, Math.min(slotsPerDay - 1, todayBars.length || 1));
    const effectiveTodayLen = Math.min(cutSlot, todayBars.length);
    if (effectiveTodayLen < 1) return null;

    let tHigh = -Infinity;
    let tLow = Infinity;
    let tHighSlot = 0;
    let tLowSlot = 0;
    for (let s = 0; s < effectiveTodayLen; s++) {
      const b = todayBars[s];
      if (!b) continue;
      if (b[0] > tHigh) { tHigh = b[0]; tHighSlot = s; }
      if (b[1] < tLow) { tLow = b[1]; tLowSlot = s; }
    }
    const tClose = todayBars[effectiveTodayLen - 1][2];
    const tOrderUp = tHighSlot >= tLowSlot;
    const tOpen = raw.today.o;
    const todayAtr = Math.max(0.002, Number(raw.todayAtrPct) || 0.025);
    const norm = Math.max(0.003, todayAtr);

    const cpIdx = [0, 0.25, 0.5, 0.75, 1.0].map((f) => Math.max(0, Math.min(effectiveTodayLen - 1, Math.round((effectiveTodayLen - 1) * f))));

    // Causal weekly macro trend-regime matching (horizon === 'week' only; day has NO trend penalty)
    let trendFeat = null;
    let todayZf = 0;
    let todayZs = 0;
    if (horizon === 'week' && raw.days.length >= 25) {
      const opens = raw.days.map((d) => Number(d.o) || 0);
      trendFeat = new Array(raw.days.length);
      for (let i = 0; i < raw.days.length; i++) {
        const oi = opens[i];
        const ai = Math.max(0.002, Number(raw.days[i].a) || todayAtr);
        if (i < 5 || oi <= 0) {
          trendFeat[i] = [0, 0];
          continue;
        }
        let sf = 0, cf = 0;
        for (let k = Math.max(0, i - 6); k < i; k++) { if (opens[k] > 0) { sf += opens[k]; cf++; } }
        let ss = 0, cs = 0;
        for (let k = Math.max(0, i - 20); k < i; k++) { if (opens[k] > 0) { ss += opens[k]; cs++; } }
        const maF = cf ? (sf / cf) : oi;
        const maS = cs ? (ss / cs) : oi;
        const zf = Math.max(-3, Math.min(3, ((oi - maF) / maF) / (ai * 2.5)));
        const zs = Math.max(-3, Math.min(3, ((oi - maS) / maS) / (ai * 4.0)));
        trendFeat[i] = [zf, zs];
      }
      if (tOpen > 0) {
        const nD = opens.length;
        let sf = 0, cf = 0;
        for (let k = Math.max(0, nD - 6); k < nD; k++) { if (opens[k] > 0) { sf += opens[k]; cf++; } }
        let ss = 0, cs = 0;
        for (let k = Math.max(0, nD - 20); k < nD; k++) { if (opens[k] > 0) { ss += opens[k]; cs++; } }
        const maF = cf ? (sf / cf) : tOpen;
        const maS = cs ? (ss / cs) : tOpen;
        todayZf = Math.max(-3, Math.min(3, ((tOpen - maF) / maF) / (todayAtr * 2.5)));
        todayZs = Math.max(-3, Math.min(3, ((tOpen - maS) / maS) / (todayAtr * 4.0)));
      }
    }

    const scored = [];
    for (let i = 0; i < raw.days.length; i++) {
      const day = raw.days[i];
      const h = day.h;
      if (!Array.isArray(h) || h.length < slotsPerDay) continue;

      const dayAtr = Math.max(0.0015, Number(day.a) || todayAtr);
      const scale = Math.max(0.45, Math.min(2.2, todayAtr / dayAtr));

      let dHigh = -Infinity;
      let dLow = Infinity;
      let dHighSlot = 0;
      let dLowSlot = 0;
      for (let s = 0; s < cutSlot; s++) {
        const hiV = h[s][0] * scale;
        const loV = h[s][1] * scale;
        if (hiV > dHigh) { dHigh = hiV; dHighSlot = s; }
        if (loV < dLow) { dLow = loV; dLowSlot = s; }
      }
      const dClose = h[cutSlot - 1][2] * scale;
      const shift = tClose - dClose;

      let fullHighSlot = dHighSlot;
      let fullLowSlot = dLowSlot;
      let fullHighRaw = dHigh;
      let fullLowRaw = dLow;
      let postHigh = -Infinity;
      let postLow = Infinity;
      for (let s = cutSlot; s < slotsPerDay; s++) {
        const hiV = h[s][0] * scale;
        const loV = h[s][1] * scale;
        if (hiV > postHigh) postHigh = hiV;
        if (loV < postLow) postLow = loV;
        if (hiV > fullHighRaw) { fullHighRaw = hiV; fullHighSlot = s; }
        if (loV < fullLowRaw) { fullLowRaw = loV; fullLowSlot = s; }
      }
      const fullClose = h[slotsPerDay - 1][2] * scale;

      const anchClose = fullClose + shift;
      const anchPostHigh = Math.max(tClose, postHigh + shift);
      const anchPostLow = Math.min(tClose, postLow + shift);

      let shapeSum = 0;
      for (let p = 0; p < cpIdx.length; p++) {
        const idx = cpIdx[p];
        shapeSum += Math.abs(h[idx][2] * scale - todayBars[idx][2]);
      }
      const pathErr = shapeSum / cpIdx.length;
      const orderPen = effectiveTodayLen >= 2 && ((dHighSlot >= dLowSlot) !== tOrderUp) ? 0.10 : 0.0;
      const trendPen = trendFeat && trendFeat[i]
        ? 0.18 * (0.5 * Math.abs(trendFeat[i][0] - todayZf) + 0.5 * Math.abs(trendFeat[i][1] - todayZs))
        : 0.0;

      const dist =
        0.32 * (Math.abs(dClose - tClose) / norm) +
        0.23 * (Math.abs(dHigh - tHigh) / norm) +
        0.23 * (Math.abs(dLow - tLow) / norm) +
        0.22 * (pathErr / norm) +
        orderPen +
        trendPen;

      scored.push({
        day,
        scale,
        shift,
        dist,
        anchPostHigh,
        anchPostLow,
        anchClose,
        fullHighSlot,
        fullLowSlot,
        keptHighRaw: fullHighSlot < cutSlot,
        keptLowRaw: fullLowSlot < cutSlot,
        closeUp: anchClose >= 0,
      });
    }

    const poolCount = scored.length;
    if (poolCount < 5) return null;

    scored.sort((a, b) => a.dist - b.dist);
    const ratio = horizon === 'week' ? 0.22 : 0.16;
    const minK = 26;
    const targetK = Math.min(poolCount, Math.max(minK, Math.min(120, Math.round(poolCount * ratio))));
    const matched = scored.slice(0, targetK);

    const medDist = Math.max(0.14, matched[Math.floor(matched.length * 0.5)].dist || 0.25);
    matched.forEach((m) => {
      const z = m.dist / medDist;
      m.weight = Math.exp(-0.5 * z * z);
    });

    const groupA = matched.filter((x) => x.closeUp);
    const groupB = matched.filter((x) => !x.closeUp);
    const sumW = (arr) => arr.reduce((acc, x) => acc + x.weight, 0);
    const totalW = Math.max(1e-9, sumW(matched));
    const pctA = Math.round((sumW(groupA) / totalW) * 100);
    const pctB = 100 - pctA;

    let active = matched;
    let activeFilter = outcomeFilter;
    if (activeFilter === 'a' && groupA.length >= 3) active = groupA;
    else if (activeFilter === 'b' && groupB.length >= 3) active = groupB;
    else activeFilter = 'all';

    const anchorSlot = Math.max(0, cutSlot - 1);
    const p10 = new Array(slotsPerDay + 1).fill(tClose);
    const p25 = new Array(slotsPerDay + 1).fill(tClose);
    const p50 = new Array(slotsPerDay + 1).fill(tClose);
    const p75 = new Array(slotsPerDay + 1).fill(tClose);
    const p90 = new Array(slotsPerDay + 1).fill(tClose);
    for (let s = cutSlot; s < slotsPerDay; s++) {
      const pairs = active.map((x) => ({ v: x.day.h[s][2] * x.scale + x.shift, w: x.weight })).sort((a, b) => a.v - b.v);
      p10[s] = simWeightedQuantile(pairs, 0.10);
      p25[s] = simWeightedQuantile(pairs, 0.25);
      p50[s] = simWeightedQuantile(pairs, 0.50);
      p75[s] = simWeightedQuantile(pairs, 0.75);
      p90[s] = simWeightedQuantile(pairs, 0.90);
    }
    p10[slotsPerDay] = p10[slotsPerDay - 1];
    p25[slotsPerDay] = p25[slotsPerDay - 1];
    p50[slotsPerDay] = p50[slotsPerDay - 1];
    p75[slotsPerDay] = p75[slotsPerDay - 1];
    p90[slotsPerDay] = p90[slotsPerDay - 1];

    const highs = active.map((x) => ({ v: x.anchPostHigh, w: x.weight })).sort((a, b) => a.v - b.v);
    const lows = active.map((x) => ({ v: x.anchPostLow, w: x.weight })).sort((a, b) => a.v - b.v);
    const closes = active.map((x) => ({ v: x.anchClose, w: x.weight })).sort((a, b) => a.v - b.v);

    const hi80 = simWeightedQuantile(highs, 0.20);
    const hi50 = simWeightedQuantile(highs, 0.50);
    const hi20 = simWeightedQuantile(highs, 0.80);
    const lo80 = simWeightedQuantile(lows, 0.80);
    const lo50 = simWeightedQuantile(lows, 0.50);
    const lo20 = simWeightedQuantile(lows, 0.20);
    const closeMed = simWeightedQuantile(closes, 0.50);

    const hiTimeHist = new Array(slotsPerDay).fill(0);
    const loTimeHist = new Array(slotsPerDay).fill(0);
    let hiAfterW = 0;
    let loAfterW = 0;
    const activeW = Math.max(1e-9, sumW(active));
    active.forEach((x) => {
      hiTimeHist[x.fullHighSlot] = (hiTimeHist[x.fullHighSlot] || 0) + x.weight;
      loTimeHist[x.fullLowSlot] = (loTimeHist[x.fullLowSlot] || 0) + x.weight;
      if (x.fullHighSlot >= cutSlot) hiAfterW += x.weight;
      if (x.fullLowSlot >= cutSlot) loAfterW += x.weight;
    });

    const pctHighAfterNow = Math.round((hiAfterW / activeW) * 100);
    const pctLowAfterNow = Math.round((loAfterW / activeW) * 100);
    const pctHighIn = 100 - pctHighAfterNow;
    const pctLowIn = 100 - pctLowAfterNow;
    const keptHighAllPct = Math.round((sumW(matched.filter((x) => x.keptHighRaw)) / totalW) * 100);
    const brokeHighAllPct = 100 - keptHighAllPct;
    const keptLowAllPct = Math.round((sumW(matched.filter((x) => x.keptLowRaw)) / totalW) * 100);
    const brokeLowAllPct = 100 - keptLowAllPct;
    const hiPeakWin = findPeakWindow(hiTimeHist, slotsPerDay);
    const loPeakWin = findPeakWindow(loTimeHist, slotsPerDay);

    const isUs = raw.sessionType === 'us';
    const meta = getHorizonMeta(horizon, isUs);
    const toPrice = (ret) => Math.max(minLogPrice, tOpen * (1 + ret));

    return {
      horizon,
      meta,
      symbol: raw.symbol,
      market: raw.market,
      sessionType: raw.sessionType || 'crypto',
      useBarIndex: Boolean(raw.useBarIndex),
      slotsPerDay,
      slotMs,
      todayOpenTs: raw.today.d,
      todayOpen: tOpen,
      tClose,
      anchorSlot,
      cutSlot,
      poolCount,
      matchedCount: matched.length,
      activeCount: active.length,
      activeFilter,
      labelA: meta.labelA,
      labelB: meta.labelB,
      countA: groupA.length,
      countB: groupB.length,
      pctA,
      pctB,
      closeMed,
      p10,
      p25,
      p50,
      p75,
      p90,
      targets: {
        hi80, hi50, hi20,
        lo80, lo50, lo20,
        hi80Price: toPrice(hi80),
        hi50Price: toPrice(hi50),
        hi20Price: toPrice(hi20),
        lo80Price: toPrice(lo80),
        lo50Price: toPrice(lo50),
        lo20Price: toPrice(lo20),
      },
      hiTimeHist,
      loTimeHist,
      pctHighAfterNow,
      pctLowAfterNow,
      pctHighIn,
      pctLowIn,
      hiPeakStr: formatSimPeakRange(raw.today.d, slotMs, hiPeakWin.start, hiPeakWin.span, horizon, isUs),
      loPeakStr: formatSimPeakRange(raw.today.d, slotMs, loPeakWin.start, loPeakWin.span, horizon, isUs),
      keptHighAllPct,
      brokeHighAllPct,
      keptLowAllPct,
      brokeLowAllPct,
    };
  }

  global.RiskSimMath = {
    isSimSupportedInterval,
    getSimHorizonForInterval,
    simWeightedQuantile,
    findPeakWindow,
    formatSimPeakRange,
    getHorizonMeta,
    computeSimProjection,
  };
})(typeof window !== 'undefined' ? window : globalThis);
