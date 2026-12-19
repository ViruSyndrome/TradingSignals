# Strategy Research, Backtests & Bot Upgrades (Dec 18–19, 2026)

## 1. Live & Paper Fleet Scoreboard (As of Fri Dec 18, 2026 Close)

| Bot / Book | Since | W / L (WR%) | All-Time Net P&L | Notes |
|---|---|---|---|---|
| `ha-cci-dhan-paper` (`CRUDEOIL 15m`) | `2026-11-16` | `6W / 3L` (`66.7%`) | **+₹42,180** | 1 lot = 100 bbl (`CRUDEOIL` Fut) |
| `ai-renko-nifty-paper` · **Mode B** | `2026-11-16` | `18W / 2L` (`90.0%` Fut) / `11W / 9L` (`55.0%` Opt) | **+₹23,606 Fut** · **+₹7,654 Opt** | **Promoted to LIVE Options for Mon Dec 21** |
| `redbar-trade1-paper` (`NIFTY 15m`) | `2026-11-18` | `5W / 7L` (`41.7%`) | `-₹2,507 Fut` · **+₹5,191 Opt** | Paper |
| `ai-renko-nifty-paper` · Mode C | `2026-11-18` | `10W / 6L` (`62.5%` Fut) / `7W / 9L` (`43.8%` Opt) | `-₹8,363 Fut` · `-₹4,159 Opt` | `+₹3,032` Opt this week |
| `ai-renko-nifty-paper` · Mode A | `2026-11-18` | `7W / 11L` (`38.9%` Fut) / `4W / 14L` (`22.2%` Opt) | `-₹17,856 Fut` · `-₹28,833 Opt` | Paper |
| `ha-cci-dhan-paper` (`NIFTY 15m`) | `2026-11-17` | `1W / 4L` (`20.0%`) | `-₹15,885` | Paper |
| `nifty-1m-morning-paper` (5 baseline books) | `2026-12-17` | `0–50%` (2 days) | `-₹1,011` (`Morn+15p`) to `-₹5,369` (`Full+5p`) | Hit Thu–Fri `1m` chop; +2 ATR books added |
| `sweetspot-nifty-paper` | `2026-12-07` | `0W / 7L` | `-₹1,400` | Paper placeholder |
| `ai-renko-sensex-live` (A / B / C) | `2026-11-23` | `23.5%–72.2%` Fut | `-₹33k` to `-₹69.5k` Fut · `-₹37k` to `-₹51.4k` Opt | Paper (`AUTO_TRADE=false`) |
| `binance-4h-airenko-paper` (`XAUUSDT`) | `2026-12-12` | `3W / 4L` (`42.9%`) | `-1.33%` | Paper |
| `xau-1h-st-paper` (`XAUUSDT 1h`) | `2026-12-09` | `3W / 5L` (`37.5%`) | `-2.26%` | Paper |
| `patrick-nifty-paper` / `maxnet` | `2026-12-18` | `0W / 0L` | `₹0` | Upgraded Dec 18 |

---

## 2. Dhan Capital & Margin Findings (Live `/v2/margincalculator` & `/v2/fundlimit`)

- **Dhan Available Balance (Dec 18):** `₹15,234.21` (`clientId: 1114480301`).
- **`CRUDEOIL` (`MCX_COMM`, `MARGIN`, `1.77×` leverage):**
  - Standard `CRUDEOIL` (`1 lot = 100 bbl`): **₹4,21,025** exchange margin (`~₹4.5–4.7L` recommended with DD buffer).
  - Mini `CRUDEOILM` (`1 lot = 10 bbl`, `DHAN_CRUDEOIL_MINI=true`): **~₹42,100** margin (`~₹50–55k` recommended; P&L scales `1/10`).
- **NIFTY Options (`ai-renko-nifty-paper`, `7–25 DTE ATM`, `1 lot = 65 qty`):**
  - `2026-12-29` ATM option cost on Dec 18: `₹234.85 × 65` = **₹15,265** (margin buffer `1.03×` requires `₹15,723`).
  - Observed live-paper Option Max DD: **₹15,710** (Mode B) · **₹17,689** (Mode C) → safe full capital **₹35k–₹40k**.
  - **Auto 1-Step OTM Fallback (`a37396e`):** Added in `js/dhan_nifty_trade.js`, `js/futures_bot_runtime.js`, and `bots/ai_renko_supertrend_bot.js` — tries **ATM** first; only if `INSUFFICIENT_FUNDS`, automatically steps 1 strike (50 pts) OTM so `₹15.2k` doesn't miss Monday's signal by ~₹500. Automatically reverts to ATM once wallet > `~₹18–20k`.
- **NIFTY Futures (`1 lot = 65 qty`):** Contract value `~₹16.74L` at Spot `25,755` → typical NSE SPAN + Exposure margin `~₹2.0–2.2L` (`~₹2.5–2.8L` recommended with MTM buffer; requires `DHAN_NIFTY_FUT_SCRIP` configured).

---

## 3. `ai-renko-nifty-paper`: Live Mode B Promotion (`4f1ca17`)

- Parameterized `AI_RENKO_LIVE_MODE` in `bots/ai_renko_supertrend_bot.js` (`modeB` | `modeC`) so `ai-renko-nifty-paper` executes **Mode B** (`+66.66p → +25p` lock, `Cap -150p`, `ST Flip`) live on Dhan Options (`1 lot = 65 qty`, `7–25 DTE ATM` with OTM1 fallback), while Mode A & Mode C continue tracking in paper.
- Set `AI_RENKO_PAUSE_ON_PATRICK: 'none'` so paper Patrick trades never block live Mode B.
- `manual-redbar-manager` reads `state_ai_renko_st.json` (`BOT_STATE_FILES`) and automatically skips Mode B's live option positions.

---

## 4. `ai-renko-sensex-live`: 2-Year Backtest & Mode B Cap (`9ea0a3d`)

**Dataset:** `.cache_desk/SENSEX_15m.json` — `12,436` bars (`2024-11-22` → `2026-11-20`), `1 lot = 20 qty`, `24 pts` round-trip cost.

| Variant | Trades | WR | PF | 2-Yr Net P&L | Max DD |
|---|---|---|---|---|---|
| Mode B Current (`0.15%` brick, no cap) | `312` | `73.1%` | `1.47` | `+₹4,37,122` | `₹82,037` |
| Mode B + `0.58%` Cap (NIFTY-matched) | `312` | `69.9%` | `1.64` | `+₹5,11,824` | `₹75,618` |
| **Mode B + `0.50%` Cap (Applied)** | `312` | `68.6%` | **1.71** | **+₹5,35,598** | **₹71,978** |
| Mode B (`0.13%` brick) + `0.58%` Cap | `325` | `68.0%` | `1.38` | `+₹3,34,742` | `₹77,103` |
| **Mode C Current (`0.15%` brick, `0.48/0.24`, cap `0.75%`)** | `312` | `60.6%` | **1.91** | **+₹9,22,790** | **₹58,883** |
| Mode C Tighter (`0.15%` brick, `0.20/0.09`, cap `0.40%`) | `312` | `73.7%` | `1.59` | `+₹3,23,867` | `₹54,531` |
| Mode C NIFTY-matched (`0.13%` brick, `0.15/0.07`, cap `0.31%`) | `326` | `73.0%` | `1.57` | `+₹2,69,917` | `₹49,552` |

**Decisions:**
- Why SENSEX Mode B lost live (`72.2%` WR, `-₹33,220`): it had **no `B_CAP_SL`**, so 5 uncapped `ST_FLIP` losses wiped out 13 wins. Added `AI_RENKO_B_CAP_SL_PCT: '0.0050'` (`+₹98.5k` 2-yr gain, `-₹10k` DD).
- Kept **Mode C Current** and `0.15%` brick untouched (`+₹9,22,790`, PF `1.91`); tightening Mode C or shrinking bricks to `0.13%` hurt performance severely. Bot remains in **paper mode**.

---

## 5. Patrick Swing (`patrick-nifty-paper` & `patrick-nifty-maxnet-paper`, `653f91c`)

- **Why 0 trades in 5 weeks (Nov 13 – Dec 18, `618` `15m` bars):** Out of `579` eligible bars, only `17` formed an `18`-bar `3+2` touch box, `14` passed `1.4×` impulse, and `0` triggered a breakout/sweep.
- **1-Year Backtest (`.cache_desk/NIFTY_15m.json`, `6,252` bars, `Nov 2025 – Nov 2026`, `9.3 pts` cost):**

| Config (`lookback`, `touches`, `impMult`, `mode`) | Trades/Yr | WR | PF | Net P&L | Max DD |
|---|---|---|---|---|---|
| Baseline (`18`, `3+2`, `1.4`, `ALL`) | `31` | `45.2%` | `4.60` | `+₹2,41,220` | `₹19,744` |
| **Gentle Relax (`18`, `3+2`, `0.8`, `ALL`)** → `patrick-nifty-paper` | `35` | **48.6%** | **4.85** | **+₹2,77,818** | **₹19,744** |
| Balanced Active (`8`, `3+2`, `1.4`, `CONFIRMED_BREAKOUT`) | `45` | `40.0%` | `2.60` | `+₹1,90,240` | `₹28,383` |
| More Active (`8`, `2+2`, `0.8`, `CONFIRMED_BREAKOUT`) | `76` | `35.5%` | `1.80` | `+₹1,97,107` | `₹38,533` |
| **Max Net (`10`, `2+1`, `0.8`, `CONFIRMED_BREAKOUT`)** → `patrick-nifty-maxnet-paper` | `92` | `35.9%` | `1.86` | **+₹3,22,649** | `₹1,00,678` |

---

## 6. NIFTY `1m` Morning & Full-Day (`nifty-1m-morning-paper`) ATR + Close5m Research (`354e42b`)

- **Problem observed (Thu–Fri Dec 17–18):** Raw `prev 1m ±5p` wick SL (`10–25p`) gets swept repeatedly on choppy trend days (`30–45p` `5m` ATR) before the real move plays out.
- **Dataset:** `.cache_desk/NIFTY_1m.json` — `11,477` `1m` bars (`2026-11-02` → `2026-12-16`), `1 lot = 65 qty`, `FEE_PTS = 5`.
- **Key Findings:**
  1. **AI Renko SuperTrend (`5m`/`15m`) as entry filter or exit HURT** (`+₹68.3k → +₹21.8k / +₹6.0k`) because Renko flips lag the `09:20` Red Bar breakout.
  2. **`5m ATR` Floor + `5m CLOSE SL` + `Lock +6p` (vs `+5p`)**:
     - Why `Lock +6p` beat `+5p`: with `FEE_PTS = 5`, `+5p` lock exits at `0p` net (counted as non-win, `35–41%` WR); `+6p` lock exits at `+1p` net (`60–65%` WR) while keeping the floor loose enough for `+2×` runners.

| Variant (Full Day `3/d`, `TP +2×`) | Trades | WR | PF | Net P&L | Max DD | Return/DD |
|---|---|---|---|---|---|---|
| Baseline (`wick`, `0` ATR, `+5p` / `+10p`) | `71` | `33.8% / 57.7%` | `2.14 / 2.12` | `+₹69,310 / +₹68,309` | `₹11,671` | `5.94×` |
| **`wick` + `0.55× 5m ATR` + `Lock +6p`** (Deployed) | `70` | **60.0%** | **2.31** | **+₹76,758** | **₹11,756** | **6.53×** |
| **`close5m` + `0.60× 5m ATR` + `Lock +6p` (Cap `-80p`)** (Deployed) | `66` | **65.2%** | `2.23` | **+₹82,053** | `₹19,195` | `4.27×` |
| `5m Renko ST` Filter (`wick`) | `49` | `51.0%` | `1.48` | `+₹21,821` | `₹10,602` | — |
| `5m Renko ST` Exit (`Cap -80p`) | `65` | `56.9%` | `1.12` | `+₹6,026` | `₹13,182` | — |

- **Deployed (`354e42b`):** Added `full6p_atr_wick` and `full6p_atr_c5m` inside `bots/nifty_1m_morning_paper_bot.js` (0 extra Dhan API calls, 0 extra PM2 processes, VM RAM `80.4%`), alongside the 5 original books.

---

## 7. Dhan Chart Manual Setup & `manual-redbar-manager`

- **Dhan Charts (`tv.dhan.co`)** embed TradingView's Charting Library (no Pine Editor), so `mahakaal_shakti_tv.pine` cannot be pasted directly. Equivalent built-in setup:
  - `Moving Average Exponential` (`Length = 30`, `Close`)
  - `Keltner Channels` (`Length = 30`, `Multiplier = 1.5`, `Use Exponential MA = Checked`, `ATR Length = 14`) — identical to TrendRunner's Volatility Band.
  - `Fib Retracement` drawn from `5m` First Red Bar `Low → High` with levels `-2, -1, 0, 0.5, 1, 2, 3`.
- **`manual-redbar-manager`** already uses `5m` close past opposite Red Bar edge + `+40p → +15p` Spot lock (`15:20 EOD`), so no changes were needed.
