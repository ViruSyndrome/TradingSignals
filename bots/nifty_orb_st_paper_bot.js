#!/usr/bin/env node
'use strict';

require('dotenv').config();
const path = require('path');
const {
  createDhanClient,
  isDhanConfigured,
  getIstClock,
  completedBars,
  fetchSymbolBars,
  resolveSwingOption,
  fetchOptionLiveOrEstExit,
  loadJsonState,
  saveJsonState,
  createNotifier,
} = require('../js/futures_bot_runtime.js');

const BOT_NAME = 'NIFTY_ORB_ST';
const SYM = 'NIFTY';
const TF = '5m';
const ORB_MINS = 30;
const LOT_QTY = 65;
const OPT_FEE_PTS = 1.5;
const POLL_MS = Number(process.env.ORB_ST_POLL_MS || 61000);
const STATE_PATH = path.join(__dirname, 'state_nifty_orb_st.json');

const notify = createNotifier(BOT_NAME);

function makeDefaultState() {
  return {
    bot: BOT_NAME,
    symbol: SYM,
    tf: TF,
    pos: null,
    lastDay: '',
    dayTrades: 0,
    lastProcessedTs: 0,
    lastClosePx: 0,
    trades: 0,
    wins: 0,
    netOptRs: 0,
    recentTrades: [],
  };
}

function calcST(bars, period = 10, mult = 3) {
  const out = new Array(bars.length).fill(null);
  let atr = null, trSum = 0, up = 0, dn = 0, trend = 1;
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i], p = bars[i - 1];
    const tr = Math.max(b.h - b.l, Math.abs(b.h - p.c), Math.abs(b.l - p.c));
    if (i < period) { trSum += tr; continue; }
    atr = i === period ? (trSum + tr) / period : (atr * (period - 1) + tr) / period;
    const hl2 = (b.h + b.l) / 2;
    const bUp = hl2 + mult * atr;
    const bDn = hl2 - mult * atr;
    up = (i === period || bUp < up || p.c > up) ? bUp : up;
    dn = (i === period || bDn > dn || p.c < dn) ? bDn : dn;
    if (trend === 1 && b.c < dn) trend = -1;
    else if (trend === -1 && b.c > up) trend = 1;
    out[i] = { trend, st: trend === 1 ? dn : up };
  }
  return out;
}

function istMeta(ts) {
  const d = new Date(ts);
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d);
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(d);
  const mins = Number(parts.find((p) => p.type === 'hour').value) * 60 + Number(parts.find((p) => p.type === 'minute').value);
  return { day, mins };
}

async function closePos(dhan, st, exitIdx, reason) {
  const p = st.pos;
  if (!p) return;
  let exitOpt = p.entryOpt;
  try {
    exitOpt = await fetchOptionLiveOrEstExit({
      dhan,
      securityId: p.optSecurityId,
      exchangeSegment: 'NSE_FNO',
      live: true,
      entryOpt: p.entryOpt,
      entryIdx: p.entryIdx,
      exitIdx,
      side: p.side,
      delta: p.delta || 0.55,
    });
  } catch {}
  const netOptRs = Math.round(((exitOpt - p.entryOpt) - OPT_FEE_PTS) * LOT_QTY);
  const grossFutPts = p.side === 'LONG' ? (exitIdx - p.entryIdx) : (p.entryIdx - exitIdx);
  const netFutRs = Math.round((grossFutPts - OPT_FEE_PTS) * LOT_QTY);
  st.trades += 1;
  if (netOptRs > 0) st.wins += 1;
  st.netOptRs += netOptRs;
  st.netFutRs = (st.netFutRs || 0) + netFutRs;
  st.recentTrades.push({ day: p.day, side: p.side, entryIdx: p.entryIdx, exitIdx, entryOpt: p.entryOpt, exitOpt, netOptRs, netFutRs, reason });
  if (st.recentTrades.length > 30) st.recentTrades.shift();
  st.pos = null;
  const wr = ((st.wins / st.trades) * 100).toFixed(1);
  await notify(
    `${netOptRs > 0 ? '✅' : '🛑'} [EXIT PAPER] NIFTY 5m ORB+ST ${p.side} (${reason})\n` +
    `Spot: ${p.entryIdx.toFixed(1)} → ${exitIdx.toFixed(1)} (${netFutRs >= 0 ? '+' : ''}₹${netFutRs}) | Opt ${p.optLabel}: ₹${p.entryOpt} → ₹${exitOpt} (${netOptRs >= 0 ? '+' : ''}₹${netOptRs})\n` +
    `Stats: ${st.wins}W/${st.trades - st.wins}L (${wr}%) | Cum Opt: ₹${st.netOptRs} | Fut: ₹${st.netFutRs}`
  );
}

async function scanOnce(dhan, st) {
  const clk = getIstClock();
  if (!clk.isOpen) return;

  if (st.lastDay !== clk.dateStr) {
    st.lastDay = clk.dateStr;
    st.dayTrades = 0;
  }

  const bars = completedBars(await fetchSymbolBars(dhan, SYM, TF, 5), TF);
  if (bars.length < 40) return;

  const stArr = calcST(bars, 10, 3);
  const todayBars = bars.filter((b) => istMeta(b.t).day === clk.dateStr);
  const orbBars = todayBars.filter((b) => {
    const m = istMeta(b.t).mins;
    return m >= 555 && m < 555 + ORB_MINS;
  });
  if (orbBars.length < 4) return;

  const orbH = Math.max(...orbBars.map((b) => b.h));
  const orbL = Math.min(...orbBars.map((b) => b.l));
  const orbW = orbH - orbL;

  const startIdx = st.lastProcessedTs > 0
    ? bars.findIndex((b) => b.t > st.lastProcessedTs)
    : bars.length - 1;
  if (startIdx < 0) return;

  for (let i = Math.max(20, startIdx); i < bars.length; i++) {
    const b = bars[i];
    st.lastProcessedTs = b.t;
    st.lastClosePx = b.c;
    const { day, mins } = istMeta(b.t);
    if (day !== clk.dateStr || mins < 555 + ORB_MINS) continue;
    const sig = stArr[i];
    if (!sig) continue;

    if (st.pos) {
      const p = st.pos;
      if ((p.side === 'LONG' && b.l <= p.slIdx) || (p.side === 'SHORT' && b.h >= p.slIdx)) {
        await closePos(dhan, st, p.slIdx, 'ORB_SL');
        continue;
      }
      if ((p.side === 'LONG' && sig.trend === -1) || (p.side === 'SHORT' && sig.trend === 1)) {
        await closePos(dhan, st, b.c, 'ST_FLIP');
        continue;
      }
      if (mins >= 915) {
        await closePos(dhan, st, b.c, 'EOD_1515');
      }
      continue;
    }

    if (st.dayTrades >= 1 || mins > 750 || orbW < 25 || orbW > 140) continue;

    let side = null;
    let slIdx = 0;
    if (b.c > orbH && sig.trend === 1) {
      side = 'LONG';
      slIdx = Math.max(orbL, +(b.c - 60).toFixed(2));
    } else if (b.c < orbL && sig.trend === -1) {
      side = 'SHORT';
      slIdx = Math.min(orbH, +(b.c + 60).toFixed(2));
    }
    if (side) {
      const opt = await resolveSwingOption({ dhan, instrumentId: SYM, side, spot: b.c, minDteDays: 7, maxDteDays: 14, strikeMode: 'atm' });
      st.dayTrades += 1;
      st.pos = {
        day: clk.dateStr,
        side,
        entryIdx: b.c,
        slIdx,
        optLabel: opt.label,
        optSecurityId: opt.securityId,
        entryOpt: opt.premium,
        delta: opt.delta || 0.55,
      };
      await notify(
        `🟢 [ENTER PAPER] NIFTY 5m ORB(30m)+ST ${side}\n` +
        `Spot: ${b.c.toFixed(1)} | SL: ${slIdx} | ORB: ${orbL.toFixed(1)}–${orbH.toFixed(1)}\n` +
        `Opt: ${opt.label} @ ₹${opt.premium}`
      );
    }
  }
}

async function main() {
  if (!isDhanConfigured()) {
    console.error(`[${BOT_NAME}] Dhan not configured.`);
    process.exit(1);
  }
  const dhan = createDhanClient();
  const st = loadJsonState(STATE_PATH, makeDefaultState);
  console.log(`[${BOT_NAME}] Started (PAPER) | NIFTY 5m ORB(30m) + ST(10,3) | Intraday EOD 15:15`);
  await notify(`🤖 ${BOT_NAME} STARTED (PAPER)\nNIFTY 5m ORB(30m) + ST(10,3) | 7-14 DTE ATM | Intraday EOD 15:15`);

  const loop = async () => {
    try {
      await scanOnce(dhan, st);
      saveJsonState(STATE_PATH, st);
    } catch (e) {
      console.error(`[${BOT_NAME}] Poll error:`, e.message);
    }
  };
  await loop();
  setInterval(loop, POLL_MS);
}

if (require.main === module) main();
