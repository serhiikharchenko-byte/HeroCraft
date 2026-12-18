const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { boot, HERO } = require('./helpers');
const W = require('../src/wallet');

let T;
test.before(async () => { T = await boot(); });
test.after(async () => { clock.set(() => Date.now()); await T.close(); delete process.env.WALLET_DEPOSITS; delete process.env.TON_ADDRESS; });
const mk = async id => { const r = await T.call(id, 'POST', '/api/hero/create', HERO()); assert.equal(r.ok, true, JSON.stringify(r)); };
const crc16 = buf => { let c = 0; for (const b of buf) { c ^= b << 8; for (let i = 0; i < 8; i++) c = (c & 0x8000) ? ((c << 1) ^ 0x1021) & 0xffff : (c << 1) & 0xffff; } return c; };
const friendly = (hex, wc = 0, tag = 0x11) => { const b = Buffer.alloc(36); b[0] = tag; b.writeInt8(wc, 1); Buffer.from(hex, 'hex').copy(b, 2); b.writeUInt16BE(crc16(b.subarray(0, 34)), 34); return b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_'); };
const GAME = friendly('11'.repeat(32)), SENDER = friendly('22'.repeat(32), 0, 0x51), SENDER2 = friendly('33'.repeat(32));
let lt = 1000; const chain = [];
const tx = (nanoTon, comment, from = SENDER, ageSec = 600) => { const t = { utime: Math.floor(Date.now() / 1000) - ageSec, transaction_id: { lt: String(++lt), hash: crypto.randomBytes(32).toString('base64') }, in_msg: { source: from, destination: GAME, value: String(nanoTon), message: comment || '', msg_data: comment ? { '@type': 'msg.dataText', text: Buffer.from(comment).toString('base64') } : { '@type': 'msg.dataRaw', body: '' } } }; chain.unshift(t); return t; };
const hex = t => Buffer.from(t.transaction_id.hash, 'base64').toString('hex');
W.setFetcher(async url => { const u = new URL(url); const l = u.searchParams.get('lt'); let rows = chain; if (l) { const i = rows.findIndex(t => t.transaction_id.lt === l); rows = rows.slice(i < 0 ? rows.length : i); } return { ok: true, result: rows.slice(0, +u.searchParams.get('limit') || 50) }; });
let skew = 0; const clock = require('../src/clock'); clock.set(() => Date.now() + skew); const wait = () => { skew += 30000; };
const gram = async id => (await T.call(id, 'GET', '/api/me')).data.balances.gram || 0;

test('addresses: raw and friendly forms agree, a broken checksum is rejected', () => {
  assert.equal(W.normAddr(GAME), '0:' + '11'.repeat(32)); assert.equal(W.normAddr(SENDER), '0:' + '22'.repeat(32)); assert.equal(W.normAddr('0:' + 'AB'.repeat(32)), '0:' + 'ab'.repeat(32));
  assert.equal(W.normAddr(GAME.slice(0, 47) + (GAME[47] === 'A' ? 'B' : 'A')), ''); assert.equal(W.normAddr('hello'), '');
  const h = crypto.randomBytes(32); assert.equal(W.normHash(h.toString('hex')), h.toString('hex')); assert.equal(W.normHash(h.toString('base64')), h.toString('hex')); assert.equal(W.normHash(h.toString('base64url')), h.toString('hex')); assert.equal(W.normHash('zz'), '');
});

test('the player comment carries a check, a typo does not credit a stranger', () => {
  const m = W.memoOf(555); assert.match(m, /^HC555-[0-9A-F]{4}$/); assert.equal(W.memoPlayer('pay ' + m + ' thanks'), 555); assert.equal(W.memoPlayer(m.slice(0, -1) + (m.endsWith('0') ? '1' : '0')), 0); assert.equal(W.memoPlayer('HC556-' + m.slice(-4)), 0); assert.equal(W.memoPlayer(''), 0);
});

test('payments are switched off by default: the screen says so, nothing is credited, the buttons refuse', async () => {
  await mk(9301); const r = await T.call(9301, 'GET', '/api/wallet'); assert.equal(r.ok, true); assert.equal(r.data.enabled, false); assert.equal(r.data.address, ''); assert.equal(r.data.memo, W.memoOf(9301));
  assert.equal((await T.call(9301, 'POST', '/api/wallet/check')).error, 'wallet_off'); assert.equal((await T.call(9301, 'POST', '/api/wallet/claim', { hash: 'a'.repeat(64) })).error, 'wallet_off');
  tx(2e9, W.memoOf(9301)); assert.deepEqual(await W.poll(T.db), { skipped: 'off' }); assert.equal(await gram(9301), 0);
});

test('the watcher credits each transfer once, with checks', async () => {
  process.env.WALLET_DEPOSITS = 'on'; process.env.TON_ADDRESS = GAME; await mk(9302); await mk(9303);
  const a = tx(3e9, W.memoOf(9302)), tiny = tx(2e7, W.memoOf(9302)), noc = tx(5e9, ''), bad = tx(1e9, 'HC9302-0000'), ghost = tx(1e9, W.memoOf(8888888)), fresh = tx(4e9, W.memoOf(9302), SENDER, 1);
  const r1 = await W.poll(T.db); assert.equal(r1.booked, 6, JSON.stringify(r1)); assert.equal(await gram(9302), 3);
  const st = Object.fromEntries((await T.db.q('SELECT tx_hash, status, gram FROM wallet_deposit')).map(x => [x.tx_hash, x])); assert.equal(st[hex(a)].status, 'credited'); assert.equal(st[hex(tiny)].status, 'rejected'); assert.equal(st[hex(noc)].status, 'unmatched'); assert.equal(st[hex(bad)].status, 'unmatched'); assert.equal(st[hex(ghost)].status, 'unmatched'); assert.equal(st[hex(fresh)], undefined, 'too fresh: not yet');
  await W.poll(T.db); await W.poll(T.db); assert.equal(await gram(9302), 3, 'polling again never doubles'); assert.equal((await T.db.q("SELECT count(*)::int n FROM ledger WHERE reason='deposit'"))[0].n, 2, 'one row per transfer (the first one was sent while payments were off and is booked now)');
  fresh.utime -= 600; await W.poll(T.db); assert.equal(await gram(9302), 7, 'the fresh one is booked once it is old enough'); await W.poll(T.db); assert.equal(await gram(9302), 7);
  const me = (await T.call(9302, 'GET', '/api/wallet')).data; assert.equal(me.enabled, true); assert.equal(me.address, GAME); assert.equal(me.deposits.length, 3); assert.ok(me.deposits.some(d => d.status === 'rejected'));
  // a fraction of a GRAM is kept, not lost
  tx(1.5e9, W.memoOf(9303)); await W.poll(T.db); assert.equal(await gram(9303), 1); assert.equal((await T.call(9303, 'GET', '/api/wallet')).data.dustNano, 5e8);
  tx(0.6e9, W.memoOf(9303)); await W.poll(T.db); assert.equal(await gram(9303), 2); assert.equal((await T.call(9303, 'GET', '/api/wallet')).data.dustNano, 1e8);
});

test('manual mode: a hash is found on the chain and checked; strangers cannot take another player\'s payment', async () => {
  await mk(9304); await mk(9305);
  const mine = tx(2e9, W.memoOf(9304), SENDER2, 100), other = tx(2e9, W.memoOf(9305), SENDER2, 100), nocom = tx(2e9, '', SENDER2, 100);
  wait(); assert.equal((await T.call(9304, 'POST', '/api/wallet/claim', { hash: 'nope' })).error, 'bad_hash');
  wait(); assert.equal((await T.call(9304, 'POST', '/api/wallet/claim', { hash: crypto.randomBytes(32).toString('hex') })).error, 'tx_not_found');
  wait(); assert.equal((await T.call(9304, 'POST', '/api/wallet/claim', { hash: hex(other) })).error, 'not_yours');
  wait(); const ok = await T.call(9304, 'POST', '/api/wallet/claim', { hash: hex(mine) }); assert.equal(ok.ok, true, JSON.stringify(ok)); assert.equal(ok.data.result, 'credited'); assert.equal(await gram(9304), 2);
  wait(); assert.equal((await T.call(9304, 'POST', '/api/wallet/claim', { hash: hex(mine) })).error, 'already');
  wait(); const p = await T.call(9305, 'POST', '/api/wallet/claim', { hash: hex(nocom) }); assert.equal(p.ok, true, JSON.stringify(p)); assert.equal(p.data.result, 'pending'); assert.equal(await gram(9305), 0);
  const adm = await T.db.q("SELECT tx_hash FROM wallet_deposit WHERE status='pending'"); assert.equal(adm.length, 1);
  const g = await W.adminCredit(T.db, hex(nocom), 9305, Date.now()); assert.equal(g.gram, 2); assert.equal(await gram(9305), 2); await assert.rejects(() => W.adminCredit(T.db, hex(nocom), 9305, Date.now()), /Уже зачислено/);
  const z = tx(1e9, '', SENDER2, 100); await W.adminReject(T.db, hex(z)); assert.equal((await T.db.q('SELECT status FROM wallet_deposit WHERE tx_hash=$1', [hex(z)])).length, 0, 'unknown hashes are ignored');
});

test('wallet link: the wallet proves it owns the address; the same wallet cannot serve two players', async () => {
  await mk(9306); await mk(9307);
  const kp = crypto.generateKeyPairSync('ed25519'), pub = kp.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32), hexAddr = crypto.createHash('sha256').update(pub).digest('hex'), addr = friendly(hexAddr);
  const sign = (payload, domainValue) => { const ts = Math.floor(Date.now() / 1000), wc = Buffer.alloc(4), le = (n, b) => { const x = Buffer.alloc(b); x.writeUIntLE(n, 0, Math.min(b, 6)); return x; };
    const msg = Buffer.concat([Buffer.from('ton-proof-item-v2/'), wc, Buffer.from(hexAddr, 'hex'), le(Buffer.byteLength(domainValue), 4), Buffer.from(domainValue), le(ts, 8), Buffer.from(payload)]);
    const full = Buffer.concat([Buffer.from([0xff, 0xff]), Buffer.from('ton-connect'), crypto.createHash('sha256').update(msg).digest()]);
    return { timestamp: ts, domain: { lengthBytes: Buffer.byteLength(domainValue), value: domainValue }, payload, signature: crypto.sign(null, crypto.createHash('sha256').update(full).digest(), kp.privateKey).toString('base64') }; };
  const payload = (await T.call(9306, 'POST', '/api/wallet/payload')).data.payload;
  assert.equal(W.verifyProof({ address: addr, publicKey: pub.toString('hex'), proof: sign(payload, 'game.example') }, 'game.example'), true, 'a correct signature passes');
  assert.equal(W.verifyProof({ address: addr, publicKey: pub.toString('hex'), proof: sign(payload, 'evil.example') }, 'game.example'), false, 'another site\'s signature does not');
  assert.equal(W.verifyProof({ address: friendly('44'.repeat(32)), publicKey: pub.toString('hex'), proof: sign(payload, 'game.example') }, 'game.example'), false, 'a different address does not');
  const host = (await T.call(9306, 'POST', '/api/wallet/link', { address: addr, publicKey: pub.toString('hex'), proof: sign(payload, '127.0.0.1') }));
  assert.equal(host.ok, false, 'in tests the host is the random port, so a proof for another domain is refused'); assert.equal(host.error, 'bad_proof');
  assert.equal((await T.call(9306, 'POST', '/api/wallet/link', { address: 'junk', publicKey: '', proof: {} })).error, 'bad_address');
  assert.equal((await T.call(9306, 'POST', '/api/wallet/link', { address: addr, publicKey: pub.toString('hex'), proof: { ...sign('old', 'x'), payload: '1.' + 'a'.repeat(24) } })).error, 'bad_proof');
  // direct (domain known): link, then the second player is refused, unlink frees it
  const rows = async f => T.db.tx(f); const d = 'game.example';
  await rows(async t => { await W.link(t, T.content, 9306, { address: addr, publicKey: pub.toString('hex'), proof: sign(W.payloadFor(9306, Date.now()), d) }, Date.now(), d); });
  assert.equal((await T.call(9306, 'GET', '/api/wallet')).data.link.address, addr);
  await assert.rejects(() => rows(t => W.link(t, T.content, 9307, { address: addr, publicKey: pub.toString('hex'), proof: sign(W.payloadFor(9307, Date.now()), d) }, Date.now(), d)), /уже привязан/);
  // a payment without a comment from the proven wallet is accepted by the manual check
  const t1 = tx(1e9, '', addr, 100); wait(); const c = await T.call(9306, 'POST', '/api/wallet/claim', { hash: hex(t1) }); assert.equal(c.ok, true, JSON.stringify(c)); assert.equal(c.data.result, 'credited');
  assert.equal((await T.call(9306, 'POST', '/api/wallet/unlink')).data.link, null);
});
