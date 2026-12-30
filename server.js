'use strict';

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { fork } = require('child_process');
const express = require('express');

const app = express();
app.use(express.json({ limit: '16kb' }));

const ALLOWED_ORIGINS = new Set([
  'https://trendrunner.app',
  'https://www.trendrunner.app',
  'http://localhost:3000',
  'http://localhost:5173',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:5500',
  'null',
]);

app.use((req, res, next) => {
  const origin = req.headers.origin || '';
  if (ALLOWED_ORIGINS.has(origin) || !origin) {
    if (origin) res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-TrendRunner-Alert-Secret, X-TrendRunner-Trade-Secret');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.get('/', (req, res) => res.type('text').send('TrendRunner bot is running.'));
app.get('/health', (req, res) => {
  let dhan = false;
  try {
    dhan = require('./js/dhan_client.js').isDhanConfigured();
  } catch (_) {
    dhan = false;
  }
  res.status(200).json({
    status: 'ok',
    alerts: Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID),
    autoTrade: String(process.env.REDBAR_AUTO_TRADE || '').toLowerCase() === 'true'
      && String(process.env.TRADE_ENABLED || '').toLowerCase() === 'true',
    dhan,
  });
});

/** Desk/browser + shared PM2 bot proxy for Dhan OHLC (keys stay on server; 45s cache + serialized queue + stale-while-revalidate prevents 429s). */
const _dhanOhlcCache = new Map();
const _dhanOhlcInflight = new Map();
const DHAN_OHLC_CACHE_MS = Math.max(10_000, Number(process.env.DHAN_OHLC_CACHE_MS || 45_000));
const DHAN_OHLC_STALE_MS = Math.max(DHAN_OHLC_CACHE_MS, Number(process.env.DHAN_OHLC_STALE_MS || 120_000));
const DHAN_OHLC_QUEUE_GAP_MS = Math.max(200, Number(process.env.DHAN_OHLC_QUEUE_GAP_MS || 400));

let _dhanQueueTail = Promise.resolve();
let _dhanLastRunAt = 0;
function enqueueDhanOhlc(fn) {
  const run = _dhanQueueTail.then(async () => {
    const waitMs = Math.max(0, DHAN_OHLC_QUEUE_GAP_MS - (Date.now() - _dhanLastRunAt));
    if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
    _dhanLastRunAt = Date.now();
    return fn();
  });
  _dhanQueueTail = run.catch(() => {});
  return run;
}

app.get('/api/dhan/ohlc', async (req, res) => {
  try {
    process.env.DHAN_IS_PROXY_SERVER = '1';
    const { createDhanClient, isDhanConfigured } = require('./js/dhan_client.js');
    if (!isDhanConfigured()) {
      return res.status(503).json({ ok: false, error: 'DHAN_CLIENT_ID / DHAN_ACCESS_TOKEN not set' });
    }
    const instrument = {
      dhanSecurityId: String(req.query.securityId || '13'),
      dhanExchangeSegment: String(req.query.exchangeSegment || 'IDX_I'),
      dhanInstrument: String(req.query.instrument || 'INDEX'),
    };
    const interval = String(req.query.interval || '15m');
    const apiInt = (interval === '1h' || interval === '60') ? '60'
      : (interval === '5m' || interval === '5') ? '5'
        : (interval === '1m' || interval === '1') ? '1' : '15';
    const daysBack = Number(req.query.daysBack || 0);
    const limit = Math.min(2000, Math.max(50, Number(req.query.limit) || 500));
    const cacheLimit = limit <= 500 ? 500 : limit;
    const cacheKey = `${instrument.dhanSecurityId}|${instrument.dhanExchangeSegment}|${instrument.dhanInstrument}|${apiInt}|${daysBack > 0 ? `d${daysBack}` : `l${cacheLimit}`}`;
    const sliceRows = (r) => (daysBack <= 0 && Array.isArray(r) && r.length > limit) ? r.slice(-limit) : r;

    const cacheMs = apiInt === '1' ? 10_000 : (apiInt === '5' ? 20_000 : DHAN_OHLC_CACHE_MS);
    const cached = _dhanOhlcCache.get(cacheKey);
    const ageMs = cached ? (Date.now() - cached.ts) : Infinity;
    if (cached && ageMs < cacheMs) {
      const out = sliceRows(cached.rows);
      return res.json({ ok: true, rows: out, count: out.length, securityId: instrument.dhanSecurityId, interval, cached: true });
    }

    let pending = _dhanOhlcInflight.get(cacheKey);
    if (!pending) {
      const dhan = createDhanClient();
      pending = enqueueDhanOhlc(async () => {
        if (daysBack > 0) {
          const toMs = Date.now();
          const fromMs = toMs - Math.min(90, daysBack) * 86400000;
          return dhan.getIntradayRange({
            securityId: instrument.dhanSecurityId,
            exchangeSegment: instrument.dhanExchangeSegment,
            instrument: instrument.dhanInstrument,
            interval: apiInt,
            fromMs,
            toMs,
            chunkDays: 20,
            pauseMs: 380,
          });
        }
        return dhan.getKlines(instrument, interval, cacheLimit);
      }).then((rows) => {
        if (Array.isArray(rows) && rows.length) {
          _dhanOhlcCache.set(cacheKey, { ts: Date.now(), rows });
        }
        return rows;
      }).finally(() => _dhanOhlcInflight.delete(cacheKey));
      _dhanOhlcInflight.set(cacheKey, pending);
    }

    // Stale-while-revalidate: serve recent cached bars immediately while background refresh runs
    if (cached && ageMs < DHAN_OHLC_STALE_MS) {
      pending.catch((e) => console.error('[Dhan] background ohlc refresh error:', e.message));
      const out = sliceRows(cached.rows);
      return res.json({ ok: true, rows: out, count: out.length, securityId: instrument.dhanSecurityId, interval, cached: true, stale: true });
    }

    try {
      const rows = sliceRows(await pending);
      return res.json({ ok: true, rows, count: rows.length, securityId: instrument.dhanSecurityId, interval, cached: false });
    } catch (err) {
      if (cached && Array.isArray(cached.rows) && cached.rows.length) {
        console.warn('[Dhan] serving stale cache after error:', err.message);
        const out = sliceRows(cached.rows);
        return res.json({ ok: true, rows: out, count: out.length, securityId: instrument.dhanSecurityId, interval, cached: true, stale: true });
      }
      throw err;
    }
  } catch (e) {
    console.error('[Dhan] ohlc error:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

let _niftyOptStatusCache = { ts: 0, optionPick: null };
app.get('/api/dhan/nifty-option-status', async (req, res) => {
  const fs = require('fs');
  const path = require('path');
  const autoTrade = String(process.env.DHAN_AUTO_TRADE || 'false').toLowerCase() === 'true';
  const exitModel = String(process.env.DHAN_EXIT_MODEL || 'B').toUpperCase();
  const lots = Math.max(1, Number(process.env.DHAN_NIFTY_LOTS) || 2);
  const delta = Number(process.env.NIFTY_OPT_DELTA) || 0.55;
  let latestTelemetry = null;
  try {
    const fp = path.join(__dirname, 'logs', 'option_engine_telemetry.jsonl');
    if (fs.existsSync(fp)) {
      const lines = fs.readFileSync(fp, 'utf8').trim().split('\n').filter(Boolean);
      if (lines.length) latestTelemetry = JSON.parse(lines[lines.length - 1]);
    }
  } catch (_) {}

  let optionPick = _niftyOptStatusCache.optionPick;
  if (Date.now() - _niftyOptStatusCache.ts > 20_000) {
    try {
      const { isDhanConfigured } = require('./js/dhan_client.js');
      if (isDhanConfigured()) {
        const { createDhanNiftyTrade } = require('./js/dhan_nifty_trade.js');
        const trader = createDhanNiftyTrade({ instrumentId: 'NIFTY' });
        const ce = await trader.pickOptionContract({ side: 'LONG' });
        const pe = await trader.pickOptionContract({ side: 'SHORT', expiry: ce.expiry });
        optionPick = {
          expiry: ce.expiry,
          ce: {
            strike: ce.strike,
            symbolHint: ce.symbolHint,
            ltp: ce.ltp,
            bid: ce.rawBid ?? ce.bid,
            ask: ce.rawAsk ?? ce.ask,
            hasLiveBook: Boolean(ce.hasLiveBook),
          },
          pe: {
            strike: pe.strike,
            symbolHint: pe.symbolHint,
            ltp: pe.ltp,
            bid: pe.rawBid ?? pe.bid,
            ask: pe.rawAsk ?? pe.ask,
            hasLiveBook: Boolean(pe.hasLiveBook),
          },
        };
        _niftyOptStatusCache = { ts: Date.now(), optionPick };
      }
    } catch (_) {}
  }

  res.json({
    ok: true,
    autoTrade,
    exitModel,
    lots,
    qty: lots * 65,
    delta,
    optionPick,
    latestTelemetry,
  });
});

function tradeEnv(key, fallback = '') {
  const v = process.env[key];
  return typeof v === 'string' && v.trim() ? v.trim() : fallback;
}

function requireTradeSecret(req, res) {
  const secret = tradeEnv('TRADE_API_SECRET');
  if (!secret) {
    res.status(503).json({ ok: false, error: 'TRADE_API_SECRET not set on Render' });
    return false;
  }
  const got = req.headers['x-trendrunner-trade-secret'] || req.body?.secret || req.query?.secret || '';
  if (got !== secret) {
    res.status(401).json({ ok: false, error: 'Unauthorized' });
    return false;
  }
  return true;
}

app.get('/api/trade/futures/status', (req, res) => {
  const keysOk = Boolean(tradeEnv('BINANCE_API_KEY') && tradeEnv('BINANCE_API_SECRET'));
  const tradeOn = String(process.env.TRADE_ENABLED || '').toLowerCase() === 'true';
  const autoOn = String(process.env.REDBAR_AUTO_TRADE || '').toLowerCase() === 'true';
  res.json({
    ok: true,
    tradeEnabled: tradeOn && keysOk && Boolean(tradeEnv('TRADE_API_SECRET')),
    autoTrade: autoOn && tradeOn && keysOk,
    keysConfigured: keysOk,
    secretConfigured: Boolean(tradeEnv('TRADE_API_SECRET')),
    marginUsdt: Number(process.env.REDBAR_TRADE_MARGIN_USDT) || Number(process.env.TRADE_MAX_USDT) || 25,
    binanceFuturesUrl: 'https://www.binance.com/en/futures/BTCUSDT',
  });
});

function readBotStateSummary(filename, defaults) {
  try {
    const fp = path.join(__dirname, 'bots', filename);
    if (!fs.existsSync(fp)) return { ...defaults, online: false };
    const st = JSON.parse(fs.readFileSync(fp, 'utf8'));
    const trades = Array.isArray(st.paperTrades) ? st.paperTrades : [];
    const wins = trades.filter((t) => Number(t.netUsdt) > 0).length;
    const lp = st.livePos && st.livePos.liveOrderPlaced ? st.livePos : null;
    const stPos = st.pos || null;
    return {
      ...defaults,
      online: true,
      symbol: st.symbol || defaults.symbol,
      tf: st.tf || defaults.tf,
      leverage: st.leverage || defaults.leverage,
      lastClosePx: st.lastClosePx || null,
      lastBarIso: st.lastBarIso || null,
      inPosition: Boolean(lp || stPos),
      side: lp?.side || stPos?.side || null,
      entry: lp?.entry || stPos?.entry || null,
      sl: lp?.sl || stPos?.sl || null,
      qty: lp?.qty || null,
      liveOrderPlaced: Boolean(lp),
      tradesCount: trades.length,
      winsCount: wins,
      netRealizedUsdt: Number(st.netRealizedUsdt || 0),
    };
  } catch (e) {
    return { ...defaults, online: false, error: e.message };
  }
}

app.get('/api/bots/crypto-status', (req, res) => {
  res.json({
    ok: true,
    bots: {
      BTCUSDT: readBotStateSummary('state_ha_cci_btc.json', {
        pm2Name: 'ha-cci-btc-trader',
        symbol: 'BTCUSDT',
        tf: '1h',
        leverage: 4,
        marginFrac: 0.45,
        strategy: 'HA+EMA(20/50/200)+CCI(200) · Chand 4.5x',
      }),
      ETHUSDT: readBotStateSummary('state_ai_renko_ethusdt.json', {
        pm2Name: 'ai-renko-eth-trader',
        symbol: 'ETHUSDT',
        tf: '4h',
        leverage: 4,
        marginFrac: 0.45,
        strategy: 'AI Renko (14,6 · Brick 0.5%) + EMA200 · 8% SL',
      }),
    },
  });
});

app.get('/api/bots/renko-status', (req, res) => {
  const readRenko = (file) => {
    try {
      const p = path.join(__dirname, 'bots', file);
      if (!fs.existsSync(p)) return null;
      const s = JSON.parse(fs.readFileSync(p, 'utf8'));
      return {
        symbol: s.symbol,
        tf: s.tf,
        lastTrend: s.lastTrend,
        lastSupertrend: s.lastSupertrend,
        lastClosePx: s.lastClosePx,
        lastBarIso: s.lastBarIso,
        modeBPos: s.modeB?.pos ? { side: s.modeB.pos.side, entryIdx: s.modeB.pos.entryIdx, live: !!s.modeB.pos.liveOrderPlaced } : null,
      };
    } catch (_) {
      return null;
    }
  };
  res.json({
    ok: true,
    bots: {
      NIFTY: readRenko('state_ai_renko_st.json'),
      SENSEX: readRenko('state_ai_renko_sensex_st.json'),
    },
  });
});

app.get('/api/trade/futures/positions', async (req, res) => {
  if (!requireTradeSecret(req, res)) return;
  try {
    const { createBinanceFuturesTrade } = require('./js/binance_futures_trade.js');
    const fut = createBinanceFuturesTrade();
    const symbol = String(req.query.symbol || 'BTCUSDT').toUpperCase();
    const positions = (await fut.getPositionRisk(symbol))
      .filter((p) => Math.abs(parseFloat(p.positionAmt) || 0) > 0);
    const orders = await fut.getOpenOrders(symbol);
    let openAlgoOrders = [];
    try {
      openAlgoOrders = await fut.getOpenAlgoOrders(symbol);
    } catch (_) {
      openAlgoOrders = [];
    }
    res.json({ ok: true, symbol, positions, openOrders: orders, openAlgoOrders });
  } catch (e) {
    console.error('[Futures] positions error:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

let lastFuturesTradeAt = 0;
app.post('/api/trade/futures/two-leg', async (req, res) => {
  if (!requireTradeSecret(req, res)) return;
  if (String(process.env.TRADE_ENABLED || '').toLowerCase() !== 'true') {
    return res.status(503).json({ ok: false, error: 'TRADE_ENABLED is not true' });
  }
  if (!tradeEnv('BINANCE_API_KEY') || !tradeEnv('BINANCE_API_SECRET')) {
    return res.status(503).json({ ok: false, error: 'Binance API keys missing' });
  }
  const now = Date.now();
  if (now - lastFuturesTradeAt < 8000) {
    return res.status(429).json({ ok: false, error: 'Rate limit — wait a few seconds' });
  }
  const body = req.body || {};
  const side = String(body.side || '').toUpperCase();
  const symbol = String(body.symbol || 'BTCUSDT').toUpperCase();
  const marginUsdt = Math.min(
    Number(process.env.TRADE_MAX_USDT) || 50,
    Math.max(5, Number(body.marginUsdt) || Number(process.env.REDBAR_TRADE_MARGIN_USDT) || 25)
  );
  try {
    const { createBinanceFuturesTrade } = require('./js/binance_futures_trade.js');
    const fut = createBinanceFuturesTrade();
    lastFuturesTradeAt = now;
    const result = await fut.openTwoLegDeskTrade({
      symbol,
      side,
      marginUsdt,
      leverage: Number(body.leverage) || 3,
      stopPrice: Number(body.stopPrice),
      tpA: Number(body.tpA),
      tpB: Number(body.tpB),
      entryHint: Number(body.entry) || undefined,
    });
    console.log(`[Futures] two-leg ${side} ${symbol} ok=${result.ok} qty=${result.qty}`);
    res.status(result.ok ? 200 : 207).json(result);
  } catch (e) {
    lastFuturesTradeAt = 0;
    console.error('[Futures] two-leg error:', e.message);
    res.status(500).json({ ok: false, error: e.message, binanceCode: e.binanceCode });
  }
});

/** Repair: attach SL/TP algos to an already-open futures position (naked market fill). */
app.post('/api/trade/futures/protect', async (req, res) => {
  if (!requireTradeSecret(req, res)) return;
  if (String(process.env.TRADE_ENABLED || '').toLowerCase() !== 'true') {
    return res.status(503).json({ ok: false, error: 'TRADE_ENABLED is not true' });
  }
  const body = req.body || {};
  try {
    const { createBinanceFuturesTrade } = require('./js/binance_futures_trade.js');
    const fut = createBinanceFuturesTrade();
    const result = await fut.attachProtectiveLegs({
      symbol: String(body.symbol || 'BTCUSDT').toUpperCase(),
      side: String(body.side || '').toUpperCase(),
      stopPrice: Number(body.stopPrice),
      tpA: Number(body.tpA),
      tpB: Number(body.tpB),
      quantity: body.quantity != null ? Number(body.quantity) : undefined,
    });
    console.log(`[Futures] protect ${body.side} ${body.symbol} ok=${result.ok}`);
    res.status(result.ok ? 200 : 207).json(result);
  } catch (e) {
    console.error('[Futures] protect error:', e.message);
    res.status(500).json({ ok: false, error: e.message, binanceCode: e.binanceCode });
  }
});

// Keep in sync with RedBarTrend.ACTIONABLE_SETUPS (+ setup3 for NIFTY overlay).
const ACTIONABLE = new Set([
  'trade1_departure',
  'trade2_confirmed',
  'session_sweep',
  'pob_reject',
  'setup3_rubber_band',
  'afternoon_1245_reversal',
  'afternoon_1245_breakout',
  'afternoon_1245_retest',
  'btc_asia_0530_breakout',
  'mcx_530_breakout',
  'mcx_530_retest',
  'mcx_530_reversal',
]);
const recentRelay = new Map(); // alertKey -> ts
const RELAY_TTL_MS = 4 * 60 * 60 * 1000;

function escHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Desk → Telegram relay. Fires when the open PWA sees ENTER so brief Trade 1/2
 * windows are not missed by the 1–2m worker scan.
 * POST /api/alerts/redbar
 */
app.post('/api/alerts/redbar', async (req, res) => {
  if (String(process.env.ENABLE_DESK_ALERT_RELAY || 'false').toLowerCase() !== 'true') {
    return res.json({ ok: true, ignored: true, reason: 'Desk alert relay silenced (auto bots notify directly)' });
  }
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = (process.env.TELEGRAM_CHAT_ID || '').trim();
  if (!token || !chatId) {
    return res.status(503).json({ ok: false, error: 'Telegram not configured on Render' });
  }

  // Only ALERT_RELAY_SECRET gates this route — do NOT reuse TRADE_API_SECRET
  // (that blocked Telegram when the desk had no trade secret saved).
  const secret = (process.env.ALERT_RELAY_SECRET || '').trim();
  if (secret) {
    const got = req.headers['x-trendrunner-alert-secret'] || req.body?.secret || '';
    if (got !== secret) {
      return res.status(401).json({ ok: false, error: 'Unauthorized' });
    }
  }

  const body = req.body || {};
  const side = String(body.side || '').toUpperCase();
  const setupKind = String(body.setupKind || '');
  const instrumentId = String(body.instrumentId || body.label || 'BTC');
  const dayKey = String(body.dayKey || '');
  if (side !== 'LONG' && side !== 'SHORT') {
    return res.status(400).json({ ok: false, error: 'side must be LONG or SHORT' });
  }
  if (!ACTIONABLE.has(setupKind)) {
    return res.status(400).json({ ok: false, error: 'setupKind not Red Bar actionable' });
  }

  const allowed = (process.env.REDBAR_BOT_INSTRUMENTS || 'BTC,NIFTY').split(',').map((s) => s.trim().toUpperCase());
  if (!allowed.includes(String(instrumentId).toUpperCase())) {
    return res.json({ ok: true, ignored: true, reason: `${instrumentId} not in REDBAR_BOT_INSTRUMENTS` });
  }

  // Trend alignment guard: prevent counter-trend Telegram alerts against stacked EMAs
  if (body.emaFast != null && body.emaSlow != null) {
    const fastEma = Number(body.emaFast);
    const slowEma = Number(body.emaSlow);
    if (side === 'SHORT' && fastEma > slowEma) {
      console.log(`[AlertRelay] Blocked counter-trend SHORT relay for ${instrumentId}: EMA fast (${fastEma.toFixed(1)}) > slow (${slowEma.toFixed(1)})`);
      return res.json({ ok: true, ignored: true, reason: 'counter_trend_blocked' });
    }
    if (side === 'LONG' && fastEma < slowEma) {
      console.log(`[AlertRelay] Blocked counter-trend LONG relay for ${instrumentId}: EMA fast (${fastEma.toFixed(1)}) < slow (${slowEma.toFixed(1)})`);
      return res.json({ ok: true, ignored: true, reason: 'counter_trend_blocked' });
    }
  }

  // One relay per fresh 20m trigger × side × setup (multiple quality ENTERs/day OK).
  const trig = Number(body.triggerTs) || Date.now();
  const bucket = Math.floor(trig / (20 * 60 * 1000));
  const alertKey = `RB_${instrumentId}|${side}|${setupKind}|${dayKey || 'noday'}|${bucket}`;
  const now = Date.now();
  for (const [k, t] of recentRelay) {
    if (now - t > RELAY_TTL_MS) recentRelay.delete(k);
  }
  if (recentRelay.has(alertKey)) {
    return res.json({ ok: true, deduped: true });
  }

  const label = body.label || instrumentId;
  const emoji = side === 'LONG' ? '🟢' : '🔴';
  const title = body.title || setupKind;
  const price = body.price != null ? body.price : '—';
  const stop = body.stop != null ? body.stop : '—';
  const tp1 = body.tp1 != null ? body.tp1 : '—';
  const deskUrl = (process.env.DESK_URL || 'https://trendrunner.app').replace(/\/$/, '');
  const text =
    `${emoji} <b>ENTER NOW · Red Bar ${escHtml(label)} ${side}</b>\n` +
    `${escHtml(title)} (${escHtml(setupKind)})\n` +
    `Entry <b>$${escHtml(price)}</b> · Stop <b>$${escHtml(stop)}</b> · 1:1 <b>$${escHtml(tp1)}</b>\n` +
    `<a href="${deskUrl}">Open desk</a>`;

  try {
    const tg = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      }),
    });
    const tgJson = await tg.json().catch(() => ({}));
    if (!tg.ok || tgJson.ok === false) {
      console.error('[AlertRelay] Telegram failed:', tg.status, JSON.stringify(tgJson).slice(0, 200));
      return res.status(502).json({ ok: false, error: 'Telegram send failed' });
    }
    recentRelay.set(alertKey, now);
    console.log(`[AlertRelay] Telegram sent ${alertKey}`);
    return res.json({ ok: true });
  } catch (e) {
    console.error('[AlertRelay] Error:', e.message);
    return res.status(500).json({ ok: false, error: e.message });
  }
});

const port = process.env.PORT || 3000;
app.listen(port, '0.0.0.0', () => {
  console.log(`Health + alert relay listening on port ${port}`);
  if (String(process.env.REDBAR_BOT_ENABLED || 'false').toLowerCase() === 'true') {
    startWorker();
  } else {
    console.log('[Worker] Legacy RedBarBot 30s scanner disabled (REDBAR_BOT_ENABLED!=true).');
  }
  const publicUrl = (process.env.RENDER_EXTERNAL_URL || process.env.KEEP_ALIVE_URL || '').replace(/\/$/, '');
  if (publicUrl) {
    const everyMs = Number(process.env.KEEP_ALIVE_MS) || 4 * 60 * 1000;
    setInterval(() => {
      fetch(`${publicUrl}/health`).catch(() => {});
    }, everyMs);
    console.log(`[KeepAlive] Self-ping ${publicUrl}/health every ${everyMs / 1000}s`);
  } else {
    console.warn('[KeepAlive] Set RENDER_EXTERNAL_URL so free Render stays awake (plus GitHub RENDER_HEALTH_URL secret).');
  }
});

function startWorker() {
  const worker = fork('./bot.js', [], {
    env: { ...process.env, BOT_WORKER_ONLY: 'true' },
  });

  worker.on('exit', (code, signal) => {
    console.error(`[Worker] Scanner exited (code: ${code}, signal: ${signal || 'none'}). Restarting in 60 seconds.`);
    setTimeout(startWorker, 60_000);
  });

  worker.on('error', error => {
    console.error(`[Worker] Scanner failed to start: ${error.message}`);
  });
}
