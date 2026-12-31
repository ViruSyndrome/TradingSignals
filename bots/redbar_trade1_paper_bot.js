'use strict';

/**
 * redbar_trade1_paper_bot.js — Standalone bot for Pre-Nov-6 Red Bar DNA "Trade 1 Only" (Option C):
 *   1. Waits for the first closed 1H Red candle of the NSE day (never marks the opening 09:15 bar).
 *   2. Enters ONLY the first fresh departure ("Trade 1") on 15m close outside the 1H First-Red High/Low
 *      with StrongClose >= 0.70 (close in top/bottom 30% of entry bar).
 *   3. Strictly max 1 trade per IST day (ignores Trade 2, sweeps, POB, 12:45, etc.).
 *   4. CloseBack Cut inside 1H First-Red edge, 3R Target, 15:10 EOD Intraday Options,
 *      plus BE+Cost Lock (+10p SL lock once favorable move reaches +35p spot).
 *   5. Supports TRADE1_START_DATE=YYYY-MM-DD (arms standby until market open on that IST date).
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const RedBarTrend = require('../archive/nov6-close/js/redbar_trend.js');
const { calculateAIRenkoSupertrend } = require('../js/ai_renko_supertrend.js');
const {
  createNotifier,
  loadJsonState,
  saveJsonState,
  completedBars,
  fetchSymbolBars,
  getIstClock,
  getNiftySpotLtp,
  resolveSwingOption,
  fetchOptionLiveOrEstExit,
  executeOptionSwingOrder,
  createDhanClient,
  isDhanConfigured,
} = require('../js/futures_bot_runtime.js');

const ONCE = process.argv.includes('--once');
const OFFLINE = process.argv.includes('--offline');
const AUTO_TRADE = !OFFLINE && String(process.env.TRADE1_AUTO_TRADE || 'false').toLowerCase() === 'true';
const BOT_NAME = AUTO_TRADE ? 'REDBAR_TRADE1_LIVE' : 'REDBAR_TRADE1_PAPER';
const STATE_PATH = path.join(__dirname, 'state_redbar_trade1.json');
const PATRICK_STATE_PATH = path.join(__dirname, 'state_patrick_futures.json');
const SYM = 'NIFTY';
const WORK_TF = '15m';
const RED_TF = '1h';
const RED_MS = 3600 * 1000;
const RR_TARGET = Number(process.env.TRADE1_RR || 3.0);
const BE_AT_1R = String(process.env.TRADE1_BE_1R || 'false').toLowerCase() === 'true';
const BE_TRIG_PTS = Math.max(0, Number(process.env.TRADE1_BE_TRIG_PTS ?? 35));
const BE_LOCK_PTS = Number(process.env.TRADE1_BE_LOCK_PTS ?? 10);
const STRONG_CLOSE_MIN = Math.max(0, Number(process.env.TRADE1_STRONG_CLOSE_MIN ?? 0.70));
const MIN_RISK_PTS = Math.max(1, Number(process.env.TRADE1_MIN_RISK_PTS ?? 12));
const EOD_EXIT = String(process.env.TRADE1_EOD_EXIT || 'true').toLowerCase() === 'true';
const CLOSE_BACK_CUT = String(process.env.TRADE1_CLOSE_BACK || 'true').toLowerCase() === 'true';
const MAX_RISK_PCT = Number(process.env.TRADE1_MAX_RISK_PCT || 0.015);
const LOTS = Math.max(1, Number(process.env.TRADE1_LOTS || 1));
const MULT = 65;
const FUT_COST_PTS = 9.3;
const OPT_COST_PTS = 1.5;
const MIN_DTE_DAYS = 15;
const MAX_DTE_DAYS = 25;
const POLL_MS = Math.max(30000, Number(process.env.TRADE1_POLL_MS || 97000));
const PATRICK_RESERVE_RS = Math.max(0, Number(process.env.TRADE1_PATRICK_RESERVE_RS || 20000));
const START_DATE = String(process.env.TRADE1_START_DATE || '').trim();
const ALIGN_AI_RENKO = String(process.env.TRADE1_ALIGN_AI_RENKO || 'false').toLowerCase() === 'true';
const RENKO_ATR_LEN = Number(process.env.AI_RENKO_ATR_LEN || 14);
const RENKO_FACTOR = Number(process.env.AI_RENKO_FACTOR || 3);
const RENKO_BRICK = Number(process.env.AI_RENKO_BRICK || 33.33);
const RENKO_ADX_FILTER = String(process.env.AI_RENKO_ADX_FILTER || 'false').toLowerCase() === 'true';

function isPatrickFlat() {
  if (OFFLINE) return true;
  try {
    if (!fs.existsSync(PATRICK_STATE_PATH)) return true;
    const raw = JSON.parse(fs.readFileSync(PATRICK_STATE_PATH, 'utf8'));
    return !(raw?.bySymbol?.[SYM]?.pos?.side);
  } catch {
    return true;
  }
}

// Default Telegram OFF so experimental paper results don't clutter live bots unless opted in
if (process.env.NOTIFY_TELEGRAM === undefined) process.env.NOTIFY_TELEGRAM = 'false';
const rawNotify = createNotifier(BOT_NAME);
const notify = async (msg) => {
  if (OFFLINE) {
    const s = typeof msg === 'string' ? msg : String(msg?.text || '');
    console.log(`[${BOT_NAME}][OFFLINE] ${s.replace(/\n/g, ' | ')}`);
    return;
  }
  return rawNotify(msg);
};

function istPartsFast(ts) {
  const ist = new Date(ts + 19800000);
  const y = ist.getUTCFullYear();
  const m = String(ist.getUTCMonth() + 1).padStart(2, '0');
  const d = String(ist.getUTCDate()).padStart(2, '0');
  const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  return { day: `${y}-${m}-${d}`, mins };
}

function makeDefaultState() {
  return {
    bot: BOT_NAME,
    symbol: SYM,
    workTf: WORK_TF,
    redTf: RED_TF,
    rr: RR_TARGET,
    beAt1R: BE_AT_1R,
    eodExit: EOD_EXIT,
    pos: null,
    lastProcessedTs: 0,
    lastClosePx: null,
    lastBarIso: null,
    takenDays: [],
    trades: [],
    netFutRs: 0,
    netOptRs: 0,
  };
}

function loadOfflineBars(tf) {
  const p = path.join(__dirname, '..', '.cache_desk', `${SYM}_${tf}.json`);
  const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
  const arr = Array.isArray(raw) ? raw : raw.bars || [];
  return arr
    .map((b) => ({ t: +b.t, o: +b.o, h: +b.h, l: +b.l, c: +b.c, v: +(b.v || 0) }))
    .filter((b) => b.t > 0 && b.c > 0)
    .sort((a, b) => a.t - b.t);
}

function buildFirstRedByDay(redBars) {
  const byDay = new Map();
  for (const b of redBars) {
    const { day } = istPartsFast(b.t);
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(b);
  }
  const map = new Map();
  for (const [day, list] of byDay.entries()) {
    // Skip day's opening candle (index 0); take first closed red bar after open
    for (let j = 1; j < list.length; j++) {
      const bar = list[j];
      if (bar.c < bar.o) {
        map.set(day, { high: bar.h, low: bar.l, open: bar.o, close: bar.c, t: bar.t, closeTs: bar.t + RED_MS });
        break;
      }
    }
  }
  return map;
}

async function closeTrade1Position(activeDhan, botState, pos, exitPx, reason, exitTs, isLatest) {
  let execNote = '';
  if (AUTO_TRADE && pos.liveOrderPlaced && pos.optSecurityId && activeDhan) {
    try {
      const ord = await executeOptionSwingOrder(activeDhan, {
        autoTrade: true,
        securityId: pos.optSecurityId,
        txType: 'SELL',
        lots: LOTS,
        qtyPerLot: MULT,
        tag: `T1_${reason}`.slice(0, 12),
      });
      execNote = ord.placed ? ` | Broker SELL OK (${ord.orderId || 'OK'})` : ` | Broker SELL Skipped (${ord.reason})`;
    } catch (e) {
      execNote = ` | Broker SELL Err: ${e.message}`;
    }
  }
  const grossIdx = pos.side === 'LONG' ? exitPx - pos.entry : pos.entry - exitPx;
  const netFutPts = +(grossIdx - FUT_COST_PTS).toFixed(2);
  const netFutRs = Math.round(netFutPts * MULT * LOTS);
  const exitOpt = await fetchOptionLiveOrEstExit({
    dhan: activeDhan,
    securityId: pos.optSecurityId,
    live: pos.optLive,
    side: pos.side,
    entryIdx: pos.entry,
    entryOpt: pos.entryOpt,
    exitIdx: exitPx,
    delta: pos.delta || 0.58,
    entryTs: pos.entryTs,
    exitTs,
    offline: OFFLINE,
  });
  const netOptPts = +(exitOpt - pos.entryOpt - OPT_COST_PTS).toFixed(2);
  const netOptRs = Math.round(netOptPts * MULT * LOTS);

  botState.netFutRs = Math.round((botState.netFutRs || 0) + netFutRs);
  botState.netOptRs = Math.round((botState.netOptRs || 0) + netOptRs);
  botState.trades.push({
    day: pos.day,
    side: pos.side,
    reason,
    entry: pos.entry,
    exit: exitPx,
    grossIdx: +grossIdx.toFixed(2),
    netFutRs,
    netOptRs,
    mode: pos.liveOrderPlaced ? 'LIVE' : 'PAPER',
  });
  if (botState.trades.length > 300) botState.trades.shift();
  botState.pos = null;
  if (!OFFLINE || isLatest) {
    const wins = botState.trades.filter((x) => x.netOptRs > 0).length;
    await notify(
      `${netOptRs >= 0 ? '✅' : '🛑'} [TRADE 1 ${AUTO_TRADE ? 'LIVE' : 'PAPER'} EXIT] ${SYM} ${pos.side} (${reason}) | ` +
      `Idx ${pos.entry.toFixed(1)}→${exitPx.toFixed(1)} | Opt ₹${pos.entryOpt}→₹${exitOpt} (Opt ${netOptRs >= 0 ? '+' : ''}₹${netOptRs}) | ` +
      `${wins}W/${botState.trades.length - wins}L (Net ₹${botState.netOptRs})${execNote}`
    );
  }
}

function applyTrailingBe(pos, highPx, lowPx) {
  if (!pos || pos.be) return false;
  let moved = false;
  let newSl = pos.sl;
  if (BE_TRIG_PTS > 0) {
    const fav = pos.side === 'LONG' ? highPx - pos.entry : pos.entry - lowPx;
    if (fav >= BE_TRIG_PTS) {
      const lockPx = pos.side === 'LONG' ? pos.entry + BE_LOCK_PTS : pos.entry - BE_LOCK_PTS;
      if ((pos.side === 'LONG' && lockPx > newSl) || (pos.side === 'SHORT' && lockPx < newSl)) {
        newSl = +lockPx.toFixed(2);
        moved = true;
      }
    }
  } else if (BE_AT_1R) {
    const hit1R = pos.side === 'LONG' ? highPx >= pos.entry + pos.risk : lowPx <= pos.entry - pos.risk;
    if (hit1R) {
      newSl = pos.entry;
      moved = true;
    }
  }
  if (moved) {
    pos.be = true;
    pos.sl = newSl;
  }
  return moved;
}

async function checkTrade1LiveIntrabar(activeDhan, botState) {
  if (OFFLINE || !botState.pos || !activeDhan || !isDhanConfigured()) return;
  const clk = getIstClock();
  if (!clk.isOpen) return;
  const spot = await getNiftySpotLtp(activeDhan);
  if (!(spot > 0)) return;
  const pos = botState.pos;

  let reason = null;
  if ((pos.side === 'LONG' && spot <= pos.sl) || (pos.side === 'SHORT' && spot >= pos.sl)) {
    reason = pos.be ? 'BE_STOP_LTP' : 'SL_HIT_LTP';
  } else if ((pos.side === 'LONG' && spot >= pos.tp) || (pos.side === 'SHORT' && spot <= pos.tp)) {
    reason = `TP_${RR_TARGET}R_LTP`;
  } else if (EOD_EXIT && clk.dateStr === pos.day && clk.mins >= 910) {
    reason = 'EOD_1510';
  } else if (pos.expiry && pos.expiry === clk.dateStr && clk.mins >= 910) {
    reason = 'EXPIRY_1510';
  }
  if (reason) {
    await closeTrade1Position(activeDhan, botState, pos, spot, reason, Date.now(), true);
    return;
  }
  if (applyTrailingBe(pos, spot, spot)) {
    await notify(
      `🔒 [TRADE 1 ${pos.liveOrderPlaced ? 'LIVE' : 'PAPER'} BE LOCKED] ${SYM} ${pos.side} | ` +
      `Spot ${spot.toFixed(1)} hit +${BE_TRIG_PTS}p → SL moved to ${pos.sl} (+${BE_LOCK_PTS}p lock)`
    );
  }
}

async function scanOnce(dhan, botState) {
  const activeDhan = OFFLINE ? null : (dhan || (isDhanConfigured() ? createDhanClient() : null));
  await checkTrade1LiveIntrabar(activeDhan, botState);
  const workBars = OFFLINE ? loadOfflineBars(WORK_TF) : completedBars(await fetchSymbolBars(activeDhan, SYM, WORK_TF, 25), WORK_TF);
  const redBars = OFFLINE ? loadOfflineBars(RED_TF) : completedBars(await fetchSymbolBars(activeDhan, SYM, RED_TF, 25), RED_TF);
  if (workBars.length < 30 || redBars.length < 10) return;

  const stArr = ALIGN_AI_RENKO
    ? calculateAIRenkoSupertrend(
      workBars.map((b) => ({ time: b.t, open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v || 0 })),
      { atrLength: RENKO_ATR_LEN, baseFactor: RENKO_FACTOR, autoBrickSize: false, manualBrickSize: RENKO_BRICK, choppyFilterAdx: RENKO_ADX_FILTER }
    )
    : null;

  const firstRedMap = buildFirstRedByDay(redBars);
  const takenSet = new Set(Array.isArray(botState.takenDays) ? botState.takenDays : []);
  const startT = OFFLINE ? Math.max(workBars[0].t, redBars[0].t) : 0;
  const endT = OFFLINE ? Math.min(workBars[workBars.length - 1].t, redBars[redBars.length - 1].t + RED_MS) : Infinity;

  const startIdx = botState.lastProcessedTs > 0
    ? workBars.findIndex((b) => b.t > botState.lastProcessedTs)
    : (OFFLINE ? 1 : workBars.length - 1);
  if (startIdx < 0) return;

  for (let i = Math.max(1, startIdx); i < workBars.length; i++) {
    const b = workBars[i];
    if (b.t < startT || b.t > endT) continue;
    const isLatest = i >= workBars.length - 2;
    const { day, mins } = istPartsFast(b.t);
    const beforeStartDate = !OFFLINE && Boolean(START_DATE) && day < START_DATE;

    if (botState.pos) {
      const pos = botState.pos;
      let exitPx = null;
      let reason = null;
      if ((pos.side === 'LONG' && b.l <= pos.sl) || (pos.side === 'SHORT' && b.h >= pos.sl)) {
        exitPx = pos.sl;
        reason = pos.be ? 'BE_STOP' : 'SL_HIT';
      } else if ((pos.side === 'LONG' && b.h >= pos.tp) || (pos.side === 'SHORT' && b.l <= pos.tp)) {
        exitPx = pos.tp;
        reason = `TP_${RR_TARGET}R`;
      } else if (CLOSE_BACK_CUT && ((pos.side === 'LONG' && b.c < pos.frHigh) || (pos.side === 'SHORT' && b.c > pos.frLow))) {
        exitPx = b.c;
        reason = 'CLOSE_BACK_CUT';
      } else if (EOD_EXIT && day === pos.day && mins >= 15 * 60 + 10) {
        exitPx = b.c;
        reason = 'EOD_1510';
      } else if (!OFFLINE && pos.expiry && pos.expiry === day && mins >= 15 * 60 + 10) {
        exitPx = b.c;
        reason = 'EXPIRY_1510';
      }

      if (exitPx !== null) {
        await closeTrade1Position(activeDhan, botState, pos, exitPx, reason, b.t, isLatest);
      } else if (applyTrailingBe(pos, b.h, b.l) && !OFFLINE) {
        await notify(
          `🔒 [TRADE 1 ${pos.liveOrderPlaced ? 'LIVE' : 'PAPER'} BE LOCKED] ${SYM} ${pos.side} | ` +
          `15m bar hit +${BE_TRIG_PTS}p → SL moved to ${pos.sl} (+${BE_LOCK_PTS}p lock)`
        );
      }
    } else if (!beforeStartDate && !takenSet.has(day) && mins >= 9 * 60 + 25 && mins <= 14 * 60 + 45) {
      const fr = OFFLINE
        ? firstRedMap.get(day)
        : RedBarTrend.firstRedBarOfSession(redBars, day, { dayMode: 'ist', asOfTs: b.t + 900000, barMs: RED_MS });
      const closeTs = fr ? (fr.closeTs || (fr.t + RED_MS)) : Infinity;
      if (fr && b.t + 900000 >= closeTs) {
        const prev = workBars[i - 1];
        if (istPartsFast(prev.t).day === day) {
          const leftAbove = b.c > fr.high && prev.c <= fr.high;
          const leftBelow = b.c < fr.low && prev.c >= fr.low;
          if (leftAbove || leftBelow) {
            const side = leftAbove ? 'LONG' : 'SHORT';
            const barRange = Math.max(1e-6, b.h - b.l);
            const closeLoc = side === 'LONG' ? (b.c - b.l) / barRange : (b.h - b.c) / barRange;
            if (STRONG_CLOSE_MIN > 0 && closeLoc < STRONG_CLOSE_MIN) {
              botState.lastProcessedTs = b.t;
              botState.lastClosePx = b.c;
              botState.lastBarIso = new Date(b.t).toISOString();
              continue;
            }
            if (ALIGN_AI_RENKO && stArr && stArr[i]) {
              const stTrend = stArr[i].trend;
              const aligned = (side === 'LONG' && stTrend === 1) || (side === 'SHORT' && stTrend === -1);
              if (!aligned) {
                if (!OFFLINE && isLatest && botState.lastSkipAlertTs !== b.t) {
                  botState.lastSkipAlertTs = b.t;
                  const renkoDir = stTrend === 1 ? 'LONG' : 'SHORT';
                  await notify(
                    `⏭️ [TRADE 1 FILTERED] Skipped ${SYM} ${side} @ ${b.c.toFixed(1)} — opposite to AI Renko (${renkoDir}, ST ${stArr[i].supertrend?.toFixed(1)})`
                  );
                }
                botState.lastProcessedTs = b.t;
                botState.lastClosePx = b.c;
                botState.lastBarIso = new Date(b.t).toISOString();
                continue;
              }
            }
            const rawSl = side === 'LONG' ? fr.low : fr.high;
            const risk = Math.max(MIN_RISK_PTS, Math.abs(b.c - rawSl));
            if (risk / b.c <= MAX_RISK_PCT) {
              botState.lastSignal = {
                day,
                barTs: b.t,
                closeTs: b.t + 900000,
                side,
                closePx: b.c,
                at: new Date().toISOString(),
              };
              if (!OFFLINE) saveJsonState(STATE_PATH, botState);
              const sl = +(side === 'LONG' ? b.c - risk : b.c + risk).toFixed(2);
              const tp = +(side === 'LONG' ? b.c + risk * RR_TARGET : b.c - risk * RR_TARGET).toFixed(2);
              const optSnap = await resolveSwingOption({
                dhan: activeDhan,
                side,
                spot: b.c,
                minDteDays: MIN_DTE_DAYS,
                maxDteDays: MAX_DTE_DAYS,
                strikeMode: 'itm2',
                offline: OFFLINE,
              });
              let liveOrderPlaced = false;
              let liveNote = '';
              if (AUTO_TRADE && optSnap.live && optSnap.securityId && activeDhan) {
                try {
                  const ord = await executeOptionSwingOrder(activeDhan, {
                    autoTrade: true,
                    securityId: optSnap.securityId,
                    txType: 'BUY',
                    lots: LOTS,
                    qtyPerLot: MULT,
                    estPremium: optSnap.premium,
                    minRemainingRs: isPatrickFlat() ? PATRICK_RESERVE_RS : 0,
                    tag: 'T1_OPT_ENT',
                  });
                  if (ord.placed) {
                    liveOrderPlaced = true;
                    liveNote = ` | ✅ LIVE BUY ${LOTS} lot (${ord.orderId || 'OK'})`;
                  } else {
                    liveNote = ` | ⚠️ Live Skipped (${ord.reason})`;
                  }
                } catch (e) {
                  liveNote = ` | ❌ Live Err: ${e.message}`;
                }
              } else if (AUTO_TRADE && !optSnap.live) {
                liveNote = ' | ⚠️ Live Skipped (No live option quote)';
              }
              takenSet.add(day);
              botState.takenDays = [...takenSet].slice(-90);
              if (AUTO_TRADE && !liveOrderPlaced) {
                await notify(
                  `⚠️ [TRADE 1 LIVE SKIPPED] ${SYM} ${side} @ ${b.c.toFixed(1)} | Option: ${optSnap.label} @ ₹${optSnap.premium}${liveNote}`
                );
                botState.lastProcessedTs = b.t;
                botState.lastClosePx = b.c;
                botState.lastBarIso = new Date(b.t).toISOString();
                continue;
              }
              botState.pos = {
                day,
                side,
                entry: b.c,
                sl,
                tp,
                risk: +risk.toFixed(2),
                entryTs: b.t,
                frHigh: fr.high,
                frLow: fr.low,
                be: false,
                optLabel: optSnap.label,
                expiry: optSnap.expiry || null,
                optSecurityId: optSnap.securityId,
                optLive: optSnap.live,
                entryOpt: optSnap.premium,
                delta: optSnap.delta,
                liveOrderPlaced,
              };
              if (!OFFLINE || isLatest) {
                const textMsg =
                  `🟢 [TRADE 1 ${liveOrderPlaced ? 'LIVE' : 'PAPER'} ENTER] ${SYM} ${side}\n` +
                  `Index: ${b.c.toFixed(1)} | Floor SL: ${sl} | ${RR_TARGET}R TP: ${tp}\n` +
                  `Option: ${optSnap.label} @ ₹${optSnap.premium} (${LOTS} lot = ${LOTS * MULT} qty)${liveNote}`;
                await notify(OFFLINE ? textMsg : {
                  text: textMsg,
                  card: {
                    kind: side === 'LONG' ? 'ENTER_LONG' : 'ENTER_SHORT',
                    title: `TRADE 1 (1H RED) • ${SYM} 15m`,
                    subtitle: `SC>=${STRONG_CLOSE_MIN} • BE +${BE_TRIG_PTS}/+${BE_LOCK_PTS} • CloseBack • ${RR_TARGET}R`,
                    execBadge: liveOrderPlaced ? 'LIVE OPTIONS' : 'PAPER',
                    ts: b.t,
                    bars: workBars.slice(Math.max(0, i - 47), i + 1),
                    levels: [
                      { price: b.c, label: `ENTRY ${b.c.toFixed(1)}`, color: '#38bdf8' },
                      { price: sl, label: `SL ${sl.toFixed(1)}`, color: '#ef4444' },
                      { price: tp, label: `${RR_TARGET}R TP ${tp.toFixed(1)}`, color: '#22c55e', dash: '3 3' },
                    ],
                    metrics: [
                      { label: 'Dhan Option', value: optSnap.label, sub: `${LOTS} lot (${LOTS * MULT} qty)` },
                      { label: 'Option Entry', value: `₹${optSnap.premium}`, sub: `Delta ${optSnap.delta}` },
                      { label: 'Cut / Lock', value: 'CloseBack 1H Edge', sub: `BE +${BE_LOCK_PTS}p @ +${BE_TRIG_PTS}p` },
                      { label: 'Session Exit', value: EOD_EXIT ? 'Intraday 15:10 EOD' : 'Swing', sub: `${RR_TARGET}R Target` },
                    ],
                    footer: '1H First-Red Trade 1 (Option C) • Max 1 Trade/Day',
                  },
                });
              }
            }
          }
        }
      }
    }

    botState.lastProcessedTs = b.t;
    botState.lastClosePx = b.c;
    botState.lastBarIso = new Date(b.t).toISOString();
  }
}

async function main() {
  const botState = OFFLINE ? makeDefaultState() : loadJsonState(STATE_PATH, makeDefaultState);
  console.log(
    `[${BOT_NAME}] Starting (${OFFLINE ? 'OFFLINE REPLAY' : (AUTO_TRADE ? 'LIVE OPTIONS' : 'PAPER')}) | ` +
    `${SYM} ${WORK_TF} (Red=${RED_TF}) | RR=${RR_TARGET} | StrongClose>=${STRONG_CLOSE_MIN} | ` +
    `BE=${BE_TRIG_PTS}p/+${BE_LOCK_PTS}p | AlignRenko=${ALIGN_AI_RENKO} | EOD=${EOD_EXIT}${START_DATE ? ` | StartDate=${START_DATE}` : ''}`
  );

  const clk0 = getIstClock();
  if (OFFLINE || !START_DATE || botState.pos || clk0.dateStr >= START_DATE) {
    await scanOnce(null, botState);
  }
  if (OFFLINE) {
    const tr = botState.trades;
    const fWins = tr.filter((t) => t.netFutRs > 0).length;
    const oWins = tr.filter((t) => t.netOptRs > 0).length;
    console.log(
      `\n=== OFFLINE TRADE 1 ONLY SUMMARY (${SYM}, 1H First-Red + 15m Leave, Max 1/day) ===\n` +
      `Trades=${tr.length} | FutWR=${tr.length ? ((fWins / tr.length) * 100).toFixed(1) : '0.0'}% Net=₹${botState.netFutRs} | OptWR=${tr.length ? ((oWins / tr.length) * 100).toFixed(1) : '0.0'}% Net=₹${botState.netOptRs}`
    );
    return;
  }

  saveJsonState(STATE_PATH, botState);
  if (ONCE) return;

  setInterval(async () => {
    try {
      const clk = getIstClock();
      if (!clk.isOpen) return;
      if (START_DATE && !botState.pos && clk.dateStr < START_DATE) return;
      await scanOnce(null, botState);
      saveJsonState(STATE_PATH, botState);
    } catch (e) {
      console.error(`[${BOT_NAME}] Poll error:`, e.message);
    }
  }, POLL_MS);
}

main().catch((e) => {
  console.error(`[${BOT_NAME}] Fatal error:`, e.message);
  process.exit(1);
});
