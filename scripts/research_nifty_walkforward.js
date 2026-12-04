'use strict';

/**
 * research_nifty_walkforward.js
 * 1) 3-Year NIFTY 1h Walk-Forward (Train: first 67%, Test/OOS: last 33%)
 *    around ST(10,3) + EMA30 Slope + 0.4-1.8 ATR with worst-case SL-first intrabar ordering.
 * 2) 83-Day NIFTY 5m SWEETSPOT exit comparison (Current Mode C vs Fast-Lock vs Scalp TP).
 */

const RedBarTrend = require('../archive/nov6-close/js/redbar_trend.js');
const { computeRelativeGrid } = require('../bots/manual_redbar_manager_bot.js');

async function fetchYahoo(symbol, range, interval) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=${interval}`;
  const j = await (await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } })).json();
  const res = j?.chart?.result?.[0];
  const ts = res.timestamp || [], q = res.indicators?.quote?.[0] || {};
  const out = [];
  for (let i = 0; i < ts.length; i++) {
    const o = q.open?.[i], h = q.high?.[i], l = q.low?.[i], c = q.close?.[i];
    if (o == null || h == null || l == null || c == null) continue;
    out.push({ t: ts[i] * 1000, o, h, l, c });
  }
  return out;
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

function stats(arr) {
  const n = arr.length;
  const wr = n ? +(arr.filter((x) => x > 0).length / n * 100).toFixed(1) : 0;
  const net = Math.round(arr.reduce((s, x) => s + x, 0));
  const gw = arr.filter((x) => x > 0).reduce((s, x) => s + x, 0);
  const gl = Math.abs(arr.filter((x) => x < 0).reduce((s, x) => s + x, 0));
  let eq = 0, pk = 0, dd = 0;
  for (const x of arr) { eq += x; if (eq > pk) pk = eq; if (pk - eq > dd) dd = pk - eq; }
  return { n, wr, netRs: net, pf: gl > 0 ? +(gw / gl).toFixed(2) : 99, maxDdRs: Math.round(dd) };
}

function run1hWalkForward(bars, { lockTrig, lockFloor, trailMult, capSl }) {
  const ema30 = calcEma(bars.map((b) => b.c), 30);
  const atr14 = calcAtr(bars, 14);
  const st = calcSupertrend(bars, 10, 3);
  const optPnl = (pts, daysHeld) => pts * 0.5 * 65 - 450 - Math.max(0, daysHeld) * 220;
  const splitIdx = Math.floor(bars.length * 0.67);

  let pos = null, prevDir = null, flipIdx = -999;
  const isRes = [], oosRes = [];

  for (let i = 35; i < bars.length; i++) {
    const b = bars[i], s = st[i], e30 = ema30[i], ePrev = ema30[i - 3], a = atr14[i];
    if (!s || e30 == null || ePrev == null || a == null) continue;
    if (prevDir !== null && s.dir !== prevDir) flipIdx = i;
    prevDir = s.dir;

    if (pos) {
      const fav = pos.side === 'LONG' ? b.h - pos.entry : pos.entry - b.l;
      const adv = pos.side === 'LONG' ? pos.entry - b.l : b.h - pos.entry;
      const cur = pos.side === 'LONG' ? b.c - pos.entry : pos.entry - b.c;
      const hrs = (b.t - pos.ts) / 3600000;
      const bucket = pos.entryIdx < splitIdx ? isRes : oosRes;

      // Worst-case intrabar: check CAP_SL BEFORE updating lock/trail!
      if (adv >= capSl && pos.lock == null) {
        bucket.push(optPnl(-capSl, hrs / 24));
        pos = null; continue;
      }
      if (fav > pos.peak) pos.peak = fav;
      if (fav >= lockTrig && (pos.lock == null || pos.lock < lockFloor)) pos.lock = lockFloor;
      if (pos.peak >= 120) {
        const tr = pos.peak - trailMult * a;
        if (pos.lock == null || tr > pos.lock) pos.lock = tr;
      }
      if (pos.lock != null && cur <= pos.lock) {
        bucket.push(optPnl(pos.lock, hrs / 24));
        pos = null; continue;
      }
      if (s.dir !== (pos.side === 'LONG' ? 1 : -1)) {
        bucket.push(optPnl(cur, hrs / 24));
        pos = null;
      }
      continue;
    }

    const nearFlip = (i - flipIdx) <= 2;
    const dist = Math.abs(b.c - e30) / a;
    const slope = e30 - ePrev;
    const okLong = s.dir === 1 && b.l > e30 && nearFlip && dist >= 0.4 && dist <= 1.8 && slope > a * 0.1;
    const okShort = s.dir === -1 && b.h < e30 && nearFlip && dist >= 0.4 && dist <= 1.8 && slope < -a * 0.1;
    if (okLong || okShort) pos = { side: okLong ? 'LONG' : 'SHORT', entry: b.c, ts: b.t, entryIdx: i, peak: 0, lock: null };
  }
  return { cfg: `${lockTrig}/${lockFloor}/T${trailMult}/C${capSl}`, IS_2Yr: stats(isRes), OOS_1Yr: stats(oosRes) };
}

function istMinsOf(ts) { const d = new Date(ts + 19800000); return d.getUTCHours() * 60 + d.getUTCMinutes(); }
function gridLine(fr, n) { const H = Math.max(1, fr.high - fr.low); return n <= 0 ? +(fr.low + n * H).toFixed(2) : +(fr.high + (n - 1) * H).toFixed(2); }
function targetAt(m, fr, k) { return gridLine(fr, m.baseGridN + (m.side === 'LONG' ? (k - 1) : -(k - 1))); }

function run5mSweetspotExits(bars5, exitMode) {
  const ema30 = calcEma(bars5.map((b) => b.c), 30);
  const atr14 = calcAtr(bars5, 14);
  const st = calcSupertrend(bars5, 10, 3);
  const frByDay = {};
  let pos = null, prevDir = null, flipIdx = -999, legTrades = 0;
  const res = [];

  for (let i = 40; i < bars5.length; i++) {
    const b = bars5[i], day = RedBarTrend.dayKey(b.t, 'ist'), mins = istMinsOf(b.t);
    const e30 = ema30[i], ePrev = ema30[i - 3], a14 = atr14[i], s = st[i];
    if (e30 == null || ePrev == null || a14 == null || !s) continue;
    if (!frByDay[day]) {
      const db = bars5.slice(Math.max(0, i - 100), i + 1).filter((x) => RedBarTrend.dayKey(x.t, 'ist') === day);
      if (db.length >= 2) frByDay[day] = RedBarTrend.firstRedBarOfSession(db, day, { dayMode: 'ist', barMs: 300000, asOfTs: b.t + 300000 });
    }
    const fr = frByDay[day];
    if (prevDir !== null && s.dir !== prevDir) { flipIdx = i; legTrades = 0; }
    prevDir = s.dir;

    if (pos) {
      if (mins >= 920 || day !== pos.day) {
        const pts = pos.side === 'LONG' ? b.c - pos.entry : pos.entry - b.c;
        res.push(pts * 0.5 * 65 - 200); pos = null; continue;
      }
      const fav = pos.side === 'LONG' ? b.h : b.l;
      for (let k = pos.maxStep + 1; k <= 12; k++) {
        const lvl = targetAt(pos, pos.fr, k);
        if (pos.side === 'LONG' ? fav >= lvl : fav <= lvl) pos.maxStep = k;
        else break;
      }
      if (exitMode === 'ModeC_Current') {
        if (pos.maxStep >= 1) pos.be = true;
        if (pos.maxStep >= 2) {
          const nf = targetAt(pos, pos.fr, pos.maxStep - 1);
          if (pos.floor == null || (pos.side === 'LONG' ? nf > pos.floor : nf < pos.floor)) pos.floor = nf;
        }
      } else if (exitMode === 'FastLock_HalfStep') {
        const halfLvl = (pos.entry + targetAt(pos, pos.fr, 1)) / 2;
        if (pos.side === 'LONG' ? fav >= halfLvl : fav <= halfLvl) pos.be = true;
        if (pos.maxStep >= 1) {
          const nf = targetAt(pos, pos.fr, pos.maxStep - 1);
          if (pos.maxStep >= 2 && (pos.floor == null || (pos.side === 'LONG' ? nf > pos.floor : nf < pos.floor))) pos.floor = nf;
          else if (pos.floor == null) pos.floor = halfLvl;
        }
      } else if (exitMode === 'Fixed_2x_TP') {
        if (pos.maxStep >= 1) pos.be = true;
        if (pos.maxStep >= 2) {
          const pts = Math.abs(targetAt(pos, pos.fr, 2) - pos.entry);
          res.push(pts * 0.5 * 65 - 200); pos = null; continue;
        }
      }
      if (pos.floor != null && (pos.side === 'LONG' ? b.c <= pos.floor : b.c >= pos.floor)) {
        const pts = pos.side === 'LONG' ? pos.floor - pos.entry : pos.entry - pos.floor;
        res.push(pts * 0.5 * 65 - 200); pos = null; continue;
      }
      if (pos.be && (pos.side === 'LONG' ? b.c <= pos.entry : b.c >= pos.entry)) {
        res.push(-200); pos = null; continue;
      }
      if (!pos.be) {
        const sl = gridLine(pos.fr, pos.slGridN);
        if (pos.side === 'LONG' ? b.c < sl : b.c > sl) {
          const pts = pos.side === 'LONG' ? b.c - pos.entry : pos.entry - b.c;
          res.push(pts * 0.5 * 65 - 200); pos = null; continue;
        }
      }
      continue;
    }

    if (!fr || mins < 560 || mins > 885 || (mins >= 630 && mins < 810)) continue;
    const nearFlip = (i - flipIdx) <= 4;
    const distAtr = Math.abs(b.c - e30) / a14;
    const slope = e30 - ePrev;
    const prevB = bars5[i - 1];
    const okLong = s.dir === 1 && b.l > e30 && nearFlip && legTrades === 0 && slope > a14 * 0.12 && prevB.c > ema30[i - 1] && distAtr >= 0.5 && distAtr <= 1.8;
    const okShort = s.dir === -1 && b.h < e30 && nearFlip && legTrades === 0 && slope < -a14 * 0.12 && prevB.c < ema30[i - 1] && distAtr >= 0.5 && distAtr <= 1.8;
    if (okLong || okShort) {
      const side = okLong ? 'LONG' : 'SHORT';
      pos = { side, entry: b.c, day, fr, ...computeRelativeGrid(fr, side, b.c), maxStep: 0, be: false, floor: null };
      legTrades = 1;
    }
  }
  return { exitMode, ...stats(res) };
}

(async () => {
  const b1h = await fetchYahoo('^NSEI', '730d', '1h');
  console.log('=== 1H WALK-FORWARD (First 2Y vs Unseen Last 1Y, SL-first) ===');
  for (const cfg of [
    { lockTrig: 50, lockFloor: 20, trailMult: 2.5, capSl: 100 },
    { lockTrig: 50, lockFloor: 20, trailMult: 2.2, capSl: 90 },
    { lockTrig: 40, lockFloor: 18, trailMult: 2.0, capSl: 80 },
    { lockTrig: 66.66, lockFloor: 25, trailMult: 3.0, capSl: 120 },
  ]) console.log(JSON.stringify(run1hWalkForward(b1h, cfg)));

  const b5m = await fetchYahoo('^NSEI', '55d', '5m');
  console.log('=== 5M SWEETSPOT EXITS (83d, after ₹200/trade friction) ===');
  for (const m of ['ModeC_Current', 'FastLock_HalfStep', 'Fixed_2x_TP']) {
    console.log(JSON.stringify(run5mSweetspotExits(b5m, m)));
  }
})();
