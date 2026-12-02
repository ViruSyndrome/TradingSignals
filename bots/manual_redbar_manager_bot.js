'use strict';

/**
 * manual_redbar_manager_bot.js — Manual Trade Takeover Bot (Option B + Lot-Aware Mode C Exits)
 *
 * Watches Dhan live positions every 15s, skips positions owned by AI Renko / Patrick bots,
 * and adopts any manual NIFTY/SENSEX Call or Put position you enter.
 *
 * Reference Levels:
 *   - Underlying Index (NIFTY / SENSEX) 5m First Red Bar (same lines as TrendRunner 5m chart):
 *       CE (LONG):  T_k = fr.high + k * H   | Option B SL (before +1x): 5m close < fr.low
 *       PE (SHORT): T_k = fr.low  - k * H   | Option B SL (before +1x): 5m close > fr.high
 *
 * Lot-Aware Exit & Trailing Rules:
 *   - 1 Lot:   +1x -> Breakeven option lock | +2x -> lock +1x Spot floor | +k(>=3)x -> lock +(k-1)x
 *   - 2 Lots:  +1x -> Breakeven lock        | +2x -> book 1 lot (50%) + lock +1x on runner (+k -> k-1)
 *   - 3+ Lots: +1x -> book ~1/3 + BE lock   | +2x -> book ~1/3 + lock +1x | runner trails 1x behind
 *   - Intraday (MIS): auto-exits at 15:20 IST (before Dhan 15:25 RMS squareoff).
 */

require('dotenv').config();
const fs = require('fs');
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
  executeOptionSwingOrder,
  createDhanClient,
  isDhanConfigured,
} = require('../js/futures_bot_runtime.js');

const BOT_NAME = 'MANUAL_REDBAR_MGR';
const STATE_PATH = path.join(__dirname, 'state_manual_redbar_mgr.json');
const BOT_STATE_FILES = [
  path.join(__dirname, 'state_ai_renko_st.json'),
  path.join(__dirname, 'state_ai_renko_sensex_st.json'),
  path.join(__dirname, 'state_patrick_futures.json'),
];

const ONCE = process.argv.includes('--once');
const OFFLINE = process.argv.includes('--offline');
const AUTO_TRADE = !OFFLINE && String(process.env.MANUAL_MGR_AUTO_TRADE || 'true').toLowerCase() === 'true';
const POLL_MS = Math.max(10000, Number(process.env.MANUAL_MGR_POLL_MS || 15000));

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
    managed: {}, // key: `${securityId}:${productType}`
    closedTrades: [],
    lastPollIso: '',
  };
}

function getBotOwnedSecurityIds() {
  const owned = new Set();
  for (const fp of BOT_STATE_FILES) {
    try {
      if (!fs.existsSync(fp)) continue;
      const raw = JSON.parse(fs.readFileSync(fp, 'utf8'));
      const candidates = [
        raw?.modeC?.pos,
        raw?.pos,
        ...(raw?.bySymbol ? Object.values(raw.bySymbol).map((x) => x?.pos) : []),
      ];
      for (const p of candidates) {
        if (p && p.liveOrderPlaced && p.optSecurityId) {
          owned.add(String(p.optSecurityId));
        }
      }
    } catch (_) {}
  }
  return owned;
}

function parseDhanOptionPosition(p) {
  const qty = Number(p?.netQty || 0);
  if (!(qty > 0)) return null;
  const seg = String(p?.exchangeSegment || '').toUpperCase();
  if (seg !== 'NSE_FNO' && seg !== 'BSE_FNO') return null;
  const symText = String(p?.tradingSymbol || '').toUpperCase();
  const sym = symText.startsWith('SENSEX') ? 'SENSEX' : symText.startsWith('NIFTY') ? 'NIFTY' : null;
  if (!sym) return null;
  const optType = String(p?.drvOptionType || '').toUpperCase();
  const isCall = optType === 'CALL' || /-CE$/i.test(symText);
  const isPut = optType === 'PUT' || /-PE$/i.test(symText);
  if (!isCall && !isPut) return null;
  const lotQty = sym === 'SENSEX' ? 20 : 65;
  const lots = Math.max(1, Math.round(qty / lotQty));
  const buyAvg = Number(p?.buyAvg || p?.costPrice || 0);
  const liveOptLtp = (buyAvg > 0 && p?.unrealizedProfit != null)
    ? Math.max(0.05, +(buyAvg + Number(p.unrealizedProfit) / qty).toFixed(2))
    : 0;
  // If re-entering the same strike intraday, Dhan buyAvg blends earlier closed trades; prefer liveOptLtp at adoption
  const isReentry = Number(p?.dayBuyQty || qty) > qty;
  const entryOpt = (isReentry && liveOptLtp > 0) ? liveOptLtp : buyAvg;
  return {
    key: `${p.securityId}:${String(p.productType || 'INTRADAY').toUpperCase()}`,
    securityId: String(p.securityId),
    tradingSymbol: p.tradingSymbol,
    exchangeSegment: seg,
    productType: String(p.productType || 'INTRADAY').toUpperCase(),
    sym,
    side: isCall ? 'LONG' : 'SHORT',
    qty,
    lotQty,
    lots,
    entryOpt,
    liveOptLtp,
  };
}

function targetLevel(fr, side, k) {
  const H = Math.max(1, fr.high - fr.low);
  return +(side === 'LONG' ? fr.high + k * H : fr.low - k * H).toFixed(2);
}

function gridLine(fr, n) {
  const H = Math.max(1, fr.high - fr.low);
  if (n <= 0) return +(fr.low + n * H).toFixed(2);
  return +(fr.high + (n - 1) * H).toFixed(2);
}

function computeRelativeGrid(fr, side, entrySpot) {
  const H = Math.max(1, fr.high - fr.low);
  let baseGridN = side === 'LONG' ? 2 : -1;
  if (side === 'LONG') {
    const minT = entrySpot + 0.35 * H;
    for (let n = -20; n <= 30; n++) {
      if (gridLine(fr, n) >= minT) { baseGridN = n; break; }
    }
  } else {
    const maxT = entrySpot - 0.35 * H;
    for (let n = 30; n >= -20; n--) {
      if (gridLine(fr, n) <= maxT) { baseGridN = n; break; }
    }
  }
  let slGridN = side === 'LONG' ? 0 : 1;
  if (side === 'LONG') {
    const maxSl = entrySpot - 0.25 * H;
    for (let n = 30; n >= -20; n--) {
      if (gridLine(fr, n) <= maxSl) { slGridN = n; break; }
    }
  } else {
    const minSl = entrySpot + 0.25 * H;
    for (let n = -20; n <= 30; n++) {
      if (gridLine(fr, n) >= minSl) { slGridN = n; break; }
    }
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
  return m.useMidEntryGuard
    ? (m.side === 'LONG' ? fr.low : fr.high)
    : m.fallbackSlSpot;
}

/**
 * Pure step evaluator for unit testing and live position management.
 * Returns { actions: [{ type: 'PARTIAL_SELL' | 'FULL_EXIT', lots, reason }], stateChanged }
 */
function evaluateManualRedBarStep(m, { spot, optLtp, fr, lastClosed5m, istMins }) {
  const actions = [];
  let changed = false;
  if (!fr || !(fr.high > fr.low) || !(spot > 0)) return { actions, changed };

  const H = fr.high - fr.low;
  const side = m.side;

  // 1. Check stepped target progression (1x, 2x, 3x, ...)
  for (let k = m.maxStep + 1; k <= 12; k++) {
    const lvl = targetLevelForPos(m, fr, k);
    const hit = side === 'LONG' ? spot >= lvl : spot <= lvl;
    if (!hit) break;
    m.maxStep = k;
    changed = true;
  }

  // 2. Arm BE & lot-aware partial TP ONLY after advancing past startStep (never on the entry bar itself)
  const stepsGained = m.maxStep - (m.startStep || 0);
  if (stepsGained >= 1 && !m.beArmed) {
    m.beArmed = true;
    changed = true;
    if (m.initialLots >= 3 && !m.tp1Done && m.lots > 1) {
      const sellLots = Math.min(m.lots - 1, Math.max(1, Math.floor(m.initialLots / 3)));
      m.tp1Done = true;
      actions.push({ type: 'PARTIAL_SELL', lots: sellLots, reason: 'TP_1X_PARTIAL', step: m.maxStep });
      return { actions, changed };
    }
  }

  if (stepsGained >= 2) {
    const newFloor = targetLevelForPos(m, fr, m.maxStep - 1);
    if (m.spotFloor == null || (side === 'LONG' ? newFloor > m.spotFloor : newFloor < m.spotFloor)) {
      m.spotFloor = newFloor;
      changed = true;
    }
    if (!m.tp2Done && m.lots >= 2) {
      const sellLots = m.initialLots === 2
        ? 1
        : Math.min(m.lots - 1, Math.max(1, Math.floor(m.initialLots / 3)));
      if (sellLots > 0) {
        m.tp2Done = true;
        actions.push({ type: 'PARTIAL_SELL', lots: sellLots, reason: 'TP_2X_PARTIAL', step: m.maxStep });
        return { actions, changed };
      }
    }
  }

  // 3. Full Exit Checks (Trail Floor, BE Opt Lock, Option B 5m Red Bar SL, Intraday 15:20 EOD)
  if (m.spotFloor != null) {
    const hitFloor = side === 'LONG' ? spot <= m.spotFloor : spot >= m.spotFloor;
    if (hitFloor) {
      actions.push({ type: 'FULL_EXIT', lots: m.lots, reason: `TRAIL_${m.maxStep - 1}X_FLOOR` });
      return { actions, changed };
    }
  }

  if (m.beArmed && optLtp > 0 && m.entryOpt > 0 && optLtp <= m.entryOpt) {
    actions.push({ type: 'FULL_EXIT', lots: m.lots, reason: 'BE_OPT_LOCK' });
    return { actions, changed };
  }

  if (!m.beArmed && lastClosed5m && lastClosed5m.t > (m.lastSlBarTs || 0)) {
    m.lastSlBarTs = lastClosed5m.t;
    const slLvl = optionBSlLevel(m, fr);
    const edgeInvalid = side === 'LONG' ? lastClosed5m.c < slLvl : lastClosed5m.c > slLvl;
    if (edgeInvalid) {
      actions.push({ type: 'FULL_EXIT', lots: m.lots, reason: 'OPTION_B_5M_REDBAR_SL' });
      return { actions, changed };
    }
  }

  if (m.productType === 'INTRADAY' && istMins >= 920) {
    actions.push({ type: 'FULL_EXIT', lots: m.lots, reason: 'INTRADAY_EOD_1520' });
    return { actions, changed };
  }

  return { actions, changed };
}

async function fetchOptionLtp(dhan, pos) {
  if (pos.liveOptLtp > 0) return pos.liveOptLtp;
  try {
    if (typeof dhan.getLtp === 'function') {
      const q = await dhan.getLtp({ [pos.exchangeSegment]: [Number(pos.securityId)] });
      const node = q?.[pos.exchangeSegment]?.[String(pos.securityId)];
      const lp = Number(node?.last_price || node?.ltp || 0);
      if (lp > 0) return lp;
    }
  } catch (_) {}
  return 0;
}

const cachedBars5m = {};
async function getCached5mAndSpot(dhan, sym, dayStr) {
  const now = Date.now();
  const c = cachedBars5m[sym];
  const needBars = !c || c.day !== dayStr || now >= (c.nextBarAt || 0);
  let bars5m = c?.bars5m || [];
  let fr = (c && c.day === dayStr && !c.isFallbackFr) ? c.fr : null;
  let isFallbackFr = false;
  if (needBars) {
    bars5m = completedBars(await fetchSymbolBars(dhan, sym, '5m', 5), 5 * 60000);
    if (!fr) fr = RedBarTrend.firstRedBarOfSession(bars5m, dayStr, { dayMode: 'ist', barMs: 5 * 60000 });
    if (!fr) {
      const days = [...new Set(bars5m.map((b) => RedBarTrend.dayKey(b.t, 'ist')))].sort();
      const prevDay = days.filter((d) => d < dayStr).pop();
      if (prevDay) {
        fr = RedBarTrend.firstRedBarOfSession(bars5m, prevDay, { dayMode: 'ist', barMs: 5 * 60000 });
        isFallbackFr = Boolean(fr);
      }
    }
    const lastT = bars5m[bars5m.length - 1]?.t || now;
    const next5mClose = Math.floor(now / 300000) * 300000 + 302000;
    const nextBarAt = isFallbackFr ? next5mClose : (lastT + 2 * 5 * 60000 + 2000);
    cachedBars5m[sym] = { day: dayStr, bars5m, fr, isFallbackFr, nextBarAt };
  } else {
    isFallbackFr = Boolean(c?.isFallbackFr);
  }
  let spot = 0;
  try { spot = await getSpotLtp(dhan, sym); } catch (_) {}
  if (!(spot > 0)) spot = bars5m[bars5m.length - 1]?.c || 0;
  return { fr, isFallbackFr, spot, lastClosed5m: bars5m[bars5m.length - 1] || null };
}

async function pollOnce(dhan, state) {
  const clk = getIstClock();
  state.lastPollIso = new Date().toISOString();
  if (!clk.isOpen) return;

  const ownedByBots = getBotOwnedSecurityIds();
  const rawPositions = await dhan.getPositions();
  const manualList = (Array.isArray(rawPositions) ? rawPositions : [])
    .map(parseDhanOptionPosition)
    .filter((p) => p && !ownedByBots.has(p.securityId));

  const activeKeys = new Set(manualList.map((p) => p.key));

  // Clear positions closed manually in Dhan
  for (const k of Object.keys(state.managed)) {
    if (!activeKeys.has(k)) {
      const prev = state.managed[k];
      await notify(`ℹ️ ${prev.tradingSymbol} closed manually on Dhan — manager cleared.`);
      delete state.managed[k];
    }
  }

  if (manualList.length === 0) return;

  // Cache spot + 5m Red Bar per symbol for this poll (5m bars refreshed only on bar close)
  const symCtx = {};
  for (const sym of [...new Set(manualList.map((p) => p.sym))]) {
    try {
      symCtx[sym] = await getCached5mAndSpot(dhan, sym, clk.dateStr);
    } catch (e) {
      console.error(`[${BOT_NAME}] Failed 5m context for ${sym}: ${e.message}`);
    }
  }

  for (const p of manualList) {
    const ctx = symCtx[p.sym];
    if (!ctx || !ctx.fr || !(ctx.spot > 0)) continue;

    let m = state.managed[p.key];
    if (!m) {
      const H = Math.max(1, ctx.fr.high - ctx.fr.low);
      const { baseGridN, slGridN } = computeRelativeGrid(ctx.fr, p.side, ctx.spot);
      m = {
        ...p,
        initialLots: p.lots,
        entrySpot: ctx.spot,
        baseGridN,
        slGridN,
        frHigh: ctx.fr.high,
        frLow: ctx.fr.low,
        isFallbackFr: Boolean(ctx.isFallbackFr),
        startStep: 0,
        maxStep: 0,
        beArmed: false,
        tp1Done: false,
        tp2Done: false,
        spotFloor: null,
        lastSlBarTs: ctx.lastClosed5m?.t || 0,
        adoptedAt: new Date().toISOString(),
      };
      state.managed[p.key] = m;
      const t1 = targetLevelForPos(m, ctx.fr, 1);
      const t2 = targetLevelForPos(m, ctx.fr, 2);
      const slTxt = `5m close ${p.side === 'LONG' ? '<' : '>'} ${optionBSlLevel(m, ctx.fr)}`;
      await notify(
        `🤝 Adopted Manual ${p.tradingSymbol} (${p.lots} lot${p.lots > 1 ? 's' : ''}, ${p.productType})\n` +
        `Entry Opt: ₹${p.entryOpt.toFixed(1)} | ${p.sym} Spot: ${ctx.spot.toFixed(1)}\n` +
        `5m Red Bar: ${ctx.fr.low.toFixed(1)}–${ctx.fr.high.toFixed(1)} (H=${H.toFixed(1)})${ctx.isFallbackFr ? ' [Prior Session — awaiting today 5m Red]' : ''}\n` +
        `Next: +1× ${t1} (BE) · +2× ${t2} (${p.lots >= 2 ? 'Partial+Trail' : 'Lock'})\n` +
        `Option B SL: ${slTxt}`
      );
      continue; // Never evaluate exit on the exact adoption poll
    } else {
      m.qty = p.qty;
      m.lots = p.lots;
      if ((m.isFallbackFr && !ctx.isFallbackFr && !m.beArmed && m.maxStep === 0) || m.baseGridN == null) {
        const { baseGridN, slGridN } = computeRelativeGrid(ctx.fr, m.side, m.entrySpot || ctx.spot);
        m.baseGridN = baseGridN;
        m.slGridN = slGridN;
        m.frHigh = ctx.fr.high;
        m.frLow = ctx.fr.low;
        m.isFallbackFr = Boolean(ctx.isFallbackFr);
      }
    }

    const optLtp = await fetchOptionLtp(dhan, p);
    const prevStep = m.maxStep;
    const { actions } = evaluateManualRedBarStep(m, {
      spot: ctx.spot,
      optLtp,
      fr: ctx.fr,
      lastClosed5m: ctx.lastClosed5m,
      istMins: clk.mins,
    });

    if (m.maxStep > prevStep && actions.length === 0) {
      const nextK = m.maxStep + 1;
      const nextLvl = targetLevelForPos(m, ctx.fr, nextK);
      const dist = Math.abs(nextLvl - ctx.spot).toFixed(1);
      await notify(
        `🎯 ${p.tradingSymbol} hit +${m.maxStep}× (${targetLevelForPos(m, ctx.fr, m.maxStep)})!\n` +
        `Next: +${nextK}× @ ${nextLvl} (${dist}p away) | Opt LTP: ${optLtp > 0 ? `₹${optLtp.toFixed(1)}` : 'N/A'}\n` +
        `BE Lock: ${m.beArmed ? `₹${m.entryOpt.toFixed(1)} ✅` : 'Pending +1×'} | Spot Trail: ${m.spotFloor || 'None'}`
      );
    } else if (actions.length === 0 && ctx.lastClosed5m && ctx.lastClosed5m.t > (m.lastStatusBarTs || 0)) {
      m.lastStatusBarTs = ctx.lastClosed5m.t;
      const nextK = m.maxStep + 1;
      const nextLvl = targetLevelForPos(m, ctx.fr, nextK);
      const dist = Math.abs(nextLvl - ctx.spot).toFixed(1);
      const estRs = (optLtp > 0 && m.entryOpt > 0) ? Math.round((optLtp - m.entryOpt) * p.qty) : null;
      const pnlTxt = estRs != null ? `${estRs >= 0 ? '+' : ''}₹${estRs}` : 'N/A';
      const slLine = m.spotFloor != null
        ? `Spot Trail ${m.spotFloor}`
        : m.beArmed
          ? `Opt BE ₹${m.entryOpt.toFixed(1)}`
          : `5m close ${p.side === 'LONG' ? '<' : '>'} ${optionBSlLevel(m, ctx.fr)}`;
      await notify(
        `📊 ${p.tradingSymbol} (${p.lots} lot${p.lots > 1 ? 's' : ''}) | Opt: ₹${m.entryOpt.toFixed(1)} → ${optLtp > 0 ? `₹${optLtp.toFixed(1)}` : 'N/A'} (${pnlTxt})\n` +
        `${p.sym} Spot: ${ctx.spot.toFixed(1)} | Step: ${m.maxStep}× → Next +${nextK}× @ ${nextLvl} (${dist}p away)\n` +
        `Active Guard: ${slLine}`
      );
    }

    for (const act of actions) {
      const ord = await executeOptionSwingOrder(dhan, {
        autoTrade: AUTO_TRADE,
        securityId: p.securityId,
        exchangeSegment: p.exchangeSegment,
        txType: 'SELL',
        lots: act.lots,
        qtyPerLot: p.lotQty,
        productType: p.productType,
        tag: `MGR_${act.reason}`.slice(0, 12),
      });
      if (ord.placed) {
        await notify(
          `${act.type === 'FULL_EXIT' ? '🏁' : '💰'} ${act.type} ${p.tradingSymbol} (${act.lots} lot${act.lots > 1 ? 's' : ''})\n` +
          `Reason: ${act.reason} | ${p.sym} Spot: ${ctx.spot.toFixed(1)} | Opt Fill: ${ord.fillPrice ? `₹${ord.fillPrice}` : 'MARKET'} | Order: ${ord.orderId}`
        );
        if (act.type === 'FULL_EXIT') {
          state.closedTrades.push({
            tradingSymbol: p.tradingSymbol,
            reason: act.reason,
            maxStep: m.maxStep,
            at: new Date().toISOString(),
          });
          if (state.closedTrades.length > 50) state.closedTrades = state.closedTrades.slice(-50);
          delete state.managed[p.key];
        } else {
          m.lots = Math.max(1, m.lots - act.lots);
        }
      } else {
        await notify(`⚠️ SELL Failed for ${p.tradingSymbol} (${act.reason}): ${ord.reason || 'UNKNOWN'}`);
      }
    }
  }
}

async function main() {
  const state = loadJsonState(STATE_PATH, makeDefaultState);
  if (!state.managed) state.managed = {};
  if (!state.closedTrades) state.closedTrades = [];

  if (OFFLINE) {
    console.log(`[${BOT_NAME}] Offline ready (AUTO_TRADE=${AUTO_TRADE}, POLL_MS=${POLL_MS})`);
    return;
  }
  if (!isDhanConfigured()) {
    console.error(`[${BOT_NAME}] Dhan credentials missing — exiting.`);
    process.exit(1);
  }
  const dhan = createDhanClient();
  const clk0 = getIstClock();
  const bootLines = [];
  for (const sym of ['NIFTY', 'SENSEX']) {
    try {
      const b5 = completedBars(await fetchSymbolBars(dhan, sym, '5m', 5), 5 * 60000);
      const fr = RedBarTrend.firstRedBarOfSession(b5, clk0.dateStr, { dayMode: 'ist', barMs: 5 * 60000 });
      const spot = (await getSpotLtp(dhan, sym)) || b5[b5.length - 1]?.c || 0;
      if (fr) {
        bootLines.push(`${sym} (${spot.toFixed(1)}): 5m Red ${fr.low.toFixed(1)}–${fr.high.toFixed(1)} | +1× ${targetLevel(fr, 'LONG', 1)} / -1× ${targetLevel(fr, 'SHORT', 1)}`);
      }
    } catch (_) {}
  }
  console.log(`[${BOT_NAME}] Online | AUTO_TRADE=${AUTO_TRADE} | Poll=${POLL_MS}ms | Option B + Lot-Aware 1x/2x/3x`);
  await notify(
    `🤖 Online — Watching Dhan manual NIFTY/SENSEX options (Option B SL + Lot-Aware 1×/2×/3× exits)` +
    (bootLines.length ? `\n${bootLines.join('\n')}` : '')
  );

  const tick = async () => {
    try {
      await pollOnce(dhan, state);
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
  parseDhanOptionPosition,
  targetLevel,
  gridLine,
  computeRelativeGrid,
  targetLevelForPos,
  optionBSlLevel,
  evaluateManualRedBarStep,
};
