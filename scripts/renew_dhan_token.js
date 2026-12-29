#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const ENV_PATH = path.join(ROOT, '.env');
require('dotenv').config({ path: ENV_PATH });

const DHAN_APPS = [
  'trendrunner',
  'patrick-nifty-paper',
  'patrick-nifty-maxnet-paper',
  'ai-renko-nifty-live',
  'ai-renko-sensex-live',
  'manual-redbar-manager',
  'sweetspot-nifty-paper',
  'redbar-trade1-paper',
  'ha-cci-dhan-paper',
  'nov6-nifty-track1',
  'redbar-advanced-paper',
  'ai-renko-nifty-exp-paper',
  'ai-renko-sensex-ema200-paper',
  'nifty-orb-st-paper',
  'nifty-ic-paper',
];

function decodeExpIst(jwt) {
  try {
    const payload = JSON.parse(Buffer.from(String(jwt).split('.')[1], 'base64url').toString('utf8'));
    const expMs = Number(payload.exp) * 1000;
    return {
      expMs,
      expIst: new Date(expMs).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }),
    };
  } catch {
    return { expMs: 0, expIst: 'unknown' };
  }
}

async function sendTelegram(text) {
  const bot = process.env.TELEGRAM_BOT_TOKEN;
  const chat = process.env.TELEGRAM_CHAT_ID;
  if (!bot || !chat) return;
  try {
    await fetch(`https://api.telegram.org/bot${bot}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text }),
    });
  } catch (e) {
    console.error('[DHAN_RENEW] Telegram notify failed:', e.message);
  }
}

function updateEnvToken(newToken) {
  let content = fs.readFileSync(ENV_PATH, 'utf8');
  if (/^DHAN_ACCESS_TOKEN=/m.test(content)) {
    content = content.replace(/^DHAN_ACCESS_TOKEN=.*/m, `DHAN_ACCESS_TOKEN=${newToken}`);
  } else {
    content = `${content.trimEnd()}\nDHAN_ACCESS_TOKEN=${newToken}\n`;
  }
  fs.writeFileSync(ENV_PATH, content, 'utf8');
}

async function main() {
  const doRestart = process.argv.includes('--restart');
  const quietTg = process.argv.includes('--quiet-ok');
  const curToken = (process.env.DHAN_ACCESS_TOKEN || '').trim();
  const clientId = (process.env.DHAN_CLIENT_ID || '').trim();

  if (!curToken || !clientId) {
    const msg = '⚠️ [DHAN_RENEW] Missing DHAN_ACCESS_TOKEN or DHAN_CLIENT_ID in .env';
    console.error(msg);
    await sendTelegram(msg);
    process.exit(1);
  }

  const curMeta = decodeExpIst(curToken);
  if (curMeta.expMs && Date.now() >= curMeta.expMs) {
    const msg = `⚠️ [DHAN_RENEW] Current Dhan token already expired (${curMeta.expIst} IST). Paste a fresh token manually.`;
    console.error(msg);
    await sendTelegram(msg);
    process.exit(1);
  }

  const res = await fetch('https://api.dhan.co/v2/RenewToken', {
    method: 'GET',
    headers: {
      'access-token': curToken,
      dhanClientId: clientId,
      Accept: 'application/json',
    },
  });

  const rawText = await res.text();
  let data = null;
  try {
    data = JSON.parse(rawText);
  } catch {
    data = { raw: rawText };
  }

  if (!res.ok) {
    const msg = `⚠️ [DHAN_RENEW] RenewToken failed (HTTP ${res.status}): ${rawText.slice(0, 250)}`;
    console.error(msg);
    await sendTelegram(msg);
    process.exit(1);
  }

  const newToken = (data?.token || data?.accessToken || data?.dhanAccessToken || '').trim();
  if (!newToken || newToken.split('.').length !== 3) {
    const msg = `⚠️ [DHAN_RENEW] Unexpected RenewToken response: ${rawText.slice(0, 250)}`;
    console.error(msg);
    await sendTelegram(msg);
    process.exit(1);
  }

  // Verify new token against /v2/fundlimit before overwriting .env
  const verifyRes = await fetch('https://api.dhan.co/v2/fundlimit', {
    headers: { 'access-token': newToken, Accept: 'application/json' },
  });
  const verifyText = await verifyRes.text();
  if (!verifyRes.ok) {
    const msg = `⚠️ [DHAN_RENEW] New token failed /v2/fundlimit check (HTTP ${verifyRes.status}): ${verifyText.slice(0, 200)}`;
    console.error(msg);
    await sendTelegram(msg);
    process.exit(1);
  }

  const funds = JSON.parse(verifyText);
  updateEnvToken(newToken);
  const newMeta = decodeExpIst(newToken);
  console.log(`[DHAN_RENEW] Updated .env | New expiry: ${newMeta.expIst} IST | Avail: ₹${funds.availabelBalance}`);

  if (doRestart) {
    let appsToRestart = DHAN_APPS;
    try {
      const list = JSON.parse(execSync('pm2 jlist', { cwd: ROOT, encoding: 'utf8' }));
      const onlineSet = new Set(list.filter((p) => p?.pm2_env?.status === 'online').map((p) => p.name));
      appsToRestart = DHAN_APPS.filter((name) => onlineSet.has(name));
    } catch {}
    if (appsToRestart.length) {
      execSync(`pm2 restart ${appsToRestart.join(' ')} --update-env --silent && pm2 save --force`, {
        cwd: ROOT,
        stdio: 'inherit',
      });
    }
  }

  if (!quietTg) {
    await sendTelegram(
      `🔑 [DHAN_RENEW] Token auto-renewed\n` +
      `Expiry: ${newMeta.expIst} IST\n` +
      `Avail Balance: ₹${Number(funds.availabelBalance || 0).toLocaleString('en-IN')}`
    );
  }
}

main().catch(async (err) => {
  const msg = `⚠️ [DHAN_RENEW] Unhandled error: ${err.message}`;
  console.error(msg);
  await sendTelegram(msg);
  process.exit(1);
});
