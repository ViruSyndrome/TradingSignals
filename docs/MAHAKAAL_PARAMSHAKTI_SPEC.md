# Mahakaal | Shakti Prime & AI Renko Paramshakti — Complete Reference

Extracted from Dr. Devendra's live session (`https://www.youtube.com/watch?v=2mbUbQ2fq1A`, 2026-11-29) — verified against both TradingView **Inputs** dialogs, live chart overlays, and the Mahakaal Scanner dashboards.

---

## 1. `DR DEVENDRA MAHAKAAL | SHAKTI PRIME — RENKO INTELLIGENCE`

### A. `01 — REFERENCE & SESSION` + `01A — GLOBAL BROKER SESSION SYNC`
| Setting | Default / Observed Value | Notes |
|---|---|---|
| `Reference timeframe selection` | `Auto` | `5m` on Indian 6h markets (`09:15–15:30 IST`), `30m` on 24h global markets (`BTC`, `ETH`, `XAUUSD`) |
| `Manual reference timeframe` | `5 minutes` | Used when overriding `Auto` |
| `Indian option reference candle` | `Auto` | Aligns option chart Red Bar to underlying index |
| `Entry confirmation TF` | `1 minute` | `5m` Red Bar + `1m` Red Bar confluence (`3:19:50`) |
| `Renko entry confirmation` | `Confirmed` | Wait for brick/candle close confirmation |
| `Session preset` | `Auto` | Manual: `09:15–15:30`, `Asia/Kolkata` |
| `Global opening detection` | `Auto gap...` | Auto-detects daily reset / gap |
| `Gold/FX fallback opening (IST)` | `03:30 IST` | `XAUUSD` / FX daily reset |
| `Crypto daily reset (IST)` | `03:30 IST` | `BTCUSDT` / `ETHUSDT` daily reset (`Ignore First session candle`: ON) |

### B. `02 — CHART VISIBILITY` (Red Bar & Dynamic SMART Targets)
- **Red Bar Box:**
  - `Highlight actual locked Red Bar candle`: **ON**
  - `Show 44%, 50%, 56% INSIDE Red Bar`: **ON** (the `44%–56%` mid-zone is the primary retest/rejection band)
  - `Show EXTRA 30m Red Bar zone (India only)`: **OFF** by default (`91` transparency, `44 / 50 / 56%` optional)
- **SMART Forward Targets (Dynamic Stepping):**
  - `Target Display Mode`: **`SMART`** · `SMART Forward Targets`: **`2`**
  - Instead of cluttering the chart with all `±1×..±8×` lines at once, only the **next 2 forward targets** ahead of price are drawn, with `44%–56%` bands centered on each target (`transparency: 90`).
  - **Color coding:** **Orange** = Pending target · **Green** = Upper target reached · **Red** = Lower target reached.

### C. `03 — TREND & VOLATILITY BANDS`
- **30 EMA/SMA Rule (`1:26:34`):** Simple bias filter — above `30` favor longs, below `30` favor shorts.
- **Volatility Band Rule (`2:19:19–2:20:10`):** *"Until price breaks above the Volatility Band, you cannot go LONG — only SHORT."*
- **200 SMA High/Low Band (`1m` source, up to `30m`):** `200 SMA Length (1m Bars): 200` · Above Band = Green · Below Band = Red · Inside Band = Neutral · Fill Transparency `88`.
- **5 SMA Close Trend (`30m` and above):** `SMA Close Length: 5`.

### D. `04 — ORDER BLOCKS` (`2:00:09–2:00:36`)
- `Require ob_prior liquidity sweep (strict)`: **ON** (`Sweep detection window: 20`)
- `Minimum block ob_quality score`: `65` · `Maximum fresh OB per direction`: `3`
- `Suppress ob_nearby same-direction OB (ATR)`: `0.35`
- `Use SMA directional alignment`: **ON**
- `Freeze zone on first touch`: **ON** · `Invalidate on`: `Close`

### E. `05 — TRIKAL (INDEPENDENT IST CANDLE WINDOWS)` (`2:06:50–2:07:02`)
- **Morning Session:** Anchored to the **First Red Bar** (`09:15` India / `03:30+` Global).
- **Afternoon & Evening Sessions (Global Markets — `BTC`, `ETH`, `XAUUSD`):**
  - **`12:30–13:00 IST`** (Blue box) — London / Afternoon redirection candle
  - **`17:30–18:00 IST`** (Purple box) — COMEX / NY Evening redirection candle
  - Draws `44% / 50% / 56%` inside each candle and extends those levels across the session (`Keep last N windows: 8`).

### F. Multi-Timeframe Confluence (`3:19:50–3:20:31`)
- **`5m` Red Bar + `1m` Red Bar same side:** High-conviction continuation.
- **`5m` Red Bar above + `1m` Red Bar below:** Compression/trap zone — breakdown sellers get trapped and price rebounds between resistance (`5m`) and support (`1m`).
- **Options (`3:21:35`):** Rising-delta OTM strikes with tight SL around Red Bar close.

---

## 2. `DR DEVENDRA AI RENKO PARAMSHAKTI` (`2:20:46–2:28:16`)

- **Indicator Header:** `DR DEVENDRA ⚡ AI RENKO PARAMSHAKTI | 1 14 3 10 Smart Agreement 0 15`
- **Dual-Engine Agreement:**
  1. **`SHAKTI ST`** — smooth curved trend line
  2. **`AI RENKO ST`** — stepped ATR/Renko Supertrend (`ATR = 14`, `Factor = 3`, `Brick = 0.15%`, `EMA/MA = 10`)
- **Status Table (`RESEARCH V1.0`):** `SHAKTI ST` (`BULL`/`BEAR`) · `AI RENKO ST` (`BULL`/`BEAR`) · `AGREEMENT` (`BULLISH`/`BEARISH`) · `MARKET ADX` (`TRENDING` / ranging).
- **Signal Rule:** Shaded **Green (`PS BUY`)** only when both `SHAKTI ST` and `AI RENKO ST` agree bullish; shaded **Red (`PS SELL`)** only when both agree bearish.

---

## 3. Applying the Indicator to Binance & Dhan (All Instruments)

### Option A: Inside TrendRunner (`https://trendrunner.app`)
TrendRunner's shared chart engine ([js/range_ema_ui.js](file:///c:/Users/Vinod/Desktop/Trading/js/range_ema_ui.js)) renders **all 5 configured tabs** (`BTC`, `ETH`, `XAUUSD`, `NIFTY`, `SENSEX`) automatically:
- Every tab gets **Green/Red EMA 30**, **EMA 30 `±1.5× ATR(14)` Volatility Band**, **First Red Bar** (`30m` on `BTC`/`ETH`/`XAUUSD`; `5m` on `NIFTY`/`SENSEX`), **SMART Forward Targets (2)**, **Paramshakti Agreement + ADX badge**, and **Trikal `12:30` / `17:30 IST` boxes** on global 24h tabs.

### Option B: Directly on TradingView / Dhan TV / Binance
Use the universal Pine Script v5 indicator at [indicators/mahakaal_paramshakti_v1.pine](file:///c:/Users/Vinod/Desktop/Trading/indicators/mahakaal_paramshakti_v1.pine):
1. **On Dhan (`tv.dhan.co`):** Open any chart (`NIFTY`, `SENSEX`, or any F&O stock/option) → click **Pine Editor** at the bottom → paste `indicators/mahakaal_paramshakti_v1.pine` → **Save** → **Add to chart** → save as a **Chart Template** (`Mahakaal + Paramshakti`) so 1 click applies it to any Dhan symbol.
2. **On TradingView (Binance `BTCUSDT.P`, `ETHUSDT.P`, `XAUUSDT.P` + Dhan/NSE/BSE):** Open **Pine Editor** → paste `indicators/mahakaal_paramshakti_v1.pine` → **Add to chart**.
   - **Auto-adaptation across all instruments:** When `Reference TF = Auto`, the script automatically selects **`5m`** for Indian exchanges (`NSE`, `BSE`, `MCX`) with `09:15 IST` open, and **`30m`** for 24h markets (`BINANCE`, `BYBIT`, `OANDA`, `FX`, `CRYPTO`) with `03:30 IST` reset + Trikal `12:30` / `17:30 IST` windows.
   - To apply to **every chart in a multi-chart layout**, click the **Indicators** menu → **Apply to all charts in layout** (or save as your default template).

---

## 4. TrendRunner Live Implementation & Backtest Findings (`2026-11-30`)

### A. Chart Overlays ([js/range_ema_ui.js](file:///c:/Users/Vinod/Desktop/Trading/js/range_ema_ui.js))
- **Daily & Prior Day Fibs Removed:** Replaced with **Today's First Red Bar** + **Hover Previous Day Red Bars** (`_priorFibPlugin`).
- **White Volatility Band (`EMA 30 ± 1.5× ATR(14)`):** Solid thin white lines (`1px`, `rgba(255,255,255,0.65)`) + subtle fill (`rgba(255,255,255,0.07)`) around Green/Red `EMA 30`.
- **SMART Forward Targets (2):** Resting chart shows the next 2 pending targets (`Orange` + `44%–56%` bands) + latest reached (`Green`/`Red`); hovering reveals all stepped `±1×..±12×` shelves.
- **Trikal (`12:30–13:00 IST` Blue & `17:30–18:00 IST` Purple):** Active on 24h global tabs (`BTC`, `ETH`, `XAUUSD`).
- **Legacy 30s `[RedBarBot]` scanner disabled** in [server.js](file:///c:/Users/Vinod/Desktop/Trading/server.js) (`REDBAR_BOT_ENABLED!=true`) to stop noisy `fib_bounce` notifications.

### B. Manual Execution Rulebook (`EMA 30 + Vol Band + 1×/2× Red Bar`)
1. **Enter:** Fresh `EMA 30` cross + slope flip (`GRN ↔ RED`) when price is close to `EMA 30` (`|dist| ≤ 0.6× ATR`).
2. **Do Not Chase:** Skip entries already stretched near or outside `±1.5× ATR` Volatility Band (`|dist| ≥ 1.3–1.5× ATR`).
3. **TP / Tighten:** `1× / 2×` Red Bar height targets or when price stretches outside the outer Volatility Band (`|dist| ≥ 1.6–2.0× ATR`).
4. **Exit / Flip:** Candle cuts back across `EMA 30` (`GRN ↔ RED`) or snaps back inside the outer Volatility Band.

### C. Bot Backtest Summary (`1–3 yr` Historical Datasets)
- **Live Bot Upgrade Deployed:** `ha-cci-btc-trader` (`BTCUSDT 1h`) upgraded with **Paramshakti (`EMA 10` + `ADX(14) >= 20`)** — 730d net return improved `+21.0% → +29.7%` (`PF 1.69 → 2.57`, WR `43.6% → 51.9%`).
- **Standalone `EMA 30 + Vol Band` / `Red Bar 1×/2×` Bot:** Not deployed as an automated bot (`PF < 1.0` across `BTC`, `XAU`, `NIFTY`, `SENSEX` due to mechanical whipsaws); kept as the visual manual trading framework alongside our profitable `AI Renko` (`PF 2.38` NIFTY / `1.82` SENSEX / `3.22` ETH) and `HA+EMA+CCI+Paramshakti` bots.
- **Dhan Exit Safety Fix:** `executeOptionSwingOrder` in [js/futures_bot_runtime.js](file:///c:/Users/Vinod/Desktop/Trading/js/futures_bot_runtime.js) now polls `getOrderById` on `SELL` exits and automatically cancels + retries `MARKET` if Dhan leaves an opening-gap exit `PENDING`.
