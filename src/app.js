const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const GZIP_EXT = new Set(['.json', '.js', '.html', '.css', '.svg', '.bin']), gzCache = new Map();
const { createApi } = require('./api');
const hero = require('./hero');

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.json': 'application/json', '.png': 'image/png', '.webp': 'image/webp', '.css': 'text/css', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.ttf': 'font/ttf' };

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', c => { n += c.length; if (n > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
const { toManifest } = require('../public/rigmanifest.js');
function loadManifests(root) {
  const m = {};
  for (const [bt, dir] of [['Male', 'male'], ['Female', 'female']]) {
    try { m[bt] = toManifest(JSON.parse(fs.readFileSync(path.join(root, 'assets', dir, 'rig', 'rig.json'), 'utf8'))); } catch (e) { /* no rig export yet */ }
  }
  return m;
}

function createApp({ db, content, botToken, publicDir, onBotUpdate, webhookSecret }) {
  require('./vip').setContent(content);                                  // VIP points are awarded from inside economy.debit
  const manifests = loadManifests(publicDir);
  if (Object.keys(manifests).length) {
    content.setCatalogue(manifests);
    for (const p of require('./bossCheck').bossProblems(content, manifests)) console.warn('[content]', p);
  }
  const api = createApi({ db, content, allowedAppearance: Object.keys(manifests).length ? hero.appearanceFromManifests(manifests) : null, botToken });
  return async function handler(req, res) {
    try {
      const url = new URL(req.url, 'http://x'), pathname = url.pathname;
      if (pathname === '/admin/content') {                                  // read-only game design data for the enemy editor; disabled unless ADMIN_TOKEN is set
        const tok = process.env.ADMIN_TOKEN, got = String(req.headers['x-admin-token'] || '');
        const ok = tok && tok.length >= 16 && got.length === tok.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(tok));
        if (!ok) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('not found'); }
        const raw = f => JSON.parse(fs.readFileSync(path.join(__dirname, 'content', f), 'utf8'));
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ bosses: raw('bosses.json'), body: raw('body.json'), grades: raw('grades.json') }));
      }
      if (pathname === '/tonconnect-manifest.json') {                        // the wallet app reads this to learn who asks for the connection
        const base = (process.env.PUBLIC_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? 'https://' + process.env.RAILWAY_PUBLIC_DOMAIN : '') || ('https://' + String(req.headers.host || 'localhost'))).replace(/\/$/, '').replace(/[?#].*$/, '');
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ url: base, name: 'Hero Craft', iconUrl: base + '/assets/ui/cur_gram.png' }));
      }
      if (pathname.startsWith('/admin/wallet')) {                            // payments nobody could match: list, credit to a player, reject. ADMIN_TOKEN only
        const tok = process.env.ADMIN_TOKEN, got = String(req.headers['x-admin-token'] || '');
        const ok = tok && tok.length >= 16 && got.length === tok.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(tok));
        if (!ok) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('not found'); }
        const W = require('./wallet'); let out;
        try {
          if (req.method === 'GET') out = await W.adminList(db);
          else { const b = JSON.parse((await readBody(req)) || '{}'); out = pathname.endsWith('/reject') ? await W.adminReject(db, b.hash) : await W.adminCredit(db, b.hash, Number(b.player), require('./clock').now()); }
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); return res.end(JSON.stringify(out));
        } catch (e) { res.writeHead(e && e.status || 400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: e.code || 'bad_request', message: e.message })); }
      }
      if (pathname === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }
      if (pathname.startsWith('/api/')) return await api(req, res, url, readBody);
      if (webhookSecret && pathname === '/tg/' + webhookSecret && req.method === 'POST') {
        let u = null; try { u = JSON.parse(await readBody(req)); } catch (e) {}
        res.writeHead(200); res.end('ok'); if (onBotUpdate) onBotUpdate(u).catch(e => console.warn('[bot]', e.message)); return;
      }
      let rel = decodeURIComponent(pathname); if (rel.endsWith('/')) rel += 'index.html';
      const file = path.normalize(path.join(publicDir, rel));
      if (!file.startsWith(publicDir)) { res.writeHead(403); return res.end(); }
      fs.stat(file, (err, st) => {
        if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('not found'); }
        const ext = path.extname(file).toLowerCase();
        const etag = '"' + st.size.toString(16) + '-' + Math.floor(st.mtimeMs).toString(16) + '"';
        const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': (ext === '.png' || ext === '.webp') ? 'public, max-age=86400' : 'no-cache', 'ETag': etag };
        if (req.headers['if-none-match'] === etag) { res.writeHead(304, { 'ETag': etag, 'Cache-Control': headers['Cache-Control'] }); return res.end(); }       // revalidation: unchanged files are not sent again
        if (GZIP_EXT.has(ext) && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {        // json (rig tracks), js, html compress ~7x: gzip once per file version and cache
          const key = file + ':' + st.mtimeMs;
          let gz = gzCache.get(key);
          if (!gz) { gz = zlib.gzipSync(fs.readFileSync(file), { level: 9 }); if (gzCache.size > 400) gzCache.clear(); gzCache.set(key, gz); }
          res.writeHead(200, { ...headers, 'Content-Encoding': 'gzip', 'Vary': 'Accept-Encoding', 'Content-Length': gz.length }); return res.end(gz);
        }
        res.writeHead(200, { ...headers, 'Content-Length': st.size });
        fs.createReadStream(file).pipe(res);
      });
    } catch (e) { console.warn(e); if (!res.headersSent) res.writeHead(500); res.end(); }
  };
}
module.exports = { createApp };
