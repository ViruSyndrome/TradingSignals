'use strict';

/**
 * backtest_scalp_comparison.js
 * Compares Current Mode C vs Scalp-First (+0.25% Early BE + 50% @ +1x + 30m Stall Guard)
 * across Binance (BTCUSDT, XAUUSDT, CLUSDT, NATGASUSDT) and NIFTY 5m (83d).
 */

const RedBarTrend = require('../archive/nov6-close/js/redbar_trend.js');
const { computeRelativeGrid, targetLevelForPos, optionBSlLevel } = require('../bots/manual_binance_redbar_manager_bot.js');

const RED_CFG = {
  dayMode: 'ny',
  bandStyle: 'sessionFib',
  markWindow: { timeZone: 'America/New_York', startHour: 16, startMinute: 0, endHour: 17, endMinute: 0 },
  barMs: 30 * 60000,
};

async function fetchKlinesPaginated(symbol, interval, totalBars) {
  let endTime = Date.now();
  const all = [];
  while (all.length < totalBars) {
    const limit = Math.min(1500, totalBars - all.length);
    const url = `https://fapi.binance.com/fapi/v1/klines?symbol=${symbol}&interval=${interval}&limit=${limit}&endTime=${endTime}`;
    const raw = await (await fetch(url)).json();
    if (!Array.isArray(raw) || !raw.length) break;
    const chunk = raw.map((k) => ({ t: +k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] }));
    all.unshift(...chunk);
    endTime = chunk[0].t - 1;
    if (raw.length < limit) break;
  }
  const seen = new Set();
  return all.filter((b) => (seen.has(b.t) ? false : (seen.add(b.t), true))).sort((a, b) => a.t - b.t);
}

function calcEma(values, period) {
  const k = 2 / (period + 1);
  const out = new Array(values.length).fill(null);
  let ema = null;
  for (let i = 0; i < values.length; i++) {
    if (i < period - 1) continue;
    if (ema == null) {
      let s = 0;
      for (let j = i - period + 1; j <= i; j++) s += values[j];
      ema = s / period;
    } else ema = values[i] * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}

function calcAtr(bars, period) {
  const out = new Array(bars.length).fill(null);
  const trs = bars.map((b, i) => (i === 0 ? b.h - b.l : Math.max(b.h - b.l, Math.abs(b.h - bars[i - 1].c), Math.abs(b.l - bars[i - 1].c))));
  let rma = null;
  for (let i = 0; i < bars.length; i++) {
    if (i < period - 1) continue;
    if (rma == null) {
      let s = 0;
      for (let j = 0; j <= i; j++) s += trs[j];
      rma = s / period;
    } else rma = (rma * (period - 1) + trs[i]) / period;
    out[i] = rma;
  }
  return out;
}

function calcSupertrend(bars, period = 10, mult = 3) {
  const atr = calcAtr(bars, period);
  const out = new Array(bars.length).fill(null);
  let upper = 0, lower = 0, dir = 1;
  for (let i = 0; i < bars.length; i++) {
    if (atr[i] == null) continue;
    const hl2 = (bars[i].h + bars[i].l) / 2;
    const bu = hl2 + mult * atr[i], bl = hl2 - mult * atr[i];
    if (i === period - 1 || out[i - 1] == null) {
      upper = bu; lower = bl; dir = bars[i].c >= hl2 ? 1 : -1;
    } else {
      upper = (bu < upper || bars[i - 1].c > upper) ? bu : upper;
      lower = (bl > lower || bars[i - 1].c < lower) ? bl : lower;
      if (dir === 1 && bars[i].c < lower) dir = -1;
      else if (dir === -1 && bars[i].c > upper) dir = 1;
    }
    out[i] = { dir, line: dir === 1 ? lower : upper };
  }
  return out;
}

function get30mRedBarAt(bars30, ts) {
  const closed30 = bars30.filter((b) => b.t + 30 * 60000 <= ts);
  if (!closed30.length) return null;
  const nyDay = RedBarTrend.dayKey(ts, 'ny');
  let fr = RedBarTrend.firstRedBarOfSession(closed30, nyDay, { ...RED_CFG, asOfTs: ts });
  if (!fr) fr = RedBarTrend.firstRedBarOfSession(closed30, RedBarTrend.dayKey(ts - 86400000, 'ny'), { ...RED_CFG, asOfTs: ts });
  return fr;
}

function simulateExit(bars5, startIdx, side, entryPrice, fr, variant) {
  const g = computeRelativeGrid(fr, side, entryPrice);
  const m = { side, entryPrice, ...g, startStep: 0, maxStep: 0, beArmed: false, tp1Done: false, tp2Done: false, trailFloor: null };
  let realized = 0, rem = 1;
  const FEE = 0.0009; // 0.09% RT

  for (let j = startIdx + 1; j < bars5.length; j++) {
    const b = bars5[j];
    const barsHeld = j - startIdx;
    const fav = side === 'LONG' ? b.h : b.l;
    const favMovePct = side === 'LONG' ? (fav - entryPrice) / entryPrice : (entryPrice - fav) / entryPrice;

    for (let k = m.maxStep + 1; k <= 12; k++) {
      const lvl = targetLevelForPos(m, fr, k);
      if (side === 'LONG' ? fav >= lvl : fav <= lvl) m.maxStep = k;
      else break;
    }

    if (variant === 'current') {
      if (m.maxStep >= 1 && !m.beArmed) {
        const bePx = side === 'LONG' ? entryPrice * 1.0012 : entryPrice * 0.9988;
        if (side === 'LONG' ? fav > bePx : fav < bePx) m.beArmed = true;
      }
      if (m.maxStep >= 2) {
        const nf = targetLevelForPos(m, fr, m.maxStep - 1);
        if (m.trailFloor == null || (side === 'LONG' ? nf > m.trailFloor : nf < m.trailFloor)) m.trailFloor = nf;
        if (!m.tp2Done) {
          m.tp2Done = true;
          const tpPx = targetLevelForPos(m, fr, 2);
          const p = side === 'LONG' ? (tpPx - entryPrice) / entryPrice : (entryPrice - tpPx) / entryPrice;
          realized += 0.5 * (p - FEE);
          rem = 0.5;
        }
      }
    } else {
      // Scalp-First: Early BE at +0.25%, 50% partial at +1x, trail 1x behind from +2x
      if (!m.beArmed && (m.maxStep >= 1 || favMovePct >= 0.0025)) {
        m.beArmed = true;
      }
      if (m.maxStep >= 1 && !m.tp1Done) {
        m.tp1Done = true;
        const tpPx = targetLevelForPos(m, fr, 1);
        const p = side === 'LONG' ? (tpPx - entryPrice) / entryPrice : (entryPrice - tpPx) / entryPrice;
        realized += 0.5 * (p - FEE);
        rem = 0.5;
      }
      if (m.maxStep >= 2) {
        const nf = targetLevelForPos(m, fr, m.maxStep - 1);
        if (m.trailFloor == null || (side === 'LONG' ? nf > m.trailFloor : nf < m.trailFloor)) m.trailFloor = nf;
      }
    }

    // Check Trail floor
    if (m.trailFloor != null && (side === 'LONG' ? b.l <= m.trailFloor : b.h >= m.trailFloor)) {
      const p = side === 'LONG' ? (m.trailFloor - entryPrice) / entryPrice : (entryPrice - m.trailFloor) / entryPrice;
      return (realized + rem * (p - FEE)) * 100;
    }
    // Check BE lock
    if (m.beArmed) {
      const bePx = side === 'LONG' ? entryPrice * 1.0012 : entryPrice * 0.9988;
      if (side === 'LONG' ? b.l <= bePx : b.h >= bePx) {
        return (realized + rem * (0.0012 - FEE)) * 100;
      }
    }
    // Stall guard (30m = 6 bars without hitting +1x): exit at close if >=0 or tighten
    if (variant === 'scalp_stall' && barsHeld >= 6 && m.maxStep === 0) {
      const p = side === 'LONG' ? (b.c - entryPrice) / entryPrice : (entryPrice - b.c) / entryPrice;
      return (realized + rem * (p - FEE)) * 100;
    }
    // Option B 5m SL
    if (!m.beArmed) {
      const sl = optionBSlLevel(m, fr);
      if (side === 'LONG' ? b.c < sl : b.c > sl) {
        const p = side === 'LONG' ? (b.c - entryPrice) / entryPrice : (entryPrice - b.c) / entryPrice;
        return (realized + rem * (p - FEE)) * 100;
      }
    }
  }
  return null;
}

async function testBinanceSymbol(symbol) {
  const bars5 = await fetchKlinesPaginated(symbol, '5m', 4000);
  const bars30 = await fetchKlinesPaginated(symbol, '30m', 900);
  const ema30 = calcEma(bars5.map((b) => b.c), 30);
  const st = calcSupertrend(bars5, 10, 3);

  // Build list of clean ST-flip entries (1 per flip, non-overlapping)
  const entries = [];
  let prevDir = null, flipIdx = -999, enteredFlip = false;
  for (let i = 35; i < bars5.length - 50; i++) {
    const s = st[i], e30 = ema30[i];
    if (!s || e30 == null) continue;
    if (prevDir !== null && s.dir !== prevDir) { flipIdx = i; enteredFlip = false; }
    prevDir = s.dir;
    if (!enteredFlip && (i - flipIdx) <= 3) {
      if ((s.dir === 1 && bars5[i].l > e30) || (s.dir === -1 && bars5[i].h < e30)) {
        const fr = get30mRedBarAt(bars30, bars5[i].t + 300000);
        if (fr) {
          entries.push({ i, side: s.dir === 1 ? 'LONG' : 'SHORT', entry: bars5[i].c, fr });
          enteredFlip = true;
        }
      }
    }
  }

  const summary = {};
  for (const variant of ['current', 'scalp', 'scalp_stall']) {
    const res = entries.map((e) => simulateExit(bars5, e.i, e.side, e.entry, e.fr, variant)).filter((x) => x != null);
    const wins = res.filter((x) => x > 0).length;
    const net = res.reduce((s, x) => s + x, 0);
    const gw = res.filter((x) => x > 0).reduce((s, x) => s + x, 0);
    const gl = Math.abs(res.filter((x) => x < 0).reduce((s, x) => s + x, 0));
    summary[variant] = { n: res.length, wr: +(wins / res.length * 100).toFixed(1), netPct: +net.toFixed(2), pf: gl > 0 ? +(gw / gl).toFixed(2) : 99 };
  }
  return { symbol, entries: entries.length, ...summary };
}

(async () => {
  for (const sym of ['BTCUSDT', 'XAUUSDT', 'CLUSDT', 'NATGASUSDT']) {
    console.log(JSON.stringify(await testBinanceSymbol(sym)));
  }
})();
