'use strict';

/**
 * research_binance_1h_4h.js
 * Backtests 1h & 4h swing strategies on BTCUSDT, XAUUSDT, ETHUSDT (0.09% RT fees):
 *   1) AI Renko (14,3) Mode B (% lock: +1.2% -> +0.4%)
 *   2) AI Renko (14,6) Mode B (% lock: +1.5% -> +0.5%)
 *   3) ST(10,3) + EMA 30 Slope + 0.4-1.8 ATR + % Lock (+1.2%->+0.4%) + 2.5x ATR Trail + -2.5% Cap
 *   4) ST(10,3) + EMA 30 Slope + 3x ATR Chandelier Trail (no fixed cap)
 */

const { calculateAIRenkoSupertrend } = require('../js/ai_renko_supertrend.js');

async function fetchBinance(symbol, interval, totalBars) {
  let endTime = Date.now();
  const all = [];
  while (all.length < totalBars) {
    const limit = Math.min(1500, totalBars - all.length);
    const url = `https://fapi.binance.com/fapi/v1/klines?symbol=${symbol}&interval=${interval}&limit=${limit}&endTime=${endTime}`;
    const raw = await (await fetch(url)).json();
    if (!Array.isArray(raw) || !raw.length) break;
    const chunk = raw.map((k) => ({ t: +k[0], time: +k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], open: +k[1], high: +k[2], low: +k[3], close: +k[4] }));
    all.unshift(...chunk);
    endTime = chunk[0].t - 1;
    if (raw.length < limit) break;
  }
  const seen = new Set();
  return all.filter((b) => (seen.has(b.t) ? false : (seen.add(b.t), true))).sort((a, b) => a.t - b.t);
}

function calcEma(values, period) {
  const k = 2 / (period + 1), out = new Array(values.length).fill(null);
  let ema = null;
  for (let i = 0; i < values.length; i++) {
    if (i < period - 1) continue;
    if (ema == null) { let s = 0; for (let j = i - period + 1; j <= i; j++) s += values[j]; ema = s / period; }
    else ema = values[i] * k + ema * (1 - k);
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
    if (rma == null) { let s = 0; for (let j = 0; j <= i; j++) s += trs[j]; rma = s / period; }
    else rma = (rma * (period - 1) + trs[i]) / period;
    out[i] = rma;
  }
  return out;
}

function calcSupertrend(bars, period, mult) {
  const atr = calcAtr(bars, period);
  const out = new Array(bars.length).fill(null);
  let upper = 0, lower = 0, dir = 1;
  for (let i = 0; i < bars.length; i++) {
    if (atr[i] == null) continue;
    const hl2 = (bars[i].h + bars[i].l) / 2;
    const bu = hl2 + mult * atr[i], bl = hl2 - mult * atr[i];
    if (i === period - 1 || out[i - 1] == null) { upper = bu; lower = bl; dir = bars[i].c >= hl2 ? 1 : -1; }
    else {
      upper = (bu < upper || bars[i - 1].c > upper) ? bu : upper;
      lower = (bl > lower || bars[i - 1].c < lower) ? bl : lower;
      if (dir === 1 && bars[i].c < lower) dir = -1;
      else if (dir === -1 && bars[i].c > upper) dir = 1;
    }
    out[i] = { dir, line: dir === 1 ? lower : upper };
  }
  return out;
}

function summarize(arr, symbol, tf, strat) {
  const n = arr.length;
  const wr = n ? +(arr.filter((x) => x > 0).length / n * 100).toFixed(1) : 0;
  const net = +arr.reduce((s, x) => s + x, 0).toFixed(2);
  const gw = arr.filter((x) => x > 0).reduce((s, x) => s + x, 0);
  const gl = Math.abs(arr.filter((x) => x < 0).reduce((s, x) => s + x, 0));
  let eq = 0, pk = 0, dd = 0;
  for (const x of arr) { eq += x; if (eq > pk) pk = eq; if (pk - eq > dd) dd = pk - eq; }
  return { symbol, tf, strat, trades: n, wr, netPct: net, pf: gl > 0 ? +(gw / gl).toFixed(2) : 99, maxDdPct: +dd.toFixed(2) };
}

function runAiRenkoModeB(bars, factor, trigPct, floorPct) {
  const stArr = calculateAIRenkoSupertrend(bars, { atrLength: 14, baseFactor: factor, autoBrickSize: false, brickPct: 0.005 });
  const FEE = 0.09;
  let pos = null, prevTrend = stArr[0]?.trend;
  const res = [];
  for (let i = 20; i < bars.length; i++) {
    const b = bars[i], st = stArr[i];
    const flipped = st.trend !== prevTrend;
    prevTrend = st.trend;
    if (pos) {
      const favPct = (pos.side === 'LONG' ? (b.h - pos.entry) : (pos.entry - b.l)) / pos.entry * 100;
      const curPct = (pos.side === 'LONG' ? (b.c - pos.entry) : (pos.entry - b.c)) / pos.entry * 100;
      if (favPct >= trigPct) pos.lock = floorPct;
      if (pos.lock != null && curPct <= pos.lock) { res.push(pos.lock - FEE); pos = null; continue; }
      if (flipped) { res.push(curPct - FEE); pos = null; }
    }
    if (!pos && flipped) pos = { side: st.trend === 1 ? 'LONG' : 'SHORT', entry: b.c, lock: null };
  }
  return res;
}

function runStEma30(bars, useCap) {
  const ema30 = calcEma(bars.map((b) => b.c), 30);
  const atr14 = calcAtr(bars, 14);
  const st = calcSupertrend(bars, 10, 3);
  const FEE = 0.09;
  let pos = null, prevDir = null, flipIdx = -999;
  const res = [];
  for (let i = 35; i < bars.length; i++) {
    const b = bars[i], s = st[i], e30 = ema30[i], ePrev = ema30[i - 3], a = atr14[i];
    if (!s || e30 == null || ePrev == null || a == null) continue;
    if (prevDir !== null && s.dir !== prevDir) flipIdx = i;
    prevDir = s.dir;
    if (pos) {
      const favPct = (pos.side === 'LONG' ? (b.h - pos.entry) : (pos.entry - b.l)) / pos.entry * 100;
      const advPct = (pos.side === 'LONG' ? (pos.entry - b.l) : (b.h - pos.entry)) / pos.entry * 100;
      const curPct = (pos.side === 'LONG' ? (b.c - pos.entry) : (pos.entry - b.c)) / pos.entry * 100;
      if (useCap && advPct >= 2.5 && pos.lock == null) { res.push(-2.5 - FEE); pos = null; continue; }
      if (favPct > pos.peakPct) pos.peakPct = favPct;
      if (favPct >= 1.2 && (pos.lock == null || pos.lock < 0.4)) pos.lock = 0.4;
      if (pos.peakPct >= 2.5) {
        const tr = pos.peakPct - (2.5 * a / pos.entry * 100);
        if (pos.lock == null || tr > pos.lock) pos.lock = tr;
      }
      if (pos.lock != null && curPct <= pos.lock) { res.push(pos.lock - FEE); pos = null; continue; }
      if (s.dir !== (pos.side === 'LONG' ? 1 : -1)) { res.push(curPct - FEE); pos = null; }
      continue;
    }
    const nearFlip = (i - flipIdx) <= 2;
    const dist = Math.abs(b.c - e30) / a;
    const slope = e30 - ePrev;
    const okLong = s.dir === 1 && b.l > e30 && nearFlip && dist >= 0.4 && dist <= 1.8 && slope > a * 0.1;
    const okShort = s.dir === -1 && b.h < e30 && nearFlip && dist >= 0.4 && dist <= 1.8 && slope < -a * 0.1;
    if (okLong || okShort) pos = { side: okLong ? 'LONG' : 'SHORT', entry: b.c, peakPct: 0, lock: null };
  }
  return res;
}

(async () => {
  for (const sym of ['BTCUSDT', 'XAUUSDT', 'ETHUSDT']) {
    for (const tf of ['1h', '4h']) {
      const bars = await fetchBinance(sym, tf, tf === '1h' ? 8760 : 2200);
      const days = +((bars[bars.length - 1].t - bars[0].t) / 86400000).toFixed(0);
      console.log(`=== ${sym} ${tf} (${bars.length} bars, ${days}d) ===`);
      console.log(JSON.stringify(summarize(runAiRenkoModeB(bars, 3, 1.2, 0.4), sym, tf, 'AIRenko_14_3_ModeB')));
      console.log(JSON.stringify(summarize(runAiRenkoModeB(bars, 6, 1.5, 0.5), sym, tf, 'AIRenko_14_6_ModeB')));
      console.log(JSON.stringify(summarize(runStEma30(bars, true), sym, tf, 'ST10_EMA30_Cap2.5')));
      console.log(JSON.stringify(summarize(runStEma30(bars, false), sym, tf, 'ST10_EMA30_NoCap')));
    }
  }
})();
