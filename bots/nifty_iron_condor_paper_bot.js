#!/usr/bin/env node
'use strict';

require('dotenv').config();
const path = require('path');
const {
  createDhanClient,
  isDhanConfigured,
  getIstClock,
  getSpotLtp,
  loadJsonState,
  saveJsonState,
  createNotifier,
} = require('../js/futures_bot_runtime.js');

const BOT_NAME = 'NIFTY_IC_PAPER';
const SYM = 'NIFTY';
const LOT_QTY = 65;
const FEE_PER_IC_RS = 180; // 4 legs entry + 4 legs exit brokerage/taxes est
const SHORT_OFFSET_PTS = 250; // ~0.18-0.20 delta OTM
const WING_WIDTH_PTS = 200;   // defined-risk wing
const MIN_DTE = 4;
const MAX_DTE = 11;
const POLL_MS = Number(process.env.IC_POLL_MS || 120000);
const STATE_PATH = path.join(__dirname, 'state_nifty_ic.json');

const notify = createNotifier(BOT_NAME);

function makeDefaultState() {
  return {
    bot: BOT_NAME,
    symbol: SYM,
    pos: null,
    enteredExpiries: [],
    trades: 0,
    wins: 0,
    netRs: 0,
    recentTrades: [],
  };
}

async function pickExpiry(dhan, todayIso) {
  const res = await dhan.getExpiryList({ underlyingScrip: 13, underlyingSeg: 'IDX_I' });
  const exps = (res?.data || res || []).filter((e) => /^\d{4}-\d{2}-\d{2}$/.test(String(e))).sort();
  const todayMs = new Date(`${todayIso}T09:15:00+05:30`).getTime();
  for (const exp of exps) {
    const dte = (new Date(`${exp}T15:30:00+05:30`).getTime() - todayMs) / 86400000;
    if (dte >= MIN_DTE && dte <= MAX_DTE) return exp;
  }
  return null;
}

function getLegPx(ocData, strike, type) {
  const row = ocData?.[String(strike)] || ocData?.[`${strike}.000000`] || ocData?.[Number(strike)];
  const leg = type === 'CE' ? row?.ce : row?.pe;
  if (!leg) return 0;
  return Number(leg.last_price || leg.ltp || 0);
}

async function scanOnce(dhan, st) {
  const clk = getIstClock();
  if (!clk.isOpen) return;

  if (st.pos) {
    const p = st.pos;
    const ocRes = await dhan.getOptionChain({ underlyingScrip: 13, underlyingSeg: 'IDX_I', expiry: p.expiry });
    const oc = ocRes?.data?.oc || ocRes?.oc || {};
    const sCe = getLegPx(oc, p.shortCe, 'CE');
    const lCe = getLegPx(oc, p.longCe, 'CE');
    const sPe = getLegPx(oc, p.shortPe, 'PE');
    const lPe = getLegPx(oc, p.longPe, 'PE');
    if (!(sCe > 0 && lCe > 0 && sPe > 0 && lPe > 0)) return;

    const closeCostPts = +(sCe - lCe + sPe - lPe).toFixed(2);
    const pnlPts = +(p.creditPts - closeCostPts).toFixed(2);
    const netRs = Math.round(pnlPts * LOT_QTY - FEE_PER_IC_RS);

    let reason = null;
    if (pnlPts >= p.creditPts * 0.50) reason = 'TP_50PCT_CREDIT';
    else if (pnlPts <= -p.creditPts * 1.50) reason = 'SL_1.5X_CREDIT';
    else if (p.expiry === clk.dateStr && clk.mins >= 915) reason = 'EXPIRY_EOD_1515';

    if (reason) {
      st.trades += 1;
      if (netRs > 0) st.wins += 1;
      st.netRs += netRs;
      st.recentTrades.push({ expiry: p.expiry, creditPts: p.creditPts, closeCostPts, netRs, reason, at: new Date().toISOString() });
      if (st.recentTrades.length > 30) st.recentTrades.shift();
      st.pos = null;
      const wr = ((st.wins / st.trades) * 100).toFixed(1);
      await notify(
        `${netRs > 0 ? '✅' : '🛑'} [EXIT PAPER] NIFTY Iron Condor (${reason})\n` +
        `Expiry: ${p.expiry} | Credit: ₹${p.creditPts} → Close: ₹${closeCostPts} (${netRs >= 0 ? '+' : ''}₹${netRs})\n` +
        `Stats: ${st.wins}W/${st.trades - st.wins}L (${wr}%) | Net: ${st.netRs >= 0 ? '+' : ''}₹${st.netRs}`
      );
    }
    return;
  }

  // Enter new weekly Iron Condor after 09:25 IST if expiry hasn't been traded yet
  if (clk.mins < 9 * 60 + 25 || clk.mins > 14 * 60 + 30) return;
  const expiry = await pickExpiry(dhan, clk.dateStr);
  if (!expiry || st.enteredExpiries.includes(expiry)) return;

  const spot = await getSpotLtp(dhan, SYM);
  if (!(spot > 0)) return;
  const atm = Math.round(spot / 50) * 50;
  const shortCe = atm + SHORT_OFFSET_PTS;
  const longCe = shortCe + WING_WIDTH_PTS;
  const shortPe = atm - SHORT_OFFSET_PTS;
  const longPe = shortPe - WING_WIDTH_PTS;

  const ocRes = await dhan.getOptionChain({ underlyingScrip: 13, underlyingSeg: 'IDX_I', expiry });
  const oc = ocRes?.data?.oc || ocRes?.oc || {};
  const sCe = getLegPx(oc, shortCe, 'CE');
  const lCe = getLegPx(oc, longCe, 'CE');
  const sPe = getLegPx(oc, shortPe, 'PE');
  const lPe = getLegPx(oc, longPe, 'PE');
  if (!(sCe > 0 && lCe > 0 && sPe > 0 && lPe > 0)) return;

  const creditPts = +(sCe - lCe + sPe - lPe).toFixed(2);
  if (creditPts < 15) return;

  st.enteredExpiries.push(expiry);
  if (st.enteredExpiries.length > 20) st.enteredExpiries.shift();
  st.pos = { expiry, spot, shortCe, longCe, shortPe, longPe, creditPts, entryAt: new Date().toISOString() };
  await notify(
    `🦅 [ENTER PAPER] NIFTY Weekly Iron Condor (${expiry})\n` +
    `Spot: ${spot.toFixed(1)} | CE: -${shortCe}/+${longCe} | PE: -${shortPe}/+${longPe}\n` +
    `Net Credit: ₹${creditPts}/qty (₹${Math.round(creditPts * LOT_QTY)}) | TP: +50% | SL: -1.5x`
  );
}

async function main() {
  if (!isDhanConfigured()) {
    console.error(`[${BOT_NAME}] Dhan not configured.`);
    process.exit(1);
  }
  const dhan = createDhanClient();
  const st = loadJsonState(STATE_PATH, makeDefaultState);
  console.log(`[${BOT_NAME}] Started (PAPER) | Weekly Iron Condor (±${SHORT_OFFSET_PTS}p / ${WING_WIDTH_PTS}p wings)`);
  await notify(`🤖 ${BOT_NAME} STARTED (PAPER)\nNIFTY Weekly Iron Condor (±${SHORT_OFFSET_PTS}p / ${WING_WIDTH_PTS}p wings, 4-11 DTE)`);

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
