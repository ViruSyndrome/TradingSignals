'use strict';

/**
 * nifty_1m_morning_paper_bot.js — NIFTY 1m Paper Bot (5-Book Live Comparison, 1 Process)
 *
 * Morning (09:20-12:15 IST, 1 trade/day):
 *   - book5p  (Lock +5p  @ +1x, TP +2x): 35.7% WR | PF 2.05 | +441p (+₹28,639) | DD ₹9,224
 *   - book10p (Lock +10p @ +1x, TP +2x): 53.6% WR | PF 1.89 | +373p (+₹24,219) | DD ₹9,224
 *   - book15p (Lock +15p @ +1x, TP +2x): 53.6% WR | PF 1.82 | +344p (+₹22,373) | DD ₹9,224
 *
 * Full Day (09:20-15:15 IST, up to 3 trades/day):
 *   - full5p_3d  (Lock +5p  @ +1x, TP +2x): 33.8% WR | PF 2.14 | +1,066p (+₹69,316) | DD ₹11,674
 *   - full10p_3d (Lock +10p @ +1x, TP +2x): 57.7% WR | PF 2.12 | +1,051p (+₹68,315) | DD ₹11,674
 *
 * All 5 books share the exact same 1m/5m/LTP polls — ZERO extra Dhan API calls.
 */

require('dotenv').config();
const path = require('path');
const RedBarTrend = require('../archive/nov6-close/js/redbar_trend.js');
const { ema } = require('../js/range_ema_engine.js');
const { calcATR } = require('../js/ai_renko_supertrend.js');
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
const FULLDAY_END_MINS = 15 * 60 + 15; // 15:15 IST
const ONCE = process.argv.includes('--once');
const OFFLINE = process.argv.includes('--offline');

const BOOKS = [
  { key: 'book5p', label: 'Morn +5p (1/d)', lockPts: 5, endMins: MORNING_END_MINS, maxTr: 1, slMode: 'wick', atrFloorMult: 0, hardCap: 0 },
  { key: 'book10p', label: 'Morn +10p (1/d)', lockPts: 10, endMins: MORNING_END_MINS, maxTr: 1, slMode: 'wick', atrFloorMult: 0, hardCap: 0 },
  { key: 'book15p', label: 'Morn +15p (1/d)', lockPts: 15, endMins: MORNING_END_MINS, maxTr: 1, slMode: 'wick', atrFloorMult: 0, hardCap: 0 },
  { key: 'full5p_3d', label: 'Full +5p (3/d)', lockPts: 5, endMins: FULLDAY_END_MINS, maxTr: 3, slMode: 'wick', atrFloorMult: 0, hardCap: 0 },
  { key: 'full10p_3d', label: 'Full +10p (3/d)', lockPts: 10, endMins: FULLDAY_END_MINS, maxTr: 3, slMode: 'wick', atrFloorMult: 0, hardCap: 0 },
  { key: 'full6p_atr_wick', label: 'Full +6p · 0.55xATR (3/d)', lockPts: 6, endMins: FULLDAY_END_MINS, maxTr: 3, slMode: 'wick', atrFloorMult: 0.55, hardCap: 0 },
  { key: 'full6p_atr_c5m', label: 'Full +6p · 0.6xATR C5m (3/d)', lockPts: 6, endMins: FULLDAY_END_MINS, maxTr: 3, slMode: 'close5m', atrFloorMult: 0.60, hardCap: 80 },
];

const rawNotify = createNotifier(BOT_NAME);
const notify = async (msg) => (OFFLINE ? null : rawNotify(msg));

function makeEmptyBook() {
  return { pos: null, dayTrades: 0, trades: 0, wins: 0, netIdxPts: 0, netFutRs: 0, optNetRs: 0, recentTrades: [] };
}

function makeDefaultState() {
  const books = {};
  for (const c of BOOKS) books[c.key] = makeEmptyBook();
  return {
    bot: BOT_NAME,
    lastDay: '',
    lastProcessed1mTs: 0,
    books,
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

async function closeBookPos(dhan, st, bookCfg, exitIdx, reason, exitBatch = null) {
  const bk = st.books[bookCfg.key];
  const pos = bk?.pos;
  if (!pos) return;

  const grossIdx = pos.side === 'LONG' ? (exitIdx - pos.entryIdx) : (pos.entryIdx - exitIdx);
  const netIdx = +(grossIdx - FUT_FEE_PTS).toFixed(2);
  const netFutRs = Math.round(netIdx * LOT_QTY * LOTS);

  let exitOpt = pos.entryOpt || 0;
  let optNetRs = 0;
  if (pos.optSecurityId && pos.entryOpt > 0) {
    try {
      const optExitPx = await fetchOptionLiveOrEstExit({
        dhan,
        securityId: pos.optSecurityId,
        exchangeSegment: 'NSE_FNO',
        live: true,
        entryOpt: pos.entryOpt,
        entryIdx: pos.entryIdx,
        exitIdx,
        side: pos.side,
        delta: pos.delta || 0.5,
      });
      exitOpt = Number(optExitPx) > 0 ? Number(optExitPx) : (pos.entryOpt || 0);
      optNetRs = Math.round((exitOpt - pos.entryOpt) * LOT_QTY * LOTS - OPT_FEE_RS_PER_LOT * LOTS);
    } catch (_) {}
  }

  bk.trades += 1;
  if (netIdx > 0) bk.wins += 1;
  bk.netIdxPts = +(bk.netIdxPts + netIdx).toFixed(2);
  bk.netFutRs += netFutRs;
  bk.optNetRs += optNetRs;
  bk.recentTrades.push({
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
  if (bk.recentTrades.length > 40) bk.recentTrades.shift();
  bk.pos = null;

  const item = {
    label: bookCfg.label,
    side: pos.side,
    reason,
    entryIdx: pos.entryIdx,
    exitIdx,
    netIdx,
    netFutRs,
    optLabel: pos.optLabel,
    entryOpt: pos.entryOpt,
    exitOpt,
    optNetRs,
  };
  if (exitBatch) {
    exitBatch.push(item);
    return;
  }
  await flushExitBatch(st, [item]);
}

async function flushExitBatch(st, exitBatch) {
  if (!exitBatch || !exitBatch.length) return;
  const sb = BOOKS.map((c) => {
    const b = st.books[c.key];
    return `${c.label}: ${b.wins}W/${b.trades - b.wins}L (${b.netFutRs >= 0 ? '+' : ''}₹${b.netFutRs})`;
  }).join(' | ');

  const first = exitBatch[0];
  const sameHeadline = exitBatch.every(
    (x) => x.side === first.side && x.reason === first.reason && x.entryIdx === first.entryIdx && x.exitIdx === first.exitIdx
  );

  if (sameHeadline) {
    const emoji = first.netIdx > 0 ? '✅' : (first.netIdx === 0 ? '➖' : '🛑');
    const labels = exitBatch.map((x) => x.label).join(' · ');
    const optLine = first.optLabel
      ? `Opt ${first.optLabel}: ₹${first.entryOpt} → ₹${first.exitOpt} (${first.optNetRs >= 0 ? '+' : ''}₹${first.optNetRs})\n`
      : '';
    await notify(
      `${emoji} [EXIT ${labels}] NIFTY 1m ${first.side} (${first.reason})\n` +
      `Idx: ${first.entryIdx.toFixed(1)} → ${first.exitIdx.toFixed(1)} (${first.netIdx >= 0 ? '+' : ''}${first.netIdx}p | ${first.netFutRs >= 0 ? '+' : ''}₹${first.netFutRs})\n` +
      optLine +
      `All Books: ${sb}`
    );
    return;
  }

  const lines = exitBatch.map((x) => {
    const emoji = x.netIdx > 0 ? '✅' : (x.netIdx === 0 ? '➖' : '🛑');
    return `${emoji} ${x.label}: ${x.side} (${x.reason}) | ${x.entryIdx.toFixed(1)}→${x.exitIdx.toFixed(1)} (${x.netIdx >= 0 ? '+' : ''}${x.netIdx}p | ${x.netFutRs >= 0 ? '+' : ''}₹${x.netFutRs})`;
  });
  await notify(
    `📊 [EXIT ${exitBatch.length} Books] NIFTY 1m\n` +
    lines.join('\n') +
    `\nAll Books: ${sb}`
  );
}

function lockFloorPrice(pos, lockPts) {
  return +(pos.side === 'LONG' ? pos.entryIdx + lockPts : pos.entryIdx - lockPts).toFixed(2);
}

async function scanOnce(dhan, st) {
  const clk = getIstClock();
  if (!clk.isOpen) return;

  if (!st.books) st.books = makeDefaultState().books;
  for (const c of BOOKS) if (!st.books[c.key]) st.books[c.key] = makeEmptyBook();

  if (st.lastDay !== clk.dateStr) {
    st.lastDay = clk.dateStr;
    for (const c of BOOKS) st.books[c.key].dayTrades = 0;
  }

  // 1. Intrabar LTP check across any open books (single LTP call!)
  const anyOpen = BOOKS.some((c) => Boolean(st.books[c.key].pos));
  if (anyOpen) {
    const ltpExitBatch = [];
    const ltp = await getSpotLtp(dhan, 'NIFTY').catch(() => 0);
    for (const c of BOOKS) {
      const p = st.books[c.key].pos;
      if (!p) continue;
      if (clk.mins >= c.endMins) {
        await closeBookPos(dhan, st, c, ltp > 0 ? ltp : p.entryIdx, c.endMins === MORNING_END_MINS ? 'MORNING_EOD_1215' : 'EOD_1515', ltpExitBatch);
        continue;
      }
      if (!(ltp > 0)) continue;
      if ((p.side === 'LONG' && ltp >= p.tp2Idx) || (p.side === 'SHORT' && ltp <= p.tp2Idx)) {
        await closeBookPos(dhan, st, c, p.tp2Idx, 'TP_2X_LTP', ltpExitBatch);
      } else if (c.hardCap > 0 && ((p.side === 'LONG' && ltp <= p.entryIdx - c.hardCap) || (p.side === 'SHORT' && ltp >= p.entryIdx + c.hardCap))) {
        await closeBookPos(dhan, st, c, p.side === 'LONG' ? p.entryIdx - c.hardCap : p.entryIdx + c.hardCap, 'HARD_CAP_SL_LTP', ltpExitBatch);
      } else if ((c.slMode !== 'close5m' || p.locked) && ((p.side === 'LONG' && ltp <= p.slIdx) || (p.side === 'SHORT' && ltp >= p.slIdx))) {
        await closeBookPos(dhan, st, c, p.slIdx, p.locked ? `LOCK_${c.lockPts}P_LTP` : 'WICK_SL_LTP', ltpExitBatch);
      } else if (!p.locked && ((p.side === 'LONG' && ltp >= p.tp1Idx) || (p.side === 'SHORT' && ltp <= p.tp1Idx))) {
        p.locked = true;
        const flr = lockFloorPrice(p, c.lockPts);
        p.slIdx = p.side === 'LONG' ? Math.max(p.slIdx, flr) : Math.min(p.slIdx, flr);
      }
    }
    await flushExitBatch(st, ltpExitBatch);
  }

  // 2. Fetch completed 5m & 1m bars
  const bars5 = completedBars(await fetchSymbolBars(dhan, 'NIFTY', '5m', 3), '5m');
  const raw1 = await fetchNifty1mBars();
  const bars1 = completedBars(raw1, '1m');
  if (bars5.length < 5 || bars1.length < 35) return;

  const ema30 = ema(bars1.map((b) => b.c), 30);
  const atr5Arr = calcATR(bars5.map((b) => ({ high: b.h, low: b.l, close: b.c })), 14);
  const latestAtr5 = atr5Arr[atr5Arr.length - 1] || 0;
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

    // Manage open positions across all books
    const barExitBatch = [];
    const is5mCloseBar = (b.t + 60000) % 300000 === 0;
    for (const c of BOOKS) {
      const p = st.books[c.key].pos;
      if (!p) continue;
      if ((p.side === 'LONG' && b.h >= p.tp2Idx) || (p.side === 'SHORT' && b.l <= p.tp2Idx)) {
        await closeBookPos(dhan, st, c, p.tp2Idx, 'TP_2X', barExitBatch);
        continue;
      }
      if (c.hardCap > 0 && ((p.side === 'LONG' && b.l <= p.entryIdx - c.hardCap) || (p.side === 'SHORT' && b.h >= p.entryIdx + c.hardCap))) {
        await closeBookPos(dhan, st, c, p.side === 'LONG' ? p.entryIdx - c.hardCap : p.entryIdx + c.hardCap, 'HARD_CAP_SL', barExitBatch);
        continue;
      }
      if (c.slMode === 'close5m' && !p.locked) {
        if (is5mCloseBar && ((p.side === 'LONG' && b.c <= p.slIdx) || (p.side === 'SHORT' && b.c >= p.slIdx))) {
          await closeBookPos(dhan, st, c, b.c, 'CLOSE5M_SL', barExitBatch);
          continue;
        }
      } else if ((p.side === 'LONG' && b.l <= p.slIdx) || (p.side === 'SHORT' && b.h >= p.slIdx)) {
        await closeBookPos(dhan, st, c, p.slIdx, p.locked ? `LOCK_${c.lockPts}P` : 'WICK_SL', barExitBatch);
        continue;
      }
      if (!p.locked && ((p.side === 'LONG' && b.h >= p.tp1Idx) || (p.side === 'SHORT' && b.l <= p.tp1Idx))) {
        p.locked = true;
        const flr = lockFloorPrice(p, c.lockPts);
        p.slIdx = p.side === 'LONG' ? Math.max(p.slIdx, flr) : Math.min(p.slIdx, flr);
      }
      if (clk.mins >= c.endMins) {
        await closeBookPos(dhan, st, c, b.c, c.endMins === MORNING_END_MINS ? 'MORNING_EOD_1215' : 'EOD_1515', barExitBatch);
      }
    }
    await flushExitBatch(st, barExitBatch);

    // Check fresh entry (1m EMA 30 aligned)
    if (clk.mins >= 9 * 60 + 20) {
      let side = null;
      if (b.c > fr.high && prev.c <= fr.high) side = 'LONG';
      else if (b.c < fr.low && prev.c >= fr.low) side = 'SHORT';
      const e = ema30[i];
      if (side && e != null && ((side === 'LONG' && b.c > e) || (side === 'SHORT' && b.c < e))) {
        const eligible = BOOKS.filter((c) => {
          const bk = st.books[c.key];
          return !bk.pos && bk.dayTrades < c.maxTr && clk.mins < c.endMins - 15;
        });
        if (eligible.length > 0) {
          const rawSlDist = side === 'LONG' ? b.c - (prev.l - SL_BUFFER_PTS) : (prev.h + SL_BUFFER_PTS) - b.c;
          const baseSlIdx = +(side === 'LONG' ? prev.l - SL_BUFFER_PTS : prev.h + SL_BUFFER_PTS).toFixed(2);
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

          for (const c of eligible) {
            const bk = st.books[c.key];
            const slDist = (c.atrFloorMult > 0 && latestAtr5 > 0)
              ? Math.max(rawSlDist, c.atrFloorMult * latestAtr5)
              : rawSlDist;
            const slIdx = +(side === 'LONG' ? b.c - slDist : b.c + slDist).toFixed(2);
            bk.pos = {
              day: clk.dateStr,
              side,
              entryIdx: b.c,
              slIdx,
              tp1Idx,
              tp2Idx,
              locked: false,
              optLabel: optSnap?.label || null,
              optSecurityId: optSnap?.securityId || null,
              entryOpt: optSnap?.premium || optSnap?.ltp || 0,
              delta: optSnap?.delta || 0.5,
            };
            bk.dayTrades += 1;
          }

          await notify(
            `🟢 [ENTER ${eligible.map((c) => c.label).join(' · ')}] NIFTY 1m ${side} (EMA30 ✅)\n` +
            `Entry: ${b.c.toFixed(1)} | WICK SL: ${baseSlIdx.toFixed(1)} (Prev 1m ±${SL_BUFFER_PTS}p${latestAtr5 > 0 ? ` · 5m ATR ${latestAtr5.toFixed(1)}p` : ''})\n` +
            `Targets: +1× ${tp1Idx.toFixed(1)} · +2× ${tp2Idx.toFixed(1)}\n` +
            `${optSnap ? `Opt: ${optSnap.label} @ ₹${optSnap.premium || optSnap.ltp || 0} (1 lot = 65)` : 'Opt: Index tracking'}`
          );
        }
      }
    }
  }
}

async function main() {
  const st = loadJsonState(STATE_PATH, makeDefaultState);
  const dhan = isDhanConfigured() ? createDhanClient() : null;
  console.log(`[${BOT_NAME}] Starting (5-Book PAPER) | 3 Morning (1/d) + 2 Full-Day (3/d) | EMA30 | WICK SL ±${SL_BUFFER_PTS}p | TP +2x`);

  if (!OFFLINE && Date.now() - (st.lastBootPingAt || 0) > 30 * 60 * 1000) {
    st.lastBootPingAt = Date.now();
    saveJsonState(STATE_PATH, st);
    const sb = BOOKS.map((c) => {
      const b = st.books?.[c.key] || makeEmptyBook();
      return `${c.label}: ${b.wins}W/${b.trades - b.wins}L (${b.netFutRs >= 0 ? '+' : ''}₹${b.netFutRs})`;
    }).join(' | ');
    await notify(
      `🤖 NIFTY 1m 5-Book Paper Bot STARTED\n` +
      `Morning (1/d): +5p / +10p / +15p | Full Day (3/d): +5p / +10p\n` +
      `EMA30 ✅ | Prev-1m WICK SL (±${SL_BUFFER_PTS}p) | TP @ +2×\n` +
      `Scoreboard: ${sb}`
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
