// GRAM wallet: TON deposits. Players send TON to the game address with their personal comment (HC<id>-<check>);
// a watcher reads the incoming transfers from a TON HTTP API, checks them and credits GRAM through the ledger (once per transaction).
// Off by default: WALLET_DEPOSITS=on and TON_ADDRESS must both be set. Env: TON_NETWORK (mainnet|testnet), TON_API_URL, TON_API_KEY,
// WALLET_UNIT_NANO (nanoton per 1 GRAM, default 1e9), WALLET_MIN_NANO (smallest transfer, default 0.1 TON), WALLET_CONFIRM_SEC, WALLET_SECRET.
const crypto = require('crypto');
const { GameError } = require('./errors');
const economy = require('./economy');
const clock = require('./clock');

const cfg = () => {
  const e = process.env, net = e.TON_NETWORK === 'testnet' ? 'testnet' : 'mainnet';
  const address = (e.TON_ADDRESS || '').trim();
  return {
    on: e.WALLET_DEPOSITS === 'on' && !!address, address, net,
    api: (e.TON_API_URL || (net === 'testnet' ? 'https://testnet.toncenter.com/api/v2' : 'https://toncenter.com/api/v2')).replace(/\/$/, ''),
    key: e.TON_API_KEY || '',
    unit: Math.max(1, Number(e.WALLET_UNIT_NANO) || 1e9), min: Math.max(1, Number(e.WALLET_MIN_NANO) || 1e8),
    confirmSec: e.WALLET_CONFIRM_SEC === undefined ? 15 : Math.max(0, Number(e.WALLET_CONFIRM_SEC) || 0),
    pollMs: Math.max(5000, Number(e.WALLET_POLL_MS) || 15000),
  };
};
let fetcher = async (url, headers) => { const r = await fetch(url, { headers }); if (!r.ok) throw new Error('ton api ' + r.status); return r.json(); };
const setFetcher = f => { fetcher = f; };

// ---- addresses --------------------------------------------------------------------------------
function crc16(buf) { let c = 0; for (const b of buf) { c ^= b << 8; for (let i = 0; i < 8; i++) c = (c & 0x8000) ? ((c << 1) ^ 0x1021) & 0xffff : (c << 1) & 0xffff; } return c; }
function normAddr(a) {                                                      // "wc:hex" (raw) from a raw or a user-friendly address; '' when it is not an address
  a = String(a || '').trim(); if (!a) return '';
  let m = /^(-?\d{1,3}):([0-9a-fA-F]{64})$/.exec(a); if (m) return (+m[1]) + ':' + m[2].toLowerCase();
  if (!/^[A-Za-z0-9_\-+/]{48}$/.test(a)) return '';
  const b = Buffer.from(a.replace(/-/g, '+').replace(/_/g, '/'), 'base64'); if (b.length !== 36) return '';
  if (crc16(b.subarray(0, 34)) !== b.readUInt16BE(34)) return '';
  return b.readInt8(1) + ':' + b.subarray(2, 34).toString('hex');
}
const normHash = h => {                                                     // transaction hash: hex or base64/base64url -> hex
  h = String(h || '').trim(); if (/^[0-9a-fA-F]{64}$/.test(h)) return h.toLowerCase();
  if (/^[A-Za-z0-9_\-+/]{43}=?$/.test(h)) { const b = Buffer.from(h.replace(/-/g, '+').replace(/_/g, '/'), 'base64'); if (b.length === 32) return b.toString('hex'); }
  return '';
};

// ---- the player's comment ---------------------------------------------------------------------
const secret = () => process.env.WALLET_SECRET || process.env.TOKEN_SECRET || process.env.BOT_TOKEN || 'hc-dev-wallet';
const chk = pid => crypto.createHmac('sha256', secret()).update('wallet:' + pid).digest('hex').slice(0, 4).toUpperCase();
const memoOf = pid => 'HC' + pid + '-' + chk(pid);
function memoPlayer(text) {                                                 // the player id inside a comment, or 0 when there is none or the check fails
  const m = /HC(\d{1,15})-([0-9A-Fa-f]{4})/i.exec(String(text || '')); if (!m) return 0;
  return m[2].toUpperCase() === chk(m[1]) ? +m[1] : 0;
}

// ---- TON API ----------------------------------------------------------------------------------
const hdr = c => c.key ? { 'X-API-Key': c.key } : {};
function commentOf(m) {
  if (!m) return '';
  const d = m.msg_data;
  if (d && d['@type'] === 'msg.dataText' && d.text) { try { return Buffer.from(d.text, 'base64').toString('utf8'); } catch (e) { /* fall through */ } }
  return typeof m.message === 'string' && !/^[\x00-\x08]/.test(m.message) ? m.message : '';
}
function incoming(t) {                                                      // one transaction -> a transfer we can credit, or null
  const m = t && t.in_msg; if (!m || !m.source || !(Number(m.value) > 0)) return null;
  const hash = normHash(t.transaction_id && t.transaction_id.hash); if (!hash) return null;
  return { hash, lt: Number(t.transaction_id.lt) || 0, utime: Number(t.utime) || 0, from: normAddr(m.source) || String(m.source), nano: Math.floor(Number(m.value)), comment: commentOf(m).slice(0, 200) };
}
async function fetchPage(c, cursor) {
  const q = 'address=' + encodeURIComponent(c.address) + '&limit=50' + (cursor ? '&lt=' + cursor.lt + '&hash=' + encodeURIComponent(cursor.hash) : '');
  const j = await fetcher(c.api + '/getTransactions?' + q, hdr(c));
  if (!j || j.ok === false || !Array.isArray(j.result)) throw new Error('ton api: bad answer');
  return j.result;
}

// ---- crediting --------------------------------------------------------------------------------
async function creditGram(tx, c, pid, nano, ref, now) {                     // whole GRAM go to the balance, the remainder waits in wallet_dust
  const d = await tx.q('SELECT nano FROM wallet_dust WHERE player_id=$1', [pid]), total = (d.length ? d[0].nano : 0) + nano, gram = Math.floor(total / c.unit);
  await tx.q('INSERT INTO wallet_dust (player_id, nano) VALUES ($1,$2) ON CONFLICT (player_id) DO UPDATE SET nano=$2', [pid, total - gram * c.unit]);
  if (gram > 0) await economy.credit(tx, pid, 'gram', gram, 'deposit', 'ton', ref, now);
  return gram;
}
async function record(tx, c, t, now, opt = {}) {                            // decide what an incoming transfer is and book it (idempotent by tx hash)
  const ex = await tx.q('SELECT status FROM wallet_deposit WHERE tx_hash=$1', [t.hash]); if (ex.length) return { status: ex[0].status, dup: true };
  let pid = memoPlayer(t.comment), status, note = '', gram = 0, via = opt.via || 'auto';
  if (opt.force) { pid = opt.force; }
  if (pid) { const p = await tx.q('SELECT 1 FROM players WHERE id=$1', [pid]); if (!p.length) { pid = 0; note = 'нет такого игрока'; } }
  if (!pid) { status = 'unmatched'; note = note || (t.comment ? 'комментарий не распознан' : 'нет комментария'); }
  else if (t.nano < c.min) { status = 'rejected'; note = 'меньше минимума'; }
  else { status = 'credited'; gram = await creditGram(tx, c, pid, t.nano, t.hash, now); }
  await tx.q(`INSERT INTO wallet_deposit (tx_hash, lt, from_addr, amount_nano, comment, player_id, status, gram, via, note, tx_ts, ts) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [t.hash, t.lt, t.from, t.nano, t.comment, pid || null, status, gram, via, note, t.utime * 1000, now]);
  return { status, gram, pid, note };
}
let busy = false;
async function poll(db, opt = {}) {                                         // read the newest transfers once; safe to call from anywhere and as often as you like
  const c = cfg(); if (!c.on) return { skipped: 'off' };
  if (busy) return { skipped: 'busy' }; busy = true;
  try {
    const cur = await db.q("SELECT v FROM wallet_state WHERE k='lt'"), done = cur.length ? Number(cur[0].v) : 0, now = clock.now();
    let cursor = null, top = done, n = 0, page = 0;
    for (; page < (opt.pages || 6); page++) {
      const rows = await fetchPage(c, cursor); if (!rows.length) break;
      let reached = false;
      for (const t of rows) {
        const x = incoming(t); const lt = Number(t.transaction_id && t.transaction_id.lt) || 0;
        if (lt && lt <= done) { reached = true; continue; }
        if (lt > top && x && now / 1000 - x.utime >= c.confirmSec) top = lt;
        if (!x) continue; if (now / 1000 - x.utime < c.confirmSec) continue;          // too fresh: look again next time
        await db.tx(async tx => { const r = await record(tx, c, x, now); if (!r.dup) n++; });
      }
      const last = rows[rows.length - 1]; if (reached || rows.length < 50 || !last.transaction_id) break;
      cursor = { lt: last.transaction_id.lt, hash: last.transaction_id.hash };
    }
    await db.q("INSERT INTO wallet_state (k,v) VALUES ('lt',$1) ON CONFLICT (k) DO UPDATE SET v = GREATEST(wallet_state.v::bigint, $1::bigint)::text", [String(top)]);
    return { booked: n };
  } finally { busy = false; }
}
let timer = null;
function startWatcher(db, log = console) {
  const c = cfg(); if (!c.on) { log.log('[wallet] deposits are off (set WALLET_DEPOSITS=on and TON_ADDRESS)'); return null; }
  log.log('[wallet] watching ' + c.address + ' (' + c.net + ')');
  const tick = () => poll(db).catch(e => log.warn('[wallet]', e.message)); tick(); timer = setInterval(tick, c.pollMs); timer.unref && timer.unref(); return timer;
}

// ---- what the client sees ---------------------------------------------------------------------
async function info(tx, content, pid, now) {
  const c = cfg(), link = await tx.q('SELECT address, friendly FROM wallet_link WHERE player_id=$1', [pid]);
  const dep = await tx.q('SELECT tx_hash, amount_nano, status, gram, via, note, tx_ts, ts FROM wallet_deposit WHERE player_id=$1 ORDER BY id DESC LIMIT 20', [pid]);
  const dust = await tx.q('SELECT nano FROM wallet_dust WHERE player_id=$1', [pid]);
  return {
    enabled: c.on, network: c.net, address: c.on ? c.address : '', memo: memoOf(pid), unitNano: c.unit, minNano: c.min,
    link: link.length ? { address: link[0].friendly || link[0].address } : null, dustNano: dust.length ? dust[0].nano : 0,
    deposits: dep.map(d => ({ hash: d.tx_hash, nano: d.amount_nano, status: d.status, gram: d.gram, via: d.via, note: d.note, ts: d.tx_ts || d.ts })),
  };
}

// ---- wallet link (TON Connect ton_proof) -------------------------------------------------------
const PROOF_TTL = 15 * 60 * 1000;
function payloadFor(pid, now) { const t = String(now), s = crypto.createHmac('sha256', secret()).update('proof:' + pid + ':' + t).digest('hex').slice(0, 24); return t + '.' + s; }
function payloadOk(pid, p, now) { const m = /^(\d{10,15})\.([0-9a-f]{24})$/.exec(String(p || '')); return !!m && payloadFor(pid, m[1]) === p && now - Number(m[1]) < PROOF_TTL && Number(m[1]) <= now + 60000; }
const le = (n, bytes) => { const b = Buffer.alloc(bytes); b.writeUIntLE(n, 0, Math.min(bytes, 6)); return b; };
function verifyProof({ address, publicKey, proof }, domain) {               // ed25519 signature of the wallet over our payload (TON Connect ton_proof v2)
  try {
    const raw = normAddr(address); if (!raw) return false; const [wc, hex] = raw.split(':');
    const pub = Buffer.from(String(publicKey), 'hex'); if (pub.length !== 32) return false;
    if (!proof || !proof.domain || proof.domain.value !== domain) return false;
    const wcb = Buffer.alloc(4); wcb.writeInt32BE(+wc, 0);
    const msg = Buffer.concat([Buffer.from('ton-proof-item-v2/'), wcb, Buffer.from(hex, 'hex'), le(Buffer.byteLength(domain), 4), Buffer.from(domain), le(+proof.timestamp, 8), Buffer.from(proof.payload)]);
    const full = Buffer.concat([Buffer.from([0xff, 0xff]), Buffer.from('ton-connect'), crypto.createHash('sha256').update(msg).digest()]);
    const key = crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), pub]), format: 'der', type: 'spki' });
    return crypto.verify(null, crypto.createHash('sha256').update(full).digest(), key, Buffer.from(String(proof.signature), 'base64'));
  } catch (e) { return false; }
}
async function link(tx, content, pid, body, now, domain) {
  const raw = normAddr(body.address); if (!raw) throw new GameError('bad_address', 'Некорректный адрес кошелька');
  if (!payloadOk(pid, body.proof && body.proof.payload, now)) throw new GameError('bad_proof', 'Подтверждение устарело, подключите заново');
  if (!verifyProof(body, domain)) throw new GameError('bad_proof', 'Не удалось подтвердить владение кошельком');
  const other = await tx.q('SELECT player_id FROM wallet_link WHERE address=$1 AND player_id<>$2', [raw, pid]);
  if (other.length) throw new GameError('wallet_taken', 'Этот кошелёк уже привязан к другому игроку');
  const fr = /^[A-Za-z0-9_\-+/]{48}$/.test(String(body.address)) ? String(body.address) : '';
  await tx.q('INSERT INTO wallet_link (player_id, address, friendly, ts) VALUES ($1,$2,$3,$4) ON CONFLICT (player_id) DO UPDATE SET address=$2, friendly=$3, ts=$4', [pid, raw, fr, now]);
  return info(tx, content, pid, now);
}
async function unlink(tx, content, pid, now) { await tx.q('DELETE FROM wallet_link WHERE player_id=$1', [pid]); return info(tx, content, pid, now); }

// ---- the player asks us to look now / manual claim ----------------------------------------------
const lastCheck = new Map();
async function checkNow(db, content, pid, now) {                            // "Я оплатил": one more look at the chain, at most once per 10 s per player
  const c = cfg(); if (!c.on) throw new GameError('wallet_off', 'Приём платежей пока не включён');
  if (now - (lastCheck.get(pid) || 0) < 10000) throw new GameError('too_fast', 'Подождите несколько секунд');
  lastCheck.set(pid, now); await poll(db, { pages: 2 });
  return db.tx(tx => info(tx, content, pid, now));
}
async function claim(db, content, pid, hashIn, now) {                       // manual mode: the player gives a transaction hash; we find it on the chain and check it
  const c = cfg(); if (!c.on) throw new GameError('wallet_off', 'Приём платежей пока не включён');
  const hash = normHash(hashIn); if (!hash) throw new GameError('bad_hash', 'Некорректный хеш транзакции');
  const ex = await db.q('SELECT status, player_id FROM wallet_deposit WHERE tx_hash=$1', [hash]);
  if (ex.length && ex[0].status === 'credited') throw new GameError('already', ex[0].player_id === pid ? 'Эта транзакция уже зачислена вам' : 'Эта транзакция уже зачислена', 409);
  if (now - (lastCheck.get('c' + pid) || 0) < 10000) throw new GameError('too_fast', 'Подождите несколько секунд'); lastCheck.set('c' + pid, now);
  let found = null, cursor = null;
  for (let p = 0; p < 6 && !found; p++) {
    const rows = await fetchPage(c, cursor); if (!rows.length) break;
    found = rows.find(t => normHash(t.transaction_id && t.transaction_id.hash) === hash) || null;
    const last = rows[rows.length - 1]; if (rows.length < 50 || !last.transaction_id) break; cursor = { lt: last.transaction_id.lt, hash: last.transaction_id.hash };
  }
  const x = found && incoming(found); if (!x) throw new GameError('tx_not_found', 'Транзакция не найдена среди поступлений на адрес игры', 404);
  if (now / 1000 - x.utime < c.confirmSec) throw new GameError('too_fresh', 'Транзакция ещё подтверждается, повторите через минуту');
  return db.tx(async tx => {
    const lnk = await tx.q('SELECT address FROM wallet_link WHERE player_id=$1', [pid]);
    const byMemo = memoPlayer(x.comment), mine = byMemo === pid, fromMe = lnk.length && lnk[0].address === x.from;
    if (byMemo && byMemo !== pid) throw new GameError('not_yours', 'Эта транзакция оформлена на другого игрока', 403);
    const again = await tx.q('SELECT status FROM wallet_deposit WHERE tx_hash=$1 FOR UPDATE', [hash]);
    if (again.length && again[0].status === 'credited') throw new GameError('already', 'Эта транзакция уже зачислена', 409);
    if (mine || fromMe) {                                                    // our comment, or sent from the wallet this player has proved is theirs
      if (again.length) await tx.q('DELETE FROM wallet_deposit WHERE tx_hash=$1', [hash]);
      const r = await record(tx, c, x, now, { via: 'manual', force: pid });
      return { result: r.status, gram: r.gram || 0, me: await info(tx, content, pid, now) };
    }
    if (!again.length) await tx.q(`INSERT INTO wallet_deposit (tx_hash, lt, from_addr, amount_nano, comment, player_id, status, via, note, tx_ts, ts) VALUES ($1,$2,$3,$4,$5,$6,'pending','manual','на проверке',$7,$8)`, [hash, x.lt, x.from, x.nano, x.comment, pid, x.utime * 1000, now]);
    else await tx.q("UPDATE wallet_deposit SET player_id=$2, status='pending', via='manual', note='на проверке' WHERE tx_hash=$1", [hash, pid]);
    return { result: 'pending', gram: 0, me: await info(tx, content, pid, now) };
  });
}

// ---- admin (ADMIN_TOKEN): the list of what needs a human, and the decision ------------------------
async function adminList(db) { return db.q("SELECT tx_hash, from_addr, amount_nano, comment, player_id, status, note, tx_ts FROM wallet_deposit WHERE status IN ('pending','unmatched') ORDER BY id DESC LIMIT 100"); }
async function adminCredit(db, hash, pid, now) {
  const c = cfg(); const h = normHash(hash); if (!h || !Number.isInteger(pid)) throw new GameError('bad_params', 'Нужны hash и player');
  return db.tx(async tx => {
    const r = await tx.q('SELECT * FROM wallet_deposit WHERE tx_hash=$1 FOR UPDATE', [h]); if (!r.length) throw new GameError('not_found', 'Нет такой записи', 404);
    const d = r[0]; if (d.status === 'credited') throw new GameError('already', 'Уже зачислено', 409);
    if (!(await tx.q('SELECT 1 FROM players WHERE id=$1', [pid])).length) throw new GameError('no_player', 'Нет такого игрока', 404);
    const gram = await creditGram(tx, { ...c, unit: c.unit }, pid, d.amount_nano, h, now);
    await tx.q("UPDATE wallet_deposit SET status='credited', player_id=$2, gram=$3, via='admin', note='зачислено вручную' WHERE tx_hash=$1", [h, pid, gram]); return { gram };
  });
}
async function adminReject(db, hash) { const h = normHash(hash); await db.q("UPDATE wallet_deposit SET status='rejected', note='отклонено' WHERE tx_hash=$1 AND status IN ('pending','unmatched')", [h]); return {}; }

module.exports = { cfg, setFetcher, normAddr, normHash, memoOf, memoPlayer, poll, startWatcher, info, link, unlink, payloadFor, verifyProof, checkNow, claim, adminList, adminCredit, adminReject, _record: record };
