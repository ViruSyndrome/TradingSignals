---
name: trendrunner-desk
description: >-
  Authoritative operational guide, live bot inventory, Fib box / Red Bar rules,
  Oracle VM deploy runbook, and verification checklist for the TrendRunner
  Trading workspace (BTC, ETH, NIFTY, SENSEX). Always read this skill before
  modifying TrendRunner UI, Fib boxes, bots, Dhan/Binance execution, or VM state.
---

# TrendRunner Trading Workspace — Authoritative Reference

## 1. Live 5-Market Architecture
TrendRunner tracks **5 markets** (`js/config.js`, `index.html`):
- **Crypto (Binance USD-M Futures, 24/7, One-Way Mode):** `BTC` (`BTCUSDT`), `ETH` (`ETHUSDT`)
- **Bullion & Energy (Binance USD-M Futures, Chart/Zenith Desk):** `XAU` (`XAUUSD` · `XAUUSDT`), `CRUDE` (`CLUSDT`), `NATGAS` (`NATGASUSDT`) — `firstRedTf: '30m'`, `EMA 30` + `±1.5× ATR(14)` Vol Band, `1m / 5m / 15m / 30m / 1h` charts (`8s` UI refresh).
- **India (Dhan Official API, Mon–Fri `09:15–15:30 IST`):** `NIFTY` (`^NSEI`, `IDX_I/13`, `NSE_FNO`, lot `65`), `SENSEX` (`^BSESN`, `IDX_I/51`, `BSE_FNO`, lot `20`) — `1m / 5m / 15m / 30m / 1h` charts (`10s` UI refresh on `1m`, `15s` on `5m`, `30s` on `15m+`, backed by serialized `server.js` queue + `10s/20s/45s` cache + stale-while-revalidate).
- **UI Terminology & Tools:** `Power` (`⚡ POWER MATRIX`), `Ultimate Power`, `Zenith` (formerly Mahakaal), `Time Trio` (formerly Trikal), and `🧱 OB` (`04 — Order Blocks` overlay + `Show mitigated (past) OBs`). Clean solid `±1×/±2×` Red Bar shelves + `DeskAlerts` notifications for `±1×/±2×`, fresh OB touches, and `1m` Morning breakouts. TradingView Pine v5 companion: `scripts/mahakaal_shakti_tv.pine`.
- **Note on Live Fleet (20 PM2 Processes):** Autonomous paper/signal bots (`ai-renko-sensex-live`, `ai-renko-nifty-exp-paper`, `ai-renko-sensex-ema200-paper`, `patrick-nifty-paper`, `patrick-nifty-maxnet-paper`, `ha-cci-btc-trader`, `ai-renko-eth-trader`, `sweetspot-nifty-paper`, `redbar-trade1-paper`, `ha-cci-dhan-paper`, `nov6-nifty-track1`, `redbar-advanced-paper`, `xau-1h-st-paper`, `binance-4h-airenko-paper`, `btc-4h-squeeze-paper`, `nifty-orb-st-paper`, `nifty-ic-paper`, `mnq-15m-airenko-paper`) run with `AUTO_TRADE=false`; `manual-redbar-manager` & `manual-binance-manager` are `stopped`; only `ai-renko-nifty-live` (`Mode B ST-Stretch Trail`, `1 lot`, `8–16 DTE ITM1`, `ST>=0.90% -> Trail 90% MFE min 20p buf, Cap -150p`) is **LIVE** (`AUTO_TRADE=true`). (`nifty-1m-morning-paper` retired Dec 28.)

---

## 2. Live Production Bots (Oracle VM `ubuntu@144.24.135.68`)
- **Host:** Oracle Cloud Always Free `VM.Standard.E2.1.Micro` (954 MB RAM, 2 vCPU)
- **SSH Key:** `C:/Users/Vinod/.ssh/oracle-bot.key`
- **VM Repo Path:** `/home/ubuntu/Trading/`
- **PM2 Processes (8 total, managed by `bots/ecosystem.tracks.config.js`):**

| PM2 Name | Script | Market & TF | Live Rules & Key Params | State File |
|---|---|---|---|---|
| `trendrunner` | `server.js` | Port `3000` | Web UI + **serialized `400ms` Dhan `/api/dhan/ohlc` queue (`10s` `1m` / `20s` `5m` / `45s` `15m+` cache + stale-while-revalidate)** | — |
| `cloudflared` | tunnel | Public URL | Exposes local `trendrunner` server | — |
| `ai-renko-nifty-live` | `bots/ai_renko_supertrend_bot.js` | NIFTY `15m` | **LIVE (Mode C Default)** (`1 lot = 65 qty`, `8–16 DTE ITM1` while cash `< ₹31k`; upgrade to `15–25 DTE ITM2` at `₹31k+`). Brick `33.33`, `(14,3)`. **Mode C:** `+120p → +30p, 36h → +50p, 5× ATR @ +180p, Cap -150p, S3 +700/-150`; **Mode B (Paper):** `ST>=0.90% → Trail 90% MFE (min 20p buf), Cap -150p`. | `bots/state_ai_renko_st.json` |
| `ai-renko-nifty-exp-paper` | `bots/ai_renko_supertrend_bot.js` | NIFTY `15m` | **PAPER** (`1 lot`, `7–25 DTE ATM`). Brick `33.33`, `(14,3)`. **Mode B:** `+EMA 200`; **Mode C:** `Pure ST Flip, Cap -100p` (3-brick SL). | `bots/state_ai_renko_nifty_exp.json` |
| `ai-renko-sensex-live` | `bots/ai_renko_supertrend_bot.js` | SENSEX `15m` | **PAPER** (`1 lot = 20 qty`, `7–25 DTE ATM`). Brick `0.15%`, `(14,3)`. **Mode B:** `0.50% → 0.25%, Cap -0.40%`; **Mode C:** `Pure ST Flip, Cap -0.40%`. | `bots/state_ai_renko_sensex_st.json` |
| `ai-renko-sensex-ema200-paper` | `bots/ai_renko_supertrend_bot.js` | SENSEX `15m` | **PAPER** (`1 lot = 20 qty`, `7–25 DTE ATM`). Brick `0.15%`, `(14,3)`. **Mode B & Mode C** with `EMA 200` filter (`Cap -0.40%`). | `bots/state_ai_renko_sensex_ema200.json` |
| `manual-redbar-manager` | `bots/manual_redbar_manager_bot.js` | NIFTY / SENSEX Manual Options (`5m` Red Bar) | **STOPPED** (`15s` poll when active). Adopts manual Dhan CE/PE entries. | `bots/state_manual_redbar_mgr.json` |
| `nifty-orb-st-paper` | `bots/nifty_orb_st_paper_bot.js` | NIFTY `5m` ORB(30m)+ST | **PAPER** (`61s` poll). `30m` ORB (`09:15–09:45`) + `ST(10,3)`, `1/d` (`09:45–12:30`), `7–14 DTE ATM`, `15:15 IST` EOD. | `bots/state_nifty_orb_st.json` |
| `nifty-ic-paper` | `bots/nifty_iron_condor_paper_bot.js` | NIFTY Weekly Iron Condor | **PAPER** (`120s` poll). `±250p` short strikes, `200p` wings, `4–11 DTE`, `+50%` TP / `-1.5×` SL / expiry `15:15`. | `bots/state_nifty_ic.json` |
| `btc-4h-squeeze-paper` | `bots/btc_squeeze_donchian_paper_bot.js` | `BTCUSDT` `4h` | **PAPER** (`300s` poll). `BB(20,2)` inside `KC(20,1.5)` + `Donchian(20)` breakout, `dcMid` exit, `3× $300`. | `bots/state_btc_squeeze_dc.json` |
| `mnq-15m-airenko-paper` | `bots/mnq_15m_airenko_paper_bot.js` | `NQ=F` (`MNQ` `$2/pt`) `15m` | **PAPER** (`120s` poll). **Book A:** `Brick 0.12%, Cap 0.40%`; **Book B:** `Brick 0.20%, Cap 0.40%`. | `bots/state_mnq_15m_airenko.json` |
| `manual-binance-manager` | `bots/manual_binance_redbar_manager_bot.js` | `BTCUSDT` / `XAUUSDT` Manual Perps (`30m` Red Bar) | **STOPPED** (`15s` poll when active). Adopts manual Binance positions. | `bots/state_manual_binance_mgr.json` |
| `patrick-nifty-paper` | `bots/patrick_futures_bot.js` | NIFTY `15m` | **LIVE** (`1 lot = 65 qty`, `7–25 DTE ATM`, `Mode=ALL`, `VolFilter=true`). Selective (~26 trades/yr). | `bots/state_patrick_futures.json` |
| `ha-cci-btc-trader` | `bots/ha_ema_cci_btc_bot.js` | `BTCUSDT` `1h` | **LIVE** `4x Isolated`, `45%` wallet, Chandelier `4.5× ATR`, **Paramshakti filter (`EMA 10` + `ADX(14) >= 20`)**, entry window `03:00–09:50 UTC` (`08:30–15:20 IST`). Same-side stacking enabled (`allowSameSideStack: true`) + `closeBotSlice` exits. | `bots/state_ha_cci_btc.json` |
| `ai-renko-eth-trader` | `bots/ai_renko_eth_bot.js` | `ETHUSDT` `4h` | **LIVE** `4x Isolated`, `45%` wallet, AI Renko `(14,6)` Brick `0.5%` + `EMA200`, `8%` SL. Same-side stacking enabled + `closeBotSlice` exits. | `bots/state_ai_renko_ethusdt.json` |

---

## 3. Critical Rules & Pitfalls (NEVER Get These Wrong)

### A. Fib Box & Mahakaal Red Bar Rules (`js/config.js`, `js/redbar_trend.js`, `js/range_ema_ui.js`)
1. **BTC & ETH Fib Box & Red Bar:** `16:00–17:00 America/New_York` (US Cash Close / CME Settle = `02:30–03:30 IST` winter / `01:30–02:30 IST` summer), `0 / 0.44 / 0.50 / 0.56 / 1.0`. Strategy First-Red TF = **`30m`** (24h global market rule).
2. **NIFTY & SENSEX Intraday Red Bar Rules (Dr. Devendra / Mahakaal):**
   - **NSE/BSE trading hours are `09:15–15:30 IST`** (there is NO `15:30–15:45` candle). Strategy First-Red TF = **`5m`** (6h market rule).
   - **All 4 Tabs (`BTC`, `ETH`, `NIFTY`, `SENSEX`):** `_bandZonesPlugin` draws the daily Fib boxes, `_firstRed1hPlugin` draws today's Red Bar box (`5m` NSE/BSE, `30m` BTC/ETH) with High / 50% Mid / Low **plus dynamic stepped `±1×` Red-Bar Height shelves** (appearing only from the breakout bar forward: gold dashed while pending, solid green/red once reached), and `EMA 30` (Green/Red) + `±1.5× ATR(14)` Volatility Band are plotted on every chart. Do NOT draw static full-width `±Nx` grids or `First-bar mid`.
   - **First Candle (`09:15`)** vs **First Red Bar (skip `09:15`)**:
     - Never enter on the `09:15` candle or the First Red Bar itself.
     - **Trade 1 (Departure):** Wait for a candle to **close** cleanly outside the First Red High (LONG) or Low (SHORT).
     - **Trade 2 (Shelf Retest):** After departure, wait for pullback to High/Low + **5m candle CLOSE** back in trend direction (never enter on raw wick touch).
     - **5m POB (`0.44–0.56`):** SHORT-only setup — reject close below `0.44` after retest; close above `0.56` invalidates.
   - **Chart Fib Box Consistency Rule (LOCKED):**
     - **NIFTY & SENSEX Fib Box Anchor = `09:15–09:20 IST` (5m opening candle)** (`js/config.js` `markWindow: 09:15–09:20`, `buildAdvancedNiftyFibs` prefers `bars5m` over `bars15m`).
     - Both the chart canvas (`Fib 09:15–09:20`) and the Equilibrium Anchors panel (`09:15–09:20 Fib (5m)`, `Mark mid-zone 44–56%`, `Mark median 50%`) MUST read from `o.advancedFibs.firstBar.fibs` (never the retired `15:00–15:45` window).
   - **Y-Axis Level Pills:** Always render right-axis pills (`PDH`, `ASIA HI`, `SWG HI`, `NY HI`) in the right Y-axis gutter (`afterFit`), never overlapping candles.

### B. Execution & Safety Rules
1. **AI Renko Mode C Re-Entry:** Mode C does **not** re-enter the same direction after a profit-lock exit; it waits for the next fresh `15m` SuperTrend flip.
2. **Intrabar Mutex:** `checkModeCLiveIntrabar` MUST stay guarded by `intrabarBusy` + `scanBusy` so the `15s`/`17s` LTP watcher and `67s`/`69s` bar scanner can never double-sell.
3. **Dhan Rate Limits (`429`):**
   - All Indian bots MUST fetch OHLC through `http://127.0.0.1:3000/api/dhan/ohlc` first (`fetchSymbolBars` in `js/futures_bot_runtime.js`).
   - Off-hours sleep (`09:10–15:35 IST` Mon–Fri) MUST stay active on Indian bot loops.
   - Never run extra LTP polls when flat (`if (!botState.modeC?.pos) return`).
4. **Binance One-Way Mode:**
   - Do **not** tell the user to enable Hedge Mode without first updating `js/binance_futures_trade.js` to pass `positionSide`.
   - Keep `allowSameSideStack: true` + `closeBotSlice` so bots stack safely on same-side manual trades without cancelling manual SL/TP, and skip + alert on opposite-side manual trades.
5. **Dhan Token Refresh (Automated):**
   - Tokens expire every 24h (`exp` JWT claim).
   - Automated via `scripts/renew_dhan_token.js --restart` on Oracle VM crontab (`0 2,14 * * *` UTC = **`07:30` & `19:30 IST` daily**), calling `GET https://api.dhan.co/v2/RenewToken`, verifying `/v2/fundlimit`, updating `/home/ubuntu/Trading/.env`, and restarting only currently `online` Dhan PM2 processes.
   - If manual refresh is ever needed after expiry: update local `.env` & VM `/home/ubuntu/Trading/.env`, restart online Dhan apps (`ai-renko-nifty-live`, etc.), and verify `/v2/fundlimit`.
6. **Option Strike & DTE Rule (15m Multi-Day Swing Bots — MANDATORY):**
   - **Never use `ATM` or `OTM`** on `15m` multi-day swing bots — overnight theta makes them net negative over a full year regardless of exit mode.
   - Use **`8–16 DTE ITM1`** when account cash is `~₹25k` (`1 lot`), and upgrade to **`15–25 DTE ITM2`** once cash reaches `~₹30k+` (higher delta `~0.70` + lower theta `~9p/day` doubles net annual profit and lowers MaxDD).
   - **Exit Rule:** Prefer **`ST-Stretch Trail` (`AI_RENKO_B_ST_STRETCH_PCT=0.90`, `AI_RENKO_B_TRAIL_KEEP=0.90`, `AI_RENKO_B_TRAIL_BUF=20`)** over early fixed locks (`+66.66p → +25p`), which get eaten by option theta & fees.

### C. Pre-Live Bot Promotion Checklist (MANDATORY Before Enabling `AUTO_TRADE=true` on Any Bot)
Never flip a bot or new strategy mode to live execution without completing **all 5** checks:
1. **Cross-Bot Interference Audit:**
   - Verify `manual-redbar-manager` (`BOT_STATE_FILES` & `getBotOwnedSecurityIds()` in `bots/manual_redbar_manager_bot.js`) and `manual-binance-manager` (`closeBotSlice`) explicitly recognize and **ignore** the promoted bot's active book/mode (`modeA`, `modeB`, `modeC`, `pos`, `optPos`, `bySymbol`).
   - Ensure paper-only bots cannot pause/block live bots (e.g. `AI_RENKO_PAUSE_ON_PATRICK: 'none'` when Patrick is paper).
2. **Hard Live Safety Limits & Error Isolation:**
   - Enforce a **daily live order cap** (`AI_RENKO_MAX_LIVE_ENTRIES_PER_DAY=3`), a **persisted same-bar live-entry mutex** (`botState.lastLiveEntryBarTs = b.t` saved immediately to disk), and **fail-closed entry & exit guards** (block live BUY if Dhan `/v2/positions` is unreachable or already holds an open position; keep position in state and retry every `15s` if live SELL fails).
   - Wrap all post-order `notify()` / Telegram card rendering in `try/catch` so formatting errors can **never** abort `scanOnce` before `lastProcessedTs` advances.
3. **Position Reconciliation on Poll:**
   - Every live bot must run `reconcileLivePosition` (`getOpenDhanPositions`, 60s when open / 180s when flat) and alert on Telegram after 2 consecutive state-vs-broker mismatches.
4. **Exercise Every Live & Notification Code Path (Simulated-Broker Replay):**
   - Run `node scripts/test_live_guards.js`, `node scripts/test_futures_bots.js`, and `node bots/ai_renko_supertrend_bot.js --offline` (plus mocked/simulated Dhan client tests for live-only `enter`, `exit`, `intrabar`, and `notify` card branches) before deploying.
5. **Live Capital, Margin & Token Verification:**
   - Check `/v2/fundlimit` (`premium × qty × 1.03 <= availabelBalance`, plus any OTM fallback) and verify the Dhan token `exp` covers the full session.
6. **Staged Go-Live & Post-Deploy Live Watch:**
   - Inspect `pm2 logs <app> --lines 20 --nostream` (both out and error logs) right after restart AND verify `/v2/orders` + `/v2/positions` after the first few live signals.

---

## 4. Standard Deploy & Verification Workflow
1. Edit locally, then run syntax + unit tests:
   ```powershell
   node -c bots/ai_renko_supertrend_bot.js; node scripts/test_futures_bots.js
   ```
   Confirm `ALL_FUTURES_BOT_ENGINE_TESTS_PASSED`.
2. Commit & push to `origin/main`.
3. Upload changed files to Oracle VM via `scp -i C:/Users/Vinod/.ssh/oracle-bot.key ... ubuntu@144.24.135.68:/home/ubuntu/Trading/...`.
4. Reload affected PM2 apps (`pm2 startOrRestart bots/ecosystem.tracks.config.js --only <app> --update-env && pm2 save`) and inspect `pm2 logs <app> --lines 10 --nostream`.
5. Never change strategy parameters without first backtesting on real cached data in `.cache_desk/` (`NIFTY_5m/15m.json`, `SENSEX_5m/15m.json`) or `.cache_binance_um/`.

---

## 5. Trading Playbook & Compounding Principles
- **Match Instrument to Strategy:** Zero-theta instruments (`MNQ` futures, `ETH 4h` / `BTC 1h` perps, Indian Futures) are structurally superior for trend-following. Never swing `ATM`/`OTM` options multi-day; use `ITM1` (`8–16 DTE` `< ₹30k`) or `ITM2` (`15–25 DTE` `₹30k+`) with `ST-Stretch` exits.
- **Optimize for Asymmetry, Not Win Rate:** High WR from early `+25p` locks loses to theta & fees (`₹4.5k/yr` on `ITM1`), whereas `ST-Stretch` (`50%` WR, capped downside, wide runner) nets `₹1.05L–₹2.29L/yr` per lot.
- **Price Friction First:** Always include theta, brokerage/STT, slippage, and noise trail buffers (`20p–25p`) before going live; judge any system over **30–50+ trades**, not 2–3 trades.
- **Allocation & Scaling:** Keep **80% systematic** (`ai-renko-nifty-live`, plus `SENSEX` / `MNQ` once funded), **20% cash buffer**, and **manual trades strictly protected** by `manual-binance-manager` / hard SL. Scale from `₹30k` (`1 lot NIFTY ITM2`) → `₹1L+` (`2 lots` or `NIFTY + SENSEX`) → US Prop (`$100k–$150k` `MNQ 15m`) to reach `₹2L+/month` without needing `₹15L+` in Indian margin.
- **Full Categorized Registry:** See `STRATEGY_AND_BOT_REGISTRY.md` for all tested/rejected strategies, exit mode benchmarks (`ITM1` vs `ITM2` vs `SENSEX`), PM2 fleet categories, and milestone schedule.
