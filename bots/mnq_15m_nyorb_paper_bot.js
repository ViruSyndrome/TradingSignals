#!/usr/bin/env node
'use strict';

require('dotenv').config();
const path = require('path');
const { calcEMA } = require('../js/ai_renko_supertrend.js');
const { loadJsonState, saveJsonState, createNotifier } = require('../js/futures_bot_runtime.js');

const BOT_NAME = 'MNQ_15M_NYORB';
const SYMBOL = 'NQ=F';
const PT_MULT = 2; // MNQ = $2/pt
const FEE_PCT = 0.0002;
const POLL_MS = Number(process.env.MNQ_ORB_POLL_MS || 120000);
const STATE_PATH = path.join(__dirname, 'state_mnq_15m_nyorb.json');

const notify = createNotifier(BOT_NAME);

function getNyClock(ms) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(ms));
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const h = Number(map.hour) % 24;
  const m = Number(map.minute);
  return {
    day: `${map.year}-${map.month}-${map.day}`,
    mins: h * 60 + m,
  };
}

function makeDefaultState() {
  return {
    bot: BOT_NAME,
    symbol: SYMBOL,
    tf: '15m',
    lastProcessedTs: 0,
    lastClosePx: 0,
    curDay: '',
    orbHi: null,
    orbLo: null,
    tookToday: false,
    pos: null,
    trades: 0,
    wins: 0,
    netUsd: 0,
    recentTrades: [],
  };
}

async function fetchNq15mBars() {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(SYMBOL)}?interval=5m&range=10d`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`Yahoo HTTP ${res.status}`);
  const data = await res.json();
  const r = data?.chart?.result?.[0];
  if (!r || !r.timestamp) throw new Error('Empty Yahoo NQ=F response');
  const q = r.indicators.quote[0];
  const map = new Map();
  for (let i = 0; i < r.timestamp.length; i++) {
    if (q.close[i] == null) continue;
    const t5 = r.timestamp[i] * 1000;
    const k = Math.floor(t5 / 900000) * 900000;
    if (!map.has(k)) {
      map.set(k, { t: k, open: q.open[i], high: q.high[i], low: q.low[i], close: q.close[i] });
    } else {
      const c = map.get(k);
      c.high = Math.max(c.high, q.high[i]);
      c.low = Math.min(c.low, q.low[i]);
      c.close = q.close[i];
    }
  }
  const curBarStart = Math.floor(Date.now() / 900000) * 900000;
  return Array.from(map.values())
    .filter((b) => b.t < curBarStart)
    .sort((a, b) => a.t - b.t);
}

async function closePos(st, exitPx, reason) {
  const p = st.pos;
  if (!p) return;
  const gross = p.side === 'LONG' ? exitPx - p.entry : p.entry - exitPx;
  const netPts = gross - p.entry * FEE_PCT;
  const netUsd = +(netPts * PT_MULT).toFixed(2);
  st.trades += 1;
  if (netUsd > 0) st.wins += 1;
  st.netUsd = +(st.netUsd + netUsd).toFixed(2);
  st.recentTrades.push({ side: p.side, entry: p.entry, exit: exitPx, netUsd, reason, at: new Date().toISOString() });
  if (st.recentTrades.length > 30) st.recentTrades.shift();
  st.pos = null;
  const wr = ((st.wins / st.trades) * 100).toFixed(1);
  await notify(
    `${netUsd > 0 ? '✅' : '🛑'} [EXIT PAPER NY-ORB] MNQ 15m ${p.side} (${reason})\n` +
    `${p.entry.toFixed(2)} → ${exitPx.toFixed(2)} (${netUsd >= 0 ? '+' : ''}$${netUsd})\n` +
    `Stats: ${st.wins}W/${st.trades - st.wins}L (${wr}%) | Net: ${st.netUsd >= 0 ? '+' : ''}$${st.netUsd}`
  );
}

async function scanOnce(st) {
  const bars = await fetchNq15mBars();
  if (bars.length < 55) return;

  if (!st.lastProcessedTs) {
    const tip = bars[bars.length - 1];
    st.lastProcessedTs = tip.t;
    st.lastClosePx = tip.close;
    st.curDay = getNyClock(tip.t).day;
    return;
  }

  const startIdx = bars.findIndex((b) => b.t > st.lastProcessedTs);
  if (startIdx < 0) return;

  const ema50 = calcEMA(bars.map((b) => b.close), 50);

  for (let i = Math.max(50, startIdx); i < bars.length; i++) {
    const b = bars[i];
    const ny = getNyClock(b.t);

    if (ny.day !== st.curDay) {
      if (st.pos) await closePos(st, b.open, 'SESSION_ROLL');
      st.curDay = ny.day;
      st.orbHi = null;
      st.orbLo = null;
      st.tookToday = false;
    }

    // 09:30 - 10:00 ET Opening Range build
    if (ny.mins >= 9 * 60 + 30 && ny.mins < 10 * 60) {
      st.orbHi = st.orbHi === null ? b.high : Math.max(st.orbHi, b.high);
      st.orbLo = st.orbLo === null ? b.low : Math.min(st.orbLo, b.low);
      st.lastProcessedTs = b.t;
      st.lastClosePx = b.close;
      continue;
    }

    if (st.pos) {
      const p = st.pos;
      if (p.side === 'LONG') {
        if (b.low <= p.sl) await closePos(st, p.sl, 'ORB_SL');
        else if (b.high >= p.tp) await closePos(st, p.tp, 'TP_1.5R');
        else if (ny.mins >= 15 * 60 + 45) await closePos(st, b.close, 'EOD_1545_ET');
      } else {
        if (b.high >= p.sl) await closePos(st, p.sl, 'ORB_SL');
        else if (b.low <= p.tp) await closePos(st, p.tp, 'TP_1.5R');
        else if (ny.mins >= 15 * 60 + 45) await closePos(st, b.close, 'EOD_1545_ET');
      }
    }

    if (!st.pos && !st.tookToday && st.orbHi != null && ny.mins >= 10 * 60 && ny.mins <= 14 * 60) {
      const rng = st.orbHi - st.orbLo;
      if (rng > 0 && ema50[i] != null) {
        if (b.close > st.orbHi && b.close > ema50[i]) {
          st.pos = { side: 'LONG', entry: b.close, sl: +st.orbLo.toFixed(2), tp: +(b.close + 1.5 * rng).toFixed(2), t: b.t };
          st.tookToday = true;
          await notify(`📈 [PAPER NY-ORB] MNQ 15m LONG @ ${b.close.toFixed(2)}\nORB: ${st.orbLo.toFixed(2)}–${st.orbHi.toFixed(2)} | SL: ${st.pos.sl} | TP: ${st.pos.tp}`);
        } else if (b.close < st.orbLo && b.close < ema50[i]) {
          st.pos = { side: 'SHORT', entry: b.close, sl: +st.orbHi.toFixed(2), tp: +(b.close - 1.5 * rng).toFixed(2), t: b.t };
          st.tookToday = true;
          await notify(`📉 [PAPER NY-ORB] MNQ 15m SHORT @ ${b.close.toFixed(2)}\nORB: ${st.orbLo.toFixed(2)}–${st.orbHi.toFixed(2)} | SL: ${st.pos.sl} | TP: ${st.pos.tp}`);
        }
      }
    }

    st.lastProcessedTs = b.t;
    st.lastClosePx = b.close;
  }
}

async function main() {
  const st = loadJsonState(STATE_PATH, makeDefaultState);
  console.log(`[${BOT_NAME}] Online | ${SYMBOL} 15m NY-Open ORB+EMA50 ($2/pt) | Poll=${POLL_MS}ms`);
  const tick = async () => {
    try {
      await scanOnce(st);
      saveJsonState(STATE_PATH, st);
    } catch (err) {
      console.error(`[${BOT_NAME}] Poll error:`, err.message);
    }
  };
  await tick();
  setInterval(tick, POLL_MS);
}

main();
