# TrendRunner Strategy, Exit Mode & Bot Registry

*Last updated: 2026-12-31*

---

## 1. Option Strike & DTE Rules (India 15m Swing Bots)

| Strike Type | Moneyness (at Spot `25,200`) | Approx. Delta | Daily Theta (Index-Equiv) | Approx. 1-Lot Cost (`65 qty`) | Rule |
|---|---|---:|---:|---:|---|
| **`OTM1`** | `50p` Out-of-the-Money | `~0.38` | `~14p/day` | `~₹9k` | **NEVER USE** on 15m swing bots (net negative across all exits) |
| **`ATM`** | At Spot (`25,200 CE/PE`) | `~0.50` | `~15p/day` | `~₹14k` | **NEVER USE** on 15m swing bots (net negative across all exits) |
| **`ITM1`** | `50p` In-the-Money (`25,150 CE` / `25,250 PE`) | `~0.60` | `~12p/day` | `~₹16k–₹21k` | **Active (`8–16 DTE`)** while Dhan cash `< ₹31,000` |
| **`ITM2`** | `100p` In-the-Money (`25,100 CE` / `25,300 PE`) | `~0.70` | `~9p/day` | `~₹23.5k–₹31k` | **Target (`15–25 DTE`)** once Dhan cash `>= ₹31,000` (nearly doubles net & lowers DD) |

---

## 2. Exit Modes Deep Dive (Real Data After Fees & Overnight Theta)

### A. NIFTY `15m` (`AI Renko Brick 33.33, (14,3)` — `164` Trades, `2025-11-11` to `2026-11-11`)
*Deductions modeled: `4p` (`₹260`) round-trip slippage/brokerage + `12p/day` (`ITM1`) or `9p/day` (`ITM2`) overnight theta.*

| Rank | Exit Mode | WR | Idx PF | Idx Net | `ITM1` Net (`PF`, `MaxDD`) | `ITM2` Net (`PF`, `MaxDD`) | Status |
|---:|---|---:|---:|---:|---|---|---|
| **#1** | **`Mode C Default`** (`+120→+30, 36h→+50, 5× ATR @ +180, Cap -150, S3 +700/-150`) | **57.3%** | **2.44** | **+11,537p** | **`+₹1,52,936`** (`1.38`, `₹62.7k`) | **`+₹2,94,468`** (`1.68`, `₹47.0k`) | **LIVE (`ai-renko-nifty-live`)** |
| **#2** | **`ST-Stretch`** (`ST>=0.90% → Trail 90% MFE min 20p buf, Cap -150`) | 50.0% | 2.30 | +9,871p | `+₹1,05,184` (`1.26`, `₹75.1k`) | `+₹2,28,631` (`1.54`, `₹60.2k`) | **PAPER (`ai-renko-nifty-live` Mode B)** |
| **#3** | **`Mode C Cap-120`** (`+120→+30, 36h→+50, 5× ATR @ +180, Cap -120`) | 54.9% | **2.48** | — | `+₹1,50,898` (`1.39`, `₹64.9k`) | `+₹2,88,562` (`1.70`, `₹43.4k`) | **PAPER (`ai-renko-nifty-exp-paper` Mode C)** |
| **#4** | **`ST-Stretch + Safety Floor`** (`ST>=0.90% + +150→+50, Cap -150`) | **57.9%** | 2.32 | +9,546p | `+₹1,00,978` (`1.27`, `₹60.1k`) | `+₹2,20,190` (`1.56`, `₹54.5k`) | **PAPER (`ai-renko-nifty-exp-paper` Mode B)** |
| — | `Pure ST Flip + Cap -150` | 42.1% | 1.98 | +9,276p | `+₹41,009` (`1.08`, `₹88.2k`) | `+₹1,70,830` (`1.32`, `₹60.2k`) | Baseline |
| — | `Mode C Old LiveCfg` (`+40→+18, 2× ATR @ +120, Cap -80`) | 68.9% | 1.90 | +3,690p | `+₹40,647` (`1.21`, `₹42.9k`) | `+₹79,790` (`1.38`, `₹37.0k`) | Retired |
| — | `Mode B Old` (`+66.66→+25, Cap -150`) | 68.3% | 1.80 | +5,318p | `+₹4,556` (`1.01`, `₹67.5k`) | `+₹79,172` (`1.22`, `₹62.0k`) | Retired |

### B. SENSEX `15m` (`AI Renko Brick 0.15%, (14,3)` — `311` Trades, `2024-11-22` to `2026-11-20`)
*Deductions modeled: `12p` slippage/fees + `38p/day` overnight theta (`20 qty/lot`).*

| Exit Mode | WR | Idx PF | Idx Net | Opt Net (`PF`, `MaxDD`) | Status |
|---|---:|---:|---:|---|---|
| **`ST>=0.75% → Trail 90% MFE (min 60p buf), Cap -330`** | 49.2% | **2.43** | **+55,764p** | **`+₹2,30,831`** (`1.36`, `₹53.6k`) | **PAPER (`ai-renko-sensex-live` Mode B)** |
| `SENSEX Mode C` (`+400→+100, 36h→+165, 5× ATR @ +600, Cap -330`) | 52.1% | 2.07 | +46,796p | `+₹91,476` (`1.14`, `₹77.6k`) | Paper Mode C |
| `Old Mode B` (`+410→+205, Cap -330`) | 51.8% | 1.80 | +35,328p | `-₹15,467` (`0.98`, `₹1.03L`) | Retired |

---

## 3. Strategy Research Ledger (Passed vs Rejected)

### Passed / Active Strategies
| Instrument | Strategy | Backtest Window | Trades | WR | PF | Net | MaxDD | Bot Name |
|---|---|---|---:|---:|---:|---:|---:|---|
| **NIFTY `15m`** | AI Renko `(14,3)` Brick `33.33` (`Mode C Default`) | `1 yr` (`6,252` bars) | 164 | 57.3% | `2.44` Idx / `1.38` ITM1 / `1.68` ITM2 | `+₹1.53L` ITM1 / `+₹2.94L` ITM2 | `₹62.7k` / `₹47.0k` | `ai-renko-nifty-live` (**LIVE**) |
| **SENSEX `15m`** | AI Renko `(14,3)` Brick `0.15%` (`ST>=0.75%` Trail) | `2 yr` (`12,436` bars) | 311 | 49.2% | `2.43` Idx / `1.36` Opt | `+₹2.31L` Opt | `₹53.6k` | `ai-renko-sensex-live` (Paper) |
| **MNQ `15m`** | NY-Open `30m` ORB (`09:30–10:00 ET`) + `EMA 50` (`1.5R TP`, `15:45 ET` EOD) | `60d` (`4,412` bars) | 40 | 57.5% | `1.53` | `+6.4%` | `2.7%` | `mnq-15m-nyorb-paper` (Paper) |
| **MNQ `15m`** | AI Renko `(14,3)` Brick `0.20%`, `Cap -0.40%` (Zero-theta) | `60d` (`4,412` bars) | 101 | 30.7% | `1.61` | `+16.49%` | `6.42%` | `mnq-15m-airenko-paper` (Paper) |
| **NIFTY BTST** | EOD Momentum (`15:20 IST` `Close>Open & >EMA20`, 2-Sided → `09:15 IST` exit) | `1 yr` (`6,252` bars) | 192 | 53.1% | `1.63` Idx / `1.20` ITM2 | `+₹76,706` ITM2 | — | `btst-nifty-paper` (Paper) |
| **SENSEX BTST** | EOD Momentum (`15:20 IST` `Close>Open & >EMA20`, Long-Only → `09:15 IST` exit) | `2 yr` (`12,436` bars) | 188 | 58.5% | `1.94` Idx / `1.39` ITM2 | `+₹1,22,930` ITM2 | — | `btst-sensex-paper` (Paper) |
| **ETH `4h`** | AI Renko `(14,6)` Brick `0.50%` + `EMA 200`, `Cap -8%` | `16m` (`3,000` bars) | 19 | 31.6% | `1.99` | `+76.98%` | `24.33%` | `ai-renko-eth-trader` (Watch small sample) |

### Tested & Rejected Strategies (Do Not Re-Build)
| Instrument | Strategy | Trades | WR | PF | Net | Reason Rejected |
|---|---|---:|---:|---:|---:|---|
| **NIFTY `15m`** | Donchian(`20/10`) + `EMA 200` | 148 | 39.2% | `1.32` Idx / `0.83` ITM1 | `-₹62,660` ITM1 | Loses to theta |
| **NIFTY `5m`** | `30m`-ORB + `EMA 50` (`1.5R`, EOD) | 192 | 52.1% | `1.01` | `+69.7p` | Flat after fees |
| **NIFTY `5m`** | Chop `BB(20,2) + RSI(14)` (`ADX < 22`) | 72 | 48.6% | `0.78` | `-337.2p` | Negative edge |
| **BTC `1h`** | Chop `BB(20,2) + RSI(14)` (`ADX < 22`) | 139 | 54.0% | `0.91` | `-6.8%` | Negative edge |
| **XAU/PAXG `1h`** | Asia Breakout (`00:00–07:00 UTC`) + `EMA 50` | 354 | 39.8% | `0.81` | `-17.5%` | Negative edge |
| **XAU/PAXG `1h`** | Chop `BB(20,2) + RSI(14)` (`ADX < 22`) | 121 | 39.7% | `0.54` | `-18.9%` | Negative edge |
| **NIFTY/SENSEX/MNQ/Crypto** | Sanket Dynamic EMA (`5/8/13/21 + EMA200 + RSI 60/40 + BB(21,1) SL`) | 85–525 | 33–52% | `0.82–1.29` | `-₹24k` to `-₹2.46L` ITM2 | Tight `BB(21,1)` stop gets chopped up; even Long-Only `PF 0.94` |

---

## 4. Active PM2 Fleet Categorization (`ubuntu@144.24.135.68`)

- **Core Live Bot:** `ai-renko-nifty-live` (`Mode C Default`, `1 lot`, `8–16 DTE ITM1`)
- **AI Renko Paper Benchmarks:** `ai-renko-nifty-exp-paper` (`Mode B` ST-Stretch+Safety, `Mode C` #3 Cap-120), `ai-renko-sensex-live` (`ST>=0.75%`), `ai-renko-sensex-ema200-paper`
- **US Prop / Futures Paper:** `mnq-15m-airenko-paper` (`Book A 0.12%` & `Book B 0.20%`), `mnq-15m-nyorb-paper` (`NY-Open ORB+EMA50`)
- **India Paper Alternatives:** `btst-nifty-paper` (`ITM2`), `btst-sensex-paper` (`ITM2`), `patrick-nifty-paper` (`ITM2`), `patrick-nifty-maxnet-paper` (`ITM2`), `ha-cci-dhan-paper`, `nifty-orb-st-paper`, `nifty-ic-paper`, `sweetspot-nifty-paper` (`ITM2`), `redbar-trade1-paper` (`ITM2`) *(removed redundant `nov6-nifty-track1` & `redbar-advanced-paper`)*
- **Crypto & Bullion:** `btc-4h-squeeze-paper`, `binance-4h-airenko-paper`, `xau-1h-st-paper`, `ha-cci-btc-trader`, `ai-renko-eth-trader`
- **Trade Managers & Infra:** `manual-binance-manager` *(active)*, `manual-redbar-manager` *(stopped)*, `trendrunner`, `cloudflared`

---

## 5. Review Milestones & Recurring Automation
- **Weekly Strategy Search (Automated):** Every **Sunday `10:00 AM IST`** (`CRON_TZ=Asia/Kolkata 0 10 * * 0`), outputs to `research_reports/weekly_strat_search_YYYY-MM-DD.md`.
- **Google Calendar Milestone Reviews (`11:00–11:30 AM IST`):**
  - **M1 (Sun `Jan 10, 2027`):** 2-Week Bot Audit
  - **M2 (Sun `Jan 24, 2027`):** 4-Week Midpoint & `ITM2` (`₹31k+`) Upgrade Check
  - **M3 (Sun `Feb 7, 2027`):** 6-Week Promotion Gate (Top 3 Strats / US Prop Readiness)
  - **M4 (Sun `Feb 21, 2027`):** 8-Week Final Scaling Review
