'use strict';

/**
 * research_2yr_all.js
 * Comprehensive multi-exit & strategy research:
 *   Part A: 2-Year NIFTY (^NSEI 1h, ~730 days) — Mode A vs Mode B vs Mode C vs Hybrid_B_Trail vs ST+EMA30+VolBand
 *   Part B: 180-Day Binance (BTCUSDT & max-available XAUUSDT 15m/30m) — 6 exit plans + Session/VolBand filter
 */

const { calculateAIRenkoSupertrend } = require('../js/ai_renko_supertrend.js');
const RedBarTrend = require('../archive/nov6-close/js/redbar_trend.js');
const { computeRelativeGrid, targetLevelForPos, optionBSlLevel } = require('../bots/manual_binance_redbar_manager_bot.js');

const RED_CFG = {
  dayMode: 'ny',
  bandStyle: 'sessionFib',
  markWindow: { timeZone: 'America/New_York', startHour: 16, startMinute: 0, endHour: 17, endMinute: 0 },
  barMs: 30 * 60000,
};

async function fetchYahoo(symbol, range, interval) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=${interval}`;
  const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  const j = await r.json();
  const res = j?.chart?.result?.[0];
  if (!res) throw new Error(`No Yahoo data for ${symbol}`);
  const ts = res.timestamp || [];
  const q = res.indicators?.quote?.[0] || {};
  const out = [];
  for (let i = 0; i < ts.length; i++) {
    const o = q.open?.[i], h = q.high?.[i], l = q.low?.[i], c = q.close?.[i];
    if (o == null || h == null || l == null || c == null) continue;
    out.push({ t: ts[i] * 1000, time: ts[i] * 1000, o, h, l, c, open: o, high: h, low: l, close: c });
  }
  return out;
}

async function fetchBinance(symbol, interval, totalBars) {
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

function summarizeNifty(trades, label) {
  const n = trades.length;
  const wins = trades.filter((t) => t.optRs > 0).length;
  const netPts = trades.reduce((s, t) => s + t.pts, 0);
  const netRs = trades.reduce((s, t) => s + t.optRs, 0);
  const gw = trades.filter((t) => t.optRs > 0).reduce((s, t) => s + t.optRs, 0);
  const gl = Math.abs(trades.filter((t) => t.optRs < 0).reduce((s, t) => s + t.optRs, 0));
  let eq = 0, pk = 0, dd = 0;
  for (const t of trades) {
    eq += t.optRs;
    if (eq > pk) pk = eq;
    if (pk - eq > dd) dd = pk - eq;
  }
  return { label, trades: n, optWR: n ? +(wins / n * 100).toFixed(1) : 0, netPts: +netPts.toFixed(0), netOptRs: Math.round(netRs), pf: gl > 0 ? +(gw / gl).toFixed(2) : 99, maxDdRs: Math.round(dd) };
}

function runNifty2Yr(bars) {
  const stArr = calculateAIRenkoSupertrend(bars, { atrLength: 14, baseFactor: 3, autoBrickSize: false, manualBrickSize: 45 });
  const ema30 = calcEma(bars.map((b) => b.c), 30);
  const atr14 = calcAtr(bars, 14);
  const st10 = calcSupertrend(bars, 10, 3);

  // Realistic option model: 0.50 delta, ₹450/trade friction (brokerage+STT+slippage), ₹220/day theta drag on holds
  const optPnl = (pts, daysHeld) => pts * 0.5 * 65 - 450 - Math.max(0, daysHeld) * 220;

  const modes = ['ModeA', 'ModeB', 'ModeC', 'Hybrid_B_Trail'];
  const out = [];
  for (const mode of modes) {
    let pos = null, prevTrend = stArr[0]?.trend;
    const trades = [];
    for (let i = 20; i < bars.length; i++) {
      const b = bars[i], st = stArr[i];
      const flipped = st.trend !== prevTrend;
      prevTrend = st.trend;
      if (pos) {
        const fav = pos.side === 'LONG' ? b.h - pos.entry : pos.entry - b.l;
        const adv = pos.side === 'LONG' ? pos.entry - b.l : b.h - pos.entry;
        const cur = pos.side === 'LONG' ? b.c - pos.entry : pos.entry - b.c;
        const hrs = (b.t - pos.ts) / 3600000;
        if (fav > pos.peak) pos.peak = fav;

        if (mode === 'ModeB' && fav >= 66.66) pos.lock = 25;
        if (mode === 'ModeC') {
          if (fav >= 120 && (pos.lock == null || pos.lock < 30)) pos.lock = 30;
          if (hrs >= 36 && pos.lock != null && pos.lock < 50) pos.lock = 50;
          if (pos.peak >= 180) {
            const tr = pos.peak - 5 * (atr14[i] || 40);
            if (pos.lock == null || tr > pos.lock) pos.lock = tr;
          }
          if (pos.peak >= 700) {
            const s3 = pos.peak - 150;
            if (pos.lock == null || s3 > pos.lock) pos.lock = s3;
          }
          if (adv >= 150) {
            trades.push({ pts: -150, optRs: optPnl(-150, hrs / 24) });
            pos = null; continue;
          }
        }
        if (mode === 'Hybrid_B_Trail') {
          if (fav >= 66.66 && (pos.lock == null || pos.lock < 25)) pos.lock = 25;
          if (pos.peak >= 150) {
            const tr = pos.peak - 3.5 * (atr14[i] || 40);
            if (pos.lock == null || tr > pos.lock) pos.lock = tr;
          }
          if (adv >= 150) {
            trades.push({ pts: -150, optRs: optPnl(-150, hrs / 24) });
            pos = null; continue;
          }
        }
        if (pos.lock != null && cur <= pos.lock) {
          trades.push({ pts: pos.lock, optRs: optPnl(pos.lock, hrs / 24) });
          pos = null; continue;
        }
        if (flipped) {
          trades.push({ pts: cur, optRs: optPnl(cur, hrs / 24) });
          pos = null;
        }
      }
      if (!pos && flipped) pos = { side: st.trend === 1 ? 'LONG' : 'SHORT', entry: b.c, ts: b.t, peak: 0, lock: null };
    }
    out.push(summarizeNifty(trades, mode));
  }

  // Also test ST(10,3) + EMA30 Slope + 0.5-1.8 ATR on 1h
  let pos = null, prevDir = null, flipIdx = -999;
  const stTrades = [];
  for (let i = 35; i < bars.length; i++) {
    const b = bars[i], s = st10[i], e30 = ema30[i], ePrev = ema30[i - 3], a = atr14[i];
    if (!s || e30 == null || ePrev == null || a == null) continue;
    if (prevDir !== null && s.dir !== prevDir) flipIdx = i;
    prevDir = s.dir;
    if (pos) {
      const fav = pos.side === 'LONG' ? b.h - pos.entry : pos.entry - b.l;
      const adv = pos.side === 'LONG' ? pos.entry - b.l : b.h - pos.entry;
      const cur = pos.side === 'LONG' ? b.c - pos.entry : pos.entry - b.c;
      const hrs = (b.t - pos.ts) / 3600000;
      if (fav > pos.peak) pos.peak = fav;
      if (fav >= 66.66 && (pos.lock == null || pos.lock < 25)) pos.lock = 25;
      if (pos.peak >= 150) {
        const tr = pos.peak - 3 * a;
        if (pos.lock == null || tr > pos.lock) pos.lock = tr;
      }
      if ((pos.lock != null && cur <= pos.lock) || adv >= 120 || s.dir !== (pos.side === 'LONG' ? 1 : -1)) {
        const exitPts = adv >= 120 ? -120 : (pos.lock != null && cur <= pos.lock ? pos.lock : cur);
        stTrades.push({ pts: exitPts, optRs: optPnl(exitPts, hrs / 24) });
        pos = null;
      }
      continue;
    }
    const nearFlip = (i - flipIdx) <= 2;
    const dist = Math.abs(b.c - e30) / a;
    const slope = e30 - ePrev;
    if (nearFlip && dist >= 0.4 && dist <= 1.8) {
      if (s.dir === 1 && b.l > e30 && slope > a * 0.1) pos = { side: 'LONG', entry: b.c, ts: b.t, peak: 0, lock: null };
      if (s.dir === -1 && b.h < e30 && slope < -a * 0.1) pos = { side: 'SHORT', entry: b.c, ts: b.t, peak: 0, lock: null };
    }
  }
  out.push(summarizeNifty(stTrades, 'ST10_EMA30_Hybrid'));
  return out;
}

function buildRedBarByNyDay(bars30) {
  const byDay = {};
  for (let i = 0; i < bars30.length; i++) {
    const nyDay = RedBarTrend.dayKey(bars30[i].t, 'ny');
    if (!byDay[nyDay]) byDay[nyDay] = [];
    byDay[nyDay].push(bars30[i]);
  }
  const frMap = {};
  for (const [day, list] of Object.entries(byDay)) {
    const fr = RedBarTrend.firstRedBarOfSession(list, day, { ...RED_CFG, asOfTs: list[list.length - 1].t + 30 * 60000 });
    if (fr) frMap[day] = fr;
  }
  return frMap;
}

function get30mRedBarFast(frMap, ts) {
  const nyDay = RedBarTrend.dayKey(ts, 'ny');
  const fr = frMap[nyDay];
  if (fr && fr.t + 30 * 60000 <= ts) return fr;
  return frMap[RedBarTrend.dayKey(ts - 86400000, 'ny')] || null;
}

async function runBinanceLong(symbol, bars15, bars30) {
  const ema30 = calcEma(bars15.map((b) => b.c), 30);
  const atr14 = calcAtr(bars15, 14);
  const st = calcSupertrend(bars15, 10, 3);
  const frMap = buildRedBarByNyDay(bars30);
  const FEE = 0.0009; // 0.09% RT

  const plans = ['Current_ModeC', 'No_BE_Trail_Only', 'Hybrid_RedBar_Chand', 'ATR_Chandelier_Only', 'LondonNY_Slope_ModeC'];
  const results = [];

  for (const plan of plans) {
    let pos = null, prevDir = null, flipIdx = -999, entered = false;
    const trades = [];

    for (let i = 35; i < bars15.length - 1; i++) {
      const b = bars15[i], s = st[i], e30 = ema30[i], ePrev = ema30[i - 3], a = atr14[i];
      if (!s || e30 == null || ePrev == null || a == null) continue;
      if (prevDir !== null && s.dir !== prevDir) { flipIdx = i; entered = false; }
      prevDir = s.dir;

      const fr = get30mRedBarFast(frMap, b.t + 15 * 60000);
      if (!fr) continue;

      if (pos) {
        const favPx = pos.side === 'LONG' ? b.h : b.l;
        const favPct = pos.side === 'LONG' ? (b.h - pos.entry) / pos.entry : (pos.entry - b.l) / pos.entry;
        if (favPct > pos.peakPct) pos.peakPct = favPct;

        for (let k = pos.maxStep + 1; k <= 12; k++) {
          const lvl = targetLevelForPos(pos, fr, k);
          if (pos.side === 'LONG' ? favPx >= lvl : favPx <= lvl) pos.maxStep = k;
          else break;
        }

        if (plan === 'ATR_Chandelier_Only') {
          const peakPx = pos.side === 'LONG' ? pos.entry * (1 + pos.peakPct) : pos.entry * (1 - pos.peakPct);
          const chand = pos.side === 'LONG' ? peakPx - 3 * a : peakPx + 3 * a;
          if (pos.trail == null || (pos.side === 'LONG' ? chand > pos.trail : chand < pos.trail)) pos.trail = chand;
          if (pos.side === 'LONG' ? b.l <= pos.trail : b.h >= pos.trail) {
            const p = pos.side === 'LONG' ? (pos.trail - pos.entry) / pos.entry : (pos.entry - pos.trail) / pos.entry;
            trades.push((p - FEE) * 100); pos = null;
          }
          continue;
        }

        // Red Bar Mode C variants
        if (plan !== 'No_BE_Trail_Only' && pos.maxStep >= 1 && !pos.beArmed) {
          const bePx = pos.side === 'LONG' ? pos.entry * 1.0012 : pos.entry * 0.9988;
          if (pos.side === 'LONG' ? favPx > bePx : favPx < bePx) pos.beArmed = true;
        }
        if (pos.maxStep >= 2) {
          if (plan === 'Hybrid_RedBar_Chand') {
            const peakPx = pos.side === 'LONG' ? pos.entry * (1 + pos.peakPct) : pos.entry * (1 - pos.peakPct);
            const chand = pos.side === 'LONG' ? peakPx - 3 * a : peakPx + 3 * a;
            if (pos.trail == null || (pos.side === 'LONG' ? chand > pos.trail : chand < pos.trail)) pos.trail = chand;
          } else {
            const nf = targetLevelForPos(pos, fr, pos.maxStep - 1);
            if (pos.trail == null || (pos.side === 'LONG' ? nf > pos.trail : nf < pos.trail)) pos.trail = nf;
          }
          if (!pos.tp2) {
            pos.tp2 = true;
            const tpPx = targetLevelForPos(pos, fr, 2);
            const p = pos.side === 'LONG' ? (tpPx - pos.entry) / pos.entry : (pos.entry - tpPx) / pos.entry;
            pos.realized += 0.5 * (p - FEE);
            pos.rem = 0.5;
          }
        }
        if (pos.trail != null && (pos.side === 'LONG' ? b.l <= pos.trail : b.h >= pos.trail)) {
          const p = pos.side === 'LONG' ? (pos.trail - pos.entry) / pos.entry : (pos.entry - pos.trail) / pos.entry;
          trades.push((pos.realized + pos.rem * (p - FEE)) * 100); pos = null; continue;
        }
        if (pos.beArmed) {
          const bePx = pos.side === 'LONG' ? pos.entry * 1.0012 : pos.entry * 0.9988;
          if (pos.side === 'LONG' ? b.l <= bePx : b.h >= bePx) {
            trades.push((pos.realized + pos.rem * (0.0012 - FEE)) * 100); pos = null; continue;
          }
        }
        if (!pos.beArmed) {
          const sl = optionBSlLevel(pos, fr);
          if (pos.side === 'LONG' ? b.c < sl : b.c > sl) {
            const p = pos.side === 'LONG' ? (b.c - pos.entry) / pos.entry : (pos.entry - b.c) / pos.entry;
            trades.push((pos.realized + pos.rem * (p - FEE)) * 100); pos = null; continue;
          }
        }
        continue;
      }

      const nearFlip = (i - flipIdx) <= 2;
      if (!entered && nearFlip) {
        const utcHr = new Date(b.t).getUTCHours();
        const isLondonNy = utcHr >= 7 && utcHr <= 20;
        const slope = e30 - ePrev;
        const distAtr = Math.abs(b.c - e30) / a;
        let okLong = s.dir === 1 && b.l > e30;
        let okShort = s.dir === -1 && b.h < e30;
        if (plan === 'LondonNY_Slope_ModeC') {
          okLong = okLong && isLondonNy && slope > a * 0.1 && distAtr >= 0.4 && distAtr <= 1.8;
          okShort = okShort && isLondonNy && slope < -a * 0.1 && distAtr >= 0.4 && distAtr <= 1.8;
        }
        if (okLong || okShort) {
          const side = okLong ? 'LONG' : 'SHORT';
          const g = computeRelativeGrid(fr, side, b.c);
          pos = { side, entry: b.c, ...g, startStep: 0, maxStep: 0, beArmed: false, tp2: false, trail: null, peakPct: 0, realized: 0, rem: 1 };
          entered = true;
        }
      }
    }

    const n = trades.length;
    const wr = n ? +(trades.filter((x) => x > 0).length / n * 100).toFixed(1) : 0;
    const net = trades.reduce((s, x) => s + x, 0);
    const gw = trades.filter((x) => x > 0).reduce((s, x) => s + x, 0);
    const gl = Math.abs(trades.filter((x) => x < 0).reduce((s, x) => s + x, 0));
    let eq = 0, pk = 0, dd = 0;
    for (const x of trades) { eq += x; if (eq > pk) pk = eq; if (pk - eq > dd) dd = pk - eq; }
    results.push({ symbol, plan, trades: n, wr, netPct: +net.toFixed(2), pf: gl > 0 ? +(gw / gl).toFixed(2) : 99, maxDdPct: +dd.toFixed(2) });
  }
  return results;
}

(async () => {
  const nifty2y = await fetchYahoo('^NSEI', '730d', '1h');
  console.log('=== NIFTY 2-YEAR (1h) ===', nifty2y.length, 'bars,', +((nifty2y[nifty2y.length - 1].t - nifty2y[0].t) / 86400000).toFixed(0), 'days');
  for (const r of runNifty2Yr(nifty2y)) console.log(JSON.stringify(r));

  for (const sym of ['BTCUSDT', 'XAUUSDT']) {
    const b15 = await fetchBinance(sym, '15m', 15000); // ~156 days
    const b30 = await fetchBinance(sym, '30m', 8000);  // ~166 days
    console.log(`=== ${sym} ===`, b15.length, '15m bars,', +((b15[b15.length - 1].t - b15[0].t) / 86400000).toFixed(1), 'days');
    for (const r of await runBinanceLong(sym, b15, b30)) console.log(JSON.stringify(r));
  }
})();
