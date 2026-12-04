'use strict';

/**
 * xau_1h_st_paper_bot.js — XAUUSDT 1h ST(10,3) + EMA 30 Slope + Vol-Band Paper Bot
 * Validated on 358d XAUUSDT 1h: 116 trades, 48.3% WR, +41.45% unlevered, PF 1.84, MaxDD 11.18%.
 * Paper-only (0.09% RT fee simulated), Telegram alerts enabled.
 */

require('dotenv').config();
const path = require('path');
const { createNotifier, loadJsonState, saveJsonState, completedBars } = require('../js/futures_bot_runtime.js');

const BOT_NAME = 'XAU_1H_ST_PAPER';
const SYMBOL = 'XAUUSDT';
const STATE_PATH = path.join(__dirname, 'state_xau_1h_st_paper.json');
const POLL_MS = Math.max(30000, Number(process.env.XAU_1H_POLL_MS || 63000));
const FEE_PCT = 0.09;
const ONCE = process.argv.includes('--once');
const OFFLINE = process.argv.includes('--offline');
const notify = createNotifier(BOT_NAME);

async function fetchKlines1h(limit = 200) {
  const url = `https://fapi.binance.com/fapi/v1/klines?symbol=${SYMBOL}&interval=1h&limit=${limit}`;
  const raw = await (await fetch(url)).json();
  if (!Array.isArray(raw)) throw new Error('Bad Binance klines response');
  return raw.map((k) => ({ t: +k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] }));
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

function calcSupertrend(bars, period = 10, mult = 3) {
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

function makeDefaultState() {
  return {
    bot: BOT_NAME,
    pos: null,
    lastProcessedTs: 0,
    lastFlipDir: null,
    lastFlipTs: 0,
    trades: 0,
    wins: 0,
    netPct: 0,
    closedTrades: [],
    lastPollIso: '',
  };
}

async function pollOnce(state) {
  state.lastPollIso = new Date().toISOString();
  const bars = completedBars(await fetchKlines1h(200), '1h');
  if (bars.length < 40) return;

  const ema30 = calcEma(bars.map((b) => b.c), 30);
  const atr14 = calcAtr(bars, 14);
  const st = calcSupertrend(bars, 10, 3);
  const i = bars.length - 1;
  const b = bars[i], s = st[i], e30 = ema30[i], ePrev = ema30[i - 3], a = atr14[i];
  if (!s || e30 == null || ePrev == null || a == null || b.t <= state.lastProcessedTs) return;
  state.lastProcessedTs = b.t;

  if (state.lastFlipDir == null || s.dir !== state.lastFlipDir) {
    state.lastFlipDir = s.dir;
    state.lastFlipTs = b.t;
  }

  if (state.pos) {
    const p = state.pos;
    const favPct = (p.side === 'LONG' ? (b.h - p.entry) : (p.entry - b.l)) / p.entry * 100;
    const advPct = (p.side === 'LONG' ? (p.entry - b.l) : (b.h - p.entry)) / p.entry * 100;
    const curPct = (p.side === 'LONG' ? (b.c - p.entry) : (p.entry - b.c)) / p.entry * 100;
    let exitPct = null, reason = null;

    if (advPct >= 2.5 && p.lock == null) {
      exitPct = -2.5 - FEE_PCT;
      reason = 'CAP_SL_2.5PCT';
    } else {
      if (favPct > p.peakPct) p.peakPct = favPct;
      if (favPct >= 1.2 && (p.lock == null || p.lock < 0.4)) p.lock = 0.4;
      if (p.peakPct >= 2.5) {
        const tr = p.peakPct - (2.5 * a / p.entry * 100);
        if (p.lock == null || tr > p.lock) p.lock = tr;
      }
      if (p.lock != null && curPct <= p.lock) {
        exitPct = p.lock - FEE_PCT;
        reason = 'TRAIL_LOCK';
      } else if (s.dir !== (p.side === 'LONG' ? 1 : -1)) {
        exitPct = curPct - FEE_PCT;
        reason = 'ST_FLIP';
      }
    }

    if (exitPct != null) {
      state.trades += 1;
      if (exitPct > 0) state.wins += 1;
      state.netPct = +(state.netPct + exitPct).toFixed(2);
      state.closedTrades.push({ side: p.side, entry: p.entry, exit: b.c, netPct: +exitPct.toFixed(2), reason, at: new Date().toISOString() });
      if (state.closedTrades.length > 100) state.closedTrades = state.closedTrades.slice(-100);
      await notify(`🏁 [PAPER] ${SYMBOL} 1h ${p.side} (${reason}) | ${exitPct >= 0 ? '+' : ''}${exitPct.toFixed(2)}% (1×) | Total: ${state.netPct >= 0 ? '+' : ''}${state.netPct}% (${state.wins}W/${state.trades - state.wins}L)`);
      state.pos = null;
    }
    return;
  }

  const barsSinceFlip = Math.round((b.t - state.lastFlipTs) / 3600000);
  if (barsSinceFlip > 2) return;
  const dist = Math.abs(b.c - e30) / a;
  const slope = e30 - ePrev;
  const okLong = s.dir === 1 && b.l > e30 && dist >= 0.4 && dist <= 1.8 && slope > a * 0.1;
  const okShort = s.dir === -1 && b.h < e30 && dist >= 0.4 && dist <= 1.8 && slope < -a * 0.1;
  if (!okLong && !okShort) return;

  const side = okLong ? 'LONG' : 'SHORT';
  state.pos = { side, entry: b.c, peakPct: 0, lock: null, entryAt: new Date().toISOString() };
  await notify(`🟢 [PAPER] ${SYMBOL} 1h ${side} @ $${b.c} (ST(10,3)+EMA30 Gap ${dist.toFixed(2)}×ATR | Cap SL -2.5%)`);
}

async function main() {
  const state = loadJsonState(STATE_PATH, makeDefaultState);
  if (OFFLINE) {
    console.log(`[${BOT_NAME}] Offline ready (SYMBOL=${SYMBOL}, POLL_MS=${POLL_MS})`);
    return;
  }
  console.log(`[${BOT_NAME}] Online (PAPER ONLY) | ${SYMBOL} 1h | Poll=${POLL_MS}ms`);
  await notify(`🤖 Online (PAPER ONLY) — ${SYMBOL} 1h ST(10,3)+EMA30 (1Y Backtest: +41.45% 1×, PF 1.84)`);
  const tick = async () => {
    try { await pollOnce(state); saveJsonState(STATE_PATH, state); }
    catch (e) { console.error(`[${BOT_NAME}] Poll error:`, e.message); }
  };
  await tick();
  if (!ONCE) setInterval(tick, POLL_MS);
}

if (require.main === module) main().catch((e) => { console.error(`[${BOT_NAME}] Fatal:`, e); process.exit(1); });
