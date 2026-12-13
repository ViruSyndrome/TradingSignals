'use strict';

/**
 * manual_binance_redbar_manager_bot.js — Manual Trade Takeover for Binance USD-M Futures (BTCUSDT & XAUUSDT)
 *
 * Watches Binance USD-M Futures positions every 15s, subtracts any bot-owned qty
 * (`ha-cci-btc-trader` on BTCUSDT), and adopts any manual BTCUSDT or XAUUSDT position.
 *
 * Reference Levels:
 *   - 30m First Red Bar (NY 16:00-17:00 mark reset, micro-doji <0.10% guard — exact match to TrendRunner UI):
 *       LONG:  T_k = fr.high + k * H   | Option B SL (before +1x): 5m close < fr.low
 *       SHORT: T_k = fr.low  - k * H   | Option B SL (before +1x): 5m close > fr.high
 *
 * Profit-Taking & Trailing Rules (after startStep):
 *   - +1x after entry: Arm Breakeven lock (entryPrice ± 0.12% fee cover)
 *   - +2x after entry: Book 50% partial slice (if both slices >= minQty & $6 notional) + lock +1x floor
 *   - +3x+ after entry: Ratchet trailing floor 1x behind (T_{maxStep - 1})
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const https = require('https');
const RedBarTrend = require('../archive/nov6-close/js/redbar_trend.js');
const { createBinanceFuturesTrade, env } = require('../js/binance_futures_trade.js');
const { createNotifier, loadJsonState, saveJsonState, completedBars } = require('../js/futures_bot_runtime.js');

const BOT_NAME = 'MANUAL_BINANCE_MGR';
const STATE_PATH = path.join(__dirname, 'state_manual_binance_mgr.json');
const BTC_BOT_STATE = path.join(__dirname, 'state_ha_cci_btc.json');
const ETH_BOT_STATE = path.join(__dirname, 'state_ai_renko_ethusdt.json');
const SYMBOLS = String(process.env.MANUAL_BINANCE_SYMBOLS || 'BTCUSDT,XAUUSDT,CLUSDT,NATGASUSDT,ETHUSDT')
  .split(',')
  .map((s) => s.trim().toUpperCase())
  .filter(Boolean);
const FAPI_BASE = env('BINANCE_FAPI_BASE', 'https://fapi.binance.com').replace(/\/$/, '');
const POLL_MS = Math.max(10000, Number(process.env.MANUAL_BINANCE_POLL_MS || 15000));
const ONCE = process.argv.includes('--once');
const OFFLINE = process.argv.includes('--offline');
const AUTO_TRADE = !OFFLINE && Boolean(env('BINANCE_API_KEY') && env('BINANCE_API_SECRET'))
  && String(process.env.MANUAL_BINANCE_AUTO_TRADE || 'true').toLowerCase() === 'true';

const RED_CFG = {
  dayMode: 'ny',
  bandStyle: 'sessionFib',
  markWindow: { timeZone: 'America/New_York', startHour: 16, startMinute: 0, endHour: 17, endMinute: 0 },
  barMs: 30 * 60000,
};

const rawNotify = createNotifier(BOT_NAME);
const notify = async (msg) => {
  if (OFFLINE) {
    console.log(`[${BOT_NAME}][OFFLINE] ${String(msg).replace(/\n/g, ' | ')}`);
    return;
  }
  return rawNotify(msg);
};

function makeDefaultState() {
  return {
    bot: BOT_NAME,
    managed: {},
    closedTrades: [],
    lastPollIso: '',
  };
}

function fetchFapiKlines(symbol, interval, limit = 150) {
  return new Promise((resolve, reject) => {
    const url = `${FAPI_BASE}/fapi/v1/klines?symbol=${symbol}&interval=${interval}&limit=${limit}`;
    https.get(url, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try {
          const raw = JSON.parse(data);
          if (!Array.isArray(raw)) return reject(new Error(raw?.msg || 'Bad klines response'));
          resolve(raw.map((k) => ({ t: Number(k[0]), o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] })));
        } catch (e) { reject(e); }
      });
    }).on('error', reject);
  });
}

function getBotOwnedBinanceSlice(symbol) {
  const stateFile = symbol === 'BTCUSDT' ? BTC_BOT_STATE : symbol === 'ETHUSDT' ? ETH_BOT_STATE : null;
  if (!stateFile) return { side: null, qty: 0 };
  try {
    if (!fs.existsSync(stateFile)) return { side: null, qty: 0 };
    const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const lp = raw?.livePos;
    if (lp && lp.liveOrderPlaced && Number(lp.qty) > 0) {
      return { side: lp.side, qty: Number(lp.qty) };
    }
  } catch (_) {}
  return { side: null, qty: 0 };
}

const BE_FEE_PCT = 0.0022; // 0.22% cushion covers 0.10% RT taker fee + slippage

function capRedBarForGrid(fr, entryPx) {
  if (!fr || !(fr.high > fr.low) || !(entryPx > 0)) return fr;
  const H = fr.high - fr.low;
  const maxH = entryPx * 0.025;
  if (H <= maxH) return fr;
  const mid = (fr.high + fr.low) / 2;
  return { ...fr, high: +(mid + maxH / 2).toFixed(4), low: +(mid - maxH / 2).toFixed(4) };
}

function targetLevel(fr, side, k) {
  const H = Math.max(1e-4, fr.high - fr.low);
  return +(side === 'LONG' ? fr.high + k * H : fr.low - k * H).toFixed(4);
}

function gridLine(fr, n) {
  const H = Math.max(1e-4, fr.high - fr.low);
  if (n <= 0) return +(fr.low + n * H).toFixed(4);
  return +(fr.high + (n - 1) * H).toFixed(4);
}

function computeRelativeGrid(fr, side, entryPx) {
  const H = Math.max(1e-4, fr.high - fr.low);
  const minTargetDist = Math.max(0.35 * H, entryPx * 0.0025);
  let baseGridN;
  if (side === 'LONG') {
    const minT = entryPx + minTargetDist;
    baseGridN = minT <= fr.low
      ? Math.ceil((minT - fr.low) / H)
      : Math.max(1, Math.ceil((minT - fr.high) / H) + 1);
  } else {
    const maxT = entryPx - minTargetDist;
    baseGridN = maxT >= fr.high
      ? Math.floor((maxT - fr.high) / H) + 1
      : Math.min(0, Math.floor((maxT - fr.low) / H));
  }

  let slGridN;
  if (side === 'LONG') {
    const maxSl = entryPx - 0.25 * H;
    slGridN = maxSl >= fr.high
      ? Math.floor((maxSl - fr.high) / H) + 1
      : Math.min(0, Math.floor((maxSl - fr.low) / H));
  } else {
    const minSl = entryPx + 0.25 * H;
    slGridN = minSl <= fr.low
      ? Math.ceil((minSl - fr.low) / H)
      : Math.max(1, Math.ceil((minSl - fr.high) / H) + 1);
  }
  return { baseGridN, slGridN };
}

function targetLevelForPos(m, fr, k) {
  if (m && m.baseGridN != null) {
    const n = m.baseGridN + (m.side === 'LONG' ? (k - 1) : -(k - 1));
    return gridLine(fr, n);
  }
  return targetLevel(fr, m.side, k);
}

function optionBSlLevel(m, fr) {
  if (m && m.slGridN != null) {
    return gridLine(fr, m.slGridN);
  }
  if ((m.startStep || 0) >= 1) {
    return targetLevel(fr, m.side, m.startStep - 1);
  }
  return m.useMidEntryGuard
    ? (m.side === 'LONG' ? fr.low : fr.high)
    : m.fallbackSl;
}

function evaluateBinanceRedBarStep(m, { price, fr, lastClosed5m, minQty = 0.001, stepSize = 0.001 }) {
  const actions = [];
  let changed = false;
  if (!fr || !(fr.high > fr.low) || !(price > 0)) return { actions, changed };

  const side = m.side;
  for (let k = m.maxStep + 1; k <= 12; k++) {
    const lvl = targetLevelForPos(m, fr, k);
    const hit = side === 'LONG' ? price >= lvl : price <= lvl;
    if (!hit) break;
    m.maxStep = k;
    changed = true;
  }

  const stepsGained = m.maxStep - (m.startStep || 0);
  let justArmedBe = false;
  if (stepsGained >= 1 && !m.beArmed && m.entryPrice > 0) {
    const bePrice = side === 'LONG' ? m.entryPrice * (1 + BE_FEE_PCT) : m.entryPrice * (1 - BE_FEE_PCT);
    const pastBe = side === 'LONG' ? price > bePrice : price < bePrice;
    if (pastBe) {
      m.beArmed = true;
      justArmedBe = true;
      changed = true;
    }
  }

  if (stepsGained >= 2) {
    const newFloor = targetLevelForPos(m, fr, m.maxStep - 1);
    if (m.trailFloor == null || (side === 'LONG' ? newFloor > m.trailFloor : newFloor < m.trailFloor)) {
      m.trailFloor = newFloor;
      changed = true;
    }
    if (!m.tp2Done) {
      const half = Math.floor((m.qty * 0.5) / stepSize) * stepSize;
      const rem = m.qty - half;
      if (half >= minQty && rem >= minQty && half * price >= 6 && rem * price >= 6) {
        m.tp2Done = true;
        actions.push({ type: 'PARTIAL_CLOSE', qty: +half.toFixed(6), reason: 'TP_2X_50PCT' });
        return { actions, changed };
      }
    }
  }

  if (m.trailFloor != null) {
    const hitFloor = side === 'LONG' ? price <= m.trailFloor : price >= m.trailFloor;
    if (hitFloor) {
      actions.push({ type: 'FULL_EXIT', qty: m.qty, reason: `TRAIL_${m.maxStep - 1}X_FLOOR` });
      return { actions, changed };
    }
  }

  if (m.beArmed && !justArmedBe && m.entryPrice > 0) {
    const bePrice = side === 'LONG' ? m.entryPrice * (1 + BE_FEE_PCT) : m.entryPrice * (1 - BE_FEE_PCT);
    const hitBe = side === 'LONG' ? price <= bePrice : price >= bePrice;
    if (hitBe) {
      actions.push({ type: 'FULL_EXIT', qty: m.qty, reason: 'BE_FEE_LOCK' });
      return { actions, changed };
    }
  }

  if (!m.beArmed && lastClosed5m && lastClosed5m.t > (m.lastSlBarTs || 0)) {
    m.lastSlBarTs = lastClosed5m.t;
    const slLvl = optionBSlLevel(m, fr);
    const edgeInvalid = side === 'LONG' ? lastClosed5m.c < slLvl : lastClosed5m.c > slLvl;
    if (edgeInvalid) {
      actions.push({ type: 'FULL_EXIT', qty: m.qty, reason: 'OPTION_B_5M_REDBAR_SL' });
      return { actions, changed };
    }
  }

  return { actions, changed };
}

const klineCache = {};
async function getSymbolContext(symbol) {
  const now = Date.now();
  const c = klineCache[symbol];
  if (!c || now >= c.nextRefreshAt) {
    const bars30 = completedBars(await fetchFapiKlines(symbol, '30m', 120), '30m');
    const bars5 = completedBars(await fetchFapiKlines(symbol, '5m', 60), '5m');
    const last30 = bars30[bars30.length - 1];
    let fr = null;
    const baseTs = last30 ? last30.t : now;
    for (let dBack = 0; dBack <= 4 && !fr; dBack++) {
      const dKey = RedBarTrend.dayKey(baseTs - dBack * 86400000, 'ny');
      fr = RedBarTrend.firstRedBarOfSession(bars30, dKey, { ...RED_CFG, asOfTs: now });
    }
    const last5T = bars5[bars5.length - 1]?.t || now;
    klineCache[symbol] = { fr, lastClosed5m: bars5[bars5.length - 1] || null, nextRefreshAt: last5T + 5 * 60000 + 2000 };
  }
  return klineCache[symbol];
}

async function pollOnce(trader, state) {
  state.lastPollIso = new Date().toISOString();

  for (const sym of SYMBOLS) {
    const rows = await trader.getPositionRisk(sym);
    const row = (rows || []).find((r) => Math.abs(parseFloat(r.positionAmt || 0)) > 0) || rows?.[0];
    const rawAmt = parseFloat(row?.positionAmt || 0);
    const botSlice = getBotOwnedBinanceSlice(sym);
    const posSide = rawAmt > 0 ? 'LONG' : rawAmt < 0 ? 'SHORT' : null;
    const manualQty = !posSide
      ? 0
      : (botSlice.side === posSide ? Math.max(0, +(Math.abs(rawAmt) - botSlice.qty).toFixed(6)) : Math.abs(rawAmt));

    if (!(manualQty > 0)) {
      if (state.managed[sym]) {
        await notify(`ℹ️ ${sym} manual position closed on Binance — manager cleared.`);
        delete state.managed[sym];
      }
      continue;
    }

    const ctx = await getSymbolContext(sym);
    let m = state.managed[sym];
    const rawFr = ctx?.fr || (m?.frHigh > m?.frLow ? { high: m.frHigh, low: m.frLow } : null);
    if (!rawFr) continue;

    const markPx = parseFloat(row?.markPrice || 0) || (await trader.getMarkPrice(sym));
    const entryPx = parseFloat(row?.entryPrice || markPx);
    const activeFr = capRedBarForGrid(rawFr, entryPx);
    const filters = await trader.getExchangeFilters(sym);
    const H = Math.max(1e-4, activeFr.high - activeFr.low);

    if (!m || m.side !== posSide) {
      const { baseGridN, slGridN } = computeRelativeGrid(activeFr, posSide, entryPx);
      m = {
        sym,
        side: posSide,
        qty: manualQty,
        entryPrice: entryPx,
        baseGridN,
        slGridN,
        frHigh: activeFr.high,
        frLow: activeFr.low,
        startStep: 0,
        maxStep: 0,
        beArmed: false,
        tp2Done: false,
        trailFloor: null,
        lastSlBarTs: ctx.lastClosed5m?.t || 0,
        lastStatusBarTs: ctx.lastClosed5m?.t || 0,
        adoptedAt: new Date().toISOString(),
      };
      state.managed[sym] = m;
      const t1 = targetLevelForPos(m, activeFr, 1);
      const t2 = targetLevelForPos(m, activeFr, 2);
      const slTxt = `5m close ${posSide === 'LONG' ? '<' : '>'} $${optionBSlLevel(m, activeFr)}`;
      await notify(
        `🤝 Adopted Manual ${sym} ${posSide} (Qty: ${manualQty} @ $${entryPx})\n` +
        `30m Red Bar: $${activeFr.low}–$${activeFr.high} (H=$${H.toFixed(2)})\n` +
        `Next: +1× $${t1} (BE) · +2× $${t2} (50% + Trail)\n` +
        `Option B SL: ${slTxt}`
      );
      continue;
    }

    m.qty = manualQty;
    m.entryPrice = entryPx;
    if (m.baseGridN == null) {
      const { baseGridN, slGridN } = computeRelativeGrid(activeFr, m.side, m.entryPrice);
      m.baseGridN = baseGridN;
      m.slGridN = slGridN;
      delete m.anchorPrice;
      if (!m.beArmed) {
        m.startStep = 0;
        m.maxStep = 0;
      }
    }
    const prevStep = m.maxStep;
    const { actions } = evaluateBinanceRedBarStep(m, {
      price: markPx,
      fr: activeFr,
      lastClosed5m: ctx.lastClosed5m,
      minQty: filters.minQty,
      stepSize: filters.stepSize,
    });

    if (m.maxStep > prevStep && actions.length === 0) {
      const nextK = m.maxStep + 1;
      const nextLvl = targetLevelForPos(m, activeFr, nextK);
      await notify(
        `🎯 ${sym} ${m.side} hit +${m.maxStep}× ($${targetLevelForPos(m, activeFr, m.maxStep)})!\n` +
        `Next: +${nextK}× @ $${nextLvl} | Mark: $${markPx}\n` +
        `BE Armed: ${m.beArmed ? '✅' : 'No'} | Trail Floor: ${m.trailFloor ? `$${m.trailFloor}` : 'None'}`
      );
    } else if (actions.length === 0 && ctx.lastClosed5m && ctx.lastClosed5m.t > (m.lastStatusBarTs || 0)) {
      m.lastStatusBarTs = ctx.lastClosed5m.t;
      const nextK = m.maxStep + 1;
      const nextLvl = targetLevelForPos(m, activeFr, nextK);
      const upnl = parseFloat(row?.unRealizedProfit || 0);
      const guard = m.trailFloor != null
        ? `Trail $${m.trailFloor}`
        : m.beArmed
          ? `BE $${(m.side === 'LONG' ? m.entryPrice * (1 + BE_FEE_PCT) : m.entryPrice * (1 - BE_FEE_PCT)).toFixed(2)}`
          : `5m close ${m.side === 'LONG' ? '<' : '>'} $${optionBSlLevel(m, activeFr)}`;
      await notify(
        `📊 ${sym} ${m.side} (${m.qty}) | Entry $${m.entryPrice} → $${markPx} (${upnl >= 0 ? '+' : ''}$${upnl.toFixed(2)})\n` +
        `Step: ${m.maxStep}× → Next +${nextK}× @ $${nextLvl} | Guard: ${guard}`
      );
    }

    for (const act of actions) {
      if (!AUTO_TRADE) continue;
      const res = await trader.closeBotSlice({ symbol: sym, side: m.side, quantity: act.qty });
      if (res.ok && res.closedQty > 0) {
        await notify(
          `${act.type === 'FULL_EXIT' ? '🏁' : '💰'} ${act.type} ${sym} ${m.side} (Qty: ${res.closedQty})\n` +
          `Reason: ${act.reason} | Mark: $${markPx}`
        );
        if (act.type === 'FULL_EXIT') {
          state.closedTrades.push({ sym, side: m.side, reason: act.reason, maxStep: m.maxStep, at: new Date().toISOString() });
          if (state.closedTrades.length > 50) state.closedTrades = state.closedTrades.slice(-50);
          delete state.managed[sym];
        } else {
          m.qty = Math.max(0, +(m.qty - res.closedQty).toFixed(6));
        }
      } else {
        await notify(`⚠️ Binance CLOSE Skipped/Failed for ${sym} (${act.reason})`);
      }
    }
  }
}

async function main() {
  const state = loadJsonState(STATE_PATH, makeDefaultState);
  if (!state.managed) state.managed = {};
  if (!state.closedTrades) state.closedTrades = [];

  if (OFFLINE) {
    console.log(`[${BOT_NAME}] Offline ready (SYMBOLS=${SYMBOLS.join(',')}, AUTO_TRADE=${AUTO_TRADE})`);
    return;
  }
  if (!env('BINANCE_API_KEY') || !env('BINANCE_API_SECRET')) {
    console.error(`[${BOT_NAME}] Binance keys missing — exiting.`);
    process.exit(1);
  }

  const trader = createBinanceFuturesTrade();
  const bootLines = [];
  for (const sym of SYMBOLS) {
    try {
      const ctx = await getSymbolContext(sym);
      const px = await trader.getMarkPrice(sym);
      if (ctx?.fr) {
        bootLines.push(`${sym} ($${px}): 30m Red $${ctx.fr.low}–$${ctx.fr.high} | +1× $${targetLevel(ctx.fr, 'LONG', 1)} / -1× $${targetLevel(ctx.fr, 'SHORT', 1)}`);
      }
    } catch (e) {
      console.error(`[${BOT_NAME}] Boot level err (${sym}):`, e.message);
    }
  }
  console.log(`[${BOT_NAME}] Online | SYMBOLS=${SYMBOLS.join(',')} | Poll=${POLL_MS}ms`);
  await notify(
    `🤖 Online — Watching manual Binance Perps (${SYMBOLS.join(', ')}) with 30m Red Bar + Option B + 1×/2×/3× exits` +
    (bootLines.length ? `\n${bootLines.join('\n')}` : '')
  );

  const tick = async () => {
    try {
      await pollOnce(trader, state);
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

module.exports = {
  targetLevel,
  gridLine,
  computeRelativeGrid,
  targetLevelForPos,
  optionBSlLevel,
  evaluateBinanceRedBarStep,
};
