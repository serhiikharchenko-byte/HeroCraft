const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createApi } = require('./api');
const hero = require('./hero');

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.json': 'application/json', '.png': 'image/png', '.webp': 'image/webp', '.css': 'text/css', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', c => { n += c.length; if (n > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
function loadManifests(root) {
  const m = {};
  for (const [bt, dir] of [['Male', 'male'], ['Female', 'female']]) { try { m[bt] = JSON.parse(fs.readFileSync(path.join(root, 'assets', dir, 'manifest.json'), 'utf8')); } catch (e) { /* no export yet */ } }
  return m;
}

function createApp({ db, content, botToken, publicDir, onBotUpdate, webhookSecret }) {
  const manifests = loadManifests(publicDir);
  if (Object.keys(manifests).length) content.setCatalogue(manifests);
  const api = createApi({ db, content, allowedAppearance: Object.keys(manifests).length ? hero.appearanceFromManifests(manifests) : null, botToken });
  return async function handler(req, res) {
    try {
      const url = new URL(req.url, 'http://x'), pathname = url.pathname;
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
        res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': (ext === '.png' || ext === '.webp') ? 'public, max-age=86400' : 'no-cache' });
        fs.createReadStream(file).pipe(res);
      });
    } catch (e) { console.warn(e); if (!res.headersSent) res.writeHead(500); res.end(); }
  };
}
module.exports = { createApp };
