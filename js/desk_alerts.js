'use strict';

/**
 * Red Bar Desk — PWA banner + Telegram relay on ENTER.
 * PWA / Telegram use separate dedupe keys.
 */
const DeskAlerts = {
  STORAGE_KEY: 'trendrunner_rb_alerts',
  SENT_KEY: 'trendrunner_rb_alert_sent',
  TTL_MS: 4 * 60 * 60 * 1000,
  // Oracle bot via Cloudflare quick tunnel (Render is alert-only / outdated).
  // If tunnel URL rotates after cloudflared restart, update Settings → Bot URL.
  DEFAULT_BOT_URL: 'https://seeks-domain-canberra-choir.trycloudflare.com',

  enabled() {
    try {
      const v = localStorage.getItem(this.STORAGE_KEY);
      if (v == null) return true;
      return v === '1' || v === 'true';
    } catch (_) {
      return false;
    }
  },

  setEnabled(on) {
    try { localStorage.setItem(this.STORAGE_KEY, on ? '1' : '0'); } catch (_) {}
  },

  permission() {
    if (typeof Notification === 'undefined') return 'unsupported';
    return Notification.permission;
  },

  async requestPermission() {
    if (typeof Notification === 'undefined') return 'unsupported';
    if (Notification.permission === 'granted') return 'granted';
    if (Notification.permission === 'denied') return 'denied';
    try {
      return await Notification.requestPermission();
    } catch (_) {
      return Notification.permission;
    }
  },

  /** Call once on desk boot — writes Bot URL into localStorage so Settings is not required. */
  ensureBotUrl() {
    const cfgUrl = (typeof CONFIG !== 'undefined')
      ? (CONFIG.market?.proxyBaseUrl || CONFIG.alerts?.botBaseUrl || CONFIG.trade?.botBaseUrl || '')
      : '';
    const url = (cfgUrl && String(cfgUrl).trim()) ? String(cfgUrl).trim().replace(/\/$/, '') : (this.DEFAULT_BOT_URL || this._botBaseUrl());
    if (!url) return '';
    try {
      const cur = String(localStorage.getItem('trade_bot_url') || '').trim();
      // Migrate off dead/outdated Render host or rotated trycloudflare tunnel so Place two-leg hits Oracle
      if (!cur || /onrender\.com/i.test(cur) || (cur.includes('trycloudflare.com') && url.includes('trycloudflare.com') && cur !== url)) {
        localStorage.setItem('trade_bot_url', url);
        return url;
      }
    } catch (_) {}
    return this._botBaseUrl();
  },

  _sentMap() {
    try {
      const raw = localStorage.getItem(this.SENT_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (_) {
      return {};
    }
  },

  _saveSent(map) {
    try { localStorage.setItem(this.SENT_KEY, JSON.stringify(map)); } catch (_) {}
  },

  _prune(map) {
    const now = Date.now();
    const out = {};
    for (const [k, t] of Object.entries(map || {})) {
      if (now - Number(t) < this.TTL_MS) out[k] = t;
    }
    return out;
  },

  ACTIONABLE: ['trade1_departure', 'trade2_confirmed', 'session_sweep', 'pob_reject'],

  _botBaseUrl() {
    try {
      const ls = localStorage.getItem('trade_bot_url');
      if (ls && String(ls).trim()) return String(ls).trim().replace(/\/$/, '');
    } catch (_) {}
    if (typeof CONFIG !== 'undefined') {
      const u = CONFIG.alerts?.botBaseUrl || CONFIG.trade?.botBaseUrl || '';
      if (u && String(u).trim()) return String(u).trim().replace(/\/$/, '');
    }
    return this.DEFAULT_BOT_URL;
  },

  _toast(msg, type) {
    try {
      if (typeof Dashboard !== 'undefined' && Dashboard._showToast) {
        Dashboard._showToast(msg, type || 'info');
      }
    } catch (_) {}
  },

  async relayTelegram() {
    // Legacy UI Telegram relay disabled: all active bots send Telegram directly from the Oracle VM.
    return false;
  },

  async maybeNotifyEnter() {
    // Legacy UI ENTER alerts (Afternoon breakout, etc.) disabled; active alerts are ±1x/±2x, OB, 1m Morning + PM2 bots.
    return false;
  },

  async maybeNotifyLevel(evt) {
    if (!this.enabled() || !evt || !evt.key) return false;
    let map = this._prune(this._sentMap());
    if (map[evt.key]) return false;
    map[evt.key] = Date.now();
    this._saveSent(map);

    if (evt.toast) this._toast(`${evt.title}: ${evt.body}`, 'info');
    // Only pop an OS notification when the user is on another tab/window; active tab gets the subtle toast only.
    if (typeof document !== 'undefined' && document.hidden && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      const opts = {
        body: evt.body,
        icon: new URL('icon-192.png', window.location.href).href,
        badge: new URL('icon-192.png', window.location.href).href,
        tag: `trendrunner-lvl-${evt.instrumentId}-${evt.tag || 'lvl'}`,
        renotify: true,
        data: { section: 'dashboardSection', instrumentId: evt.instrumentId },
      };
      try {
        if (navigator.serviceWorker?.ready) {
          const reg = await navigator.serviceWorker.ready;
          await reg.showNotification(evt.title, opts);
        } else {
          new Notification(evt.title, opts);
        }
      } catch (_) {}
    }
    return true;
  },

  clearInstrument(instrumentId) {
    if (!instrumentId) return;
    const prefixes = [`RB_${instrumentId}|`, `TG_RB_${instrumentId}|`];
    const map = this._sentMap();
    let changed = false;
    for (const k of Object.keys(map)) {
      if (prefixes.some((p) => k.startsWith(p))) {
        delete map[k];
        changed = true;
      }
    }
    if (changed) this._saveSent(map);
  },
};

if (typeof window !== 'undefined') window.DeskAlerts = DeskAlerts;
if (typeof module !== 'undefined' && module.exports) module.exports = DeskAlerts;
