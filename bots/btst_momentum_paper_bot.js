#!/usr/bin/env node
'use strict';

require('dotenv').config();
const path = require('path');
const { calcEMA } = require('../js/ai_renko_supertrend.js');
const {
  createNotifier,
  loadJsonState,
  saveJsonState,
  fetchSymbolBars,
  getIstClock,
  getSpotLtp,
  resolveSwingOption,
  fetchOptionLiveOrEstExit,
  createDhanClient,
  isDhanConfigured,
} = require('../js/futures_bot_runtime.js');

const SYM = String(process.env.BTST_SYMBOL || 'NIFTY').toUpperCase();
const BOT_NAME = process.env.BTST_BOT_NAME || `BTST_${SYM}`;
const STATE_PATH = path.resolve(__dirname, process.env.BTST_STATE_FILE || `state_btst_${SYM.toLowerCase()}.json`);
const ALLOW_SHORT = String(process.env.BTST_ALLOW_SHORT || (SYM === 'NIFTY' ? 'true' : 'false')).toLowerCase() === 'true';
const MULT = Number(process.env.BTST_MULT || (SYM === 'SENSEX' ? 20 : 65));
const LOTS = Math.max(1, Number(process.env.BTST_LOTS || 1));
const MIN_DTE = Number(process.env.BTST_MIN_DTE || 15);
const MAX_DTE = Number(process.env.BTST_MAX_DTE || 25);
const STRIKE_MODE = String(process.env.BTST_STRIKE_MODE || 'itm2').toLowerCase();
const OPT_COST_PTS = SYM === 'SENSEX' ? 12 : 4;
const POLL_MS = Math.max(30000, Number(process.env.BTST_POLL_MS || 65000));

const notify = createNotifier(BOT_NAME);

function makeDefaultState() {
  return {
    bot: BOT_NAME,
    symbol: SYM,
    allowShort: ALLOW_SHORT,
    pos: null,
    lastEntryDay: '',
    trades: 0,
    wins: 0,
    netOptRs: 0,
    netFutRs: 0,
    recentTrades: [],
  };
}

async function scanOnce(dhan, st) {
  const clk = getIstClock();
  if (!clk.isOpen) return;

  // 1. Exit open BTST position at market open (09:15 - 09:25 IST) on a new day
  if (st.pos && st.pos.entryDay !== clk.dateStr && clk.mins >= 9 * 60 + 15) {
    const spot = await getSpotLtp(dhan, SYM);
    if (!(spot > 0)) return;
    const p = st.pos;
    const exitTs = Date.now();
    const exitOpt = await fetchOptionLiveOrEstExit({
      dhan,
      securityId: p.optSecurityId,
      live: Boolean(p.optLive),
      side: p.side,
      entryIdx: p.entryIdx,
      entryOpt: p.entryOpt,
      exitIdx: spot,
      delta: p.delta || 0.70,
      entryTs: p.entryTs,
      exitTs,
      offline: false,
    });
    const grossIdx = p.side === 'LONG' ? (spot - p.entryIdx) : (p.entryIdx - spot);
    const netFutRs = Math.round((grossIdx - OPT_COST_PTS) * MULT * LOTS);
    const netOptPts = +(exitOpt - p.entryOpt - OPT_COST_PTS).toFixed(2);
    const netOptRs = Math.round(netOptPts * MULT * LOTS);
    st.trades += 1;
    if (netOptRs > 0) st.wins += 1;
    st.netOptRs = Math.round((st.netOptRs || 0) + netOptRs);
    st.netFutRs = Math.round((st.netFutRs || 0) + netFutRs);
    st.recentTrades.push({
      side: p.side,
      optLabel: p.optLabel,
      entryIdx: p.entryIdx,
      exitIdx: spot,
      entryOpt: p.entryOpt,
      exitOpt,
      netOptRs,
      netFutRs,
      entryDay: p.entryDay,
      exitDay: clk.dateStr,
    });
    if (st.recentTrades.length > 30) st.recentTrades.shift();
    st.pos = null;
    const wr = ((st.wins / st.trades) * 100).toFixed(1);
    await notify(
      `${netOptRs > 0 ? '✅' : '🛑'} [PAPER EXIT BTST] ${SYM} ${p.side} (${p.optLabel})\n` +
      `Idx: ${p.entryIdx} → ${spot} | Opt: ₹${p.entryOpt} → ₹${exitOpt}\n` +
      `Net Opt: ${netOptRs >= 0 ? '+' : ''}₹${netOptRs} | Fut: ${netFutRs >= 0 ? '+' : ''}₹${netFutRs}\n` +
      `Stats: ${st.wins}W/${st.trades - st.wins}L (${wr}%) | Cum Opt: ₹${st.netOptRs} | Fut: ₹${st.netFutRs}`
    );
    return;
  }

  // 2. Entry window: 15:20 - 15:29 IST
  if (st.pos || st.lastEntryDay === clk.dateStr) return;
  if (clk.mins < 15 * 60 + 20 || clk.mins > 15 * 60 + 29) return;

  const bars = await fetchSymbolBars(dhan, SYM, '15m', 15);
  if (!bars || bars.length < 30) return;

  const todayBars = bars.filter((b) => {
    const d = new Date(b.t + 330 * 60000).toISOString().slice(0, 10);
    return d === clk.dateStr;
  });
  if (!todayBars.length) return;

  const dayOpen = todayBars[0].o;
  const spot = (await getSpotLtp(dhan, SYM)) || todayBars[todayBars.length - 1].c;
  const ema20Arr = calcEMA(bars.map((b) => b.c), 20);
  const ema20 = ema20Arr[ema20Arr.length - 1];
  if (!(spot > 0) || !(ema20 > 0)) return;

  let side = null;
  if (spot > dayOpen && spot > ema20) side = 'LONG';
  else if (ALLOW_SHORT && spot < dayOpen && spot < ema20) side = 'SHORT';
  st.lastEntryDay = clk.dateStr;
  if (!side) {
    console.log(`[${BOT_NAME}] ${clk.dateStr} 15:20+ Flat (Spot ${spot}, Open ${dayOpen}, EMA20 ${ema20.toFixed(1)})`);
    return;
  }

  const opt = await resolveSwingOption({
    dhan,
    symbol: SYM,
    side,
    spot,
    minDteDays: MIN_DTE,
    maxDteDays: MAX_DTE,
    strikeMode: STRIKE_MODE,
  });
  const entryOpt = Number(opt?.ltp || 250);
  st.pos = {
    side,
    entryIdx: spot,
    entryTs: Date.now(),
    entryDay: clk.dateStr,
    optLabel: opt?.label || `${Math.round(spot)} ${side === 'LONG' ? 'CE' : 'PE'}`,
    optSecurityId: opt?.securityId || null,
    optLive: Boolean(opt?.live),
    entryOpt,
    delta: opt?.delta || 0.70,
  };
  await notify(
    `🌙 [PAPER ENTER BTST] ${SYM} ${side} (${st.pos.optLabel} @ ₹${entryOpt})\n` +
    `Spot: ${spot} | DayOpen: ${dayOpen} | EMA20: ${ema20.toFixed(1)} | Exit: 09:15 IST`
  );
}

async function main() {
  const st = loadJsonState(STATE_PATH, makeDefaultState);
  const dhan = isDhanConfigured() ? createDhanClient() : null;
  console.log(`[${BOT_NAME}] Online (PAPER) | ${SYM} BTST (${ALLOW_SHORT ? '2-Sided' : 'Long-Only'}) | ${MIN_DTE}-${MAX_DTE} DTE ${STRIKE_MODE.toUpperCase()}`);
  const tick = async () => {
    try {
      await scanOnce(dhan, st);
      saveJsonState(STATE_PATH, st);
    } catch (e) {
      console.error(`[${BOT_NAME}] Poll error:`, e.message);
    }
  };
  await tick();
  setInterval(tick, POLL_MS);
}

if (require.main === module) main();
