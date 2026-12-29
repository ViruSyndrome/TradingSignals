# Trading Signals Progress & Strategy Document

## Pre-Live Bot Promotion Rule (Mandatory — Dec 21, 2026)
Before enabling `AUTO_TRADE=true` on any bot or mode, verify:
1. **Zero Cross-Bot Interference:** `manual-redbar-manager` / `manual-binance-manager` ignore the bot's state & book (`modeA`/`modeB`/`modeC`/`pos`/`optPos`), and paper bots cannot pause live bots.
2. **Same-Bar Order Mutex & Error Isolation:** Persist `lastLiveEntryBarTs` before/at live order placement and wrap `notify()` in `try/catch` so no formatting error can stall `lastProcessedTs` or cause duplicate orders.
3. **Full Live-Path Verification:** Run `node scripts/test_futures_bots.js`, check all live/notify branches, verify `/v2/fundlimit` & token `exp`, and inspect `pm2 logs` + `/v2/orders` after the first live signal.

---

## 2026 Red Bar Futures Desk Overhaul (ACTIVE ARCHITECTURE ✅)

TrendRunner has transitioned from a multi-coin spot scoreboard into a dedicated **Red Bar Futures Desk** (`CONFIG.ui.redBarOnly = true`) for **BTC** (`02:30–03:30 IST` mark window), **XAU / Gold** (`01:30–02:30 IST`), and **NIFTY** (`15:15–15:45 IST` institutional close).

### The 4-Pillar Playbook (`js/redbar_trend.js` & `js/range_ema_ui.js`)
1. **Mark-Window Fibonacci Boxes (`0 · 0.44 · 0.5 · 0.56 · 1`):** Drawn from each session's mark window and extended across the chart. Price inside `[0, 1]` = sideways accumulation (`WAIT`). Outside = directional expansion.
2. **1H First Red Candle (Session Pivot):** Skip the day's opening candle and mark the first closed 1H red candle (`High` / `Low`).
   - **Trade 1:** Morning departure away from the 1H first-red bar.
   - **Trade 2:** 2–3h revisit (1.5h–6.5h window) testing the 1H first-red bar (`reject_bull` / `reject_bear` continuation vs `reverse_bull` / `reverse_bear` flip).
3. **Session Liquidity Clock (`Asia → London → US`):** Pre-London holds morning bias; London (`12:30–16:30 IST`) sweeps Asia H/L and reverses (`detectSessionSweep`); US (`16:30–18:30 IST`) hunts London/Asia H/L.
4. **Structural Stops, `+0.8R → Breakeven` Lock & `≥1.5R` Liquidity Targets:**
   - Fixed the original 0.59 Long R:R bug by selecting tight local structural stops (`0.28%–1.50%`) and building an ordered liquidity magnet ladder (`PDH/PDL`, `London H/L`, `Asia H/L`, `Fib extensions`, `prior-day bands`) that guarantees `bookZone` is **≥1.5R**.
   - Moving the stop to Breakeven (`+0.10%` fee cushion) once price reaches `+0.8R` lifted 83-day 30m+1H walk-forward performance (`node redbar_desk_backtest.js`) from `-13.19%` (naive breakout) to **56.9% win rate (`n=58`), +1.33% net total, and +2.31% in the unseen out-of-sample second half**.
5. **Futures-Only Sizing & Liquidation Protection:**
   - Added `RedBarTrend.futuresSizing()` + inline Futures Sizing bar on the desk + upgraded `#riskSection` to support both **Futures LONG** (`Stop < Entry`) and **Futures SHORT** (`Stop > Entry`), computing 1R dollar risk, position notional, contract quantity, safe isolated leverage, and estimated liquidation price.

---

## Historical Archive: Legacy Multi-Coin Spot Engine

### What We Built Previously

1. **Cloud Hosting Migration:** Moved the bot from your local PC to Render.com so it runs 24/7 without keeping your computer awake. Set up UptimeRobot to prevent it from sleeping.
2. **Dashboard Upgrades:**
   - Added 4-tier Trade Quality badges (Golden Entry, Risky Momentum, Mild Buy, Weak/Avoid).
   - Integrated live Fear & Greed Index to gauge market sentiment.
   - Added "High Confidence" filter and smart sorting (Golden Entries appear first).
3. **Robustness & Cleanups:**
   - Replaced fragile `eval()` loading in the bot with proper `require()` modules.
   - Added disk persistence for alerts (`lastAlerted.json`) so the bot doesn't spam you if it restarts.
4. **The Backtester:** Built a comprehensive historical backtesting engine (`backtest.js`) that replays 250 days of real Binance data against our signal math to prove what works and what doesn't.

## The Backtest Reality Check

We ran three iterations of the backtester:

1. **Initial Thresholds:** 38% win rate, -2.1% average return. ("Golden Entry" never fired because thresholds were impossibly strict).
2. **Looser Thresholds:** 33.5% win rate, -1.52% average return. (Traded more, but caught too many bad trades).
3. **Stricter Thresholds:** 29.5% win rate, -3.27% average return. (Traded less, but lost MORE money).

**Why did stricter thresholds fail?**
In crypto, when a coin crashes hard enough to trigger a "Strict Strong Buy" (extremely oversold RSI + bottom Bollinger band), it's usually not a dip — it's a death spiral. Buying deeply oversold coins is called catching a falling knife.

## The Strategy to Actually Improve Success Rate

Tweaking the global score threshold isn't enough. We need structural changes. Our 3-step plan will definitively improve the success rate:

1. **Backtested Winners Filter:** The backtester proved this engine *is* highly profitable on 9 specific coins (INJ, LDO, THETA, UNI, TRX, TAO, RUNE, ETH, BTC), but loses heavily on others (DOT, BCH, SAND). We will add a hard filter so the dashboard *only* recommends buys for these 9 proven winners. If you only trade these, your historical average return flips to positive.
2. **Market Regime (Fear & Greed) Gate:** Currently, the engine buys altcoins even when the whole market is crashing. We will wire the Fear & Greed index into the engine. If the market is in "Greed" (score > 60), we discount buy signals. We only buy when the market is fearful.
3. **Momentum Over Mean-Reversion:** We will change the scoring weights. Currently, low RSI (oversold) gives +2.0 points, while Moving Average Crossover (momentum) gives +1.5 points. In crypto, trend following works better than buying dips. We will flip these weights to reward momentum.

These 3 steps shift the strategy from "guesswork" to "data-driven".

## Iteration 4 — Trend-Aware Momentum Engine (IMPLEMENTED ✅)

We executed the 3-step plan, with corrections that made it more robust:

### What changed

1. **Trend-aware RSI & Bollinger (the falling-knife fix):** Oversold RSI / lower-band touches now only earn buy points when price is *above* its long SMA (uptrend = pullback buy). In a downtrend, oversold earns **zero** — no more knife-catching. This is stronger than just flipping weights.
2. **Momentum weighted above mean-reversion:** Dual MA alignment is now the heaviest signal (±2.0), RSI reduced to ±1.5.
3. **Fear & Greed gate (in the engine, not just the UI):** `Signals.generate` accepts `fearGreed`. Extreme Greed (≥75) subtracts 1.0 from buy scores; Extreme Fear (≤20) subtracts 0.5 (broad crashes make individual buy signals unreliable). Dashboard and bot both feed it in.
4. **Config-driven winners filter:** `CONFIG.assets.provenWinners` + `CONFIG.signals.winnersOnlyBuys`. Buy signals on assets outside the list are downgraded to NEUTRAL (dashboard + Telegram bot). The backtester bypasses the filter so the list can be re-validated. **Re-run `node backtest.js` monthly and refresh this list — it reflects a 250-day window and WILL go stale.**
5. **Backtester fixes:** Added a 2R take-profit exit (matches the 1:2 RRR education section) and fixed a real bug — `Indicators.atr()` returns an array, so the old stop-loss compared price against `NaN` and **never fired** in iterations 1–3. Stops now actually trigger (52 stop-outs in iteration 4).

### Iteration 4 backtest results (250 days, all 46 coins)

- All coins, new engine: 302 trades, 27.2% WR, −2.57% avg — confirms most alts are still losers; the edge is *coin selection*, not signal tweaks.
- **Winners-only strategy (what the tool now actually recommends): 68 trades, 45.6% win rate, +1.27% avg return per trade** — the first profitable configuration across all four iterations.
- Winners list re-validated under the new engine: **INJ, LDO, NEAR, TAO, RENDER, TRX, UNI, RUNE** (THETA, ETH, BTC dropped out; NEAR and RENDER earned their way in).
- With the 2R take-profit + working stop-loss, a 45.6% win rate is comfortably profitable (breakeven at 1:2 RRR is ~34%).

### Honest caveats

- The winners list is fitted to one 250-day window — treat it as a rotating watchlist, not gospel. Re-validate monthly.
- 68 trades is a modest sample; expect variance.
- Backtest uses daily closes for stop/TP checks — intraday wicks would change some exits.

## Validation Phase — Realism Check (COMPLETED ✅)

To avoid overfitting, we stress-tested the profitable setup before any new tuning.

### Validation upgrades added to backtest.js

1. **Realistic execution costs:** 0.10% fee + 0.10% slippage per side (0.40% round-trip).
2. **Next-bar execution model:** signals trigger on day N close, entries/exits fill at day N+1 open.
3. **Walk-forward mode:** `node backtest.js --walk-forward` with train window days 0-149 and out-of-sample test window days 150-249.

### Results under realistic costs + next-bar fills

- **All assets:** 316 trades, 25.9% WR, **-2.61% net avg return** (gross -2.22%).
- **Configured winners-only list (INJ, LDO, NEAR, TAO, RENDER, TRX, UNI, RUNE):** 71 trades, 40.8% WR, **+1.01% net avg return** (gross +1.42%).

### Walk-forward out-of-sample result (most important)

- Train selected winners: **NEAR, INJ, RENDER, FET, TRX, TAO**.
- Test window (only those selected winners): 27 trades, 44.4% WR, **+0.96% net avg return** (gross +1.36%).

### Interpretation

- The edge **survives realistic costs and out-of-sample testing**, but it is modest.
- We should avoid aggressive tuning now and instead continue validation discipline (rolling walk-forward and cost sensitivity).

## Rolling Robustness Extension (COMPLETED ✅)

We upgraded the validator with two additional modes:

1. **Rolling Walk-Forward:** `--walk-forward-rolling` runs 3 windows (120-day train, 60-day test).
2. **Cost Sweep:** `--cost-sweep` runs round-trip costs at 0.20%, 0.40%, and 0.60%.

### Combined Out-of-Sample (all rolling test windows)

- **0.20% RT:** 41.9% WR, **+0.39% net avg return**
- **0.40% RT:** 39.5% WR, **+0.05% net avg return**
- **0.60% RT:** 39.5% WR, **-0.15% net avg return**

### Practical takeaway

- The edge is **real but thin**. It survives only under lower-to-moderate execution costs.
- At high friction (0.60% round-trip), expectancy turns negative.
- This strategy should be used only when your actual fees/slippage are kept near or below the 0.40% round-trip zone.

## Winners List Tightened to Robust Survivors (COMPLETED ✅)

- Rolling walk-forward showed only **NEAR, INJ, TRX** were selected in all 3 train windows and held up out-of-sample; RENDER and RUNE failed the robustness test and were dropped.
- New live list: **NEAR, INJ, TRX** (core) + **LDO, TAO, UNI** (probation — marginal full-window positives).
- Full-window validation with realistic costs: **54 trades, 42.6% WR, +1.35% net avg return** (vs +1.01% with the old 8-coin list).

## Final Forward-Testing Protocol (ACTIVE 🚀)

1. **Code Freeze:** Parameter tuning is frozen to prevent overfitting.
2. **Forward Testing:** System is running live on Render/Netlify for a 2-4 week forward-testing period.
3. **Execution Rules:** Use Binance BNB fee discount + Limit orders to keep round-trip costs ≤ 0.40%.
4. **Monthly Ritual:** Run `node backtest.js --walk-forward-rolling` on the 1st of every month to refresh `provenWinners`.

## Engineering Audit & Roadmap Execution (Week 1) (COMPLETED ✅)

- Successfully executed a full Week 1 infrastructure upgrade based on a senior engineering audit.
- **Math & Caching Fixes:** Ripped out legacy 4-hour CoinGecko caching logic from dashboard (`api.js`), forcing live 55-second Binance sync. Upgraded Moonshot scanner to use exactly 250 candles (instead of 50) and ingest Fear & Greed indices, guaranteeing perfect mathematical parity between the scanner and the dashboard.
- **Config Alignment:** Flipped `winnersOnlyBuys` and `coreOnlyBuys` to `true` to match backtest findings. Removed hardcoded filters from `bot.js` so it trusts the shared `signals.js` engine.
- **Security & Infrastructure:** Replaced dangerous `eval()` calls in `check.js` with secure `require()` modules. Added a unit testing suite (`npm test`). Created `README.md`, `LICENSE`, and `.env.example`. Renamed `portfolio.json` to `ownedAssets.json`.
- **UI Polish:** Hidden dead asset class tabs (Stocks, Forex, Commodities) and added cache-busting strings to `scanner.js`.


## Product updates (Sep 2026 — v6.14–6.18)

- **v6.14:** Strong Buy tightened to score ≥ 4, 100% confidence, cool RSI (daily core).
- **v6.15:** Live **50/50** exits — bank half at +10%, trail runner 2× ATR, 7d hold leftovers.
- **v6.16:** Moonshot **4H CONFIRM/WAIT** (EMA/breakout retest; no chase); Watch vs Holdings clarified.
- **v6.17:** **5m Scalper** re-enabled (CONFIRM/WAIT, config knobs); CLI `--scalps`; moonshot CLI defaults to **4h**; visual BT engine by timeframe.
- **v6.18:** Moonshots **no longer auto-star** into Watch; Holdings **multi-lot** editable Binance entry (price + datetime); **I followed this** suggestion ledger (wins/losses); logo fetch script + multi-CDN fallbacks; weekly Action runs moonshot/scalp **research** logs without rewriting winners.

---

## Dec 1–2, 2026 — Manual Trade Takeover Bots & Strategy Research

### Live Infrastructure Updates
- **`manual-redbar-manager` (Dhan NIFTY/SENSEX Options):** Option B SL (`5m` candle close past adverse Red Bar grid line) + Lot-Aware Mode C exits (`1 lot`: `+1×` Opt BE, `+2×+` Spot Trail `1×` behind; `2+ lots`: partial booking + trail) + `15:20 IST` MIS squareoff.
- **`manual-binance-manager` (Binance USD-M Perps — `BTCUSDT`, `XAUUSDT`, `CLUSDT`, `NATGASUSDT`):** `30m` First Red Bar (`16:00–17:00 ET` mark reset, `< 0.10%` micro-doji guard) + Option B `5m` SL + Mode C exits (`+1×` `BE_FEE_LOCK` at `±0.12%`, `+2×` `50%` partial + `+1×` trail, `+3×+` ratchet). Subtracts `ha-cci-btc-trader` slice on `BTCUSDT`.
- **Key Bug Fixes Deployed:**
  - `gridLine` + `computeRelativeGrid`: Snaps `+1×/+2×/+3×` and Option B SL to exact Red Bar chart lines relative to entry, enforcing `>= max(0.35×H, 0.25%)` on Binance so tight Red Bars (e.g. `XAUUSDT`) never arm `BE_FEE_LOCK` below `+0.12%` and instant-exit.
  - `completedBars` (`js/futures_bot_runtime.js`): Fixed `tfToMinutes(number)` fallback that treated `5m` (`300000ms`) as `15m`, eliminating 15-minute stale-bar SL triggers.
  - **TrendRunner UI (`js/config.js`, `js/range_ema_ui.js`):** Added `CRUDE` (`CLUSDT`) & `NATGAS` (`NATGASUSDT`) tabs and synced `dayMode: 'ny'` prior-NY-day fallback so UI `30m` Red Bar lines match `manual-binance-manager`.

### Backtest: 5m `SuperTrend(10,3)` + `EMA 30` Clean-Gap + Wait-Zone + `30m` Red Bar Mode C (`scripts/backtest_st_ema30_redbar.js`, ~13.9 days)
- **`XAUUSDT`:** 97 trades | **40.2% WR** | **-1.37%** (`-$6.83` on `$500`) | **PF 0.93** | MaxDD 4.38%
- **`BTCUSDT`:** 152 trades | **30.9% WR** | **-11.56%** (`-$57.80` on `$500`) | **PF 0.76** | MaxDD 15.04%
- **`NATGASUSDT`:** 159 trades | **28.3% WR** | **-14.76%** (`-$73.79` on `$500`) | **PF 0.59** | MaxDD 15.12%
- **`CLUSDT`:** 145 trades | **26.9% WR** | **-17.41%** (`-$87.04` on `$500`) | **PF 0.48** | MaxDD 17.41%
- **Finding:** Mechanical re-entry on every `EMA 30` touch-and-leave overtrades during choppy sessions (`7–11` trades/day, `50–92` Option B SL hits). Needs tighter filtering (`1m` confirmation, max 1 entry per flip leg, active-session / Vol-Band gating) before enabling entry Telegram alerts.
- **Scheduled Audit:** Saturday **Dec 5, 2026 (10:00–10:45 AM IST)** full go/no-go review across all live & paper bots.

### Dec 4, 2026 — 3-Year NIFTY & 156-Day Binance Multi-Exit Research (`scripts/research_2yr_all.js`)
- **3-Year NIFTY (`^NSEI` `1h`, 1,080 days, `5,085` bars, `0.5Δ` + `₹450` friction + `₹220/d` theta):**
  - `Mode A`: 156 trades · 37.8% WR · `-₹30,951` (PF `0.96`, MaxDD `₹303,174`)
  - `Mode C`: 140 trades · 49.3% WR · `+₹9,816` (PF `1.03`, MaxDD `₹144,776`)
  - `Hybrid_B_Trail`: 136 trades · 53.7% WR · `+₹60,077` (PF `1.24`, MaxDD `₹90,046`)
  - `Mode B`: 146 trades · 58.9% WR · `+₹111,350` (PF `1.34`, MaxDD `₹151,533`)
  - **`ST10_EMA30_Hybrid` (`ST(10,3)` + `EMA 30` Slope + `0.4–1.8 ATR` + `Mode B` Lock + `3× ATR` Trail):** **88 trades · 56.8% WR · `+₹85,658` · `PF 1.67` · `MaxDD ₹35,052`**
  - **Tuned #1 Grid Winner (`scripts/research_nifty_grid_and_losses.js`, `+50p→+20p` Lock + `2.5× ATR` Trail + `-100p` Cap):** **88 trades · 46.6% WR · `+₹107,594` (`PF 1.90`, `MaxDD ₹45,522`)** — `8×` better than `Mode C` (`+₹13,395`, `PF 1.07`). Loss audit showed **63% (`24/38`) of losing trades went `+20p+` green first** (avg MFE `+50.4p`).
- **Patrick Nill (`patrick_swing_engine.js`) Audit:**
  - **3-Year NIFTY (`1h`):** `ALL` = 35 trades · 34.3% WR · `+₹6,026` (`PF 1.05`, MaxDD `₹44,226`); `CONFIRMED_BREAKOUT` = 14 trades · `+₹10,271` (`PF 1.20`). Fixed `patrick-nifty-paper` (`PATRICK_VOL_FILTER=false`, `PATRICK_AUTO_TRADE=false`) after discovering `IDX_I/13` zero-volume blocked all signals.
  - **156-Day Binance (`15m`/`30m`):** `BTCUSDT` best `-2.57%` (`PF 0.90`), `XAUUSDT` best `-1.23%` (`PF 0.92`) — no edge on 24h Binance.
- **3-Year Walk-Forward & `5m` Exit Validation (`scripts/research_nifty_walkforward.js`):**
  - **1h Walk-Forward (First 2Y IS vs Unseen Last 1Y OOS, SL-first worst-case):** `40/18/T2/C80` (`+40p→+18p` Lock, `2× ATR` Trail, `-80p` Cap) scored **IS `PF 1.73` (`+₹57,841`, MaxDD `₹31,387`)** and **OOS `PF 8.81` (`+₹105,293`, MaxDD `₹6,118`)** → **`+₹163,134` combined on `1` lot**.
  - **5m `SWEETSPOT` Exits (83d, after `₹200`/trade):** **`ModeC_Current` (`+₹23,193`, `PF 2.02`, MaxDD `₹12,292`)** crushed `Fixed_2x_TP` (`+₹8,085`, `PF 1.36`) and `FastLock_HalfStep` (`+₹1,757`, `PF 1.12`) — confirming `manual-redbar-manager` stays on `Mode C`.
- **1-Year (`358–367d`) Binance `1h` & `4h` Swing Research (`scripts/research_binance_1h_4h.js`, `0.09%` RT fees):**
  - **`XAUUSDT 1h` `ST(10,3) + EMA 30 Slope + 0.4–1.8 ATR`:** **116 trades · 48.3% WR · `+41.45%` unlevered · `PF 1.84` · `MaxDD 11.18%`**.
  - **`4h AI Renko (14,6)` `Mode B` (`+1.5% → +0.5%` lock):**
    - `BTCUSDT 4h`: 11 trades · **90.9% WR** · **`+25.05%`** · `PF 8.19` · `MaxDD 3.48%`
    - `XAUUSDT 4h`: 16 trades · **87.5% WR** · **`+29.56%`** · `PF 5.08` · `MaxDD 4.27%`
    - `ETHUSDT 4h`: 13 trades · **84.6% WR** · **`+29.05%`** · `PF 2.17` · `MaxDD 23.60%`
  - Froze `ha-cci-btc-trader` & `ai-renko-eth-trader` to paper-only (`AUTO_TRADE=false`) and launched 6 Dhan paper/signal bots (`sweetspot-nifty-paper`, `ai-renko-nifty-paper`, `ai-renko-sensex-live`, `patrick-nifty-paper`, `redbar-trade1-paper`, `ha-cci-dhan-paper`, `nov6-nifty-track1`, `redbar-advanced-paper`).
- **156-Day Binance (`BTCUSDT` & `XAUUSDT` `15m`, `15,000` bars, `0.09%` RT fees):**
  - All 5 mechanical `15m` ST-flip exit plans lost (`PF 0.38–0.64`) due to `121–325` trades in 15m chop.
  - **Inference:** Keep **`manual-binance-manager`** for exits (which made `+$46.29` gross Dec 1–4 with discretionary entries) and **never** automate `15m` ST flips on Binance; cut trade frequency to `2–4`/day at `20×–25×`. On NIFTY, **`ST(10,3) + EMA 30 Slope + 0.4–1.8× ATR` + `Mode B` fast lock** is the clear structural winner.


### Dec 6, 2026 — Volume Profile Multi-TF Research & TrendRunner UI Overhaul
- **Volume Profile 3-Strategy Multi-Timeframe Backtest (`Row Size = 60`, `VA = 70%`, Prior-Day Session, `2R` TP, Zero Lookahead):**
  - **24/7 Crypto & Gold (`BTCUSDT`, `ETHUSDT`, `XAUUSDT` across `5m/15m/30m/1h/4h`):** Combined system lost across every timeframe (`PF 0.30–0.74`). `S2 VA Reversal` was run over on trends (`PF 0.18–0.74`). Only `S3 VA Breakout + Pullback + BOS` on `XAUUSDT 15m/30m` (`PF 1.28` / `1.19`) and `BTCUSDT 5m` (`PF 1.17`) were mildly positive.
  - **India Indices (`NIFTY` `233d`, `SENSEX` `242d`, Intraday `09:20–15:15 IST`, EOD flat):** Combined `ALL` lost (`PF 0.50–0.93`). However, **`NIFTY` `S2 VA Reversal` standalone** was profitable on **`5m` (`44.4%` WR, `PF 1.17`, `+482 pts` / `+₹31,310`)** and **`15m` (`51.6%` WR, `PF 1.18`, `+399 pts` / `+₹25,925`)** — overnight holding failed (`PF 0.72`).
- **TrendRunner UI & Chart Engine Upgrades (`10cd206`..`7535e8d`):**
  - **Added `1m` Charts** across all instruments (`js/config.js`, `server.js` `/api/dhan/ohlc` `1m` mapping, `js/range_ema_ui.js`).
  - **Added `04 — ORDER BLOCKS` (`🧱 OB`):** Swing-displacement Order Block detector (`ob_strength: 5`, `origin: 12`, `ATR: 14`, `body/ATR >= 0.8`, optional `strictSweep: 20`, `minQuality: 65`, `maxHistorical: 180`, `maxFresh: 3`, plus **`Show mitigated (past) OBs`** dashed history toggle).
  - **Added `⚡ POWER MATRIX` Top-Right HUD:** Live 5-row confluence readout (`EMA30`, `INT`, `OB`, `BIAS`, `RISK`).
  - **Fixed `CLUSDT` / `NATGASUSDT` Y-Axis Squashing:** Replaced hardcoded `1` / `0.5` `minRange` floors in `zoom.limits.y` and `_bindCanvasAxisInteractions` with price-proportional `Math.max(refPrice * 0.0005, 1e-4)`.
  - **Project-Safe Smart Refresh:** Binance tabs refresh every **`8s`**, Dhan tabs stay at **`30s`** (backed by `45s` `/api/dhan/ohlc` cache), and background tabs pause via `document.hidden`.
  - **Terminology Standardization:** Renamed `Shakti` → **`Power`**, `Paramshakti` → **`Ultimate Power`**, `Mahakaal` → **`Zenith`**, `Trikal` → **`Time Trio`**.
  - **TradingView Companion (`scripts/mahakaal_shakti_tv.pine`):** Ready-to-paste Pine Script v5 plotting `EMA 30 ± 1.5× ATR`, Mark Fibs, First Red Bar, and `04 — Order Blocks`.


### Dec 26–29, 2026 — Option Theta Audit, Sensex Fix, Renko UI Upgrade & New Paper Bots
- **Dhan Token Automation (`scripts/renew_dhan_token.js`):**
  - Added automated `GET https://api.dhan.co/v2/RenewToken` runner + VM crontab (`07:30` & `19:30 IST` daily) that verifies `/v2/fundlimit`, updates `/home/ubuntu/Trading/.env`, and restarts only `online` Dhan PM2 apps (`manual-redbar-manager` & `manual-binance-manager` stopped).
- **NIFTY AI Renko Live (`ai-renko-nifty-live`, Options + Overnight Theta Audit):**
  - Identified why `PROFIT_LOCK_LTP` on Dec 29 (`25300 CE`, `2 lots`) closed at `-₹3,675.75` despite `+9.3` net Spot points: `7–25 DTE ATM` overnight theta (`~18p/d`) exceeded `+25p` Spot floor (`Mode B` 1-yr modeled `7–25 DTE ATM` = `PF 0.78`, `₹-73,855/lot`), while `state_ai_renko_st.json` clean 24-trade real-quote tally (`Nov 16–Dec 29`, excluding 8 Dec 21 bug repeats) remained `+₹27,878` Fut / `+₹5,411` Opt.
  - Tested Debit Spreads (`+200p/+300p/+400p`): failed (`PF 0.41–0.77`) due to `0.22–0.30` net delta & capped runners.
  - **Fix Deployed (`b8a32de`):** Switched `ai-renko-nifty-live` to **`1 lot` (`65` qty)**, **`15–25 DTE`**, **`itm2` (`100p` ITM, `Δ ~0.68`, lower theta)** with **`AI_RENKO_OPT_LOCK_MIN_PTS=3`** (`OptLock` blocks `PROFIT_LOCK` exits below `entryOpt + ₹3`). Modeled 1-yr `15–25 DTE ITM-100 + OptLock`: `63.8%` WR, `PF 1.34`, `+₹1,14,196/lot`, `DD ₹51,237`. *(Liquidity note: `21+ DTE` prints thinly intraday; review `8–16 DTE` vs `15–25 DTE` after `25350 PE` closes.)*
- **SENSEX AI Renko Fix (`SENSEX_15m.json`, 2 Years, `12,436` bars):**
  - Old Sensex `Mode B` (`0.30%→0.11%, Cap 0.50%`) tested **`PF 0.96` (`₹-40,836`)** over 2 years.
  - Updated `ai-renko-sensex-live` (paper) to **Mode B (`0.50%→0.25%, Cap 0.40%` → `PF 1.42`, `+₹4.65L` Fut)** and **Mode C (`Pure ST Flip, Cap 0.40%` → `PF 1.62`, `+₹7.84L` Fut / `PF 1.16`, `+₹1.14L` Opt)**.
- **Dr. Devendra Masterclass (`WnqWcSYKWN4`) & Renko UI Upgrades (`js/range_ema_ui.js`):**
  - Verified `ATR(5)` = 5-day session range (`6h` India / `23h` BTC / `22h` Gold) ÷ `6` (`33.33`) or `÷ 12` (`16.67`), `3-brick` SL, and `200 MA` filter. Backtesting `5m` vs `15m` confirmed `5m` degrades both NIFTY (`PF 0.90`) and SENSEX (`PF 0.90–0.93`).
  - Added per-mode `EMA 200` (`AI_RENKO_B_EMA_LEN` / `AI_RENKO_C_EMA_LEN`) and launched `ai-renko-nifty-exp-paper` (`Mode B+EMA200` & `Pure Flip -100p`) + `ai-renko-sensex-ema200-paper` (`PF 1.77` backtest).
  - Upgraded TrendRunner Renko chart view (`8e7e0c3`): `33.33`/`0.15%` bricks, `EMA 200` trend line, and enabled `🧱 OB` in Renko mode.
- **New Paper Bots & Cross-Market Research (`febd56f`, `03eb838`):**
  - Retired `nifty-1m-morning-paper` (`0W/19L` on `1m` wick noise).
  - Tested Fabio `5m` VP+LVN (`NQ=F` `PF 0.12–0.47`), NSE Equities (`1h` `SBIN PF 1.58`, unleveraged `~14.6%/yr`), and standard Index/Commodity Futures breakouts (weaker than existing bots).
  - Deployed **3 new small-capital paper bots:** `btc-4h-squeeze-paper` (`BTCUSDT 4h`, `PF 1.31`), `nifty-orb-st-paper` (`5m ORB 30m + ST`, `PF 1.10`, `DD ₹17.3k`), `nifty-ic-paper` (Weekly Iron Condor), plus **`mnq-15m-airenko-paper`** (`NQ=F 15m`: `Book A 0.12%/Cap 0.40%` `PF 1.65` & `Book B 0.20%/Cap 0.40%` `PF 1.76`, `+$11,433` in 60d for future US prop-firm evaluation).
