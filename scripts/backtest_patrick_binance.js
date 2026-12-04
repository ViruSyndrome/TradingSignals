'use strict';

const { computeATR, createInitialState, stepPatrickBar } = require('../js/patrick_swing_engine.js');

async function fetchBinance(symbol, interval, totalBars) {
  let endTime = Date.now();
  const all = [];
  while (all.length < totalBars) {
    const limit = Math.min(1500, totalBars - all.length);
    const url = `https://fapi.binance.com/fapi/v1/klines?symbol=${symbol}&interval=${interval}&limit=${limit}&endTime=${endTime}`;
    const raw = await (await fetch(url)).json();
    if (!Array.isArray(raw) || !raw.length) break;
    const chunk = raw.map((k) => ({ t: +k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] }));
    all.unshift(...chunk);
    endTime = chunk[0].t - 1;
    if (raw.length < limit) break;
  }
  const seen = new Set();
  return all.filter((b) => (seen.has(b.t) ? false : (seen.add(b.t), true))).sort((a, b) => a.t - b.t);
}

function runPatrick(bars, tf, volFilter) {
  const atrArr = computeATR(bars, 14);
  let state = createInitialState();
  for (let i = 0; i < bars.length; i++) {
    const res = stepPatrickBar(bars, i, state, { tf, mode: 'ALL', volFilter, atrFilter: false, singleLotTrail: true, atrArr });
    state = res.state;
  }
  const trades = state.closedTrades || [];
  const FEE_PCT = 0.09; // 0.09% RT
  const pcts = trades.map((t) => {
    const ep = Number(t.entry || 0);
    const pts = Number(t.grossPts ?? t.pts ?? t.netPts ?? 0);
    return ep > 0 ? (pts / ep) * 100 - FEE_PCT : 0;
  });
  const n = pcts.length;
  const wins = pcts.filter((x) => x > 0).length;
  const net = pcts.reduce((s, x) => s + x, 0);
  const gw = pcts.filter((x) => x > 0).reduce((s, x) => s + x, 0);
  const gl = Math.abs(pcts.filter((x) => x < 0).reduce((s, x) => s + x, 0));
  let eq = 0, pk = 0, dd = 0;
  for (const x of pcts) { eq += x; if (eq > pk) pk = eq; if (pk - eq > dd) dd = pk - eq; }
  return { tf, volFilter, trades: n, wr: n ? +(wins / n * 100).toFixed(1) : 0, netPct: +net.toFixed(2), pf: gl > 0 ? +(gw / gl).toFixed(2) : 99, maxDdPct: +dd.toFixed(2) };
}

(async () => {
  for (const sym of ['BTCUSDT', 'XAUUSDT']) {
    const b15 = await fetchBinance(sym, '15m', 15000);
    const b30 = await fetchBinance(sym, '30m', 8000);
    console.log(`=== PATRICK NILL: ${sym} (~156d) ===`);
    console.log(JSON.stringify(runPatrick(b15, '15m', false)));
    console.log(JSON.stringify(runPatrick(b15, '15m', true)));
    console.log(JSON.stringify(runPatrick(b30, '30m', false)));
    console.log(JSON.stringify(runPatrick(b30, '30m', true)));
  }
})();
