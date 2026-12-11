// Hero Craft server (no dependencies, Node >= 18).
//  - serves ./public (player + assets)
//  - Telegram login: POST /api/auth validates Mini App initData (HMAC-SHA256 with the bot token)
//  - hero storage: GET/POST /api/hero (per Telegram user id, JSON file in DATA_DIR)
//  - bot: webhook /tg/<secret> answers /start with a "Play" button; menu button is set at startup
// Env: BOT_TOKEN (from @BotFather, NEVER commit it), PUBLIC_URL (optional, else RAILWAY_PUBLIC_DOMAIN), DATA_DIR (optional, mount a Railway Volume there).
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, 'public');
const PORT = process.env.PORT || 3000;
const BOT_TOKEN = process.env.BOT_TOKEN || '';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUBLIC_URL = (process.env.PUBLIC_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? 'https://' + process.env.RAILWAY_PUBLIC_DOMAIN : '')).replace(/\/$/, '');
const WEBHOOK_SECRET = BOT_TOKEN ? crypto.createHash('sha256').update('hc-webhook:' + BOT_TOKEN).digest('hex').slice(0, 32) : '';
const AUTH_MAX_AGE = 24 * 3600;   // seconds
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.json': 'application/json',
  '.png': 'image/png', '.webp': 'image/webp', '.css': 'text/css', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------------------------------------------------------------- Telegram initData validation
// https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
function validateInitData(initData) {
  if (!BOT_TOKEN || !initData || initData.length > 4096) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;
  params.delete('hash');
  const check = [...params.entries()].map(([k, v]) => k + '=' + v).sort().join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const calc = crypto.createHmac('sha256', secret).update(check).digest('hex');
  const a = Buffer.from(calc, 'hex'), b = Buffer.from(hash, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const age = Math.floor(Date.now() / 1000) - Number(params.get('auth_date') || 0);
  if (age > AUTH_MAX_AGE || age < -300) return null;
  try { const u = JSON.parse(params.get('user') || 'null'); return u && u.id ? u : null; } catch (e) { return null; }
}

// ---------------------------------------------------------------- hero storage (one JSON file per user)
const heroFile = id => path.join(DATA_DIR, 'hero_' + String(id).replace(/[^0-9]/g, '') + '.json');
const loadHero = id => { try { return JSON.parse(fs.readFileSync(heroFile(id), 'utf8')); } catch (e) { return null; } };
const saveHero = (id, hero) => fs.writeFileSync(heroFile(id), JSON.stringify(hero));

// ---------------------------------------------------------------- Telegram Bot API
async function tg(method, body) {
  const r = await fetch('https://api.telegram.org/bot' + BOT_TOKEN + '/' + method, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) console.warn('[tg] ' + method + ' failed:', j.description || r.status);
  return j;
}
async function setupBot() {
  if (!BOT_TOKEN) { console.log('[bot] BOT_TOKEN is not set: Telegram login and bot are disabled (the game still opens in a browser).'); return; }
  if (!PUBLIC_URL) { console.log('[bot] PUBLIC_URL / RAILWAY_PUBLIC_DOMAIN is not set: webhook and menu button not configured.'); return; }
  await tg('setWebhook', { url: PUBLIC_URL + '/tg/' + WEBHOOK_SECRET, allowed_updates: ['message'], drop_pending_updates: true });
  await tg('setChatMenuButton', { menu_button: { type: 'web_app', text: 'Играть', web_app: { url: PUBLIC_URL } } });
  await tg('setMyCommands', { commands: [{ command: 'start', description: 'Начать игру' }] });
  console.log('[bot] webhook + menu button set for ' + PUBLIC_URL);
}
async function onUpdate(u) {
  const m = u && u.message;
  if (!m || !m.chat || m.chat.type !== 'private') return;
  await tg('sendMessage', {
    chat_id: m.chat.id,
    text: 'Добро пожаловать в Hero Craft! Создай героя и отправляйся в бой.',
    reply_markup: { inline_keyboard: [[{ text: '⚔️ Играть', web_app: { url: PUBLIC_URL } }]] },
  });
}

// ---------------------------------------------------------------- http helpers
function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', c => { n += c.length; if (n > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
const json = (res, code, obj) => { const b = JSON.stringify(obj); res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(b); };
const userOf = req => validateInitData(req.headers['x-init-data'] || '');

async function api(req, res, pathname) {
  if (pathname === '/api/auth' && req.method === 'POST') {
    const u = userOf(req);
    if (!u) return json(res, 401, { ok: false, error: 'invalid initData' });
    return json(res, 200, { ok: true, user: { id: u.id, name: u.first_name || u.username || 'Hero', username: u.username || null }, hero: loadHero(u.id) });
  }
  if (pathname === '/api/hero' && req.method === 'POST') {
    const u = userOf(req);
    if (!u) return json(res, 401, { ok: false, error: 'invalid initData' });
    let hero; try { hero = JSON.parse(await readBody(req)); } catch (e) { return json(res, 400, { ok: false, error: 'bad json' }); }
    if (!hero || typeof hero !== 'object') return json(res, 400, { ok: false, error: 'bad hero' });
    saveHero(u.id, hero);
    return json(res, 200, { ok: true });
  }
  return json(res, 404, { ok: false });
}

// ---------------------------------------------------------------- server
http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const pathname = url.pathname;
    if (pathname === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }
    if (pathname.startsWith('/api/')) return await api(req, res, pathname);
    if (BOT_TOKEN && pathname === '/tg/' + WEBHOOK_SECRET && req.method === 'POST') {
      let u = null; try { u = JSON.parse(await readBody(req)); } catch (e) {}
      res.writeHead(200); res.end('ok');
      onUpdate(u).catch(e => console.warn('[bot]', e.message));
      return;
    }

    let rel = decodeURIComponent(pathname);
    if (rel.endsWith('/')) rel += 'index.html';
    const file = path.normalize(path.join(ROOT, rel));
    if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
    fs.stat(file, (err, st) => {
      if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('not found'); }
      const ext = path.extname(file).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Content-Length': st.size,
        'Cache-Control': (ext === '.png' || ext === '.webp') ? 'public, max-age=86400' : 'no-cache' });
      fs.createReadStream(file).pipe(res);
    });
  } catch (e) { console.warn(e); if (!res.headersSent) { res.writeHead(500); } res.end(); }
}).listen(PORT, () => { console.log('Hero Craft listening on :' + PORT); setupBot().catch(e => console.warn('[bot]', e.message)); });
