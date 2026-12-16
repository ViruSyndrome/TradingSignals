'use strict';

/**
 * nifty_1m_morning_paper_bot.js — NIFTY 1m Morning Session Paper Bot
 *
 * Strategy (validated on 32d real Dhan NIFTY 1m: 32.3% WR, PF 1.30, +221p / +₹14,384, MaxDD ₹14,557):
 *   - Window: 09:20–12:15 IST (exits open position at 12:15 IST, max 1 trade/day).
 *   - Reference: 5m First Red Bar (fr.high / fr.low, H = fr.high - fr.low >= 8p).
 *   - Entry: 1m candle close breaking out of 5m Red Bar (LONG > fr.high, SHORT < fr.low).
 *   - SL (WICK): Previous 1m candle low - 5p (LONG) or high + 5p (SHORT), watched on 1m wicks + 15s LTP.
 *   - TP: +2x Red Bar Height (2 * H) from entry.
 *   - Paper-only (tracks both Index Futures 65 qty & ATM Options 7-25 DTE).
 */

require('dotenv').config();
const path = require('path');
const RedBarTrend = require('../archive/nov6-close/js/redbar_trend.js');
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

const BOT_NAME = 'NIFTY_1M_MORNING';
const STATE_PATH = path.join(__dirname, 'state_nifty_1m_morning.json');
const POLL_MS = Math.max(10000, Number(process.env.NIFTY_1M_POLL_MS || 15000));
const SL_BUFFER_PTS = Math.max(0, Number(process.env.NIFTY_1M_SL_BUF || 5));
const LOTS = Math.max(1, Number(process.env.NIFTY_1M_LOTS || 1));
const LOT_QTY = 65;
const FUT_FEE_PTS = 5;
const OPT_FEE_RS_PER_LOT = 200;
const MORNING_END_MINS = 12 * 60 + 15; // 12:15 IST
const ONCE = process.argv.includes('--once');
const OFFLINE = process.argv.includes('--offline');

const rawNotify = createNotifier(BOT_NAME);
const notify = async (msg) => (OFFLINE ? null : rawNotify(msg));

function makeDefaultState() {
  return {
    bot: BOT_NAME,
    pos: null,
    lastDay: '',
    dayTrades: 0,
    lastProcessed1mTs: 0,
    trades: 0,
    wins: 0,
    netIdxPts: 0,
    netFutRs: 0,
    optNetRs: 0,
    recentTrades: [],
    lastBootPingAt: 0,
  };
}

async function fetchNifty1mBars() {
  const localPort = Number(process.env.DHAN_CACHE_PORT || 3000);
  const url = `http://127.0.0.1:${localPort}/api/dhan/ohlc?securityId=13&exchangeSegment=IDX_I&instrument=INDEX&interval=1m&limit=500`;
  const ctrl = new AbortController();
  const tmo = setTimeout(() => ctrl.abort(), 25000);
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    if (!j?.ok || !Array.isArray(j.rows)) throw new Error('Bad 1m OHLC payload');
    return j.rows
      .map((row) => Array.isArray(row)
        ? { t: +row[0], o: +row[1], h: +row[2], l: +row[3], c: +row[4], v: +(row[5] || 0) }
        : row)
      .filter((b) => b.t > 0 && b.c > 0)
      .sort((a, b) => a.t - b.t);
  } finally {
    clearTimeout(tmo);
  }
}

async function closePosition(dhan, st, exitIdx, reason) {
  const pos = st.pos;
  if (!pos) return;
  const grossIdx = pos.side === 'LONG' ? (exitIdx - pos.entryIdx) : (pos.entryIdx - exitIdx);
  const netIdx = +(grossIdx - FUT_FEE_PTS).toFixed(2);
  const netFutRs = Math.round(netIdx * LOT_QTY * LOTS);

  let exitOpt = pos.entryOpt || 0;
  let optNetRs = 0;
  if (pos.optSecurityId && pos.entryOpt > 0) {
    try {
      const optRes = await fetchOptionLiveOrEstExit({
        dhan,
        optSecurityId: pos.optSecurityId,
        optSeg: 'NSE_FNO',
        entryOpt: pos.entryOpt,
        entryIdx: pos.entryIdx,
        exitIdx,
        side: pos.side,
        delta: pos.delta || 0.5,
      });
      exitOpt = optRes.exitOpt;
      optNetRs = Math.round((exitOpt - pos.entryOpt) * LOT_QTY * LOTS - OPT_FEE_RS_PER_LOT * LOTS);
    } catch (_) {}
  }

  st.trades += 1;
  if (netIdx > 0) st.wins += 1;
  st.netIdxPts = +(st.netIdxPts + netIdx).toFixed(2);
  st.netFutRs += netFutRs;
  st.optNetRs += optNetRs;
  st.recentTrades.push({
    day: pos.day,
    side: pos.side,
    entryIdx: pos.entryIdx,
    exitIdx,
    netIdx,
    netFutRs,
    optNetRs,
    reason,
    exitIso: new Date().toISOString(),
  });
  if (st.recentTrades.length > 40) st.recentTrades.shift();
  st.pos = null;

  const emoji = netIdx > 0 ? '✅' : '🛑';
  await notify(
    `${emoji} [EXIT PAPER] NIFTY 1m Morning ${pos.side} (${reason})\n` +
    `Idx: ${pos.entryIdx.toFixed(1)} → ${exitIdx.toFixed(1)} (${netIdx >= 0 ? '+' : ''}${netIdx}p | ${netFutRs >= 0 ? '+' : ''}₹${netFutRs})\n` +
    `${pos.optLabel ? `Opt ${pos.optLabel}: ₹${pos.entryOpt} → ₹${exitOpt} (${optNetRs >= 0 ? '+' : ''}₹${optNetRs})\n` : ''}` +
    `Scoreboard: ${st.wins}W / ${st.trades - st.wins}L | Net Fut: ${st.netFutRs >= 0 ? '+' : ''}₹${st.netFutRs}`
  );
}

async function scanOnce(dhan, st) {
  const clk = getIstClock();
  if (!clk.isOpen) return;

  if (st.lastDay !== clk.dateStr) {
    st.lastDay = clk.dateStr;
    st.dayTrades = 0;
  }

  // 1. Intrabar LTP check for open position (WICK SL / TP 2x / 12:15 EOD)
  if (st.pos) {
    if (clk.mins >= MORNING_END_MINS) {
      const spot = await getSpotLtp(dhan, 'NIFTY').catch(() => 0);
      await closePosition(dhan, st, spot > 0 ? spot : st.pos.entryIdx, 'MORNING_EOD_1215');
      return;
    }
    const ltp = await getSpotLtp(dhan, 'NIFTY').catch(() => 0);
    if (ltp > 0) {
      const p = st.pos;
      if (p.side === 'LONG' && ltp >= p.tp2Idx) {
        await closePosition(dhan, st, p.tp2Idx, 'TP_2X_LTP');
        return;
      }
      if (p.side === 'SHORT' && ltp <= p.tp2Idx) {
        await closePosition(dhan, st, p.tp2Idx, 'TP_2X_LTP');
        return;
      }
      if (p.side === 'LONG' && ltp <= p.slIdx) {
        await closePosition(dhan, st, p.slIdx, 'WICK_SL_LTP');
        return;
      }
      if (p.side === 'SHORT' && ltp >= p.slIdx) {
        await closePosition(dhan, st, p.slIdx, 'WICK_SL_LTP');
        return;
      }
    }
  }

  // 2. Fetch completed 5m & 1m bars
  const bars5 = completedBars(await fetchSymbolBars(dhan, 'NIFTY', '5m', 3), '5m');
  const raw1 = await fetchNifty1mBars();
  const bars1 = completedBars(raw1, '1m');
  if (bars5.length < 5 || bars1.length < 5) return;

  const fr = RedBarTrend.firstRedBarOfSession(bars5, clk.dateStr, {
    dayMode: 'ist',
    barMs: 300000,
    asOfTs: bars5[bars5.length - 1].t + 300000,
  });
  if (!fr || !(fr.high > fr.low)) return;
  const H = fr.high - fr.low;
  if (H < 8) return;
  const frEndTs = fr.t + 300000;

  const startIdx = st.lastProcessed1mTs > 0
    ? bars1.findIndex((b) => b.t > st.lastProcessed1mTs)
    : Math.max(1, bars1.length - 1);
  if (startIdx < 0) return;

  for (let i = Math.max(1, startIdx); i < bars1.length; i++) {
    const b = bars1[i];
    const prev = bars1[i - 1];
    st.lastProcessed1mTs = b.t;
    if (b.t < frEndTs) continue;

    if (st.pos) {
      const p = st.pos;
      if (!p.hit1x && ((p.side === 'LONG' && b.h >= p.tp1Idx) || (p.side === 'SHORT' && b.l <= p.tp1Idx))) {
        p.hit1x = true;
        await notify(`🎯 NIFTY 1m Morning ${p.side} hit +1× (${p.tp1Idx.toFixed(1)}) — watching for +2× (${p.tp2Idx.toFixed(1)})`);
      }
      if ((p.side === 'LONG' && b.h >= p.tp2Idx) || (p.side === 'SHORT' && b.l <= p.tp2Idx)) {
        await closePosition(dhan, st, p.tp2Idx, 'TP_2X');
        continue;
      }
      if ((p.side === 'LONG' && b.l <= p.slIdx) || (p.side === 'SHORT' && b.h >= p.slIdx)) {
        await closePosition(dhan, st, p.slIdx, 'WICK_SL');
        continue;
      }
      if (clk.mins >= MORNING_END_MINS) {
        await closePosition(dhan, st, b.c, 'MORNING_EOD_1215');
      }
      continue;
    }

    if (st.dayTrades === 0 && clk.mins >= 9 * 60 + 20 && clk.mins < MORNING_END_MINS - 10) {
      let side = null;
      if (b.c > fr.high && prev.c <= fr.high) side = 'LONG';
      else if (b.c < fr.low && prev.c >= fr.low) side = 'SHORT';
      if (side) {
        const slIdx = +(side === 'LONG' ? prev.l - SL_BUFFER_PTS : prev.h + SL_BUFFER_PTS).toFixed(2);
        const tp1Idx = +(side === 'LONG' ? b.c + H : b.c - H).toFixed(2);
        const tp2Idx = +(side === 'LONG' ? b.c + 2 * H : b.c - 2 * H).toFixed(2);

        let optSnap = null;
        try {
          optSnap = await resolveSwingOption({
            dhan,
            side,
            spot: b.c,
            minDteDays: 7,
            maxDteDays: 25,
            strikeMode: 'atm',
          });
        } catch (_) {}

        st.pos = {
          day: clk.dateStr,
          side,
          entryIdx: b.c,
          slIdx,
          tp1Idx,
          tp2Idx,
          hit1x: false,
          optLabel: optSnap?.label || null,
          optSecurityId: optSnap?.securityId || null,
          entryOpt: optSnap?.ltp || 0,
          delta: optSnap?.delta || 0.5,
        };
        st.dayTrades += 1;

        await notify(
          `🟢 [ENTER PAPER] NIFTY 1m Morning ${side}\n` +
          `Entry: ${b.c.toFixed(1)} | WICK SL: ${slIdx.toFixed(1)} (Prev 1m ±${SL_BUFFER_PTS}p)\n` +
          `Targets: +1× ${tp1Idx.toFixed(1)} · +2× ${tp2Idx.toFixed(1)} (H=${H.toFixed(1)}p)\n` +
          `${optSnap ? `Opt: ${optSnap.label} @ ₹${optSnap.ltp} (1 lot = 65)` : 'Opt: Index tracking'}`
        );
      }
    }
  }
}

async function main() {
  const st = loadJsonState(STATE_PATH, makeDefaultState);
  const dhan = isDhanConfigured() ? createDhanClient() : null;
  console.log(`[${BOT_NAME}] Starting (PAPER) | NIFTY 1m Morning (09:20-12:15 IST) | WICK SL ±${SL_BUFFER_PTS}p | TP +2x | Poll=${POLL_MS}ms`);

  if (!OFFLINE && Date.now() - (st.lastBootPingAt || 0) > 30 * 60 * 1000) {
    st.lastBootPingAt = Date.now();
    saveJsonState(STATE_PATH, st);
    await notify(
      `🤖 NIFTY 1m Morning Paper Bot STARTED\n` +
      `Window: 09:20–12:15 IST | Prev-1m WICK SL (±${SL_BUFFER_PTS}p) | TP @ +2×\n` +
      `Scoreboard: ${st.wins}W / ${st.trades - st.wins}L | Net Fut: ${st.netFutRs >= 0 ? '+' : ''}₹${st.netFutRs}`
    );
  }

  if (ONCE) {
    if (dhan) await scanOnce(dhan, st);
    saveJsonState(STATE_PATH, st);
    return;
  }

  for (;;) {
    try {
      if (dhan) {
        await scanOnce(dhan, st);
        saveJsonState(STATE_PATH, st);
      }
    } catch (e) {
      console.error(`[${BOT_NAME}] Poll error:`, e.message);
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`[${BOT_NAME}] Fatal:`, e);
    process.exit(1);
  });
}

module.exports = { makeDefaultState };
