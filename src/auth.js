const crypto = require('crypto');
// Telegram Mini App initData validation (HMAC-SHA256 with the bot token)
const refOf = v => { const m = /^ref_(\d{1,15})$/.exec(String(v || '')); return m ? Number(m[1]) : null; };          // a start parameter "ref_<inviter id>"
function validateInitData(initData, botToken, nowSec = Math.floor(Date.now() / 1000), maxAge = 24 * 3600) {
  if (!botToken || !initData || initData.length > 4096) return null;
  const params = new URLSearchParams(initData), hash = params.get('hash');
  if (!hash) return null;
  params.delete('hash');
  const check = [...params.entries()].map(([k, v]) => k + '=' + v).sort().join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const calc = crypto.createHmac('sha256', secret).update(check).digest('hex');
  const a = Buffer.from(calc, 'hex'), b = Buffer.from(hash, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const age = nowSec - Number(params.get('auth_date') || 0);
  if (age > maxAge || age < -300) return null;
  try { const u = JSON.parse(params.get('user') || 'null'); return u && u.id ? { id: Number(u.id), name: u.first_name || u.username || 'Hero', tg: /^[A-Za-z0-9_]{4,32}$/.test(u.username || '') ? u.username : null, ref: refOf(params.get('start_param')) } : null; } catch (e) { return null; }
}
// DEV_AUTH=1 allows "X-Dev-User: <id>" (local tests only; NEVER set it on Railway)
function authenticate(req, botToken) {
  const init = req.headers['x-init-data'];
  if (init) { const u = validateInitData(String(init), botToken); const xr = refOf('ref_' + String(req.headers['x-ref'] || '').replace(/\D/g, '')); if (u && !u.ref && xr) u.ref = xr; return u; }
  if (process.env.DEV_AUTH === '1' && req.headers['x-dev-user']) { const id = Number(req.headers['x-dev-user']); if (Number.isInteger(id) && id > 0) return { id, name: String(req.headers['x-dev-name'] || 'Dev' + id), ref: refOf('ref_' + String(req.headers['x-ref'] || '').replace(/\D/g, '')) }; }
  return null;
}
module.exports = { validateInitData, authenticate, refOf };
