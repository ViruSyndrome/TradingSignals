'use strict';

/**
 * backtest_st_ema30_redbar.js
 * Backtests the user's TrendRunner / TradingView discretionary playbook:
 *   - 5m SuperTrend(10, 3) direction
 *   - EMA 30 Clean-Gap entry (low > ema30 for LONG; high < ema30 for SHORT)
 *     near flip OR cleanly leaving the Wait-Zone (between EMA 30 & SuperTrend)
 *   - Exact manual_binance_redbar_manager_bot.js exits:
 *       30m First Red Bar (16:00-17:00 ET mark reset) + relative grid + Option B 5m SL + Mode C 1x/2x/3x
 */

const RedBarTrend = require('../archive/nov6-close/js/redbar_trend.js');
const {
  computeRelativeGrid,
  evaluateBinanceRedBarStep,
} = require('../bots/manual_binance_redbar_manager_bot.js');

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
    const r = await fetch(url);
    const raw = await r.json();
    if (!Array.isArray(raw) || raw.length === 0) break;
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
      let sum = 0;
      for (let j = i - period + 1; j <= i; j++) sum += values[j];
      ema = sum / period;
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
      let sum = 0;
      for (let j = 0; j <= i; j++) sum += trs[j];
      rma = sum / period;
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
  let upper = 0;
  let lower = 0;
  let dir = 1;
  for (let i = 0; i < bars.length; i++) {
    if (atr[i] == null) continue;
    const hl2 = (bars[i].h + bars[i].l) / 2;
    const basicUpper = hl2 + mult * atr[i];
    const basicLower = hl2 - mult * atr[i];
    if (i === period - 1 || out[i - 1] == null) {
      upper = basicUpper;
      lower = basicLower;
      dir = bars[i].c >= hl2 ? 1 : -1;
    } else {
      upper = (basicUpper < upper || bars[i - 1].c > upper) ? basicUpper : upper;
      lower = (basicLower > lower || bars[i - 1].c < lower) ? basicLower : lower;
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
  if (!fr) {
    const prevNyDay = RedBarTrend.dayKey(ts - 86400000, 'ny');
    fr = RedBarTrend.firstRedBarOfSession(closed30, prevNyDay, { ...RED_CFG, asOfTs: ts });
  }
  return fr;
}

async function runSymbol(symbol) {
  const bars5 = await fetchKlinesPaginated(symbol, '5m', 4000); // ~14 days
  const bars30 = await fetchKlinesPaginated(symbol, '30m', 900); // ~18 days
  const closes = bars5.map((b) => b.c);
  const ema30 = calcEma(closes, 30);
  const st = calcSupertrend(bars5, 10, 3);

  let pos = null;
  let flipIdx = -999;
  let prevDir = null;
  let inWaitZone = false;
  let tradedThisLeg = false;
  const trades = [];

  for (let i = 35; i < bars5.length - 1; i++) {
    const b = bars5[i];
    const e30 = ema30[i];
    const s = st[i];
    if (e30 == null || !s) continue;

    if (prevDir !== null && s.dir !== prevDir) {
      flipIdx = i;
      inWaitZone = false;
      tradedThisLeg = false;
    }
    prevDir = s.dir;

    const fr = get30mRedBarAt(bars30, b.t + 5 * 60000);
    if (!fr) continue;

    if (pos) {
      // Simulate intrabar/close checks using bar high/low/close
      const checkPx = pos.side === 'LONG' ? b.h : b.l;
      evaluateBinanceRedBarStep(pos, { price: checkPx, fr, lastClosed5m: null, minQty: 0.001, stepSize: 0.001 });
      const res = evaluateBinanceRedBarStep(pos, { price: b.c, fr, lastClosed5m: b, minQty: 0.001, stepSize: 0.001 });
      for (const act of res.actions) {
        if (act.type === 'PARTIAL_CLOSE') {
          const pnlPct = pos.side === 'LONG' ? (b.c - pos.entryPrice) / pos.entryPrice : (pos.entryPrice - b.c) / pos.entryPrice;
          pos.realizedPct += 0.5 * (pnlPct - 0.0009); // ~0.09% round-trip taker fee
          pos.remFrac = 0.5;
        } else if (act.type === 'FULL_EXIT') {
          const pnlPct = pos.side === 'LONG' ? (b.c - pos.entryPrice) / pos.entryPrice : (pos.entryPrice - b.c) / pos.entryPrice;
          const totalPct = pos.realizedPct + pos.remFrac * (pnlPct - 0.0009);
          trades.push({ side: pos.side, reason: act.reason, pct: totalPct * 100, maxStep: pos.maxStep });
          pos = null;
        }
      }
      continue;
    }

    // Track Wait-Zone (between EMA 30 and SuperTrend)
    const cleanLongGap = s.dir === 1 && b.l > e30;
    const cleanShortGap = s.dir === -1 && b.h < e30;
    const betweenLong = s.dir === 1 && b.l <= e30;
    const betweenShort = s.dir === -1 && b.h >= e30;

    if (betweenLong || betweenShort) {
      inWaitZone = true;
      tradedThisLeg = false;
      continue;
    }

    const nearFlip = (i - flipIdx) <= 4;
    const canEnterLong = cleanLongGap && !tradedThisLeg && (nearFlip || inWaitZone);
    const canEnterShort = cleanShortGap && !tradedThisLeg && (nearFlip || inWaitZone);

    if (canEnterLong || canEnterShort) {
      const side = canEnterLong ? 'LONG' : 'SHORT';
      const entryPrice = b.c;
      const g = computeRelativeGrid(fr, side, entryPrice);
      pos = {
        side,
        qty: 1,
        entryPrice,
        ...g,
        startStep: 0,
        maxStep: 0,
        beArmed: false,
        tp2Done: false,
        trailFloor: null,
        lastSlBarTs: b.t,
        realizedPct: 0,
        remFrac: 1,
      };
      inWaitZone = false;
      tradedThisLeg = true;
    }
  }

  const n = trades.length;
  const wins = trades.filter((t) => t.pct > 0).length;
  const grossWin = trades.filter((t) => t.pct > 0).reduce((s, t) => s + t.pct, 0);
  const grossLoss = Math.abs(trades.filter((t) => t.pct < 0).reduce((s, t) => s + t.pct, 0));
  const netPct = trades.reduce((s, t) => s + t.pct, 0);
  let eq = 0;
  let peak = 0;
  let maxDd = 0;
  for (const t of trades) {
    eq += t.pct;
    if (eq > peak) peak = eq;
    if (peak - eq > maxDd) maxDd = peak - eq;
  }
  const byReason = {};
  for (const t of trades) byReason[t.reason] = (byReason[t.reason] || 0) + 1;
  return {
    symbol,
    days: +((bars5[bars5.length - 1].t - bars5[0].t) / 86400000).toFixed(1),
    trades: n,
    winRate: n ? +((wins / n) * 100).toFixed(1) : 0,
    netUnleveredPct: +netPct.toFixed(2),
    netUsdOn500: +(netPct / 100 * 500).toFixed(2),
    profitFactor: grossLoss > 0 ? +(grossWin / grossLoss).toFixed(2) : grossWin > 0 ? 99 : 0,
    maxDdPct: +maxDd.toFixed(2),
    byReason,
  };
}

(async () => {
  for (const sym of ['BTCUSDT', 'XAUUSDT', 'CLUSDT', 'NATGASUSDT']) {
    const res = await runSymbol(sym);
    console.log(JSON.stringify(res));
  }
})();
