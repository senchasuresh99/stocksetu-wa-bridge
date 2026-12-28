/**
 * StockSetu Local WhatsApp Bridge
 * Bundled Offline WA Snapshot + Auto-Clean Unauthenticated Session
 * + Fast Cached Queued PDF Sender + Detached-Frame Auto-Recovery
 * + Live WhatsApp Self-Service Bot (Balance / Ledger / Last Bill) & Storefront Order Receiver
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const express = require('express');
const cors = require('cors');
const QRCode = require('qrcode');
const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');

let puppeteerCore = null;
try {
  puppeteerCore = require('puppeteer-core');
} catch {}

// Optional bundled offline WhatsApp Web snapshot (used in Windows pkg desktop builds; optional in Cloud/Linux)
const WA_SNAPSHOT_VERSION = process.env.WA_SNAPSHOT_VERSION || '2.3000.1055790926-alpha';
let bundledWaHtml = '';
if (process.env.USE_BUNDLED_WA_SNAPSHOT !== '0') {
  try {
    bundledWaHtml = require('./wa-snapshot.cjs');
  } catch {}
}

const STOCKSETU_DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(process.env.LOCALAPPDATA || os.homedir(), 'StockSetu');

try {
  fs.mkdirSync(STOCKSETU_DATA_DIR, { recursive: true });
  process.chdir(STOCKSETU_DATA_DIR);
} catch (err) {
  console.error('[WhatsApp Bridge] Could not chdir to data dir:', err.message);
}

const LOG_FILE = path.join(STOCKSETU_DATA_DIR, 'bridge.log');

function logLine(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try {
    fs.appendFileSync(LOG_FILE, line);
  } catch {}
  console.log(msg);
}

const PORT = Number(process.env.PORT || 3001);
const HOST = process.env.HOST || (process.platform === 'win32' ? '127.0.0.1' : '0.0.0.0');
const WA_BRIDGE_SECRET = String(process.env.WA_BRIDGE_SECRET || '').trim();

const EXTRA_ORIGINS = String(process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const ALLOW_ALL_ORIGINS = EXTRA_ORIGINS.includes('*');

const ALLOWED_ORIGINS = new Set([
  'https://stocksetunew.netlify.app',
  'http://localhost:1420',
  'http://127.0.0.1:1420',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://tauri.localhost',
  'https://tauri.localhost',
  'tauri://localhost',
  ...EXTRA_ORIGINS.filter((o) => o !== '*')
]);

const app = express();
app.use(
  cors({
    origin(origin, callback) {
      if (!origin || ALLOW_ALL_ORIGINS || ALLOWED_ORIGINS.has(origin)) {
        return callback(null, true);
      }
      return callback(new Error(`Origin not allowed by CORS: ${origin}`));
    },
    allowedHeaders: ['Content-Type', 'Authorization', 'x-bridge-secret']
  })
);
app.use(express.json({ limit: '15mb' }));

function isValidBridgeSecret(candidate) {
  if (!WA_BRIDGE_SECRET || !candidate) return false;
  const h1 = crypto.createHash('sha256').update(String(candidate)).digest();
  const h2 = crypto.createHash('sha256').update(WA_BRIDGE_SECRET).digest();
  return crypto.timingSafeEqual(h1, h2);
}

// Optional API Secret protection for 24/7 Cloud deployments (set WA_BRIDGE_SECRET env var)
app.use((req, res, next) => {
  if (!WA_BRIDGE_SECRET) return next();
  if (req.method === 'OPTIONS' || req.path === '/' || req.path === '/health' || req.path === '/qr') {
    return next();
  }
  const hdrSecret = String(req.headers['x-bridge-secret'] || '').trim();
  const authHdr = String(req.headers['authorization'] || '').trim();
  const bearer = authHdr.toLowerCase().startsWith('bearer ') ? authHdr.slice(7).trim() : '';
  const querySecret = String(req.query?.secret || '').trim();
  if (isValidBridgeSecret(hdrSecret) || isValidBridgeSecret(bearer) || isValidBridgeSecret(querySecret)) {
    return next();
  }
  return res.status(401).json({ ok: false, error: 'Unauthorized: invalid or missing Cloud Bridge Secret.' });
});

function findBrowserPath() {
  if (process.platform !== 'win32') {
    const linuxCandidates = [
      process.env.PUPPETEER_EXECUTABLE_PATH,
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/google-chrome',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    ];
    return linuxCandidates.find((p) => p && fs.existsSync(p));
  }
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const localApp = process.env.LOCALAPPDATA || '';
  const candidates = [
    process.env.PUPPETEER_EXECUTABLE_PATH,
    path.join(pf, 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(pf86, 'Google\\Chrome\\Application\\chrome.exe'),
    localApp ? path.join(localApp, 'Google\\Chrome\\Application\\chrome.exe') : '',
    path.join(pf86, 'Microsoft\\Edge\\Application\\msedge.exe'),
    path.join(pf, 'Microsoft\\Edge\\Application\\msedge.exe'),
    path.join(pf, 'BraveSoftware\\Brave-Browser\\Application\\brave.exe'),
    path.join(pf86, 'BraveSoftware\\Brave-Browser\\Application\\brave.exe'),
    localApp ? path.join(localApp, 'Chromium\\Application\\chrome.exe') : ''
  ];

  return candidates.find((p) => p && fs.existsSync(p));
}

const executablePath = findBrowserPath();

if (executablePath) {
  logLine(`[WhatsApp Bridge] Using browser: ${executablePath}`);
} else {
  logLine(
    '[WhatsApp Bridge] Chrome/Edge/Brave not found in default paths; using Puppeteer cache.'
  );
}

let bridgeState = {
  status: 'initializing',
  progressText: 'Starting WhatsApp bridge...',
  qrDataUrl: '',
  qrUpdatedAt: 0,
  pairingCode: '',
  pairingPhone: '',
  pairingCodeUpdatedAt: 0,
  connectedPhone: '',
  error: ''
};

let pendingPairPhone = '';
let pairingCodeWaiters = [];

function cleanPairingCode(raw) {
  return String(raw || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 8);
}

function formatPairingCode(raw) {
  const c = cleanPairingCode(raw);
  return c.length === 8 ? `${c.slice(0, 4)}-${c.slice(4)}` : c;
}

function resolvePairingWaiters(code) {
  const list = pairingCodeWaiters.splice(0);
  list.forEach((w) => {
    try {
      clearTimeout(w.timer);
      w.resolve(code);
    } catch {}
  });
}

function rejectPairingWaiters(err) {
  const list = pairingCodeWaiters.splice(0);
  list.forEach((w) => {
    try {
      clearTimeout(w.timer);
      w.reject(err);
    } catch {}
  });
}

const AUTH_DATA_PATH = path.join(STOCKSETU_DATA_DIR, 'wwebjs_auth');
const WEB_CACHE_PATH = path.join(STOCKSETU_DATA_DIR, 'wwebjs_cache');
const AUTH_FLAG_FILE = path.join(STOCKSETU_DATA_DIR, 'session_authenticated.flag');
const WA_BOT_CACHE_FILE = path.join(STOCKSETU_DATA_DIR, 'wa-bot-cache.json');

// ==========================================
// SELF-SERVICE WA BOT & STOREFRONT ORDER RECEIVER
// ==========================================
const waBotCooldownMap = new Map();
const waBotState = {
  enabled: false,
  companyName: '',
  upiId: '',
  replyBalance: 'Namaste {Party}, aapka current balance {Balance} hai. UPI se pay karein: {UPI}',
  replyLastBill: 'Namaste {Party}, aapka last bill #{BillNo} ({Date}) ₹{Amount} ka tha. Due: {Due}.',
  replyLedgerHeader: '*{Company} — Mini Ledger for {Party}*',
  autoAckStorefrontOrders: true,
  parties: [],
  lastSyncedAt: '',
  repliesSent: 0,
  pendingOrders: []
};

try {
  if (fs.existsSync(WA_BOT_CACHE_FILE)) {
    const savedBot = JSON.parse(fs.readFileSync(WA_BOT_CACHE_FILE, 'utf8'));
    if (savedBot && typeof savedBot === 'object') {
      Object.assign(waBotState, savedBot, {
        parties: Array.isArray(savedBot.parties) ? savedBot.parties : [],
        pendingOrders: Array.isArray(savedBot.pendingOrders) ? savedBot.pendingOrders : []
      });
      logLine(`[WA-Bot] Restored bot cache (${waBotState.parties.length} parties, enabled=${waBotState.enabled}).`);
    }
  }
} catch (err) {
  logLine(`[WA-Bot] Could not load bot cache: ${err.message}`);
}

function persistWaBotCache() {
  try {
    fs.mkdirSync(STOCKSETU_DATA_DIR, { recursive: true });
    fs.writeFileSync(
      WA_BOT_CACHE_FILE,
      JSON.stringify(
        {
          enabled: waBotState.enabled,
          companyName: waBotState.companyName,
          upiId: waBotState.upiId,
          replyBalance: waBotState.replyBalance,
          replyLastBill: waBotState.replyLastBill,
          replyLedgerHeader: waBotState.replyLedgerHeader,
          autoAckStorefrontOrders: waBotState.autoAckStorefrontOrders,
          parties: waBotState.parties,
          lastSyncedAt: waBotState.lastSyncedAt,
          repliesSent: waBotState.repliesSent,
          pendingOrders: waBotState.pendingOrders.slice(0, 50)
        },
        null,
        2
      ),
      'utf8'
    );
  } catch (err) {
    logLine(`[WA-Bot] Cache write failed: ${err.message}`);
  }
}

function normalizePhone10(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  return digits.length > 10 ? digits.slice(-10) : digits;
}

function formatBotINR(val) {
  const n = Number(val || 0);
  try {
    return '₹' + n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  } catch {
    return '₹' + n.toFixed(2);
  }
}

function buildBotUpiLink(upiId, companyName, amount) {
  const pa = String(upiId || '').trim();
  if (!pa) return '';
  const pn = encodeURIComponent(String(companyName || 'Store').trim());
  const am = Number(amount || 0) > 0 ? `&am=${Number(amount).toFixed(2)}` : '';
  return `upi://pay?pa=${encodeURIComponent(pa)}&pn=${pn}${am}&cu=INR`;
}

function detectWaBotIntent(rawBody) {
  const body = String(rawBody || '').trim();
  if (!body) return null;
  const low = body.toLowerCase();

  if (
    /^\*?new order for\b/i.test(body) ||
    (/^\s*1\.\s+.+[—–-]\s*\d+/m.test(body) && /total\s*(items|qty)/i.test(body))
  ) {
    return 'storefront_order';
  }

  if (body.length > 45) return null;

  if (
    /\b(last\s*bill|last\s*invoice|latest\s*bill|pichla\s*bill|bill)\b/i.test(low) ||
    /(आखिरी\s*बिल|पिछला\s*बिल|बिल)/.test(body)
  ) {
    return 'last_bill';
  }

  if (
    /\b(ledger|statement|mini\s*statement|khata|khatha)\b/i.test(low) ||
    /(खाता|लेजर|स्टेटमेंट)/.test(body)
  ) {
    return 'ledger';
  }

  if (
    /\b(balance|bal|due|dues|hisab|hisaab|baki|baaki|outstanding|pending|udhar|udhaar)\b/i.test(low) ||
    /(बैलेंस|बाकी|हिसाब|उधार)/.test(body)
  ) {
    return 'balance';
  }

  return null;
}

const lidToPhoneCache = new Map(); // lidJid -> { phone10, name, ts }

function findWaBotPartyByPhone10(phone10) {
  if (!phone10 || phone10.length < 10) return null;
  return (waBotState.parties || []).find((p) => normalizePhone10(p.phone10 || p.phone) === phone10) || null;
}

function findWaBotPartyByName(rawName) {
  const needle = String(rawName || '').trim().replace(/\s+/g, ' ').toLowerCase();
  if (!needle || needle.length < 2) return null;
  const exact = (waBotState.parties || []).find(
    (p) => String(p.name || '').trim().replace(/\s+/g, ' ').toLowerCase() === needle
  );
  if (exact) return exact;
  return (
    (waBotState.parties || []).find((p) => {
      const pn = String(p.name || '').trim().replace(/\s+/g, ' ').toLowerCase();
      return pn && (pn.includes(needle) || needle.includes(pn));
    }) || null
  );
}

async function resolveIncomingSender(msg, body) {
  const fromJid = String(msg?.from || '');
  const isLid = fromJid.endsWith('@lid');
  let phone10 = '';
  let displayName = String(msg?._data?.notifyName || '').trim();

  // Extract explicit "From: ..." line from storefront message if customer typed it
  let textFromName = '';
  const fromMatch = String(body || '').match(/^\s*from\s*:\s*(.+)$/im);
  if (fromMatch && fromMatch[1]) {
    textFromName = String(fromMatch[1]).trim();
  }

  // 1. Direct @c.us JID always holds the real phone number
  if (!isLid) {
    const direct = normalizePhone10(fromJid.split('@')[0]);
    if (direct.length === 10) phone10 = direct;
  }

  // 2. For @lid JIDs, check cache, raw message metadata, and official client.getContactLidAndPhone()
  if (isLid) {
    const cached = lidToPhoneCache.get(fromJid);
    if (cached && cached.phone10) {
      phone10 = cached.phone10;
      if (!displayName && cached.name) displayName = cached.name;
    }

    // Check internal _data fields if WhatsApp included senderPn / remoteJidAlt
    if (!phone10) {
      const altCandidates = [
        msg?._data?.senderPn,
        msg?._data?.fromPn,
        msg?._data?.remoteJidAlt,
        msg?._data?.id?.remotePn
      ];
      for (const cand of altCandidates) {
        if (cand && !String(cand).endsWith('@lid')) {
          const p = normalizePhone10(String(cand).split('@')[0]);
          if (p.length === 10) {
            phone10 = p;
            break;
          }
        }
      }
    }

    // Official whatsapp-web.js v1.34+ LID -> Phone resolver
    if (!phone10 && client && typeof client.getContactLidAndPhone === 'function') {
      try {
        const mapped = await Promise.race([
          client.getContactLidAndPhone([fromJid]),
          new Promise((resolve) => setTimeout(() => resolve(null), 4000))
        ]);
        const item = Array.isArray(mapped) ? mapped[0] : null;
        if (item && item.pn && !String(item.pn).endsWith('@lid')) {
          const p = normalizePhone10(String(item.pn).split('@')[0]);
          if (p.length === 10) phone10 = p;
        }
      } catch (err) {
        logLine(`[WA-Bot] getContactLidAndPhone fallback for ${fromJid}: ${err?.message || err}`);
      }
    }
  }

  // 3. Fetch WhatsApp contact / chat display name (and non-LID number if available)
  try {
    const contact = await Promise.race([
      msg.getContact(),
      new Promise((resolve) => setTimeout(() => resolve(null), 3000))
    ]);
    if (contact) {
      if (!phone10 && contact.id?.server !== 'lid') {
        const cNum = normalizePhone10(contact.number || contact.id?.user || '');
        if (cNum.length === 10) phone10 = cNum;
      }
      const cName = String(contact.name || contact.pushname || contact.shortName || '').trim();
      if (cName && !/^\d{10,}$/.test(cName.replace(/\D/g, ''))) {
        displayName = cName;
      }
    }
  } catch {}

  if (!displayName) {
    try {
      const chat = await Promise.race([
        msg.getChat(),
        new Promise((resolve) => setTimeout(() => resolve(null), 2500))
      ]);
      const chName = String(chat?.name || '').trim();
      if (chName && !/^\d{10,}$/.test(chName.replace(/\D/g, ''))) {
        displayName = chName;
      }
    } catch {}
  }

  // 4. Match against synced StockSetu parties (phone first, then storefront From: name, then WhatsApp contact name)
  let matchedParty = phone10 ? findWaBotPartyByPhone10(phone10) : null;
  if (!matchedParty && textFromName) matchedParty = findWaBotPartyByName(textFromName);
  if (!matchedParty && displayName) matchedParty = findWaBotPartyByName(displayName);

  // If matched by name on an @lid contact, use the saved party's real 10-digit phone number
  if (matchedParty && !phone10) {
    phone10 = normalizePhone10(matchedParty.phone10 || matchedParty.phone);
  }

  // Cache resolved LID -> real phone so future messages resolve instantly
  if (isLid && phone10) {
    if (lidToPhoneCache.size >= 500) {
      lidToPhoneCache.delete(lidToPhoneCache.keys().next().value);
    }
    lidToPhoneCache.set(fromJid, { phone10, name: matchedParty?.name || displayName, ts: Date.now() });
  }

  return {
    phone10,
    displayName: matchedParty?.name || textFromName || displayName || '',
    matchedParty
  };
}

function formatWaBotReply(intent, party) {
  const compName = String(waBotState.companyName || 'StockSetu Store').trim();
  const upiId = String(waBotState.upiId || '').trim();
  const dueAmt = party.balanceType === 'To Receive' ? Number(party.balance || 0) : 0;
  const upiLink = dueAmt > 0 && upiId ? buildBotUpiLink(upiId, compName, dueAmt) : (upiId || 'N/A');

  if (intent === 'balance') {
    const tpl = String(
      waBotState.replyBalance ||
        'Namaste {Party}, aapka current balance {Balance} hai. UPI se pay karein: {UPI}'
    );
    return tpl
      .replace(/\{Party\}/gi, party.name || 'Customer')
      .replace(/\{Balance\}/gi, party.balanceFormatted || formatBotINR(party.balance))
      .replace(/\{UPI\}/gi, upiLink)
      .replace(/\{Company\}/gi, compName);
  }

  if (intent === 'last_bill') {
    if (!party.lastBill || !party.lastBill.billNo) {
      return `Namaste ${party.name}, aapka koi recent invoice record nahi mila (${compName}).`;
    }
    const lb = party.lastBill;
    const tpl = String(
      waBotState.replyLastBill ||
        'Namaste {Party}, aapka last bill #{BillNo} ({Date}) ₹{Amount} ka tha. Due: {Due}.'
    );
    return tpl
      .replace(/\{Party\}/gi, party.name || 'Customer')
      .replace(/\{BillNo\}/gi, String(lb.billNo || ''))
      .replace(/\{Date\}/gi, String(lb.date || ''))
      .replace(/\{Amount\}/gi, Number(lb.amount || 0).toFixed(2))
      .replace(/\{Paid\}/gi, formatBotINR(lb.paid || 0))
      .replace(/\{Due\}/gi, formatBotINR(lb.due || 0))
      .replace(/\{Company\}/gi, compName);
  }

  if (intent === 'ledger') {
    const header = String(waBotState.replyLedgerHeader || '*{Company} — Mini Ledger for {Party}*')
      .replace(/\{Company\}/gi, compName)
      .replace(/\{Party\}/gi, party.name || 'Customer');
    const entries = Array.isArray(party.recentLedger) ? party.recentLedger.slice(0, 6) : [];
    const lines =
      entries.length > 0
        ? entries.map((e, i) => `${i + 1}. ${e.date} | ${e.type} #${e.refNo} | ${formatBotINR(e.amount)}`)
        : ['No recent transactions found.'];
    return [
      header,
      '',
      ...lines,
      '',
      `*Current Balance:* ${party.balanceFormatted || formatBotINR(party.balance)}`,
      dueAmt > 0 && upiId ? `Pay via UPI: ${upiLink}` : ''
    ]
      .filter(Boolean)
      .join('\n');
  }

  return '';
}

async function handleBotIncomingMessage(msg) {
  try {
    if (!msg || msg.fromMe) return;
    const fromJid = String(msg.from || '');
    if (
      !fromJid ||
      fromJid.endsWith('@g.us') ||
      fromJid === 'status@broadcast' ||
      fromJid.endsWith('@newsletter')
    ) {
      return;
    }

    const body = String(msg.body || '').trim();
    if (!body) return;

    const intent = detectWaBotIntent(body);
    if (!intent) return;

    const { phone10, displayName, matchedParty } = await resolveIncomingSender(msg, body);

    if (intent === 'storefront_order') {
      const orderObj = {
        id: `WAORD-${Date.now()}-${Math.floor(Math.random() * 999)}`,
        receivedAt: new Date().toISOString(),
        fromPhone: phone10 || '',
        fromName: matchedParty?.name || displayName || '',
        matchedPartyId: matchedParty?.id || '',
        text: body
      };
      waBotState.pendingOrders.unshift(orderObj);
      waBotState.pendingOrders = waBotState.pendingOrders.slice(0, 50);
      persistWaBotCache();
      logLine(
        `[WA-Bot] Captured storefront order from ${orderObj.fromName || 'Unknown'} (${orderObj.fromPhone || fromJid})`
      );

      if (waBotState.enabled && waBotState.autoAckStorefrontOrders !== false) {
        const ack = `Order received by *${waBotState.companyName || 'StockSetu Store'}*! We are preparing your Sale Order and will confirm shortly.`;
        await enqueueWhatsAppDelivery({ chatId: fromJid, normalized: phone10 || fromJid, media: null, caption: ack });
        waBotState.repliesSent += 1;
        persistWaBotCache();
      }
      return;
    }

    if (!waBotState.enabled) return;
    if (!matchedParty) {
      logLine(`[WA-Bot] Ignored '${intent}' from unsaved number ${phone10 || fromJid} (not in ${waBotState.parties.length} synced parties).`);
      return;
    }

    const now = Date.now();
    const lastTs = waBotCooldownMap.get(phone10) || 0;
    if (now - lastTs < 15000) return;
    waBotCooldownMap.set(phone10, now);

    const replyText = formatWaBotReply(intent, matchedParty);
    if (replyText) {
      await enqueueWhatsAppDelivery({ chatId: fromJid, normalized: `91${phone10}`, media: null, caption: replyText });
      waBotState.repliesSent += 1;
      persistWaBotCache();
      logLine(`[WA-Bot] Auto-replied (${intent}) to ${matchedParty.name} (+91${phone10})`);
    }
  } catch (err) {
    logLine(`[WA-Bot] Incoming message error: ${err?.message || err}`);
  }
}

function clearAuthFlag() {
  try {
    if (fs.existsSync(AUTH_FLAG_FILE)) {
      fs.unlinkSync(AUTH_FLAG_FILE);
    }
  } catch {}
}

/**
 * Deletes wwebjs_auth if the user has not completed QR authentication yet (or on forced reset).
 * Prevents dirty/unauthenticated Chrome profiles from caching the /login/ redirect and hanging 120s.
 */
function prepareSessionDir(forceReset = false) {
  const isAuthenticated = fs.existsSync(AUTH_FLAG_FILE);
  if (forceReset || !isAuthenticated) {
    clearAuthFlag();
    try {
      if (fs.existsSync(AUTH_DATA_PATH)) {
        fs.rmSync(AUTH_DATA_PATH, { recursive: true, force: true });
        logLine('[WhatsApp Bridge] Cleared unauthenticated/stale wwebjs_auth profile.');
      }
    } catch (err) {
      logLine(`[WhatsApp Bridge] Could not clear wwebjs_auth: ${err.message}`);
    }
  }
}

function ensureBundledWaCache() {
  fs.mkdirSync(WEB_CACHE_PATH, { recursive: true });
  if (!bundledWaHtml) return false;
  const targetFile = path.join(WEB_CACHE_PATH, `${WA_SNAPSHOT_VERSION}.html`);
  if (!fs.existsSync(targetFile) || fs.statSync(targetFile).size < 100000) {
    fs.writeFileSync(targetFile, bundledWaHtml, 'utf8');
  }
  return true;
}

function cleanupStaleBrowserLocks(forceKill = false) {
  const sessionDir = path.join(AUTH_DATA_PATH, 'session');
  const lockNames = ['SingletonLock', 'SingletonSocket', 'SingletonCookie', 'lockfile'];
  const hasLock = lockNames.some((n) => fs.existsSync(path.join(sessionDir, n)));

  if (process.platform === 'win32' && (forceKill || hasLock)) {
    try {
      execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          "Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'chrome.exe' -or $_.Name -eq 'msedge.exe' -or $_.Name -eq 'brave.exe') -and ($_.CommandLine -like '*wwebjs_auth*') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
        ],
        {
          stdio: 'ignore',
          windowsHide: true,
          timeout: 4000
        }
      );
    } catch {}
  }

  for (const lockName of lockNames) {
    const lockPath = path.join(sessionDir, lockName);
    try {
      if (fs.existsSync(lockPath)) {
        fs.unlinkSync(lockPath);
      }
    } catch {}
  }
}

function validateSafeWebhookUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    return { ok: false, error: 'Invalid Webhook URL format.' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Webhook URL must use HTTPS.' };
  }
  const host = String(parsed.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    return { ok: false, error: 'Webhook URL cannot target local or internal hosts.' };
  }
  // Block private, loopback, link-local, and metadata IPv4/IPv6 ranges
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(host)) {
    const parts = host.split('.').map(Number);
    if (
      parts.some((n) => n < 0 || n > 255) ||
      parts[0] === 0 ||
      parts[0] === 10 ||
      parts[0] === 127 ||
      (parts[0] === 169 && parts[1] === 254) ||
      (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
      (parts[0] === 192 && parts[1] === 168) ||
      (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127)
    ) {
      return { ok: false, error: 'Webhook URL cannot target private or link-local IP addresses.' };
    }
  } else if (host.includes(':')) {
    if (
      host === '::1' ||
      host === '::' ||
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      host.startsWith('fe80') ||
      host.startsWith('::ffff:127.') ||
      host.startsWith('::ffff:10.') ||
      host.startsWith('::ffff:169.254.') ||
      host.startsWith('::ffff:192.168.')
    ) {
      return { ok: false, error: 'Webhook URL cannot target private IPv6 addresses.' };
    }
  }
  return { ok: true, url: parsed.toString() };
}

function sanitizePdfFilename(rawName) {
  const cleaned = String(rawName || 'Invoice.pdf')
    .replace(/[^a-zA-Z0-9._ -]/g, '_')
    .trim();
  const base = cleaned.replace(/\.pdf$/i, '') || 'Invoice';
  return `${base}.pdf`;
}

function isDetachedOrClosedError(err) {
  return /detached Frame|Target closed|Session closed|Execution context|Protocol error|Navigation failed|Browser not ready/i.test(
    String(err?.message || err || '')
  );
}

const pdfBufferCache = new Map();
const MAX_PDF_CACHE = 15;

function getPdfCacheKey(html, paperSize) {
  return crypto
    .createHash('sha256')
    .update(`${paperSize || 'A4'}::${html}`)
    .digest('hex');
}

function getPdfOptions(paperSize) {
  if (paperSize === 'Thermal') {
    return {
      width: '80mm',
      printBackground: true,
      tagged: false,
      margin: { top: '4mm', bottom: '4mm', left: '4mm', right: '4mm' }
    };
  }
  return {
    format: paperSize === 'A5' ? 'A5' : 'A4',
    printBackground: true,
    tagged: false,
    margin: { top: '8mm', bottom: '8mm', left: '8mm', right: '8mm' }
  };
}

let client = null;
let reusablePdfPage = null;
let pdfRenderQueue = Promise.resolve();

function isWhatsAppPageAlive() {
  try {
    if (!client || !client.pupBrowser || !client.pupBrowser.isConnected()) {
      return false;
    }
    if (!client.pupPage || client.pupPage.isClosed()) {
      return false;
    }
    const mf = client.pupPage.mainFrame();
    return Boolean(mf && !mf.detached);
  } catch {
    return false;
  }
}

async function resetPdfPage() {
  const old = reusablePdfPage;
  reusablePdfPage = null;
  if (old) {
    await old.close().catch(() => {});
  }
}

async function getPdfPage() {
  if (
    reusablePdfPage &&
    !reusablePdfPage.isClosed() &&
    client &&
    client.pupBrowser &&
    client.pupBrowser.isConnected() &&
    reusablePdfPage.browser() === client.pupBrowser
  ) {
    try {
      const mf = reusablePdfPage.mainFrame();
      if (mf && !mf.detached) {
        return reusablePdfPage;
      }
    } catch {}
  }

  await resetPdfPage();

  if (!client || !client.pupBrowser || !client.pupBrowser.isConnected()) {
    return null;
  }

  reusablePdfPage = await client.pupBrowser.newPage();
  await reusablePdfPage.setJavaScriptEnabled(false).catch(() => {});
  await reusablePdfPage.setRequestInterception(true);

  reusablePdfPage.on('request', (req) => {
    const url = req.url();
    if (
      url.startsWith('data:') ||
      url.startsWith('about:') ||
      url.startsWith('blob:') ||
      url.startsWith(`http://127.0.0.1:${PORT}/`) ||
      url.startsWith(`http://localhost:${PORT}/`)
    ) {
      req.continue();
    } else {
      req.abort();
    }
  });

  reusablePdfPage.on('close', () => {
    reusablePdfPage = null;
  });

  return reusablePdfPage;
}

function renderHtmlToPdfBuffer(invoiceHtml, paperSize) {
  const cacheKey = getPdfCacheKey(invoiceHtml, paperSize);
  if (pdfBufferCache.has(cacheKey)) {
    return Promise.resolve(pdfBufferCache.get(cacheKey));
  }

  const runOnce = async () => {
    const page = await getPdfPage();
    if (!page) {
      throw new Error('Browser not ready');
    }

    await page.setContent(invoiceHtml, { waitUntil: 'domcontentloaded', timeout: 15000 });
    const raw = await page.pdf(getPdfOptions(paperSize));
    return Buffer.from(raw);
  };

  const run = async () => {
    let buf;
    try {
      buf = await runOnce();
    } catch (err) {
      if (!isDetachedOrClosedError(err)) throw err;
      logLine(`[WhatsApp Bridge] PDF frame detached (${err.message}) — recreating tab and retrying...`);
      await resetPdfPage();
      buf = await runOnce();
    }

    if (pdfBufferCache.size >= MAX_PDF_CACHE) {
      pdfBufferCache.delete(pdfBufferCache.keys().next().value);
    }
    pdfBufferCache.set(cacheKey, buf);
    return buf;
  };

  const task = pdfRenderQueue.then(run, run);
  pdfRenderQueue = task.catch(() => {});
  return task;
}

async function renderPdfWithTempBrowser(finalHtml, paperSize) {
  let tempBrowser = null;
  let tempPage = null;
  try {
    const puppeteer = puppeteerCore || require('puppeteer-core');
    tempBrowser = await puppeteer.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--no-first-run',
        '--no-default-browser-check'
      ]
    });
    tempPage = await tempBrowser.newPage();
    await tempPage.setJavaScriptEnabled(false).catch(() => {});
    await tempPage.setRequestInterception(true);
    tempPage.on('request', (req) => {
      const url = req.url();
      if (
        url.startsWith('data:') ||
        url.startsWith('about:') ||
        url.startsWith('blob:') ||
        url.startsWith(`http://127.0.0.1:${PORT}/`) ||
        url.startsWith(`http://localhost:${PORT}/`)
      ) {
        req.continue();
      } else {
        req.abort();
      }
    });
    await tempPage.setContent(finalHtml, { waitUntil: 'domcontentloaded', timeout: 15000 });
    return Buffer.from(await tempPage.pdf(getPdfOptions(paperSize)));
  } finally {
    if (tempPage) {
      await tempPage.close().catch(() => {});
    }
    if (tempBrowser) {
      await tempBrowser.close().catch(() => {});
    }
  }
}

const verifiedNumberCache = new Map();
const NUMBER_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
let waSendQueue = Promise.resolve();

// Works across ALL whatsapp-web.js versions (1.23 through 1.34.8+ where Store was replaced by WAWebCollections)
const WWEBJS_CHECK_EXPR =
  'Boolean(window.WWebJS && (typeof window.WWebJS.sendMessage === "function" || typeof window.WWebJS.getChat === "function" || typeof window.WWebJS.getChats === "function"))';

async function checkWWebJsReadyNow() {
  if (!isWhatsAppPageAlive()) return false;
  try {
    const ok = await Promise.race([
      client.pupPage.evaluate(WWEBJS_CHECK_EXPR),
      new Promise((resolve) => setTimeout(() => resolve(false), 2000))
    ]);
    return Boolean(ok);
  } catch {
    return false;
  }
}

async function waitForWWebJsReady(timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await checkWWebJsReadyNow()) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

async function resolveWhatsAppChatId(normalized) {
  const cached = verifiedNumberCache.get(normalized);
  if (cached && Date.now() - cached.ts < NUMBER_CACHE_TTL_MS) {
    return { chatId: cached.chatId, registered: true, fromCache: true };
  }

  try {
    const numId = await Promise.race([
      client.getNumberId(normalized),
      new Promise((resolve) => setTimeout(() => resolve('__TIMEOUT__'), 3000))
    ]);

    if (numId === null) {
      return { chatId: null, registered: false, fromCache: false };
    }

    const chatId =
      numId && numId !== '__TIMEOUT__' && numId._serialized
        ? numId._serialized
        : `${normalized}@c.us`;

    if (numId !== '__TIMEOUT__') {
      if (verifiedNumberCache.size >= 500) {
        verifiedNumberCache.delete(verifiedNumberCache.keys().next().value);
      }
      verifiedNumberCache.set(normalized, { chatId, ts: Date.now() });
    }
    return { chatId, registered: true, fromCache: false };
  } catch (lookupErr) {
    logLine('[WhatsApp Bridge] getNumberId fallback: ' + (lookupErr?.message || lookupErr));
    return { chatId: `${normalized}@c.us`, registered: true, fromCache: false };
  }
}

function enqueueWhatsAppDelivery({ chatId, normalized, media, caption }) {
  const job = async () => {
    const ready = await waitForWWebJsReady(12000);
    if (!ready || !client) {
      throw new Error('WhatsApp Web is still syncing (WWebJS not ready)');
    }

    const tSend = Date.now();
    const attemptSend = () =>
      media
        ? client.sendMessage(chatId, media, {
            caption: caption || '',
            sendMediaAsDocument: true,
            sendSeen: false
          })
        : client.sendMessage(chatId, caption || '', { sendSeen: false });

    try {
      await attemptSend();
      logLine(`[WhatsApp Bridge] Delivered to +${normalized} in ${Date.now() - tSend}ms`);
    } catch (firstErr) {
      logLine(`[WhatsApp Bridge] Send retry for +${normalized}: ${firstErr?.message || firstErr}`);
      await waitForWWebJsReady(8000);
      await new Promise((r) => setTimeout(r, 1200));
      await attemptSend();
      logLine(`[WhatsApp Bridge] Delivered to +${normalized} on retry in ${Date.now() - tSend}ms`);
    }
  };

  const task = waSendQueue.then(job, job);
  waSendQueue = task.catch((err) => {
    logLine(
      `[WhatsApp Bridge] Background delivery failed for +${normalized}: ${err?.message || err}`
    );
    if (isDetachedOrClosedError(err) && !isWhatsAppPageAlive()) {
      safeReinitialize();
    }
  });
  return task;
}

function attachClientListeners(c) {
  c.on('loading_screen', (percent, message) => {
    logLine(`[WhatsApp Bridge] Loading: ${percent}% - ${message}`);
    if (bridgeState.status !== 'ready') {
      bridgeState = {
        ...bridgeState,
        status: 'initializing',
        progressText: `Loading WhatsApp Web (${percent}%)${message ? ' — ' + message : ''}...`
      };
    }
  });

  c.on('authenticated', () => {
    logLine('[WhatsApp Bridge] Authenticated successfully — syncing WhatsApp Web...');
    pendingPairPhone = '';
    rejectPairingWaiters(new Error('Already authenticated'));
    try {
      fs.writeFileSync(AUTH_FLAG_FILE, new Date().toISOString(), 'utf8');
    } catch {}
    bridgeState = {
      status: 'initializing',
      progressText: 'Authenticated! Syncing chats...',
      qrDataUrl: '',
      qrUpdatedAt: 0,
      pairingCode: '',
      pairingPhone: '',
      pairingCodeUpdatedAt: 0,
      connectedPhone: '',
      error: ''
    };
  });

  c.on('auth_failure', (message) => {
    logLine(`[WhatsApp Bridge] Authentication failure: ${message}`);
    pendingPairPhone = '';
    rejectPairingWaiters(new Error(`Authentication failure: ${message}`));
    clearAuthFlag();
    bridgeState = {
      status: 'error',
      progressText: 'Authentication failed',
      qrDataUrl: '',
      qrUpdatedAt: 0,
      pairingCode: '',
      pairingPhone: '',
      pairingCodeUpdatedAt: 0,
      connectedPhone: '',
      error: `Authentication failure: ${message}`
    };
  });

  c.on('code', (rawCode) => {
    const cleanCode = cleanPairingCode(rawCode);
    if (!cleanCode) return;
    const activePhone = pendingPairPhone || bridgeState.pairingPhone || '';
    bridgeState = {
      ...bridgeState,
      status: 'qr',
      progressText: '8-digit pairing code ready — enter in WhatsApp',
      pairingCode: cleanCode,
      pairingPhone: activePhone,
      pairingCodeUpdatedAt: Date.now(),
      connectedPhone: '',
      error: ''
    };
    logLine(`[WhatsApp Bridge] Pairing code ready for +${activePhone || 'phone'}: ${formatPairingCode(cleanCode)}`);
    resolvePairingWaiters(cleanCode);
  });

  c.on('qr', async (qr) => {
    try {
      const qrDataUrl = await QRCode.toDataURL(qr, {
        width: 260,
        margin: 2
      });

      const keepPairCode = bridgeState.pairingCode || '';
      const keepPairPhone = bridgeState.pairingPhone || pendingPairPhone || '';
      const keepPairTs = bridgeState.pairingCodeUpdatedAt || 0;

      bridgeState = {
        status: 'qr',
        progressText: keepPairCode
          ? '8-digit pairing code ready — enter in WhatsApp'
          : 'QR ready — scan from WhatsApp',
        qrDataUrl,
        qrUpdatedAt: Date.now(),
        pairingCode: keepPairCode,
        pairingPhone: keepPairPhone,
        pairingCodeUpdatedAt: keepPairTs,
        connectedPhone: '',
        error: ''
      };

      logLine('[WhatsApp Bridge] QR ready - scan in StockSetu -> WhatsApp');
    } catch (err) {
      bridgeState = {
        status: 'error',
        progressText: 'QR generation error',
        qrDataUrl: '',
        qrUpdatedAt: 0,
        pairingCode: '',
        pairingPhone: '',
        pairingCodeUpdatedAt: 0,
        connectedPhone: '',
        error: err.message
      };
    }
  });

  c.on('ready', () => {
    const phone = c.info?.wid?.user || '';
    pendingPairPhone = '';
    rejectPairingWaiters(new Error('Already connected'));
    try {
      fs.writeFileSync(AUTH_FLAG_FILE, new Date().toISOString(), 'utf8');
    } catch {}

    bridgeState = {
      status: 'ready',
      progressText: 'Connected',
      qrDataUrl: '',
      qrUpdatedAt: 0,
      pairingCode: '',
      pairingPhone: '',
      pairingCodeUpdatedAt: 0,
      connectedPhone: phone,
      error: ''
    };

    logLine(`[WhatsApp Bridge] Connected as: ${phone}`);

    getPdfPage().catch((err) => {
      logLine(`[WhatsApp Bridge] PDF page initialization failed: ${err.message}`);
    });
  });

  c.on('message', (msg) => {
    handleBotIncomingMessage(msg);
  });

  c.on('disconnected', (reason) => {
    logLine(`[WhatsApp Bridge] Disconnected: ${reason}`);
    if (String(reason || '').toUpperCase() === 'LOGOUT') {
      clearAuthFlag();
      verifiedNumberCache.clear();
    }
    safeReinitialize();
  });
}

function createWhatsAppClient(pairPhone = '') {
  const hasSnapshot = ensureBundledWaCache();
  if (hasSnapshot) {
    logLine(`[WhatsApp Bridge] Using bundled offline WA snapshot: ${WA_SNAPSHOT_VERSION}`);
  } else {
    logLine('[WhatsApp Bridge] Cloud mode — using live WhatsApp Web cache.');
  }

  const cleanPairPhone = String(pairPhone || '').replace(/\D/g, '');
  if (cleanPairPhone) {
    logLine(`[WhatsApp Bridge] Initializing client in Phone Pairing Code mode for +${cleanPairPhone}`);
  }

  const c = new Client({
    authStrategy: new LocalAuth({
      dataPath: AUTH_DATA_PATH
    }),

    ...(cleanPairPhone
      ? {
          pairWithPhoneNumber: {
            phoneNumber: cleanPairPhone,
            showNotification: true,
            intervalMs: 180000
          }
        }
      : {}),

    ...(hasSnapshot ? { webVersion: WA_SNAPSHOT_VERSION } : {}),
    webVersionCache: {
      type: 'local',
      path: WEB_CACHE_PATH
    },

    authTimeoutMs: 120000,
    takeoverOnConflict: true,
    takeoverTimeoutMs: 15000,

    puppeteer: {
      headless: process.env.WA_VISIBLE_BROWSER === '1' ? false : true,
      defaultViewport: { width: 1280, height: 800 },
      ...(executablePath ? { executablePath } : {}),
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--disable-blink-features=AutomationControlled',
        '--disable-features=Translate,BackForwardCache',
        '--window-size=1280,800',
        '--user-agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        '--disable-extensions',
        '--disable-sync',
        '--mute-audio',
        '--metrics-recording-only'
      ]
    }
  });

  attachClientListeners(c);
  return c;
}

let isReinitializing = false;

async function safeReinitialize(forceReset = false, pairPhone = '') {
  if (isReinitializing) {
    return;
  }

  isReinitializing = true;
  const cleanPairPhone = String(pairPhone || '').replace(/\D/g, '');
  pendingPairPhone = cleanPairPhone;

  bridgeState = {
    status: 'initializing',
    progressText: cleanPairPhone
      ? `Generating 8-digit pairing code for +${cleanPairPhone}...`
      : forceReset
        ? 'Clearing old session & generating fresh QR...'
        : 'Reconnecting WhatsApp browser...',
    qrDataUrl: '',
    qrUpdatedAt: 0,
    pairingCode: '',
    pairingPhone: cleanPairPhone,
    pairingCodeUpdatedAt: 0,
    connectedPhone: '',
    error: ''
  };

  await resetPdfPage();

  try {
    if (client) {
      await client.destroy().catch(() => {});
    }
  } catch {}

  setTimeout(() => {
    isReinitializing = false;
    cleanupStaleBrowserLocks(forceReset);
    prepareSessionDir(forceReset);
    bridgeState = {
      ...bridgeState,
      status: 'initializing',
      progressText: cleanPairPhone
        ? `Launching WhatsApp Web for +${cleanPairPhone} pairing code...`
        : 'Launching browser & loading WhatsApp Web...'
    };

    client = createWhatsAppClient(cleanPairPhone);
    client.initialize().catch((err) => {
      logLine(`[WhatsApp Bridge] Re-init error: ${err.message}`);
      pendingPairPhone = '';
      rejectPairingWaiters(err);
      clearAuthFlag();
      bridgeState = {
        status: 'error',
        progressText: 'Initialization error',
        qrDataUrl: '',
        qrUpdatedAt: 0,
        pairingCode: '',
        pairingPhone: '',
        pairingCodeUpdatedAt: 0,
        connectedPhone: '',
        error: err.message
      };
    });
  }, 600);
}

app.get('/', (_req, res) => {
  res.json({
    ok: true,
    service: 'StockSetu Cloud WhatsApp Bridge',
    status: bridgeState.status,
    authProtected: Boolean(WA_BRIDGE_SECRET)
  });
});

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'StockSetu WhatsApp Bridge',
    host: HOST,
    port: PORT,
    status: bridgeState.status
  });
});

app.get('/qr', async (req, res) => {
  try {
    const text = String(req.query.text || '').trim();
    if (!text) {
      return res.status(400).send('Missing text');
    }

    const buf = await QRCode.toBuffer(text, {
      width: 180,
      margin: 1,
      errorCorrectionLevel: 'M'
    });

    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.send(buf);
  } catch (err) {
    res.status(500).send(err.message);
  }
});

async function injectRealUpiQr(html, upiUri) {
  if (!html || !upiUri) {
    return html;
  }

  try {
    const dataUrl = await QRCode.toDataURL(upiUri, {
      width: 180,
      margin: 1,
      errorCorrectionLevel: 'M'
    });

    return html.replace(
      /<!--UPI_QR_PLACEHOLDER-->/g,
      `<img src="${dataUrl}" style="width:68px;height:68px;object-fit:contain;display:block;" />`
    );
  } catch {
    return html;
  }
}

app.get('/status', (_req, res) => {
  res.json(bridgeState);
});

// Standalone Quick QR Page (open on any laptop/second phone to link in 5s if WhatsApp rate-limits 8-digit pairing)
app.get('/qr-page', (req, res) => {
  const qsSecret = String(req.headers['x-bridge-secret'] || req.query?.secret || '').trim();
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>StockSetu WhatsApp Quick QR</title>
  <style>
    body { margin:0; font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif; background:#0f172a; color:#f8fafc; min-height:100vh; display:flex; align-items:center; justify-content:center; padding:16px; box-sizing:border-box; }
    .card { background:#ffffff; color:#0f172a; border-radius:20px; max-width:380px; width:100%; padding:24px; text-align:center; box-shadow:0 20px 50px rgba(0,0,0,0.35); }
    h1 { margin:0 0 6px; font-size:18px; }
    .sub { margin:0 0 18px; font-size:12px; color:#64748b; }
    .box { width:240px; height:240px; margin:0 auto 14px; border:1px solid #e2e8f0; border-radius:14px; display:flex; align-items:center; justify-content:center; background:#f8fafc; overflow:hidden; }
    .box img { width:224px; height:224px; object-fit:contain; }
    .pill { display:inline-block; padding:6px 12px; border-radius:999px; font-size:12px; font-weight:700; background:#ecfdf5; color:#047857; border:1px solid #a7f3d0; }
    .pill.warn { background:#fffbeb; color:#b45309; border-color:#fde68a; }
    .pill.err { background:#fef2f2; color:#b91c1c; border-color:#fecaca; }
    .steps { text-align:left; font-size:12px; color:#334155; margin-top:16px; line-height:1.6; background:#f8fafc; padding:12px 14px; border-radius:12px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>StockSetu WhatsApp QR</h1>
    <p class="sub">Scan from your phone&apos;s WhatsApp &rarr; Linked Devices</p>
    <div class="box" id="qrBox"><span style="font-size:12px;color:#64748b;">Loading live QR...</span></div>
    <div class="pill warn" id="statusPill">Connecting...</div>
    <div class="steps">
      1. Open <b>WhatsApp</b> on your phone<br/>
      2. Tap <b>Menu / Settings &rarr; Linked Devices</b><br/>
      3. Tap <b>Link a device</b> and scan this QR code
    </div>
  </div>
  <script>
    const BRIDGE_SECRET = ${JSON.stringify(qsSecret)};
    if (window.location.search.includes('secret=')) {
      try { window.history.replaceState({}, document.title, window.location.pathname); } catch {}
    }
    function setBoxMessage(box, text, color, bold) {
      box.replaceChildren();
      const el = document.createElement('div');
      el.style.padding = '14px';
      el.style.color = color;
      el.style.fontSize = bold ? '15px' : '12px';
      if (bold) el.style.fontWeight = '800';
      el.textContent = text;
      box.appendChild(el);
      return el;
    }
    async function poll() {
      try {
        const headers = BRIDGE_SECRET ? { 'x-bridge-secret': BRIDGE_SECRET } : {};
        const r = await fetch('/status', { cache: 'no-store', headers });
        const d = await r.json();
        const box = document.getElementById('qrBox');
        const pill = document.getElementById('statusPill');
        if (d.status === 'ready') {
          const wrap = setBoxMessage(box, '✔ Linked!', '#047857', true);
          const br = document.createElement('br');
          const sub = document.createElement('span');
          sub.style.fontSize = '12px';
          sub.style.fontWeight = '600';
          sub.style.color = '#334155';
          sub.textContent = '+' + String(d.connectedPhone || '');
          wrap.appendChild(br);
          wrap.appendChild(sub);
          pill.className = 'pill';
          pill.textContent = 'Connected — you can close this tab';
        } else if (d.status === 'qr' && typeof d.qrDataUrl === 'string' && d.qrDataUrl.startsWith('data:image/')) {
          box.replaceChildren();
          const img = document.createElement('img');
          img.src = d.qrDataUrl;
          img.alt = 'WhatsApp QR';
          box.appendChild(img);
          pill.className = 'pill';
          pill.textContent = 'QR Ready — Scan Now';
        } else if (d.status === 'error') {
          setBoxMessage(box, String(d.error || 'Bridge error'), '#b91c1c', false);
          pill.className = 'pill err';
          pill.textContent = 'Bridge Error';
        } else {
          setBoxMessage(box, String(d.progressText || 'Starting WhatsApp Web...'), '#475569', false);
          pill.className = 'pill warn';
          pill.textContent = String(d.progressText || 'Initializing...');
        }
      } catch (e) {
        document.getElementById('statusPill').textContent = 'Waiting for bridge...';
      }
    }
    poll();
    setInterval(poll, 2000);
  </script>
</body>
</html>`);
});

// ==========================================
// WA BOT ROUTES (Synced by StockSetu App.jsx)
// ==========================================
app.post('/bot-config', (req, res) => {
  try {
    const b = req.body || {};
    if (typeof b.enabled === 'boolean') waBotState.enabled = b.enabled;
    if (typeof b.companyName === 'string') waBotState.companyName = b.companyName;
    if (typeof b.upiId === 'string') waBotState.upiId = b.upiId;
    if (typeof b.replyBalance === 'string') waBotState.replyBalance = b.replyBalance;
    if (typeof b.replyLastBill === 'string') waBotState.replyLastBill = b.replyLastBill;
    if (typeof b.replyLedgerHeader === 'string') waBotState.replyLedgerHeader = b.replyLedgerHeader;
    if (typeof b.autoAckStorefrontOrders === 'boolean') {
      waBotState.autoAckStorefrontOrders = b.autoAckStorefrontOrders;
    }
    if (Array.isArray(b.parties)) waBotState.parties = b.parties;
    waBotState.lastSyncedAt = new Date().toISOString();
    persistWaBotCache();

    res.json({
      ok: true,
      enabled: waBotState.enabled,
      syncedPartiesCount: waBotState.parties.length,
      repliesSent: waBotState.repliesSent,
      pendingOrdersCount: waBotState.pendingOrders.length,
      lastSyncedAt: waBotState.lastSyncedAt
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err?.message || 'Failed to save bot config' });
  }
});

app.get('/bot-status', async (_req, res) => {
  const isReady = Boolean(client && bridgeState.status === 'ready');
  const wwebjsReady = isReady ? await checkWWebJsReadyNow() : false;
  res.json({
    ok: true,
    enabled: waBotState.enabled,
    syncedPartiesCount: waBotState.parties.length,
    repliesSent: waBotState.repliesSent,
    pendingOrdersCount: waBotState.pendingOrders.length,
    lastSyncedAt: waBotState.lastSyncedAt,
    clientReady: isReady,
    wwebjsReady,
    mode: process.platform === 'win32' && !process.env.DATA_DIR ? 'local' : 'cloud'
  });
});

app.get('/bot-orders', (_req, res) => {
  res.json({ ok: true, orders: waBotState.pendingOrders });
});

app.post('/bot-orders/dismiss', (req, res) => {
  const id = req.body?.id;
  if (id) {
    waBotState.pendingOrders = waBotState.pendingOrders.filter((o) => o.id !== id);
  } else {
    waBotState.pendingOrders = [];
  }
  persistWaBotCache();
  res.json({ ok: true, pendingOrdersCount: waBotState.pendingOrders.length });
});

app.post('/bot-test-reply', async (req, res) => {
  try {
    const { phone, keyword, sendLive } = req.body || {};
    const phone10 = normalizePhone10(phone);
    const party = findWaBotPartyByPhone10(phone10);
    if (!party) {
      return res.status(404).json({
        ok: false,
        error: 'Party phone not found in synced bot cache. Click Save & Sync to Bridge first.'
      });
    }
    const intent = detectWaBotIntent(keyword || 'balance') || 'balance';
    const replyText = formatWaBotReply(intent, party);

    if (sendLive) {
      if (!client || bridgeState.status !== 'ready') {
        return res.status(400).json({
          ok: false,
          error: 'WhatsApp is not linked yet. Please scan the QR code first.'
        });
      }
      const normalized = `91${phone10}`;
      const lookup = await resolveWhatsAppChatId(normalized);
      if (!lookup.registered) {
        return res.status(400).json({
          ok: false,
          error: `Number +${normalized} is not registered on WhatsApp.`
        });
      }
      await enqueueWhatsAppDelivery({
        chatId: lookup.chatId,
        normalized,
        media: null,
        caption: replyText
      });
      waBotState.repliesSent += 1;
      persistWaBotCache();
    }

    res.json({ ok: true, intent, replyText, sentLive: Boolean(sendLive) });
  } catch (err) {
    res.status(500).json({ ok: false, error: err?.message || 'Test reply failed' });
  }
});

app.post('/send-invoice', async (req, res) => {
  try {
    if (!client || bridgeState.status !== 'ready') {
      return res.status(400).json({
        ok: false,
        error: 'WhatsApp is not linked yet. Please scan the QR code.'
      });
    }

    const injected = await waitForWWebJsReady(3000);
    if (!injected) {
      if (!isWhatsAppPageAlive()) {
        safeReinitialize();
      }
      return res.status(503).json({
        ok: false,
        error: 'WhatsApp Web is refreshing. Please retry in 3 seconds.'
      });
    }

    const { phone, caption, invoiceHtml, filename, upiUri, paperSize, waitForDelivery = false } =
      req.body || {};
    const digits = String(phone || '').replace(/\D/g, '');

    if (!digits || digits.length < 10) {
      return res.status(400).json({
        ok: false,
        error: 'Invalid customer WhatsApp number.'
      });
    }

    const normalized = digits.length === 10 ? `91${digits}` : digits;
    const tStart = Date.now();

    // Run WhatsApp number lookup and PDF generation in parallel
    const lookupPromise = resolveWhatsAppChatId(normalized);
    const pdfPromise =
      invoiceHtml && client.pupBrowser
        ? (async () => {
            const finalHtml = await injectRealUpiQr(invoiceHtml, upiUri);
            return renderHtmlToPdfBuffer(finalHtml, paperSize || 'A4');
          })()
        : Promise.resolve(null);

    const [lookup, pdfBuffer] = await Promise.all([lookupPromise, pdfPromise]);

    if (!lookup.registered) {
      return res.status(400).json({
        ok: false,
        error: `Number +${normalized} is not registered on WhatsApp.`
      });
    }

    let media = null;
    if (pdfBuffer) {
      const pdfKB = (pdfBuffer.length / 1024).toFixed(1);
      logLine(
        `[WhatsApp Bridge] Queued for +${normalized} in ${Date.now() - tStart}ms (PDF ${pdfKB} KB, cache=${lookup.fromCache})`
      );
      media = new MessageMedia(
        'application/pdf',
        pdfBuffer.toString('base64'),
        sanitizePdfFilename(filename)
      );
    }

    const deliveryPromise = enqueueWhatsAppDelivery({
      chatId: lookup.chatId,
      normalized,
      media,
      caption
    });

    if (waitForDelivery) {
      await deliveryPromise;
    }

    res.json({
      ok: true,
      sentTo: normalized,
      queued: !waitForDelivery
    });
  } catch (err) {
    const msg = err?.message || String(err || 'Failed to send WhatsApp message');
    logLine('[WhatsApp Bridge] Send error: ' + msg);
    if (isDetachedOrClosedError(err)) {
      await resetPdfPage();
      if (!isWhatsAppPageAlive()) {
        safeReinitialize();
      }
      return res.status(503).json({
        ok: false,
        error: 'WhatsApp browser tab refreshed. Please click Send again in 3 seconds.'
      });
    }
    res.status(500).json({
      ok: false,
      error: msg
    });
  }
});

app.post('/generate-pdf', async (req, res) => {
  try {
    const { invoiceHtml, filename, paperSize, upiUri } = req.body || {};

    if (!invoiceHtml) {
      return res.status(400).json({
        ok: false,
        error: 'Missing invoiceHtml'
      });
    }

    const finalHtml = await injectRealUpiQr(invoiceHtml, upiUri);
    let pdfBuffer;

    if (client && client.pupBrowser && client.pupBrowser.isConnected()) {
      try {
        pdfBuffer = await renderHtmlToPdfBuffer(finalHtml, paperSize);
      } catch (err) {
        if (!isDetachedOrClosedError(err)) throw err;
        logLine(`[WhatsApp Bridge] PDF tab fallback to temp browser: ${err.message}`);
        pdfBuffer = await renderPdfWithTempBrowser(finalHtml, paperSize);
      }
    } else {
      pdfBuffer = await renderPdfWithTempBrowser(finalHtml, paperSize);
    }

    const safeFilename = sanitizePdfFilename(filename);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}"`);
    res.send(pdfBuffer);
  } catch (err) {
    logLine('[WhatsApp Bridge] PDF error: ' + (err?.message || err));
    res.status(500).json({
      ok: false,
      error: err.message || 'Failed to generate PDF'
    });
  }
});

app.post('/logout', async (_req, res) => {
  try {
    clearAuthFlag();
    verifiedNumberCache.clear();
    if (client) {
      await client.logout().catch(() => {});
    }
    safeReinitialize(true);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/reinit', (_req, res) => {
  safeReinitialize();
  res.json({ ok: true, status: 'initializing' });
});

app.post('/restart', (_req, res) => {
  safeReinitialize();
  res.json({ ok: true, status: 'initializing' });
});

// ==========================================
// LINK WITH PHONE NUMBER (8-DIGIT PAIRING CODE — SINGLE-SHOT, ZERO BROWSER RESTART)
// ==========================================
let pairingInFlight = false;

async function requestSingleShotPairingCode(normalizedPhone) {
  if (!isWhatsAppPageAlive()) {
    return { ok: false, status: 503, error: 'WhatsApp Web browser is still starting. Wait 10 seconds and try again.' };
  }

  // Plain JS string for 100% pkg bytecode compatibility — unwraps minified WhatsApp errors (like "t" = 429 rate-overlimit)
  // AND calls startAltLinkingFlow ONCE with NO setInterval loop (avoids wwebjs #3763 permanent 429 ban!)
  const evalScript = `(async () => {
    const phone = ${JSON.stringify(String(normalizedPhone))};
    function describeErr(err) {
      if (!err) return { summary: 'Unknown error', code: null, rateLimited: false, raw: '' };
      const seen = new WeakSet();
      const dump = (val, depth = 0) => {
        if (val === null || val === undefined) return val;
        if (typeof val !== 'object') return val;
        if (depth > 3 || seen.has(val)) return '[Object]';
        seen.add(val);
        const out = {};
        try {
          for (const k of Object.getOwnPropertyNames(val)) {
            if (k === 'stack') continue;
            try { out[k] = dump(val[k], depth + 1); } catch {}
          }
        } catch {}
        return out;
      };
      const dumped = dump(err);
      let raw = '';
      try { raw = JSON.stringify(dumped); } catch { raw = String(err); }
      const lower = (raw + ' ' + String(err?.message || '') + ' ' + String(err)).toLowerCase();
      const rateLimited =
        lower.includes('rate-overlimit') ||
        lower.includes('rateoverlimit') ||
        lower.includes('429') ||
        lower.includes('too many') ||
        lower.includes('throttl') ||
        lower.includes('companionhelloerror');
      const codeMatch = raw.match(/"code"\\s*:\\s*(\\d+)/);
      return {
        summary: String(err?.message || err?.name || err || 'Unknown error'),
        code: codeMatch ? Number(codeMatch[1]) : null,
        rateLimited,
        raw: raw.slice(0, 500)
      };
    }

    try {
      const safeReq = (name) => {
        try { return typeof window.require === 'function' ? window.require(name) : null; } catch { return null; }
      };
      const authUtils = window.AuthStore && window.AuthStore.PairingCodeLinkUtils;
      const altApi = safeReq('WAWebAltDeviceLinkingApi');
      const linkFlowMod = safeReq('WAWebLinkDeviceWithPhoneNumber');
      const pairingTypeMod = safeReq('WAWebPairingType') || safeReq('WAWebAltDeviceLinkingSession') || authUtils || altApi;

      const startFn =
        (altApi && typeof altApi.startAltLinkingFlow === 'function' && altApi.startAltLinkingFlow.bind(altApi)) ||
        (authUtils && typeof authUtils.startAltLinkingFlow === 'function' && authUtils.startAltLinkingFlow.bind(authUtils)) ||
        (linkFlowMod && typeof linkFlowMod.startAltLinkingFlow === 'function' && linkFlowMod.startAltLinkingFlow.bind(linkFlowMod));

      if (!startFn) {
        return { ok: false, missingAuthStore: true, summary: 'WAWebAltDeviceLinkingApi.startAltLinkingFlow not ready yet' };
      }

      for (const m of [authUtils, altApi, pairingTypeMod, linkFlowMod]) {
        if (m && typeof m.setPairingType === 'function') {
          try { m.setPairingType('ALT_DEVICE_LINKING'); break; } catch {}
        }
      }
      for (const m of [altApi, authUtils, linkFlowMod]) {
        if (m && typeof m.initializeAltDeviceLinking === 'function') {
          try { await m.initializeAltDeviceLinking(); break; } catch {}
        }
      }

      const rawCode = await startFn(phone, true);
      return { ok: true, code: String(rawCode || '') };
    } catch (err) {
      return { ok: false, ...describeErr(err) };
    }
  })()`;

  let timer = null;
  const result = await Promise.race([
    client.pupPage.evaluate(evalScript),
    new Promise((_, rej) => {
      timer = setTimeout(() => rej(new Error('Pairing code request timed out (15s)')), 15000);
    })
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });

  return result || { ok: false, summary: 'Empty response from WhatsApp Web' };
}

app.post('/pair-code', async (req, res) => {
  if (pairingInFlight) {
    return res.status(429).json({
      ok: false,
      error: 'A pairing code request is already in progress. Please wait 5 seconds.'
    });
  }

  pairingInFlight = true;
  try {
    if (bridgeState.status === 'ready') {
      return res.status(400).json({
        ok: false,
        error: 'WhatsApp is already linked. Unlink first to connect a different number.'
      });
    }

    const { phone, countryCode = '91', forceNew = false } = req.body || {};
    const rawDigits = String(phone || '').replace(/\D/g, '').replace(/^0+/, '');
    const ccDigits = String(countryCode || '91').replace(/\D/g, '') || '91';
    const normalized = rawDigits.length === 10 ? `${ccDigits}${rawDigits}` : rawDigits;

    if (!normalized || normalized.length < 10 || normalized.length > 15) {
      return res.status(400).json({
        ok: false,
        error: 'Enter a valid WhatsApp mobile number (10-digit Indian number or full number with country code).'
      });
    }

    // Reuse an already-active code for the same phone (within 90s) to avoid triggering WhatsApp 429 rate-limits
    const codeAgeMs = Date.now() - Number(bridgeState.pairingCodeUpdatedAt || 0);
    if (
      !forceNew &&
      bridgeState.pairingCode &&
      bridgeState.pairingPhone === normalized &&
      codeAgeMs < 90000
    ) {
      logLine(`[WhatsApp Bridge] Reusing active pairing code for +${normalized} (${Math.round(codeAgeMs / 1000)}s old)`);
      return res.json({
        ok: true,
        code: bridgeState.pairingCode,
        formattedCode: formatPairingCode(bridgeState.pairingCode),
        phone: normalized,
        reused: true
      });
    }

    pendingPairPhone = normalized;
    logLine(`[WhatsApp Bridge] Pairing code requested for +${normalized}`);

    // If browser is still booting up, wait up to 20s for QR state (NEVER kill & restart Chromium!)
    if (bridgeState.status === 'initializing') {
      const bootDeadline = Date.now() + 20000;
      while (Date.now() < bootDeadline && bridgeState.status === 'initializing') {
        await new Promise((r) => setTimeout(r, 400));
      }
      if (bridgeState.status === 'ready') {
        return res.status(400).json({
          ok: false,
          error: 'WhatsApp is already linked. Unlink first to connect a different number.'
        });
      }
    }

    if (!isWhatsAppPageAlive()) {
      return res.status(503).json({
        ok: false,
        error: 'WhatsApp Web browser is still starting up. Wait 10 seconds and try again.'
      });
    }

    const result = await requestSingleShotPairingCode(normalized);

    if (result?.ok) {
      const cleanCode = cleanPairingCode(result.code);
      if (cleanCode.length === 8) {
        bridgeState = {
          ...bridgeState,
          status: 'qr',
          progressText: '8-digit pairing code ready — enter in WhatsApp',
          pairingCode: cleanCode,
          pairingPhone: normalized,
          pairingCodeUpdatedAt: Date.now(),
          connectedPhone: '',
          error: ''
        };
        logLine(`[WhatsApp Bridge] Pairing code ready for +${normalized}: ${formatPairingCode(cleanCode)}`);
        return res.json({
          ok: true,
          code: cleanCode,
          formattedCode: formatPairingCode(cleanCode),
          phone: normalized,
          method: 'direct-single-shot'
        });
      }
    }

    // Log the EXACT unwrapped WhatsApp internal error (instead of single-letter "t")
    logLine(
      `[WhatsApp Bridge] Pairing rejected for +${normalized}: summary=${result?.summary || 'none'} code=${result?.code || 'none'} raw=${result?.raw || 'none'}`
    );

    // Restore QR mode immediately so Scan QR continues working with ZERO browser restart
    if (client && isWhatsAppPageAlive()) {
      await client.pupPage
        .evaluate(`(() => { try { (window.AuthStore?.PairingCodeLinkUtils?.initializeQRLinking || (typeof window.require === 'function' && window.require('WAWebAltDeviceLinkingApi')?.initializeQRLinking))?.(); } catch {} })()`)
        .catch(() => {});
    }

    if (result?.rateLimited || result?.code === 429) {
      return res.status(429).json({
        ok: false,
        rateLimited: true,
        code: 429,
        details: result?.raw || result?.summary || 'rate-overlimit',
        error:
          'WhatsApp rate-limited 8-digit phone pairing on this Cloud IP / number (HTTP 429 rate-overlimit). Wait 1–2 hours before retrying phone code, OR link right now in 5 seconds using Scan QR Code / Quick QR Link.'
      });
    }

    return res.status(502).json({
      ok: false,
      details: result?.raw || result?.summary || '',
      error: result?.missingAuthStore
        ? 'WhatsApp Web is still initializing pairing modules. Wait 10 seconds or use Scan QR Code.'
        : `WhatsApp rejected pairing code (${result?.code || result?.summary || 'unknown error'}). Use Scan QR Code or Quick QR Link to link immediately.`
    });
  } catch (err) {
    const msg = err?.message || 'Failed to generate WhatsApp pairing code.';
    logLine(`[WhatsApp Bridge] /pair-code exception: ${msg}`);
    res.status(500).json({ ok: false, error: msg });
  } finally {
    pairingInFlight = false;
  }
});

app.post('/cancel-pair-code', async (_req, res) => {
  try {
    pendingPairPhone = '';
    rejectPairingWaiters(new Error('Cancelled'));
    if (client && typeof client.cancelPairingCode === 'function') {
      await client.cancelPairingCode().catch(() => {});
    } else if (client && isWhatsAppPageAlive()) {
      await client.pupPage
        .evaluate(`(() => { try { (window.AuthStore?.PairingCodeLinkUtils?.initializeQRLinking || (typeof window.require === 'function' && window.require('WAWebAltDeviceLinkingApi')?.initializeQRLinking))?.(); } catch {} })()`)
        .catch(() => {});
    }
    bridgeState = {
      ...bridgeState,
      pairingCode: '',
      pairingPhone: '',
      pairingCodeUpdatedAt: 0,
      progressText: bridgeState.qrDataUrl ? 'QR ready — scan from WhatsApp' : bridgeState.progressText
    };
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err?.message || 'Could not cancel pairing code' });
  }
});

app.post('/send-sms-otp', async (req, res) => {
  try {
    const {
      provider = 'fast2sms',
      phone,
      countryCode = '+91',
      code,
      message,
      apiKey,
      senderId,
      templateId,
      otpId,
      accountSid,
      authToken,
      webhookUrl,
      fast2smsRoute = 'otp'
    } = req.body || {};

    const digits = String(phone || '').replace(/\D/g, '');
    const ccDigits = String(countryCode || '+91').replace(/\D/g, '') || '91';
    const local10 = digits.length >= 10 ? digits.slice(-10) : digits;
    const fullDigits = digits.length > 10 ? digits : `${ccDigits}${local10}`;

    if (!local10 || local10.length < 10) {
      return res.status(400).json({ ok: false, error: 'Invalid mobile number' });
    }

    const otpStr = String(code || '').trim();
    if (!otpStr) {
      return res.status(400).json({ ok: false, error: 'Missing OTP code' });
    }

    const smsText = String(
      message || `Your StockSetu OTP verification code is ${otpStr}. Do not share this code.`
    );

    if (provider === 'fast2sms') {
      const cleanKey = String(apiKey || '').trim();
      if (!cleanKey) {
        return res.status(400).json({ ok: false, error: 'Fast2SMS API key is missing' });
      }

      const routeNorm = String(fast2smsRoute || 'otp').trim().toLowerCase();
      const smartOtpId = String(otpId || templateId || '').trim();

      if ((routeNorm === 'smart_otp' || routeNorm === 'otp') && smartOtpId) {
        const r = await fetch('https://www.fast2sms.com/dev/otp/send', {
          method: 'POST',
          headers: { authorization: cleanKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            otp_id: smartOtpId,
            mobile: local10,
            otp: otpStr
          })
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok || data?.return === false) {
          return res.status(400).json({
            ok: false,
            error: data?.message || `Fast2SMS Smart OTP HTTP ${r.status}`
          });
        }
        return res.json({ ok: true, provider: 'fast2sms', requestId: data?.request_id || '' });
      }

      if (routeNorm === 'dlt') {
        if (!String(senderId || '').trim() || !String(templateId || '').trim()) {
          return res.status(400).json({
            ok: false,
            error: 'Fast2SMS DLT route requires approved Sender ID and DLT Message ID'
          });
        }
        const r = await fetch('https://www.fast2sms.com/dev/bulkV2', {
          method: 'POST',
          headers: { authorization: cleanKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            route: 'dlt',
            sender_id: String(senderId).trim(),
            message: String(templateId).trim(),
            variables_values: otpStr,
            numbers: local10
          })
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok || data?.return === false) {
          return res.status(400).json({
            ok: false,
            error: data?.message || `Fast2SMS DLT HTTP ${r.status}`
          });
        }
        return res.json({ ok: true, provider: 'fast2sms', requestId: data?.request_id || '' });
      }

      const r = await fetch('https://www.fast2sms.com/dev/bulkV2', {
        method: 'POST',
        headers: { authorization: cleanKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          route: 'q',
          message: smsText,
          language: 'english',
          numbers: local10
        })
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || data?.return === false) {
        return res.status(400).json({
          ok: false,
          error: data?.message || `Fast2SMS HTTP ${r.status}`
        });
      }
      return res.json({ ok: true, provider: 'fast2sms', requestId: data?.request_id || '' });
    }

    if (provider === 'msg91') {
      if (!String(apiKey || '').trim() || !String(templateId || '').trim()) {
        return res.status(400).json({
          ok: false,
          error: 'MSG91 AuthKey and Template ID are required'
        });
      }
      const url = `https://control.msg91.com/api/v5/otp?template_id=${encodeURIComponent(
        String(templateId).trim()
      )}&mobile=${encodeURIComponent(fullDigits)}&otp=${encodeURIComponent(otpStr)}`;
      const r = await fetch(url, {
        method: 'POST',
        headers: { authkey: String(apiKey).trim(), 'Content-Type': 'application/json' }
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || data?.type === 'error') {
        return res.status(400).json({ ok: false, error: data?.message || `MSG91 HTTP ${r.status}` });
      }
      return res.json({ ok: true, provider: 'msg91', requestId: data?.request_id || '' });
    }

    if (provider === 'twilio') {
      if (
        !String(accountSid || '').trim() ||
        !String(authToken || '').trim() ||
        !String(senderId || '').trim()
      ) {
        return res.status(400).json({
          ok: false,
          error: 'Twilio Account SID, Auth Token, and From Number are required'
        });
      }
      const authHeader =
        'Basic ' +
        Buffer.from(`${String(accountSid).trim()}:${String(authToken).trim()}`).toString('base64');
      const form = new URLSearchParams({
        To: `+${fullDigits}`,
        From: String(senderId).trim(),
        Body: smsText
      });
      const r = await fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(
          String(accountSid).trim()
        )}/Messages.json`,
        {
          method: 'POST',
          headers: {
            Authorization: authHeader,
            'Content-Type': 'application/x-www-form-urlencoded'
          },
          body: form.toString()
        }
      );
      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        return res.status(400).json({ ok: false, error: data?.message || `Twilio HTTP ${r.status}` });
      }
      return res.json({ ok: true, provider: 'twilio', sid: data?.sid || '' });
    }

    if (provider === 'webhook') {
      if (!String(webhookUrl || '').trim()) {
        return res.status(400).json({ ok: false, error: 'Custom Webhook URL is missing' });
      }
      const safeWh = validateSafeWebhookUrl(webhookUrl);
      if (!safeWh.ok) {
        return res.status(400).json({ ok: false, error: safeWh.error });
      }
      const r = await fetch(safeWh.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(String(apiKey || '').trim()
            ? { Authorization: `Bearer ${String(apiKey).trim()}` }
            : {})
        },
        body: JSON.stringify({
          phone: `+${fullDigits}`,
          countryCode: `+${ccDigits}`,
          mobile: local10,
          code: otpStr,
          otp: otpStr,
          message: smsText
        })
      });
      if (!r.ok) {
        const txt = await r.text().catch(() => '');
        return res.status(400).json({ ok: false, error: txt || `Webhook HTTP ${r.status}` });
      }
      return res.json({ ok: true, provider: 'webhook' });
    }

    return res.status(400).json({ ok: false, error: `Unsupported SMS provider: ${provider}` });
  } catch (err) {
    res.status(500).json({ ok: false, error: err?.message || 'Failed to send SMS OTP' });
  }
});

const server = app.listen(PORT, HOST, () => {
  logLine(`[WhatsApp Bridge] Listening on http://${HOST}:${PORT} (cwd=${process.cwd()})`);

  cleanupStaleBrowserLocks(false);
  prepareSessionDir(false);
  bridgeState = {
    ...bridgeState,
    status: 'initializing',
    progressText: fs.existsSync(AUTH_FLAG_FILE)
      ? 'Restoring saved WhatsApp session...'
      : 'Launching browser for QR code...'
  };

  client = createWhatsAppClient();
  client.initialize().catch((err) => {
    logLine(
      '[WhatsApp Bridge] Init error: ' + (err && err.message ? err.message : String(err))
    );
    clearAuthFlag();
    bridgeState = {
      status: 'error',
      qrDataUrl: '',
      connectedPhone: '',
      error: err.message
    };
  });
});

server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    logLine(
      `[WhatsApp Bridge] Already running on http://${HOST}:${PORT} - exiting duplicate instance.`
    );
    process.exit(0);
  }

  logLine('[WhatsApp Bridge] Server error: ' + (err?.message || err));
  process.exit(1);
});

async function shutdownGracefully() {
  try {
    server.close();
  } catch {}
  await resetPdfPage();
  try {
    if (client) {
      await client.destroy();
    }
  } catch {}
  process.exit(0);
}

process.on('SIGINT', shutdownGracefully);
process.on('SIGTERM', shutdownGracefully);

process.on('unhandledRejection', (reason) => {
  const msg = reason && reason.message ? reason.message : String(reason);
  logLine('[WhatsApp Bridge] Caught unhandledRejection (keeping server alive): ' + msg);
  if (isDetachedOrClosedError(msg) && !isWhatsAppPageAlive()) {
    safeReinitialize();
  }
});

process.on('uncaughtException', (err) => {
  const msg = err && err.message ? err.message : String(err);
  logLine('[WhatsApp Bridge] Caught uncaughtException (keeping server alive): ' + msg);
  if (isDetachedOrClosedError(msg) && !isWhatsAppPageAlive()) {
    safeReinitialize();
  }
});
