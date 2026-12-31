/**
 * RiskChart Pro — Pure Technical Indicators Engine (Zero DOM / Zero Build)
 * Exposes window.RiskIndicators with exact default parameters:
 * - BOLL(400, 2), OBV(EMA, 20), RSI(8, 80, 20), EMA(21/55/200), TD9, VWAP, ATR(14)
 */
(function (global) {
  function computeEMA(candles, period) {
    const out = new Array(candles.length).fill(null);
    if (candles.length < period) return out;
    const k = 2 / (period + 1);
    let sum = 0;
    for (let i = 0; i < period; i++) sum += candles[i].close;
    let prev = sum / period;
    out[period - 1] = prev;
    for (let i = period; i < candles.length; i++) {
      prev = candles[i].close * k + prev * (1 - k);
      out[i] = prev;
    }
    return out;
  }

  function computeBOLL(candles, period = 400, mult = 2) {
    const len = candles.length;
    const mid = new Array(len).fill(null);
    const up = new Array(len).fill(null);
    const dn = new Array(len).fill(null);
    if (len < period) return { mid, up, dn };
    // O(N) shifted sliding window (handles period=400 on 7000+ bars in <0.3ms with high precision)
    const base = candles[period - 1].close;
    let sumD = 0;
    let sumD2 = 0;
    for (let j = 0; j < period; j++) {
      const d = candles[j].close - base;
      sumD += d;
      sumD2 += d * d;
    }
    for (let i = period - 1; i < len; i++) {
      if (i > period - 1) {
        const dAdd = candles[i].close - base;
        const dRem = candles[i - period].close - base;
        sumD += dAdd - dRem;
        sumD2 += dAdd * dAdd - dRem * dRem;
      }
      const meanD = sumD / period;
      const variance = Math.max(0, sumD2 / period - meanD * meanD);
      const mean = base + meanD;
      const sd = Math.sqrt(variance);
      mid[i] = mean;
      up[i] = mean + mult * sd;
      dn[i] = Math.max(1e-9, mean - mult * sd);
    }
    return { mid, up, dn };
  }

  function computeLatestATR(candles, period = 14) {
    const n = candles.length;
    if (n < period + 1) return null;
    let sum = 0;
    for (let i = n - period; i < n; i++) {
      const c = candles[i];
      const prev = candles[i - 1];
      const tr = Math.max(c.high - c.low, Math.abs(c.high - prev.close), Math.abs(c.low - prev.close));
      sum += tr;
    }
    return sum / period;
  }

  /**
   * AICoin Macro Trend Indicator (v2):
   * - golden_cross: crossup(ema21, ema200) -> ▲ 多
   * - dead_cross:   crossdown(ema21, ema200) -> ▼ 空
   * - price_cross_up_200 / down_200: 3 consecutive closes across ema200 -> ● dot
   */
  function computeMacroSignals(candles, ema21, ema200) {
    const c = candles;
    const e21 = ema21;
    const e200 = ema200;
    const n = c.length;
    const golden = new Array(n).fill(false);
    const dead = new Array(n).fill(false);
    const sigs = [];

    for (let i = 1; i < n; i++) {
      if (e21[i] === null || e200[i] === null || e21[i - 1] === null || e200[i - 1] === null) continue;
      if (e21[i - 1] <= e200[i - 1] && e21[i] > e200[i]) golden[i] = true;
      if (e21[i - 1] >= e200[i - 1] && e21[i] < e200[i]) dead[i] = true;
    }

    for (let i = 3; i < n; i++) {
      if (e200[i] === null || e200[i - 1] === null || e200[i - 2] === null || e200[i - 3] === null) continue;

      const priceUp =
        c[i].close > e200[i] &&
        c[i - 1].close > e200[i - 1] &&
        c[i - 2].close > e200[i - 2] &&
        c[i - 3].close <= e200[i - 3];

      const priceDown =
        c[i].close < e200[i] &&
        c[i - 1].close < e200[i - 1] &&
        c[i - 2].close < e200[i - 2] &&
        c[i - 3].close >= e200[i - 3];

      const nearGolden = golden[i] || golden[i - 1] || golden[i - 2];
      const nearDead = dead[i] || dead[i - 1] || dead[i - 2];

      if (priceUp && !nearGolden) {
        sigs.push({ idx: i, type: 'dot_up', price: Math.min(c[i].low, e200[i]) });
      }
      if (priceDown && !nearDead) {
        sigs.push({ idx: i, type: 'dot_down', price: Math.max(c[i].high, e200[i]) });
      }
      if (golden[i]) {
        sigs.push({ idx: i, type: 'golden', price: e21[i] });
      }
      if (dead[i]) {
        sigs.push({ idx: i, type: 'dead', price: e21[i] });
      }
    }

    return sigs;
  }

  /**
   * Minimalist TD Sequential (9 Setup + 13 Countdown only, zero 1-8 clutter)
   */
  function computeTD9(candles) {
    const c = candles;
    const n = c.length;
    const out = [];
    let upSetup = 0;
    let dnSetup = 0;
    let upCdActive = false;
    let upCdCount = 0;
    let dnCdActive = false;
    let dnCdCount = 0;

    for (let i = 4; i < n; i++) {
      const cl = c[i].close;
      const cl4 = c[i - 4].close;

      if (cl > cl4) {
        upSetup++;
        dnSetup = 0;
        dnCdActive = false;
        dnCdCount = 0;
      } else if (cl < cl4) {
        dnSetup++;
        upSetup = 0;
        upCdActive = false;
        upCdCount = 0;
      } else {
        upSetup = 0;
        dnSetup = 0;
      }

      if (upSetup === 9) {
        out.push({ idx: i, num: 9, dir: 'up', price: c[i].high });
        upCdActive = true;
        upCdCount = 0;
      } else if (dnSetup === 9) {
        out.push({ idx: i, num: 9, dir: 'down', price: c[i].low });
        dnCdActive = true;
        dnCdCount = 0;
      }

      if (upCdActive && i >= 2 && cl >= c[i - 2].high) {
        upCdCount++;
        if (upCdCount === 13) {
          out.push({ idx: i, num: 13, dir: 'up', price: c[i].high });
          upCdActive = false;
          upCdCount = 0;
        }
      }
      if (dnCdActive && i >= 2 && cl <= c[i - 2].low) {
        dnCdCount++;
        if (dnCdCount === 13) {
          out.push({ idx: i, num: 13, dir: 'down', price: c[i].low });
          dnCdActive = false;
          dnCdCount = 0;
        }
      }
    }
    return out;
  }

  function computeOBV(candles, params) {
    const n = candles.length;
    const obv = new Array(n).fill(0);
    for (let i = 1; i < n; i++) {
      const c = candles[i].close;
      const p = candles[i - 1].close;
      const v = candles[i].volume || 0;
      if (c > p) obv[i] = obv[i - 1] + v;
      else if (c < p) obv[i] = obv[i - 1] - v;
      else obv[i] = obv[i - 1];
    }
    const ma = new Array(n).fill(null);
    const period = Math.max(2, Math.min(200, Math.round(Number(params?.maPeriod) || 20)));
    if (params?.showMa && n >= period) {
      if (params.maType === 'EMA') {
        let sum = 0;
        for (let i = 0; i < period; i++) sum += obv[i];
        ma[period - 1] = sum / period;
        const k = 2 / (period + 1);
        for (let i = period; i < n; i++) {
          ma[i] = obv[i] * k + ma[i - 1] * (1 - k);
        }
      } else {
        let sum = 0;
        for (let i = 0; i < n; i++) {
          sum += obv[i];
          if (i >= period) sum -= obv[i - period];
          if (i >= period - 1) ma[i] = sum / period;
        }
      }
    }
    return { obv, ma };
  }

  function computeRSI(candles, period) {
    const n = candles.length;
    const p = Math.max(2, Math.min(100, Math.round(Number(period) || 8)));
    const out = new Array(n).fill(null);
    if (n <= p) return out;
    let avgGain = 0;
    let avgLoss = 0;
    for (let i = 1; i <= p; i++) {
      const diff = candles[i].close - candles[i - 1].close;
      if (diff >= 0) avgGain += diff;
      else avgLoss -= diff;
    }
    avgGain /= p;
    avgLoss /= p;
    out[p] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
    for (let i = p + 1; i < n; i++) {
      const diff = candles[i].close - candles[i - 1].close;
      const gain = diff > 0 ? diff : 0;
      const loss = diff < 0 ? -diff : 0;
      avgGain = (avgGain * (p - 1) + gain) / p;
      avgLoss = (avgLoss * (p - 1) + loss) / p;
      out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
    }
    return out;
  }

  const usDateFmt = (() => {
    try {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/New_York',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      });
    } catch (_) {
      return null;
    }
  })();

  function getEffectiveVwapAnchor(params, interval) {
    const raw = params?.anchor || 'auto';
    if (raw !== 'auto') return raw;
    if (interval === '1w' || interval === '1M') return 'Y';
    if (interval === '1d' || interval === '3d') return 'M';
    return 'D';
  }

  function getVwapBucketKey(timeMs, anchor, market) {
    if (market === 'us' && usDateFmt && (anchor === 'D' || anchor === 'M' || anchor === 'Y')) {
      const ymd = usDateFmt.format(new Date(timeMs));
      if (anchor === 'D') return ymd;
      if (anchor === 'M') return ymd.slice(0, 7);
      return ymd.slice(0, 4);
    }
    const d = new Date(timeMs);
    const y = d.getUTCFullYear();
    const m = d.getUTCMonth() + 1;
    const day = d.getUTCDate();
    if (anchor === 'Y') return `${y}`;
    if (anchor === 'M') return `${y}-${m}`;
    if (anchor === 'W') {
      const dayOfWeek = (d.getUTCDay() + 6) % 7;
      const monMs = Date.UTC(y, m - 1, day - dayOfWeek);
      return `W${monMs}`;
    }
    return `${y}-${m}-${day}`;
  }

  function computeVWAP(candles, params, market, interval) {
    const n = candles.length;
    const rawAnchor = params?.anchor || 'auto';
    const line = new Array(n).fill(null);
    const up1 = new Array(n).fill(null);
    const dn1 = new Array(n).fill(null);
    const up2 = new Array(n).fill(null);
    const dn2 = new Array(n).fill(null);

    if (rawAnchor === 'rolling') {
      const p = Math.max(2, Math.min(500, Math.round(Number(params?.period) || 20)));
      let sumPV = 0;
      let sumV = 0;
      let sumP2V = 0;
      const pvArr = new Array(n);
      const vArr = new Array(n);
      const p2vArr = new Array(n);

      for (let i = 0; i < n; i++) {
        const c = candles[i];
        const tp = (c.high + c.low + c.close) / 3;
        const v = Math.max(0, Number(c.volume) || 0);
        const pv = tp * v;
        const p2v = tp * tp * v;
        pvArr[i] = pv;
        vArr[i] = v;
        p2vArr[i] = p2v;
        sumPV += pv;
        sumV += v;
        sumP2V += p2v;
        if (i >= p) {
          sumPV -= pvArr[i - p];
          sumV -= vArr[i - p];
          sumP2V -= p2vArr[i - p];
        }
        const vw = sumV > 0 ? sumPV / sumV : tp;
        const variance = sumV > 0 ? Math.max(0, sumP2V / sumV - vw * vw) : 0;
        const sd = Math.sqrt(variance);
        line[i] = vw;
        up1[i] = vw + sd;
        dn1[i] = Math.max(1e-9, vw - sd);
        up2[i] = vw + 2 * sd;
        dn2[i] = Math.max(1e-9, vw - 2 * sd);
      }
      return { line, up1, dn1, up2, dn2, anchorLabel: `R${p}` };
    }

    const anchor = getEffectiveVwapAnchor(params, interval);
    let prevKey = null;
    let cumPV = 0;
    let cumV = 0;
    let cumP2V = 0;

    for (let i = 0; i < n; i++) {
      const c = candles[i];
      const key = getVwapBucketKey(c.time, anchor, market);
      if (key !== prevKey) {
        prevKey = key;
        cumPV = 0;
        cumV = 0;
        cumP2V = 0;
      }
      const tp = (c.high + c.low + c.close) / 3;
      const v = Math.max(0, Number(c.volume) || 0);
      cumPV += tp * v;
      cumV += v;
      cumP2V += tp * tp * v;

      const vw = cumV > 0 ? cumPV / cumV : tp;
      const variance = cumV > 0 ? Math.max(0, cumP2V / cumV - vw * vw) : 0;
      const sd = Math.sqrt(variance);
      line[i] = vw;
      up1[i] = vw + sd;
      dn1[i] = Math.max(1e-9, vw - sd);
      up2[i] = vw + 2 * sd;
      dn2[i] = Math.max(1e-9, vw - 2 * sd);
    }
    return { line, up1, dn1, up2, dn2, anchorLabel: anchor };
  }

  global.RiskIndicators = {
    computeEMA,
    computeBOLL,
    computeLatestATR,
    computeMacroSignals,
    computeTD9,
    computeOBV,
    computeRSI,
    getEffectiveVwapAnchor,
    getVwapBucketKey,
    computeVWAP,
  };
})(typeof window !== 'undefined' ? window : globalThis);
