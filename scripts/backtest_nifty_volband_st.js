'use strict';

/**
 * backtest_nifty_volband_st.js
 * Compares NIFTY 5m:
 *   1) Baseline: SuperTrend(10,3) + EMA 30 Clean-Gap + 5m Red Bar Mode C exits
 *   2) Filtered: + EMA 30 Slope aligned + Not Flat-Band Chop + Holds Outside EMA 30 / Vol-Band
 */

const RedBarTrend = require('../archive/nov6-close/js/redbar_trend.js');
const { computeRelativeGrid } = require('../bots/manual_redbar_manager_bot.js');

async function fetchNifty5m(days = 55) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/%5ENSEI?range=${days}d&interval=5m`;
  const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  const j = await r.json();
  const res = j?.chart?.result?.[0];
  if (!res) throw new Error('No Yahoo NIFTY data');
  const ts = res.timestamp || [];
  const q = res.indicators?.quote?.[0] || {};
  const bars = [];
  for (let i = 0; i < ts.length; i++) {
    const o = q.open?.[i], h = q.high?.[i], l = q.low?.[i], c = q.close?.[i];
    if (o == null || h == null || l == null || c == null) continue;
    bars.push({ t: ts[i] * 1000, o, h, l, c, v: q.volume?.[i] || 0 });
  }
  return bars;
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
    } else {
      ema = values[i] * k + ema * (1 - k);
    }
    out[i] = ema;
  }
  return out;
}

function calcAtr(bars, period) {
  const out = new Array(bars.length).fill(null);
  const trs = bars.map((b, i) => {
    if (i === 0) return b.h - b.l;
    const pc = bars[i - 1].c;
    return Math.max(b.h - b.l, Math.abs(b.h - pc), Math.abs(b.l - pc));
  });
  let rma = null;
  for (let i = 0; i < bars.length; i++) {
    if (i < period - 1) continue;
    if (rma == null) {
      let s = 0;
      for (let j = 0; j <= i; j++) s += trs[j];
      rma = s / period;
    } else {
      rma = (rma * (period - 1) + trs[i]) / period;
    }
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
    const bu = hl2 + mult * atr[i];
    const bl = hl2 - mult * atr[i];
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

function istMinsOf(ts) {
  const d = new Date(ts + 19800000);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

function gridLine(fr, n) {
  const H = Math.max(1, fr.high - fr.low);
  if (n <= 0) return +(fr.low + n * H).toFixed(2);
  return +(fr.high + (n - 1) * H).toFixed(2);
}

function targetAt(m, fr, k) {
  return gridLine(fr, m.baseGridN + (m.side === 'LONG' ? (k - 1) : -(k - 1)));
}

function runMode(bars, ema30, atr14, st, mode = 'baseline') {
  let pos = null;
  let prevDir = null;
  let flipIdx = -999;
  let inWaitZone = false;
  let legTrades = 0;
  const trades = [];
  const frByDay = {};

  for (let i = 40; i < bars.length; i++) {
    const b = bars[i];
    const day = RedBarTrend.dayKey(b.t, 'ist');
    const mins = istMinsOf(b.t);
    const e30 = ema30[i];
    const e30Prev = ema30[i - 3];
    const a14 = atr14[i];
    const s = st[i];
    if (e30 == null || e30Prev == null || a14 == null || !s) continue;

    if (!frByDay[day]) {
      const dayBars = bars.slice(Math.max(0, i - 100), i + 1).filter((x) => RedBarTrend.dayKey(x.t, 'ist') === day);
      if (dayBars.length >= 2) {
        frByDay[day] = RedBarTrend.firstRedBarOfSession(dayBars, day, { dayMode: 'ist', barMs: 5 * 60000, asOfTs: b.t + 300000 });
      }
    }
    const fr = frByDay[day];

    if (prevDir !== null && s.dir !== prevDir) {
      flipIdx = i;
      inWaitZone = false;
      legTrades = 0;
    }
    prevDir = s.dir;

    if (pos) {
      // Check EOD 15:20
      if (mins >= 920 || day !== pos.day) {
        const pts = pos.side === 'LONG' ? b.c - pos.entry : pos.entry - b.c;
        trades.push({ pts, reason: 'EOD_1520', step: pos.maxStep });
        pos = null;
        continue;
      }
      // Step progression using high/low
      const favPx = pos.side === 'LONG' ? b.h : b.l;
      for (let k = pos.maxStep + 1; k <= 12; k++) {
        const lvl = targetAt(pos, pos.fr, k);
        if (pos.side === 'LONG' ? favPx >= lvl : favPx <= lvl) pos.maxStep = k;
        else break;
      }
      if (pos.maxStep >= 1) pos.beArmed = true;
      if (pos.maxStep >= 2) {
        const nf = targetAt(pos, pos.fr, pos.maxStep - 1);
        if (pos.spotFloor == null || (pos.side === 'LONG' ? nf > pos.spotFloor : nf < pos.spotFloor)) pos.spotFloor = nf;
      }
      // Trail floor
      if (pos.spotFloor != null && (pos.side === 'LONG' ? b.c <= pos.spotFloor : b.c >= pos.spotFloor)) {
        const pts = pos.side === 'LONG' ? pos.spotFloor - pos.entry : pos.entry - pos.spotFloor;
        trades.push({ pts, reason: `TRAIL_${pos.maxStep - 1}X`, step: pos.maxStep });
        pos = null;
        continue;
      }
      // BE lock (spot proxy)
      if (pos.beArmed && (pos.side === 'LONG' ? b.c <= pos.entry : b.c >= pos.entry)) {
        trades.push({ pts: 0, reason: 'BE_LOCK', step: pos.maxStep });
        pos = null;
        continue;
      }
      // Option B 5m SL
      if (!pos.beArmed) {
        const sl = gridLine(pos.fr, pos.slGridN);
        if (pos.side === 'LONG' ? b.c < sl : b.c > sl) {
          const pts = pos.side === 'LONG' ? b.c - pos.entry : pos.entry - b.c;
          trades.push({ pts, reason: 'OPTION_B_SL', step: pos.maxStep, mins: pos.entryMins, sinceFlip: pos.sinceFlip, distAtr: pos.distAtr, H: pos.fr.high - pos.fr.low });
          pos = null;
          continue;
        }
      }
      continue;
    }

    if (!fr || mins < 560 || mins > 885) continue;

    const betweenLong = s.dir === 1 && b.l <= e30;
    const betweenShort = s.dir === -1 && b.h >= e30;
    if (betweenLong || betweenShort) {
      inWaitZone = true;
      continue;
    }

    const nearFlip = (i - flipIdx) <= 4;
    let okLong = s.dir === 1 && b.l > e30 && legTrades < 2 && (nearFlip || inWaitZone);
    let okShort = s.dir === -1 && b.h < e30 && legTrades < 2 && (nearFlip || inWaitZone);

    if (mode === 'filtered') {
      const emaSlope = e30 - e30Prev;
      const slopeThreshold = a14 * 0.12;
      const upperBand = e30 + 1.5 * a14;
      const lowerBand = e30 - 1.5 * a14;
      const prevB = bars[i - 1];
      okLong = okLong && emaSlope > slopeThreshold && prevB.c > ema30[i - 1] && b.c >= upperBand * 0.9992;
      okShort = okShort && emaSlope < -slopeThreshold && prevB.c < ema30[i - 1] && b.c <= lowerBand * 1.0008;
    } else if (mode === 'sweetspot') {
      const emaSlope = e30 - e30Prev;
      const slopeThreshold = a14 * 0.12;
      const distAtr = Math.abs(b.c - e30) / a14;
      const isMidday = mins >= 630 && mins < 810;
      const prevB = bars[i - 1];
      okLong = s.dir === 1 && b.l > e30 && nearFlip && legTrades === 0 && !isMidday
        && emaSlope > slopeThreshold && prevB.c > ema30[i - 1] && distAtr >= 0.5 && distAtr <= 1.8;
      okShort = s.dir === -1 && b.h < e30 && nearFlip && legTrades === 0 && !isMidday
        && emaSlope < -slopeThreshold && prevB.c < ema30[i - 1] && distAtr >= 0.5 && distAtr <= 1.8;
    }

    if (okLong || okShort) {
      const side = okLong ? 'LONG' : 'SHORT';
      const g = computeRelativeGrid(fr, side, b.c);
      pos = { side, entry: b.c, day, fr, ...g, maxStep: 0, beArmed: false, spotFloor: null, entryMins: mins, sinceFlip: i - flipIdx, distAtr: +(Math.abs(b.c - e30) / a14).toFixed(2) };
      inWaitZone = false;
      legTrades += 1;
    }
  }

  const n = trades.length;
  const wins = trades.filter((t) => t.pts > 0).length;
  const gw = trades.filter((t) => t.pts > 0).reduce((s, t) => s + t.pts, 0);
  const gl = Math.abs(trades.filter((t) => t.pts < 0).reduce((s, t) => s + t.pts, 0));
  const netPts = trades.reduce((s, t) => s + t.pts, 0);
  let eq = 0, pk = 0, dd = 0;
  for (const t of trades) {
    eq += t.pts;
    if (eq > pk) pk = eq;
    if (pk - eq > dd) dd = pk - eq;
  }
  const sls = trades.filter((t) => t.reason === 'OPTION_B_SL');
  const slStats = sls.length ? {
    count: sls.length,
    avgPts: +(sls.reduce((s, t) => s + t.pts, 0) / sls.length).toFixed(1),
    morning_lt1030: sls.filter((t) => t.mins < 630).length,
    midday_1030_1330: sls.filter((t) => t.mins >= 630 && t.mins < 810).length,
    afternoon_ge1330: sls.filter((t) => t.mins >= 810).length,
    lateSinceFlipGt4: sls.filter((t) => t.sinceFlip > 4).length,
    avgDistAtr: +(sls.reduce((s, t) => s + t.distAtr, 0) / sls.length).toFixed(2),
    avgRedBarH: +(sls.reduce((s, t) => s + t.H, 0) / sls.length).toFixed(1),
  } : null;
  const byReason = {};
  for (const t of trades) byReason[t.reason] = (byReason[t.reason] || 0) + 1;
  return {
    trades: n,
    winRate: n ? +((wins / n) * 100).toFixed(1) : 0,
    netSpotPts: +netPts.toFixed(1),
    estRs1LotDelta05: Math.round(netPts * 0.5 * 65),
    pf: gl > 0 ? +(gw / gl).toFixed(2) : 99,
    maxDdPts: +dd.toFixed(1),
    byReason,
    slStats,
  };
}

(async () => {
  const bars = await fetchNifty5m(55);
  const ema30 = calcEma(bars.map((b) => b.c), 30);
  const atr14 = calcAtr(bars, 14);
  const st = calcSupertrend(bars, 10, 3);
  console.log('NIFTY 5m bars:', bars.length, 'days:', +((bars[bars.length - 1].t - bars[0].t) / 86400000).toFixed(1));
  console.log('BASELINE (ST+EMA30 Gap):', JSON.stringify(runMode(bars, ema30, atr14, st, 'baseline')));
  console.log('FILTERED (EMA30 Slope + VolBand Hold):', JSON.stringify(runMode(bars, ema30, atr14, st, 'filtered')));
  console.log('SWEETSPOT (FreshFlip + 0.5-1.8ATR + NoMidday):', JSON.stringify(runMode(bars, ema30, atr14, st, 'sweetspot')));
})();
