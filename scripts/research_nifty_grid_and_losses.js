'use strict';

async function fetchYahoo(symbol, range, interval) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=${interval}`;
  const j = await (await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } })).json();
  const res = j?.chart?.result?.[0];
  const ts = res.timestamp || [], q = res.indicators?.quote?.[0] || {};
  const out = [];
  for (let i = 0; i < ts.length; i++) {
    const o = q.open?.[i], h = q.high?.[i], l = q.low?.[i], c = q.close?.[i];
    if (o == null || h == null || l == null || c == null) continue;
    out.push({ t: ts[i] * 1000, o, h, l, c });
  }
  return out;
}

function calcEma(values, period) {
  const k = 2 / (period + 1), out = new Array(values.length).fill(null);
  let ema = null;
  for (let i = 0; i < values.length; i++) {
    if (i < period - 1) continue;
    if (ema == null) { let s = 0; for (let j = i - period + 1; j <= i; j++) s += values[j]; ema = s / period; }
    else ema = values[i] * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}

function calcAtr(bars, period) {
  const out = new Array(bars.length).fill(null);
  const trs = bars.map((b, i) => (i === 0 ? b.h - b.l : Math.max(b.h - b.l, Math.abs(b.h - bars[i - 1].c), Math.abs(b.l - bars[i - 1].c))));
  let rma = null;
  for (let i = 0; i < bars.length; i++) {
    if (i < period - 1) continue;
    if (rma == null) { let s = 0; for (let j = 0; j <= i; j++) s += trs[j]; rma = s / period; }
    else rma = (rma * (period - 1) + trs[i]) / period;
    out[i] = rma;
  }
  return out;
}

function calcSupertrend(bars, period, mult) {
  const atr = calcAtr(bars, period);
  const out = new Array(bars.length).fill(null);
  let upper = 0, lower = 0, dir = 1;
  for (let i = 0; i < bars.length; i++) {
    if (atr[i] == null) continue;
    const hl2 = (bars[i].h + bars[i].l) / 2;
    const bu = hl2 + mult * atr[i], bl = hl2 - mult * atr[i];
    if (i === period - 1 || out[i - 1] == null) { upper = bu; lower = bl; dir = bars[i].c >= hl2 ? 1 : -1; }
    else {
      upper = (bu < upper || bars[i - 1].c > upper) ? bu : upper;
      lower = (bl > lower || bars[i - 1].c < lower) ? bl : lower;
      if (dir === 1 && bars[i].c < lower) dir = -1;
      else if (dir === -1 && bars[i].c > upper) dir = 1;
    }
    out[i] = { dir, line: dir === 1 ? lower : upper };
  }
  return out;
}

function runCombo(bars, { stLen, stMult, lockTrig, lockFloor, trailMult, capSl, useFilter = true }) {
  const ema30 = calcEma(bars.map((b) => b.c), 30);
  const atr14 = calcAtr(bars, 14);
  const st = calcSupertrend(bars, stLen, stMult);
  const optPnl = (pts, daysHeld) => pts * 0.5 * 65 - 450 - Math.max(0, daysHeld) * 220;

  let pos = null, prevDir = null, flipIdx = -999;
  const trades = [];

  for (let i = 35; i < bars.length; i++) {
    const b = bars[i], s = st[i], e30 = ema30[i], ePrev = ema30[i - 3], a = atr14[i];
    if (!s || e30 == null || ePrev == null || a == null) continue;
    if (prevDir !== null && s.dir !== prevDir) flipIdx = i;
    prevDir = s.dir;

    if (pos) {
      const fav = pos.side === 'LONG' ? b.h - pos.entry : pos.entry - b.l;
      const adv = pos.side === 'LONG' ? pos.entry - b.l : b.h - pos.entry;
      const cur = pos.side === 'LONG' ? b.c - pos.entry : pos.entry - b.c;
      const hrs = (b.t - pos.ts) / 3600000;
      if (fav > pos.peak) pos.peak = fav;

      if (lockTrig > 0 && fav >= lockTrig && (pos.lock == null || pos.lock < lockFloor)) pos.lock = lockFloor;
      if (trailMult > 0 && pos.peak >= 150) {
        const tr = pos.peak - trailMult * a;
        if (pos.lock == null || tr > pos.lock) pos.lock = tr;
      }

      if (adv >= capSl) {
        trades.push({ pts: -capSl, optRs: optPnl(-capSl, hrs / 24), mfe: pos.peak, reason: 'CAP_SL', side: pos.side, distAtr: pos.distAtr });
        pos = null; continue;
      }
      if (pos.lock != null && cur <= pos.lock) {
        trades.push({ pts: pos.lock, optRs: optPnl(pos.lock, hrs / 24), mfe: pos.peak, reason: 'LOCK_TRAIL', side: pos.side, distAtr: pos.distAtr });
        pos = null; continue;
      }
      if (s.dir !== (pos.side === 'LONG' ? 1 : -1)) {
        trades.push({ pts: cur, optRs: optPnl(cur, hrs / 24), mfe: pos.peak, reason: 'ST_FLIP', side: pos.side, distAtr: pos.distAtr });
        pos = null;
      }
      continue;
    }

    const nearFlip = (i - flipIdx) <= 2;
    const dist = Math.abs(b.c - e30) / a;
    const slope = e30 - ePrev;
    const okLong = s.dir === 1 && b.l > e30 && (!useFilter || (nearFlip && dist >= 0.4 && dist <= 1.8 && slope > a * 0.1));
    const okShort = s.dir === -1 && b.h < e30 && (!useFilter || (nearFlip && dist >= 0.4 && dist <= 1.8 && slope < -a * 0.1));
    if (okLong || okShort) {
      pos = { side: okLong ? 'LONG' : 'SHORT', entry: b.c, ts: b.t, peak: 0, lock: null, distAtr: +dist.toFixed(2) };
    }
  }

  const n = trades.length;
  const wins = trades.filter((t) => t.optRs > 0).length;
  const netRs = trades.reduce((s, t) => s + t.optRs, 0);
  const gw = trades.filter((t) => t.optRs > 0).reduce((s, t) => s + t.optRs, 0);
  const gl = Math.abs(trades.filter((t) => t.optRs < 0).reduce((s, t) => s + t.optRs, 0));
  let eq = 0, pk = 0, dd = 0;
  for (const t of trades) { eq += t.optRs; if (eq > pk) pk = eq; if (pk - eq > dd) dd = pk - eq; }
  const losses = trades.filter((t) => t.optRs <= 0);
  const lossAudit = {
    totalLosses: losses.length,
    wentGreen20p: losses.filter((t) => t.mfe >= 20).length,
    wentGreen40p: losses.filter((t) => t.mfe >= 40).length,
    wentGreen60p: losses.filter((t) => t.mfe >= 60).length,
    avgMfeOnLosses: losses.length ? +(losses.reduce((s, t) => s + t.mfe, 0) / losses.length).toFixed(1) : 0,
    byReason: losses.reduce((m, t) => ((m[t.reason] = (m[t.reason] || 0) + 1), m), {}),
  };
  return { stLen, stMult, lockTrig, lockFloor, trailMult, capSl, trades: n, optWR: +(wins / n * 100).toFixed(1), netOptRs1Lot: Math.round(netRs), pf: gl > 0 ? +(gw / gl).toFixed(2) : 99, maxDdRs1Lot: Math.round(dd), lossAudit };
}

(async () => {
  const bars = await fetchYahoo('^NSEI', '730d', '1h');
  const grid = [
    { stLen: 10, stMult: 3, lockTrig: 66.66, lockFloor: 25, trailMult: 3, capSl: 120 },
    { stLen: 10, stMult: 3, lockTrig: 45, lockFloor: 20, trailMult: 3, capSl: 120 },
    { stLen: 10, stMult: 3, lockTrig: 120, lockFloor: 30, trailMult: 5, capSl: 150 },
    { stLen: 10, stMult: 2.5, lockTrig: 66.66, lockFloor: 25, trailMult: 3, capSl: 120 },
    { stLen: 14, stMult: 3, lockTrig: 66.66, lockFloor: 25, trailMult: 3, capSl: 120 },
    { stLen: 10, stMult: 3, lockTrig: 50, lockFloor: 20, trailMult: 2.5, capSl: 100 },
  ];
  for (const cfg of grid) console.log(JSON.stringify(runCombo(bars, cfg)));
})();
