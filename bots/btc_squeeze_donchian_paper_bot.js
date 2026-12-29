#!/usr/bin/env node
'use strict';

require('dotenv').config();
const path = require('path');
const { loadJsonState, saveJsonState, createNotifier } = require('../js/futures_bot_runtime.js');

const BOT_NAME = 'BTC_4H_SQUEEZE';
const SYMBOL = process.env.BTC_SQ_SYMBOL || 'BTCUSDT';
const TF = '4h';
const LEN = 20;
const FEE_PCT = 0.0009;
const CAPITAL_USD = Number(process.env.BTC_SQ_CAPITAL_USD || 300);
const LEVERAGE = Number(process.env.BTC_SQ_LEVERAGE || 3);
const POLL_MS = Number(process.env.BTC_SQ_POLL_MS || 300000);
const STATE_PATH = path.join(__dirname, 'state_btc_squeeze_dc.json');

const notify = createNotifier(BOT_NAME);

function makeDefaultState() {
  return {
    bot: BOT_NAME,
    symbol: SYMBOL,
    tf: TF,
    pos: null,
    lastProcessedTs: 0,
    lastClosePx: 0,
    trades: 0,
    wins: 0,
    netPct: 0,
    netUsd: 0,
    recentTrades: [],
  };
}

async function fetchClosed4hBars() {
  const res = await fetch(`https://fapi.binance.com/fapi/v1/klines?symbol=${SYMBOL}&interval=${TF}&limit=100`);
  if (!res.ok) throw new Error(`Binance HTTP ${res.status}`);
  const arr = await res.json();
  // Drop currently forming candle (closeTime > now)
  const now = Date.now();
  return arr
    .filter((k) => Number(k[6]) < now)
    .map((k) => ({ t: Number(k[0]), o: +k[1], h: +k[2], l: +k[3], c: +k[4] }));
}

function evalBar(bars, i) {
  const slice = bars.slice(i - LEN, i);
  const prevSlice = bars.slice(i - LEN - 1, i - 1);
  const dcHi = Math.max(...prevSlice.map((x) => x.h));
  const dcLo = Math.min(...prevSlice.map((x) => x.l));
  const dcMid = (dcHi + dcLo) / 2;

  const sma = slice.reduce((a, b) => a + b.c, 0) / LEN;
  const variance = slice.reduce((a, b) => a + (b.c - sma) ** 2, 0) / LEN;
  const std = Math.sqrt(variance);
  const bbU = sma + 2 * std;
  const bbL = sma - 2 * std;

  let trSum = 0;
  for (let k = i - LEN; k < i; k++) {
    trSum += Math.max(
      bars[k].h - bars[k].l,
      Math.abs(bars[k].h - bars[k - 1].c),
      Math.abs(bars[k].l - bars[k - 1].c)
    );
  }
  const atr = trSum / LEN;
  const kcU = sma + 1.5 * atr;
  const kcL = sma - 1.5 * atr;
  const sqOn = bbU < kcU && bbL > kcL;
  const mom = bars[i].c - bars[i - LEN].c;
  return { dcHi, dcLo, dcMid, sqOn, mom };
}

async function scanOnce(st) {
  const bars = await fetchClosed4hBars();
  if (bars.length < LEN + 5) return;

  // Compute sqOn history for prev-bar squeeze check
  const sqFlags = new Array(bars.length).fill(false);
  for (let i = LEN + 2; i < bars.length; i++) {
    sqFlags[i] = evalBar(bars, i).sqOn;
  }

  if (!st.lastProcessedTs) {
    const tip = bars[bars.length - 1];
    st.lastProcessedTs = tip.t;
    st.lastClosePx = tip.c;
    return;
  }

  const startIdx = bars.findIndex((b) => b.t > st.lastProcessedTs);
  if (startIdx < 0) return;

  for (let i = Math.max(LEN + 2, startIdx); i < bars.length; i++) {
    const b = bars[i];
    st.lastProcessedTs = b.t;
    st.lastClosePx = b.c;
    const ind = evalBar(bars, i);

    if (st.pos) {
      const p = st.pos;
      const shouldExit = (p.side === 'LONG' && b.c < ind.dcMid) || (p.side === 'SHORT' && b.c > ind.dcMid);
      if (shouldExit) {
        const raw = p.side === 'LONG' ? (b.c - p.entry) / p.entry : (p.entry - b.c) / p.entry;
        const net1x = raw - FEE_PCT;
        const netLevPct = +(net1x * LEVERAGE * 100).toFixed(2);
        const netUsd = +(CAPITAL_USD * net1x * LEVERAGE).toFixed(2);
        st.trades += 1;
        if (netUsd > 0) st.wins += 1;
        st.netPct = +(st.netPct + netLevPct).toFixed(2);
        st.netUsd = +(st.netUsd + netUsd).toFixed(2);
        st.recentTrades.push({ side: p.side, entry: p.entry, exit: b.c, netLevPct, netUsd, at: new Date(b.t).toISOString() });
        if (st.recentTrades.length > 30) st.recentTrades.shift();
        st.pos = null;
        const wr = ((st.wins / st.trades) * 100).toFixed(1);
        await notify(
          `${netUsd > 0 ? '✅' : '🛑'} [EXIT PAPER] ${SYMBOL} 4H ${p.side} (DC_MID)\n` +
          `$${p.entry.toFixed(1)} → $${b.c.toFixed(1)} | ${netLevPct >= 0 ? '+' : ''}${netLevPct}% (${netUsd >= 0 ? '+' : ''}$${netUsd})\n` +
          `Stats: ${st.wins}W/${st.trades - st.wins}L (${wr}%) | Net: ${st.netUsd >= 0 ? '+' : ''}$${st.netUsd}`
        );
      }
      continue;
    }

    if (ind.sqOn || sqFlags[i - 1]) {
      let side = null;
      if (b.c > ind.dcHi && ind.mom > 0) side = 'LONG';
      else if (b.c < ind.dcLo && ind.mom < 0) side = 'SHORT';
      if (side) {
        st.pos = { side, entry: b.c, entryTs: b.t, dcMid: +ind.dcMid.toFixed(2) };
        await notify(
          `🟢 [ENTER PAPER] ${SYMBOL} 4H ${side} (Squeeze + Donchian20)\n` +
          `Entry: $${b.c.toFixed(1)} | Trail Mid: $${ind.dcMid.toFixed(1)} | ${LEVERAGE}x on $${CAPITAL_USD}`
        );
      }
    }
  }
}

async function main() {
  const st = loadJsonState(STATE_PATH, makeDefaultState);
  console.log(`[${BOT_NAME}] Started (PAPER) | ${SYMBOL} ${TF} | Squeeze(BB20,KC20) + DC20 | ${LEVERAGE}x $${CAPITAL_USD}`);
  await notify(`🤖 ${BOT_NAME} STARTED (PAPER)\n${SYMBOL} ${TF} | BB(20,2) inside KC(20,1.5) + DC(20) | ${LEVERAGE}x $${CAPITAL_USD}`);

  const loop = async () => {
    try {
      await scanOnce(st);
      saveJsonState(STATE_PATH, st);
    } catch (e) {
      console.error(`[${BOT_NAME}] Poll error:`, e.message);
    }
  };
  await loop();
  setInterval(loop, POLL_MS);
}

if (require.main === module) main();
