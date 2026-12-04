'use strict';

/**
 * backtest_nifty_airenko_scalp.js
 * Compares NIFTY 15m AI Renko (ATR=14, Factor=3, Brick=33.33):
 *   1) Multiday Mode B (current: +66.66p -> +25p lock, ST flip)
 *   2) Intraday Mode B (15:20 IST squareoff)
 *   3) Intraday Scalp 35p (+15p BE, +35p full TP, -80p SL)
 *   4) Intraday Scalp 50p (+20p BE, +50p full TP, -80p SL)
 */

const { calculateAIRenkoSupertrend } = require('../js/ai_renko_supertrend.js');

async function fetchNifty15m(days = 59) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/%5ENSEI?range=${days}d&interval=15m`;
  const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  const j = await r.json();
  const res = j?.chart?.result?.[0];
  const ts = res.timestamp || [];
  const q = res.indicators?.quote?.[0] || {};
  const out = [];
  for (let i = 0; i < ts.length; i++) {
    const o = q.open?.[i], h = q.high?.[i], l = q.low?.[i], c = q.close?.[i];
    if (o == null || h == null || l == null || c == null) continue;
    out.push({ time: ts[i] * 1000, open: o, high: h, low: l, close: c });
  }
  return out;
}

function istMins(ts) {
  const d = new Date(ts + 19800000);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

function istDay(ts) {
  return new Date(ts + 19800000).toISOString().slice(0, 10);
}

function runVariant(candles, stArr, mode) {
  let pos = null;
  const trades = [];
  let prevTrend = stArr[0]?.trend;
  const isMultiday = mode === 'multiday_modeB' || mode === 'multiday_modeC';

  for (let i = 20; i < candles.length; i++) {
    const c = candles[i];
    const st = stArr[i];
    const mins = istMins(c.time);
    const day = istDay(c.time);
    const flipped = st.trend !== prevTrend;
    prevTrend = st.trend;

    if (pos) {
      // Intraday EOD 15:20 check
      if (!isMultiday && (mins >= 915 || day !== pos.day)) {
        const pts = pos.side === 'LONG' ? c.close - pos.entry : pos.entry - c.close;
        trades.push({ pts, reason: 'EOD_1520' });
        pos = null;
        if (day !== pos?.day && mins < 915 && flipped) {
          // allow new entry below
        } else {
          continue;
        }
      }
    }

    if (pos) {
      const fav = pos.side === 'LONG' ? c.high - pos.entry : pos.entry - c.low;
      const adv = pos.side === 'LONG' ? pos.entry - c.low : c.high - pos.entry;
      const curClosePts = pos.side === 'LONG' ? c.close - pos.entry : pos.entry - c.close;

      if (mode === 'multiday_modeC') {
        if (fav > pos.peakFav) pos.peakFav = fav;
        if (fav >= 120 && (pos.lock == null || pos.lock < 30)) pos.lock = 30;
        const hrsHeld = (c.time - pos.entryTs) / 3600000;
        if (hrsHeld >= 36 && pos.lock != null && pos.lock < 50) pos.lock = 50;
        if (pos.peakFav >= 180) {
          const atrTrail = pos.peakFav - 5 * (st.atr || 20);
          if (pos.lock == null || atrTrail > pos.lock) pos.lock = atrTrail;
        }
        if (pos.peakFav >= 700) {
          const s3 = pos.peakFav - 150;
          if (pos.lock == null || s3 > pos.lock) pos.lock = s3;
        }
        if (adv >= 150) {
          trades.push({ pts: -150, reason: 'CAP_SL_150' });
          pos = null;
          continue;
        }
        if (pos.lock != null && curClosePts <= pos.lock) {
          trades.push({ pts: pos.lock, reason: 'MODE_C_LOCK' });
          pos = null;
          continue;
        }
        if (flipped) {
          trades.push({ pts: curClosePts, reason: 'ST_FLIP' });
          pos = null;
        }
      } else if (mode === 'multiday_modeB' || mode === 'intraday_modeB') {
        if (fav >= 66.66) pos.lock = 25;
        if (pos.lock != null) {
          const curClosePts = pos.side === 'LONG' ? c.close - pos.entry : pos.entry - c.close;
          if (curClosePts <= pos.lock) {
            trades.push({ pts: pos.lock, reason: 'PROFIT_LOCK' });
            pos = null;
            continue;
          }
        }
        if (flipped) {
          const pts = pos.side === 'LONG' ? c.close - pos.entry : pos.entry - c.close;
          trades.push({ pts, reason: 'ST_FLIP' });
          pos = null;
        }
      } else {
        const beTrig = mode === 'scalp_35' ? 15 : 20;
        const tpTrig = mode === 'scalp_35' ? 35 : 50;
        const slPts = 80;
        if (fav >= tpTrig) {
          trades.push({ pts: tpTrig, reason: `TP_${tpTrig}P` });
          pos = null;
          continue;
        }
        if (fav >= beTrig) pos.be = true;
        if (pos.be && adv >= 0) {
          trades.push({ pts: 0, reason: 'BE_LOCK' });
          pos = null;
          continue;
        }
        if (!pos.be && adv >= slPts) {
          trades.push({ pts: -slPts, reason: 'SL_80P' });
          pos = null;
          continue;
        }
        if (flipped) {
          const pts = pos.side === 'LONG' ? c.close - pos.entry : pos.entry - c.close;
          trades.push({ pts, reason: 'ST_FLIP' });
          pos = null;
        }
      }
    }

    if (!pos && flipped) {
      if (!isMultiday && (mins < 555 || mins >= 900)) continue;
      pos = { side: st.trend === 1 ? 'LONG' : 'SHORT', entry: c.close, day, entryTs: c.time, peakFav: 0, lock: null, be: false };
    }
  }

  const n = trades.length;
  const wins = trades.filter((t) => t.pts > 0).length;
  const gw = trades.filter((t) => t.pts > 0).reduce((s, t) => s + t.pts, 0);
  const gl = Math.abs(trades.filter((t) => t.pts < 0).reduce((s, t) => s + t.pts, 0));
  const net = trades.reduce((s, t) => s + t.pts, 0);
  let eq = 0, pk = 0, dd = 0;
  for (const t of trades) {
    eq += t.pts;
    if (eq > pk) pk = eq;
    if (pk - eq > dd) dd = pk - eq;
  }
  const byReason = {};
  for (const t of trades) byReason[t.reason] = (byReason[t.reason] || 0) + 1;
  return {
    mode,
    trades: n,
    wr: n ? +(wins / n * 100).toFixed(1) : 0,
    netSpotPts: +net.toFixed(1),
    estRs1LotDelta05: Math.round(net * 0.5 * 65),
    pf: gl > 0 ? +(gw / gl).toFixed(2) : 99,
    maxDdPts: +dd.toFixed(1),
    byReason,
  };
}

(async () => {
  const candles = await fetchNifty15m(59);
  const stArr = calculateAIRenkoSupertrend(candles, {
    atrLength: 14,
    baseFactor: 3,
    autoBrickSize: false,
    manualBrickSize: 33.33,
  });
  console.log('NIFTY 15m bars:', candles.length, 'days:', +((candles[candles.length - 1].time - candles[0].time) / 86400000).toFixed(1));
  for (const m of ['multiday_modeB', 'multiday_modeC', 'intraday_modeB', 'scalp_35', 'scalp_50']) {
    console.log(JSON.stringify(runVariant(candles, stArr, m)));
  }
})();
