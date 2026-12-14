const http = require('http');
const { open } = require('../src/db');
const { load } = require('../src/content');
const { createApp } = require('../src/app');
process.env.DEV_AUTH = '1';

async function boot() {
  const content = load(); content.economy.market.minAccountAgeSec = 0; content.economy.drop.randomGender = false;          // tests mint gear for their own hero; the random-gender drop has its own test
  const db = await open({ embedded: true });
  const handler = createApp({ db, content, botToken: '', publicDir: __dirname });
  const server = http.createServer(handler); await new Promise(r => server.listen(0, r));
  const base = 'http://127.0.0.1:' + server.address().port;
  async function call(user, method, path, body, extra) {
    const r = await fetch(base + path, { method, headers: { 'X-Dev-User': String(user), 'Content-Type': 'application/json', ...(extra || {}) }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json(); return { status: r.status, ...j };
  }
  return { content, db, call, close: async () => { server.close(); await db.close(); } };
}
let nickN = 0;
const HERO = (cls = 'guardian', body = 'Male') => ({ nick: 'Hero' + (++nickN) + 'x', body, cls, skin: '#e0a97e', colors: { hair: '#4a2c17' }, items: { hair: '00', eyes: '00', armor: 'HACK_ARMOR' } });
module.exports = { boot, HERO };
