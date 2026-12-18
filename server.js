// Hero Craft server. Env: DATABASE_URL (Railway Postgres), BOT_TOKEN, PUBLIC_URL / RAILWAY_PUBLIC_DOMAIN, TOKEN_SECRET (optional), PORT. Wallet (off by default): WALLET_DEPOSITS=on, TON_ADDRESS, TON_NETWORK, TON_API_KEY, ADMIN_TOKEN (see src/wallet.js).
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { open } = require('./src/db');
const { load } = require('./src/content');
const { createApp } = require('./src/app');

const PORT = process.env.PORT || 3000;
const BOT_TOKEN = process.env.BOT_TOKEN || '';
const PUBLIC_URL = (process.env.PUBLIC_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? 'https://' + process.env.RAILWAY_PUBLIC_DOMAIN : '')).replace(/\/$/, '');
const WEBHOOK_SECRET = BOT_TOKEN ? crypto.createHash('sha256').update('hc-webhook:' + BOT_TOKEN).digest('hex').slice(0, 32) : '';

let DB = null;
async function tg(method, body) {
  const r = await fetch('https://api.telegram.org/bot' + BOT_TOKEN + '/' + method, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  const j = await r.json().catch(() => ({})); if (!j.ok) console.warn('[tg] ' + method + ' failed:', j.description || r.status); return j;
}
async function announce(db) {
  if (!BOT_TOKEN || process.env.ANNOUNCE === 'off') return;
  const V = require('./src/version'), play = { inline_keyboard: [[{ text: '⚔️ Играть', web_app: { url: PUBLIC_URL } }]] };
  const send = async (id, text) => {
    const r = await fetch('https://api.telegram.org/bot' + BOT_TOKEN + '/sendMessage', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: id, text, reply_markup: PUBLIC_URL ? play : undefined }) });
    const j = await r.json().catch(() => ({})); if (j.ok) return { ok: true };
    return { ok: false, blocked: j.error_code === 403 || (j.error_code === 400 && /chat not found/i.test(j.description || '')), retryAfter: j.parameters && j.parameters.retry_after };
  };
  await require('./src/announce').run({ db, send, version: V.version, areas: V.areas, only: process.env.ANNOUNCE_ONLY || null });
}
async function setupBot() {
  if (!BOT_TOKEN) return console.log('[bot] BOT_TOKEN is not set: Telegram login disabled.');
  try { const me = await tg('getMe'); if (me.ok && me.result && me.result.username) global.__botUsername = me.result.username; } catch (e) { }          // for invite links
  if (!PUBLIC_URL) return console.log('[bot] PUBLIC_URL / RAILWAY_PUBLIC_DOMAIN not set: webhook not configured.');
  await tg('setWebhook', { url: PUBLIC_URL + '/tg/' + WEBHOOK_SECRET, allowed_updates: ['message', 'my_chat_member'], drop_pending_updates: true });
  await tg('setChatMenuButton', { menu_button: { type: 'web_app', text: 'Play', web_app: { url: PUBLIC_URL } } });
  await tg('setMyCommands', { commands: [{ command: 'start', description: 'Start the game' }] });
  await tg('setMyCommands', { language_code: 'ru', commands: [{ command: 'start', description: 'Начать игру' }] });
  console.log('[bot] webhook + menu button set for ' + PUBLIC_URL);
}
async function onBotUpdate(u) {
  const mc = u && u.my_chat_member; if (mc && mc.chat && mc.chat.type === 'private') { await DB.q('UPDATE players SET bot_blocked=$2 WHERE id=$1', [mc.chat.id, mc.new_chat_member && mc.new_chat_member.status === 'kicked']); return; }
  const m = u && u.message; if (!m || !m.chat || m.chat.type !== 'private') return;
  DB.q('UPDATE players SET bot_blocked=false WHERE id=$1 AND bot_blocked', [m.chat.id]).catch(() => { });
  const rm = /^\/start\s+ref_(\d{1,15})\b/.exec(m.text || ''), url = PUBLIC_URL + (rm ? (PUBLIC_URL.includes('?') ? '&' : '?') + 'ref=' + rm[1] : '');          // an invite link: the Play button carries the inviter's id
  const ru = /^(ru|uk|be)/i.test((m.from && m.from.language_code) || '');       // same rule as the client (public/i18n.js)
  const CHANNEL = 'https://t.me/HeroCraftRPG';
  const text = (ru ? 'Добро пожаловать в Hero Craft! Создай героя и отправляйся в бой.\n\nНовости и обновления: ' : 'Welcome to Hero Craft! Create your hero and head into battle.\n\nNews and updates: ') + CHANNEL;
  await tg('sendMessage', { chat_id: m.chat.id, text, reply_markup: { inline_keyboard: [[{ text: ru ? '⚔️ Играть' : '⚔️ Play', web_app: { url } }], [{ text: ru ? '📢 Канал игры' : '📢 Game channel', url: CHANNEL }]] } });
}

(async () => {
  if (process.env.DEV_AUTH === '1') console.warn('[WARN] DEV_AUTH=1: header-based login is enabled. Never use this in production!');
  const content = load();
  const db = await open({ dataDir: process.env.PGLITE_DIR }); DB = db;
  console.log('[db] ' + db.kind + (db.kind === 'pglite' ? ' (embedded, set DATABASE_URL for PostgreSQL)' : '') + ', content ' + content.version);
  const handler = createApp({ db, content, botToken: BOT_TOKEN, publicDir: path.join(__dirname, 'public'), onBotUpdate, webhookSecret: WEBHOOK_SECRET });
  require('./src/wallet').startWatcher(db);
  http.createServer(handler).listen(PORT, () => { console.log('Hero Craft listening on :' + PORT); setupBot().catch(e => console.warn('[bot]', e.message)).then(() => announce(db)).catch(e => console.warn('[announce]', e.message)); });
})().catch(e => { console.error('FATAL', e); process.exit(1); });
