'use strict';

/**
 * Red Bar Desk — visual trader sheet.
 * Engine mechanics: Dr. Devendra Pratap Singh (Red Bar DNA, POB 44–56, Setup 3 Rubber Band, Trikal 12:45).
 * Chart + LONG / SHORT / WAIT action strip + levels.
 * EMA is overlay only.
 */
const RangeEmaUI = {
  _timer: null,
  _refreshGen: 0,
  _chart: null,
  _chartRo: null,
  _axisCleanup: null,
  _savedViewports: {},
  _niftyOptStatus: null,
  _niftyOptFetchedAt: 0,
  state: {
    rows: [],
    updatedAt: null,
    error: null,
    tf: null,
    chartMode: 'candles', // 'candles' | 'renko'
    instrumentId: null,
    loading: false,
    capital: 1000,
    riskPct: 1,
    alertsOn: true,
    /** Frozen levels from first ENTER of this setup (levels drift on refresh — place from snapshot). */
    enterSnapshot: null,
    futuresStatus: null,
    lastBotTrade: null,
  },

  cfg() {
    return (typeof CONFIG !== 'undefined' && CONFIG.rangeEma) ? CONFIG.rangeEma : {};
  },

  /**
   * True on phones even when Chrome "Desktop site" inflates CSS width (~980px),
   * and in landscape where CSS width jumps past 900 (e.g. Pro Max ~932).
   */
  isPhoneLayout() {
    if (typeof window === 'undefined') return false;
    try {
      // Cover large-phone landscape (device-width can exceed 900)
      if (window.matchMedia('(max-device-width: 1180px)').matches) return true;
      // Short viewport = phone landscape even if width looks "desktop"
      if (window.matchMedia('(orientation: landscape) and (max-height: 520px)').matches) {
        return true;
      }
      if (window.matchMedia('(pointer: coarse) and (hover: none) and (max-width: 1200px)').matches) {
        return true;
      }
    } catch (_) {}
    const vw = window.visualViewport?.width || window.innerWidth || 0;
    const vh = window.visualViewport?.height || window.innerHeight || 0;
    if (vw > 0 && vw < 720) return true;
    // Landscape phone: wide but short
    if (vw >= 720 && vh > 0 && vh <= 520 && vw <= 1000) return true;
    return false;
  },

  /** Sync html.is-phone for CSS (sidebar drawer, chart height) under desktop-site. */
  syncPhoneClass() {
    if (typeof document === 'undefined') return;
    document.documentElement.classList.toggle('is-phone', this.isPhoneLayout());
  },

  instruments() {
    const c = this.cfg();
    if (Array.isArray(c.instruments) && c.instruments.length) return c.instruments;
    return [{
      id: 'BTC',
      label: 'BTC',
      symbol: (c.symbols && c.symbols[0]) || 'BTCUSDT',
      feed: 'binanceFutures',
      dayMode: c.dayMode || 'utc',
      priceDecimals: 2,
      tradeHint: 'Binance USDⓈ-M · BTCUSDT',
      showSessionMarkers: c.showSessionMarkers !== false,
      sessions: c.sessions || [],
    }];
  },

  activeInstrument() {
    const list = this.instruments();
    const id = this.state.instrumentId || this.cfg().defaultInstrument || list[0]?.id;
    return list.find((x) => x.id === id) || list[0];
  },

  setInstrument(id) {
    const list = this.instruments();
    if (!list.some((x) => x.id === id) || id === this.activeInstrument()?.id) return;
    this.state.instrumentId = id;
    this.state.chartPanOffset = 0;
    try { localStorage.setItem('trendrunner_rb_instrument', id); } catch (_) {}
    // Immediate feedback — never wait on a stuck prior fetch
    this.state.loading = true;
    this.state.error = null;
    this.render();
    this.refresh();
    this._scheduleRefresh();
  },

  _refreshIntervalMs() {
    const inst = this.activeInstrument() || {};
    if (inst.feed === 'binanceFutures') return 8 * 1000;
    const tf = this.activeTf();
    if (tf === '1m') return 10 * 1000;
    if (tf === '5m') return 15 * 1000;
    return 30 * 1000;
  },

  _scheduleRefresh() {
    clearInterval(this._timer);
    const ms = this._refreshIntervalMs();
    this._timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      this.refresh();
    }, ms);
  },

  activeTf() {
    const c = this.cfg();
    const inst = this.activeInstrument() || {};
    const allowed = inst.timeframes || c.timeframes || ['1m', '5m', '15m', '30m', '1h'];
    const tf = this.state.tf || c.workingTf || '15m';
    return allowed.includes(tf) ? tf : allowed[0];
  },

  setChartMode(mode) {
    if (this.state.chartMode === mode) return;
    this.state.chartMode = mode;
    this.state.chartPanOffset = 0;
    try { localStorage.setItem('trendrunner_rb_chart_mode', mode); } catch (_) {}
    const row = (this.state.rows || [])[0];
    if (row && !row.error) {
      this.destroyChart();
      this._paintChart(row, this.cfg());
    }
    document.querySelectorAll('[data-rb-chart-mode]').forEach(b => {
      b.classList.toggle('active', b.getAttribute('data-rb-chart-mode') === mode);
    });
  },

  setTf(tf) {
    const c = this.cfg();
    const inst = this.activeInstrument() || {};
    const allowed = inst.timeframes || c.timeframes || ['1m', '5m', '15m', '30m', '1h'];
    if (!allowed.includes(tf) || tf === this.activeTf()) return;
    this.state.tf = tf;
    this.state.chartPanOffset = 0;
    try { localStorage.setItem('trendrunner_rb_tf_v2', tf); } catch (_) {}
    // Drop old TF row so we don't paint 30m fibs on a 5m switch (or vice versa)
    this.state.rows = [];
    this.state.loading = true;
    this.state.error = null;
    this.render();
    this.refresh();
    this._scheduleRefresh();
  },

  // (_refreshIntervalMs and _scheduleRefresh defined above)

  init() {
    const c = this.cfg();
    if (!c.enabled) return;
    this.syncPhoneClass();
    if (!this._phoneListen) {
      this._phoneListen = true;
      let phoneWas = this.isPhoneLayout();
      const sync = () => {
        this.syncPhoneClass();
        const phoneNow = this.isPhoneLayout();
        // Re-paint when crossing phone/desktop (portrait↔landscape) so
        // chart padding / touch / height match the new viewport.
        if (phoneWas !== phoneNow) {
          phoneWas = phoneNow;
          try { this.render(); } catch (_) {}
        } else if (phoneNow && this._chart) {
          try {
            this._chart.resize?.();
            this._chart.update?.('none');
          } catch (_) {}
        }
      };
      window.addEventListener('resize', sync, { passive: true });
      window.addEventListener('orientationchange', () => {
        // iOS reports new size after a beat
        setTimeout(sync, 120);
      }, { passive: true });
      window.visualViewport?.addEventListener('resize', sync, { passive: true });
    }
    try {
      const savedInst = localStorage.getItem('trendrunner_rb_instrument');
      if (savedInst && this.instruments().some((x) => x.id === savedInst)) {
        this.state.instrumentId = savedInst;
      } else {
        this.state.instrumentId = c.defaultInstrument || this.instruments()[0]?.id;
      }
      const inst = this.activeInstrument() || {};
      const allowed = inst.timeframes || c.timeframes || ['1m', '5m', '15m', '30m', '1h'];
      const savedTf = localStorage.getItem('trendrunner_rb_tf_v2');
      // Default to 15m (Sagar: mark previous swing high/low on 15m chart)
      if (savedTf && allowed.includes(savedTf)) {
        if (inst.feed === 'yahoo' && savedTf === '5m') {
          this.state.tf = allowed.includes('15m') ? '15m' : allowed[0];
        } else {
          this.state.tf = savedTf;
        }
      } else {
        this.state.tf = allowed.includes('15m') ? '15m' : (c.workingTf || allowed[0]);
      }
      const savedCap = Number(localStorage.getItem('trendrunner_rb_capital'));
      if (Number.isFinite(savedCap) && savedCap > 0) this.state.capital = savedCap;
      const savedRisk = Number(localStorage.getItem('trendrunner_rb_risk_pct'));
      if (Number.isFinite(savedRisk) && savedRisk > 0 && savedRisk <= 25) this.state.riskPct = savedRisk;
      if (typeof DeskAlerts !== 'undefined') {
        // Default ON — users should not have to hunt for Telegram ENTER
        if (localStorage.getItem(DeskAlerts.STORAGE_KEY) == null) {
          DeskAlerts.setEnabled(true);
        }
        this.state.alertsOn = DeskAlerts.enabled();
        DeskAlerts.ensureBotUrl();
        // Wake Render so the first ENTER does not die on a cold start
        const botBase = DeskAlerts._botBaseUrl?.() || DeskAlerts.DEFAULT_BOT_URL;
        if (botBase) {
          fetch(`${botBase}/health`, { cache: 'no-store' }).catch(() => {});
        }
      }
    } catch (_) {}
    // Paint shell immediately so we never sit on the static "Loading…" HTML
    this.state.loading = true;
    this.render();
    this.refresh();
    this._scheduleRefresh();
    if (!this._visListen && typeof document !== 'undefined') {
      this._visListen = true;
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) this.refresh();
      });
    }
  },

  async _toggleAlerts() {
    if (typeof DeskAlerts === 'undefined') {
      this._showDeskToast('Alerts module missing — hard refresh');
      return;
    }
    if (!this.state.alertsOn) {
      const perm = await DeskAlerts.requestPermission();
      if (perm === 'denied' || perm === 'unsupported') {
        this._showDeskToast(
          perm === 'unsupported'
            ? 'This browser does not support notifications'
            : 'Notifications blocked — enable them in browser site settings'
        );
        return;
      }
      DeskAlerts.setEnabled(true);
      this.state.alertsOn = true;
      this._showDeskToast('ENTER alerts on — leave / retest / sweep / mid-zone / afternoon');
    } else {
      DeskAlerts.setEnabled(false);
      this.state.alertsOn = false;
      this._showDeskToast('ENTER alerts off');
    }
    this.render();
  },

  _showDeskToast(msg) {
    if (typeof Dashboard !== 'undefined' && Dashboard._showToast) {
      Dashboard._showToast(msg, 'info');
      return;
    }
    try { console.info('[DeskAlerts]', msg); } catch (_) {}
  },

  _notifyIfEnter(row) {
    if (typeof DeskAlerts === 'undefined' || !row || row.error) return;
    const a = row.action;
    const o = row.readout;
    const inst = row.instrument || this.activeInstrument() || {};
    const isEnter = a?.side === 'LONG' || a?.side === 'SHORT';
    const actionable = o?.actionState === 'enter' && !a?.isFibMagnet && isEnter;

    // EMA on the 15m working timeframe (same basis as the bot), not the chart tab.
    const emaFast = row.emaWork?.emaFast ?? row.ema?.emaFast;
    const emaSlow = row.emaWork?.emaSlow ?? row.ema?.emaSlow;
    // EMA is chart context only — never blocks an ENTER alert (BTC or NIFTY).

    // WATCH / bias is NOT an ENTER — do not Telegram.
    // But keep retrying the last real ENTER for a few minutes (brief Trade 2
    // windows + Render cold start used to miss Telegram after flip back to WATCH).
    if (!actionable) {
      const pending = this._pendingEnterAlert;
      if (pending && Date.now() - (pending.queuedAt || 0) < 10 * 60 * 1000) {
        Promise.resolve(DeskAlerts.maybeNotifyEnter(pending))
          .catch((e) => console.warn('[RangeEmaUI] pending TG retry failed', e));
      }
      return;
    }

    const fmt = (n) => {
      if (n == null || !Number.isFinite(Number(n))) return null;
      const d = inst.priceDecimals ?? 2;
      return Number(n).toFixed(d);
    };
    const payload = {
      instrumentId: inst.id || inst.symbol,
      label: inst.label || inst.symbol,
      symbol: inst.symbol,
      side: a.side,
      setupKind: o?.setupKind || 'enter',
      title: a?.title || o?.setupKind,
      price: fmt(a?.entry ?? o?.price),
      stop: fmt(a?.stop ?? o?.invalidation),
      tp1: fmt(a?.tp1 ?? o?.tp1),
      dayKey: o?.asOfDay || '',
      triggerTs: o?.triggerTs || o?.playbook?.redSetup?.triggerTs || o?.t || Date.now(),
      queuedAt: Date.now(),
      emaFast,
      emaSlow,
    };
    this._pendingEnterAlert = payload;
    // Freeze levels for place/bot — live refresh was changing Entry/SL/TP mid-signal
    const isIndIdx = ['NIFTY', 'BANKNIFTY', 'SENSEX'].includes(String(inst.id || '').toUpperCase());
    const freshMins = (isIndIdx || payload.setupKind === 'pob_reject') ? 20 : 90;
    const snapKey = `${payload.dayKey}|${payload.side}|${payload.setupKind}|${payload.triggerTs}`;
    const prevSnap = this.state.enterSnapshot;
    const prevStale = prevSnap?.at ? ((Date.now() - prevSnap.at) / 60000 > freshMins) : false;
    if (!prevSnap || prevSnap.key !== snapKey || prevStale) {
      const entry = Number(a.entry ?? o.price);
      const stop = Number(o.invalidation);
      const oneR = Math.abs(entry - stop);
      const tpA = Number(o.tp1);
      const tpB = Number(o.tp3) || (a.side === 'LONG' ? entry + 3 * oneR : entry - 3 * oneR);
      this.state.enterSnapshot = {
        key: snapKey,
        at: Date.now(),
        side: a.side,
        symbol: inst.symbol || 'BTCUSDT',
        entry,
        stop,
        tpA,
        tpB,
        leverage: o.sizing?.recLeverage || 3,
        setupKind: o.setupKind,
      };
    }
    Promise.resolve(DeskAlerts.maybeNotifyEnter(payload))
      .catch((e) => console.warn('[RangeEmaUI] notify failed', e));
  },

  _tradeBotUrl() {
    const cfgUrl = (typeof CONFIG !== 'undefined')
      ? (CONFIG.market?.proxyBaseUrl || CONFIG.trade?.botBaseUrl || CONFIG.alerts?.botBaseUrl || '')
      : '';
    try {
      const ls = (localStorage.getItem('trade_bot_url') || '').trim();
      if (ls && !(cfgUrl && ls.includes('trycloudflare.com') && cfgUrl.includes('trycloudflare.com') && ls !== cfgUrl)) {
        return ls.replace(/\/$/, '');
      }
      if (cfgUrl) {
        localStorage.setItem('trade_bot_url', cfgUrl.replace(/\/$/, ''));
        return cfgUrl.replace(/\/$/, '');
      }
    } catch (_) {}
    if (cfgUrl) return cfgUrl.replace(/\/$/, '');
    if (typeof DeskAlerts !== 'undefined') return DeskAlerts._botBaseUrl?.() || DeskAlerts.DEFAULT_BOT_URL;
    return '';
  },

  _tradeSecret() {
    try { return localStorage.getItem('trade_api_secret') || ''; } catch (_) { return ''; }
  },

  async _futuresFetch(path, { method = 'GET', body = null } = {}) {
    const base = this._tradeBotUrl();
    const secret = this._tradeSecret();
    if (!secret) throw new Error('Set Trade secret in Settings (gear) first');
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-TrendRunner-Trade-Secret': secret,
      },
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok && res.status !== 207) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  },

  async _placeTwoLegFromSnapshot() {
    const snap = this.state.enterSnapshot;
    if (!snap || !(snap.entry > 0)) {
      this._showDeskToast('No frozen ENTER levels — wait for LIVE ENTER');
      return;
    }
    try {
      this._showDeskToast('Placing two-leg on Binance Futures…');
      const st = await this._futuresFetch('/api/trade/futures/status');
      const marginUsdt = Number(st.marginUsdt) || 25;
      const result = await this._futuresFetch('/api/trade/futures/two-leg', {
        method: 'POST',
        body: {
          symbol: snap.symbol,
          side: snap.side,
          marginUsdt,
          leverage: snap.leverage || 3,
          entry: snap.entry,
          stopPrice: snap.stop,
          tpA: snap.tpA,
          tpB: snap.tpB,
        },
      });
      this.state.lastBotTrade = { at: Date.now(), result, snap };
      if (result.ok) {
        this._showDeskToast(`Binance: opened ${snap.side} qty ${result.qty} · SL + TP A/B resting`);
      } else if (result.entry && !result.stopOrder) {
        // Market filled but algos failed — try protect endpoint once
        try {
          const fixed = await this._futuresFetch('/api/trade/futures/protect', {
            method: 'POST',
            body: {
              symbol: snap.symbol,
              side: snap.side,
              stopPrice: snap.stop,
              tpA: snap.tpA,
              tpB: snap.tpB,
              quantity: result.qty,
            },
          });
          if (fixed.ok) {
            this._showDeskToast(`Binance: entry filled — protective SL/TP attached`);
          } else {
            this._showDeskToast(fixed.error || 'Entry filled but SL missing — set stop on Binance NOW');
          }
        } catch (pe) {
          this._showDeskToast(pe.message || 'Entry filled but SL missing — set stop on Binance NOW');
        }
      } else {
        this._showDeskToast(result.error || result.warnings?.join('; ') || 'Partial — check Binance');
      }
      this.render();
    } catch (e) {
      this._showDeskToast(e.message || 'Place failed');
    }
  },

  async _refreshFuturesPositions() {
    try {
      const inst = this.activeInstrument() || {};
      const sym = String(inst.symbol || 'BTCUSDT').toUpperCase();
      const data = await this._futuresFetch(`/api/trade/futures/positions?symbol=${encodeURIComponent(sym)}`);
      this.state.futuresStatus = data;
      const nPos = (data.positions || []).length;
      const nOrd = (data.openOrders || []).length;
      this._showDeskToast(
        nPos || nOrd
          ? `Binance ${sym}: ${nPos} open position(s), ${nOrd} open order(s)`
          : `Binance: no open ${sym} futures position`
      );
      this.render();
    } catch (e) {
      this._showDeskToast(e.message || 'Could not read positions');
    }
  },

  async _refreshCryptoBotsStatus() {
    try {
      const now = Date.now();
      if (this._botStatusFetchedAt && now - this._botStatusFetchedAt < 20000) return;
      this._botStatusFetchedAt = now;
      const base = this._tradeBotUrl();
      if (!base) return;
      const r = await fetch(`${base}/api/bots/crypto-status`, { cache: 'no-store' });
      if (!r.ok) return;
      const j = await r.json();
      if (j && j.ok && j.bots) {
        this.state.cryptoBotsStatus = j.bots;
      }
    } catch (_) {}
  },

  _friendlyErr(e) {
    const name = e?.name || '';
    const msg = e?.message || String(e || 'Unknown error');
    if (name === 'AbortError' || /abort/i.test(msg) || /timed?\s*out/i.test(msg)) {
      return 'Feed timed out — hard-refresh once and retry';
    }
    if (/failed to fetch|networkerror|load failed/i.test(msg)) {
      return 'Feed network blocked — check Oracle VM tunnel or connection and refresh';
    }
    return msg;
  },

  async refresh() {
    const c = this.cfg();
    if (!c.enabled) return;
    if (typeof API === 'undefined' || typeof RedBarTrend === 'undefined') {
      this.state.error = 'Desk engine not loaded';
      this.state.loading = false;
      this.render();
      return;
    }
    // New generation invalidates in-flight work so tab clicks are never ignored
    const gen = ++this._refreshGen;
    const inst = this.activeInstrument();
    if (inst?.botMeta) this._refreshCryptoBotsStatus();
    const curRow = (this.state.rows || [])[0];
    const sameChartShowing = !!(
      this._chart
      && curRow
      && !curRow.error
      && (curRow.instrument?.id === inst?.id || curRow.symbol === inst?.symbol)
      && curRow.tf === this.activeTf()
    );
    this.state.loading = true;
    this.state.error = null;
    if (sameChartShowing) {
      const meta = document.querySelector('#rangeEmaDesk .range-desk-meta');
      if (meta && !/refreshing…/.test(meta.textContent || '')) {
        meta.textContent = `${meta.textContent} · refreshing…`;
      }
    } else {
      this.render();
    }

    const withTimeout = (p, ms, label) => Promise.race([
      p,
      new Promise((_, rej) => setTimeout(() => rej(new Error(`${label} timed out`)), ms)),
    ]);

    try {
      const flaky = (err) => /abort|timed?\s*out|failed to fetch|network|load failed|unreachable|not enough|empty klines|short history/i.test(String(err || ''));
      // Yahoo hops through Supabase — give Nifty more headroom than Binance
      const ceiling = inst?.feed === 'yahoo' ? 45000 : 28000;
      const retryMs = inst?.feed === 'yahoo' ? 35000 : 22000;
      let row = await withTimeout(this._buildRow(inst, c), ceiling, `${inst?.label || 'Desk'} feed`);
      for (let attempt = 0; attempt < 2; attempt++) {
        if (gen !== this._refreshGen) return;
        if (!row?.error || !flaky(row.error)) break;
        try {
          if (typeof API !== 'undefined') {
            API.clearBinanceBan?.();
            API.clearMarketCache?.();
          }
        } catch (_) {}
        await new Promise((r) => setTimeout(r, 400));
        if (gen !== this._refreshGen) return;
        row = await withTimeout(
          (typeof API !== 'undefined' && API.withBypassCache)
            ? API.withBypassCache(() => this._buildRow(inst, c))
            : this._buildRow(inst, c),
          retryMs,
          `${inst?.label || 'Desk'} retry`
        );
      }
      if (gen !== this._refreshGen) return;
      // If Yahoo 5m failed, fall back to 15m once so the desk recovers
      if (row?.error && inst?.feed === 'yahoo' && this.activeTf() === '5m') {
        this.state.tf = '15m';
        try { localStorage.setItem('trendrunner_rb_tf_v2', '15m'); } catch (_) {}
        row = await withTimeout(this._buildRow(inst, c), retryMs, 'Nifty 15m fallback');
      }
      if (gen !== this._refreshGen) return;
      this.state.rows = [row];
      this.state.updatedAt = Date.now();
      this.state.error = row?.error || null;
      this._notifyIfEnter(row);
    } catch (e) {
      if (gen !== this._refreshGen) return;
      this.state.error = this._friendlyErr(e);
      this.state.rows = [{
        symbol: inst?.symbol,
        instrument: inst,
        error: this.state.error,
        tf: this.activeTf(),
      }];
    } finally {
      if (gen === this._refreshGen) {
        this.state.loading = false;
        this.render();
      }
    }
  },

  _klinesToBars(raw) {
    if (!Array.isArray(raw)) return [];
    return raw.map((k) => ({
      t: +k[0],
      o: +k[1],
      h: +k[2],
      l: +k[3],
      c: +k[4],
    }));
  },

  _emaSeries(closes, period) {
    if (typeof RangeEmaEngine !== 'undefined') {
      return RangeEmaEngine.ema(closes, period);
    }
    return new Array(closes.length).fill(null);
  },

  _emaOverlay(bars, fast, slow) {
    const closes = bars.map((b) => b.c);
    const emaF = this._emaSeries(closes, fast);
    const emaS = this._emaSeries(closes, slow);
    const i = bars.length - 1;
    let cross = 'none';
    if (emaF[i] != null && emaS[i] != null && emaF[i - 1] != null && emaS[i - 1] != null) {
      const prevUp = emaF[i - 1] > emaS[i - 1];
      const nowUp = emaF[i] > emaS[i];
      if (!prevUp && nowUp) cross = 'bull_cross';
      else if (prevUp && !nowUp) cross = 'bear_cross';
      else cross = nowUp ? 'stacked_bull' : 'stacked_bear';
    }
    return { cross, emaFast: emaF[i], emaSlow: emaS[i], emaF, emaS };
  },

  _ohlcLimit(tf, c, instrument) {
    const instMap = instrument?.ohlcLimit || {};
    if (instMap[tf] != null) return instMap[tf];
    const map = c.ohlcLimit || {};
    return map[tf] || 1000;
  },

  async _buildRow(inst, c) {
    const rawInst = typeof inst === 'string'
      ? { id: inst, symbol: inst, feed: 'binanceFutures', dayMode: c.dayMode || 'utc' }
      : (inst || this.activeInstrument());
    const instrument = (typeof API !== 'undefined' && typeof API.resolveInstrumentForSession === 'function')
      ? API.resolveInstrumentForSession(rawInst)
      : rawInst;
    const tf = this.activeTf();
    const lim = this._ohlcLimit(tf, c, instrument);
    // First-red TF comes from config (Indian indices: 5m, BTC/MCX: null). Defaults below only if config omits it.
    const instUpperId = String(instrument.id || '').toUpperCase();
    const isIndIdxId = ['NIFTY', 'BANKNIFTY', 'SENSEX'].includes(instUpperId);
    let firstRedTf = instrument.firstRedTf !== undefined
      ? instrument.firstRedTf
      : (isIndIdxId ? '5m' : null);
    const firstRedBarMs = firstRedTf === '30m' ? 30 * 60000
      : firstRedTf === '15m' ? 15 * 60000
        : firstRedTf === '5m' ? 5 * 60000
          : 3600000;
    const firstRedMinBars = (firstRedTf === '15m' || firstRedTf === '5m') ? 6 : firstRedTf === '30m' ? 48 : 24;
    let firstRedLabel = !firstRedTf ? '' : (firstRedTf === '1h' ? '1H' : firstRedTf.toUpperCase());
    const limPivot = firstRedTf ? this._ohlcLimit(firstRedTf, c, instrument) : 0;
    const lim5m = this._ohlcLimit('5m', c, instrument);
    let raw;
    let rawPivot = null;
    let raw5m = null;
    let rawFib30m = null;
    let raw1m = null;
    let deskMeta = null;
    const workTf = c.workingTf || '15m';
    try {
      const get = (iv, n) => (typeof API.getDeskOHLC === 'function'
        ? API.getDeskOHLC(instrument, iv, n)
        : API.getCryptoOHLC(instrument.symbol, iv, n));
      // Parallel work-TF + first-red pivot TF + 5m (Trade 2 confirm vs median) + 30m Fib source when viewing 1h
      const mw = instrument.markWindow || c.markWindow || null;
      const mwMins = mw
        ? (((mw.endHour * 60 + (mw.endMinute || 0)) - (mw.startHour * 60 + (mw.startMinute || 0)) + 1440) % 1440) || 60
        : 60;
      const need5m = tf !== '5m';
      const needPivotFetch = !!firstRedTf && tf !== firstRedTf;
      const needFib30m = tf === '1h' && mwMins < 60 && firstRedTf !== '30m';
      const need1m = tf !== '1m' && (typeof FibMagnet !== 'undefined');
      const needWorkTf = tf !== workTf;
      const needEth4h = instUpperId === 'ETH' && tf !== '4h' && typeof AIRenkoSupertrend !== 'undefined';
      const pair = await Promise.allSettled([
        get(tf, lim),
        needPivotFetch ? get(firstRedTf, limPivot) : Promise.resolve(null),
        need5m ? get('5m', lim5m) : Promise.resolve(null),
        needFib30m ? get('30m', 500) : Promise.resolve(null),
        need1m ? get('1m', 50) : Promise.resolve(null),
        needWorkTf ? get(workTf, 500) : Promise.resolve(null),
        needEth4h ? get('4h', 400) : Promise.resolve(null),
      ]);
      if (pair[0].status !== 'fulfilled') throw pair[0].reason;
      raw = pair[0].value;
      deskMeta = (raw && raw.__deskMeta) || null;
      if (needPivotFetch) {
        if (pair[1].status === 'fulfilled') rawPivot = pair[1].value;
        else console.warn(`[RangeEmaUI] ${firstRedLabel} first-red fetch failed:`, pair[1].reason?.message || pair[1].reason);
      } else {
        rawPivot = raw;
      }
      if (need5m) {
        if (pair[2].status === 'fulfilled') raw5m = pair[2].value;
        else console.warn('[RangeEmaUI] 5m Trade-2 fetch failed:', pair[2].reason?.message || pair[2].reason);
      }
      if (needFib30m && pair[3].status === 'fulfilled') {
        rawFib30m = pair[3].value;
      } else if (tf === '1h' && firstRedTf === '30m') {
        rawFib30m = rawPivot;
      }
      if (tf === '1m') {
        raw1m = Array.isArray(raw) ? raw.slice(-50) : null;
      } else if (need1m && pair[4]?.status === 'fulfilled') {
        raw1m = pair[4].value;
      }
      var rawWork = needWorkTf && pair[5]?.status === 'fulfilled' ? pair[5].value : null;
      var rawEth4h = needEth4h && pair[6]?.status === 'fulfilled' ? pair[6].value : null;
    } catch (e) {
      return {
        symbol: instrument.symbol,
        instrument,
        error: this._friendlyErr(e) || `Failed to load ${instrument.label || instrument.symbol}`,
        tf,
      };
    }
    const bars30 = this._klinesToBars(raw);
    if (bars30.length < 40) {
      return {
        symbol: instrument.symbol,
        instrument,
        error: `Not enough ${tf} data for ${instrument.label || instrument.symbol} (${bars30.length} bars) — retrying feed…`,
        tf,
      };
    }

    const readCfg = {
      id: instrument.id,
      instrumentId: instrument.id,
      lookbackDays: c.lookbackDays || 90,
      touchPct: c.touchPct ?? 0.15,
      dayMode: instrument.dayMode || c.dayMode || 'utc',
      chartBandDays: c.chartBandDays || 7,
      bandStyle: instrument.bandStyle || c.bandStyle || 'dayHl',
      markWindow: instrument.markWindow || c.markWindow || null,
      orAnchor: instrument.orAnchor || c.orAnchor || null,
      fibLevels: instrument.fibLevels || c.fibLevels || [0, 0.44, 0.5, 0.56, 1],
      sessions: instrument.sessions || c.sessions || [],
      dayFibTf: instrument.dayFibTf || null,
      advancedFibs: Boolean(instrument.advancedFibs),
      advancedFibGapPts: instrument.advancedFibGapPts ?? c.advancedFibGapPts ?? 40,
      wideHighwayPts: instrument.wideHighwayPts ?? c.wideHighwayPts ?? 120,
      firstRedTf,
      firstRedLabel,
      firstRedAfterOpenMins: instrument.firstRedAfterOpenMins ?? null,
    };

    // Sagar pivot: first CLOSED red on pivot TF AFTER the calendar day’s first candle
    // (never the open bar itself). Calendar IST day — not mark-window session day.
    const nowTs = Date.now();
    let firstRed1h = null;
    let bars1h = null;
    const barsWork = rawWork ? this._klinesToBars(rawWork) : bars30;
    const evalBars = (barsWork && barsWork.length >= 40) ? barsWork : bars30;
    const bars5m = tf === '5m' ? bars30 : this._klinesToBars(raw5m);
    if (firstRedTf) {
      try {
        bars1h = this._klinesToBars(rawPivot);
        const lastT = evalBars[evalBars.length - 1].t;
        const calDay = RedBarTrend.dayKey(lastT, readCfg.dayMode || 'ist');
        if (bars1h.length >= firstRedMinBars) {
          firstRed1h = RedBarTrend.firstRedBarOfSession(bars1h, calDay, {
            ...readCfg,
            asOfTs: nowTs,
            barMs: firstRedBarMs,
          });
          if (!firstRed1h && readCfg.dayMode === 'ny') {
            const prevNyDay = RedBarTrend.dayKey(lastT - 86400000, 'ny');
            firstRed1h = RedBarTrend.firstRedBarOfSession(bars1h, prevNyDay, {
              ...readCfg,
              asOfTs: nowTs,
              barMs: firstRedBarMs,
            });
          }
        }
        // Wait for first closed 15m red bar on NIFTY (never silently revert to 5m first-red).
        if (!firstRed1h && isIndIdxId && firstRedTf !== '15m' && bars5m && bars5m.length >= 24) {
          const fb5 = RedBarTrend.firstRedBarOfSession(bars5m, calDay, {
            ...readCfg,
            asOfTs: nowTs,
            barMs: 5 * 60000,
          });
          if (fb5) {
            firstRed1h = fb5;
            firstRedTf = '5m';
            firstRedLabel = '5M';
            readCfg.firstRedTf = '5m';
            readCfg.firstRedLabel = '5M';
          }
        }
      } catch (e) {
        console.warn(`[RangeEmaUI] ${firstRedLabel} first-red parse failed:`, e.message || e);
      }
    }

    const barsFib = rawFib30m ? this._klinesToBars(rawFib30m) : null;
    const bars15m = (firstRedTf === '15m' && bars1h && bars1h.length)
      ? bars1h
      : (workTf === '15m' && evalBars && evalBars.length ? evalBars : null);
    const readout = RedBarTrend.read(evalBars, {
      ...readCfg,
      asOfTs: nowTs,
      firstRed1h,
      bars1h,
      bars15m,
      bars5m: bars5m && bars5m.length ? bars5m : null,
      barsFib: barsFib && barsFib.length ? barsFib : null,
    });
    if (readout) {
      readout.firstRed1h = firstRed1h;
      readout.firstRedTf = firstRedTf;
      readout.firstRedLabel = firstRedLabel;
      // Mahakaal rule: always use the market's strategy First-Red TF (5m for 6h NSE/BSE; 30m for 24h BTC/ETH)
      // and project that same Red Bar box + 1x/2x/3x/4x height lines onto whichever chart TF is viewed.
      readout.chartFirstRed = firstRed1h || null;
      readout.chartFirstRedLabel = firstRedLabel || (firstRedTf ? firstRedTf.toUpperCase() : tf.toUpperCase());
      readout.pivotBars = bars1h || null;
      readout.pivotCfg = readCfg;
      readout.pivotBarMs = firstRedBarMs;
      if (readout.refs) {
        readout.refs.firstRed1hHigh = firstRed1h ? firstRed1h.high : null;
        readout.refs.firstRed1hLow = firstRed1h ? firstRed1h.low : null;
      }
      // Recompute Course Confluence on the currently selected chart timeframe (5m / 15m / 30m / 1h)
      // so the 200 MA (H/L/C) and SuperTrend (10, 4.1) pills match the visible chart timeframe on BTC / ETH.
      if (['BTC', 'ETH'].includes(instUpperId) && typeof RedBarTrend.computeBtcCourseConfluence === 'function' && bars30 && bars30.length >= 30) {
        const tfConf = RedBarTrend.computeBtcCourseConfluence({
          bars: bars30,
          bars5m: bars5m && bars5m.length ? bars5m : bars30,
          price: bars30[bars30.length - 1].c,
          trend: readout.trend,
          firstRed1h,
          pobReject: readout.pobReject,
          btcAsia0530: readout.btcAsia0530,
          evalTs: nowTs,
          tfLabel: tf,
        });
        if (tfConf) {
          readout.btcConfluence = tfConf;
          if (readout.playbook) readout.playbook.btcConfluence = tfConf;
        }
      }
    }

    const ema = this._emaOverlay(bars30, c.emaFast || 10, c.emaSlow || 30);
    // Agreement uses the working timeframe (15m) like the bot — chart tab only draws lines.
    const emaWork = (evalBars && evalBars.length >= 35)
      ? this._emaOverlay(evalBars, c.emaFast || 10, c.emaSlow || 30)
      : ema;

    let emaAgree = 'n/a';
    if (readout && emaWork.cross !== 'none') {
      const emaBull = emaWork.cross === 'bull_cross' || emaWork.cross === 'stacked_bull';
      const emaBear = emaWork.cross === 'bear_cross' || emaWork.cross === 'stacked_bear';
      if (readout.trend === 'bullish') emaAgree = emaBull ? 'agrees' : emaBear ? 'disagrees' : 'n/a';
      else if (readout.trend === 'bearish') emaAgree = emaBear ? 'agrees' : emaBull ? 'disagrees' : 'n/a';
      else emaAgree = 'neutral_trend';
    }

    const bars1m = raw1m ? this._klinesToBars(raw1m) : null;
    let fibMagnet = null;
    let sessionTell = null;
    try {
      if (typeof FibMagnet !== 'undefined') {
        if (readout?.currentBand) {
          fibMagnet = FibMagnet.evaluate({
            bars: bars30,
            sessionBand: readout.currentBand,
            bars1m,
          });
        }
        sessionTell = FibMagnet.detectSessionTell({
          bars: bars30,
          sessionBand: readout?.currentBand,
          refs: readout?.refs,
          instrumentId: instrument.id,
        });
      }
    } catch (e) {
      console.warn('[RangeEmaUI] FibMagnet/Tell evaluate failed:', e.message || e);
    }

    const action = this._actionPlan(readout, emaAgree, instrument, fibMagnet);
    // Yahoo fallback for MCX INR (e.g. NG) must not keep ₹ / MCX scale labeling.
    const feedCurrency = deskMeta?.currency || instrument.currency || null;
    const feedWarning = deskMeta?.warning || null;
    const feedSource = deskMeta?.feedSource || instrument.feed || null;
    const feedPriceDecimals = deskMeta?.priceDecimals != null
      ? deskMeta.priceDecimals
      : instrument.priceDecimals;

    let ethChartOverlay = null;
    let ethBotEval = null;
    if (instUpperId === 'ETH' && typeof AIRenkoSupertrend !== 'undefined') {
      try {
        const toAiCandles = (arr) => arr.map((b) => ({ time: b.t, open: b.o, high: b.h, low: b.l, close: b.c }));
        const stCur = AIRenkoSupertrend.calculateAIRenkoSupertrend(toAiCandles(bars30), {
          atrLength: 14, baseFactor: 6, brickPct: 0.005, choppyFilterAdx: false,
        });
        const ema200Cur = AIRenkoSupertrend.calcEMA(bars30.map((b) => b.c), 200);
        ethChartOverlay = {
          stLine: stCur.map((x) => x?.supertrend ?? null),
          stTrend: stCur.map((x) => x?.trend ?? 1),
          ema200: ema200Cur,
        };
        const bars4h = tf === '4h' ? bars30 : (rawEth4h ? this._klinesToBars(rawEth4h) : null);
        if (bars4h && bars4h.length >= 205) {
          const st4 = AIRenkoSupertrend.calculateAIRenkoSupertrend(toAiCandles(bars4h), {
            atrLength: 14, baseFactor: 6, brickPct: 0.005, choppyFilterAdx: false,
          });
          const ema4 = AIRenkoSupertrend.calcEMA(bars4h.map((b) => b.c), 200);
          const last4 = st4[st4.length - 1];
          const close4 = bars4h[bars4h.length - 1].c;
          const e200 = ema4[ema4.length - 1];
          ethBotEval = {
            close: close4,
            trend: last4.trend,
            supertrend: last4.supertrend,
            brickSize: last4.brickSize,
            ema200: e200,
            emaOk: last4.trend === 1 ? close4 > e200 : close4 < e200,
          };
        }
      } catch (e) {
        console.warn('[RangeEmaUI] ETH AI Renko overlay failed:', e.message || e);
      }
    }

    const obOn = this._getObSettings().enabled;
    const otherTfBars = {
      ...(tf !== '5m' && bars5m?.length ? { '5m': bars5m } : {}),
      ...(tf !== '15m' && bars15m?.length ? { '15m': bars15m } : {}),
      ...(tf !== '30m' && barsFib?.length ? { '30m': barsFib } : {}),
      ...(tf !== '1h' && firstRedTf === '1h' && bars1h?.length ? { '1h': bars1h } : {}),
    };
    if (obOn) {
      if (!this._mtfObCache) this._mtfObCache = {};
      const mtfKey = `${instUpperId || instrument.symbol}`;
      const cachedMtf = this._mtfObCache[mtfKey];
      const allTfs = ['1m', '5m', '15m', '30m', '1h'].filter((t) => t !== tf && (instrument.timeframes || ['1m', '5m', '15m', '30m', '1h']).includes(t));
      const needFetch = allTfs.filter((t) => !otherTfBars[t] || otherTfBars[t].length < 30);
      if (needFetch.length && (!cachedMtf || Date.now() - cachedMtf.ts > 60000)) {
        const getMtf = (iv, n) => (typeof API.getDeskOHLC === 'function'
          ? API.getDeskOHLC(instrument, iv, n)
          : API.getCryptoOHLC(instrument.symbol, iv, n));
        const fetched = {};
        const resList = await Promise.allSettled(needFetch.map((t) => getMtf(t, 300)));
        needFetch.forEach((t, idx) => {
          if (resList[idx]?.status === 'fulfilled' && Array.isArray(resList[idx].value)) {
            const bArr = this._klinesToBars(resList[idx].value);
            if (bArr.length >= 30) fetched[t] = bArr;
          }
        });
        this._mtfObCache[mtfKey] = { ts: Date.now(), byTf: { ...(cachedMtf?.byTf || {}), ...otherTfBars, ...fetched } };
      }
      const mtfMap = this._mtfObCache[mtfKey]?.byTf || {};
      for (const t of allTfs) {
        if ((!otherTfBars[t] || otherTfBars[t].length < 30) && Array.isArray(mtfMap[t]) && mtfMap[t].length >= 30) {
          otherTfBars[t] = mtfMap[t];
        }
      }
    }

    return {
      symbol: instrument.symbol,
      instrument,
      tf,
      bars: bars30,
      bars1m,
      otherTfBars,
      fibMagnet,
      sessionTell,
      readout,
      ema,
      emaWork,
      emaAgree,
      action,
      ethChartOverlay,
      ethBotEval,
      feedCurrency,
      feedWarning,
      feedSource,
      feedPriceDecimals,
    };
  },

  /** Sagar playbook → plain language + levels (fib mark + 1H first red + session clock + futures R:R). */
  _actionPlan(o, emaAgree, instrument, fibMagnet) {
    const inst = instrument || this.activeInstrument() || {};
    const hint = inst.tradeHint || 'Place the futures order on your exchange / broker';
    if (!o) {
      return { side: 'WAIT', title: 'No data', steps: [], cls: 'wait' };
    }
    const pb = o.playbook || {};
    const red = pb.redSetup || {};
    const clock = pb.clock || {};
    const sweep = pb.sweep || null;
    const emaNote = emaAgree === 'agrees'
      ? ' · EMA agrees'
      : emaAgree === 'disagrees'
        ? ' · EMA disagrees (chart context only — not a Red Bar rule)'
        : '';
    const clockStep = clock.tip ? clock.tip : null;
    const liqStep = pb.liquidityTip && pb.liquidityTip !== clock.tip ? pb.liquidityTip : null;
    const frFib = o.firstRedFibs || red.fibs || null;
    const pivL = o.firstRedLabel || (this.activeInstrument()?.firstRedTf === '30m' ? '30M' : '1H');
    const pobInfo = frFib?.pob || null;
    const midStr = pobInfo
      ? `Mid-zone 44–56: ${this._fmt(pobInfo.low)}–${this._fmt(pobInfo.high)} (mid ${this._fmt(pobInfo.mid)})`
      : (frFib ? `Mid-zone 44–56 (${this._fmt(frFib.f44)}–${this._fmt(frFib.f56)})` : '');
    const xTrapStr = o.isXCandleTrap ? ' ⚠️ First open candle can trap — wait for mid-zone retest or a higher-TF sweep.' : '';
    const pivotStep = o.firstRed1h
      ? (frFib
        ? `${pivL}→M5: mark ${pivL} first opposing HIGH/LOW ${this._fmt(o.firstRed1h.high)} / ${this._fmt(o.firstRed1h.low)} + ${midStr}.${xTrapStr} Shelf retest: sweep H/L → 5m close back through.`
        : `${pivL}→M5: mark ${pivL} first opposing H/L ${this._fmt(o.firstRed1h.high)} / ${this._fmt(o.firstRed1h.low)}, then enter on 5m close-through.`)
      : `Waiting for the first ${pivL} opposing candle — mark HIGH/LOW + mid-zone (44–56), then drop to 5m.`;
    const pdh = o.refs?.priorDayHigh;
    const pdl = o.refs?.priorDayLow;
    const rrStr = o.rr != null ? `1:${o.rr.toFixed(2)}` : '—';
    const stopPctStr = o.stopPct != null ? ` (${o.stopPct.toFixed(2)}%)` : '';
    const tp1Str = o.tp1 != null ? this._fmt(o.tp1) : '—';
    const tp2Str = o.tp2 != null ? this._fmt(o.tp2) : '—';
    const tp3Str = o.tp3 != null ? this._fmt(o.tp3) : '—';
    const oneRPctStr = o.stopPct != null ? ` (+${o.stopPct.toFixed(2)}%)` : '';
    const trade2Live = o.setupKind === 'trade2_confirmed' || o.setupKind === 'trade2_watch';
    const useLadder = !!(o.rrLadder || trade2Live);
    const sagarExitStep = useLadder
      ? `2️⃣ 50% TP at 1:1: ${tp1Str}${oneRPctStr} → move SL to Breakeven · 3️⃣ Trail at 1:2: ${tp2Str} · 4️⃣ Take profit at 1:3: ${tp3Str}.`
      : `2️⃣ 50% TP at 1:1: ${tp1Str}${oneRPctStr} (bank 50% & SL→BE) · 3️⃣ Runner stretch: ${this._fmt(o.bookZone)} / 1:3 ${tp3Str}.`;
    // Don't blank Trade 1 / POB / Setup 3 overlays just because price sits inside mark Fibs.
    if (
      (o.phase === 'first_candle' || o.phase === 'inside_or')
      && o.setupKind !== 'session_sweep'
      && o.setupKind !== 'trade1_departure'
      && o.setupKind !== 'pob_reject'
      && o.setupKind !== 'pob_reject_watch'
      && o.setupKind !== 'setup3_rubber_band'
      && o.setupKind !== 'setup3_primed'
      && o.setupKind !== 'btc_asia_0530_breakout'
      && o.setupKind !== 'afternoon_1245_breakout'
      && o.setupKind !== 'afternoon_1245_reversal'
      && o.setupKind !== 'afternoon_1245_retest'
      && o.setupKind !== 'fib_bounce'
      && o.setupKind !== 'mcx_530_breakout'
      && o.setupKind !== 'mcx_530_retest'
      && o.setupKind !== 'mcx_530_reversal'
      && !trade2Live
    ) {
      const fibHi = o.currentBand?.high ?? o.refs?.orHigh;
      const fibLo = o.currentBand?.low ?? o.refs?.orLow;
      return {
        side: 'WAIT',
        cls: 'wait',
        title: o.phase === 'first_candle' ? 'Do not trade yet (Mark window forming)' : 'Inside mark-window levels (targets only)',
        subtitle: 'Mark-window levels = targets. Shelf retest = sweep the box edge, then wait for a 5m close back through.',
        steps: [
          `Box High / Low: ${this._fmt(fibHi)} / ${this._fmt(fibLo)} — context / targets only.`,
          pivotStep,
          ...(clockStep ? [clockStep] : []),
        ],
        entry: null,
        stop: null,
        exit: null,
        rr: null,
      };
    }

    const biasDir = o.trend === 'bullish' ? 'LONG' : o.trend === 'bearish' ? 'SHORT' : null;
    const isActionable = o.actionState === 'enter' && (biasDir === 'LONG' || biasDir === 'SHORT');
    const stopTag = o.invalidationReason
      || (trade2Live
        ? (biasDir === 'LONG' ? 'shelf / 15m swing low' : 'shelf / 15m swing high')
        : (biasDir === 'LONG' ? 'structure low' : 'structure high'));
    const stopWarn = o.stopStructural === false
      ? ` ⚠️ Stop is a ${stopTag} (not a tight local swing — watch size).`
      : '';

    // 1. ENTER: leave / retest / sweep / mid-zone / afternoon
    if (isActionable) {
      const TC = (typeof window !== 'undefined' && window.TrendRunnerCopy) || null;
      const isPob = o.setupKind === 'pob_reject';
      const publicName = (TC && TC.setupName(o.setupKind)) || o.setupKind || 'Setup';
      const setupLabel = `${publicName} · ${biasDir}`;
      const t2Note = o.setupKind === 'trade2_confirmed'
        ? (biasDir === 'SHORT' ? ' (box high swept → 5m closed below — sells only)' : ' (box low swept → 5m closed above — buys only)')
        : '';
      const pob = o.playbook?.pobReject || o.pobReject;
      const entryPx = isPob && pob?.triggerPrice != null ? pob.triggerPrice : o.price;
      return {
        side: biasDir,
        cls: biasDir === 'LONG' ? 'long' : 'short',
        title: setupLabel,
        subtitle: isPob
          ? `ENTER · ${o.actionReason || 'fill near mid-zone · stop beyond mid top · bank at anchor / 2R'}${emaNote}.`
          : `ENTER · ${o.actionReason || (useLadder ? 'structural stop · 50% @ 1:1 → cost · then 1:2 / 1:3' : 'structural stop · 50% @ 1:1 + runner')}${emaNote}.`,
        steps: [
          isPob
            ? `${hint}: SHORT near mid-zone ${this._fmt(entryPx)} after open-candle reject${pob?.xCandle?.sessionLabel ? ` (${pob.xCandle.sessionLabel})` : ''}.`
            : `${hint}: Enter ${biasDir} near ${this._fmt(o.price)}${t2Note}.`,
          `1️⃣ Stop first (${isPob ? 'mid-zone top / reject wick' : stopTag}): ${this._fmt(o.invalidation)}${stopPctStr}.${stopWarn}`,
          isPob
            ? `2️⃣ Bank at anchor ${this._fmt(o.tp1)} → move stop to cost · 3️⃣ 2R ${this._fmt(o.tp2)} — no overnight hold.`
            : sagarExitStep,
          pivotStep,
          ...(liqStep ? [liqStep] : clockStep ? [clockStep] : []),
        ],
        entry: entryPx,
        stop: o.invalidation,
        tp1: o.tp1,
        tp2: o.tp2,
        tp3: o.tp3,
        exit: o.bookZone,
        rr: o.rr,
        rrLadder: isPob ? true : useLadder,
      };
    }

    // 2. Directional Bias / Watch ONLY (not an entry trigger yet — do not FOMO mid-trend)
    if (biasDir) {
      const magDown = o.playbook?.magnetBelow;
      const magUp = o.playbook?.magnetAbove;
      const TC = (typeof window !== 'undefined' && window.TrendRunnerCopy) || null;
      const magStep = (magDown || magUp)
        ? `Mark-window levels (targets only): ${magDown ? `↓ ${magDown.label} ${this._fmt(magDown.price)}` : ''}${magDown && magUp ? ' · ' : ''}${magUp ? `↑ ${magUp.label} ${this._fmt(magUp.price)}` : ''} — not an ENTER.`
        : null;
      const fmStep = (fibMagnet && (fibMagnet.state === 'PULL_ACTIVE' || fibMagnet.state === 'PULL_WATCH' || fibMagnet.state === 'ENTER'))
        ? `🧲 Fair-value pull: stretched ${fibMagnet.distPct.toFixed(2)}% · destination @ ${this._fmt(fibMagnet.tp)} (target only — wait for a real ENTER).`
        : null;
      const s3 = o.playbook?.setup3 || o.setup3;
      const pr = o.playbook?.pobReject || o.pobReject;
      const s3Step = (o.setupKind === 'setup3_primed' || o.setupKind === 'setup3_rubber_band') && s3
        ? `Stretch snapback guide: ${s3.detachedCount || '≥4'}× 30m bars off the short average · barricade ${this._fmt(s3.barricade)} · mean target ${this._fmt(s3.targetPrice || s3.ema5)} · SL wick ${this._fmt(s3.stopLoss)} — chart only (not Telegram ENTER).`
        : null;
      const pobStep = o.setupKind === 'pob_reject_watch' && pr
        ? `Watching mid-zone: ${pr.label || 'open candle → retest 44–56 → SHORT reject'} · zone ${this._fmt(pr.pobLo)}–${this._fmt(pr.pobHi)} · fill near mid · stop beyond mid top.`
        : null;
      const watchTitle = (TC && TC.setupName(o.setupKind) && o.setupKind && o.setupKind !== 'trend_bias' && o.setupKind !== 'wait' && o.setupKind !== 'fib_pullback' && o.setupKind !== 'pivot_reversal')
        ? `${TC.setupName(o.setupKind)}${biasDir ? ` · ${biasDir}` : ''}`
        : o.setupKind === 'fib_pullback'
          ? `Bias: ${biasDir} · Near mark-window levels (targets) — not ENTER`
          : o.setupKind === 'pivot_reversal'
            ? `Bias conflict · crossed box vs Fibs (stay flat)`
            : `Bias: ${biasDir} · Waiting leave / retest / sweep / mid-zone`;
      const watchExit = useLadder
        ? `If shelf retest prints — 1️⃣ Stop (${stopTag}): ${this._fmt(o.invalidation)}${stopPctStr} · 2️⃣ 50% @ 1:1 ${tp1Str} → stop to cost · 3️⃣ Trail 1:2 ${tp2Str} · 4️⃣ TP 1:3 ${tp3Str}.${stopWarn}`
        : `If ENTER prints — leave / retest / sweep / mid-zone · 1️⃣ Stop (${stopTag}): ${this._fmt(o.invalidation)}${stopPctStr} · 2️⃣ book plan.${stopWarn}`;
      return {
        side: 'WATCH',
        cls: 'wait',
        title: watchTitle,
        subtitle: `${o.actionReason || 'Bias only — Telegram when ENTER is ready'}${emaNote}.`,
        steps: [
          `WATCH ≠ signal. Bias is ${biasDir}. ENTER needs leave, shelf retest, sweep, or mid-zone reject.`,
          ...(pobStep ? [pobStep] : []),
          ...(magStep ? [magStep] : []),
          ...(fmStep ? [fmStep] : []),
          ...(s3Step ? [s3Step] : []),
          watchExit,
          pivotStep,
          ...(liqStep ? [liqStep] : clockStep ? [clockStep] : []),
        ],
        tp1: o.tp1,
        tp2: o.tp2,
        tp3: o.tp3,
        entry: o.price,
        stop: o.invalidation,
        exit: o.bookZone,
        rr: o.rr,
        rrLadder: useLadder,
      };
    }

    // 3. Fair-value pull context (destination tell ONLY — not an ENTER)
    if (fibMagnet && (fibMagnet.state === 'PULL_ACTIVE' || fibMagnet.state === 'PULL_WATCH' || fibMagnet.state === 'ENTER')) {
      const isPullActive = fibMagnet.state === 'PULL_ACTIVE' || fibMagnet.state === 'ENTER';
      return {
        side: 'WATCH',
        isFibMagnet: true,
        magnetState: fibMagnet.state,
        cls: 'wait',
        title: `Context · Fair-value pull (${fibMagnet.side})`,
        subtitle: `Price is stretched ${fibMagnet.distPct.toFixed(2)}% outside mark box · Destination: ${this._fmt(fibMagnet.tp)} · ${isPullActive ? '1m rebound observed' : 'Awaiting lower-timeframe stabilization'}`,
        steps: [
          `🧲 Fair-value pull: In long BTC samples, most sessions revisit the mark box after a ≥0.5% stretch.`,
          `🎯 Destination: box edge @ ${this._fmt(fibMagnet.tp)} (optional mid @ ${this._fmt(fibMagnet.tpAlt || fibMagnet.tp)}). Context only.`,
          `⚠️ Not an ENTER. Telegram and execution wait for leave / retest / sweep / mid-zone reject.`,
          pivotStep,
        ].filter(Boolean),
        entry: null,
        stop: null,
        tp1: fibMagnet.tp,
        tp2: fibMagnet.tpAlt || fibMagnet.tp,
        tp3: null,
        exit: fibMagnet.tp,
        rr: null,
        actionReason: 'Fair-value destination (context only — wait for a real ENTER)',
      };
    }

    return {
      side: 'WAIT',
      cls: 'wait',
      title: 'No clear bias · Stay flat',
      subtitle: 'Waiting for leave, shelf retest, sweep, or mid-zone reject.',
      steps: [
        'ENTER paths: breakout leave · shelf retest · liquidity sweep · mid-zone reject · afternoon window. Stretch snapback = chart guide. Size from the stop.',
        pivotStep,
        `Prior-day H/L: ${this._fmt(pdh)} / ${this._fmt(pdl)}.`,
        ...(clockStep ? [clockStep] : []),
      ],
      entry: null,
      stop: null,
      exit: null,
      rr: null,
    };
  },

  _fmt(n, d) {
    if (n == null || Number.isNaN(n)) return '—';
    const decimals = d != null ? d : (this.activeInstrument()?.priceDecimals ?? 2);
    return Number(n).toLocaleString(undefined, {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    });
  },

  _pct(from, to) {
    if (from == null || to == null || !from) return '';
    const p = ((to - from) / from) * 100;
    return `${p >= 0 ? '+' : ''}${p.toFixed(2)}%`;
  },

  _flat(n, len) {
    return new Array(len).fill(n);
  },

  destroyChart() {
    if (this._axisCleanup) {
      try { this._axisCleanup(); } catch (_) {}
      this._axisCleanup = null;
    }
    if (this._chartRo) {
      try { this._chartRo.disconnect(); } catch (_) {}
      this._chartRo = null;
    }
    if (this._chart) {
      try {
        this._chart.destroy();
      } catch (_) {}
      this._chart = null;
    }
  },

  _loadViewport(viewKey) {
    if (this._savedViewports[viewKey]) return this._savedViewports[viewKey];
    try {
      const raw = localStorage.getItem('trendrunner_rb_viewports_v1');
      if (raw) {
        const map = JSON.parse(raw);
        if (map && map[viewKey]) {
          this._savedViewports[viewKey] = map[viewKey];
          return map[viewKey];
        }
      }
    } catch (_) {}
    return null;
  },

  _saveViewport(viewKey, vp) {
    if (!viewKey || !vp) return;
    this._savedViewports[viewKey] = vp;
    try {
      const raw = localStorage.getItem('trendrunner_rb_viewports_v1');
      const map = raw ? JSON.parse(raw) : {};
      map[viewKey] = vp;
      localStorage.setItem('trendrunner_rb_viewports_v1', JSON.stringify(map));
    } catch (_) {}
  },

  _clearViewport(viewKey) {
    if (!viewKey) return;
    delete this._savedViewports[viewKey];
    try {
      const raw = localStorage.getItem('trendrunner_rb_viewports_v1');
      if (raw) {
        const map = JSON.parse(raw);
        delete map[viewKey];
        localStorage.setItem('trendrunner_rb_viewports_v1', JSON.stringify(map));
      }
    } catch (_) {}
  },

  _syncJumpLatestBtn(chart) {
    const btn = document.getElementById('rbJumpLatest');
    if (!btn) return;
    if (!chart || !chart.$rbBars?.length) {
      btn.style.display = 'none';
      return;
    }
    const n = chart.$rbBars.length;
    const xScale = chart.scales?.x;
    const atRightEdge = xScale && Number.isFinite(xScale.max)
      ? xScale.max >= (n - 1 - 1.5)
      : true;
    const isBehind = !atRightEdge || (this.state.chartPanOffset || 0) > 0;
    btn.style.display = isBehind ? 'inline-flex' : 'none';
  },

  _captureViewport(chart) {
    if (!chart || !chart.$rbViewKey || !chart.$rbBars?.length) return;
    const xScale = chart.scales?.x;
    const yScale = chart.scales?.y;
    if (!xScale || !Number.isFinite(xScale.min) || !Number.isFinite(xScale.max)) return;
    const bars = chart.$rbBars;
    const times = chart.$rbTimes || [];
    const n = bars.length;
    const xMin = xScale.min;
    const xMax = xScale.max;
    const xSpan = Math.max(6, xMax - xMin);
    const rightPad = Math.max(0, xMax - (n - 1));
    const atRightEdge = xMax >= (n - 1 - 1.5);
    const sIdx = Math.max(0, Math.min(n - 1, Math.round(xMin)));
    const startTs = times[sIdx] ?? null;
    const manualY = Boolean(chart.$rbManualY);
    this._saveViewport(chart.$rbViewKey, {
      xMin,
      xMax,
      xSpan,
      rightPad,
      atRightEdge,
      startTs,
      manualY,
      yMin: manualY && yScale && Number.isFinite(yScale.min) ? yScale.min : null,
      yMax: manualY && yScale && Number.isFinite(yScale.max) ? yScale.max : null,
      userZoomed: Boolean(chart.$rbUserZoomed || manualY || !atRightEdge),
      savedAt: Date.now(),
    });
    this._syncJumpLatestBtn(chart);
  },

  _defaultTodayWindow(bars, times, inst, compact, wantSpan) {
    const n = bars.length;
    if (!n) return { xMin: 0, xMax: 0 };
    const rightPad = compact ? 2 : 3;
    const leadIn = compact ? 4 : 8;
    const minSpan = compact ? 18 : 28;
    const maxSpan = wantSpan || (compact ? 56 : 120);
    const dayMode = inst?.dayMode || 'utc';
    const tz = dayMode === 'ist' ? 'Asia/Kolkata' : dayMode === 'ny' ? 'America/New_York' : 'UTC';
    const dayOf = (ts) => {
      try {
        return new Date(ts).toLocaleDateString('en-CA', { timeZone: tz });
      } catch (_) {
        return new Date(ts).toISOString().slice(0, 10);
      }
    };
    const latestDay = dayOf(times[n - 1]);
    let todayStartIdx = n - 1;
    for (let i = n - 1; i >= 0; i--) {
      if (dayOf(times[i]) === latestDay) todayStartIdx = i;
      else break;
    }
    const xMax = (n - 1) + rightPad;
    let xMin = Math.max(0, todayStartIdx - leadIn, xMax - maxSpan);
    if ((xMax - xMin) < minSpan) {
      xMin = Math.max(0, Math.round(xMax - minSpan));
    }
    return { xMin, xMax };
  },

  _calcVisibleYBounds(bars, idx0, idx1, rawNearLevels, compact) {
    const sIdx = Math.max(0, Math.min(bars.length - 1, Math.floor(idx0)));
    const eIdx = Math.max(sIdx, Math.min(bars.length - 1, Math.ceil(idx1)));
    const visBars = bars.slice(sIdx, eIdx + 1);
    const barHi = Math.max(...visBars.map((b) => b.h));
    const barLo = Math.min(...visBars.map((b) => b.l));
    const refPx = visBars[visBars.length - 1]?.c || bars[bars.length - 1]?.c || 1;
    const visSpan = Math.max(barHi - barLo, refPx * 0.002);
    const reach = Math.max(visSpan * (compact ? 0.9 : 1.15), refPx * (compact ? 0.006 : 0.01));
    const nearLevels = (rawNearLevels || []).filter((v) => v >= barLo - reach && v <= barHi + reach);
    const yHi = Math.max(barHi, ...nearLevels);
    const yLo = Math.min(barLo, ...nearLevels);
    const pad = Math.max((yHi - yLo) * 0.08, refPx * 0.0005);
    return { min: yLo - pad, max: yHi + pad };
  },

  _fitYForWindow(chart) {
    if (!chart || chart.$rbManualY || !chart.$rbBars?.length) return;
    const xScale = chart.scales?.x;
    const yScale = chart.scales?.y;
    if (!xScale || !yScale) return;
    const b = this._calcVisibleYBounds(
      chart.$rbBars,
      xScale.min,
      xScale.max,
      chart.$rbNearLevels || [],
      !!chart.$rbCompact,
    );
    yScale.options.min = b.min;
    yScale.options.max = b.max;
  },

  _bindCanvasAxisInteractions(canvas, chart) {
    if (!canvas || !chart) return;
    if (this._axisCleanup) {
      try { this._axisCleanup(); } catch (_) {}
      this._axisCleanup = null;
    }
    const self = this;
    const getPt = (ev) => {
      const rect = canvas.getBoundingClientRect();
      const t = ev.touches?.[0] || ev.changedTouches?.[0] || ev;
      return { x: t.clientX - rect.left, y: t.clientY - rect.top };
    };
    const hitZone = (pt) => {
      const area = chart.chartArea;
      if (!area) return null;
      if (pt.x >= area.right - 4 && pt.y >= area.top && pt.y <= area.bottom) return 'y';
      if (pt.y >= area.bottom - 4 && pt.x >= area.left && pt.x <= area.right) return 'x';
      if (pt.x >= area.left && pt.x <= area.right && pt.y >= area.top && pt.y <= area.bottom) return 'plot';
      return null;
    };

    let dragMode = null;
    let startX = 0;
    let startY = 0;
    let startYMin = 0;
    let startYMax = 0;
    let startXMin = 0;
    let startXMax = 0;

    const onDown = (ev) => {
      if (ev.button != null && ev.button !== 0) return;
      const pt = getPt(ev);
      const zone = hitZone(pt);
      if (zone === 'y') {
        const yScale = chart.scales?.y;
        if (!yScale) return;
        ev.stopPropagation();
        if (ev.cancelable) ev.preventDefault();
        dragMode = 'y';
        startY = pt.y;
        startYMin = Number.isFinite(yScale.options.min) ? yScale.options.min : yScale.min;
        startYMax = Number.isFinite(yScale.options.max) ? yScale.options.max : yScale.max;
        chart.$rbUserZoomed = true;
        chart.$rbManualY = true;
        if (chart.options?.plugins?.zoom?.pan) chart.options.plugins.zoom.pan.mode = 'xy';
        canvas.style.cursor = 'ns-resize';
      } else if (zone === 'x') {
        const xScale = chart.scales?.x;
        const n = chart.$rbBars?.length || 1;
        if (!xScale) return;
        ev.stopPropagation();
        if (ev.cancelable) ev.preventDefault();
        dragMode = 'x';
        startX = pt.x;
        startXMin = Number.isFinite(xScale.min) ? xScale.min : 0;
        startXMax = Number.isFinite(xScale.max) ? xScale.max : (n - 1);
        chart.$rbUserZoomed = true;
        canvas.style.cursor = 'ew-resize';
      } else if (zone === 'plot' && !ev.shiftKey) {
        canvas.style.cursor = 'grabbing';
      }
    };

    const onMove = (ev) => {
      const pt = getPt(ev);
      if (!dragMode) {
        if (ev.target === canvas) {
          const z = hitZone(pt);
          canvas.style.cursor = z === 'y' ? 'ns-resize' : z === 'x' ? 'ew-resize' : z === 'plot' ? 'grab' : '';
        }
        return;
      }
      if (dragMode === 'y') {
        const yScale = chart.scales?.y;
        if (!yScale) return;
        if (ev.cancelable) ev.preventDefault();
        const dy = pt.y - startY;
        // Drag UP -> zoom IN (expand candles vertically); drag DOWN -> compress vertically
        const factor = Math.exp(dy * 0.006);
        const mid = (startYMin + startYMax) / 2;
        const minHalf = Math.max(Math.abs(mid) * 0.0005, 1e-4);
        const half = Math.max(((startYMax - startYMin) / 2) * factor, minHalf);
        yScale.options.min = mid - half;
        yScale.options.max = mid + half;
        try { chart.update('none'); } catch (_) {}
      } else if (dragMode === 'x') {
        const xScale = chart.scales?.x;
        const n = chart.$rbBars?.length || 1;
        if (!xScale) return;
        if (ev.cancelable) ev.preventDefault();
        const dx = pt.x - startX;
        // Drag RIGHT -> zoom IN (wider bars); drag LEFT -> zoom OUT (more history)
        const factor = Math.exp(-dx * 0.005);
        const maxTotal = Math.max(1, (n - 1) + (chart.$rbRightSpacers || 0));
        const span = Math.max(8, startXMax - startXMin);
        const newSpan = Math.max(8, Math.min(maxTotal, span * factor));
        const anchorFrac = startXMax >= (n - 2) ? 1 : 0.5;
        const anchor = startXMin + span * anchorFrac;
        let nextMin = anchor - newSpan * anchorFrac;
        let nextMax = anchor + newSpan * (1 - anchorFrac);
        if (nextMax > maxTotal) {
          nextMax = maxTotal;
          nextMin = Math.max(0, maxTotal - newSpan);
        }
        if (nextMin < 0) {
          nextMin = 0;
          nextMax = Math.min(maxTotal, newSpan);
        }
        xScale.options.min = Math.round(nextMin);
        xScale.options.max = Math.round(nextMax);
        self._fitYForWindow(chart);
        try { chart.update('none'); } catch (_) {}
      }
    };

    const onUp = () => {
      if (dragMode) {
        dragMode = null;
        canvas.style.cursor = '';
        self._captureViewport(chart);
      } else if (canvas.style.cursor === 'grabbing') {
        canvas.style.cursor = 'grab';
      }
    };

    const onDblClick = (ev) => {
      const zone = hitZone(getPt(ev));
      if (zone === 'y') {
        ev.stopPropagation();
        chart.$rbManualY = false;
        if (chart.options?.plugins?.zoom?.pan) chart.options.plugins.zoom.pan.mode = 'x';
        self._fitYForWindow(chart);
        try { chart.update('none'); } catch (_) {}
        self._captureViewport(chart);
      } else if (zone === 'x') {
        ev.stopPropagation();
        document.getElementById('rbZoomReset')?.click();
      }
    };

    canvas.addEventListener('mousedown', onDown, { capture: true });
    canvas.addEventListener('touchstart', onDown, { capture: true, passive: false });
    window.addEventListener('mousemove', onMove);
    window.addEventListener('touchmove', onMove, { passive: false });
    window.addEventListener('mouseup', onUp);
    window.addEventListener('touchend', onUp);
    canvas.addEventListener('dblclick', onDblClick, { capture: true });

    this._axisCleanup = () => {
      canvas.removeEventListener('mousedown', onDown, { capture: true });
      canvas.removeEventListener('touchstart', onDown, { capture: true });
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('touchmove', onMove);
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('touchend', onUp);
      canvas.removeEventListener('dblclick', onDblClick, { capture: true });
      canvas.style.cursor = '';
    };
  },

  async _refreshNiftyOptionCard() {
    const el = document.getElementById('rbNiftyOptCard');
    if (!el) return;
    const inst = this.activeInstrument?.() || {};
    const instId = String(inst.id || '').toUpperCase();
    if (instId === 'BANKNIFTY' || instId === 'SENSEX') {
      el.innerHTML = `<div style="font-size:11.5px;color:#cbd5e1;">🇮🇳 <strong>${instId} Options Desk Preview</strong> · ${inst.dhanOptSegment || (instId === 'SENSEX' ? 'BSE_FNO' : 'NSE_FNO')} · Lot ${inst.lotSize || (instId === 'SENSEX' ? 20 : 30)} · Strike Step ${inst.strikeStep || 100} · <span style="color:#94a3b8;">Chart &amp; alerts active (live auto-execution is NIFTY-only).</span></div>`;
      return;
    }
    let botBase = '';
    try { botBase = localStorage.getItem('trade_bot_url') || ''; } catch (_) {}
    if (!botBase && typeof CONFIG !== 'undefined') {
      botBase = CONFIG.market?.proxyBaseUrl || CONFIG.trade?.botBaseUrl || '';
    }
    botBase = String(botBase || '').replace(/\/$/, '');
    if (!botBase) {
      el.innerHTML = '<div style="font-size:11.5px;color:#94a3b8;">Dhan Options Status: Configure Oracle Bot URL in Settings to inspect live expiry, strike, spread &amp; 1m telemetry.</div>';
      return;
    }
    if (!this._niftyOptStatus || (Date.now() - this._niftyOptFetchedAt > 15_000)) {
      try {
        const res = await fetch(`${botBase}/api/dhan/nifty-option-status`, { cache: 'no-store' });
        if (res.ok) {
          this._niftyOptStatus = await res.json();
          this._niftyOptFetchedAt = Date.now();
        }
      } catch (_) {}
    }
    const targetEl = document.getElementById('rbNiftyOptCard');
    if (!targetEl) return;
    const st = this._niftyOptStatus;
    if (!st || !st.ok) {
      targetEl.innerHTML = '<div style="font-size:11.5px;color:#94a3b8;">Dhan Options Engine: Model B (50% @ 1:1 → BE +0.50 → Option 15m Open / Median) · Telemetry endpoint offline or unreachable.</div>';
      return;
    }
    const modeTag = st.autoTrade
      ? '<span style="color:#4ade80;font-weight:700;">DHAN AUTO ON</span>'
      : '<span style="color:#fbbf24;font-weight:700;">MANUAL MODE (DHAN_AUTO_TRADE=false)</span>';
    const pick = st.optionPick;
    const ceTxt = pick?.ce ? `${pick.ce.symbolHint} · LTP ₹${pick.ce.ltp}${pick.ce.hasLiveBook ? ` (Spread ${(pick.ce.ask - pick.ce.bid).toFixed(2)})` : ''}` : '—';
    const peTxt = pick?.pe ? `${pick.pe.symbolHint} · LTP ₹${pick.pe.ltp}${pick.pe.hasLiveBook ? ` (Spread ${(pick.pe.ask - pick.pe.bid).toFixed(2)})` : ''}` : '—';
    const tel = st.latestTelemetry;
    const telTxt = tel
      ? `${tel.status || '—'} · ${tel.symbol || ''} (${tel.tsIst ? String(tel.tsIst).slice(11, 16) : ''} IST)${tel.entryPrice ? ` · Bracket Ask ₹${tel.entryPrice} / SL ₹${tel.stopLossPrice} / 1:1 ₹${tel.tp1Banker} / 15m Tgt ₹${tel.tpTarget}` : tel.reason ? ` — ${tel.reason}` : ''}`
      : 'No 1m option evaluations logged today yet (waits for index trigger).';
    targetEl.innerHTML = `
      <div style="display:flex;flex-wrap:wrap;justify-content:space-between;gap:6px;margin-bottom:6px;font-size:11.5px;">
        <span>🇮🇳 <strong>NIFTY Options Engine</strong> · ${modeTag}</span>
        <span style="color:#94a3b8;">Model ${st.exitModel} (${st.lots} lots / ${st.qty} qty) · Delta fallback ${st.delta}</span>
      </div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:6px;font-size:11.5px;color:#cbd5e1;margin-bottom:6px;">
        <div style="background:rgba(34,197,94,0.08);border:1px solid rgba(34,197,94,0.22);border-radius:6px;padding:5px 8px;">📞 <strong>ATM CE:</strong> ${ceTxt}</div>
        <div style="background:rgba(239,68,68,0.08);border:1px solid rgba(239,68,68,0.22);border-radius:6px;padding:5px 8px;">📉 <strong>ATM PE:</strong> ${peTxt}</div>
      </div>
      <div style="font-size:11px;color:#94a3b8;"><strong>Last 1m Gate Telemetry:</strong> ${String(telTxt).replace(/[<>&]/g, '')}</div>
    `;
  },

  _tabsHtml(inst) {
    const loading = !!this.state.loading;
    const instBtns = this.instruments().map((x) => {
      const active = x.id === inst.id;
      const cls = `rb-inst-btn${active ? ' active' : ''}${active && loading ? ' is-loading' : ''}`;
      return `<button type="button" class="${cls}" data-rb-inst="${x.id}" title="${x.tradeHint || x.label}"${loading && active ? ' aria-busy="true"' : ''}>${x.label}${active && loading ? ' …' : ''}</button>`;
    }).join('');
    const alertsOn = this.state.alertsOn !== false;
    const alertBtn = `<button type="button" class="rb-inst-btn rb-alert-btn${alertsOn ? ' active' : ''}" id="rbAlertsToggle" title="Telegram + banner when desk ENTER is ready. Worker keeps scanning when this tab is closed." aria-pressed="${alertsOn ? 'true' : 'false'}">${alertsOn ? 'Alerts ON' : 'Alerts OFF'}</button>`;
    return instBtns + alertBtn;
  },

  render() {
    const host = document.getElementById('rangeEmaDesk');
    if (!host) return;
    const c = this.cfg();
    if (!c.enabled) {
      host.hidden = true;
      return;
    }
    host.hidden = false;
    if (this._chart) this._captureViewport(this._chart);
    this.destroyChart();

    const inst = this.activeInstrument() || { label: 'BTC', id: 'BTC' };
    const tf = this.activeTf();
    const tabs = this._tabsHtml(inst);
    const when = this.state.updatedAt
      ? new Date(this.state.updatedAt).toLocaleTimeString()
      : '—';
    const row = (this.state.rows || [])[0];
    // Must match instrument AND timeframe — 02:30 fibs are per-candle on that TF
    const rowMatches = row
      && (row.instrument?.id === inst.id || row.symbol === inst.symbol)
      && row.tf === tf;
    const focus = document.querySelector('.topbar-focus-label');
    if (focus) {
      focus.textContent = this.state.loading
        ? `Loading ${inst.label}…`
        : `${inst.label} · Desk · ${tf}`;
    }

    // Hard error with nothing to show
    if (this.state.error && !rowMatches && !this.state.loading) {
      host.innerHTML = `
        <div class="section-heading">
          <h1>TrendRunner Desk</h1>
        </div>
        <div class="rb-inst-tabs" role="tablist" aria-label="Instrument">${tabs}</div>
        <div class="range-desk-error">${this.state.error}</div>
      `;
      this._bindChartControls();
      return;
    }

    // Switching instruments / first load — keep tabs, show spinner (never paint wrong symbol)
    if (this.state.loading && !rowMatches) {
      host.innerHTML = `
        <div class="section-heading">
          <h1>TrendRunner Desk</h1>
          <p class="section-sub">Loading <strong>${inst.label}</strong> on ${tf}…</p>
        </div>
        <div class="rb-inst-tabs" role="tablist" aria-label="Instrument">${tabs}</div>
        <div class="rb-loading" role="status">
          <div class="rb-loading-spin" aria-hidden="true"></div>
          <p>Fetching ${inst.label} candles…</p>
        </div>
      `;
      this._bindChartControls();
      return;
    }

    if (!row) {
      host.innerHTML = `
        <div class="rb-inst-tabs" role="tablist" aria-label="Instrument">${tabs}</div>
        <div class="range-desk-error">Loading ${inst.label} chart…</div>
      `;
      this._bindChartControls();
      return;
    }

    host.innerHTML = `
      <div class="section-heading">
        <h1>TrendRunner Desk</h1>
        <p class="section-sub">
          ${inst.label} on <strong>${tf}</strong>: session leave · shelf retest · liquidity sweep · mid-zone reject · afternoon window. Stretch snapback = chart guide. Size from the stop.
          <span class="range-desk-meta">${inst.tradeHint || ''} · Updated ${when}${this.state.loading ? ' · refreshing…' : ''}</span>
        </p>
      </div>
      <div class="rb-inst-tabs" role="tablist" aria-label="Instrument">${tabs}</div>
      ${this._deskHtml(row, c)}
    `;

    this._bindChartControls();
    if (inst && ['NIFTY', 'BANKNIFTY', 'SENSEX'].includes(String(inst.id || '').toUpperCase())) {
      this._refreshNiftyOptionCard();
    }
    if (!row.error) requestAnimationFrame(() => this._paintChart(row, c));
  },

  _bindChartControls() {
    document.getElementById('rbAlertsToggle')?.addEventListener('click', () => {
      this._toggleAlerts();
    });
    document.getElementById('rbPlaceTwoLeg')?.addEventListener('click', () => {
      this._placeTwoLegFromSnapshot();
    });
    document.getElementById('rbCheckBinance')?.addEventListener('click', () => {
      this._refreshFuturesPositions();
    });
    document.getElementById('rbOpenGuide')?.addEventListener('click', () => {
      document.getElementById('rbGuideModal')?.classList.add('open');
      document.body.classList.add('modal-open');
    });
    document.getElementById('rbOpenObSettings')?.addEventListener('click', () => {
      const ob = this._getObSettings();
      const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
      const setChk = (id, v) => { const el = document.getElementById(id); if (el) el.checked = !!v; };
      setChk('obEnable', ob.enabled);
      setVal('obStrength', ob.strength);
      setVal('obOriginBars', ob.originBars);
      setVal('obAtrPeriod', ob.atrPeriod);
      setVal('obMinBodyAtr', ob.minBodyAtr);
      setChk('obStrictSweep', ob.strictSweep);
      setVal('obSweepWindow', ob.sweepWindow);
      setVal('obMinQuality', ob.minQuality);
      setVal('obMaxHistorical', ob.maxHistorical);
      setVal('obMaxFresh', ob.maxFreshPerDir);
      setChk('obShowMitigated', ob.showMitigated);
      document.getElementById('rbObModal')?.classList.add('open');
      document.body.classList.add('modal-open');
    });
    document.getElementById('closeObModal')?.addEventListener('click', () => {
      document.getElementById('rbObModal')?.classList.remove('open');
      document.body.classList.remove('modal-open');
    });
    document.getElementById('rbObModal')?.addEventListener('click', (e) => {
      if (e.target.id === 'rbObModal') {
        document.getElementById('rbObModal')?.classList.remove('open');
        document.body.classList.remove('modal-open');
      }
    });
    document.getElementById('obResetDefaults')?.addEventListener('click', () => {
      const d = this._defaultObSettings();
      this._saveObSettings(d);
      document.getElementById('rbOpenObSettings')?.click();
      this.render();
    });
    document.getElementById('obSaveBtn')?.addEventListener('click', () => {
      const num = (id, fb) => { const v = Number(document.getElementById(id)?.value); return Number.isFinite(v) ? v : fb; };
      const chk = (id) => !!document.getElementById(id)?.checked;
      const d = this._defaultObSettings();
      this._saveObSettings({
        enabled: chk('obEnable'),
        strength: Math.max(2, Math.min(20, Math.round(num('obStrength', d.strength)))),
        originBars: Math.max(2, Math.min(50, Math.round(num('obOriginBars', d.originBars)))),
        atrPeriod: Math.max(5, Math.min(50, Math.round(num('obAtrPeriod', d.atrPeriod)))),
        minBodyAtr: Math.max(0.1, Math.min(5, num('obMinBodyAtr', d.minBodyAtr))),
        strictSweep: chk('obStrictSweep'),
        sweepWindow: Math.max(5, Math.min(100, Math.round(num('obSweepWindow', d.sweepWindow)))),
        minQuality: Math.max(0, Math.min(100, Math.round(num('obMinQuality', d.minQuality)))),
        maxHistorical: Math.max(10, Math.min(500, Math.round(num('obMaxHistorical', d.maxHistorical)))),
        maxFreshPerDir: Math.max(1, Math.min(10, Math.round(num('obMaxFresh', d.maxFreshPerDir)))),
        showMitigated: chk('obShowMitigated'),
      });
      document.getElementById('rbObModal')?.classList.remove('open');
      document.body.classList.remove('modal-open');
      this.render();
    });
    document.getElementById('closeGuideModal')?.addEventListener('click', () => {
      document.getElementById('rbGuideModal')?.classList.remove('open');
      document.body.classList.remove('modal-open');
    });
    document.getElementById('rbGuideModal')?.addEventListener('click', (e) => {
      if (e.target.id === 'rbGuideModal') {
        document.getElementById('rbGuideModal')?.classList.remove('open');
        document.body.classList.remove('modal-open');
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && document.getElementById('rbGuideModal')?.classList.contains('open')) {
        document.getElementById('rbGuideModal')?.classList.remove('open');
        document.body.classList.remove('modal-open');
      }
    });
    document.querySelectorAll('[data-rb-inst]').forEach((btn) => {
      btn.addEventListener('click', () => this.setInstrument(btn.getAttribute('data-rb-inst')));
    });
    document.querySelectorAll('[data-rb-chart-mode]').forEach((btn) => {
      btn.addEventListener('click', () => this.setChartMode(btn.getAttribute('data-rb-chart-mode')));
    });
    document.querySelectorAll('[data-rb-tf]').forEach((btn) => {
      btn.addEventListener('click', () => this.setTf(btn.getAttribute('data-rb-tf')));
    });
    const doZoom = (factor) => {
      if (!this._chart) return;
      this._chart.$rbUserZoomed = true;
      try {
        this._chart.zoom?.(factor);
        this._fitYForWindow(this._chart);
        this._chart.update?.('none');
        this._captureViewport(this._chart);
      } catch (_) {}
    };
    document.getElementById('rbZoomIn')?.addEventListener('click', () => doZoom(1.35));
    document.getElementById('rbZoomOut')?.addEventListener('click', () => doZoom(0.75));
    const resetChartFit = () => {
      this.state.chartPanOffset = 0;
      this._forceResetZoom = true;
      const ch = this._chart;
      if (ch) {
        if (ch.$rbViewKey) this._clearViewport(ch.$rbViewKey);
        ch.$rbUserZoomed = false;
        ch.$rbManualY = false;
        if (ch.scales?.y) {
          delete ch.scales.y.options.min;
          delete ch.scales.y.options.max;
        }
        try { ch.resetZoom?.(); } catch (_) {}
      }
      const row = (this.state.rows || [])[0];
      if (row && !row.error) this._paintChart(row, this.cfg());
    };
    document.getElementById('rbZoomReset')?.addEventListener('click', resetChartFit);
    document.getElementById('rbFloatReset')?.addEventListener('click', resetChartFit);
    document.getElementById('rbJumpLatest')?.addEventListener('click', () => {
      const ch = this._chart;
      const row = (this.state.rows || [])[0];
      if (this.state.chartPanOffset > 0) {
        this.state.chartPanOffset = 0;
        if (ch?.$rbViewKey) this._clearViewport(ch.$rbViewKey);
        if (row && !row.error) this._paintChart(row, this.cfg());
        return;
      }
      if (!ch || !ch.$rbBars?.length) { resetChartFit(); return; }
      const n = ch.$rbBars.length;
      const xScale = ch.scales?.x;
      const rPad = ch.$rbCompact ? 2 : 3;
      const curSpan = xScale && Number.isFinite(xScale.min) && Number.isFinite(xScale.max)
        ? Math.max(12, xScale.max - xScale.min)
        : (ch.$rbCompact ? 56 : 100);
      const nextMax = Math.min(n - 1 + (ch.$rbRightSpacers || rPad), n - 1 + rPad);
      const nextMin = Math.max(0, Math.round(nextMax - curSpan));
      if (xScale) {
        xScale.options.min = nextMin;
        xScale.options.max = Math.round(nextMax);
        ch.$rbUserZoomed = false;
        this._fitYForWindow(ch);
        try { ch.update('none'); } catch (_) {}
        this._captureViewport(ch);
      }
    });

    const panPrice = (dir) => {
      const ch = this._chart;
      if (!ch) return;
      const yScale = ch.scales?.y;
      if (!yScale) return;
      ch.$rbUserZoomed = true;
      ch.$rbManualY = true;
      if (ch.options?.plugins?.zoom?.pan) ch.options.plugins.zoom.pan.mode = 'xy';
      const span = (yScale.max - yScale.min);
      const delta = span * 0.15 * dir;
      // dir = +1 means shift view UP (increase min & max), dir = -1 means shift DOWN
      yScale.options.min = (yScale.min ?? yScale.start) + delta;
      yScale.options.max = (yScale.max ?? yScale.end) + delta;
      try { ch.update('none'); } catch (_) {}
      this._captureViewport(ch);
    };
    document.getElementById('rbFloatPanUp')?.addEventListener('click', () => panPrice(1));
    document.getElementById('rbFloatPanDown')?.addEventListener('click', () => panPrice(-1));
    document.getElementById('rbPanUp')?.addEventListener('click', () => panPrice(1));
    document.getElementById('rbPanDown')?.addEventListener('click', () => panPrice(-1));
    document.getElementById('rbFloatZoomIn')?.addEventListener('click', () => doZoom(1.35));
    document.getElementById('rbFloatZoomOut')?.addEventListener('click', () => doZoom(0.75));
    const panBy = (dir) => {
      const ch = this._chart;
      let panned = false;
      if (ch && typeof ch.pan === 'function') {
        const xScale = ch.scales?.x;
        if (xScale) {
          try {
            const prevMin = xScale.min;
            ch.pan({ x: dir * 80 }, undefined, 'default');
            if (Math.abs(xScale.min - prevMin) > 0.1) {
              ch.$rbUserZoomed = true;
              this._fitYForWindow(ch);
              ch.update?.('none');
              this._captureViewport(ch);
              panned = true;
            }
          } catch (_) {}
        }
      }
      if (!panned) {
        const row = (this.state.rows || [])[0];
        if (!row || !row.bars || !row.bars.length) return;
        const count = ch?.$rbBars?.length || 60;
        const shift = Math.max(10, Math.round(count * 0.25));
        const curOffset = this.state.chartPanOffset || 0;
        const maxOffset = Math.max(0, row.bars.length - count);
        let nextOffset = curOffset + (dir * shift);
        nextOffset = Math.max(0, Math.min(maxOffset, nextOffset));
        if (nextOffset !== curOffset) {
          this.state.chartPanOffset = nextOffset;
          this._paintChart(row, this.cfg());
        }
      }
    };
    document.getElementById('rbPanLeft')?.addEventListener('click', () => panBy(1));
    document.getElementById('rbPanRight')?.addEventListener('click', () => panBy(-1));
    document.getElementById('rbFloatPanLeft')?.addEventListener('click', () => panBy(1));
    document.getElementById('rbFloatPanRight')?.addEventListener('click', () => panBy(-1));

    // Movable / Dockable Floating D-Pad (defaults to bottom-left so latest candles on the right are unobstructed)
    const dpad = document.getElementById('rbFloatingDpad');
    const dpadGrip = document.getElementById('rbDpadGrip');
    const dpadDockBtn = document.getElementById('rbDpadDockToggle');
    if (dpad) {
      try {
        const savedCustom = localStorage.getItem('trendrunner_dpad_pos');
        if (savedCustom) {
          const pos = JSON.parse(savedCustom);
          if (pos && Number.isFinite(pos.left) && Number.isFinite(pos.top)) {
            dpad.classList.remove('is-left');
            dpad.style.left = `${pos.left}px`;
            dpad.style.top = `${pos.top}px`;
            dpad.style.right = 'auto';
            dpad.style.bottom = 'auto';
          }
        }
      } catch (_) {}

      const toggleDockSide = (e) => {
        if (e) e.stopPropagation();
        dpad.style.left = '';
        dpad.style.top = '';
        dpad.style.right = '';
        dpad.style.bottom = '';
        try { localStorage.removeItem('trendrunner_dpad_pos'); } catch (_) {}
        const nowLeft = dpad.classList.toggle('is-left');
        try { localStorage.setItem('trendrunner_dpad_side', nowLeft ? 'left' : 'right'); } catch (_) {}
      };
      dpadDockBtn?.addEventListener('click', toggleDockSide);
      dpadGrip?.addEventListener('dblclick', toggleDockSide);

      if (dpadGrip) {
        let dragging = false;
        let startX = 0;
        let startY = 0;
        let origLeft = 0;
        let origTop = 0;

        const onPointerDown = (ev) => {
          if (ev.target === dpadDockBtn) return;
          const box = dpad.parentElement;
          if (!box) return;
          dragging = true;
          const pt = ev.touches ? ev.touches[0] : ev;
          startX = pt.clientX;
          startY = pt.clientY;
          const boxRect = box.getBoundingClientRect();
          const dpadRect = dpad.getBoundingClientRect();
          origLeft = dpadRect.left - boxRect.left;
          origTop = dpadRect.top - boxRect.top;
          dpad.classList.add('is-dragging');
          if (ev.cancelable) ev.preventDefault();
        };

        const onPointerMove = (ev) => {
          if (!dragging) return;
          const box = dpad.parentElement;
          if (!box) return;
          const pt = ev.touches ? ev.touches[0] : ev;
          const dx = pt.clientX - startX;
          const dy = pt.clientY - startY;
          const maxLeft = Math.max(0, box.clientWidth - dpad.offsetWidth - 6);
          const maxTop = Math.max(0, box.clientHeight - dpad.offsetHeight - 6);
          const nextLeft = Math.max(6, Math.min(maxLeft, Math.round(origLeft + dx)));
          const nextTop = Math.max(6, Math.min(maxTop, Math.round(origTop + dy)));
          dpad.classList.remove('is-left');
          dpad.style.left = `${nextLeft}px`;
          dpad.style.top = `${nextTop}px`;
          dpad.style.right = 'auto';
          dpad.style.bottom = 'auto';
          if (ev.cancelable) ev.preventDefault();
        };

        const onPointerUp = () => {
          if (!dragging) return;
          dragging = false;
          dpad.classList.remove('is-dragging');
          const leftPx = parseFloat(dpad.style.left);
          const topPx = parseFloat(dpad.style.top);
          if (Number.isFinite(leftPx) && Number.isFinite(topPx)) {
            try {
              localStorage.setItem('trendrunner_dpad_pos', JSON.stringify({ left: leftPx, top: topPx }));
            } catch (_) {}
          }
        };

        dpadGrip.addEventListener('mousedown', onPointerDown);
        window.addEventListener('mousemove', onPointerMove);
        window.addEventListener('mouseup', onPointerUp);
        dpadGrip.addEventListener('touchstart', onPointerDown, { passive: false });
        window.addEventListener('touchmove', onPointerMove, { passive: false });
        window.addEventListener('touchend', onPointerUp);
      }
    }

    // Inline Futures Sizing controls
    const capIn = document.getElementById('rbFuturesCap');
    const riskIn = document.getElementById('rbFuturesRisk');
    const recalcInlineSizing = () => {
      const cap = Number(capIn?.value);
      const risk = Number(riskIn?.value);
      if (Number.isFinite(cap) && cap > 0) {
        this.state.capital = cap;
        try { localStorage.setItem('trendrunner_rb_capital', String(cap)); } catch (_) {}
      }
      if (Number.isFinite(risk) && risk > 0 && risk <= 25) {
        this.state.riskPct = risk;
        try { localStorage.setItem('trendrunner_rb_risk_pct', String(risk)); } catch (_) {}
      }
      const row = (this.state.rows || [])[0];
      const o = row?.readout;
      if (!o || !o.price || !o.invalidation || typeof RedBarTrend === 'undefined') return;
      const sz = RedBarTrend.futuresSizing({
        entry: o.price,
        stop: o.invalidation,
        exit: o.bookZone,
        capital: this.state.capital,
        riskPct: this.state.riskPct,
      });
      if (!sz) return;
      const elRisk = document.getElementById('rbSzRisk');
      const elNotional = document.getElementById('rbSzNotional');
      const elLev = document.getElementById('rbSzLev');
      const elLiq = document.getElementById('rbSzLiq');
      const sym = (row?.instrument?.id || 'BTC').replace(/USDT$/i, '');
      if (elRisk) elRisk.textContent = `-${sz.riskUsd.toFixed(2)} → +${sz.netProfitUsd.toFixed(2)} (1:1 half +${(sz.tp1HalfNetUsd || 0).toFixed(2)})`;
      if (elNotional) elNotional.textContent = `$${sz.notionalUsd.toFixed(0)} · ${sz.qty.toFixed(3)} ${sym}`;
      if (elLev) elLev.textContent = `${sz.recLeverage}× iso (max ${sz.maxSafeLeverage}×)`;
      if (elLiq) elLiq.textContent = this._fmt(sz.liqPrice);
    };
    capIn?.addEventListener('input', recalcInlineSizing);
    riskIn?.addEventListener('input', recalcInlineSizing);

    document.getElementById('rbSendToRiskCalc')?.addEventListener('click', () => {
      const row = (this.state.rows || [])[0];
      const o = row?.readout;
      if (!o || !o.price || !o.invalidation) return;
      const capEl = document.getElementById('totalCapital');
      const pctEl = document.getElementById('riskPct');
      const entEl = document.getElementById('entryPrice');
      const stpEl = document.getElementById('stopLossPrice');
      const tpEl = document.getElementById('targetPrice');
      if (capEl) capEl.value = String(this.state.capital || 1000);
      if (pctEl) pctEl.value = String(this.state.riskPct || 1);
      if (entEl) entEl.value = String(o.price);
      if (stpEl) stpEl.value = String(o.invalidation);
      if (tpEl && o.bookZone) tpEl.value = String(o.bookZone);
      const navBtn = document.querySelector('.nav-link[data-section="riskSection"]');
      if (navBtn) navBtn.click();
      document.getElementById('calcRisk')?.click();
    });
  },

  _deskHtml(r, c) {
    if (r.error) {
      return `<div class="range-desk-error">${r.error}</div>`;
    }
    const o = r.readout;
    const a = r.action || this._actionPlan(o, r.emaAgree, r.instrument);
    const feedWarnHtml = r.feedWarning
      ? `<div class="range-desk-error" style="margin-bottom:10px;background:rgba(245,158,11,0.12);border:1px solid rgba(245,158,11,0.4);color:#fbbf24;">${r.feedWarning}</div>`
      : '';
    const trendCls =
      o.trend === 'bullish' ? 'pos' : o.trend === 'bearish' ? 'neg' : '';
    const trendWord = o.trend === 'bullish' ? 'BULLISH' : o.trend === 'bearish' ? 'BEARISH' : 'NEUTRAL';

    const steps = (a.steps || []).map((s) => `<li>${s}</li>`).join('');
    const ladder = !!(a.rrLadder || o.rrLadder || o.setupKind === 'trade2_confirmed' || o.setupKind === 'trade2_watch');
    const stopSub = o.stopPct != null ? `<small class="rb-level-sub">-${o.stopPct.toFixed(2)}% (${o.invalidationReason || (ladder ? 'shelf / 15m' : 'structure')})</small>` : '';
    const tp1Sub = o.stopPct != null ? `<small class="rb-level-sub">+${o.stopPct.toFixed(2)}% · Bank 50% &amp; SL→BE</small>` : '';
    const tp2Sub = '<small class="rb-level-sub">Trail remaining after 1:1</small>';
    const runnerSub = ladder
      ? `<small class="rb-level-sub">Full TP · 3R from swing stop</small>`
      : (a.exit != null
        ? `<small class="rb-level-sub">Stretch ${this._fmt(a.exit)} · 1:3 ${this._fmt(a.tp3 ?? o.tp3)}</small>`
        : '<small class="rb-level-sub">Runner stretch</small>');

    let futuresBarHtml = '';
    if (a.side === 'LONG' || a.side === 'SHORT') {
      const sz = (typeof RedBarTrend !== 'undefined' && RedBarTrend.futuresSizing)
        ? RedBarTrend.futuresSizing({
          entry: a.entry,
          stop: a.stop,
          exit: a.exit,
          capital: this.state.capital || 1000,
          riskPct: this.state.riskPct || 1,
        })
        : o.sizing;
      if (sz) {
        const sym = (r.instrument?.id || 'BTC').replace(/USDT$/i, '');
        futuresBarHtml = `
          <div class="rb-futures-bar">
            <div class="rb-futures-inputs">
              <label>Wallet $
                <input type="number" id="rbFuturesCap" value="${this.state.capital || 1000}" min="10" step="50" />
              </label>
              <label>Risk %
                <input type="number" id="rbFuturesRisk" value="${this.state.riskPct || 1}" min="0.1" max="10" step="0.25" />
              </label>
            </div>
            <div class="rb-futures-metrics">
              <div><span>1R Risk / Net Profit</span><strong id="rbSzRisk">-${sz.riskUsd.toFixed(2)} → +${sz.netProfitUsd.toFixed(2)} (1:1 half +${(sz.tp1HalfNetUsd || 0).toFixed(2)})</strong></div>
              <div><span>Futures Size</span><strong id="rbSzNotional">$${sz.notionalUsd.toFixed(0)} · ${sz.qty.toFixed(3)} ${sym}</strong></div>
              <div><span>Safe Leverage</span><strong id="rbSzLev">${sz.recLeverage}× iso (max ${sz.maxSafeLeverage}×)</strong></div>
              <div><span>Est. Liq Price</span><strong id="rbSzLiq" class="neg-text">${this._fmt(sz.liqPrice)}</strong></div>
            </div>
            <button type="button" class="rb-futures-calc-btn" id="rbSendToRiskCalc" title="Open setup in Futures Risk Calculator">Risk Calc ↗</button>
          </div>
        `;
      }
    }

    // Time & Session Computations
    const tfStr = this.activeTf() || '15m';
    const tfMins = tfStr === '5m' ? 5 : tfStr === '30m' ? 30 : tfStr === '1h' ? 60 : 15;
    const nowMs = Date.now();
    const barMs = tfMins * 60000;
    const remSec = Math.max(1, Math.ceil((barMs - (nowMs % barMs)) / 1000));
    const remM = Math.floor(remSec / 60);
    const remS = remSec % 60;
    const nextBarStr = `${remM}m ${String(remS).padStart(2, '0')}s`;

    const invDate = new Date(new Date(nowMs).toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
    const curMins = invDate.getHours() * 60 + invDate.getMinutes();

    // Dynamic session times tracking US/London Daylight Saving Time (DST)
    const nyOpenMins = this._getSessionOpenMins(nowMs, 'America/New_York', 9, 30);
    const lonOpenMins = this._getSessionOpenMins(nowMs, 'Europe/London', 8, 0);
    const lonCloseMins = this._getSessionOpenMins(nowMs, 'Europe/London', 16, 30);

    const fmtHm = (m) => `${String(Math.floor(((m % 1440) + 1440) % 1440 / 60)).padStart(2, '0')}:${String(((m % 1440) + 1440) % 1440 % 60).padStart(2, '0')}`;
    const nyOpenStr = fmtHm(nyOpenMins);
    const nyEndStr = fmtHm(nyOpenMins + 60);
    const lonOpenStr = fmtHm(lonOpenMins);
    const lonCloseStr = fmtHm(lonCloseMins);

    const isMark = (curMins >= 150 && curMins < 210);
    const isAsia = (curMins >= 330 && curMins < lonOpenMins);
    const isNy = (curMins >= nyOpenMins && curMins < nyOpenMins + 60);
    const isLon = (curMins >= lonOpenMins && curMins < nyOpenMins);
    // Match FibMagnet london_close_fix: 60m before London 16:30 → 30m after (DST-aware)
    const lonCloseStart = lonCloseMins - 60;
    const lonCloseEnd = lonCloseMins + 30;
    const isLonClose = (curMins >= lonCloseStart && curMins <= lonCloseEnd);
    // US equity cash close / CME settle only (01:15–02:30 IST) — NOT the whole evening
    const isUsClose = (curMins >= 75 && curMins < 150);

    const instUpper = String(r.instrument?.id || '').toUpperCase();
    const isNiftyInst = ['NIFTY', 'BANKNIFTY', 'SENSEX'].includes(instUpper);
    const isSensexInst = instUpper === 'SENSEX';
    const isXauInst = instUpper === 'XAU';
    const isMcxInst = ['NG', 'CRUDEOIL'].includes(instUpper);
    const isNgInst = isMcxInst;
    const isBinanceWeekendNg = false;
    const idxExch = isSensexInst ? 'BSE' : 'NSE';
    const isNsePrime = isNiftyInst && curMins >= 555 && curMins < 735;
    const isNseHunt = isNiftyInst && curMins >= 735 && curMins <= 795;
    const isNseAfternoon = isNiftyInst && curMins > 795 && curMins < 900;
    const isNseMark = isNiftyInst && curMins >= 900 && curMins <= 945;

    const isXauMark = isXauInst && isMark; // 16:00–17:00 ET (02:30–03:30 IST in EST)
    const comexOpenMins = this._getSessionOpenMins(nowMs, 'America/New_York', 8, 30);
    const comexOpenStr = fmtHm(comexOpenMins);
    const isComexOpen = isXauInst && curMins >= comexOpenMins && curMins < comexOpenMins + 90;

    const nymexOpenMins = this._getSessionOpenMins(nowMs, 'America/New_York', 9, 0);
    const nymexOpenStr = fmtHm(nymexOpenMins);
    const isMcxDay = isMcxInst && !isBinanceWeekendNg && curMins >= 540 && curMins < 570; // 09:00–09:30 Mark
    const isMcxDayTrade = isMcxInst && !isBinanceWeekendNg && curMins >= 540 && curMins < 1020; // 09:00–17:00 IST
    const isMcxEve = isMcxInst && !isBinanceWeekendNg && curMins >= 1020 && curMins < nymexOpenMins; // 17:00–NYMEX
    const isNymex = isMcxInst && !isBinanceWeekendNg && curMins >= nymexOpenMins && curMins < 1380; // NYMEX–23:00 IST
    const isNgMark = isMcxInst && !isBinanceWeekendNg && curMins >= 1380 && curMins <= 1410; // 23:00–23:30 close

    const ethNyMarkMins = this._getSessionOpenMins(nowMs, 'America/New_York', 16, 0);
    const ethNyMarkEndMins = (ethNyMarkMins + 60) % 1440;
    const isNySettleMark = !isNiftyInst && !isMcxInst && (
      ethNyMarkEndMins > ethNyMarkMins
        ? (curMins >= ethNyMarkMins && curMins < ethNyMarkEndMins)
        : (curMins >= ethNyMarkMins || curMins < ethNyMarkEndMins)
    );

    const activeSessionName = isNiftyInst
      ? (isNsePrime ? `${idxExch} prime · mid-zone & leave (09:15–12:15 IST)`
        : isNseHunt ? 'Afternoon window (12:15–13:15 IST)'
        : isNseAfternoon ? `${idxExch} afternoon trend (13:15–15:00 IST)`
        : isNseMark ? `${idxExch} open mark window (09:15–09:20 IST)`
        : `${idxExch} closed (opens 09:15 IST)`)
      : (isMcxInst && !isBinanceWeekendNg)
        ? (isMcxDay ? 'MCX opening mark window (09:00–09:30 IST)'
          : isMcxDayTrade ? 'MCX morning · mid-zone & leave (09:00–17:00 IST)'
          : isMcxEve ? `MCX evening · 5:30 Formula (17:00–${nymexOpenStr} IST)`
          : isNymex ? `US NYMEX open · energy session (${nymexOpenStr}–23:00 IST)`
          : isNgMark ? 'MCX closing session (23:00–23:30 IST)'
          : 'MCX closed (opens 09:00 IST)')
      : (isXauInst || isBinanceWeekendNg)
        ? (isXauMark ? 'Gold daily mark window (01:30–02:30 IST)'
          : isComexOpen ? `COMEX / US bullion open (${comexOpenStr}–${nyEndStr} IST)`
          : isAsia ? `Asia bullion session (05:30–${lonOpenStr} IST)`
          : isLon ? `London bullion / LBMA (${lonOpenStr}–${comexOpenStr} IST)`
          : isLonClose ? `London close / LBMA fix (${fmtHm(lonCloseStart)}–${fmtHm(lonCloseEnd)} IST)`
          : 'Off-prime bullion hours')
      : isNySettleMark ? `Daily mark Fib (${fmtHm(ethNyMarkMins)}–${fmtHm(ethNyMarkEndMins)} IST · 16:00 ET)`
      : isAsia ? 'Asia Time Trio (05:30 IST)'
      : isUsClose ? 'Pre-settle NY close (leads into 16:00 ET mark Fib)'
      : `${instUpper === 'ETH' ? 'ETH' : 'BTC'} · mark Fib + Bot Telemetry`;

    // Trigger level text for Stepper
    const firstRedTag = o.firstRed1h?.isMarkWindow
      ? 'Mark Fib'
      : (o.firstRedLabel || (r.instrument?.firstRedTf === '30m' ? '30m' : r.instrument?.firstRedTf === '5m' ? '5m' : r.instrument?.firstRedTf === '15m' ? '15m' : '1H'));
    const activePob = o.pobReject || o.playbook?.pobReject;
    const trigLevelStr = (activePob?.pobLo != null && (o.setupKind === 'pob_reject' || o.setupKind === 'pob_reject_watch'))
      ? `Mid-zone 44–56: ${this._fmt(activePob.pobLo)}–${this._fmt(activePob.pobHi)}`
      : o.firstRed1h
        ? `${firstRedTag} box ${this._fmt(o.firstRed1h.low)}–${this._fmt(o.firstRed1h.high)}`
        : o.playbook?.magnetBelow
          ? `Level ↓ ${this._fmt(o.playbook.magnetBelow.price)}`
          : o.playbook?.magnetAbove
            ? `Level ↑ ${this._fmt(o.playbook.magnetAbove.price)}`
            : 'Testing equilibrium';

    const prime = this._getPrimeWindowStatus(nowMs, r.instrument?.id);

    // 1. Chart Wrap (TOP PRIORITY)
    const chartHtml = `
      <div class="rb-chart-wrap glass">
        <div class="rb-chart-toolbar">
          <div class="rb-chart-mode-group" role="group" aria-label="Chart style" style="display:flex;gap:4px;margin-right:8px;">
            <button type="button" class="rb-tf-btn${this.state.chartMode !== 'renko' ? ' active' : ''}" data-rb-chart-mode="candles" title="Standard Candlesticks">🕯️ Candles</button>
            <button type="button" class="rb-tf-btn${this.state.chartMode === 'renko' ? ' active' : ''}" data-rb-chart-mode="renko" title="Optional chart view only — not an ENTER signal">🧱 Renko View</button>
          </div>
          <div class="rb-tf-group" role="group" aria-label="Chart timeframe">
            ${(r.instrument?.timeframes || c.timeframes || ['1m', '5m', '15m', '30m', '1h']).map((t) =>
              `<button type="button" class="rb-tf-btn${t === this.activeTf() ? ' active' : ''}" data-rb-tf="${t}">${t}</button>`
            ).join('')}
          </div>
          <div class="rb-zoom-group" role="group" aria-label="Desk rules">
            <button type="button" class="rb-zoom-btn" id="rbOpenObSettings" style="${this._getObSettings().enabled ? 'border-color:#22c55e;color:#4ade80;' : 'border-color:#64748b;color:#cbd5e1;'}display:inline-flex;align-items:center;gap:4px;" title="04 — Order Blocks Settings">🧱 OB${this._getObSettings().enabled ? ' ON' : ''}</button>
            <button type="button" class="rb-zoom-btn" id="rbOpenGuide" style="border-color:#38bdf8;color:#38bdf8;display:inline-flex;align-items:center;gap:4px;" title="Open Desk Rules & FAQ">📖 Rules &amp; FAQ</button>
          </div>
        </div>

        <!-- Live Session & Prime Window Beacon -->
        <div class="rb-prime-beacon-strip">
          <div class="rb-beacon-left">
            <span style="display:flex; align-items:center;"><span class="rb-live-pulse-dot"></span> <strong style="color:#f8fafc;">${activeSessionName}</strong></span>
            <span style="color:#64748b;">·</span>
            <span style="color:#94a3b8;">⏱️ Candle close: <strong style="color:#cbd5e1;">${nextBarStr}</strong></span>
          </div>
          <div class="rb-beacon-right">
            ${!isNiftyInst && (!isNgInst || isBinanceWeekendNg) ? (
              `<span class="rb-prime-pill next" title="${isXauInst ? 'XAUUSD: Zenith Strat — EMA 30 + ±1.5× ATR Volatility Band + 30m First Red Bar + Daily Mark Fib.' : isBinanceWeekendNg ? 'NG (Weekend Binance NATGASUSDT): NYMEX close Fib = magnets only. 30m First Red DNA + Asia 05:30 Time Trio / POB.' : `${instUpper}: US Close (02:30–03:30 IST) Mark Fib = magnets only. Asia/London/NY sessions + live bot rules.`}">
                <strong>${isXauInst ? 'XAUUSD:' : isBinanceWeekendNg ? 'NG (Binance):' : `${instUpper}:`}</strong> ${isXauInst ? 'Zenith · EMA 30 + Vol · 30m Red Bar' : `Mark Fib · ${isBinanceWeekendNg ? '30m ' : ''}Sessions · Bot Live`}
              </span>`
            ) : prime.active ? `
              <span class="rb-prime-pill active" title="${prime.active.rule}">
                <strong>Prime Window:</strong> ${prime.active.name} (${prime.active.remStr} left · ${prime.active.winRate})
              </span>
            ` : prime.next?.isApproaching ? `
              <span class="rb-prime-pill alert" title="${prime.next.rule}">
                <strong>Window in ${prime.next.waitMins}m:</strong> ${prime.next.name} (${prime.next.startStrIst} IST${!prime.isUserIst ? ` / ${prime.next.localStart} ${prime.userTzName}` : ''})
              </span>
            ` : prime.next ? `
              <span class="rb-prime-pill next" title="${prime.next.rule}">
                <strong>Next Window:</strong> ${prime.next.name} in <strong>${prime.next.waitStr}</strong> (${prime.next.startStrIst} IST${!prime.isUserIst ? ` / ${prime.next.localStart} ${prime.userTzName}` : ''})
              </span>
            ` : ''}
            ${r.sessionTell ? `<span style="font-weight:600; color:${r.sessionTell.type === 'bullish' ? '#4ade80' : r.sessionTell.type === 'bearish' ? '#f87171' : '#7dd3fc'}; font-size:11px; background:rgba(255,255,255,0.05); padding:2px 8px; border-radius:4px;">${r.sessionTell.badge}</span>` : ''}
            ${o.equinox && o.equinox.seasonActive && isNiftyInst ? `
              <span class="rb-prime-pill" style="background:${o.equinox.territory === 'positive' ? 'rgba(34,197,94,0.15)' : 'rgba(239,68,68,0.15)'}; border-color:${o.equinox.territory === 'positive' ? '#22c55e' : '#ef4444'}; color:${o.equinox.territory === 'positive' ? '#4ade80' : '#f87171'};" title="Seasonal baseline ${o.equinox.baseline} · ${o.equinox.territory === 'positive' ? 'Positive: prefer calls' : 'Negative: prefer puts'}">
                🌐 <strong>Season bias:</strong> ${o.equinox.territory.toUpperCase()} (${o.equinox.allowedSide.replace('_', ' ')})
              </span>
            ` : ''}
            ${o.afternoon1245?.morning?.locked ? `
              <span class="rb-prime-pill" style="background:rgba(245,158,11,0.15); border-color:#f59e0b; color:#fbbf24;" title="Morning Range (09:15–12:30 IST): Low ${this._fmt(o.afternoon1245.morning.morningLow)} · Mid ${this._fmt(o.afternoon1245.morning.morningMid)} · High ${this._fmt(o.afternoon1245.morning.morningHigh)}">
                🌅 <strong>Morning Range:</strong> ${this._fmt(o.afternoon1245.morning.morningLow)} – ${this._fmt(o.afternoon1245.morning.morningHigh)}
              </span>
            ` : ''}
            ${o.squeeze5m?.isSqueezing ? `
              <span class="rb-prime-pill alert" title="5m Squeeze Compression: Range ${this._fmt(o.squeeze5m.squeezeLow)}–${this._fmt(o.squeeze5m.squeezeHigh)} · Target: ${this._fmt(o.squeeze5m.projectedTargetUp)} / ${this._fmt(o.squeeze5m.projectedTargetDown)}">
                ⚡ <strong>5m Squeeze:</strong> ${this._fmt(o.squeeze5m.squeezeLow)}–${this._fmt(o.squeeze5m.squeezeHigh)}
              </span>
            ` : ''}
          </div>
        </div>

        <div class="rb-chart-legend">
          <span class="lg price">Candles (${this.activeTf()})</span>
          ${this.activeTf() === '30m' ? '<span class="lg ema5" style="color:#c084fc;"><i style="display:inline-block;width:10px;height:2px;background:#c084fc;vertical-align:middle;margin-right:4px;"></i>EMA 5 (stretch guide)</span>' : ''}
          <span class="lg ema30">EMA ${c.emaSlow || 30} (Green/Red)</span>
          <span class="lg" style="color:#f8fafc;"><i style="display:inline-block;width:10px;height:6px;background:rgba(255,255,255,0.16);border-top:1.5px solid rgba(255,255,255,0.85);border-bottom:1.5px solid rgba(255,255,255,0.85);vertical-align:middle;margin-right:4px;"></i>Vol Band ±1.5×ATR</span>
          <span class="lg stop" title="Strategy First-Red candle High/Low">${o.chartFirstRedLabel || o.firstRedLabel || '1H'} Red Bar H/L</span>
          <span class="lg sess-london rb-lg-desk" title="Vertical dashed lines mark Asia, London, and NY session opens">Session opens</span>
          <span class="lg rb-lg-desk" style="border-left:3px solid #ef4444; color:#94a3b8; padding-left:4px;" title="Previous sessions' First Red Bars — hover on chart to inspect prior Red Bar H/50%/L">Prev Red Bar (hover)</span>
          <div class="rb-status-pills">
            <span id="rbParamshaktiBadge" class="rb-param-badge" style="display:none;"></span>
            <span id="rbRenkoFlipBadge" class="rb-renko-flip-badge" style="display:none;"></span>
          </div>
          <span id="rbCandleInfo" style="margin-left:auto; font-weight:600; font-size:11.5px; color:#cbd5e1;"></span>
        </div>
        <p class="rb-zoom-hint">Drag chart to pan · Drag Y (price) or X (time) axis to scale · Double-click axis to reset · Wheel zooms time · Click &ldquo;History · ⏭ Live&rdquo; if scrolled back</p>
        <div class="rb-chart-box">
          <canvas id="redBarChart" aria-label="TrendRunner Desk chart"></canvas>
          <button type="button" id="rbJumpLatest" title="Jump back to latest live candle" style="display:none; position:absolute; top:10px; left:14px; z-index:16; align-items:center; gap:5px; padding:4px 10px; font-size:11px; font-weight:700; color:#e0f2fe; background:rgba(14,165,233,0.22); border:1px solid rgba(56,189,248,0.65); border-radius:999px; cursor:pointer; backdrop-filter:blur(6px);">History · ⏭ Live</button>
          <div id="rbShaktiMatrix" class="rb-shakti-matrix" style="display:none;"></div>
          <div class="rb-floating-dpad${localStorage.getItem('trendrunner_dpad_side') !== 'right' ? ' is-left' : ''}" id="rbFloatingDpad" aria-label="Chart navigation">
            <div class="rb-dpad-grip" id="rbDpadGrip" title="Drag to move D-Pad anywhere on chart · Double-click or tap ⇄ to snap Left/Right">
              <span class="rb-dpad-dots">⠿</span>
              <button type="button" class="rb-dpad-dock-btn" id="rbDpadDockToggle" title="Move D-Pad Left / Right">⇄</button>
            </div>
            <div class="rb-dpad-row">
              <button type="button" class="rb-dpad-btn rb-dpad-zoom" id="rbFloatZoomIn" title="Zoom in (+)">+</button>
              <button type="button" class="rb-dpad-btn rb-dpad-up" id="rbFloatPanUp" title="Pan price up (▲)">▲</button>
              <button type="button" class="rb-dpad-btn rb-dpad-zoom" id="rbFloatZoomOut" title="Zoom out (−)">−</button>
            </div>
            <div class="rb-dpad-mid">
              <button type="button" class="rb-dpad-btn rb-dpad-left" id="rbFloatPanLeft" title="Pan time earlier (◀)">◀</button>
              <button type="button" class="rb-dpad-btn rb-dpad-fit" id="rbFloatReset" title="Fit / Reset (↺)">↺</button>
              <button type="button" class="rb-dpad-btn rb-dpad-right" id="rbFloatPanRight" title="Pan time later (▶)">▶</button>
            </div>
            <button type="button" class="rb-dpad-btn rb-dpad-down" id="rbFloatPanDown" title="Pan price down (▼)">▼</button>
          </div>
        </div>
      </div>
    `;

    // 2. Action & Status HUD
    const isEnter = a.side === 'LONG' || a.side === 'SHORT';
    const freshMins = (isNiftyInst || isMcxInst || o.setupKind === 'pob_reject' || o.setupKind === 'trade2_confirmed') ? 20 : 90;
    const snap = this.state.enterSnapshot;
    const snapAgeMin = snap?.at ? (Date.now() - snap.at) / 60000 : 0;
    const reasonStale = /stale|do not chase|window closed|already \d/i.test(String(o.actionReason || ''));
    const snapStale = snap && snapAgeMin > freshMins;
    const showEnter = isEnter && !reasonStale && !a.isFibMagnet;
    const useSnap = showEnter && snap && snap.side === a.side && !snapStale;
    const eN = useSnap ? snap.entry : a.entry;
    const sN = useSnap ? snap.stop : a.stop;
    const tpA = useSnap ? snap.tpA : (a.tp1 ?? o.tp1);
    const tpB = useSnap ? snap.tpB : (a.tp3 ?? o.tp3 ?? a.exit ?? o.bookZone);

    let tellHtml = '';
    if (r.sessionTell) {
      const st = r.sessionTell;
      const isBull = st.type === 'bullish';
      const isBear = st.type === 'bearish';
      const tellBorder = isBull ? '#22c55e' : isBear ? '#ef4444' : '#38bdf8';
      const tellBg = isBull ? 'rgba(34,197,94,0.08)' : isBear ? 'rgba(239,68,68,0.08)' : 'rgba(56,189,248,0.08)';
      const badgeBg = isBull ? 'rgba(34,197,94,0.2)' : isBear ? 'rgba(239,68,68,0.2)' : 'rgba(56,189,248,0.2)';
      const badgeColor = isBull ? '#4ade80' : isBear ? '#f87171' : '#7dd3fc';

      tellHtml = `
        <div class="rb-session-tell-card" style="margin: 8px 0; padding: 10px 14px; border-radius: 8px; border: 1px solid ${tellBorder}; background: ${tellBg};">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom: 5px;">
            <div style="display:flex; align-items:center; gap: 8px;">
              <span style="font-weight:700; font-size:11.5px; padding:2px 8px; border-radius:4px; background:${badgeBg}; color:${badgeColor};">${st.badge}</span>
              <span style="font-size:11.5px; color:#94a3b8;">${st.session}</span>
            </div>
            <span style="font-size:11px; font-weight:600; color:#cbd5e1; background:rgba(255,255,255,0.07); padding:2px 6px; border-radius:4px;">🎯 ${st.confidence}</span>
          </div>
          <div style="font-size:12.5px; font-weight:600; color:#f8fafc; margin-bottom:3px;">
            Predicted Next Move: <span style="color:${badgeColor}; font-weight:700;">${st.predictedDir}</span> — ${st.headline}
          </div>
          <div style="font-size:11.5px; color:#cbd5e1; line-height:1.45;">
            ${st.detail}
          </div>
        </div>
      `;
    }

    const escTxt = (s) => String(s || '').replace(/[<>&]/g, '');
    const watchHeadline = escTxt(a.title || '');
    const watchDetail = escTxt(a.subtitle || o.actionReason || '');
    const isSetup3Watch = o.setupKind === 'setup3_primed' || o.setupKind === 'setup3_rubber_band';
    const isPobWatch = o.setupKind === 'pob_reject_watch';
    const is1245Watch = o.setupKind === 'afternoon_1245_watch' || o.setupKind === 'lunch_decay';
    const is1245Enter = (o.setupKind === 'afternoon_1245_reversal' || o.setupKind === 'afternoon_1245_breakout' || o.setupKind === 'afternoon_1245_retest') && showEnter;
    const isPobEnter = o.setupKind === 'pob_reject' && showEnter;
    const statusBanner = a.isFibMagnet
      ? `<div class="rb-signal-banner wait" style="background:rgba(56,189,248,0.10); border:1px solid rgba(56,189,248,0.35); color:#7dd3fc;">🧲 CONTEXT · Fair-value pull toward mark level @ ${this._fmt(a.tp1)} (not an ENTER — wait for leave / retest / sweep / mid-zone)</div>`
      : (showEnter
        ? `<div class="rb-signal-banner enter">${is1245Enter ? '🕒 AFTERNOON ENTER' : isPobEnter ? '⚖️ MID-ZONE ENTER' : 'LIVE ENTER'} · ${a.side} — fresh window (~${freshMins}m). Levels ${useSnap ? 'frozen at first alert' : 'live'}.</div>`
        : (isEnter || reasonStale)
          ? `<div class="rb-signal-banner watch">STALE — setup seen but too late to ENTER; do <em>not</em> chase. ${escTxt(o.actionReason) || 'Wait for the next leave / retest / sweep / mid-zone.'}</div>`
        : a.side === 'WATCH'
          ? `<div class="rb-signal-banner watch">${
              isPobWatch
                ? `⚖️ ${watchHeadline || 'Watching mid-zone — awaiting retest / reject'}`
                : is1245Watch
                  ? `🕒 ${watchHeadline || 'Afternoon window — watching for breakout / reversal'}`
                  : isSetup3Watch
                    ? `🧲 ${watchHeadline || 'Stretch snapback guide — not ENTER'}`
                    : `👀 ${watchHeadline || `WATCHING — Bias ${trendWord}; waiting for confirmed trigger`}`
            }${watchDetail ? `<div style="margin-top:4px;font-size:11.5px;font-weight:500;opacity:0.92;">${watchDetail}</div>` : ''}</div>`
          : `<div class="rb-signal-banner wait">⏳ WAITING — No active entry setup. Stay in cash.</div>`);

    const activeSym = String(r.instrument?.symbol || r.symbol || 'BTCUSDT').toUpperCase();
    const activeAsset = String(r.instrument?.id || activeSym.replace(/USDT$/i, '')).toUpperCase();
    const pos = this.state.futuresStatus;
    const matchedPos = pos?.positions?.find((p) => String(p.symbol || '').toUpperCase() === activeSym) || pos?.positions?.[0];
    const posAmt = matchedPos ? Math.abs(parseFloat(matchedPos.positionAmt) || 0) : 0;
    const isCryptoInst = !isNiftyInst && !isMcxInst;
    const posLine = (isCryptoInst && pos)
      ? (posAmt > 0
        ? `<div class="rb-binance-status on">Binance ${activeSym}: position open (${posAmt} ${activeAsset}) · ${(pos.openOrders || []).length} resting order(s)</div>`
        : `<div class="rb-binance-status">Binance: no open ${activeSym} position right now</div>`)
      : '';

    const botMeta = r.instrument?.botMeta || null;
    const liveBotSt = this.state.cryptoBotsStatus?.[activeSym] || null;
    const cryptoBotCardHtml = botMeta ? (() => {
      const inPos = Boolean(liveBotSt?.inPosition);
      const badgeCol = inPos ? '#4ade80' : liveBotSt?.online ? '#38bdf8' : '#94a3b8';
      const badgeBg = inPos ? 'rgba(74, 222, 128, 0.12)' : 'rgba(56, 189, 248, 0.08)';
      const stateLabel = inPos
        ? `LIVE ${liveBotSt.side} @ $${Number(liveBotSt.entry || 0).toFixed(2)}${liveBotSt.sl ? ` · SL $${Number(liveBotSt.sl).toFixed(2)}` : ''}`
        : (liveBotSt?.online ? 'ARMED · FLAT (Scanning)' : 'BOT CONFIGURED');
      const scoreTxt = liveBotSt && liveBotSt.tradesCount > 0
        ? ` · Score: ${liveBotSt.winsCount}W/${liveBotSt.tradesCount - liveBotSt.winsCount}L (${liveBotSt.netRealizedUsdt >= 0 ? '+' : ''}$${Number(liveBotSt.netRealizedUsdt).toFixed(2)})`
        : '';
      const ethEval = r.ethBotEval;
      const ethLine = ethEval
        ? `<div style="margin-top:4px;font-size:11.5px;color:#cbd5e1;">4h AI Renko ST: <strong style="color:${ethEval.trend === 1 ? '#4ade80' : '#f87171'};">${ethEval.trend === 1 ? 'BULLISH' : 'BEARISH'}</strong> (ST $${Number(ethEval.supertrend).toFixed(2)} · Brick $${Number(ethEval.brickSize).toFixed(2)}) · 4h EMA200: <strong>$${Number(ethEval.ema200).toFixed(2)}</strong> (${ethEval.emaOk ? '<span style="color:#4ade80;">Aligned ✓</span>' : '<span style="color:#fbbf24;">Counter-EMA — wait</span>'})</div>`
        : '';
      return `
        <div style="margin:6px 0 8px;padding:8px 10px;border-radius:8px;background:${badgeBg};border:1px solid ${badgeCol}44;font-size:12px;">
          <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:6px;">
            <strong style="color:${badgeCol};">🤖 ${escTxt(botMeta.pm2Name)} · ${escTxt(stateLabel)}</strong>
            <span style="color:#94a3b8;font-size:11px;">${escTxt(botMeta.leverage)} · ${escTxt(botMeta.marginFrac)}${escTxt(scoreTxt)}</span>
          </div>
          <div style="margin-top:3px;font-size:11.5px;color:#94a3b8;">${escTxt(botMeta.strategy)} · Window: ${escTxt(botMeta.entryWindow)}</div>
          ${ethLine}
        </div>
      `;
    })() : '';

    const btcConf = (!isNiftyInst && !isMcxInst) ? (o.btcConfluence || o.playbook?.btcConfluence || null) : null;
    const btcConfHtml = btcConf ? (() => {
      const sc = btcConf.score;
      const gradeCol = sc === 4 ? '#4ade80' : sc === 3 ? '#38bdf8' : sc === 2 ? '#fbbf24' : '#94a3b8';
      const gradeBg = sc === 4 ? 'rgba(74, 222, 128, 0.12)' : sc === 3 ? 'rgba(56, 189, 248, 0.12)' : sc === 2 ? 'rgba(251, 191, 36, 0.10)' : 'rgba(148, 163, 184, 0.08)';
      const pills = (btcConf.checks || []).map((ck) => {
        const cCol = ck.ok ? '#4ade80' : '#94a3b8';
        const cBg = ck.ok ? 'rgba(74, 222, 128, 0.10)' : 'rgba(255, 255, 255, 0.04)';
        return `<span title="${escTxt(ck.detail)}" style="display:inline-flex;align-items:center;gap:4px;padding:2px 7px;border-radius:5px;background:${cBg};border:1px solid rgba(255,255,255,0.07);color:${cCol};font-size:11px;font-weight:600;">${ck.ok ? '✓' : '○'} ${escTxt(ck.label)} <span style="color:#cbd5e1;font-weight:500;">· ${escTxt(ck.detail)}</span></span>`;
      }).join('');
      return `
        <div style="margin:6px 0 8px;padding:7px 10px;border-radius:8px;background:${gradeBg};border:1px solid ${gradeCol}44;display:flex;flex-wrap:wrap;align-items:center;gap:6px;">
          <span style="font-size:11.5px;font-weight:700;color:${gradeCol};margin-right:4px;" title="Dr. Devendra Crypto Course Confluence Score — context only, never blocks Red Bar entries">🎯 Course Confluence: ${sc}/4 (${btcConf.grade})</span>
          ${pills}
        </div>
      `;
    })() : '';

    const niftyOptCardHtml = isNiftyInst
      ? `<div id="rbNiftyOptCard" style="margin:8px 0;padding:10px 12px;border-radius:8px;border:1px solid rgba(56,189,248,0.28);background:rgba(15,23,42,0.55);font-size:12px;color:#cbd5e1;">Loading live NIFTY Options strike, spread &amp; 1m gate status…</div>`
      : '';

    let actionContentHtml = '';
    if (showEnter) {
      const botBtns = isNiftyInst
        ? `<p class="rb-manage-plan-note">${instUpper} Options Model B: 1m option rejection gate + bid/ask spread filter runs before Telegram/Dhan alerts. Runner targets Option 15m open ceiling or next median.</p>`
        : isMcxInst
          ? `<p class="rb-manage-plan-note">Dhan MCX (${instUpper}): desk setup alert &amp; Telegram relay active when ENTER fires. Size per lot multiplier &amp; MCX structural stop.</p>`
          : `
        <div class="rb-bot-actions">
          <button type="button" class="rb-inst-btn active" id="rbPlaceTwoLeg">Place two-leg on Binance</button>
          <button type="button" class="rb-inst-btn" id="rbCheckBinance">Check Binance positions</button>
          <a class="rb-inst-btn" href="https://www.binance.com/en/futures/${activeSym}" target="_blank" rel="noopener">Open Binance Futures ↗</a>
        </div>
        <p class="rb-manage-plan-note">Notification = alert that ENTER fired (PWA banner and/or Telegram). It does <em>not</em> mean an order is filled unless auto-trade is on or you pressed Place.</p>`;

      const runnerLabel = isNiftyInst
        ? 'TP B · Option 15m / Median'
        : isMcxInst
          ? (instUpper === 'CRUDEOIL' ? 'TP B · 2.4R Target' : 'TP B · 2.5R Target')
          : 'TP B · 50% @ 1:3';
      const enterPlanDesc = isNiftyInst
        ? `Model B (${instUpper}): SL = structure / 1m option wick · Leg A banks 50% @ 1:1 (SL→cost +0.50) · Runner → Option 15m open / median.`
        : isMcxInst
          ? (instUpper === 'CRUDEOIL'
            ? 'MCX Crude Oil: structural stop (min 15 pts) · TP1 1:1 box expansion · Runner 2.4R.'
            : 'MCX Natural Gas: structural stop (min 2.5 pts) · TP1 1:1 box expansion · Runner 2.5R.')
          : (useSnap ? 'Frozen at first ENTER (ignores later level drift).' : 'Same entry + stop. Leg A books 50% @ 1:1 · Leg B runner @ 1:3.');

      actionContentHtml = `
        ${statusBanner}
        ${niftyOptCardHtml}
        ${cryptoBotCardHtml}
        ${btcConfHtml}
        ${tellHtml}
        ${posLine}
        ${isNiftyInst ? '' : `<div class="rb-manage-plan">
          <div class="rb-manage-plan-title">${isMcxInst ? `${instUpper} MCX ENTER · Structural Plan` : 'One ENTER · set-and-forget two legs'}</div>
          <p class="rb-manage-plan-note">${enterPlanDesc}</p>
          <div class="rb-action-levels">
            <div><span>Entry</span><strong>${this._fmt(eN)}</strong><small class="rb-level-sub">${useSnap ? 'Frozen' : (ladder ? 'H1→M5' : 'Live')}</small></div>
            <div><span>Stop (both legs)</span><strong class="neg-text">${this._fmt(sN)}</strong>${stopSub}</div>
            <div><span>TP A · 50% @ 1:1</span><strong class="pos-text">${this._fmt(tpA)}</strong>${tp1Sub}</div>
            <div><span>${runnerLabel}</span><strong class="pos-text">${this._fmt(tpB)}</strong>${runnerSub}</div>
          </div>
          ${botBtns}
        </div>`}
        ${isCryptoInst ? futuresBarHtml : ''}
      `;
    } else {
      // Stepper (Magnet-aware when in Equilibrium Context, standard 4-step for Red Bar DNA)
      const stepperInner = a.isFibMagnet ? `
        <div class="rb-step done">
          <div class="rb-step-icon">🧲</div>
          <div class="rb-step-body">
            <div class="rb-step-name">1. Equilibrium Pull</div>
            <div class="rb-step-val" style="color:#38bdf8;">${r.fibMagnet?.distPct ? r.fibMagnet.distPct.toFixed(2) + '% Stretch' : 'Stretched'}</div>
          </div>
        </div>
        <div class="rb-step done">
          <div class="rb-step-icon">🎯</div>
          <div class="rb-step-body">
            <div class="rb-step-name">2. Single Target</div>
            <div class="rb-step-val">${this._fmt(a.tp1)}</div>
          </div>
        </div>
        <div class="rb-step active">
          <div class="rb-step-icon">⏳</div>
          <div class="rb-step-body">
            <div class="rb-step-name">3. Wait for ENTER</div>
            <div class="rb-step-val">Awaiting leave / retest</div>
          </div>
        </div>
        <div class="rb-step pending">
          <div class="rb-step-icon">🔒</div>
          <div class="rb-step-body">
            <div class="rb-step-name">4. Execution gated</div>
            <div class="rb-step-val">Need confirmed setup</div>
          </div>
        </div>
      ` : isPobWatch ? `
        <div class="rb-step done">
          <div class="rb-step-icon">🕯️</div>
          <div class="rb-step-body">
            <div class="rb-step-name">1. Open candle</div>
            <div class="rb-step-val">${(o.playbook?.pobReject || o.pobReject)?.xCandle?.sessionLabel || '5m first opposing @ session open'}</div>
          </div>
        </div>
        <div class="rb-step ${['await_retest', 'watching'].includes((o.playbook?.pobReject || o.pobReject)?.status) ? 'active' : 'done'}">
          <div class="rb-step-icon">⚖️</div>
          <div class="rb-step-body">
            <div class="rb-step-name">2. Mid-zone retest (44–56)</div>
            <div class="rb-step-val">${this._fmt((o.playbook?.pobReject || o.pobReject)?.pobLo)}–${this._fmt((o.playbook?.pobReject || o.pobReject)?.pobHi)}</div>
          </div>
        </div>
        <div class="rb-step active">
          <div class="rb-step-icon">⏳</div>
          <div class="rb-step-body">
            <div class="rb-step-name">3. SHORT reject</div>
            <div class="rb-step-val">Wait close below mid · stand down if above mid top</div>
          </div>
        </div>
        <div class="rb-step pending">
          <div class="rb-step-icon">🎯</div>
          <div class="rb-step-body">
            <div class="rb-step-name">4. ENTER</div>
            <div class="rb-step-val">fill near mid · stop mid top · bank at anchor</div>
          </div>
        </div>
      ` : isSetup3Watch ? `
        <div class="rb-step done">
          <div class="rb-step-icon">🧲</div>
          <div class="rb-step-body">
            <div class="rb-step-name">1. 30m Detach</div>
            <div class="rb-step-val">${(o.setup3 || o.playbook?.setup3)?.detachedCount || '≥4'} bars</div>
          </div>
        </div>
        <div class="rb-step ${o.setupKind === 'setup3_rubber_band' ? 'done' : 'active'}">
          <div class="rb-step-icon">🚧</div>
          <div class="rb-step-body">
            <div class="rb-step-name">2. Barricade</div>
            <div class="rb-step-val">${this._fmt((o.setup3 || o.playbook?.setup3)?.barricade)}</div>
          </div>
        </div>
        <div class="rb-step ${o.setupKind === 'setup3_rubber_band' ? 'active' : 'pending'}">
          <div class="rb-step-icon">🎯</div>
          <div class="rb-step-body">
            <div class="rb-step-name">3. 30m 5 EMA Target</div>
            <div class="rb-step-val">${this._fmt((o.setup3 || o.playbook?.setup3)?.ema5)}</div>
          </div>
        </div>
        <div class="rb-step pending">
          <div class="rb-step-icon">🔒</div>
          <div class="rb-step-body">
            <div class="rb-step-name">4. DNA Gate</div>
            <div class="rb-step-val">Overlay only · not ENTER</div>
          </div>
        </div>
      ` : (is1245Watch || o.setupKind === 'afternoon_1245_reversal' || o.setupKind === 'afternoon_1245_breakout' || o.setupKind === 'afternoon_1245_retest') ? `
        <div class="rb-step done">
          <div class="rb-step-icon">🌅</div>
          <div class="rb-step-body">
            <div class="rb-step-name">1. Morning Range (09:15–12:30)</div>
            <div class="rb-step-val">${this._fmt(o.afternoon1245?.morning?.morningLow)} – ${this._fmt(o.afternoon1245?.morning?.morningHigh)}</div>
          </div>
        </div>
        <div class="rb-step ${o.afternoon1245?.bar1245 ? 'done' : 'active'}">
          <div class="rb-step-icon">🕒</div>
          <div class="rb-step-body">
            <div class="rb-step-name">2. 12:45 London Candle</div>
            <div class="rb-step-val">${o.afternoon1245?.bar1245 ? `${o.afternoon1245.bar1245.color.toUpperCase()} (${this._fmt(o.afternoon1245.bar1245.low)}–${this._fmt(o.afternoon1245.bar1245.high)})` : 'Awaiting 12:45 IST'}</div>
          </div>
        </div>
        <div class="rb-step ${showEnter ? 'done' : 'active'}">
          <div class="rb-step-icon">⚡</div>
          <div class="rb-step-body">
            <div class="rb-step-name">3. Reversal / Breakout</div>
            <div class="rb-step-val">${showEnter ? o.setupKind.replace('afternoon_1245_', '').toUpperCase() : 'Watching 5m confirmation'}</div>
          </div>
        </div>
        <div class="rb-step ${showEnter ? 'active' : 'pending'}">
          <div class="rb-step-icon">🎯</div>
          <div class="rb-step-body">
            <div class="rb-step-name">4. London Momentum</div>
            <div class="rb-step-val">Target 1:3+ R:R (cutoff 15:05)</div>
          </div>
        </div>
      ` : `
        <div class="rb-step done">
          <div class="rb-step-icon">✓</div>
          <div class="rb-step-body">
            <div class="rb-step-name">1. Direction Bias</div>
            <div class="rb-step-val ${trendCls}">${trendWord}</div>
          </div>
        </div>
        <div class="rb-step active">
          <div class="rb-step-icon">⚡</div>
          <div class="rb-step-body">
            <div class="rb-step-name">2. Target Level</div>
            <div class="rb-step-val">${trigLevelStr}</div>
          </div>
        </div>
        <div class="rb-step pending">
          <div class="rb-step-icon">⏳</div>
          <div class="rb-step-body">
            <div class="rb-step-name">3. Candle Confirm</div>
            <div class="rb-step-val">${o.firstRed1h ? (a.side === 'LONG' || trendWord === 'BULLISH' ? `5m Close > ${this._fmt(o.firstRed1h.high)}` : trendWord === 'BEARISH' ? `5m Close < ${this._fmt(o.firstRed1h.low)}` : 'Waiting 5m Close') : 'Waiting 5m Close'}</div>
          </div>
        </div>
        <div class="rb-step pending">
          <div class="rb-step-icon">🎯</div>
          <div class="rb-step-body">
            <div class="rb-step-name">4. Two-Leg Plan</div>
            <div class="rb-step-val">${o.invalidation != null && o.tp1 != null ? `SL ${this._fmt(o.invalidation)} → 1:1 ${this._fmt(o.tp1)}` : '1:1 BE → 1:3 Runner'}</div>
          </div>
        </div>
      `;

      actionContentHtml = `
        ${statusBanner}
        ${niftyOptCardHtml}
        ${cryptoBotCardHtml}
        ${btcConfHtml}
        ${tellHtml}
        <div class="rb-stepper-wrap">
          <div class="rb-stepper">
            ${stepperInner}
          </div>
        </div>
        <details style="margin-top:4px;">
          <summary style="font-size:11px; color:#64748b; cursor:pointer; padding:2px 0;">Inspect Setup Steps &amp; Levels ▼</summary>
          <div style="font-size:11.5px; color:#94a3b8; padding:6px 0;">
            <ul class="rb-action-steps" style="margin:4px 0 0;">${steps}</ul>
          </div>
        </details>
      `;
    }

    // 3. 24-Hour Session Timeline Card
    const timelineHtml = `
      <div class="rb-session-timeline-card">
        <div class="rb-timeline-header">
          <span style="font-weight:600; color:#cbd5e1;">${isNiftyInst ? `🇮🇳 ${idxExch} Intraday Liquidity Rhythm` : isMcxInst ? `🛢️ MCX ${instUpper} Intraday Rhythm` : '24H Global Liquidity Rhythm'}</span>
          <span><span class="rb-live-pulse-dot"></span> Active: <strong style="color:#f8fafc;">${activeSessionName}</strong></span>
        </div>
        <div class="rb-timeline-track">
          ${isNiftyInst ? `
          <div class="rb-session-seg ${isNsePrime ? 'active' : ''} is-prime" title="09:15 IST open · mid-zone &amp; leave window">
            <span class="seg-time">09:15</span>
            <span class="seg-name">${idxExch} Open</span>
          </div>
          <div class="rb-session-seg ${isNseHunt ? 'active' : ''} is-prime" title="Afternoon liquidity window (12:15–13:15 IST)">
            <span class="seg-time">12:45</span>
            <span class="seg-name">Afternoon</span>
          </div>
          <div class="rb-session-seg ${isNseAfternoon ? 'active' : ''}" title="${idxExch} afternoon trend window (13:15–15:00 IST)">
            <span class="seg-time">13:15</span>
            <span class="seg-name">Trend</span>
          </div>
          <div class="rb-session-seg ${isNseMark ? 'active' : ''}" title="${idxExch} opening 5m Fib anchor (09:15–09:20 IST)">
            <span class="seg-time">15:00</span>
            <span class="seg-name">Close Fib</span>
          </div>
          ` : isNgInst ? `
          <div class="rb-session-seg ${isMcxDayTrade ? 'active' : ''} is-prime" title="MCX morning open · 09:00–09:30 Mark Fib &amp; 30m leave">
            <span class="seg-time">09:00</span>
            <span class="seg-name">MCX Day</span>
          </div>
          <div class="rb-session-seg ${isMcxEve ? 'active' : ''} is-prime" title="17:00 IST MCX evening · Europe / 5:30 Formula window">
            <span class="seg-time">17:00</span>
            <span class="seg-name">MCX Eve</span>
          </div>
          <div class="rb-session-seg ${isNymex ? 'active' : ''} is-prime" title="US NYMEX Pit Open (${nymexOpenStr} IST) · High NYMEX Volatility">
            <span class="seg-time">${nymexOpenStr}</span>
            <span class="seg-name">NYMEX</span>
          </div>
          <div class="rb-session-seg ${isNgMark ? 'active' : ''}" title="MCX closing stretch (23:00–23:30 IST)">
            <span class="seg-time">23:00</span>
            <span class="seg-name">MCX Close</span>
          </div>
          ` : isXauInst ? `
          <div class="rb-session-seg ${isXauMark ? 'active' : ''}" title="Gold Daily Mark Window (01:30–02:30 IST)">
            <span class="seg-time">01:30</span>
            <span class="seg-name">Mark</span>
          </div>
          <div class="rb-session-seg ${isAsia ? 'active' : ''} is-prime" title="Asia / Tokyo Bullion Open (05:30 IST)">
            <span class="seg-time">05:30</span>
            <span class="seg-name">Asia</span>
          </div>
          <div class="rb-session-seg ${isLon ? 'active' : ''} is-prime" title="London Bullion / LBMA Open (${lonOpenStr} IST)">
            <span class="seg-time">${lonOpenStr}</span>
            <span class="seg-name">London</span>
          </div>
          <div class="rb-session-seg ${isComexOpen || isNy ? 'active' : ''} is-prime" title="US COMEX / NY Bullion Open (${comexOpenStr} IST)">
            <span class="seg-time">${comexOpenStr}</span>
            <span class="seg-name">COMEX/NY</span>
          </div>
          <div class="rb-session-seg ${isLonClose ? 'active' : ''}" title="LBMA / London Close Fix · ${fmtHm(lonCloseStart)}–${fmtHm(lonCloseEnd)} IST">
            <span class="seg-time">${fmtHm(lonCloseStart)}</span>
            <span class="seg-name">LBMA Fix</span>
          </div>
          ` : `
          <div class="rb-session-seg ${isNySettleMark ? 'active' : ''}" title="Dev mark Fib — US close / CME settle (16:00–17:00 ET = ${fmtHm(ethNyMarkMins)}–${fmtHm(ethNyMarkEndMins)} IST)">
            <span class="seg-time">${fmtHm(ethNyMarkMins)}</span>
            <span class="seg-name">Mark Fib</span>
          </div>
          <div class="rb-session-seg ${isAsia ? 'active' : ''}" title="Asia Time Trio 05:30 IST — crypto clock, not a second Fib box">
            <span class="seg-time">05:30</span>
            <span class="seg-name">Asia Time Trio</span>
          </div>
          <div class="rb-session-seg ${isLon ? 'active' : ''}" title="London cash hours (${lonOpenStr} IST)">
            <span class="seg-time">${lonOpenStr}</span>
            <span class="seg-name">London</span>
          </div>
          <div class="rb-session-seg ${isNy ? 'active' : ''}" title="US cash open (${nyOpenStr} IST)">
            <span class="seg-time">${nyOpenStr}</span>
            <span class="seg-name">US Open</span>
          </div>
          `}
        </div>

        ${(isNiftyInst || (isNgInst && !isBinanceWeekendNg)) ? `
        <!-- Instrument-specific prime windows (NSE/BSE / Weekday MCX). -->
        <div style="margin-top: 14px; padding-top: 10px; border-top: 1px solid rgba(255,255,255,0.06);">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom: 8px;">
            <span style="font-size: 11px; font-weight: 700; color: #94a3b8; text-transform: uppercase; letter-spacing: 0.04em;">Session Timing Windows</span>
            <span style="font-size: 10.5px; color: #64748b;">${prime.isUserIst ? 'Times in IST' : `Times in IST &amp; your ${prime.userTzName} timezone`}</span>
          </div>
          <div class="rb-prime-windows-grid">
            ${prime.allWindows.map(w => `
              <div class="rb-prime-win-card ${w.isCurrent ? 'active' : ''}">
                <div class="win-card-top">
                  <span>${w.name}</span>
                  ${w.badge ? `<span class="win-best-badge">${w.badge}</span>` : ''}
                </div>
                <div class="win-card-times">
                  <strong>${w.startStrIst}–${w.endStrIst} IST</strong>
                  ${!w.isUserIst ? `<span class="win-local-time">(${w.localStart}–${w.localEnd} ${w.userTzName})</span>` : ''}
                </div>
                <div class="win-card-edge">${w.winRate}</div>
                <div style="font-size: 10px; color: #94a3b8; line-height: 1.35; margin: 2px 0;">${w.rule}</div>
                <div class="win-card-status">${w.statusBadge}</div>
              </div>
            `).join('')}
          </div>
        </div>
        ` : `
        <div style="margin-top: 12px; padding-top: 10px; border-top: 1px solid rgba(255,255,255,0.06); font-size: 11.5px; color: #94a3b8; line-height: 1.45;">
          <strong style="color:#cbd5e1;">${instUpper} boxes:</strong> one mark Fib at <strong>${fmtHm(ethNyMarkMins)}–${fmtHm(ethNyMarkEndMins)} IST</strong> (16:00–17:00 ET settle).
          Asia <strong>05:30</strong>, London <strong>${lonOpenStr}</strong>, US <strong>${nyOpenStr}</strong> are session liquidity clocks — not extra Fib boxes.
        </div>
        `}
      </div>
    `;

    // 4. Key Levels Matrix (3-Column clean grid)
    const markTag = isNiftyInst ? '09:15–09:20 Fib (5m)' : (isMcxInst && !isBinanceWeekendNg) ? '09:00 Mark Fib' : `${fmtHm(ethNyMarkMins)} Mark Fib`;
    const advFbFib = (isNiftyInst && o.advancedFibs?.firstBar?.fibs) ? o.advancedFibs.firstBar.fibs : null;
    const markHiDisp = advFbFib ? advFbFib.f1 : o.currentBand?.high;
    const markLoDisp = advFbFib ? advFbFib.f0 : o.currentBand?.low;
    const markMidLoDisp = advFbFib ? Math.min(advFbFib.f44, advFbFib.f56) : (o.currentBand?.pob ? o.currentBand.pob.low : (o.currentBand?.f44 != null ? Math.min(o.currentBand.f44, o.currentBand.f56) : null));
    const markMidHiDisp = advFbFib ? Math.max(advFbFib.f44, advFbFib.f56) : (o.currentBand?.pob ? o.currentBand.pob.high : (o.currentBand?.f44 != null ? Math.max(o.currentBand.f44, o.currentBand.f56) : null));
    const markMedDisp = advFbFib ? advFbFib.median : (o.currentBand?.f50 ?? o.currentBand?.mid);
    const sess1Tag = isMcxInst ? 'MCX Day H/L' : isNiftyInst ? `${idxExch} Morning H/L` : 'Asia H/L';
    const sess2Tag = isMcxInst ? 'MCX Eve H/L' : isNiftyInst ? `${idxExch} Midday H/L` : 'London H/L';
    const sess3Tag = isMcxInst ? 'NYMEX H/L' : isXauInst ? 'COMEX/NY H/L' : isNiftyInst ? `${idxExch} Session H/L` : 'NY H/L';
    const levelsMatrixHtml = `
      <div class="rb-levels-matrix">
        <div class="rb-levels-col">
          <div class="col-title">📌 Session Extremes</div>
          <div class="level-row"><span>${sess1Tag}:</span> <strong>${this._fmt(o.refs?.asiaHigh)} / ${this._fmt(o.refs?.asiaLow)}</strong></div>
          <div class="level-row"><span>${sess2Tag}:</span> <strong>${this._fmt(o.refs?.londonHigh)} / ${this._fmt(o.refs?.londonLow)}</strong></div>
          <div class="level-row"><span>${sess3Tag}:</span> <strong>${this._fmt(o.refs?.nyHigh)} / ${this._fmt(o.refs?.nyLow)}</strong></div>
        </div>
        <div class="rb-levels-col">
          <div class="col-title">🧲 Equilibrium Anchors</div>
          <div class="level-row"><span>${markTag}:</span> <strong>${this._fmt(markHiDisp)} / ${this._fmt(markLoDisp)}</strong></div>
          <div class="level-row"><span>Mark mid-zone (44–56%):</span> <strong>${markMidLoDisp != null ? `${this._fmt(markMidLoDisp)} – ${this._fmt(markMidHiDisp)}` : '—'}</strong></div>
          <div class="level-row"><span>Mark median (50%):</span> <strong>${this._fmt(markMedDisp)}</strong></div>
          <div class="level-row"><span>${firstRedTag} session box:</span> <strong>${this._fmt(o.firstRed1h?.high)} / ${this._fmt(o.firstRed1h?.low)}</strong></div>
        </div>
        <div class="rb-levels-col">
          <div class="col-title">🎯 Macro Targets &amp; Swings</div>
          <div class="level-row"><span>Prior Day (PDH/PDL):</span> <strong>${this._fmt(o.refs?.priorDayHigh)} / ${this._fmt(o.refs?.priorDayLow)}</strong></div>
          <div class="level-row"><span>5m Swing H/L:</span> <strong>${this._fmt(o.refs?.prevSwingHigh)} / ${this._fmt(o.refs?.prevSwingLow)}</strong></div>
          ${activePob?.pobLo != null ? `<div class="level-row"><span>5m mid-zone (${activePob.xCandle?.sessionLabel || '5m'}):</span> <strong>${this._fmt(activePob.pobLo)} – ${this._fmt(activePob.pobHi)}</strong></div>` : `<div class="level-row"><span>Pivot (CPR):</span> <strong>${this._fmt((o.cpr || o.playbook?.cpr)?.pivot)}</strong></div>`}
          <div class="level-row"><span>EMA 10 / 30:</span> <strong>${r.emaAgree || 'Agree'}</strong></div>
        </div>
      </div>
    `;

    return `
      ${feedWarnHtml}
      ${chartHtml}
      <div class="rb-action ${a.cls}" style="margin: 8px 0;">
        ${actionContentHtml}
      </div>
      ${timelineHtml}
      ${levelsMatrixHtml}
    `;
  },

  /** Bars per clock-hour on this timeframe */
  _barsPerHour(tf) {
    if (tf === '5m') return 12;
    if (tf === '15m') return 4;
    if (tf === '30m') return 2;
    if (tf === '1h') return 1;
    return 4;
  },

  /**
   * X-axis step for the *visible* bar window (updates on zoom/pan).
   * Fixed full-series steps made labels vanish when the zoom window
   * didn't land on those indices.
   */
  _xTickStepForRange(visibleCount, compact) {
    const maxLabels = compact ? 5 : 8;
    const v = Math.max(1, visibleCount | 0);
    return Math.max(1, Math.ceil(v / maxLabels));
  },

  _fmtAxisTick(ts, prevTs, compact) {
    const d = new Date(ts);
    const time = d.toLocaleTimeString(undefined, {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    const dayChanged = !prevTs || new Date(prevTs).toDateString() !== d.toDateString();
    if (dayChanged) {
      const day = d.toLocaleDateString(undefined, {
        month: 'short',
        day: 'numeric',
      });
      // Single line on phones — multi-line ticks collide on a narrow canvas
      return compact ? `${day}` : `${day} ${time}`;
    }
    return time;
  },

  /** Dynamic conversion of local market time to IST minute-of-day with DST tracking. */
  _getSessionOpenMins(ts = Date.now(), timeZone = 'America/New_York', targetHour = 9, targetMinute = 30) {
    try {
      const d = new Date(ts);
      const dIso = new Date(d.toLocaleString('en-US', { timeZone }));
      const dUtc = new Date(d.toLocaleString('en-US', { timeZone: 'UTC' }));
      const diffHours = (dUtc - dIso) / (3600 * 1000);
      const istMins = targetHour * 60 + targetMinute + Math.round(diffHours * 60) + (5 * 60 + 30);
      return ((istMins % 1440) + 1440) % 1440;
    } catch (_) {
      return (targetHour * 60 + targetMinute);
    }
  },

  /** UTC ms when `hour:minute` occurs in `timeZone` on calendar `dayStr` (YYYY-MM-DD in that zone). */
  _zonedClockToUtc(dayStr, timeZone, hour, minute) {
    if (typeof RedBarTrend !== 'undefined' && typeof RedBarTrend.zonedClockToUtc === 'function') {
      return RedBarTrend.zonedClockToUtc(dayStr, timeZone, hour, minute);
    }
    const targetHm = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
    const base = Date.parse(`${dayStr}T12:00:00Z`);
    let lo = base - 36 * 3600 * 1000;
    let hi = base + 36 * 3600 * 1000;
    const fmtDay = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    const fmtHm = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    while (hi - lo > 30 * 1000) {
      const mid = Math.floor((lo + hi) / 2);
      const d = new Date(mid);
      const day = fmtDay.format(d);
      const hm = fmtHm.format(d);
      if (day < dayStr || (day === dayStr && hm < targetHm)) lo = mid;
      else hi = mid;
    }
    return hi;
  },

  _zonedDayStr(ts, timeZone) {
    if (typeof RedBarTrend !== 'undefined' && typeof RedBarTrend.zonedDay === 'function') {
      return RedBarTrend.zonedDay(ts, timeZone);
    }
    return new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(ts));
  },

  /**
   * Collect open/close markers in the visible candle window.
   * t0/t1 are first/last bar OPEN times — extend end by barMs so a session
   * open on the forming 1H candle (e.g. London 07:00:12 vs bar 07:00:00) is kept.
   */
  _sessionMarkersInRange(t0, t1, sessions, barMs = 30 * 60 * 1000) {
    const out = [];
    if (!sessions || !sessions.length || t1 <= t0) return out;
    const pad = 48 * 3600 * 1000;
    const winStart = t0;
    const winEnd = t1 + Math.max(barMs, 60 * 1000);
    for (const s of sessions) {
      const tz = s.timeZone || 'UTC';
      const [oH, oM] = s.open || [0, 0];
      const [cH, cM] = s.close || [0, 0];
      // Walk calendar days covering the visible window (in that zone)
      const days = new Set();
      for (let t = t0 - pad; t <= t1 + pad; t += 12 * 3600 * 1000) {
        days.add(this._zonedDayStr(t, tz));
      }
      days.add(this._zonedDayStr(t0, tz));
      days.add(this._zonedDayStr(t1, tz));
      for (const day of days) {
        const openTs = this._zonedClockToUtc(day, tz, oH, oM);
        const closeTs = this._zonedClockToUtc(day, tz, cH, cM);
        if (openTs >= winStart && openTs < winEnd) {
          out.push({ ts: openTs, kind: 'open', label: s.label, color: s.color || '#94a3b8' });
        }
        if (closeTs >= winStart && closeTs < winEnd) {
          out.push({ ts: closeTs, kind: 'close', label: s.label, color: s.color || '#94a3b8' });
        }
      }
    }
    return out.sort((a, b) => a.ts - b.ts);
  },

  _barMs(times) {
    if (!times || times.length < 2) return 30 * 60 * 1000;
    // Median step — more stable than times[1]-times[0] when the window starts on a gap
    const steps = [];
    for (let i = 1; i < Math.min(times.length, 24); i++) {
      const d = times[i] - times[i - 1];
      if (d > 0) steps.push(d);
    }
    if (!steps.length) return 30 * 60 * 1000;
    steps.sort((a, b) => a - b);
    return steps[Math.floor(steps.length / 2)];
  },

  /**
   * Map a session open/close timestamp onto a candle index.
   * Prefer the bar that CONTAINS the event (open <= ts < open+barMs) so 1H
   * still shows London/US even when the open isn't exactly on a candle open.
   */
  _nearestBarIndex(times, ts) {
    if (!times.length) return -1;
    const barMs = this._barMs(times);

    // 1) Bar that contains the event
    for (let i = 0; i < times.length; i++) {
      if (times[i] <= ts && ts < times[i] + barMs) return i;
    }

    // 2) Nearest open within ~one bar (covers edge / gap cases)
    let best = 0;
    let bestDist = Math.abs(times[0] - ts);
    for (let i = 1; i < times.length; i++) {
      const d = Math.abs(times[i] - ts);
      if (d < bestDist) {
        best = i;
        bestDist = d;
      }
    }
    if (bestDist > barMs * 1.05) return -1;
    return best;
  },

  _sessionPlugin() {
    return {
      id: 'rbSessions',
      afterDraw(chart) {
        const markers = chart.$rbSessionMarks;
        const times = chart.$rbTimes;
        if (!markers || !markers.length || !times || !times.length) return;
        const xScale = chart.scales.x;
        const area = chart.chartArea;
        if (!xScale || !area) return;
        const ctx = chart.ctx;
        const self = chart.$rbUI;
        if (!self) return;

        const plotW = area.right - area.left;
        const compact = !!chart.$rbCompact;
        // Session opens (solid + label) and closes (thin dashed)
        const list = markers;
        const minLineGap = compact ? 10 : 6;
        const minLabelGap = compact ? 42 : 28;
        const showLabels = plotW >= (compact ? 280 : 200);
        let lastLineX = -Infinity;
        let lastLabelX = -Infinity;

        ctx.save();
        for (const m of list) {
          const idx = self._nearestBarIndex(times, m.ts);
          if (idx < 0) continue;
          const x = xScale.getPixelForValue(idx);
          if (!Number.isFinite(x) || x < area.left - 2 || x > area.right + 2) continue;
          // Allow overlapping session labels on the last (forming) bar — don't skip London
          const onLastBar = idx >= times.length - 1;
          if (!onLastBar && x - lastLineX < minLineGap) continue;
          lastLineX = x;

          ctx.strokeStyle = m.color;
          ctx.globalAlpha = compact
            ? (m.kind === 'open' ? 0.7 : 0.35)
            : (m.kind === 'open' ? 0.9 : 0.5);
          ctx.lineWidth = m.kind === 'open' ? (compact ? 1.5 : 2) : 1;
          ctx.setLineDash(m.kind === 'open' ? [] : [4, 4]);
          ctx.beginPath();
          ctx.moveTo(x, area.top);
          ctx.lineTo(x, area.bottom);
          ctx.stroke();
          ctx.setLineDash([]);

          if (!showLabels || m.kind !== 'open') continue;
          if (!onLastBar && x - lastLabelX < minLabelGap) continue;
          lastLabelX = x;

          ctx.globalAlpha = 0.95;
          ctx.fillStyle = m.color;
          ctx.font = compact
            ? '700 9px Outfit, system-ui, sans-serif'
            : '700 10px Outfit, system-ui, sans-serif';
          ctx.textAlign = onLastBar ? 'right' : 'center';
          ctx.textBaseline = 'top';
          const tag = compact ? String(m.label || '').slice(0, 1) : `${m.label}`;
          const tx = onLastBar ? Math.min(x, area.right - 4) : x;
          ctx.fillText(tag, tx, area.top + 2);
        }
        ctx.restore();
      },
    };
  },

  /** Draw OHLC candles on top of the line chart (EMA + levels stay as lines). */
  _candlePlugin() {
    return {
      id: 'rbCandles',
      afterDatasetsDraw(chart) {
        const bars = chart.$rbBars;
        if (!bars || !bars.length) return;
        const xScale = chart.scales.x;
        const yScale = chart.scales.y;
        const area = chart.chartArea;
        if (!xScale || !yScale || !area) return;
        const ctx = chart.ctx;
        const n = bars.length;
        const slot = n > 1
          ? Math.abs(xScale.getPixelForValue(1) - xScale.getPixelForValue(0))
          : 8;
        const bodyW = Math.max(3.5, Math.min(slot * 0.78, 18));

        ctx.save();
        ctx.beginPath();
        ctx.rect(area.left, area.top, area.right - area.left, area.bottom - area.top);
        ctx.clip();
        const isRenko = chart.$rbChartMode === 'renko';

        if (isRenko) {
          // Bars are already buildRenkoSeries bricks (same engine as the gate)
          for (let i = 0; i < n; i++) {
            const b = bars[i];
            const x = xScale.getPixelForValue(i);
            if (!Number.isFinite(x)) continue;
            const yO = yScale.getPixelForValue(b.o);
            const yC = yScale.getPixelForValue(b.c);
            const isUp = b.dir === 1 || b.c >= b.o;
            const color = isUp ? '#22c55e' : '#ef4444';
            const top = Math.min(yO, yC);
            const h = Math.max(4, Math.abs(yC - yO));

            ctx.fillStyle = color;
            ctx.fillRect(x - bodyW / 2, top, bodyW, h);
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.55)';
            ctx.lineWidth = 1;
            ctx.strokeRect(x - bodyW / 2, top, bodyW, h);
          }
        } else {
          for (let i = 0; i < n; i++) {
            const b = bars[i];
            const x = xScale.getPixelForValue(i);
            if (!Number.isFinite(x)) continue;
            const yO = yScale.getPixelForValue(b.o);
            const yC = yScale.getPixelForValue(b.c);
            const yH = yScale.getPixelForValue(b.h);
            const yL = yScale.getPixelForValue(b.l);
            const up = b.c >= b.o;
            const color = up ? '#22c55e' : '#ef4444';

            ctx.strokeStyle = color;
            ctx.lineWidth = 1.25;
            ctx.beginPath();
            ctx.moveTo(x, yH);
            ctx.lineTo(x, yL);
            ctx.stroke();

            const top = Math.min(yO, yC);
            const h = Math.max(1, Math.abs(yC - yO));
            ctx.fillStyle = color;
            ctx.fillRect(x - bodyW / 2, top, bodyW, h);
          }
        }

        // Fib Magnet Equilibrium Pull candle badge (Context Tell)
        if (chart.$rbFibMagnet && (chart.$rbFibMagnet.state === 'PULL_ACTIVE' || chart.$rbFibMagnet.state === 'ENTER') && chart.$rbTimes && chart.$rbTimes.length) {
          const fm = chart.$rbFibMagnet;
          let matchIdx = -1;
          if (fm.candleTime) {
            matchIdx = chart.$rbTimes.findIndex((t) => Math.abs(t - fm.candleTime) < 30000);
          }
          const targetIdx = matchIdx >= 0 ? matchIdx : n - 1;
          const pxX = xScale.getPixelForValue(targetIdx);
          const isBuy = fm.side === 'LONG';
          const targetBar = bars[targetIdx] || bars[n - 1];
          if (targetBar && Number.isFinite(pxX)) {
            const yEdge = isBuy ? yScale.getPixelForValue(targetBar.l) : yScale.getPixelForValue(targetBar.h);
            if (Number.isFinite(yEdge)) {
              const badgeY = isBuy ? Math.min(area.bottom - 12, yEdge + 18) : Math.max(area.top + 12, yEdge - 18);
              ctx.save();
              ctx.font = 'bold 9px Outfit, system-ui, sans-serif';
              const text = isBuy ? '🧲 FIB PULL ↑' : '🧲 FIB PULL ↓';
              const tw = ctx.measureText(text).width;
              ctx.fillStyle = 'rgba(14, 165, 233, 0.90)';
              ctx.beginPath();
              if (typeof ctx.roundRect === 'function') {
                ctx.roundRect(pxX - tw / 2 - 5, badgeY - 8, tw + 10, 16, 3);
              } else {
                ctx.rect(pxX - tw / 2 - 5, badgeY - 8, tw + 10, 16);
              }
              ctx.fill();
              ctx.fillStyle = '#ffffff';
              ctx.textAlign = 'center';
              ctx.textBaseline = 'middle';
              ctx.fillText(text, pxX, badgeY);
              ctx.restore();
            }
          }
        }

        // Session Tell Badge (Liquidity Sweeps & Session Tells)
        if (chart.$rbSessionTell && chart.$rbSessionTell.badge && chart.$rbTimes && chart.$rbTimes.length) {
          const st = chart.$rbSessionTell;
          if (st.id && !st.id.includes('magnet') && (st.id.includes('sweep') || st.id.includes('pump') || st.id.includes('dump'))) {
            let matchIdx = -1;
            if (st.candleTime) {
              matchIdx = chart.$rbTimes.findIndex((t) => Math.abs(t - st.candleTime) < 30000);
            }
            const targetIdx = matchIdx >= 0 ? matchIdx : n - 1;
            const pxX = xScale.getPixelForValue(targetIdx);
            const isBull = st.type === 'bullish';
            const isBear = st.type === 'bearish';
            const targetBar = bars[targetIdx] || bars[n - 1];
            if (targetBar && Number.isFinite(pxX)) {
              const yEdge = isBull ? yScale.getPixelForValue(targetBar.l) : yScale.getPixelForValue(targetBar.h);
              if (Number.isFinite(yEdge)) {
                const yOff = (chart.$rbFibMagnet && (chart.$rbFibMagnet.state === 'PULL_ACTIVE' || chart.$rbFibMagnet.state === 'ENTER')) ? 34 : 18;
                const badgeY = isBull ? Math.min(area.bottom - 12, yEdge + yOff) : Math.max(area.top + 12, yEdge - yOff);
                ctx.save();
                ctx.font = 'bold 9px Outfit, system-ui, sans-serif';
                const text = st.badge;
                const tw = ctx.measureText(text).width;
                ctx.fillStyle = isBull ? 'rgba(16, 185, 129, 0.95)' : isBear ? 'rgba(239, 68, 68, 0.95)' : 'rgba(14, 165, 233, 0.95)';
                ctx.beginPath();
                if (typeof ctx.roundRect === 'function') {
                  ctx.roundRect(pxX - tw / 2 - 5, badgeY - 8, tw + 10, 16, 3);
                } else {
                  ctx.rect(pxX - tw / 2 - 5, badgeY - 8, tw + 10, 16);
                }
                ctx.fill();
                ctx.fillStyle = '#ffffff';
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';
                ctx.fillText(text, pxX, badgeY);
                ctx.restore();
              }
            }
          }
        }
        ctx.restore();
      },
    };
  },

  _isFibStyle(rowOrStyle) {
    const s = typeof rowOrStyle === 'string'
      ? rowOrStyle
      : (rowOrStyle?.readout?.bandStyle || rowOrStyle?.instrument?.bandStyle || rowOrStyle?.bandStyle);
    return s === 'sessionFib' || s === 'istFib0230';
  },

  _bandZonesPlugin() {
    return {
      id: 'rbBandZones',
      beforeDatasetsDraw(chart) {
        const bands = chart.$rbDayBands;
        if (!bands || !bands.length) return;
        const xScale = chart.scales.x;
        const yScale = chart.scales.y;
        const area = chart.chartArea;
        if (!xScale || !yScale || !area) return;
        const ctx = chart.ctx;
        const n = bands.length;
        const lastIdx = chart.$rbBars ? chart.$rbBars.length - 1 : null;
        const barStep = (lastIdx != null && lastIdx > 0)
          ? Math.abs(xScale.getPixelForValue(1) - xScale.getPixelForValue(0))
          : 10;
        const padX = Number.isFinite(barStep) ? Math.max(3, Math.min(10, barStep * 0.42)) : 4;

        ctx.save();
        for (let i = 0; i < n; i++) {
          const b = bands[i];
          if (b.high == null || b.low == null || b.i0 == null) continue;
          const i1 = b.i1 != null
            ? b.i1
            : (bands[i + 1]?.i0 != null ? bands[i + 1].i0 : lastIdx);
          if (i1 == null) continue;

          let x0 = xScale.getPixelForValue(b.i0);
          let x1 = (i === n - 1 && lastIdx != null && i1 >= lastIdx)
            ? area.right
            : xScale.getPixelForValue(i1);
          if (![x0, x1].every(Number.isFinite)) continue;
          const halfStep = Number.isFinite(barStep) ? barStep / 2 : padX;
          if (b.iMarkStart != null) x0 -= halfStep;
          if (i < n - 1 && bands[i + 1]?.iMarkStart != null) x1 -= halfStep;
          if (x1 < x0) { const t = x0; x0 = x1; x1 = t; }
          if (x1 < area.left || x0 > area.right) continue;
          x0 = Math.max(x0, area.left);
          x1 = Math.min(x1, area.right);
          if (x1 <= x0) continue;

          if (chart.$rbAdvancedFibs?.enabled && (b.style === 'sessionFib' || b.style === 'istFib0230')) {
            // Advanced Fibs (Sagar intraday medians) replaces the legacy sessionFib box for intraday highway clarity
            continue;
          }

          const isFib = (b.style === 'sessionFib' || b.style === 'istFib0230') && b.f44 != null;
          const age = 0.4 + ((i + 1) / n) * 0.55;
          ctx.globalAlpha = age;

          if (isFib) {
            const zones = [
              { lo: b.f0, hi: b.f44, fill: 'rgba(249, 115, 22, 0.22)' },   // orange
              { lo: b.f44, hi: b.f56, fill: 'rgba(74, 222, 128, 0.20)' },  // green mid
              { lo: b.f56, hi: b.f1, fill: 'rgba(148, 163, 184, 0.22)' },  // grey
            ];
            for (const z of zones) {
              if (z.lo == null || z.hi == null) continue;
              const yA = yScale.getPixelForValue(z.hi);
              const yB = yScale.getPixelForValue(z.lo);
              if (![yA, yB].every(Number.isFinite)) continue;
              const top = Math.min(yA, yB);
              const h = Math.max(1, Math.abs(yB - yA));
              ctx.fillStyle = z.fill;
              ctx.fillRect(x0, top, x1 - x0, h);
            }
            const lines = [
              { v: b.f1, c: 'rgba(148, 163, 184, 0.95)' },
              { v: b.f56, c: 'rgba(74, 222, 128, 0.85)' },
              { v: b.f50, c: 'rgba(56, 189, 248, 0.9)' },
              { v: b.f44, c: 'rgba(74, 222, 128, 0.85)' },
              { v: b.f0, c: 'rgba(249, 115, 22, 0.95)' },
            ];
            ctx.setLineDash([]);
            for (const ln of lines) {
              if (ln.v == null) continue;
              const y = yScale.getPixelForValue(ln.v);
              if (!Number.isFinite(y)) continue;
              ctx.strokeStyle = ln.c;
              ctx.lineWidth = ln.v === b.f50 ? 1.25 : 1;
              ctx.beginPath();
              ctx.moveTo(x0, y);
              ctx.lineTo(x1, y);
              ctx.stroke();
            }
            ctx.setLineDash([]);
            // Bracket the anchor mark-window candle(s) (02:30–03:30 IST) at the left edge
            // so you can see the exact candle(s) whose High & Low wicks define the Fib box.
            if (b.iMarkEnd != null && b.iMarkStart != null && b.iMarkEnd >= b.iMarkStart) {
              const half = Number.isFinite(barStep) ? barStep / 2 : padX;
              const xm0 = Math.max(area.left, xScale.getPixelForValue(b.iMarkStart) - half);
              const xm1 = Math.min(area.right, xScale.getPixelForValue(b.iMarkEnd) + half);
              const yHi = yScale.getPixelForValue(b.f1 ?? b.high);
              const yLo = yScale.getPixelForValue(b.f0 ?? b.low);
              if ([xm0, xm1, yHi, yLo].every(Number.isFinite) && xm1 > xm0) {
                const topY = Math.min(yHi, yLo);
                const boxH = Math.max(2, Math.abs(yLo - yHi));
                const boxW = Math.max(6, xm1 - xm0);
                ctx.save();
                ctx.globalAlpha = 1;
                ctx.strokeStyle = 'rgba(250, 204, 21, 0.75)';
                ctx.lineWidth = 1.2;
                ctx.setLineDash([]);
                ctx.strokeRect(xm0, topY, boxW, boxH);
                if (b.t0 != null && b.t1 != null) {
                  const hm = (t) => new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
                  ctx.font = 'bold 9px Outfit, system-ui, sans-serif';
                  ctx.fillStyle = 'rgba(250, 204, 21, 0.95)';
                  ctx.textAlign = 'left';
                  ctx.textBaseline = 'top';
                  ctx.fillText(`Mark Fib ${hm(b.t0)}–${hm(b.t1)}`, xm0 + 2, topY + boxH + 2);
                }
                ctx.restore();
              }
            }
          } else {
            const palette = [
              { fill: 'rgba(168, 85, 247, 0.22)', stroke: 'rgba(168, 85, 247, 0.85)', mid: 'rgba(196, 181, 253, 0.7)' },
              { fill: 'rgba(249, 115, 22, 0.20)', stroke: 'rgba(249, 115, 22, 0.85)', mid: 'rgba(253, 186, 116, 0.7)' },
            ];
            const col = palette[i % 2];
            const yHi = yScale.getPixelForValue(b.high);
            const yLo = yScale.getPixelForValue(b.low);
            if (![yHi, yLo].every(Number.isFinite)) continue;
            const top = Math.min(yHi, yLo);
            const h = Math.max(2, Math.abs(yLo - yHi));
            ctx.fillStyle = col.fill;
            ctx.fillRect(x0, top, x1 - x0, h);
            ctx.strokeStyle = col.stroke;
            ctx.lineWidth = 1.35;
            ctx.strokeRect(x0, top, x1 - x0, h);
            if (b.mid != null) {
              const yM = yScale.getPixelForValue(b.mid);
              if (Number.isFinite(yM)) {
                ctx.strokeStyle = col.mid;
                ctx.setLineDash([]);
                ctx.beginPath();
                ctx.moveTo(x0, yM);
                ctx.lineTo(x1, yM);
                ctx.stroke();
                ctx.setLineDash([]);
              }
            }
          }
          ctx.globalAlpha = 1;
        }
        ctx.restore();
      },
    };
  },

  /**
   * Most recent prior Fib box (Yesterday's locked 02:30 IST Mark Box):
   * 1. Ultra-transparent ghost corridor (4% opacity) with subtle dashed lines across into today's trend.
   * 2. Left-side margin badges with green dot (High), cyan dot (Mid), red dot (Low) + exact price.
   */
  _priorFibPlugin() {
    return {
      id: 'rbPriorFib',
      beforeDatasetsDraw() {
        // Hover dotted prior Fib box removed per user preference for a clean chart.
        return;
      },

      afterDraw() {
        // Left-margin H/Mid/L pills removed to keep chart margin clean.
        return;
      },
    };
  },

  /** Mahakaal First-Red Box (5m on NSE/BSE, 30m on BTC/ETH) + ±1x..4x Red-Bar Height lines across all chart timeframes. */
  _firstRed1hPlugin() {
    return {
      id: 'rbFirstRed1h',
      afterDatasetsDraw(chart) {
        if (chart.$rbShowFirstRed === false) return;
        const red = chart.$rbFirstRed1h || chart.$rbChartFirstRed;
        if (!red || red.isMarkWindow || red.high == null || red.low == null) return;
        const xScale = chart.scales.x;
        const yScale = chart.scales.y;
        const area = chart.chartArea;
        if (!yScale || !area) return;
        const compact = !!chart.$rbCompact;
        const d = chart.$rbDecimals ?? 2;

        let x0 = area.left;
        const times = chart.$rbTimes;
        const barStep = (Array.isArray(times) && times.length > 1 && xScale)
          ? Math.abs(xScale.getPixelForValue(1) - xScale.getPixelForValue(0))
          : 0;
        const half = Number.isFinite(barStep) ? barStep / 2 : 0;
        if (xScale && Array.isArray(times) && times.length && red.t != null) {
          if (red.t > times[0]) {
            const firstIdx = times.findIndex((t) => t >= red.t - 1000);
            if (firstIdx >= 0) {
              const px = xScale.getPixelForValue(firstIdx);
              if (Number.isFinite(px)) x0 = Math.max(area.left, px - half);
            }
          }
        }
        if (x0 >= area.right) return;

        const yHi = yScale.getPixelForValue(red.high);
        const yLo = yScale.getPixelForValue(red.low);
        if (!Number.isFinite(yHi) || !Number.isFinite(yLo)) return;

        const ctx = chart.ctx;
        ctx.save();

        // Mahakaal Red Bar Zone extending from the Red Bar forward (translucent rose box + crisp H/L borders)
        const topY = Math.min(yHi, yLo);
        const boxH = Math.max(2, Math.abs(yLo - yHi));
        ctx.fillStyle = 'rgba(244, 63, 94, 0.08)';
        ctx.fillRect(x0, topY, area.right - x0, boxH);

        const rLbl = chart.$rbFirstRedLabel || chart.$rbChartFirstRedLabel || '5M';
        const height = Math.max(0, red.high - red.low);
        const mid = (red.high + red.low) / 2;
        const fmtV = (v) => Number(v).toFixed(d === 0 ? 0 : (v % 1 === 0 ? 0 : d));

        const levels = [
          { v: red.high, style: 'rgba(244, 63, 94, 0.55)', w: 1.25, dash: [], txt: `${rLbl} Red H ${fmtV(red.high)}`, pos: 'top' },
          { v: mid, style: 'rgba(250, 204, 21, 0.28)', w: 0.9, dash: [], txt: `50% ${fmtV(mid)}`, pos: 'top' },
          { v: red.low, style: 'rgba(244, 63, 94, 0.55)', w: 1.25, dash: [], txt: `${rLbl} Red L ${fmtV(red.low)}`, pos: 'bot' },
        ];
        ctx.font = compact
          ? 'bold 8px Outfit, system-ui, sans-serif'
          : 'bold 9px Outfit, system-ui, sans-serif';
        for (const lv of levels) {
          if (lv.v == null) continue;
          const y = yScale.getPixelForValue(lv.v);
          if (!Number.isFinite(y) || y < area.top + 4 || y > area.bottom - 4) continue;
          ctx.strokeStyle = lv.style;
          ctx.lineWidth = lv.w;
          ctx.setLineDash(lv.dash);
          ctx.beginPath();
          ctx.moveTo(x0, y);
          ctx.lineTo(area.right, y);
          ctx.stroke();

          ctx.fillStyle = lv.style;
          ctx.textAlign = 'left';
          ctx.textBaseline = lv.pos === 'bot' ? 'top' : 'bottom';
          ctx.fillText(lv.txt, x0 + 6, lv.pos === 'bot' ? y + 2 : y - 2);
        }
        // SMART Forward Targets (2) + Stepped Mahakaal 1x Red-Bar Height shelves
        const isHovering = Boolean(chart.tooltip?._active?.length || chart.$rbHoveredRedShelves);
        const bars = Array.isArray(chart.$rbBars) ? chart.$rbBars : [];
        if (height > 0 && bars.length) {
          const shelves = [];
          let maxStepUp = 0;
          let maxStepDn = 0;
          const startBar = (red.t != null && Array.isArray(times))
            ? Math.max(0, times.findIndex((t) => t >= red.t - 1000))
            : 0;
          shelves.push({ v: red.high + height, startIdx: startBar, reached: false, dir: 1, step: 1 });
          shelves.push({ v: red.low - height, startIdx: startBar, reached: false, dir: -1, step: 1 });

          for (let k = startBar; k < bars.length; k++) {
            const b = bars[k];
            while (maxStepUp < 12 && b.c > red.high + maxStepUp * height) {
              maxStepUp++;
              const prevShelf = shelves.find((s) => s.dir === 1 && s.step === maxStepUp);
              if (prevShelf) prevShelf.reached = true;
              if (maxStepUp < 12) {
                shelves.push({ v: red.high + (maxStepUp + 1) * height, startIdx: k, reached: false, dir: 1, step: maxStepUp + 1 });
              }
            }
            while (maxStepDn < 12 && b.c < red.low - maxStepDn * height) {
              maxStepDn++;
              const prevShelf = shelves.find((s) => s.dir === -1 && s.step === maxStepDn);
              if (prevShelf) prevShelf.reached = true;
              if (maxStepDn < 12) {
                shelves.push({ v: red.low - (maxStepDn + 1) * height, startIdx: k, reached: false, dir: -1, step: maxStepDn + 1 });
              }
            }
          }

          // Resting chart: SMART Forward Targets (next 2 pending Orange + latest reached Green/Red).
          // Hovering: show up to last 3 reached + next 2 pending (never 17 stacked lines).
          const reachedKeep = isHovering ? -3 : -1;
          const lastUpReached = shelves.filter((s) => s.dir === 1 && s.reached).slice(reachedKeep);
          const next2Up = shelves.filter((s) => s.dir === 1 && !s.reached).slice(0, 2);
          const lastDnReached = shelves.filter((s) => s.dir === -1 && s.reached).slice(reachedKeep);
          const next2Dn = shelves.filter((s) => s.dir === -1 && !s.reached).slice(0, 2);
          const visibleShelves = [...lastUpReached, ...next2Up, ...lastDnReached, ...next2Dn];

          for (const sh of visibleShelves) {
            const y = yScale.getPixelForValue(sh.v);
            if (!Number.isFinite(y) || y < area.top + 4 || y > area.bottom - 4) continue;
            let sx = x0;
            if (xScale && sh.startIdx >= 0 && sh.startIdx < bars.length) {
              const px = xScale.getPixelForValue(sh.startIdx);
              if (Number.isFinite(px)) sx = Math.max(area.left, px - half);
            }
            if (sx >= area.right) continue;

            const col = sh.dir === 1
              ? (sh.reached ? 'rgba(34, 197, 94, 0.78)' : 'rgba(34, 197, 94, 0.36)')
              : (sh.reached ? 'rgba(239, 68, 68, 0.78)' : 'rgba(239, 68, 68, 0.36)');
            ctx.strokeStyle = col;
            ctx.lineWidth = sh.reached ? 1.25 : 1;
            ctx.setLineDash([]);
            ctx.beginPath();
            ctx.moveTo(sx, y);
            ctx.lineTo(area.right, y);
            ctx.stroke();

            const tag = `${sh.dir === 1 ? '+' : '-'}${sh.step}× ${fmtV(sh.v)}`;
            ctx.font = compact ? '600 8px Outfit, system-ui, sans-serif' : '600 9px Outfit, system-ui, sans-serif';
            const tw = ctx.measureText(tag).width;
            const px = area.right - tw - 14;
            const py = sh.dir === 1 ? y - 14 : y + 2;
            ctx.fillStyle = 'rgba(15, 23, 42, 0.72)';
            ctx.fillRect(px, py, tw + 8, 12);
            ctx.fillStyle = sh.dir === 1
              ? (sh.reached ? '#4ade80' : 'rgba(134, 239, 172, 0.85)')
              : (sh.reached ? '#f87171' : 'rgba(252, 165, 165, 0.85)');
            ctx.textAlign = 'right';
            ctx.textBaseline = 'top';
            ctx.fillText(tag, area.right - 10, py + 1.5);
          }
        }

        // Trikal IST Candle Windows (12:30-13:00 IST Blue & 17:30-18:00 IST Purple) on Global 24h markets
        const instIdUp = String(chart.$rbInstId || '').toUpperCase();
        const isGlobal24h = ['BTC', 'ETH', 'XAU'].includes(instIdUp);
        if (isGlobal24h && bars.length && Array.isArray(times) && xScale) {
          if (!chart.$rbIstFmt) {
            chart.$rbIstFmt = new Intl.DateTimeFormat('en-GB', {
              timeZone: 'Asia/Kolkata',
              year: 'numeric',
              month: '2-digit',
              day: '2-digit',
              hour: '2-digit',
              minute: '2-digit',
              hour12: false,
            });
          }
          const trikalSlots = [
            { hm: '12:30', label: '12:30 Time Trio', col: '#38bdf8', fill: 'rgba(56, 189, 248, 0.10)', stroke: 'rgba(56, 189, 248, 0.50)' },
            { hm: '17:30', label: '17:30 Time Trio', col: '#a855f7', fill: 'rgba(168, 85, 247, 0.10)', stroke: 'rgba(168, 85, 247, 0.50)' },
          ];
          const latestBySlot = {};
          for (let k = Math.max(0, bars.length - 180); k < bars.length; k++) {
            const tMs = times[k];
            if (!tMs) continue;
            const parts = chart.$rbIstFmt.formatToParts(new Date(tMs));
            const mp = Object.fromEntries(parts.map((p) => [p.type, p.value]));
            const hm = `${mp.hour}:${mp.minute}`;
            if (hm === '12:30' || hm === '17:30') {
              const endMs = tMs + 30 * 60 * 1000;
              let h = bars[k].h;
              let l = bars[k].l;
              let endIdx = k;
              for (let j = k + 1; j < bars.length && times[j] < endMs; j++) {
                h = Math.max(h, bars[j].h);
                l = Math.min(l, bars[j].l);
                endIdx = j;
              }
              latestBySlot[hm] = { startIdx: k, endIdx, h, l };
            }
          }
          for (const sl of trikalSlots) {
            const win = latestBySlot[sl.hm];
            if (!win || win.h <= win.l) continue;
            const px0 = xScale.getPixelForValue(win.startIdx);
            const px1 = xScale.getPixelForValue(win.endIdx);
            const pyT = yScale.getPixelForValue(win.h);
            const pyB = yScale.getPixelForValue(win.l);
            if (!Number.isFinite(px0) || !Number.isFinite(pyT) || !Number.isFinite(pyB)) continue;
            const bx0 = Math.max(area.left, px0 - half);
            const bx1 = Math.min(area.right, Math.max(bx0 + 6, (Number.isFinite(px1) ? px1 + half : bx0 + half * 2)));
            if (bx1 <= area.left || bx0 >= area.right) continue;
            ctx.fillStyle = sl.fill;
            ctx.fillRect(bx0, pyT, bx1 - bx0, Math.max(2, pyB - pyT));
            ctx.strokeStyle = sl.stroke;
            ctx.lineWidth = 1.1;
            ctx.setLineDash([]);
            ctx.strokeRect(bx0, pyT, bx1 - bx0, Math.max(2, pyB - pyT));

            const mid50 = (win.h + win.l) / 2;
            const pyM = yScale.getPixelForValue(mid50);
            if (Number.isFinite(pyM) && pyM > area.top + 4 && pyM < area.bottom - 4) {
              ctx.strokeStyle = sl.stroke;
              ctx.setLineDash([3, 3]);
              ctx.beginPath();
              ctx.moveTo(bx0, pyM);
              ctx.lineTo(area.right, pyM);
              ctx.stroke();
              ctx.fillStyle = sl.col;
              ctx.font = '600 9.5px Outfit, system-ui, sans-serif';
              ctx.textAlign = 'left';
              ctx.textBaseline = 'bottom';
              ctx.fillText(`${sl.label} 50%`, bx0 + 4, pyM - 2);
            }
          }
        }
        ctx.setLineDash([]);
        ctx.restore();
      },
    };
  },

  /**
   * Advanced NIFTY Strat 1: first-bar / red / gap medians + sandwich no-trade band.
   */
  _advancedFibPlugin() {
    return {
      id: 'rbAdvancedFibs',
      afterDatasetsDraw(chart) {
        const adv = chart.$rbAdvancedFibs;
        if (!adv || !adv.enabled) return;
        const yScale = chart.scales.y;
        const xScale = chart.scales.x;
        const area = chart.chartArea;
        if (!yScale || !xScale || !area) return;
        const ctx = chart.ctx;
        const compact = !!chart.$rbCompact;
        const d = chart.$rbDecimals ?? 2;
        const fmt = (v) => Number(v).toFixed(d === 0 ? 0 : (v % 1 === 0 ? 0 : d));
        ctx.save();

        // First-bar Fib box intentionally omitted (Mahakaal view uses only the First Red Bar box + ±1x..Nx lines).

        // Sandwich fill between first-bar median and red-bar median
        if (adv.sandwich && adv.sandwich.lo != null && adv.sandwich.hi != null) {
          const yHi = yScale.getPixelForValue(adv.sandwich.hi);
          const yLo = yScale.getPixelForValue(adv.sandwich.lo);
          if ([yHi, yLo].every(Number.isFinite)) {
            const top = Math.min(yHi, yLo);
            const h = Math.max(2, Math.abs(yLo - yHi));
            ctx.fillStyle = 'rgba(56, 189, 248, 0.06)';
            ctx.fillRect(area.left, top, area.right - area.left, h);
          }
        }

        // Full-width dashed anchor lines (Red mid, Highway 50%, Gap mid, Prior mid) omitted to keep chart clean;
        // all equilibrium anchor values remain in the Equilibrium Anchors panel below.
        ctx.restore();
      },
    };
  },

  /**
   * Dr. Devendra Pratap Singh Setup 1: 5m Session X-Candle POB (0.44–0.56) corridor & Anchor Low (0.0) overlay.
   */
  _pobPlugin() {
    return {
      id: 'rbPobCorridor',
      afterDatasetsDraw(chart) {
        const pob = chart.$rbPobReject;
        if (!pob || (!pob.watching && !pob.triggered && pob.status !== 'await_retest')) return;
        if (pob.pobHi == null || pob.pobLo == null) return;
        const xScale = chart.scales.x;
        const yScale = chart.scales.y;
        const area = chart.chartArea;
        if (!yScale || !area) return;
        const ctx = chart.ctx;
        const compact = !!chart.$rbCompact;

        let x0 = area.left;
        const times = chart.$rbTimes;
        const xT = pob.xCandle?.t;
        if (xScale && Array.isArray(times) && times.length && xT != null && xT > times[0]) {
          const firstIdx = times.findIndex((t) => t >= xT - 15 * 60000);
          if (firstIdx >= 0) {
            const px = xScale.getPixelForValue(firstIdx);
            if (Number.isFinite(px)) x0 = Math.max(area.left, px);
          }
        }
        if (x0 >= area.right) return;

        const yHi = yScale.getPixelForValue(pob.pobHi);
        const yLo = yScale.getPixelForValue(pob.pobLo);
        if (!Number.isFinite(yHi) || !Number.isFinite(yLo)) return;

        ctx.save();
        const top = Math.min(yHi, yLo);
        const h = Math.max(2, Math.abs(yLo - yHi));
        ctx.fillStyle = pob.triggered ? 'rgba(244, 63, 94, 0.14)' : 'rgba(168, 85, 247, 0.12)';
        ctx.fillRect(x0, top, area.right - x0, h);

        // POB corridor dashed lines omitted to keep chart clean (POB levels remain in the status banner).
        ctx.restore();
      },
    };
  },

  _defaultObSettings() {
    return {
      enabled: false,
      strength: 5,
      originBars: 12,
      atrPeriod: 14,
      minBodyAtr: 0.8,
      strictSweep: false,
      sweepWindow: 20,
      minQuality: 65,
      maxHistorical: 180,
      maxFreshPerDir: 3,
      showMitigated: false,
    };
  },

  _getObSettings() {
    const d = this._defaultObSettings();
    try {
      const raw = localStorage.getItem('trendrunner_ob_settings_v1');
      if (!raw) return d;
      return { ...d, ...JSON.parse(raw) };
    } catch (_) {
      return d;
    }
  },

  _saveObSettings(cfg) {
    try {
      localStorage.setItem('trendrunner_ob_settings_v1', JSON.stringify(cfg));
    } catch (_) {}
  },

  _detectOrderBlocks(bars, cfg) {
    if (!cfg?.enabled || !Array.isArray(bars) || bars.length < 30) return [];
    const n = bars.length;
    const L = Math.max(2, cfg.strength || 5);
    const originLim = Math.max(2, cfg.originBars || 12);
    const atrP = Math.max(5, cfg.atrPeriod || 14);
    const minBodyAtr = Math.max(0.1, cfg.minBodyAtr || 0.8);
    const sweepWin = Math.max(5, cfg.sweepWindow || 20);
    const minQual = Math.max(0, cfg.minQuality || 65);
    const maxHist = Math.max(10, cfg.maxHistorical || 180);
    const maxFresh = Math.max(1, cfg.maxFreshPerDir || 3);

    const atr = new Array(n).fill(0);
    let trSum = 0;
    for (let i = 0; i < n; i++) {
      const tr = i === 0
        ? (bars[i].h - bars[i].l)
        : Math.max(bars[i].h - bars[i].l, Math.abs(bars[i].h - bars[i - 1].c), Math.abs(bars[i].l - bars[i - 1].c));
      if (i < atrP) {
        trSum += tr;
        atr[i] = trSum / (i + 1);
      } else {
        atr[i] = (atr[i - 1] * (atrP - 1) + tr) / atrP;
      }
    }

    let lastSwHi = null;
    let lastSwLo = null;
    const zones = [];

    for (let i = L * 2; i < n; i++) {
      const pIdx = i - L;
      let isSwHi = true;
      let isSwLo = true;
      for (let k = pIdx - L; k <= pIdx + L; k++) {
        if (k === pIdx) continue;
        if (bars[k].h > bars[pIdx].h) isSwHi = false;
        if (bars[k].l < bars[pIdx].l) isSwLo = false;
      }
      if (isSwHi) lastSwHi = { idx: pIdx, price: bars[pIdx].h };
      if (isSwLo) lastSwLo = { idx: pIdx, price: bars[pIdx].l };

      const b = bars[i];
      const curAtr = atr[i] || (b.h - b.l) || 1;
      const body = Math.abs(b.c - b.o);
      const bodyRatio = body / curAtr;

      if (lastSwHi && b.c > lastSwHi.price && bodyRatio >= minBodyAtr) {
        let swept = false;
        const swStart = Math.max(0, i - sweepWin);
        let priorLow = Infinity;
        for (let k = swStart; k < i - 1; k++) if (bars[k].l < priorLow) priorLow = bars[k].l;
        for (let k = Math.max(0, i - 4); k <= i; k++) if (bars[k].l <= priorLow) swept = true;
        if (!cfg.strictSweep || swept) {
          let obIdx = -1;
          for (let k = i - 1; k >= Math.max(0, i - originLim); k--) {
            if (bars[k].c < bars[k].o) { obIdx = k; break; }
          }
          if (obIdx < 0) {
            obIdx = i - 1;
            for (let k = i - 1; k >= Math.max(0, i - originLim); k--) {
              if (bars[k].l < bars[obIdx].l) obIdx = k;
            }
          }
          const ob = bars[obIdx];
          const dispScore = Math.min(45, (bodyRatio / minBodyAtr) * 25);
          const cleanScore = (ob.c < ob.o ? 25 : 10) + (swept ? 30 : 15);
          const qual = Math.round(Math.min(100, dispScore + cleanScore));
          if (qual >= minQual) {
            zones.push({ dir: 'BULL', idx: obIdx, t: ob.t, high: ob.h, low: ob.l, quality: qual, mitigated: false });
          }
        }
        lastSwHi = null;
      }

      if (lastSwLo && b.c < lastSwLo.price && bodyRatio >= minBodyAtr) {
        let swept = false;
        const swStart = Math.max(0, i - sweepWin);
        let priorHigh = -Infinity;
        for (let k = swStart; k < i - 1; k++) if (bars[k].h > priorHigh) priorHigh = bars[k].h;
        for (let k = Math.max(0, i - 4); k <= i; k++) if (bars[k].h >= priorHigh) swept = true;
        if (!cfg.strictSweep || swept) {
          let obIdx = -1;
          for (let k = i - 1; k >= Math.max(0, i - originLim); k--) {
            if (bars[k].c > bars[k].o) { obIdx = k; break; }
          }
          if (obIdx < 0) {
            obIdx = i - 1;
            for (let k = i - 1; k >= Math.max(0, i - originLim); k--) {
              if (bars[k].h > bars[obIdx].h) obIdx = k;
            }
          }
          const ob = bars[obIdx];
          const dispScore = Math.min(45, (bodyRatio / minBodyAtr) * 25);
          const cleanScore = (ob.c > ob.o ? 25 : 10) + (swept ? 30 : 15);
          const qual = Math.round(Math.min(100, dispScore + cleanScore));
          if (qual >= minQual) {
            zones.push({ dir: 'BEAR', idx: obIdx, t: ob.t, high: ob.h, low: ob.l, quality: qual, mitigated: false });
          }
        }
        lastSwLo = null;
      }
    }

    const trimmed = zones.slice(-maxHist);
    for (const z of trimmed) {
      for (let k = z.idx + 1; k < n; k++) {
        if (z.dir === 'BULL' && bars[k].c < z.low) { z.mitigated = true; z.mitigatedAtT = bars[k].t; break; }
        if (z.dir === 'BEAR' && bars[k].c > z.high) { z.mitigated = true; z.mitigatedAtT = bars[k].t; break; }
      }
    }
    const freshBull = trimmed.filter((z) => !z.mitigated && z.dir === 'BULL').slice(-maxFresh);
    const freshBear = trimmed.filter((z) => !z.mitigated && z.dir === 'BEAR').slice(-maxFresh);
    const past = cfg.showMitigated ? trimmed.filter((z) => z.mitigated).slice(-12) : [];
    return [...past, ...freshBull, ...freshBear];
  },

  _orderBlockPlugin() {
    return {
      id: 'rbOrderBlocks',
      afterDatasetsDraw(chart) {
        const zones = chart.$rbOrderBlocks;
        if (!Array.isArray(zones) || !zones.length) return;
        const xScale = chart.scales.x;
        const yScale = chart.scales.y;
        const area = chart.chartArea;
        if (!xScale || !yScale || !area) return;
        const times = chart.$rbTimes || [];
        const ctx = chart.ctx;
        const d = chart.$rbDecimals ?? 2;
        ctx.save();
        ctx.beginPath();
        ctx.rect(area.left, area.top, area.right - area.left, area.bottom - area.top);
        ctx.clip();
        const offTop = [];
        const offBot = [];
        for (const z of zones) {
          let x0 = area.left;
          if (times.length && z.t != null) {
            const idx = times.findIndex((t) => t >= z.t - 1000);
            if (idx >= 0) {
              const px = xScale.getPixelForValue(idx);
              if (Number.isFinite(px)) x0 = Math.max(area.left, px);
            }
          }
          if (x0 >= area.right) continue;
          let x1 = area.right;
          if (z.mitigated && z.mitigatedAtT != null && times.length) {
            const mIdx = times.findIndex((t) => t >= z.mitigatedAtT - 1000);
            if (mIdx >= 0) {
              const mPx = xScale.getPixelForValue(mIdx);
              if (Number.isFinite(mPx)) x1 = Math.min(area.right, mPx);
            }
          }
          if (x1 <= area.left + 4) continue;
          x1 = Math.max(x0 + 8, x1);
          const yHi = yScale.getPixelForValue(z.high);
          const yLo = yScale.getPixelForValue(z.low);
          if (!Number.isFinite(yHi) || !Number.isFinite(yLo)) continue;
          const rawTop = Math.min(yHi, yLo);
          const rawBot = Math.max(yHi, yLo);
          const isBull = z.dir === 'BULL';

          if (!z.mitigated && rawBot < area.top) {
            offTop.push(z);
            continue;
          }
          if (!z.mitigated && rawTop > area.bottom) {
            offBot.push(z);
            continue;
          }

          const rawH = rawBot - rawTop;
          const boxH = Math.max(6, rawH);
          const topY = rawH < 6 ? (rawTop + rawH / 2 - 3) : rawTop;
          if (z.mitigated) {
            ctx.fillStyle = isBull ? 'rgba(34, 197, 94, 0.12)' : 'rgba(244, 63, 94, 0.12)';
            ctx.strokeStyle = isBull ? 'rgba(74, 222, 128, 0.60)' : 'rgba(251, 113, 133, 0.60)';
            ctx.lineWidth = 1.2;
            ctx.setLineDash([4, 3]);
          } else {
            ctx.fillStyle = isBull ? 'rgba(34, 197, 94, 0.24)' : 'rgba(244, 63, 94, 0.24)';
            ctx.strokeStyle = isBull ? '#22c55e' : '#f43f5e';
            ctx.lineWidth = 1.6;
            ctx.setLineDash([]);
          }
          ctx.fillRect(x0, topY, x1 - x0, boxH);
          ctx.strokeRect(x0, topY, x1 - x0, boxH);
          ctx.setLineDash([]);

          const obW = z.high - z.low;
          const obWStr = obW >= 10 ? `${Math.round(obW)}p` : `${obW.toFixed(d)}`;
          const lbl = z.mitigated
            ? `${isBull ? 'Bull' : 'Bear'} OB (Mit)`
            : `${isBull ? 'Bull OB' : 'Bear OB'} Q${z.quality} (${Number(z.low).toFixed(d)}–${Number(z.high).toFixed(d)} · ${obWStr})`;
          ctx.font = 'bold 10px Inter, system-ui, sans-serif';
          const tw = ctx.measureText(lbl).width + 8;
          const lx = Math.min(x1 - tw - 4, area.right - tw - 6);
          const ly = Math.max(area.top + 2, Math.min(area.bottom - 16, topY + 2));
          if (lx >= x0) {
            ctx.fillStyle = 'rgba(15, 23, 42, 0.82)';
            ctx.fillRect(lx, ly, tw, 14);
            ctx.fillStyle = isBull ? (z.mitigated ? '#86efac' : '#4ade80') : (z.mitigated ? '#fda4af' : '#fb7185');
            ctx.textAlign = 'left';
            ctx.fillText(lbl, lx + 4, ly + 10.5);
          }
        }

        const drawEdgePills = (list, yPos, arrow) => {
          if (!list.length) return;
          let curX = area.left + 8;
          ctx.font = 'bold 10px Inter, system-ui, sans-serif';
          for (const z of list.slice(0, 3)) {
            const isBull = z.dir === 'BULL';
            const txt = `${arrow} ${isBull ? 'Bull' : 'Bear'} OB ${Number(z.low).toFixed(d)}–${Number(z.high).toFixed(d)}`;
            const w = ctx.measureText(txt).width + 10;
            if (curX + w > area.right - 140) break;
            ctx.fillStyle = 'rgba(15, 23, 42, 0.90)';
            ctx.strokeStyle = isBull ? '#22c55e' : '#f43f5e';
            ctx.lineWidth = 1;
            ctx.fillRect(curX, yPos, w, 16);
            ctx.strokeRect(curX, yPos, w, 16);
            ctx.fillStyle = isBull ? '#4ade80' : '#fb7185';
            ctx.textAlign = 'left';
            ctx.fillText(txt, curX + 5, yPos + 11.5);
            curX += w + 6;
          }
        };
        drawEdgePills(offTop, area.top + 4, '▲');
        drawEdgePills(offBot, area.bottom - 20, '▼');
        ctx.restore();
      },
    };
  },

  /**
   * Dr. Devendra Pratap Singh Setup 3: 30m 5 EMA Rubber Band overlay (Barricade & 30m 5 EMA Target).
   */
  _setup3Plugin() {
    return {
      id: 'rbSetup3',
      afterDatasetsDraw(chart) {
        const s3 = chart.$rbSetup3;
        const hl = chart.$rbHoveredHorizLine;
        const hasS3 = !!(s3 && (s3.primed || s3.triggered));
        if (!hasS3 && !hl) return;
        const yScale = chart.scales.y;
        const area = chart.chartArea;
        if (!yScale || !area) return;
        const ctx = chart.ctx;
        const compact = !!chart.$rbCompact;
        const d = chart.$rbDecimals ?? 2;
        const hovId = hl?.id;

        ctx.save();
        ctx.font = compact
          ? 'bold 8.5px Outfit, system-ui, sans-serif'
          : 'bold 9.5px Outfit, system-ui, sans-serif';

        if (hasS3) {
          const yB = (s3.barricade != null && Number.isFinite(s3.barricade))
            ? yScale.getPixelForValue(s3.barricade)
            : null;
          const yEma = (s3.ema5 != null && Number.isFinite(s3.ema5))
            ? yScale.getPixelForValue(s3.ema5)
            : null;
          const closeTogether = (yB != null && yEma != null && Math.abs(yB - yEma) < 18);

          // 1. Barricade level line (Amber dotted) — label aligned on the RIGHT near live candles
          if (yB != null && Number.isFinite(yB) && yB >= area.top && yB <= area.bottom) {
            const isHov = hovId === 's3_barricade';
            ctx.strokeStyle = isHov ? 'rgba(251, 191, 36, 1)' : 'rgba(251, 191, 36, 0.85)';
            ctx.lineWidth = isHov ? 2.4 : 1.35;
            ctx.setLineDash(isHov ? [6, 3] : [4, 3]);
            ctx.beginPath();
            ctx.moveTo(area.left, yB);
            ctx.lineTo(area.right, yB);
            ctx.stroke();

            const labelB = `🚧 Barricade ${Number(s3.barricade).toFixed(d === 0 ? 0 : (s3.barricade % 1 === 0 ? 0 : d))}`;
            ctx.fillStyle = isHov ? '#fde68a' : 'rgba(251, 191, 36, 0.96)';
            ctx.textAlign = 'right';
            // If Barricade and 5 EMA lines are very close, place the upper label above its line and lower label below its line
            const putBelow = closeTogether && yB > yEma;
            ctx.textBaseline = putBelow ? 'top' : 'bottom';
            ctx.fillText(labelB, area.right - 8, putBelow ? yB + 3 : yB - 3);
          }

          // 2. 30m 5 EMA Target line (Cyan dashed) — label aligned on the RIGHT near live candles
          if (yEma != null && Number.isFinite(yEma) && yEma >= area.top && yEma <= area.bottom) {
            const isHov = hovId === 's3_ema5';
            ctx.strokeStyle = isHov ? 'rgba(56, 189, 248, 1)' : 'rgba(56, 189, 248, 0.85)';
            ctx.lineWidth = isHov ? 2.4 : 1.35;
            ctx.setLineDash(isHov ? [8, 3] : [6, 4]);
            ctx.beginPath();
            ctx.moveTo(area.left, yEma);
            ctx.lineTo(area.right, yEma);
            ctx.stroke();

            const labelEma = `🧲 30m 5 EMA Target ${Number(s3.ema5).toFixed(d === 0 ? 0 : (s3.ema5 % 1 === 0 ? 0 : d))}`;
            ctx.fillStyle = isHov ? '#bae6fd' : 'rgba(56, 189, 248, 0.96)';
            ctx.textAlign = 'right';
            const putBelow = closeTogether && yEma >= yB;
            ctx.textBaseline = putBelow ? 'top' : 'bottom';
            ctx.fillText(labelEma, area.right - 8, putBelow ? yEma + 3 : yEma - 3);
          }
        }

        // 3. If user is hovering ANY horizontal setup/level line, draw a crisp highlight line + floating badge at cursor
        if (hl && Number.isFinite(hl.value)) {
          const yH = yScale.getPixelForValue(hl.value);
          if (Number.isFinite(yH) && yH >= area.top - 2 && yH <= area.bottom + 2) {
            let xL = area.left;
            const hTimes = chart.$rbTimes;
            const xScale = chart.scales.x;
            if (hl.startT != null && xScale && Array.isArray(hTimes) && hTimes.length > 1 && hl.startT > hTimes[0]) {
              const si = hTimes.findIndex((t) => t >= hl.startT - 1000);
              if (si >= 0) {
                const half = Math.abs(xScale.getPixelForValue(1) - xScale.getPixelForValue(0)) / 2;
                const px = xScale.getPixelForValue(si) - half;
                if (Number.isFinite(px)) xL = Math.max(area.left, px);
              }
            }
            ctx.strokeStyle = hl.color || '#38bdf8';
            ctx.lineWidth = 2.2;
            ctx.setLineDash([6, 3]);
            ctx.beginPath();
            ctx.moveTo(xL, yH);
            ctx.lineTo(area.right, yH);
            ctx.stroke();
            ctx.setLineDash([]);

            const pillText = `${hl.title}: ${Number(hl.value).toFixed(d)} (${hl.diffStr})`;
            ctx.font = compact
              ? 'bold 9.5px Outfit, system-ui, sans-serif'
              : 'bold 10.5px Outfit, system-ui, sans-serif';
            const tw = ctx.measureText(pillText).width;
            const padX = 8;
            const boxW = tw + padX * 2;
            const boxH = compact ? 18 : 20;
            const rawX = Number.isFinite(hl.evX) ? hl.evX - boxW / 2 : (area.left + area.right - boxW) / 2;
            const boxX = Math.max(area.left + 6, Math.min(area.right - boxW - 6, rawX));
            const boxY = (yH - boxH - 6 >= area.top + 4) ? (yH - boxH - 6) : (yH + 6);

            ctx.fillStyle = 'rgba(15, 23, 42, 0.96)';
            ctx.strokeStyle = hl.color || '#38bdf8';
            ctx.lineWidth = 1.4;
            ctx.beginPath();
            if (typeof ctx.roundRect === 'function') {
              ctx.roundRect(boxX, boxY, boxW, boxH, 5);
            } else {
              ctx.rect(boxX, boxY, boxW, boxH);
            }
            ctx.fill();
            ctx.stroke();

            ctx.fillStyle = '#f8fafc';
            ctx.textAlign = 'left';
            ctx.textBaseline = 'middle';
            ctx.fillText(pillText, boxX + padX, boxY + boxH / 2);
          }
        }

        ctx.setLineDash([]);
        ctx.restore();
      },
    };
  },

  /**
   * Price markers on the RIGHT Y-axis (TradingView-style) — replaces chart-wide dotted levels.
   */
  _levelTagsPlugin() {
    return {
      id: 'rbLevelTags',
      afterDraw(chart) {
        const tags = chart.$rbLevelTags;
        if (!tags || !tags.length) return;
        const yScale = chart.scales.y;
        const area = chart.chartArea;
        if (!yScale || !area) return;
        const ctx = chart.ctx;
        const placedRight = [];
        const placedLeft = [];
        const compact = !!chart.$rbCompact;
        const minGap = compact ? 16 : 14;
        const axisX = area.right;

        ctx.save();
        ctx.font = compact
          ? '600 9px Outfit, system-ui, sans-serif'
          : '600 10px Outfit, system-ui, sans-serif';
        for (const t of tags) {
          if (t.value == null || !Number.isFinite(t.value)) continue;
          const isLeft = t.side === 'left';
          const placed = isLeft ? placedLeft : placedRight;
          let y = yScale.getPixelForValue(t.value);
          if (!Number.isFinite(y)) continue;
          if (y < area.top - 2 || y > area.bottom + 2) continue;
          y = Math.max(area.top + 8, Math.min(area.bottom - 8, y));
          for (let guard = 0; guard < 8; guard++) {
            let hit = false;
            for (const py of placed) {
              if (Math.abs(y - py) < minGap) {
                y += (y >= py ? minGap : -minGap);
                hit = true;
                break;
              }
            }
            if (!hit) break;
            y = Math.max(area.top + 8, Math.min(area.bottom - 8, y));
          }
          placed.push(y);

          const vNum = Number(t.value);
          const price = Math.abs(vNum) < 20 ? vNum.toFixed(2) : Math.abs(vNum) < 500 ? vNum.toFixed(1) : vNum.toFixed(0);
          // Compact: short labels drawn INSIDE the plot (no dead right gutter)
          const shortName = compact
            ? ({ STOP: 'STP', '1:1 TP': '1:1', '1:2': '1:2', '1:3 TP': '1:3', EXIT: 'TP', '1H RED': '1R', MED: 'Med', '5m HI': '5↑', '5m LO': '5↓', 'SWG HI': 'SwH', 'SWG LO': 'SwL', PDH: 'PDH', PDL: 'PDL', 'ASIA HI': 'A↑', 'ASIA LO': 'A↓', 'LON HI': 'L↑', 'LON LO': 'L↓', 'NY HI': 'NY↑', 'NY LO': 'NY↓', R: 'R', S: 'S' }[t.name] || t.name)
            : t.name;
          const label = `${shortName} ${price}`;
          const padX = compact ? 3 : 5;
          const tw = ctx.measureText(label).width;
          const boxW = tw + padX * 2;
          const boxH = compact ? 13 : 15;
          const x = isLeft
            ? area.left + (compact ? 4 : 6)
            : Math.max(area.left + 2, Math.min(axisX + (compact ? 2 : 4), chart.width - boxW - 2));

          // Short tick from the axis edge into the pill
          ctx.strokeStyle = t.color || '#e2e8f0';
          ctx.globalAlpha = 0.7;
          ctx.lineWidth = 1.5;
          ctx.setLineDash([]);
          ctx.beginPath();
          if (isLeft) {
            ctx.moveTo(area.left, y);
            ctx.lineTo(x, y);
          } else {
            ctx.moveTo(axisX - 6, y);
            ctx.lineTo(x, y);
          }
          ctx.stroke();
          ctx.globalAlpha = 1;

          // Opaque base so Y-axis scale numbers underneath don't bleed through the pill
          ctx.fillStyle = '#0b1120';
          ctx.beginPath();
          if (typeof ctx.roundRect === 'function') {
            ctx.roundRect(x, y - boxH / 2, boxW, boxH, 3);
          } else {
            ctx.rect(x, y - boxH / 2, boxW, boxH);
          }
          ctx.fill();

          ctx.fillStyle = t.bg || 'rgba(15, 23, 42, 0.94)';
          ctx.strokeStyle = t.color || '#e2e8f0';
          ctx.lineWidth = t.dashed ? 1.15 : 1;
          ctx.setLineDash(t.dashed ? [3, 2] : []);
          ctx.beginPath();
          if (typeof ctx.roundRect === 'function') {
            ctx.roundRect(x, y - boxH / 2, boxW, boxH, 3);
          } else {
            ctx.rect(x, y - boxH / 2, boxW, boxH);
          }
          ctx.fill();
          ctx.stroke();
          ctx.setLineDash([]);

          ctx.fillStyle = t.color || '#e2e8f0';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.fillText(label, x + padX, y);
        }

        // Crosshair vertical line + highlighted time pill on X-axis for hovered candle
        const active = chart.tooltip?._active;
        const times = chart.$rbTimes;
        if (Array.isArray(active) && active.length && Array.isArray(times)) {
          const act = active[0];
          const idx = act.index ?? act.dataIndex;
          const px = act.element?.x;
          const ts = idx != null ? times[idx] : null;
          if (Number.isFinite(px) && ts && px >= area.left && px <= area.right) {
            ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
            ctx.lineWidth = 1;
            ctx.setLineDash([3, 3]);
            ctx.beginPath();
            ctx.moveTo(px, area.top);
            ctx.lineTo(px, area.bottom);
            ctx.stroke();
            ctx.setLineDash([]);

            const dt = new Date(ts);
            const tStr = dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
            const dStr = dt.toLocaleDateString([], { day: 'numeric', month: 'short' });
            const xLbl = `${dStr} ${tStr}`;
            ctx.font = compact ? '600 9px Outfit, system-ui, sans-serif' : '600 10px Outfit, system-ui, sans-serif';
            const xtw = ctx.measureText(xLbl).width;
            const xPad = 6;
            const xW = xtw + xPad * 2;
            const xH = compact ? 15 : 17;
            const xBoxX = Math.max(area.left + 2, Math.min(area.right - xW - 2, px - xW / 2));
            const xBoxY = area.bottom + 2;

            ctx.fillStyle = '#1e293b';
            ctx.strokeStyle = '#38bdf8';
            ctx.lineWidth = 1;
            ctx.beginPath();
            if (typeof ctx.roundRect === 'function') ctx.roundRect(xBoxX, xBoxY, xW, xH, 3);
            else ctx.rect(xBoxX, xBoxY, xW, xH);
            ctx.fill();
            ctx.stroke();

            ctx.fillStyle = '#f8fafc';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(xLbl, xBoxX + xW / 2, xBoxY + xH / 2 + 0.5);
          }
        }
        ctx.restore();
      },
    };
  },

  _getPrimeWindowStatus(nowMs = Date.now(), instId = null) {
    const d = new Date(nowMs);
    const utcMins = d.getUTCHours() * 60 + d.getUTCMinutes() + (d.getUTCSeconds() / 60);
    const istMins = (utcMins + 330) % 1440;

    const formatLocal = (istMinute) => {
      const utcMinute = (istMinute - 330 + 1440) % 1440;
      const ref = new Date(nowMs);
      ref.setUTCHours(Math.floor(utcMinute / 60), Math.round(utcMinute % 60), 0, 0);
      return ref.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
    };

    const isUserIst = (() => {
      try {
        return new Date().getTimezoneOffset() === -330;
      } catch (_) {
        return false;
      }
    })();

    const userTzName = (() => {
      try {
        const parts = new Intl.DateTimeFormat([], { timeZoneName: 'short' }).formatToParts(new Date(nowMs));
        const val = parts.find((p) => p.type === 'timeZoneName')?.value;
        if (val) return val;
        if (isUserIst) return 'IST';
        const offset = new Date().getTimezoneOffset();
        const h = -Math.floor(offset / 60);
        const m = Math.abs(offset % 60);
        return `GMT${h >= 0 ? '+' : ''}${h}${m ? ':' + m : ''}`;
      } catch (_) {
        return isUserIst ? 'IST' : 'Local';
      }
    })();

    const nyOpenMins = this._getSessionOpenMins(nowMs, 'America/New_York', 9, 30);
    const lonOpenMins = this._getSessionOpenMins(nowMs, 'Europe/London', 8, 0);
    const fmtMins = (m) => `${String(Math.floor(((m % 1440) + 1440) % 1440 / 60)).padStart(2, '0')}:${String(((m % 1440) + 1440) % 1440 % 60).padStart(2, '0')}`;

    const instUpper = String(instId || this.activeInstrument()?.id || '').toUpperCase();
    const isNifty = ['NIFTY', 'BANKNIFTY', 'SENSEX'].includes(instUpper);
    const isSensex = instUpper === 'SENSEX';
    const exchTag = isSensex ? 'BSE' : 'NSE';
    const isXau = instUpper === 'XAU';
    const isNg = ['NG', 'CRUDEOIL'].includes(instUpper);
    const isCrude = instUpper === 'CRUDEOIL';
    const comexOpenMins = this._getSessionOpenMins(nowMs, 'America/New_York', 8, 30);
    const nymexOpenMins = this._getSessionOpenMins(nowMs, 'America/New_York', 9, 0);
    const windows = isNifty ? [
      {
        id: 'nse_open',
        name: `${exchTag} Open · mid-zone & leave`,
        code: `${exchTag} OPEN`,
        startIstMins: 555,   // 09:15 IST
        endIstMins: 735,     // 12:15 IST
        startStrIst: '09:15',
        endStrIst: '12:15',
        winRate: 'High-interest open',
        headline: '09:15 open candle · mid-zone & leave',
        rule: 'First 5m opposing @ 09:15 → retest mid-zone 44–56 → SHORT reject, or 5m first-red leave / medians'
      },
      {
        id: 'nse_hunt',
        name: 'Afternoon liquidity window',
        code: '12:45',
        startIstMins: 735,   // 12:15 IST
        endIstMins: 795,     // 13:15 IST
        startStrIst: '12:15',
        endStrIst: '13:15',
        winRate: 'Stop-hunt window',
        headline: 'Midday liquidity sweep',
        rule: 'Prefer flat morning scalps by ~12:45; morning high/low often hunted before afternoon expansion'
      },
      {
        id: 'nse_close',
        name: `${exchTag} Open Mark Window`,
        code: 'OPEN FIB',
        startIstMins: 555,   // 09:15 IST
        endIstMins: 560,     // 09:20 IST
        startStrIst: '09:15',
        endStrIst: '09:20',
        winRate: 'Fib 0–1 Anchor',
        headline: `Opening 5m Fib anchor (09:15–09:20 IST)`,
        rule: `High/Low wicks of 09:15–09:20 IST lock Fib 0, mid-zone 44–56, and Fib 1 for today's ${exchTag} session`
      }
    ] : isNg ? [
      {
        id: 'mcx_open',
        name: 'MCX Morning Open · Mark & Leave',
        code: 'MCX DAY',
        startIstMins: 540,   // 09:00 IST
        endIstMins: 720,     // 12:00 IST
        startStrIst: '09:00',
        endStrIst: '12:00',
        winRate: 'Morning open',
        headline: 'MCX 09:00–09:30 Mark Fib & 15m first-red',
        rule: '09:00–09:30 Mark Fib locks day box; first 5m opposing @ 09:00 → mid-zone SHORT or 15m box leave'
      },
      {
        id: 'mcx_eve',
        name: isCrude ? 'MCX Evening · 5:30 Formula (17:30 IST)' : 'MCX Evening · 5 PM / 5:30 Formula',
        code: 'MCX EVE',
        startIstMins: 1020,  // 17:00 IST
        endIstMins: nymexOpenMins,
        startStrIst: '17:00',
        endStrIst: fmtMins(nymexOpenMins),
        winRate: 'Europe energy slot',
        headline: '17:30 30m 5:30 Formula & MCX day H/L sweep',
        rule: '17:30–18:00 30m candle marks 5:30 Formula box; breakout/retest/trap after 18:00 (2.4R Crude / 2.5R NG)'
      },
      {
        id: 'nymex',
        name: 'US NYMEX Pit Open',
        code: 'NYMEX',
        startIstMins: nymexOpenMins,
        endIstMins: nymexOpenMins + 120,
        startStrIst: fmtMins(nymexOpenMins),
        endStrIst: fmtMins(nymexOpenMins + 120),
        winRate: isCrude ? 'Peak NYMEX Crude Vol' : 'Peak NYMEX NatGas Vol',
        headline: `NYMEX Open (${fmtMins(nymexOpenMins)} IST) & Holiday 17:00 Mark`,
        rule: `NYMEX 09:00 ET (${fmtMins(nymexOpenMins)} IST DST-aware) drives main US energy liquidity; 17:00–17:30 acts as holiday fallback mark`
      }
    ] : isXau ? [
      {
        id: 'xau_asia',
        name: 'Asia Bullion Open',
        code: 'ASIA',
        startIstMins: 330,   // 05:30 IST
        endIstMins: 510,     // 08:30 IST
        startStrIst: '05:30',
        endStrIst: '08:30',
        winRate: 'Asia open',
        headline: 'Mark Fib + 05:30 mid-zone & leave',
        rule: 'After mark Fibs lock, watch 30m leave/retest & 05:30 IST mid-zone 44–56'
      },
      {
        id: 'xau_london',
        name: 'London Bullion / LBMA Open',
        code: 'LONDON',
        startIstMins: lonOpenMins,
        endIstMins: lonOpenMins + 120,
        startStrIst: fmtMins(lonOpenMins),
        endStrIst: fmtMins(lonOpenMins + 120),
        winRate: 'LBMA sweep',
        headline: 'London bullion liquidity sweep & mid-zone',
        rule: 'London sweeps Asia bullion H/L; watch mid-zone 44–56 & 30m shelf retest'
      },
      {
        id: 'xau_comex',
        name: 'US COMEX / NY Bullion Open',
        code: 'COMEX',
        startIstMins: comexOpenMins,
        endIstMins: comexOpenMins + 150,
        startStrIst: fmtMins(comexOpenMins),
        endStrIst: fmtMins(comexOpenMins + 150),
        winRate: 'Peak Gold Volatility',
        headline: 'COMEX 08:30 ET & NY Cash Open Window',
        rule: 'COMEX open often hunts London H/L — watch mid-zone 44–56 and stretch snapback guide'
      }
    ] : [
      // BTC: no Asia/London/NY "discovery box" matrix — Dev mark Fib is 02:30–03:30 only.
      // Asia 05:30 Trikal is a clock (timeline strip), not a third Fib window card.
    ];

    let active = null;
    for (const w of windows) {
      if (istMins >= w.startIstMins && istMins <= w.endIstMins) {
        const remMins = Math.round(w.endIstMins - istMins);
        const remH = Math.floor(remMins / 60);
        const remM = remMins % 60;
        const remStr = remH > 0 ? `${remH}h ${remM}m` : `${remM}m`;
        active = {
          ...w,
          remMins,
          remStr,
          localStart: formatLocal(w.startIstMins),
          localEnd: formatLocal(w.endIstMins),
          userTzName
        };
        break;
      }
    }

    let next = null;
    let minWait = Infinity;
    for (const w of windows) {
      let waitMins = w.startIstMins - istMins;
      if (waitMins < 0) waitMins += 1440;
      if (waitMins < minWait) {
        minWait = waitMins;
        const waitHours = Math.floor(waitMins / 60);
        const waitRemMins = Math.round(waitMins % 60);
        const waitStr = waitHours > 0 ? `${waitHours}h ${waitRemMins}m` : `${waitRemMins}m`;
        next = {
          ...w,
          waitMins: Math.round(waitMins),
          waitHours,
          waitRemMins,
          waitStr,
          isApproaching: waitMins <= 45,
          localStart: formatLocal(w.startIstMins),
          localEnd: formatLocal(w.endIstMins),
          userTzName
        };
      }
    }

    const allWindows = windows.map((w) => {
      const localStart = formatLocal(w.startIstMins);
      const localEnd = formatLocal(w.endIstMins);
      const isCurrent = active?.id === w.id;
      let rawWaitMins = w.startIstMins - istMins;
      if (rawWaitMins < 0) rawWaitMins += 1440;
      const waitMins = Math.round(rawWaitMins);
      const waitHours = Math.floor(waitMins / 60);
      const waitRemMins = waitMins % 60;
      const waitStr = waitHours > 0 ? `in ${waitHours}h ${waitRemMins}m` : (waitMins <= 0 ? 'starting now' : `in ${waitMins}m`);
      const waitDisplayStr = waitMins <= 0 ? 'starting now' : `in ${waitMins}m`;
      return {
        ...w,
        localStart,
        localEnd,
        userTzName,
        isUserIst,
        isCurrent,
        waitMins,
        waitStr: isCurrent ? `ACTIVE NOW (${active.remStr} left)` : waitStr,
        statusBadge: isCurrent
          ? `<span style="background:#22c55e;color:#022c22;font-weight:700;font-size:10px;padding:2px 6px;border-radius:4px;">🔥 ACTIVE NOW</span>`
          : waitMins <= 45
            ? `<span style="background:#f59e0b;color:#451a03;font-weight:700;font-size:10px;padding:2px 6px;border-radius:4px;">⚠️ ${waitDisplayStr}</span>`
            : `<span style="background:rgba(255,255,255,0.06);color:#94a3b8;font-size:10.5px;padding:2px 6px;border-radius:4px;">${waitStr}</span>`
      };
    });

    return { active, next, allWindows, userTzName, isUserIst };
  },

  _nearPrice(a, b, eps = 0.5) {
    if (a == null || b == null) return false;
    return Math.abs(Number(a) - Number(b)) <= eps;
  },

  _paintChart(row, c) {
    const canvas = document.getElementById('redBarChart');
    if (!canvas || typeof Chart === 'undefined' || !row.bars) return;

    this.syncPhoneClass();
    const compact = this.isPhoneLayout();
    const inst = row.instrument || this.activeInstrument() || { label: 'BTC', dayMode: 'utc' };
    const priceLabel = inst.label || 'Price';
    const tf = row.tf || this.activeTf();
    // Crisp TradingView/Binance-style candle density; ◀ ▶ buttons and pinch allow smooth scrub
    const wantDesktop = (c.chartBars && c.chartBars[tf]) || 100;
    const wantMobile = (c.chartBarsMobile && c.chartBarsMobile[tf])
      || ({ '1m': 60, '5m': 56, '15m': 48, '30m': 48, '1h': 42 }[tf] || 48);
    const want = compact ? wantMobile : wantDesktop;
    const seriesCap = Math.max(want * 3, 360);
    const o = row.readout;
    const isRenkoMode = this.state.chartMode === 'renko';
    let bars;
    let emaF;
    let emaS;
    let visStart = 0;

    const panOffset = Math.max(0, this.state.chartPanOffset || 0);

    // Renko View is chart-only (not a strategy); brick size still used as spike ruler in entryGate
    if (isRenkoMode && typeof RedBarTrend !== 'undefined' && RedBarTrend.buildRenkoSeries) {
      const symId = String(inst?.id || '').toUpperCase();
      const lastSpot = row.bars[row.bars.length - 1].c;
      const bSize = symId === 'NIFTY'
        ? 33.33
        : (symId === 'SENSEX' ? +(lastSpot * 0.0015).toFixed(2) : (o.renko?.brickSize || (lastSpot * 0.0018)));
      const allBricks = RedBarTrend.buildRenkoSeries(row.bars, bSize);
      const showN = Math.min(seriesCap, Math.max(1, allBricks.length));
      const endIdx = Math.max(showN, allBricks.length - panOffset);
      const startIdx = Math.max(0, endIdx - showN);
      visStart = startIdx;
      const renkoSlice = allBricks.length ? allBricks.slice(startIdx, endIdx) : [];
      if (!renkoSlice.length) {
        // Fall back to candles if no bricks printed yet
        const fallbackN = Math.min(seriesCap, row.bars.length);
        const eIdx = Math.max(fallbackN, row.bars.length - panOffset);
        const sIdx = Math.max(0, eIdx - fallbackN);
        visStart = sIdx;
        bars = row.bars.slice(sIdx, eIdx);
        emaF = (row.ema.emaF || []).slice(sIdx, eIdx);
        emaS = (row.ema.emaS || []).slice(sIdx, eIdx);
      } else {
        bars = renkoSlice.map((b) => ({
          t: b.t,
          o: b.o,
          h: Math.max(b.o, b.c),
          l: Math.min(b.o, b.c),
          c: b.c,
          dir: b.dir,
        }));
        const renkoCloses = allBricks.map((b) => b.c);
        const kF = 2 / ((c.emaFast || 10) + 1);
        const kS = 2 / ((c.emaSlow || 30) + 1);
        const fullEmaF = [];
        const fullEmaS = [];
        let ef = renkoCloses[0];
        let es = renkoCloses[0];
        for (let i = 0; i < renkoCloses.length; i++) {
          ef = renkoCloses[i] * kF + ef * (1 - kF);
          es = renkoCloses[i] * kS + es * (1 - kS);
          fullEmaF.push(ef);
          fullEmaS.push(es);
        }
        emaF = fullEmaF.slice(startIdx, endIdx);
        emaS = fullEmaS.slice(startIdx, endIdx);
      }
    } else {
      const showN = Math.min(seriesCap, row.bars.length);
      const endIdx = Math.max(showN, row.bars.length - panOffset);
      const startIdx = Math.max(0, endIdx - showN);
      visStart = startIdx;
      bars = row.bars.slice(startIdx, endIdx);
      emaF = (row.ema.emaF || []).slice(startIdx, endIdx);
      emaS = (row.ema.emaS || []).slice(startIdx, endIdx);
    }

    const n = bars.length;
    const times = bars.map((b) => b.t);

    // Keep live right margin compact (3–4 bars) so empty spacer slots never waste ~30% of chart width
    const rightSpacers = compact ? 2 : 4;
    const labels = times.map((t, i) => {
      const d = new Date(t);
      const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
      if (i === 0 || new Date(times[i - 1]).toDateString() !== d.toDateString()) {
        const day = d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
        return `${day} ${time}`;
      }
      return time;
    });
    for (let s = 0; s < rightSpacers; s++) labels.push('');
    const closes = bars.map((b) => b.c);
    // Map each prior-day band onto bar indices in the visible window (for day-scoped boxes)
    const dayMode = inst.dayMode || c.dayMode || 'utc';
    const fibMode = this._isFibStyle(o.bandStyle || inst.bandStyle);
    const markWin = inst.markWindow || (typeof RedBarTrend !== 'undefined'
      ? RedBarTrend.getMarkWindow({ markWindow: inst.markWindow, orAnchor: inst.orAnchor, bandStyle: inst.bandStyle })
      : null);
    const daySpans = new Map();
    for (let i = 0; i < times.length; i++) {
      const day = (typeof RedBarTrend !== 'undefined')
        ? (fibMode && markWin
          ? RedBarTrend.sessionDayKey(times[i], markWin)
          : RedBarTrend.dayKey(times[i], dayMode))
        : new Date(times[i]).toISOString().slice(0, 10);
      if (!daySpans.has(day)) daySpans.set(day, { i0: i, i1: i });
      else daySpans.get(day).i1 = i;
    }
    const resolveBandIndex = (b) => {
      const targetT = b.t0 != null ? b.t0 : b.openT;
      if (targetT != null && times.length) {
        if (targetT <= times[0]) return 0;
        const idx = this._nearestBarIndex(times, targetT);
        if (idx >= 0) return idx;
        const firstAfter = times.findIndex((t) => t >= targetT - 1000);
        if (firstAfter >= 0) return firstAfter;
      }
      if (!isRenkoMode && b.index != null && b.index >= 0) {
        const local = b.index - visStart;
        if (local >= 0 && local < bars.length) return local;
      }
      const span = daySpans.get(b.day);
      return span ? span.i0 : null;
    };
    const resolveMarkEndIndex = (b, i0) => {
      const winEndT = b.t1 != null ? b.t1 : (b.endT != null ? b.endT + this._barMs(times) : null);
      if (winEndT != null && times.length) {
        if (winEndT <= times[0]) return null;
        // Find the last visible bar that opened inside [t0, t1)
        let lastInWin = -1;
        for (let k = i0; k < times.length; k++) {
          if (times[k] < winEndT - 1000) lastInWin = k;
          else break;
        }
        if (lastInWin >= i0) return lastInWin;
      }
      const endT = b.endT != null ? b.endT : b.openT;
      if (endT != null && times.length) {
        if (endT < times[0]) return null;
        const idx = this._nearestBarIndex(times, endT);
        if (idx >= 0) return Math.max(i0, idx);
      }
      return null;
    };
    const rawBands = [
      ...(Array.isArray(o.recentBands) ? o.recentBands : []),
      ...(o.currentBand ? [o.currentBand] : []),
    ];
    // Dedupe by day (currentBand may already be in recent for edge cases)
    const byDay = new Map();
    for (const b of rawBands) {
      if (!b?.day) continue;
      byDay.set(b.day, b);
    }
    const sortedBandDays = [...byDay.keys()].sort();
    const dayBands = sortedBandDays.map((day, bi) => {
      const b = byDay.get(day);
      const nextDay = sortedBandDays[bi + 1];
      const nextB = nextDay ? byDay.get(nextDay) : null;
      const nextStartT = nextB ? (nextB.t0 ?? nextB.openT) : null;
      if (nextStartT != null && times.length && nextStartT <= times[0]) {
        // Entire band finished before the visible chart window starts
        return null;
      }
      const i0 = resolveBandIndex(b);
      if (i0 == null) return null;
      let i1 = bars.length - 1;
      if (nextB) {
        const n0 = resolveBandIndex(nextB);
        if (n0 != null && n0 > i0) i1 = n0;
      }
      const startT = b.t0 ?? b.openT;
      const iMarkStart = (startT != null && times.length && startT < times[0]) ? null : i0;
      const iMarkEnd = iMarkStart != null ? resolveMarkEndIndex(b, iMarkStart) : null;
      return { ...b, i0, i1, iMarkStart, iMarkEnd };
    }).filter(Boolean);

    const priceNow = Number(o.price);
    const action = row.action || this._actionPlan(o, row.emaAgree);

    // Identify trend-targeted prior Fib box (where price is heading to touch and reverse/TP)
    const todayDayKey = sortedBandDays.length ? sortedBandDays[sortedBandDays.length - 1] : null;
    const todayBand = (todayDayKey ? byDay.get(todayDayKey) : null) || o.currentBand || null;
    const todayHi = todayBand ? Number(todayBand.f1 ?? todayBand.high) : null;
    const todayLo = todayBand ? Number(todayBand.f0 ?? todayBand.low) : null;
    const todayMid = todayBand ? Number(todayBand.f50 ?? todayBand.mid ?? ((todayHi != null && todayLo != null) ? (todayHi + todayLo) / 2 : null)) : null;

    const dPrice = row.feedPriceDecimals != null ? row.feedPriceDecimals : (inst.priceDecimals ?? 2);
    const feedCur = String(row.feedCurrency || inst.currency || '').toUpperCase();
    const curSign = (feedCur === 'INR' || (feedCur !== 'USD' && ['NIFTY', 'BANKNIFTY', 'SENSEX', 'CRUDEOIL', 'NG'].includes(String(inst.id || '').toUpperCase())))
      ? '₹'
      : '$';
    const getFibSummaryHtml = (pinnedOrHovered) => {
      const pf = pinnedOrHovered;
      if (pf) {
        const dayStr = pf.dayLabel ? ` (${pf.dayLabel})` : '';
        return ` · <span style="color:#64748b;">Prev Fib${dayStr}:</span> <span style="color:#4ade80;">H ${curSign}${Number(pf.high).toFixed(dPrice)}</span> <span style="color:#38bdf8;">Mid ${curSign}${Number(pf.mid).toFixed(dPrice)}</span> <span style="color:#f87171;">L ${curSign}${Number(pf.low).toFixed(dPrice)}</span>`;
      }
      if (todayBand && todayHi != null && todayLo != null) {
        const pLo = todayBand.f44 != null ? Number(todayBand.f44).toFixed(dPrice) : null;
        const pHi = todayBand.f56 != null ? Number(todayBand.f56).toFixed(dPrice) : null;
        const pobStr = (pLo && pHi) ? ` <span style="color:#a78bfa;" title="Mid-zone 44–56%">Mid ${curSign}${pLo}–${curSign}${pHi}</span>` : '';
        const midStr = todayMid != null ? ` <span style="color:#38bdf8;">Mid ${curSign}${Number(todayMid).toFixed(dPrice)}</span>` : '';
        return ` · <span style="color:#64748b;">Today's Fib:</span> <span style="color:#4ade80;">H ${curSign}${Number(todayHi).toFixed(dPrice)}</span>${pobStr}${midStr} <span style="color:#f87171;">L ${curSign}${Number(todayLo).toFixed(dPrice)}</span>`;
      }
      return '';
    };

    let priorFibInfo = null;
    let priorCandidates = [];
    if (sortedBandDays.length >= 2) {
      // Determine trend direction
      // If price is above today's band, trend is heading UP
      // If price is below today's band, trend is heading DOWN
      // If inside today's band, use bias / action side / EMA agree
      let trendDir = 'UP';
      if (todayHi != null && priceNow > todayHi) {
        trendDir = 'UP';
      } else if (todayLo != null && priceNow < todayLo) {
        trendDir = 'DOWN';
      } else {
        const isBull = (row.bias === 'BULLISH' || o.trend === 'BULLISH' || action?.side === 'LONG' || (todayMid != null && priceNow >= todayMid));
        trendDir = isBull ? 'UP' : 'DOWN';
      }

      // Collect all completed prior days' First Red Bars (replacing old Daily Mark Fibs)
      const pBars = o.pivotBars || bars;
      const pCfg = o.pivotCfg || { dayMode: inst.dayMode || 'ist', markWindow: inst.markWindow };
      const pBarMs = o.pivotBarMs || (this._tfToMs(inst.firstRedTf || tf) || 30 * 60000);
      const dayMode = pCfg.dayMode || inst.dayMode || 'ist';
      const pivotDayKeys = [...new Set(pBars.map((pb) => RedBarTrend.dayKey(pb.t, dayMode)))].sort();
      const todayKey = pivotDayKeys[pivotDayKeys.length - 1];
      for (let i = 0; i < pivotDayKeys.length - 1; i++) {
        const dayKey = pivotDayKeys[i];
        if (dayKey === todayKey) continue;
        const fr = RedBarTrend.firstRedBarOfSession(pBars, dayKey, {
          ...pCfg,
          asOfTs: Date.now(),
          barMs: pBarMs,
        });
        if (!fr || !Number.isFinite(fr.high) || !Number.isFinite(fr.low)) continue;
        const pHi = Number(fr.high);
        const pLo = Number(fr.low);
        const pMid = fr.mid != null ? Number(fr.mid) : ((pHi + pLo) / 2);
        const markT = fr.t;
        const dayParts = String(dayKey).split('-');
        const dayLabel = markT != null
          ? `${new Date(markT).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} ${new Date(markT).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false })} Red`
          : (dayParts.length === 3
            ? `${parseInt(dayParts[2], 10)} ${['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][parseInt(dayParts[1], 10) - 1] || ''} Red`
            : `${dayKey} Red`);
        priorCandidates.push({
          dayKey,
          dayLabel,
          startT: markT,
          band: { t0: markT, openT: markT },
          high: pHi,
          low: pLo,
          mid: pMid,
          f44: +(pLo + (pHi - pLo) * 0.44).toFixed(4),
          f56: +(pLo + (pHi - pLo) * 0.56).toFixed(4),
          recencyIndex: i, // higher = more recent
          trendDir: (pHi >= priceNow ? 'UP' : 'DOWN'),
        });
      }

      let selected = null;
      if (priorCandidates.length > 0) {
        if (trendDir === 'UP') {
          // Look for overhead prior Fib boxes (where high or mid is >= priceNow)
          const overhead = priorCandidates.filter((c) => c.high >= priceNow || (c.mid != null && c.mid >= priceNow));
          if (overhead.length > 0) {
            // Find the lowest overhead box (the immediate ceiling target price will touch first)
            // If two are close (within 0.4%), prefer the more recent one
            overhead.sort((a, b) => {
              const aEntry = Math.max(0, a.low - priceNow);
              const bEntry = Math.max(0, b.low - priceNow);
              if (Math.abs(aEntry - bEntry) / priceNow < 0.004) {
                return b.recencyIndex - a.recencyIndex; // prefer more recent
              }
              return aEntry - bEntry;
            });
            selected = overhead[0];
          }
        } else {
          // Look for underhead prior Fib boxes (where low or mid is <= priceNow)
          const underhead = priorCandidates.filter((c) => c.low <= priceNow || (c.mid != null && c.mid <= priceNow));
          if (underhead.length > 0) {
            // Find the highest underhead box (the immediate floor target price will touch first)
            // If two are close (within 0.4%), prefer the more recent one
            underhead.sort((a, b) => {
              const aEntry = Math.max(0, priceNow - a.high);
              const bEntry = Math.max(0, priceNow - b.high);
              if (Math.abs(aEntry - bEntry) / priceNow < 0.004) {
                return b.recencyIndex - a.recencyIndex; // prefer more recent
              }
              return aEntry - bEntry;
            });
            selected = underhead[0];
          }
        }

        // Fallback if no directional candidate found:
        // Pick candidate with smallest distance to priceNow
        if (!selected) {
          priorCandidates.sort((a, b) => {
            const distA = Math.min(Math.abs(priceNow - a.high), Math.abs(priceNow - a.low), Math.abs(priceNow - (a.mid ?? a.high)));
            const distB = Math.min(Math.abs(priceNow - b.high), Math.abs(priceNow - b.low), Math.abs(priceNow - (b.mid ?? b.high)));
            return distA - distB;
          });
          selected = priorCandidates[0];
        }
      }

      if (selected) {
        const distHi = Math.abs(priceNow - selected.high) / priceNow * 100;
        const distLo = Math.abs(priceNow - selected.low) / priceNow * 100;
        const distMid = selected.mid != null ? Math.abs(priceNow - selected.mid) / priceNow * 100 : Infinity;
        const isInside = priceNow >= Math.min(selected.low, selected.high) && priceNow <= Math.max(selected.low, selected.high);
        const minDist = Math.min(distHi, distLo, distMid);
        const mappedPrior = dayBands.find((b) => b.day === selected.dayKey) || selected.band;
        priorFibInfo = {
          band: mappedPrior,
          dayKey: selected.dayKey,
          dayLabel: selected.dayLabel,
          high: selected.high,
          low: selected.low,
          mid: selected.mid,
          f44: selected.f44,
          f56: selected.f56,
          minDist,
          isInside,
          trendDir,
        };
      }
    }

    // Fit Y to recent visible candles + nearby active levels so far-away historical wicks
    // never crush today's candles into a flat horizontal ribbon (especially on mobile)
    const focusBars = bars.slice(-Math.min(bars.length, compact ? 36 : 72));
    const focusHi = Math.max(...focusBars.map((b) => b.h));
    const focusLo = Math.min(...focusBars.map((b) => b.l));
    const focusSpan = Math.max(focusHi - focusLo, priceNow * 0.0025);
    const maxLevelReach = Math.max(focusSpan * (compact ? 1.35 : 1.85), priceNow * (compact ? 0.009 : 0.015));

    const barHi = compact ? focusHi : Math.max(...bars.map((b) => b.h));
    const barLo = compact ? focusLo : Math.min(...bars.map((b) => b.l));
    const bandPrices = dayBands.flatMap((b) => (
      (b.style === 'sessionFib' || b.style === 'istFib0230')
        ? [b.f0, b.f44, b.f50, b.f56, b.f1]
        : [b.high, b.low, b.mid]
    ))
      .filter((v) => v != null && Number.isFinite(Number(v)))
      .map(Number);
    const rawNearLevels = [
      o.currentBand?.high, o.currentBand?.low,
      o.invalidation, o.bookZone,
      o.firstRed1h?.high, o.firstRed1h?.low,
      o.refs?.priorDayHigh, o.refs?.priorDayLow,
      o.refs?.asiaHigh, o.refs?.asiaLow,
      o.refs?.londonHigh, o.refs?.londonLow,
      ...bandPrices,
    ].filter((v) => v != null && Number.isFinite(Number(v))).map(Number);
    // Only expand initial Y-scale for levels within reasonable reach of current price action
    // (levels further away are still drawn if you zoom out or pan ▲/▼)
    const nearLevels = rawNearLevels.filter((v) => v >= focusLo - maxLevelReach && v <= focusHi + maxLevelReach);
    const yHi = Math.max(barHi, ...nearLevels);
    const yLo = Math.min(barLo, ...nearLevels);
    const barSpan = (yHi - yLo) || Math.max(Math.abs(yHi) * 0.002, 1e-4);
    const pad = barSpan * 0.06;
    const self = this;
    const showSessions = inst.showSessionMarkers !== false && (inst.sessions || c.sessions);
    const barMs = this._barMs(times);
    let sessionMarks = showSessions
      ? this._sessionMarkersInRange(times[0], times[n - 1], inst.sessions || c.sessions || [], barMs)
      : [];

    // Distinct palette (avoid overlapping blues/reds/greens across layers)
    const COL = {
      ema5: '#c084fc',
      ema10: '#22d3ee',
      ema30: '#f97316',
      or: '#eab308',
      bandResist: '#a855f7',
      bandSupport: '#2dd4bf',
      stop: '#ef4444',
      exit: '#4ade80',
    };

    const trading = action?.side === 'LONG' || action?.side === 'SHORT';
    const stopPx = trading ? (action.stop ?? o.invalidation) : null;
    const exitPx = trading ? (action.exit ?? o.bookZone) : null;

    // On 30m chart, compute Dr. Dev's 5 EMA (Rubber Band Mean Reversion line)
    let ema5Slice = null;
    if (tf === '30m') {
      const fullCloses = isRenkoMode ? bars.map((b) => b.c) : row.bars.map((b) => b.c);
      const fullEma5 = this._emaSeries(fullCloses, 5);
      ema5Slice = isRenkoMode ? fullEma5 : fullEma5.slice(visStart, visStart + bars.length);
    }
    let ema200Slice = null;
    if (isRenkoMode && bars.length >= 20) {
      ema200Slice = this._emaSeries(bars.map((b) => b.c), 200);
    }

    // Volatility Band around EMA 30 (±1.5x ATR(14))
    const vbBars = isRenkoMode ? bars : row.bars;
    const vbFullEma = isRenkoMode ? emaS : this._emaSeries(vbBars.map((b) => b.c), c.emaSlow || 30);
    const vbUpper = new Array(vbBars.length).fill(null);
    const vbLower = new Array(vbBars.length).fill(null);
    let atr14 = null;
    let trSum14 = 0;
    for (let k = 1; k < vbBars.length; k++) {
      const tr = Math.max(
        vbBars[k].h - vbBars[k].l,
        Math.abs(vbBars[k].h - vbBars[k - 1].c),
        Math.abs(vbBars[k].l - vbBars[k - 1].c),
      );
      if (k < 14) trSum14 += tr;
      else if (k === 14) { trSum14 += tr; atr14 = trSum14 / 14; }
      else atr14 = (atr14 * 13 + tr) / 14;
      if (atr14 != null && vbFullEma[k] != null) {
        vbUpper[k] = +(vbFullEma[k] + 1.5 * atr14).toFixed(4);
        vbLower[k] = +(vbFullEma[k] - 1.5 * atr14).toFixed(4);
      }
    }
    const vbUpperSlice = isRenkoMode ? vbUpper : vbUpper.slice(visStart, visStart + bars.length);
    const vbLowerSlice = isRenkoMode ? vbLower : vbLower.slice(visStart, visStart + bars.length);

    // Paramshakti Research V1.0 summary: Shakti ST (EMA10) + AI Renko ST (ATR14*3) + ADX(14) + Vol Band gate
    let paramBadge = null;
    if (vbBars.length >= 20) {
      const shaktiSeries = this._emaSeries(vbBars.map((b) => b.c), 10);
      const lastB = vbBars[vbBars.length - 1];
      const shaktiBull = lastB.c >= (shaktiSeries[vbBars.length - 1] ?? lastB.c);
      let stDir = 1;
      let stAtr = null;
      let stTrSum = 0;
      let upBand = 0;
      let dnBand = 0;
      let dmPlusSum = 0;
      let dmMinusSum = 0;
      const dxList = [];
      for (let k = 1; k < vbBars.length; k++) {
        const cur = vbBars[k];
        const prev = vbBars[k - 1];
        const tr = Math.max(cur.h - cur.l, Math.abs(cur.h - prev.c), Math.abs(cur.l - prev.c));
        const upMove = cur.h - prev.h;
        const dnMove = prev.l - cur.l;
        const dmP = (upMove > dnMove && upMove > 0) ? upMove : 0;
        const dmM = (dnMove > upMove && dnMove > 0) ? dnMove : 0;
        if (k < 14) {
          stTrSum += tr;
          dmPlusSum += dmP;
          dmMinusSum += dmM;
        } else {
          stAtr = k === 14 ? (stTrSum + tr) / 14 : (stAtr * 13 + tr) / 14;
          dmPlusSum = k === 14 ? (dmPlusSum + dmP) / 14 : (dmPlusSum * 13 + dmP) / 14;
          dmMinusSum = k === 14 ? (dmMinusSum + dmM) / 14 : (dmMinusSum * 13 + dmM) / 14;
          const hl2 = (cur.h + cur.l) / 2;
          const bUp = hl2 + 3 * stAtr;
          const bDn = hl2 - 3 * stAtr;
          upBand = (k === 14 || bUp < upBand || prev.c > upBand) ? bUp : upBand;
          dnBand = (k === 14 || bDn > dnBand || prev.c < dnBand) ? bDn : dnBand;
          if (cur.c > upBand) stDir = 1;
          else if (cur.c < dnBand) stDir = -1;
          const diP = stAtr > 0 ? (100 * dmPlusSum) / stAtr : 0;
          const diM = stAtr > 0 ? (100 * dmMinusSum) / stAtr : 0;
          const diSum = diP + diM;
          dxList.push(diSum > 0 ? (100 * Math.abs(diP - diM)) / diSum : 0);
        }
      }
      const adx14 = dxList.length ? dxList.slice(-14).reduce((a, b) => a + b, 0) / Math.min(14, dxList.length) : 0;
      const renkoBull = stDir === 1;
      const agreement = (shaktiBull && renkoBull) ? 'BULLISH' : (!shaktiBull && !renkoBull) ? 'BEARISH' : 'MIXED';
      const lastVbU = vbUpper[vbBars.length - 1];
      const lastVbL = vbLower[vbBars.length - 1];
      const vbGate = (lastVbU != null && lastB.c > lastVbU)
        ? 'Above Vol Band'
        : (lastVbL != null && lastB.c < lastVbL)
          ? 'Below Vol Band (No Longs)'
          : 'Inside Vol Band';
      paramBadge = { agreement, adx14: Math.round(adx14), trending: adx14 >= 20, vbGate };
    }

    // Invisible close series: hit-testing + tooltip OHLC (candles drawn by plugin)
    const datasets = [
      {
        label: priceLabel,
        data: closes,
        borderColor: 'rgba(0,0,0,0)',
        backgroundColor: 'rgba(0,0,0,0)',
        borderWidth: 0,
        pointRadius: 0,
        pointHoverRadius: 0,
        fill: false,
        tension: 0,
        order: 1,
      },
      ...(ema5Slice ? [{
        label: 'EMA 5 (30m stretch guide)',
        data: ema5Slice,
        borderColor: COL.ema5,
        borderWidth: 1.75,
        borderDash: [4, 2],
        pointRadius: 0,
        fill: false,
        tension: 0.1,
        order: 2,
      }] : []),
      ...(ema200Slice ? [{
        label: 'EMA 200 (Renko Trend)',
        data: ema200Slice,
        borderColor: '#f59e0b',
        borderWidth: 2,
        borderDash: [6, 3],
        pointRadius: 0,
        fill: false,
        tension: 0.1,
        order: 3,
      }] : []),
      {
        label: 'EMA 30 Vol Band +1.5×ATR',
        data: vbUpperSlice,
        borderColor: 'rgba(255, 255, 255, 0.65)',
        borderWidth: 1,
        pointRadius: 0,
        fill: false,
        tension: 0.1,
        order: 4,
      },
      {
        label: 'EMA 30 Vol Band -1.5×ATR',
        data: vbLowerSlice,
        borderColor: 'rgba(255, 255, 255, 0.65)',
        backgroundColor: 'rgba(255, 255, 255, 0.07)',
        borderWidth: 1,
        pointRadius: 0,
        fill: '-1',
        tension: 0.1,
        order: 4,
      },
      {
        label: `EMA ${c.emaSlow || 30}`,
        data: emaS,
        borderColor: COL.ema30,
        borderWidth: 2.75,
        pointRadius: 0,
        fill: false,
        tension: 0.1,
        order: 3,
        segment: {
          borderColor: (ctx) => {
            const y0 = ctx.p0?.parsed?.y;
            const y1 = ctx.p1?.parsed?.y;
            if (!Number.isFinite(y0) || !Number.isFinite(y1)) return COL.ema30;
            return y1 >= y0 ? '#22c55e' : '#ef4444';
          },
        },
      },
    ];

    // Y-axis: keep it sparse. Chips carry PDH/PDL + Asia/London liquidity.
    // Axis only shows live trade levels + 1H RED at entry moments.
    const levelTags = [];
    // priceNow declared above
    const pushTag = (name, value, color, bg, { priority = false, rank = 2 } = {}) => {
      if (value == null || !Number.isFinite(Number(value))) return;
      const v = Number(value);
      const r = priority ? 1 : rank;
      const hit = levelTags.findIndex((t) => this._nearPrice(t.value, v, 2));
      if (hit >= 0) {
        if (priority || r < (levelTags[hit].rank ?? 2)) levelTags[hit] = { name, value: v, color, bg, rank: r };
        return;
      }
      levelTags.push({ name, value: v, color, bg, rank: r });
    };
    const ahead = (level, dir) => {
      if (level == null || !Number.isFinite(priceNow)) return false;
      const v = Number(level);
      if (dir === 'above') return v > priceNow;
      if (dir === 'below') return v < priceNow;
      return true;
    };

    const redId = o.playbook?.redSetup?.id;
    // Show 1H first-red H/L + Fib 44/50/56 whenever the day's pivot is marked
    const showPivot = !!(o.firstRed1h?.high != null
      && (redId === 'trade2_revisit' || redId === 'at_pivot' || redId === 'trade1_away' || redId === 'marked'));

    // Time-of-day & state-aware Y-axis tags (max 3 tags so the right axis stays clean):
    // 1) When an actionable trade is live (LONG/SHORT), show ONLY the trade's STOP, 1:1 TP, and EXIT.
    // 2) When in WATCH/WAIT, show ONLY the levels relevant to the current session clock & bias:
    //    - Stop-side swing (5m for Trade 2; else working-TF SWG LO/HI)
    //    - Current session's hunted liquidity pool (Pre-London: 1H RED + PDH/PDL; London: nearest Asia H/L;
    //      US Open: nearest London H/L; After US: nearest NY H/L or PDH/PDL).
    const pickNearer = (hiName, hiVal, loName, loVal, color, bg, rank = 2) => {
      const hOk = hiVal != null && Number.isFinite(Number(hiVal));
      const lOk = loVal != null && Number.isFinite(Number(loVal));
      if (hOk && lOk) {
        const dHi = Math.abs(Number(hiVal) - priceNow);
        const dLo = Math.abs(Number(loVal) - priceNow);
        if (dHi <= dLo) pushTag(hiName, hiVal, color, bg, { rank });
        else pushTag(loName, loVal, color, bg, { rank });
      } else if (hOk) {
        pushTag(hiName, hiVal, color, bg, { rank });
      } else if (lOk) {
        pushTag(loName, loVal, color, bg, { rank });
      }
    };

    if (action.isFibMagnet) {
      if (action.tp1 != null) {
        pushTag('🧲 FIB TARGET', action.tp1, '#38bdf8', 'rgba(8, 47, 73, 0.94)', { priority: true });
      }
    } else if (row.sessionTell?.targetPrice != null && Number.isFinite(row.sessionTell.targetPrice)) {
      pushTag('🧲 TARGET', row.sessionTell.targetPrice, '#38bdf8', 'rgba(8, 47, 73, 0.94)', { rank: 2 });
    } else {
      const clockId = o.playbook?.clock?.id || 'pre_london';
      // 1. Always show the relevant 15m swing stop side (or 1H RED when at/revisiting pivot)
      if (showPivot && o.firstRed1h?.high != null) {
        pushTag(`${o.firstRedLabel || '1H'} RED`, o.firstRed1h.high, '#f43f5e', 'rgba(60, 10, 20, 0.94)', { priority: true });
      } else if (o.trend === 'bullish') {
        pushTag(o.refs?.swingStopTf === '5m' ? '5m LO' : 'SWG LO', o.refs?.prevSwingLow, '#fb923c', 'rgba(55, 28, 10, 0.88)', { priority: true });
      } else if (o.trend === 'bearish') {
        pushTag(o.refs?.swingStopTf === '5m' ? '5m HI' : 'SWG HI', o.refs?.prevSwingHigh, '#fb923c', 'rgba(55, 28, 10, 0.88)', { priority: true });
      } else {
        pickNearer(
          o.refs?.swingStopTf === '5m' ? '5m HI' : 'SWG HI',
          o.refs?.prevSwingHigh,
          o.refs?.swingStopTf === '5m' ? '5m LO' : 'SWG LO',
          o.refs?.prevSwingLow,
          '#fb923c',
          'rgba(55, 28, 10, 0.88)',
        );
      }

      // 2. Session-specific liquidity pool (only apply Asia/London/NY pool clock to Crypto)
      const instUpperTag = String(inst?.id || '').toUpperCase();
      if (['NIFTY', 'BANKNIFTY', 'SENSEX'].includes(instUpperTag)) {
        pickNearer('PDH', o.refs?.priorDayHigh, 'PDL', o.refs?.priorDayLow, '#fbbf24', 'rgba(55, 40, 10, 0.90)', 3);
      } else if (['CRUDEOIL', 'NG'].includes(instUpperTag)) {
        pickNearer('NYMEX HI', o.refs?.nyHigh, 'NYMEX LO', o.refs?.nyLow, '#cbd5e1', 'rgba(30, 41, 59, 0.88)', 2);
        pickNearer('PDH', o.refs?.priorDayHigh, 'PDL', o.refs?.priorDayLow, '#fbbf24', 'rgba(55, 40, 10, 0.90)', 3);
      } else if (clockId === 'pre_london') {
        if (o.firstRed1h?.high != null) {
          pushTag(`${o.firstRedLabel || '1H'} RED`, o.firstRed1h.high, '#f43f5e', 'rgba(60, 10, 20, 0.94)', { rank: 2 });
        }
        pickNearer('PDH', o.refs?.priorDayHigh, 'PDL', o.refs?.priorDayLow, '#fbbf24', 'rgba(55, 40, 10, 0.90)', 3);
      } else if (clockId === 'london') {
        // London hunts Asia High / Low
        pickNearer('ASIA HI', o.refs?.asiaHigh, 'ASIA LO', o.refs?.asiaLow, '#818cf8', 'rgba(25, 25, 60, 0.88)', 2);
        pickNearer('PDH', o.refs?.priorDayHigh, 'PDL', o.refs?.priorDayLow, '#fbbf24', 'rgba(55, 40, 10, 0.90)', 3);
      } else if (clockId === 'us_open') {
        // US Open hunts London High / Low (and untouched Asia)
        pickNearer('LON HI', o.refs?.londonHigh, 'LON LO', o.refs?.londonLow, '#f472b6', 'rgba(55, 18, 42, 0.88)', 2);
        if (o.playbook?.asiaUntouched) {
          pickNearer('ASIA HI', o.refs?.asiaHigh, 'ASIA LO', o.refs?.asiaLow, '#818cf8', 'rgba(25, 25, 60, 0.88)', 2);
        } else {
          pickNearer('PDH', o.refs?.priorDayHigh, 'PDL', o.refs?.priorDayLow, '#fbbf24', 'rgba(55, 40, 10, 0.90)', 3);
        }
      } else {
        // After US open: NY session H/L + nearest Prior Day H/L magnet
        pickNearer('NY HI', o.refs?.nyHigh, 'NY LO', o.refs?.nyLow, '#cbd5e1', 'rgba(30, 41, 59, 0.88)', 2);
        pickNearer('PDH', o.refs?.priorDayHigh, 'PDL', o.refs?.priorDayLow, '#fbbf24', 'rgba(55, 40, 10, 0.90)', 3);
      }
    }

    // Hard cap: keep at most 3 Y-axis tags, preserving fixed priority rank (1=STOP/SWG/1H RED, 2=hunted pool, 3=PDH/PDL) before distance
    if (levelTags.length > 3) {
      levelTags.sort((a, b) => ((a.rank ?? 2) - (b.rank ?? 2)) || (Math.abs(a.value - priceNow) - Math.abs(b.value - priceNow)));
      levelTags.length = 3;
    }

    // TradingView / Dhan-style Viewport Persistence & Today-Centered Default:
    // 1) Restore saved zoom/pan across 30s refreshes AND full page reloads via localStorage.
    // 2) On fresh load (or Reset), center & zoom cleanly onto TODAY's session with right margin.
    const viewKey = `${inst.id || priceLabel}:${tf}:${this.state.chartMode || 'candles'}`;
    const isSameView = Boolean(this._chart && this._chart.$rbViewKey === viewKey);
    const forceReset = Boolean(this._forceResetZoom);
    if (forceReset) this._forceResetZoom = false;

    const rawSavedVp = forceReset ? null : this._loadViewport(viewKey);
    const staleHistoryVp = rawSavedVp && !rawSavedVp.atRightEdge && (Date.now() - (rawSavedVp.savedAt || 0) > 15 * 60 * 1000);
    const savedVp = staleHistoryVp ? null : rawSavedVp;
    const maxTotalX = Math.max(0, (n - 1) + rightSpacers);
    let savedXMin = undefined;
    let savedXMax = undefined;
    let savedYMin = yLo - pad;
    let savedYMax = yHi + pad;
    let preservedUserZoom = false;
    let savedManualY = false;

    if (savedVp && Number.isFinite(savedVp.xSpan)) {
      preservedUserZoom = Boolean(savedVp.userZoomed);
      savedManualY = Boolean(savedVp.manualY);
      const visSpan = Math.max(8, Math.min(maxTotalX, savedVp.xSpan));
      if (savedVp.atRightEdge) {
        const rPad = Number.isFinite(savedVp.rightPad)
          ? Math.max(0, Math.min(rightSpacers, savedVp.rightPad))
          : (compact ? 2 : 3);
        savedXMax = Math.min(maxTotalX, (n - 1) + rPad);
        savedXMin = Math.max(0, savedXMax - visSpan);
      } else {
        let matchedIdx = savedVp.startTs != null ? times.findIndex((t) => t >= savedVp.startTs) : -1;
        if (matchedIdx < 0) matchedIdx = Math.max(0, Math.min(n - 1, Number(savedVp.xMin ?? 0)));
        savedXMin = Math.max(0, matchedIdx);
        // Never include blank rightSpacers when viewing earlier historical candles
        savedXMax = Math.min(n - 1, savedXMin + visSpan);
      }
    } else {
      const defWin = this._defaultTodayWindow(bars, times, inst, compact, want);
      savedXMin = defWin.xMin;
      savedXMax = Math.min(maxTotalX, defWin.xMax);
    }
    if (savedXMin != null) savedXMin = Math.max(0, Math.round(savedXMin));
    if (savedXMax != null) savedXMax = Math.min(maxTotalX, Math.round(savedXMax));

    const visBarSpan = Math.max(0.0001, Math.max(...bars.slice(savedXMin ?? 0, (savedXMax ?? (n - 1)) + 1).map(b => b.h)) - Math.min(...bars.slice(savedXMin ?? 0, (savedXMax ?? (n - 1)) + 1).map(b => b.l)));
    if (
      savedManualY
      && savedVp
      && Number.isFinite(savedVp.yMin)
      && Number.isFinite(savedVp.yMax)
      && savedVp.yMax > savedVp.yMin
      && (savedVp.yMax - savedVp.yMin) <= visBarSpan * 4
    ) {
      savedYMin = savedVp.yMin;
      savedYMax = savedVp.yMax;
    } else {
      savedManualY = false;
      const yBounds = this._calcVisibleYBounds(
        bars,
        savedXMin ?? 0,
        savedXMax ?? (n - 1),
        rawNearLevels,
        compact,
      );
      savedYMin = yBounds.min;
      savedYMax = yBounds.max;
    }

    this.destroyChart();
    this._chart = new Chart(canvas.getContext('2d'), {
      type: 'line',
      data: { labels, datasets },
      plugins: [
        this._priorFibPlugin(),
        this._firstRed1hPlugin(),
        this._advancedFibPlugin(),
        this._pobPlugin(),
        this._setup3Plugin(),
        this._orderBlockPlugin(),
        this._candlePlugin(),
        this._sessionPlugin(),
        this._levelTagsPlugin(),
        this._renkoStPlugin(),
      ],
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: { duration: (compact || isSameView) ? 0 : 280 },
        interaction: { mode: 'index', intersect: false },
        events: ['mousemove', 'mouseout', 'click', 'touchstart', 'touchmove'],
        onClick: (event, activeElements) => {
          const elInfo = document.getElementById('rbCandleInfo');
          const d = inst.priceDecimals ?? 2;
          const yScale = this._chart?.scales?.y;
          const area = this._chart?.chartArea;

          let evX = event.x;
          let evY = event.y;
          if ((evY == null || evX == null) && event.native) {
            const t = event.native.touches?.[0] || event.native.changedTouches?.[0];
            if (t && event.native.target) {
              const rect = event.native.target.getBoundingClientRect();
              evX = t.clientX - rect.left;
              evY = t.clientY - rect.top;
            } else {
              evX = event.native.offsetX;
              evY = event.native.offsetY;
            }
          }

          // Check if tap was in empty space near a prior Fib or on a pill
          let tappedCand = null;
          let tappedLevel = 'box';
          if (yScale && area && evY != null && evX != null) {
            const candidates = this._chart?.$rbPriorCandidates || (priorFibInfo ? [priorFibInfo] : []);
            for (const cand of candidates) {
              const yHi = yScale.getPixelForValue(cand.high);
              const yLo = yScale.getPixelForValue(cand.low);
              const yMid = cand.mid != null ? yScale.getPixelForValue(cand.mid) : null;
              if (!Number.isFinite(yHi) || !Number.isFinite(yLo)) continue;
              const topY = Math.min(yHi, yLo);
              const botY = Math.max(yHi, yLo);
              const padY = compact ? 28 : 22;

              if (evY >= topY - padY && evY <= botY + padY) {
                tappedCand = cand;
                const dHi = Math.abs(evY - yHi);
                const dMid = yMid != null ? Math.abs(evY - yMid) : Infinity;
                const dLo = Math.abs(evY - yLo);
                const minLineDist = Math.min(dHi, dMid, dLo);
                if (minLineDist <= (compact ? 24 : 16)) {
                  if (dHi <= minLineDist) tappedLevel = 'high';
                  else if (dMid <= minLineDist) tappedLevel = 'mid';
                  else tappedLevel = 'low';
                } else {
                  tappedLevel = 'box';
                }
                break;
              }
            }
          }

          if (tappedCand) {
            // If already pinned to this candidate & level, toggle off
            if (this._chart.$rbPinnedPriorFib === tappedCand && (!tappedLevel || this._chart.$rbHoveredLevel === tappedLevel)) {
              this._chart.$rbPinnedPriorFib = null;
              this._chart.$rbHoveredPriorFib = null;
              this._chart.$rbHoveredLevel = null;
              this._chart.$rbHoveredKey = null;
              try { this._chart.draw(); } catch (_) { try { this._chart.update('none'); } catch (_) {} }
              if (elInfo && bars && bars.length) {
                const last = bars[bars.length - 1];
                const chg = ((last.c - last.o) / last.o) * 100;
                const arrow = chg >= 0 ? '▲' : '▼';
                const sign = chg >= 0 ? '+' : '';
                const col = chg >= 0 ? '#4ade80' : '#f87171';
                const symCur = inst.currency === 'INR' ? '₹' : '$';
                const dayStr = priorFibInfo?.dayLabel ? ` (${priorFibInfo.dayLabel})` : '';
                const pfSummary = priorFibInfo ? ` · <span style="color:#64748b;">Prev Fib${dayStr}:</span> <span style="color:#4ade80;">H ${symCur}${Number(priorFibInfo.high).toFixed(d)}</span> <span style="color:#38bdf8;">Mid ${symCur}${Number(priorFibInfo.mid).toFixed(d)}</span> <span style="color:#f87171;">L ${symCur}${Number(priorFibInfo.low).toFixed(d)}</span>` : '';
                elInfo.innerHTML = `<span style="color:#94a3b8;">Live:</span> <strong style="color:${col};">${symCur}${Number(last.c).toFixed(d)} (${arrow} ${sign}${chg.toFixed(2)}%)</strong> <span style="color:#64748b;">H: ${symCur}${Number(last.h).toFixed(d)} · L: ${symCur}${Number(last.l).toFixed(d)}</span>${pfSummary}`;
              }
              return;
            }

            // Lock/pin onto this prior Fib
            this._chart.$rbPinnedPriorFib = tappedCand;
            this._chart.$rbHoveredPriorFib = tappedCand;
            this._chart.$rbHoveredLevel = tappedLevel;
            this._chart.$rbHoveredKey = `${tappedCand.dayKey}:${tappedLevel}`;
            try { this._chart.draw(); } catch (_) { try { this._chart.update('none'); } catch (_) {} }

            if (elInfo) {
              const dayStr = tappedCand.dayLabel ? ` (${tappedCand.dayLabel})` : '';
              let priceTxt = '';
              if (tappedLevel === 'high') {
                const diffPct = ((tappedCand.high - priceNow) / priceNow * 100);
                priceTxt = `<strong style="color:#4ade80;background:rgba(34,197,94,0.18);padding:1px 6px;border-radius:4px;">🎯 Prev Fib${dayStr} High: $${Number(tappedCand.high).toFixed(d)} (${diffPct >= 0 ? '+' : ''}${diffPct.toFixed(2)}%)</strong>`;
              } else if (tappedLevel === 'mid') {
                const diffPct = ((tappedCand.mid - priceNow) / priceNow * 100);
                priceTxt = `<strong style="color:#38bdf8;background:rgba(56,189,248,0.18);padding:1px 6px;border-radius:4px;">🎯 Prev Fib${dayStr} Median: $${Number(tappedCand.mid).toFixed(d)} (${diffPct >= 0 ? '+' : ''}${diffPct.toFixed(2)}%)</strong>`;
              } else if (tappedLevel === 'low') {
                const diffPct = ((tappedCand.low - priceNow) / priceNow * 100);
                priceTxt = `<strong style="color:#f87171;background:rgba(239,68,68,0.18);padding:1px 6px;border-radius:4px;">🎯 Prev Fib${dayStr} Low: $${Number(tappedCand.low).toFixed(d)} (${diffPct >= 0 ? '+' : ''}${diffPct.toFixed(2)}%)</strong>`;
              } else {
                priceTxt = `<strong style="color:#38bdf8;background:rgba(56,189,248,0.18);padding:1px 6px;border-radius:4px;">🎯 Prev Fib Box${dayStr}: $${Number(tappedCand.low).toFixed(d)} – $${Number(tappedCand.high).toFixed(d)}</strong>`;
              }
              const role = tappedCand.trendDir === 'UP' ? 'Overhead Target' : 'Underhead Target';
              elInfo.innerHTML = `${priceTxt} <span style="color:#94a3b8;font-size:10px;">(${role} · Tap to clear)</span>`;
            }
            return;
          }

          // Tapped elsewhere (on candles or outside) -> unpin
          if (this._chart.$rbPinnedPriorFib) {
            this._chart.$rbPinnedPriorFib = null;
            this._chart.$rbHoveredPriorFib = null;
            this._chart.$rbHoveredLevel = null;
            this._chart.$rbHoveredKey = null;
            try { this._chart.draw(); } catch (_) { try { this._chart.update('none'); } catch (_) {} }
          }
        },
        onHover: (event, activeElements) => {
          const elInfo = document.getElementById('rbCandleInfo');
          if (!elInfo) return;
          const d = inst.priceDecimals ?? 2;
          let evX = event.x;
          let evY = event.y;
          if ((evY == null || evX == null) && event.native) {
            const t = event.native.touches?.[0] || event.native.changedTouches?.[0];
            if (t && event.native.target) {
              const rect = event.native.target.getBoundingClientRect();
              evX = t.clientX - rect.left;
              evY = t.clientY - rect.top;
            } else {
              evX = event.native.offsetX;
              evY = event.native.offsetY;
            }
          }
          const yScale = this._chart?.scales?.y;
          const area = this._chart?.chartArea;

          let matchedCand = null;
          let matchedLevel = null;
          let hoverFibStr = null;

          if (yScale && area && evY != null && evX != null && evX >= area.left - 12 && evX <= area.right + 12) {
            // Check all prior Fib candidates (ordered nearest to cursor Y first so overlapping Fibs can both be hovered)
            const rawCandidates = this._chart?.$rbPriorCandidates || (priorFibInfo ? [priorFibInfo] : []);
            const candidates = [...rawCandidates].sort((a, b) => {
              const ayHi = yScale.getPixelForValue(a.high);
              const ayLo = yScale.getPixelForValue(a.low);
              const ayMid = a.mid != null ? yScale.getPixelForValue(a.mid) : (ayHi + ayLo) / 2;
              const byHi = yScale.getPixelForValue(b.high);
              const byLo = yScale.getPixelForValue(b.low);
              const byMid = b.mid != null ? yScale.getPixelForValue(b.mid) : (byHi + byLo) / 2;
              const aDist = Math.min(Math.abs(evY - ayHi), Math.abs(evY - ayMid), Math.abs(evY - ayLo));
              const bDist = Math.min(Math.abs(evY - byHi), Math.abs(evY - byMid), Math.abs(evY - byLo));
              if (Math.abs(aDist - bDist) > 1.5) return aDist - bDist;
              return (b.recencyIndex ?? 0) - (a.recencyIndex ?? 0);
            });
            for (const cand of candidates) {
              const yHi = yScale.getPixelForValue(cand.high);
              const yLo = yScale.getPixelForValue(cand.low);
              const yMid = cand.mid != null ? yScale.getPixelForValue(cand.mid) : null;
              if (!Number.isFinite(yHi) || !Number.isFinite(yLo)) continue;

              const topY = Math.min(yHi, yLo);
              const botY = Math.max(yHi, yLo);
              const padY = compact ? 26 : 22;

              const dHi = Math.abs(evY - yHi);
              const dMid = yMid != null ? Math.abs(evY - yMid) : Infinity;
              const dLo = Math.abs(evY - yLo);
              const minLineDist = Math.min(dHi, dMid, dLo);

              // Only match if cursor is genuinely near one of the Fib lines
              if (minLineDist <= (compact ? 16 : 12)) {
                matchedCand = cand;
                const dayStr = cand.dayLabel ? ` (${cand.dayLabel})` : '';
                if (dHi <= minLineDist) {
                  matchedLevel = 'high';
                  const diffPct = ((cand.high - priceNow) / priceNow * 100);
                  hoverFibStr = `<strong style="color:#4ade80;background:rgba(34,197,94,0.18);padding:1px 6px;border-radius:4px;">🎯 Hovering Prev Fib${dayStr} High: ${curSign}${Number(cand.high).toFixed(d)} (${diffPct >= 0 ? '+' : ''}${diffPct.toFixed(2)}%)</strong>`;
                } else if (dMid <= minLineDist) {
                  matchedLevel = 'mid';
                  const diffPct = ((cand.mid - priceNow) / priceNow * 100);
                  hoverFibStr = `<strong style="color:#38bdf8;background:rgba(56,189,248,0.18);padding:1px 6px;border-radius:4px;">🎯 Hovering Prev Fib${dayStr} Median: ${curSign}${Number(cand.mid).toFixed(d)} (${diffPct >= 0 ? '+' : ''}${diffPct.toFixed(2)}%)</strong>`;
                } else {
                  matchedLevel = 'low';
                  const diffPct = ((cand.low - priceNow) / priceNow * 100);
                  hoverFibStr = `<strong style="color:#f87171;background:rgba(239,68,68,0.18);padding:1px 6px;border-radius:4px;">🎯 Hovering Prev Fib${dayStr} Low: ${curSign}${Number(cand.low).toFixed(d)} (${diffPct >= 0 ? '+' : ''}${diffPct.toFixed(2)}%)</strong>`;
                }
                break;
              }
            }

            // Also check Today's current band if no prior Fib matched
            if (!matchedCand && todayBand && evY != null) {
              const tHi = todayBand.f1 ?? todayBand.high;
              const t56 = todayBand.f56;
              const tMid = todayBand.f50 ?? todayBand.mid;
              const t44 = todayBand.f44;
              const tLo = todayBand.f0 ?? todayBand.low;
              if (tHi != null && Math.abs(evY - yScale.getPixelForValue(tHi)) <= 12) {
                const diffPct = ((tHi - priceNow) / priceNow * 100);
                hoverFibStr = `<strong style="color:#4ade80;background:rgba(34,197,94,0.18);padding:1px 6px;border-radius:4px;">🎯 Today's Fib High (1.0): ${curSign}${Number(tHi).toFixed(d)} (${diffPct >= 0 ? '+' : ''}${diffPct.toFixed(2)}%)</strong>`;
              } else if (t56 != null && Math.abs(evY - yScale.getPixelForValue(t56)) <= 12) {
                const diffPct = ((t56 - priceNow) / priceNow * 100);
                hoverFibStr = `<strong style="color:#a78bfa;background:rgba(167,139,250,0.18);padding:1px 6px;border-radius:4px;">🎯 Today's mid top 0.56: ${curSign}${Number(t56).toFixed(d)} (${diffPct >= 0 ? '+' : ''}${diffPct.toFixed(2)}%)</strong>`;
              } else if (tMid != null && Math.abs(evY - yScale.getPixelForValue(tMid)) <= 12) {
                const diffPct = ((tMid - priceNow) / priceNow * 100);
                hoverFibStr = `<strong style="color:#38bdf8;background:rgba(56,189,248,0.18);padding:1px 6px;border-radius:4px;">🎯 Today's Fib Median (0.50): ${curSign}${Number(tMid).toFixed(d)} (${diffPct >= 0 ? '+' : ''}${diffPct.toFixed(2)}%)</strong>`;
              } else if (t44 != null && Math.abs(evY - yScale.getPixelForValue(t44)) <= 12) {
                const diffPct = ((t44 - priceNow) / priceNow * 100);
                hoverFibStr = `<strong style="color:#a78bfa;background:rgba(167,139,250,0.18);padding:1px 6px;border-radius:4px;">🎯 Today's mid edge 0.44: ${curSign}${Number(t44).toFixed(d)} (${diffPct >= 0 ? '+' : ''}${diffPct.toFixed(2)}%)</strong>`;
              } else if (tLo != null && Math.abs(evY - yScale.getPixelForValue(tLo)) <= 12) {
                const diffPct = ((tLo - priceNow) / priceNow * 100);
                hoverFibStr = `<strong style="color:#f87171;background:rgba(239,68,68,0.18);padding:1px 6px;border-radius:4px;">🎯 Today's Fib Low (0.0): ${curSign}${Number(tLo).toFixed(d)} (${diffPct >= 0 ? '+' : ''}${diffPct.toFixed(2)}%)</strong>`;
              }
            }
          }

          // Check active horizontal setup & level lines (Barricade, 30m 5 EMA Target, 1H First Red H/L, POB 0.44/0.56, and Y-axis level tags)
          let matchedHoriz = null;
          if (yScale && area && evY != null && evX != null && evX >= area.left - 12 && evX <= area.right + 12) {
            const horizLines = [];
            const s3 = this._chart?.$rbSetup3;
            if (s3 && (s3.primed || s3.triggered)) {
              if (s3.barricade != null && Number.isFinite(s3.barricade)) {
                horizLines.push({
                  id: 's3_barricade',
                  title: '🚧 Barricade (Setup 3 Trigger)',
                  value: Number(s3.barricade),
                  color: '#fbbf24',
                  bg: 'rgba(251, 191, 36, 0.18)',
                  role: '5m close across barricade often starts a snapback toward the 30m 5 EMA',
                });
              }
              if (s3.ema5 != null && Number.isFinite(s3.ema5)) {
                horizLines.push({
                  id: 's3_ema5',
                  title: '🧲 30m 5 EMA Target (stretch guide)',
                  value: Number(s3.ema5),
                  color: '#38bdf8',
                  bg: 'rgba(56, 189, 248, 0.18)',
                  role: 'Mean-reversion magnet after 4+ detached 30m candles',
                });
              }
            }
            if (todayBand) {
              const tb0 = todayBand.f0 ?? todayBand.low;
              const tb1 = todayBand.f1 ?? todayBand.high;
              const tbMid = todayBand.f50 ?? todayBand.mid;
              if (tb0 != null && Number.isFinite(tb0)) {
                horizLines.push({
                  id: 'today_fib_0',
                  startT: todayBand.t0 ?? todayBand.openT ?? null,
                  title: '🧲 Today Fib 0.0 (Anchor Low)',
                  value: Number(tb0),
                  color: '#38bdf8',
                  bg: 'rgba(56, 189, 248, 0.18)',
                  role: 'Equilibrium Magnet Pull Target & Support Boundary',
                });
              }
              if (tbMid != null && Number.isFinite(tbMid)) {
                horizLines.push({
                  id: 'today_fib_mid',
                  startT: todayBand.t0 ?? todayBand.openT ?? null,
                  title: '🎯 Today Fib 0.50 (Median)',
                  value: Number(tbMid),
                  color: '#38bdf8',
                  bg: 'rgba(56, 189, 248, 0.18)',
                  role: 'Equilibrium Median Line',
                });
              }
              if (tb1 != null && Number.isFinite(tb1)) {
                horizLines.push({
                  id: 'today_fib_1',
                  startT: todayBand.t0 ?? todayBand.openT ?? null,
                  title: '🧲 Today Fib 1.0 (Anchor High)',
                  value: Number(tb1),
                  color: '#f43f5e',
                  bg: 'rgba(244, 63, 94, 0.18)',
                  role: 'Equilibrium Magnet Pull Target & Resistance Boundary',
                });
              }
            }
            const fr = this._chart?.$rbFirstRed1h;
            if (fr && this._chart?.$rbShowFirstRed !== false) {
              const rLbl = o.firstRedLabel || '1H';
              const frMsH = Number(fr.barMs) > 0 ? Number(fr.barMs) : 3600000;
              const hmH = (t) => new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
              const frWin = fr.t != null ? ` ${hmH(fr.t)}–${hmH(fr.t + frMsH)}` : '';
              if (fr.high != null && Number.isFinite(fr.high)) {
                horizLines.push({
                  id: 'fr_high',
                  startT: fr.t ?? null,
                  title: `🟥 ${rLbl} First Red${frWin} High`,
                  value: Number(fr.high),
                  color: '#f43f5e',
                  bg: 'rgba(244, 63, 94, 0.18)',
                  role: 'Trade 1 Breakout Long above High / Trade 2 Short Resistance',
                });
              }
              if (fr.low != null && Number.isFinite(fr.low)) {
                horizLines.push({
                  id: 'fr_low',
                  startT: fr.t ?? null,
                  title: `🟥 ${rLbl} First Red${frWin} Low`,
                  value: Number(fr.low),
                  color: '#fb7185',
                  bg: 'rgba(244, 63, 94, 0.16)',
                  role: 'Trade 1 Breakdown Short below Low / Trade 2 Long Support',
                });
              }
            }
            const pob = this._chart?.$rbPobReject;
            if (pob && (pob.watching || pob.triggered || pob.status === 'await_retest')) {
              if (pob.pobHi != null && Number.isFinite(pob.pobHi)) {
                horizLines.push({
                  id: 'pob_hi',
                  title: '🛑 Mid-zone top 0.56 (stop)',
                  value: Number(pob.pobHi),
                  color: '#f43f5e',
                  bg: 'rgba(244, 63, 94, 0.18)',
                  role: '5m close above mid-zone top invalidates the mid-zone short',
                });
              }
              if (pob.pobLo != null && Number.isFinite(pob.pobLo)) {
                horizLines.push({
                  id: 'pob_lo',
                  title: '🎯 Mid-zone edge 0.44 (short entry)',
                  value: Number(pob.pobLo),
                  color: '#c084fc',
                  bg: 'rgba(192, 132, 252, 0.18)',
                  role: 'Retest of mid-zone + 5m close below mid edge triggers mid-zone short',
                });
              }
              const xLo = pob.xCandle?.low ?? pob.xCandle?.l;
              if (xLo != null && Number.isFinite(xLo)) {
                horizLines.push({
                  id: 'pob_xlo',
                  title: '✅ Open-candle low (TP1)',
                  value: Number(xLo),
                  color: '#4ade80',
                  bg: 'rgba(74, 222, 128, 0.18)',
                  role: 'First take-profit target (Fib 0.0 Anchor Low)',
                });
              }
            }
            const lTags = this._chart?.$rbLevelTags || [];
            for (const lt of lTags) {
              if (lt && lt.value != null && Number.isFinite(lt.value)) {
                horizLines.push({
                  id: `tag_${lt.name}`,
                  title: `📌 ${lt.name}`,
                  value: Number(lt.value),
                  color: lt.color || '#38bdf8',
                  bg: 'rgba(56, 189, 248, 0.16)',
                  role: 'Key Session / Swing Reference Level',
                });
              }
            }

            const hitTol = compact ? 16 : 11;
            let bestDist = Infinity;
            for (const hl of horizLines) {
              const py = yScale.getPixelForValue(hl.value);
              if (!Number.isFinite(py)) continue;
              const dist = Math.abs(evY - py);
              if (dist <= hitTol && dist < bestDist) {
                bestDist = dist;
                const diffPts = hl.value - priceNow;
                const diffPct = priceNow ? (diffPts / priceNow) * 100 : 0;
                const sign = diffPts >= 0 ? '+' : '';
                matchedHoriz = {
                  ...hl,
                  evX,
                  diffStr: `${sign}${diffPts.toFixed(d)} pts / ${sign}${diffPct.toFixed(2)}%`,
                };
              }
            }
          }

          const prevHorizId = this._chart?.$rbHoveredHorizLine?.id || null;
          const nextHorizId = matchedHoriz?.id || null;
          if (this._chart && (prevHorizId !== nextHorizId || (matchedHoriz && Math.abs((this._chart.$rbHoveredHorizLine?.evX || 0) - evX) > 6))) {
            this._chart.$rbHoveredHorizLine = matchedHoriz;
            try {
              this._chart.draw();
            } catch (_) {
              try { this._chart.update('none'); } catch (_) {}
            }
          }

          if (matchedHoriz) {
            elInfo.innerHTML = `<strong style="color:${matchedHoriz.color};background:${matchedHoriz.bg};padding:1px 6px;border-radius:4px;">${matchedHoriz.title}: ${curSign}${Number(matchedHoriz.value).toFixed(d)} (${matchedHoriz.diffStr})</strong> <span style="color:#94a3b8;font-size:11px;">— ${matchedHoriz.role}</span>`;
            return;
          }

          // If not currently pinned, update hovered state
          if (!this._chart.$rbPinnedPriorFib) {
            const newKey = matchedCand ? `${matchedCand.dayKey}:${matchedLevel}` : null;
            const prevKey = this._chart.$rbHoveredKey || null;
            if (newKey !== prevKey) {
              this._chart.$rbHoveredKey = newKey;
              this._chart.$rbHoveredPriorFib = matchedCand || null;
              this._chart.$rbHoveredLevel = matchedLevel || null;
              try {
                this._chart.draw();
              } catch (_) {
                try { this._chart.update('none'); } catch (_) {}
              }
            }
          }

          if (hoverFibStr) {
            const role = matchedCand ? (matchedCand.trendDir === 'UP' ? 'Overhead Reversal / TP Target' : 'Underhead Support / SL Target') : 'Current Range Level';
            elInfo.innerHTML = `${hoverFibStr} <span style="color:#94a3b8;font-size:11px;">(${role})</span>`;
            return;
          }

          const activePf = this._chart?.$rbPinnedPriorFib || this._chart?.$rbHoveredPriorFib;
          const pfSummary = getFibSummaryHtml(activePf);

          if (activeElements && activeElements.length) {
            const idx = activeElements[0].index;
            const b = bars[idx];
            if (b) {
              const chg = ((b.c - b.o) / b.o) * 100;
              const arrow = chg >= 0 ? '▲' : '▼';
              const sign = chg >= 0 ? '+' : '';
              const col = chg >= 0 ? '#4ade80' : '#f87171';
              const t = times[idx] ? new Date(times[idx]).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }) : '';
              elInfo.innerHTML = `<span style="color:#94a3b8;">${t}</span> <strong style="color:${col};">${curSign}${Number(b.c).toFixed(d)} (${arrow} ${sign}${chg.toFixed(2)}%)</strong> <span style="color:#64748b;">H: ${curSign}${Number(b.h).toFixed(d)} · L: ${curSign}${Number(b.l).toFixed(d)}</span>${pfSummary}`;
              return;
            }
          }
          if (bars && bars.length) {
            const last = bars[bars.length - 1];
            const chg = ((last.c - last.o) / last.o) * 100;
            const arrow = chg >= 0 ? '▲' : '▼';
            const sign = chg >= 0 ? '+' : '';
            const col = chg >= 0 ? '#4ade80' : '#f87171';
            elInfo.innerHTML = `<span style="color:#94a3b8;">Live:</span> <strong style="color:${col};">${curSign}${Number(last.c).toFixed(d)} (${arrow} ${sign}${chg.toFixed(2)}%)</strong> <span style="color:#64748b;">H: ${curSign}${Number(last.h).toFixed(d)} · L: ${curSign}${Number(last.l).toFixed(d)}</span>${pfSummary}`;
          }
        },
        layout: {
          // Tags draw inside the plot now — only a slim edge for the Y tick labels
          padding: {
            top: compact ? 10 : 14,
            bottom: compact ? 8 : 6,
            right: compact ? 6 : 8,
            left: compact ? 4 : 6,
          },
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            enabled: true,
            backgroundColor: 'rgba(15, 23, 42, 0.95)',
            borderColor: 'rgba(255, 255, 255, 0.12)',
            borderWidth: 1,
            titleFont: { family: 'Outfit', size: 12, weight: '700' },
            bodyFont: { family: 'Outfit', size: 11 },
            padding: 10,
            displayColors: false,
            caretPadding: 8,
            filter(item) {
              if (self._chart?.$rbHoveredHorizLine) return false;
              return item.dataset.label === priceLabel;
            },
            callbacks: {
              title(items) {
                const i = items[0]?.dataIndex;
                if (i == null || !times[i]) return items[0]?.label || '';
                const d = new Date(times[i]);
                const timeStr = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
                const dateStr = d.toLocaleDateString([], { month: 'short', day: 'numeric' });
                const tzAbbr = (typeof Intl !== 'undefined' && Intl.DateTimeFormat)
                  ? (new Intl.DateTimeFormat([], { timeZoneName: 'short' }).formatToParts(d).find((p) => p.type === 'timeZoneName')?.value || '')
                  : '';
                return `📅 ${dateStr} · ${timeStr}${tzAbbr ? ` ${tzAbbr}` : ''}`;
              },
              label(ctx) {
                const b = bars[ctx.dataIndex];
                if (!b) return '';
                const d = inst.priceDecimals ?? 2;
                const changePct = ((b.c - b.o) / b.o) * 100;
                const sign = changePct >= 0 ? '+' : '';
                const arrow = changePct >= 0 ? '▲' : '▼';
                return [
                  `💵 Price: ${curSign}${Number(b.c).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d })} (${arrow} ${sign}${changePct.toFixed(2)}%)`,
                  `📈 High:   ${curSign}${Number(b.h).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d })}`,
                  `📉 Low:    ${curSign}${Number(b.l).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d })}`,
                  `🚪 Open:   ${curSign}${Number(b.o).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d })}`,
                ];
              },
            },
          },
          zoom: {
            limits: {
              x: { min: 0, max: maxTotalX, minRange: 8 },
              y: { min: 0, max: 500000, minRange: Math.max((savedYMax - savedYMin) * 0.03, Math.abs((savedYMax + savedYMin) / 2) * 0.0005, 1e-4) },
            },
            // Smooth plot drag-pan (X only until user manually scales Y-axis; Shift+drag to box-zoom)
            pan: {
              enabled: true,
              mode: savedManualY ? 'xy' : 'x',
              threshold: 6,
              modifierKey: null,
              onPanComplete({ chart }) {
                chart.$rbUserZoomed = true;
                self._fitYForWindow(chart);
                try { chart.update('none'); } catch (_) {}
                self._captureViewport(chart);
              },
            },
            zoom: {
              wheel: { enabled: !compact, speed: 0.12 },
              pinch: { enabled: true },
              drag: {
                enabled: !compact,
                modifierKey: 'shift',
                backgroundColor: 'rgba(124, 106, 245, 0.18)',
                borderColor: 'rgba(124, 106, 245, 0.45)',
                borderWidth: 1,
              },
              // Wheel/pinch zooms time axis cleanly while auto-fitting Y unless Y was manually scaled
              mode: 'x',
              onZoomComplete({ chart }) {
                chart.$rbUserZoomed = true;
                self._fitYForWindow(chart);
                try { chart.update('none'); } catch (_) {}
                self._captureViewport(chart);
              },
            },
          },
        },
        scales: {
          x: {
            type: 'category',
            offset: true,
            ...(savedXMin != null ? { min: savedXMin } : {}),
            ...(savedXMax != null ? { max: savedXMax } : {}),
            grid: {
              color: 'rgba(255,255,255,0.05)',
              display: !compact,
            },
            ticks: {
              color: 'rgba(255,255,255,0.55)',
              font: { size: compact ? 9 : 10, family: 'Outfit' },
              // We pick density from the zoomed window ourselves — autoSkip + a
              // fixed full-series step made labels disappear mid-zoom.
              autoSkip: false,
              maxRotation: 0,
              minRotation: 0,
              callback(value) {
                // Category scale: `value` is the data index (not the tick ordinal)
                const idx = typeof value === 'number'
                  ? Math.round(value)
                  : times.indexOf?.(value);
                if (!Number.isFinite(idx) || idx < 0 || !times[idx]) return undefined;

                const i0 = Number.isFinite(this.min)
                  ? Math.max(0, Math.ceil(this.min))
                  : 0;
                const i1 = Number.isFinite(this.max)
                  ? Math.min(n - 1, Math.floor(this.max))
                  : n - 1;
                if (idx < i0 || idx > i1) return undefined;

                const step = self._xTickStepForRange(i1 - i0 + 1, compact);
                const atEdge = idx === i0 || idx === i1;
                const aligned = ((idx - i0) % step) === 0;
                if (!atEdge && !aligned) return undefined;

                const prevIdx = idx - step;
                const prevTs = prevIdx >= i0 && prevIdx < idx
                  ? times[prevIdx]
                  : null;
                return self._fmtAxisTick(times[idx], prevTs, compact);
              },
            },
          },
          y: {
            position: 'right',
            min: savedYMin,
            max: savedYMax,
            afterFit(scale) {
              const minW = compact ? 58 : 78;
              if (scale.width < minW) scale.width = minW;
            },
            grid: { color: 'rgba(255,255,255,0.06)' },
            ticks: {
              color: 'rgba(255,255,255,0.45)',
              font: { size: compact ? 9 : 10, family: 'Outfit' },
              // Fewer plain price ticks — custom STOP/EXIT tags carry the action
              maxTicksLimit: compact ? 3 : 5,
              callback: (v) => {
                const nV = Number(v);
                const dec = inst.priceDecimals != null ? inst.priceDecimals : (Math.abs(nV) < 20 ? 3 : Math.abs(nV) < 500 ? 1 : 0);
                return nV.toFixed(dec);
              },
            },
          },
        },
      },
    });
    this._chart.$rbViewKey = viewKey;
    this._chart.$rbUserZoomed = preservedUserZoom;
    this._chart.$rbBars = bars;
    this._chart.$rbChartMode = this.state.chartMode || 'candles';
    if (this._chart.$rbChartMode === 'renko' && typeof RedBarTrend !== 'undefined' && RedBarTrend.buildRenkoSeries) {
      const bSize = o.renko?.brickSize || (closes[closes.length - 1] * 0.0018);
      const allBricks = RedBarTrend.buildRenkoSeries(row.bars, bSize);
      this._chart.$rbRenkoSeries = allBricks.slice(-bars.length);
    } else {
      this._chart.$rbRenkoSeries = null;
    }
    this._chart.$rbTimes = times;
    this._chart.$rbSessionMarks = sessionMarks;
    this._chart.$rbDayBands = compact && dayBands.length > 5
      ? dayBands.slice(-5)
      : dayBands;
    this._chart.$rbFirstRed1h = o.firstRed1h || null;
    this._chart.$rbFirstRedLabel = o.firstRedLabel || '1H';
    this._chart.$rbChartFirstRed = o.chartFirstRed || null;
    this._chart.$rbChartFirstRedLabel = o.chartFirstRedLabel || o.firstRedLabel || tf.toUpperCase();
    this._chart.$rbFirstRedFibs = o.firstRedFibs || o.playbook?.redSetup?.fibs || null;
    this._chart.$rbShowFirstRed = Boolean(o.chartFirstRed?.high != null || showPivot);
    this._chart.$rbAdvancedFibs = o.advancedFibs || null;
    // Paint Mid-top / Mid-edge / Open-low when a live POB X exists.
    // BTC = Asia 05:30 Trikal only (Dr Dev crypto mid-zone).
    {
      const pob = o.pobReject || o.playbook?.pobReject || null;
      const pobLive = !!(pob && (pob.watching || pob.triggered
        || pob.status === 'await_retest' || pob.status === 'x_candle_wait'
        || pob.status === 'watching' || pob.status === 'stale'));
      const label = String(pob?.xCandle?.sessionLabel || '');
      const isBtcOrXauDesk = ['BTC', 'XAU'].includes(String(inst.id || '').toUpperCase());
      const sessionOk = !isBtcOrXauDesk || /asia/i.test(label);
      this._chart.$rbPobReject = (pobLive && sessionOk) ? pob : null;
    }
    this._chart.$rbSetup3 = o.setup3 || o.playbook?.setup3 || null;
    const obCfg = this._getObSettings();
    this._chart.$rbOrderBlocks = this._detectOrderBlocks(bars, obCfg);
    const mtfFreshOBs = [];
    const mtfByTf = {};
    const mtfMitByTf = {};
    if (!isRenkoMode && obCfg.enabled && row.otherTfBars) {
      for (const [oTf, oBars] of Object.entries(row.otherTfBars)) {
        if (!Array.isArray(oBars) || oBars.length < 30) continue;
        const allZones = this._detectOrderBlocks(oBars, obCfg);
        const fresh = allZones.filter((z) => !z.mitigated);
        const mit = allZones.filter((z) => z.mitigated);
        if (fresh.length) mtfByTf[oTf] = fresh;
        if (mit.length) mtfMitByTf[oTf] = mit;
        for (const z of fresh) mtfFreshOBs.push({ ...z, tf: oTf });
      }
    }
    const lastPx = bars.length ? bars[bars.length - 1].c : null;
    if (lastPx != null && obCfg.enabled) {
      const pickNearest = (list, dir) => {
        let best = null;
        for (const z of (list || [])) {
          if (z.dir !== dir) continue;
          const mid = (z.low + z.high) / 2;
          if (!best || Math.abs(mid - lastPx) < Math.abs((best.low + best.high) / 2 - lastPx)) best = z;
        }
        return best;
      };
      const fmtW = (z) => { const w = z.high - z.low; return w >= 10 ? `${Math.round(w)}p` : w.toFixed(1); };
      for (const oTf of ['1m', '5m', '15m', '30m', '1h']) {
        if (oTf === tf) continue;
        const fBear = pickNearest(mtfByTf[oTf], 'BEAR');
        const fBull = pickNearest(mtfByTf[oTf], 'BULL');
        const mBear = !fBear && obCfg.showMitigated ? pickNearest(mtfMitByTf[oTf], 'BEAR') : null;
        const mBull = !fBull && obCfg.showMitigated ? pickNearest(mtfMitByTf[oTf], 'BULL') : null;
        const bear = fBear || mBear;
        const bull = fBull || mBull;
        if (bear && !levelTags.some((t) => this._nearPrice(t.value, bear.low, 2))) {
          levelTags.push({
            name: `${oTf} BEAR (${fmtW(bear)})`,
            value: +((bear.low + bear.high) / 2).toFixed(2),
            color: bear.mitigated ? 'rgba(253,164,175,0.65)' : '#fda4af',
            bg: bear.mitigated ? 'rgba(76,5,25,0.75)' : 'rgba(136,19,55,0.88)',
            dashed: Boolean(bear.mitigated),
            side: 'left',
            rank: bear.mitigated ? 4 : 3,
          });
        }
        if (bull && !levelTags.some((t) => this._nearPrice(t.value, bull.high, 2))) {
          levelTags.push({
            name: `${oTf} BULL (${fmtW(bull)})`,
            value: +((bull.low + bull.high) / 2).toFixed(2),
            color: bull.mitigated ? 'rgba(134,239,172,0.65)' : '#86efac',
            bg: bull.mitigated ? 'rgba(5,46,22,0.75)' : 'rgba(20,83,45,0.88)',
            dashed: Boolean(bull.mitigated),
            side: 'left',
            rank: bull.mitigated ? 4 : 3,
          });
        }
      }
    }
    this._chart.$rbLevelTags = levelTags;
    this._chart.$rbCompact = compact;
    this._chart.$rbUI = this;
    this._chart.$rbFibMagnet = row.fibMagnet || null;
    this._chart.$rbSessionTell = row.sessionTell || null;
    this._chart.$rbPriorCandidates = priorCandidates;
    this._chart.$rbPriorFib = priorFibInfo;
    this._chart.$rbHoveredPriorFib = null;
    this._chart.$rbPinnedPriorFib = null;
    this._chart.$rbHoveredLevel = null;
    this._chart.$rbHoveredKey = null;
    this._chart.$rbDecimals = inst.priceDecimals ?? 2;
    this._chart.$rbInstId = inst.id || '';
    const elMatrix = document.getElementById('rbShaktiMatrix');
    if (elMatrix && bars.length) {
      const lastB = bars[bars.length - 1];
      const emaVal = Array.isArray(emaS) ? emaS[emaS.length - 1] : null;
      const mahaBull = emaVal != null ? lastB.c >= emaVal : null;
      const frBox = o.firstRed1h || o.chartFirstRed;
      const intPos = frBox ? (lastB.c > frBox.high ? 'ABOVE' : lastB.c < frBox.low ? 'BELOW' : 'INSIDE') : 'WAIT';
      const obZones = this._chart.$rbOrderBlocks || [];
      const obTxt = this._getObSettings().enabled
        ? (obZones.length ? `${obZones.filter(z => z.dir === 'BULL').length}B/${obZones.filter(z => z.dir === 'BEAR').length}S` : 'NONE')
        : 'OFF';
      const biasTxt = o.playbook?.bias || o.bias || (mahaBull === true ? 'BULL' : mahaBull === false ? 'BEAR' : 'NEUT');
      const atrNow = o.atr14 || (bars.slice(-14).reduce((s, b) => s + (b.h - b.l), 0) / Math.min(14, bars.length));
      const atrPct = lastB.c > 0 ? ((atrNow / lastB.c) * 100).toFixed(2) : '0.00';
      const rowHtml = (k, v, col) => `<div style="display:flex;justify-content:space-between;gap:10px;"><span style="color:#94a3b8;">${k}</span><strong style="color:${col};">${v}</strong></div>`;
      const mtfParts = ['1m', '5m', '15m', '30m', '1h']
        .filter((t) => mtfByTf[t]?.length)
        .map((t) => `${t}:${mtfByTf[t].filter((z) => z.dir === 'BULL').length}B/${mtfByTf[t].filter((z) => z.dir === 'BEAR').length}S`);
      const mtfTxt = obCfg.enabled ? (mtfParts.length ? mtfParts.join(' ') : 'NONE') : 'OFF';
      elMatrix.innerHTML =
        `<div style="color:#facc15;font-weight:700;font-size:9.5px;border-bottom:1px solid rgba(148,163,184,0.2);margin-bottom:2px;padding-bottom:1px;">⚡ POWER MATRIX</div>` +
        rowHtml('EMA30', mahaBull === null ? '—' : (mahaBull ? 'BULL' : 'BEAR'), mahaBull ? '#4ade80' : '#f87171') +
        rowHtml('INT', intPos, intPos === 'ABOVE' ? '#4ade80' : intPos === 'BELOW' ? '#f87171' : '#facc15') +
        rowHtml('OB', obTxt, obZones.length ? '#38bdf8' : '#94a3b8') +
        rowHtml('MTF OB', mtfTxt, mtfParts.length ? '#c084fc' : '#94a3b8') +
        rowHtml('BIAS', String(biasTxt).toUpperCase().slice(0, 6), /bull|long/i.test(biasTxt) ? '#4ade80' : /bear|short/i.test(biasTxt) ? '#f87171' : '#cbd5e1') +
        rowHtml('RISK', `${atrPct}%`, '#cbd5e1');
      elMatrix.style.display = 'block';
    }
    if (typeof DeskAlerts !== 'undefined' && DeskAlerts.enabled() && bars.length >= 2) {
      const lastB = bars[bars.length - 1];
      const prevB = bars[bars.length - 2];
      const frBox = o.firstRed1h || o.chartFirstRed;
      const freshOBs = (this._chart.$rbOrderBlocks || []).filter((z) => !z.mitigated);
      const dec = inst.priceDecimals ?? 2;
      const fmtP = (v) => Number(v).toFixed(dec);
      const dayKey = o.asOfDay || '';
      const instId = inst.id || inst.symbol || 'INST';
      const nearOb = freshOBs.find((z) => lastB.l <= z.high && lastB.h >= z.low);
      const nearMtfOb = nearOb ? null : mtfFreshOBs.find((z) => lastB.l <= z.high && lastB.h >= z.low);
      const obHit = nearOb || nearMtfOb;
      // Fire OB alert only on a fresh entry into the zone (prev candle was outside), 1x per dir/day/instrument
      const prevInsideOb = obHit && (prevB.l <= obHit.high && prevB.h >= obHit.low);
      if (obHit && !prevInsideOb) {
        const tfTag = obHit.tf ? `${obHit.tf} ` : '';
        DeskAlerts.maybeNotifyLevel({
          key: `OB_${instId}|${dayKey}|${obHit.dir}`,
          instrumentId: instId,
          tag: `ob-${obHit.dir}`,
          toast: true,
          title: `🧱 ${tfTag}${obHit.dir} OB Q${obHit.quality} · ${inst.label || instId}`,
          body: `Price ${fmtP(lastB.c)} inside ${tfTag}${obHit.dir} OB (${fmtP(obHit.low)}–${fmtP(obHit.high)})${frBox ? ` · RedBar ${fmtP(frBox.low)}–${fmtP(frBox.high)}` : ''}`,
        });
      }
      if (frBox && frBox.high > frBox.low) {
        const H = frBox.high - frBox.low;
        // Fire ±1x/±2x only on a fresh live cross (prevB was on the prior side), never hours later on tab switch
        const shelves = [
          { tag: '+1x', px: frBox.high + H, hit: prevB.h < frBox.high + H && lastB.h >= frBox.high + H },
          { tag: '+2x', px: frBox.high + 2 * H, hit: prevB.h < frBox.high + 2 * H && lastB.h >= frBox.high + 2 * H },
          { tag: '-1x', px: frBox.low - H, hit: prevB.l > frBox.low - H && lastB.l <= frBox.low - H },
          { tag: '-2x', px: frBox.low - 2 * H, hit: prevB.l > frBox.low - 2 * H && lastB.l <= frBox.low - 2 * H },
        ];
        for (const sh of shelves) {
          if (!sh.hit) continue;
          const obNote = freshOBs.find((z) => Math.abs((z.low + z.high) / 2 - sh.px) <= H * 0.6);
          DeskAlerts.maybeNotifyLevel({
            key: `RB_LVL_${instId}|${dayKey}|${sh.tag}`,
            instrumentId: instId,
            tag: sh.tag,
            toast: true,
            title: `🎯 ${sh.tag} Red Bar Reached · ${inst.label || instId}`,
            body: `Level ${fmtP(sh.px)} (LTP ${fmtP(lastB.c)})${obNote ? ` · Near ${obNote.dir} OB Q${obNote.quality}` : ''} — watch for stall/reversal`,
          });
        }
        // 1m Morning Session (09:20-12:05 IST, EMA30 aligned) Red Bar Breakout + Prev-1m WICK SL (±5p) + Lock +5/+10p @ +1x + TP 2x
        if (String(instId).toUpperCase() === 'NIFTY' && this.activeTf() === '1m' && bars.length >= 3) {
          const prevB = bars[bars.length - 2];
          const emaVal = Array.isArray(emaS) ? emaS[emaS.length - 1] : null;
          const dIst = new Date(lastB.t + 330 * 60000);
          const minsIst = dIst.getUTCHours() * 60 + dIst.getUTCMinutes();
          if (minsIst >= 9 * 60 + 20 && minsIst <= 12 * 60 + 5 && lastB.t >= (frBox.t || 0) + 300000) {
            let mSide = null;
            if (lastB.c > frBox.high && prevB.c <= frBox.high) mSide = 'LONG';
            else if (lastB.c < frBox.low && prevB.c >= frBox.low) mSide = 'SHORT';
            const emaOk = emaVal != null && (mSide === 'LONG' ? lastB.c > emaVal : lastB.c < emaVal);
            if (mSide && emaOk) {
              const slPx = mSide === 'LONG' ? prevB.l - 5 : prevB.h + 5;
              const tp1Px = mSide === 'LONG' ? lastB.c + H : lastB.c - H;
              const tp2Px = mSide === 'LONG' ? lastB.c + 2 * H : lastB.c - 2 * H;
              const obConflict = freshOBs.find((z) => mSide === 'LONG' ? (z.dir === 'BEAR' && z.low >= lastB.c - 5 && z.low <= lastB.c + 20) : (z.dir === 'BULL' && z.high <= lastB.c + 5 && z.high >= lastB.c - 20));
              DeskAlerts.maybeNotifyLevel({
                key: `M1_RB_${instId}|${dayKey}|${mSide}`,
                instrumentId: instId,
                tag: `1m-morning-${mSide}`,
                toast: true,
                title: `🚀 1m Morning ${mSide} (EMA30 ✅) · NIFTY`,
                body: `Entry ~${fmtP(lastB.c)} · WICK SL ${fmtP(slPx)} · +1× ${fmtP(tp1Px)} (Lock +5/+10p) · TP +2× ${fmtP(tp2Px)}${obConflict ? ` ⚠️ ${obConflict.dir} OB Q${obConflict.quality} ahead` : ''}`,
              });
            }
          }
        }
      }
    }
    const elParamBadge = document.getElementById('rbParamshaktiBadge');
    if (elParamBadge) {
      if (paramBadge) {
        const isBull = paramBadge.agreement === 'BULLISH';
        const isBear = paramBadge.agreement === 'BEARISH';
        const bg = isBull ? 'rgba(34,197,94,0.16)' : isBear ? 'rgba(239,68,68,0.16)' : 'rgba(245,158,11,0.16)';
        const bd = isBull ? 'rgba(34,197,94,0.5)' : isBear ? 'rgba(239,68,68,0.5)' : 'rgba(245,158,11,0.5)';
        const fg = isBull ? '#4ade80' : isBear ? '#f87171' : '#fbbf24';
        elParamBadge.style.display = 'inline-block';
        elParamBadge.style.background = bg;
        elParamBadge.style.border = `1px solid ${bd}`;
        elParamBadge.style.color = fg;
        elParamBadge.textContent = `⚡ Ultimate Power: ${paramBadge.agreement} · ADX ${paramBadge.adx14} (${paramBadge.trending ? 'TREND' : 'CHOP'}) · ${paramBadge.vbGate}`;
        elParamBadge.title = 'AI Renko Ultimate Power (Power ST + AI Renko ST + ADX 14) & EMA 30 Vol Band directional gate';
      } else {
        elParamBadge.style.display = 'none';
      }
      this._updateRenkoFlipBadge(elParamBadge, inst?.id, lastPx);
    }
    this._chart.$rbManualY = savedManualY;
    this._chart.$rbNearLevels = rawNearLevels;
    this._chart.$rbRightSpacers = rightSpacers;
    this._bindCanvasAxisInteractions(canvas, this._chart);
    this._syncJumpLatestBtn(this._chart);

    const elInitInfo = document.getElementById('rbCandleInfo');
    if (elInitInfo && bars && bars.length) {
      const last = bars[bars.length - 1];
      const d = inst.priceDecimals ?? 2;
      const chg = ((last.c - last.o) / last.o) * 100;
      const arrow = chg >= 0 ? '▲' : '▼';
      const sign = chg >= 0 ? '+' : '';
      const col = chg >= 0 ? '#4ade80' : '#f87171';
      const activePf = this._chart?.$rbPinnedPriorFib || this._chart?.$rbHoveredPriorFib;
      const pfSummary = getFibSummaryHtml(activePf);
      elInitInfo.innerHTML = `<span style="color:#94a3b8;">Live:</span> <strong style="color:${col};">${curSign}${Number(last.c).toFixed(d)} (${arrow} ${sign}${chg.toFixed(2)}%)</strong> <span style="color:#64748b;">H: ${curSign}${Number(last.h).toFixed(d)} · L: ${curSign}${Number(last.l).toFixed(d)}</span>${pfSummary}`;
    }

    // Smoothly clear hovered prior Fib lines when mouse leaves the canvas (unless pinned)
    canvas.onmouseleave = () => {
      if (this._chart && !this._chart.$rbPinnedPriorFib) {
        if (this._chart.$rbHoveredPriorFib || this._chart.$rbHoveredHorizLine) {
          this._chart.$rbHoveredKey = null;
          this._chart.$rbHoveredPriorFib = null;
          this._chart.$rbHoveredLevel = null;
          this._chart.$rbHoveredHorizLine = null;
          try {
            this._chart.draw();
          } catch (_) {
            try { this._chart.update('none'); } catch (_) {}
          }
        }
        if (elInitInfo && bars && bars.length) {
          const last = bars[bars.length - 1];
          const d = inst.priceDecimals ?? 2;
          const chg = ((last.c - last.o) / last.o) * 100;
          const arrow = chg >= 0 ? '▲' : '▼';
          const sign = chg >= 0 ? '+' : '';
          const col = chg >= 0 ? '#4ade80' : '#f87171';
          const pfSummary = getFibSummaryHtml(this._chart?.$rbPinnedPriorFib);
          elInitInfo.innerHTML = `<span style="color:#94a3b8;">Live:</span> <strong style="color:${col};">${curSign}${Number(last.c).toFixed(d)} (${arrow} ${sign}${chg.toFixed(2)}%)</strong> <span style="color:#64748b;">H: ${curSign}${Number(last.h).toFixed(d)} · L: ${curSign}${Number(last.l).toFixed(d)}</span>${pfSummary}`;
        }
      }
    };
    // Flex / phone layout often settles after first paint — boxes/plugins need a
    // second resize+update or they stay invisible until the user taps the chart.
    const settle = () => {
      try {
        this._chart?.resize?.();
        this._chart?.update?.('none');
      } catch (_) {}
    };
    requestAnimationFrame(() => {
      settle();
      requestAnimationFrame(settle);
    });
    const box = canvas.parentElement;
    if (box && typeof ResizeObserver !== 'undefined') {
      try { this._chartRo?.disconnect(); } catch (_) {}
      this._chartRo = new ResizeObserver(() => settle());
      this._chartRo.observe(box);
    }
  },

  _renkoStPlugin() {
    return {
      id: 'rbRenkoStLine',
      afterDatasetsDraw: (chart) => {
        const info = chart.$rbRenkoStLevel;
        if (!info || !(info.price > 0)) return;
        const yScale = chart.scales?.y;
        const area = chart.chartArea;
        if (!yScale || !area) return;
        const y = yScale.getPixelForValue(info.price);
        if (!Number.isFinite(y) || y < area.top || y > area.bottom) return;

        const ctx = chart.ctx;
        const color = info.nearFlip ? '#fbbf24' : (info.isLong ? '#4ade80' : '#f87171');
        const label = `ST ${info.price.toFixed(1)}`;
        ctx.save();
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.4;
        ctx.setLineDash([6, 4]);
        ctx.beginPath();
        ctx.moveTo(area.left, y);
        ctx.lineTo(area.right, y);
        ctx.stroke();
        ctx.setLineDash([]);

        ctx.font = '700 10px Inter, system-ui, sans-serif';
        const tw = ctx.measureText(label).width;
        const boxW = tw + 10;
        const boxH = 16;
        const bx = area.right - boxW - 6;
        const by = Math.max(area.top + 2, Math.min(area.bottom - boxH - 2, y - boxH / 2));

        ctx.fillStyle = '#0b1120';
        ctx.beginPath();
        if (typeof ctx.roundRect === 'function') ctx.roundRect(bx, by, boxW, boxH, 4);
        else ctx.rect(bx, by, boxW, boxH);
        ctx.fill();

        ctx.strokeStyle = color;
        ctx.lineWidth = 1;
        ctx.stroke();

        ctx.fillStyle = color;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, bx + 5, by + boxH / 2);
        ctx.restore();
      },
    };
  },

  async _updateRenkoFlipBadge(anchorEl, instId, liveSpot) {
    const sym = String(instId || '').toUpperCase();
    let badge = document.getElementById('rbRenkoFlipBadge');
    if (!badge && anchorEl?.parentElement) {
      badge = document.createElement('span');
      badge.id = 'rbRenkoFlipBadge';
      badge.className = 'rb-renko-flip-badge';
      badge.style.display = 'none';
      anchorEl.parentElement.insertBefore(badge, anchorEl.nextSibling);
    }
    if (!badge) return;
    if (sym !== 'NIFTY' && sym !== 'SENSEX') {
      badge.style.display = 'none';
      return;
    }

    const now = Date.now();
    if (!this._renkoBotCache || now - this._renkoBotCache.ts > 10000) {
      try {
        let botBase = '';
        try { botBase = localStorage.getItem('trade_bot_url') || ''; } catch (_) {}
        if (!botBase && typeof CONFIG !== 'undefined') {
          botBase = CONFIG.market?.proxyBaseUrl || CONFIG.trade?.botBaseUrl || '';
        }
        botBase = String(botBase || '').replace(/\/$/, '');
        const url = botBase ? `${botBase}/api/bots/renko-status` : '/api/bots/renko-status';
        const res = await fetch(url, { cache: 'no-store' });
        if (res.ok) {
          const data = await res.json();
          this._renkoBotCache = { ts: now, bots: data?.bots || {} };
        }
      } catch (_) {}
    }

    const info = this._renkoBotCache?.bots?.[sym];
    if (!info || !(info.lastSupertrend > 0)) {
      badge.style.display = 'none';
      return;
    }

    const spot = Number(liveSpot) > 0 ? Number(liveSpot) : Number(info.lastClosePx || 0);
    const st = Number(info.lastSupertrend);
    const isLong = info.lastTrend === 1;
    const distPts = isLong ? (spot - st) : (st - spot);
    const distPct = spot > 0 ? (Math.abs(distPts) / spot) * 100 : 0;
    const nearFlip = distPct <= 0.15;
    const dirLabel = isLong ? 'LONG' : 'SHORT';
    const nextDir = isLong ? 'SHORT' : 'LONG';

    badge.style.display = 'inline-block';
    badge.style.background = nearFlip ? 'rgba(245,158,11,0.22)' : (isLong ? 'rgba(34,197,94,0.14)' : 'rgba(239,68,68,0.14)');
    badge.style.border = `1px solid ${nearFlip ? 'rgba(245,158,11,0.75)' : (isLong ? 'rgba(34,197,94,0.45)' : 'rgba(239,68,68,0.45)')}`;
    badge.style.color = nearFlip ? '#fbbf24' : (isLong ? '#4ade80' : '#f87171');
    badge.textContent = `${nearFlip ? '⚠️ NEAR FLIP' : '🔄 Renko 15m'}: ${dirLabel} · Flip→${nextDir} @ ${st.toFixed(1)} (${distPts >= 0 ? '' : '-'}${Math.abs(distPts).toFixed(1)}p / ${distPct.toFixed(2)}%)`;
    badge.title = `Live bot state (${info.lastBarIso || ''}) vs current Spot ${spot.toFixed(1)}`;
    if (this._chart) {
      const prevSt = this._chart.$rbRenkoStLevel;
      this._chart.$rbRenkoStLevel = { price: st, isLong, nearFlip };
      if (!prevSt || prevSt.price !== st || prevSt.isLong !== isLong || prevSt.nearFlip !== nearFlip) {
        try { this._chart.draw(); } catch (_) {}
      }
    }

    // Browser notification on near-flip (<=0.15%, 15m cooldown) or trend flip
    this._renkoAlertMeta = this._renkoAlertMeta || {};
    const prevMeta = this._renkoAlertMeta[sym];
    const alertsOk = typeof DeskAlerts !== 'undefined' && DeskAlerts.enabled() && typeof Notification !== 'undefined' && Notification.permission === 'granted';
    if (alertsOk) {
      if (prevMeta && prevMeta.trend !== info.lastTrend) {
        new Notification(`🔄 ${sym} AI Renko 15m FLIPPED ${dirLabel}!`, { body: `Spot ${spot.toFixed(1)} | ST @ ${st.toFixed(1)}` });
      } else if (nearFlip && (!prevMeta?.nearAt || now - prevMeta.nearAt > 900000)) {
        new Notification(`⚠️ ${sym} AI Renko Near Flip→${nextDir}`, { body: `${Math.abs(distPts).toFixed(1)}p (${distPct.toFixed(2)}%) away · ST @ ${st.toFixed(1)}` });
        this._renkoAlertMeta[sym] = { trend: info.lastTrend, nearAt: now };
        return;
      }
    }
    this._renkoAlertMeta[sym] = { trend: info.lastTrend, nearAt: prevMeta?.nearAt || 0 };
  },
};

if (typeof window !== 'undefined') window.RangeEmaUI = RangeEmaUI;
