'use strict';

/**
 * sweetspot_nifty_paper_bot.js — 5m NIFTY Intraday SWEETSPOT Paper Bot
 *
 * Strategy (validated PF 2.02 after ₹200/trade friction on 83d NIFTY 5m):
 *   - Entry (09:20–10:30 & 13:30–14:45 IST, skips 10:30–13:30 chop):
 *       Fresh SuperTrend(10,3) flip (<= 4 bars) + EMA 30 Slope aligned +
 *       0.5–1.8x ATR clean gap + prev bar close outside EMA 30.
 *   - Exit: 5m First Red Bar Mode C (+1x Opt BE, +2x+ Spot Trail 1x behind,
 *           Option B 5m close SL, 15:20 IST intraday EOD squareoff).
 *   - Paper-only (logs real ATM NIFTY option entry/exit & ₹200/lot friction).
 */

require('dotenv').config();
const path = require('path');
const RedBarTrend = require('../archive/nov6-close/js/redbar_trend.js');
const { computeRelativeGrid, targetLevelForPos, optionBSlLevel, evaluateManualRedBarStep } = require('./manual_redbar_manager_bot.js');
const {
  createNotifier,
  loadJsonState,
  saveJsonState,
  completedBars,
  fetchSymbolBars,
  getIstClock,
  getSpotLtp,
  resolveSwingOption,
  fetchOptionLiveOrEstExit,
  createDhanClient,
  isDhanConfigured,
} = require('../js/futures_bot_runtime.js');

const BOT_NAME = 'SWEETSPOT_NIFTY_PAPER';
const STATE_PATH = path.join(__dirname, 'state_sweetspot_nifty_paper.json');
const POLL_MS = Math.max(15000, Number(process.env.SWEETSPOT_POLL_MS || 59000));
const LOTS = Math.max(1, Number(process.env.SWEETSPOT_LOTS || 1));
const LOT_QTY = 65;
const FRICTION_RS_PER_LOT = 200;
const ONCE = process.argv.includes('--once');
const OFFLINE = process.argv.includes('--offline');
const rawNotify = createNotifier(BOT_NAME);
const notify = async (msg) => (OFFLINE ? null : rawNotify(msg));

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
    lastFlipIdxTs: 0,
    lastFlipDir: null,
    legEntered: false,
    trades: 0,
    wins: 0,
    netRs: 0,
    closedTrades: [],
    lastPollIso: '',
  };
}

async function pollOnce(dhan, state) {
  const clk = getIstClock();
  state.lastPollIso = new Date().toISOString();
  if (!clk.isOpen) return;

  const bars5 = completedBars(await fetchSymbolBars(dhan, 'NIFTY', '5m', 5), '5m');
  if (bars5.length < 40) return;

  const fr = RedBarTrend.firstRedBarOfSession(bars5, clk.dateStr, { dayMode: 'ist', barMs: 5 * 60000 });
  const ema30 = calcEma(bars5.map((b) => b.c), 30);
  const atr14 = calcAtr(bars5, 14);
  const st = calcSupertrend(bars5, 10, 3);
  const i = bars5.length - 1;
  const b = bars5[i], prevB = bars5[i - 1];
  const s = st[i], prevS = st[i - 1];
  const e30 = ema30[i], ePrev = ema30[i - 3], a14 = atr14[i];
  if (!s || !prevS || e30 == null || ePrev == null || a14 == null) return;

  let spot = 0;
  try { spot = await getSpotLtp(dhan, 'NIFTY'); } catch (_) {}
  if (!(spot > 0)) spot = b.c;

  // Track flip timestamp cleanly across bars
  if (state.lastFlipDir == null || s.dir !== state.lastFlipDir) {
    state.lastFlipDir = s.dir;
    state.lastFlipIdxTs = b.t;
    state.legEntered = false;
  }

  // Manage open paper position
  if (state.pos && fr) {
    const p = state.pos;
    const estOpt = await fetchOptionLiveOrEstExit({
      dhan,
      securityId: p.opt?.securityId,
      live: Boolean(p.opt?.live),
      side: p.side,
      entryIdx: p.entrySpot,
      entryOpt: p.entryOpt,
      exitIdx: spot,
      delta: p.opt?.delta || 0.70,
      entryTs: p.entryTs || Date.now(),
      exitTs: Date.now(),
      offline: false,
    });
    const optLtp = Number(estOpt > 0 ? estOpt : p.entryOpt);
    const { actions } = evaluateManualRedBarStep(p, {
      spot,
      optLtp,
      fr,
      lastClosed5m: b,
      istMins: clk.mins,
    });
    for (const act of actions) {
      if (act.type === 'FULL_EXIT') {
        const netRs = Math.round((optLtp - p.entryOpt) * LOTS * LOT_QTY - FRICTION_RS_PER_LOT * LOTS);
        const grossFutPts = p.side === 'LONG' ? (spot - p.entrySpot) : (p.entrySpot - spot);
        const netFutRs = Math.round(grossFutPts * LOTS * LOT_QTY - FRICTION_RS_PER_LOT * LOTS);
        state.trades += 1;
        if (netRs > 0) state.wins += 1;
        state.netRs += netRs;
        state.netFutRs = (state.netFutRs || 0) + netFutRs;
        state.closedTrades.push({
          side: p.side,
          opt: p.opt?.label || 'ITM2',
          entryOpt: p.entryOpt,
          exitOpt: optLtp,
          entrySpot: p.entrySpot,
          exitSpot: spot,
          netRs,
          netFutRs,
          reason: act.reason,
          maxStep: p.maxStep,
          entryAt: p.adoptedAt,
          exitAt: new Date().toISOString(),
        });
        if (state.closedTrades.length > 100) state.closedTrades = state.closedTrades.slice(-100);
        console.log(`[${BOT_NAME}] EXIT ${p.side} (${act.reason}) | Opt ₹${p.entryOpt}→₹${optLtp} (₹${netRs}) | Fut ₹${netFutRs}`);
        await notify(`🏁 [PAPER] NIFTY ${p.side} (${act.reason}) | Opt ₹${p.entryOpt}→₹${optLtp} (${netRs >= 0 ? '+' : ''}₹${netRs}) | Fut ${netFutRs >= 0 ? '+' : ''}₹${netFutRs}`);
        state.pos = null;
        break;
      }
    }
    return;
  }

  if (state.pos || !fr || b.t <= state.lastProcessedTs) return;
  state.lastProcessedTs = b.t;

  // Entry window: 09:20–10:30 or 13:30–14:45 IST (skip 10:30–13:30 chop)
  if (clk.mins < 560 || clk.mins > 885 || (clk.mins >= 630 && clk.mins < 810)) return;
  if (state.legEntered) return;

  const barsSinceFlip = Math.round((b.t - state.lastFlipIdxTs) / (5 * 60000));
  if (barsSinceFlip > 4) return;

  const distAtr = Math.abs(b.c - e30) / a14;
  const slope = e30 - ePrev;
  const okLong = s.dir === 1 && b.l > e30 && slope > a14 * 0.12 && prevB.c > ema30[i - 1] && distAtr >= 0.5 && distAtr <= 1.8;
  const okShort = s.dir === -1 && b.h < e30 && slope < -a14 * 0.12 && prevB.c < ema30[i - 1] && distAtr >= 0.5 && distAtr <= 1.8;
  if (!okLong && !okShort) return;

  const side = okLong ? 'LONG' : 'SHORT';
  const opt = await resolveSwingOption({
    dhan,
    symbol: 'NIFTY',
    side,
    spot,
    minDteDays: 15,
    maxDteDays: 25,
    strikeMode: 'itm2',
  });
  const entryOpt = Number(opt?.ltp || 250);
  const g = computeRelativeGrid(fr, side, spot);
  state.pos = {
    sym: 'NIFTY',
    side,
    lots: LOTS,
    initialLots: LOTS,
    qty: LOTS * LOT_QTY,
    productType: 'INTRADAY',
    opt,
    entryOpt,
    entrySpot: spot,
    ...g,
    frHigh: fr.high,
    frLow: fr.low,
    startStep: 0,
    maxStep: 0,
    beArmed: false,
    tp1Done: false,
    tp2Done: false,
    spotFloor: null,
    lastSlBarTs: b.t,
    adoptedAt: new Date().toISOString(),
  };
  state.legEntered = true;
  console.log(`[${BOT_NAME}] ENTER ${side} ${opt?.label || 'ATM'} @ ₹${entryOpt} | Spot ${spot} | +1x ${targetLevelForPos(state.pos, fr, 1)} | SL ${optionBSlLevel(state.pos, fr)}`);
  await notify(`🟢 [PAPER] NIFTY ${side} ${opt?.label || 'ATM'} @ ₹${entryOpt} (Spot ${spot})`);
}

async function main() {
  const state = loadJsonState(STATE_PATH, makeDefaultState);
  if (OFFLINE) {
    console.log(`[${BOT_NAME}] Offline ready (LOTS=${LOTS}, POLL_MS=${POLL_MS})`);
    return;
  }
  if (!isDhanConfigured()) {
    console.error(`[${BOT_NAME}] Dhan credentials missing — exiting.`);
    process.exit(1);
  }
  const dhan = createDhanClient();
  console.log(`[${BOT_NAME}] Online (PAPER ONLY) | 5m SWEETSPOT (PF 2.02) | Poll=${POLL_MS}ms`);
  const tick = async () => {
    try {
      await pollOnce(dhan, state);
      saveJsonState(STATE_PATH, state);
    } catch (e) {
      console.error(`[${BOT_NAME}] Poll error:`, e.message);
    }
  };
  await tick();
  if (!ONCE) setInterval(tick, POLL_MS);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`[${BOT_NAME}] Fatal:`, e);
    process.exit(1);
  });
}

module.exports = { calcEma, calcAtr, calcSupertrend };
