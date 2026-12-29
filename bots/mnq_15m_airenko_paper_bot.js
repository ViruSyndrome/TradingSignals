#!/usr/bin/env node
'use strict';

require('dotenv').config();
const path = require('path');
const { calculateAIRenkoSupertrend } = require('../js/ai_renko_supertrend.js');
const { loadJsonState, saveJsonState, createNotifier } = require('../js/futures_bot_runtime.js');

const BOT_NAME = 'MNQ_15M_RENKO';
const SYMBOL = 'NQ=F';
const PT_MULT = 2; // MNQ = $2/pt
const FEE_PCT = 0.0002;
const POLL_MS = Number(process.env.MNQ_POLL_MS || 120000);
const STATE_PATH = path.join(__dirname, 'state_mnq_15m_airenko.json');

const BOOKS = [
  { key: 'bookA', label: '0.12%/Cap0.40%', brickPct: 0.0012, capPct: 0.0040 },
  { key: 'bookB', label: '0.20%/Cap0.40%', brickPct: 0.0020, capPct: 0.0040 },
];

const notify = createNotifier(BOT_NAME);

function makeEmptyBook() {
  return { pos: null, lastTrend: null, trades: 0, wins: 0, netUsd: 0, recentTrades: [] };
}

function makeDefaultState() {
  return {
    bot: BOT_NAME,
    symbol: SYMBOL,
    tf: '15m',
    lastProcessedTs: 0,
    lastClosePx: 0,
    books: { bookA: makeEmptyBook(), bookB: makeEmptyBook() },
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

async function closeBookPos(st, cfg, bk, exitPx, reason) {
  const p = bk.pos;
  if (!p) return;
  const gross = p.side === 'LONG' ? exitPx - p.entry : p.entry - exitPx;
  const netPts = gross - p.entry * FEE_PCT;
  const netUsd = +(netPts * PT_MULT).toFixed(2);
  bk.trades += 1;
  if (netUsd > 0) bk.wins += 1;
  bk.netUsd = +(bk.netUsd + netUsd).toFixed(2);
  bk.recentTrades.push({ side: p.side, entry: p.entry, exit: exitPx, netUsd, reason, at: new Date().toISOString() });
  if (bk.recentTrades.length > 30) bk.recentTrades.shift();
  bk.pos = null;
  const wr = ((bk.wins / bk.trades) * 100).toFixed(1);
  await notify(
    `${netUsd > 0 ? '✅' : '🛑'} [EXIT PAPER ${cfg.label}] MNQ 15m ${p.side} (${reason})\n` +
    `${p.entry.toFixed(2)} → ${exitPx.toFixed(2)} (${netUsd >= 0 ? '+' : ''}$${netUsd})\n` +
    `Stats: ${bk.wins}W/${bk.trades - bk.wins}L (${wr}%) | Net: ${bk.netUsd >= 0 ? '+' : ''}$${bk.netUsd}`
  );
}

async function scanOnce(st) {
  const bars = await fetchNq15mBars();
  if (bars.length < 50) return;

  if (!st.lastProcessedTs) {
    const tip = bars[bars.length - 1];
    st.lastProcessedTs = tip.t;
    st.lastClosePx = tip.close;
    for (const cfg of BOOKS) {
      const stArr = calculateAIRenkoSupertrend(bars, {
        atrLength: 14,
        baseFactor: 3,
        autoBrickSize: false,
        brickPct: cfg.brickPct,
        choppyFilterAdx: false,
      });
      st.books[cfg.key].lastTrend = stArr[stArr.length - 1]?.trend || null;
    }
    return;
  }

  const startIdx = bars.findIndex((b) => b.t > st.lastProcessedTs);
  if (startIdx < 0) return;

  for (const cfg of BOOKS) {
    const bk = st.books[cfg.key];
    const stArr = calculateAIRenkoSupertrend(bars, {
      atrLength: 14,
      baseFactor: 3,
      autoBrickSize: false,
      brickPct: cfg.brickPct,
      choppyFilterAdx: false,
    });

    for (let i = Math.max(20, startIdx); i < bars.length; i++) {
      const b = bars[i];
      const sig = stArr[i];
      if (!sig || !sig.trend) continue;

      if (bk.pos && cfg.capPct > 0) {
        if (bk.pos.side === 'LONG' && b.low <= bk.pos.entry * (1 - cfg.capPct)) {
          await closeBookPos(st, cfg, bk, +(bk.pos.entry * (1 - cfg.capPct)).toFixed(2), 'CAP_SL');
        } else if (bk.pos.side === 'SHORT' && b.high >= bk.pos.entry * (1 + cfg.capPct)) {
          await closeBookPos(st, cfg, bk, +(bk.pos.entry * (1 + cfg.capPct)).toFixed(2), 'CAP_SL');
        }
      }

      if (bk.lastTrend !== null && sig.trend !== bk.lastTrend) {
        if (bk.pos) await closeBookPos(st, cfg, bk, b.close, 'ST_FLIP');
        const side = sig.trend === 1 ? 'LONG' : 'SHORT';
        bk.pos = { side, entry: b.close, entryTs: b.t };
        await notify(
          `🟢 [ENTER PAPER ${cfg.label}] MNQ 15m ${side}\n` +
          `Entry: ${b.close.toFixed(2)} | Cap SL: ${(cfg.capPct * 100).toFixed(2)}% | $2/pt`
        );
      }
      bk.lastTrend = sig.trend;
    }
  }

  const tip = bars[bars.length - 1];
  st.lastProcessedTs = tip.t;
  st.lastClosePx = tip.close;
}

async function main() {
  const st = loadJsonState(STATE_PATH, makeDefaultState);
  console.log(`[${BOT_NAME}] Started (PAPER) | MNQ 15m (0.15%/0.40% & 0.20%/0.50%)`);
  await notify(`🤖 ${BOT_NAME} STARTED (PAPER)\nMNQ 15m ($2/pt): BookA 0.12%/Cap0.40% & BookB 0.20%/Cap0.40%`);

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
