'use strict';

/**
 * binance_4h_airenko_paper_bot.js — BTCUSDT, XAUUSDT, ETHUSDT 4h AI Renko (14,6) Mode B Paper Bot
 * Validated on 1Y Binance 4h:
 *   BTCUSDT: 90.9% WR, +25.05% (PF 8.19, MaxDD 3.48%)
 *   XAUUSDT: 87.5% WR, +29.56% (PF 5.08, MaxDD 4.27%)
 *   ETHUSDT: 84.6% WR, +29.05% (PF 2.17, MaxDD 23.60%)
 * Paper-only (0.09% RT fee simulated), Telegram alerts enabled.
 */

require('dotenv').config();
const path = require('path');
const { calculateAIRenkoSupertrend } = require('../js/ai_renko_supertrend.js');
const { createNotifier, loadJsonState, saveJsonState, completedBars } = require('../js/futures_bot_runtime.js');

const BOT_NAME = 'BINANCE_4H_AIRENKO_PAPER';
const SYMBOLS = String(process.env.BINANCE_4H_SYMBOLS || 'BTCUSDT,XAUUSDT,ETHUSDT').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
const STATE_PATH = path.join(__dirname, 'state_binance_4h_airenko_paper.json');
const POLL_MS = Math.max(30000, Number(process.env.BINANCE_4H_POLL_MS || 71000));
const FEE_PCT = 0.09;
const ONCE = process.argv.includes('--once');
const OFFLINE = process.argv.includes('--offline');
const notify = createNotifier(BOT_NAME);

async function fetchKlines4h(symbol, limit = 250) {
  const url = `https://fapi.binance.com/fapi/v1/klines?symbol=${symbol}&interval=4h&limit=${limit}`;
  const raw = await (await fetch(url)).json();
  if (!Array.isArray(raw)) throw new Error(`Bad Binance 4h klines for ${symbol}`);
  return raw.map((k) => ({ t: +k[0], time: +k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], open: +k[1], high: +k[2], low: +k[3], close: +k[4] }));
}

function makeDefaultState() {
  const bySymbol = {};
  for (const s of SYMBOLS) bySymbol[s] = { pos: null, lastProcessedTs: 0, lastTrend: null, trades: 0, wins: 0, netPct: 0, closedTrades: [] };
  return { bot: BOT_NAME, bySymbol, lastPollIso: '' };
}

async function pollOnce(state) {
  state.lastPollIso = new Date().toISOString();
  for (const sym of SYMBOLS) {
    if (!state.bySymbol[sym]) state.bySymbol[sym] = { pos: null, lastProcessedTs: 0, lastTrend: null, trades: 0, wins: 0, netPct: 0, closedTrades: [] };
    const stState = state.bySymbol[sym];
    const bars = completedBars(await fetchKlines4h(sym, 250), 4 * 3600000);
    if (bars.length < 40) continue;
    const stArr = calculateAIRenkoSupertrend(bars, { atrLength: 14, baseFactor: 6, autoBrickSize: false, brickPct: 0.005 });
    const b = bars[bars.length - 1], st = stArr[stArr.length - 1];
    if (!st || b.t <= stState.lastProcessedTs) continue;
    stState.lastProcessedTs = b.t;

    const flipped = stState.lastTrend != null && st.trend !== stState.lastTrend;
    stState.lastTrend = st.trend;

    if (stState.pos) {
      const p = stState.pos;
      const favPct = (p.side === 'LONG' ? (b.h - p.entry) : (p.entry - b.l)) / p.entry * 100;
      const curPct = (p.side === 'LONG' ? (b.c - p.entry) : (p.entry - b.c)) / p.entry * 100;
      if (favPct >= 1.5) p.lock = 0.5;
      let exitPct = null, reason = null;
      if (p.lock != null && curPct <= p.lock) { exitPct = p.lock - FEE_PCT; reason = 'MODE_B_LOCK'; }
      else if (flipped) { exitPct = curPct - FEE_PCT; reason = 'ST_FLIP'; }
      if (exitPct != null) {
        stState.trades += 1;
        if (exitPct > 0) stState.wins += 1;
        stState.netPct = +(stState.netPct + exitPct).toFixed(2);
        stState.closedTrades.push({ side: p.side, entry: p.entry, exit: b.c, netPct: +exitPct.toFixed(2), reason, at: new Date().toISOString() });
        if (stState.closedTrades.length > 50) stState.closedTrades = stState.closedTrades.slice(-50);
        await notify(`🏁 [PAPER] ${sym} 4h ${p.side} (${reason}) | ${exitPct >= 0 ? '+' : ''}${exitPct.toFixed(2)}% (1×) | Total: ${stState.netPct >= 0 ? '+' : ''}${stState.netPct}% (${stState.wins}W/${stState.trades - stState.wins}L)`);
        stState.pos = null;
      }
    }

    if (!stState.pos && flipped) {
      const side = st.trend === 1 ? 'LONG' : 'SHORT';
      stState.pos = { side, entry: b.c, lock: null, entryAt: new Date().toISOString() };
      await notify(`🟢 [PAPER] ${sym} 4h ${side} @ $${b.c} [AI Renko (14,6) Mode B: +1.5%→+0.5% lock]`);
    }
  }
}

async function main() {
  const state = loadJsonState(STATE_PATH, makeDefaultState);
  if (OFFLINE) {
    console.log(`[${BOT_NAME}] Offline ready (SYMBOLS=${SYMBOLS.join(',')}, POLL_MS=${POLL_MS})`);
    return;
  }
  console.log(`[${BOT_NAME}] Online (PAPER ONLY) | ${SYMBOLS.join(',')} 4h | Poll=${POLL_MS}ms`);
  await notify(`🤖 Online (PAPER ONLY) — ${SYMBOLS.join(', ')} 4h AI Renko (14,6) Mode B (+1.5%→+0.5%)`);
  const tick = async () => {
    try { await pollOnce(state); saveJsonState(STATE_PATH, state); }
    catch (e) { console.error(`[${BOT_NAME}] Poll error:`, e.message); }
  };
  await tick();
  if (!ONCE) setInterval(tick, POLL_MS);
}

if (require.main === module) main().catch((e) => { console.error(`[${BOT_NAME}] Fatal:`, e); process.exit(1); });
