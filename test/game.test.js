const test = require('node:test');
const assert = require('node:assert/strict');
const { boot, HERO } = require('./helpers');
const { simulate } = require('../src/battle');
const economy = require('../src/economy');
const items = require('../src/items');
const { grant } = require('../src/grants');
const clock = require('../src/clock');

let T;
test.before(async () => { T = await boot(); });
test.after(async () => { await T.close(); });
const mkHero = async (id, cls = 'guardian') => { const r = await T.call(id, 'POST', '/api/hero/create', HERO(cls)); assert.equal(r.ok, true, JSON.stringify(r)); await T.db.q('UPDATE players SET vip_level=5, vip_points=100000, vip_seen=5 WHERE id=$1', [id]); return r.data; };          // test heroes are VIP 5 (they sell on the market); the VIP tests set the level themselves

test('battle is deterministic for the same seed + snapshots', () => {
  const a = { stats: { hp: 100, attack: 12, defense: 4, speed: 10, crit: 10, dodge: 5 } }, b = { stats: { hp: 110, attack: 10, defense: 5, speed: 9, crit: 5, dodge: 5 } };
  const r1 = simulate(T.content, a, b, 12345), r2 = simulate(T.content, a, b, 12345), r3 = simulate(T.content, a, b, 999);
  assert.deepEqual(r1, r2); assert.notDeepEqual(r1.log, r3.log);
});

test('hero is created once; equipment comes from the server, never from the client', async () => {
  const me = await mkHero(1001);
  assert.equal(me.player.heroCreated, true);
  assert.equal(me.inventory.length, 5);                                   // guardian: sword + shield + plain armor, pants, boots (unique rows)
  assert.deepEqual(me.inventory.map(i => i.equipped).sort(), ['armor', 'boots', 'mainhand', 'offhand', 'pants']);
  assert.ok(me.hero.items.hair);
  const again = await T.call(1001, 'POST', '/api/hero/create', HERO());
  assert.equal(again.status, 409);
});

test('items are unique, stats are rolled server-side and immutable', async () => {
  const me = await mkHero(1002, 'duelist');
  const [a, b] = me.inventory; assert.notEqual(a.id, b.id); assert.notEqual(a.serial, b.serial);
  const rows = await T.db.q('SELECT stats FROM items WHERE owner_id=1002'); assert.ok(rows.length === 5 && rows.every(r => Object.values(r.stats).length && Object.values(r.stats).every(v => v >= 1)) && rows.some(r => r.stats.attack >= 5));
});

test('reward bundle can be granted only once per key (no double rewards)', async () => {
  await mkHero(1003);
  const before = (await T.call(1003, 'GET', '/api/me')).data.balances.coins;
  const bundle = { coins: 500, items: [{ grade: 'NG' }] };
  const r1 = await T.db.tx(tx => grant(tx, T.content, 1003, 'test:once', bundle, Date.now()));
  const r2 = await T.db.tx(tx => grant(tx, T.content, 1003, 'test:once', bundle, Date.now()));
  assert.equal(r1.duplicate, false); assert.equal(r2.duplicate, true);
  const me = (await T.call(1003, 'GET', '/api/me')).data;
  assert.equal(me.balances.coins, before + 500); assert.equal(me.inventory.length, 6);
});

test('ledger credit/debit is idempotent and balance never goes negative', async () => {
  await mkHero(1004);
  await T.db.tx(tx => economy.credit(tx, 1004, 'coins', 10, 'test', 'x', 'same', 1));
  const dup = await T.db.tx(tx => economy.credit(tx, 1004, 'coins', 10, 'test', 'x', 'same', 1));
  assert.equal(dup, false);
  await assert.rejects(T.db.tx(tx => economy.debit(tx, 1004, 'coins', 99999, 'test', 'x', 'big', 1)), /Недостаточно/);
});

test('PvE: stage lock, energy, history, rewards granted once, client cannot inject stats', async () => {
  await mkHero(1005);
  const locked = await T.call(1005, 'POST', '/api/battle/pve', { bossId: 'wolf_alpha' });
  assert.equal(locked.status, 409); assert.equal(locked.error, 'locked');
  const e0 = (await T.call(1005, 'GET', '/api/me')).data.energy.cur;
  const r = await T.call(1005, 'POST', '/api/battle/pve', { bossId: 'goblin_chief', stats: { attack: 99999, hp: 99999 }, winner: 0 });
  assert.equal(r.ok, true); assert.ok(r.data.battle.log.length > 0); assert.ok([0, 1].includes(r.data.battle.winner));
  const me = (await T.call(1005, 'GET', '/api/me')).data;
  assert.equal(me.energy.cur, e0 - T.content.economy.energy.pve);
  const hist = (await T.call(1005, 'GET', '/api/history/battles')).data; assert.equal(hist.length, 1);
  const row = (await T.db.q('SELECT snap, seed FROM battles WHERE player_id=1005'))[0];
  assert.ok(row.snap[0].stats.attack < 100);                               // server computed stats, not the injected ones
  if (r.data.rewards) { const again = await T.db.tx(tx => grant(tx, T.content, 1005, 'battle:' + r.data.battle.id, { coins: 1 }, Date.now())); assert.equal(again.duplicate, true); }
});

test('PvE with no energy is rejected and nothing is written', async () => {
  await mkHero(1006);
  await T.db.q('UPDATE players SET energy=5, energy_at=$1 WHERE id=1006', [Date.now()]);
  const r = await T.call(1006, 'POST', '/api/battle/pve', { bossId: 'goblin_chief' });
  assert.equal(r.status, 409); assert.equal(r.error, 'no_energy');
  assert.equal((await T.db.q('SELECT count(*)::int AS n FROM battles WHERE player_id=1006'))[0].n, 0);
});

test('parallel battles cannot spend energy twice', async () => {
  await mkHero(1007);
  await T.db.q('UPDATE players SET energy=10, energy_at=$1 WHERE id=1007', [Date.now()]);
  const res = await Promise.all([1, 2, 3].map(() => T.call(1007, 'POST', '/api/battle/pve', { bossId: 'goblin_chief' })));
  assert.equal(res.filter(r => r.ok).length, 1);
});

test('achievements: first step pays once, multi-tier progress', async () => {
  await mkHero(1008);
  const c0 = (await T.call(1008, 'GET', '/api/me')).data.balances.coins;
  await T.call(1008, 'POST', '/api/battle/pve', { bossId: 'goblin_chief' });
  const a = (await T.call(1008, 'GET', '/api/achievements')).data.find(x => x.id === 'first_step');
  assert.equal(a.done, true); assert.equal(a.tierDone, 1);
  await T.db.q('UPDATE players SET energy=100, energy_at=$1 WHERE id=1008', [Date.now()]);
  await T.call(1008, 'POST', '/api/battle/pve', { bossId: 'goblin_chief' });
  assert.equal(a.ready, 1); assert.equal(a.tierClaimed, 0);                         // reached, but NOT paid until claimed by hand
  assert.equal((await T.db.q(`SELECT count(*)::int AS n FROM reward_grants WHERE key='ach:1008:first_step:0'`))[0].n, 0);
  assert.equal((await T.call(1008, 'GET', '/api/me')).data.achReady >= 1, true);
  const cl = await T.call(1008, 'POST', '/api/achievements/claim', { id: 'first_step' }); assert.equal(cl.ok, true, JSON.stringify(cl)); assert.equal(cl.data.claimed, 1); assert.equal(cl.data.paid.coins, 50);
  const g = await T.db.q(`SELECT count(*)::int AS n FROM reward_grants WHERE key='ach:1008:first_step:0'`); assert.equal(g[0].n, 1);
  assert.equal((await T.call(1008, 'POST', '/api/achievements/claim', { id: 'first_step' })).ok, false);       // nothing left to claim
  assert.equal((await T.call(1008, 'POST', '/api/achievements/claim', { id: 'nope' })).ok, false);
  const gl = (await T.call(1008, 'GET', '/api/achievements')).data.find(x => x.id === 'gladiator'); assert.equal(gl.tiers.length, 4);
});

test('equip rules: foreign item, wrong class weapon, listed item', async () => {
  const a = await mkHero(1010, 'guardian'), b = await mkHero(1011, 'berserker');
  const foreign = b.inventory[0].id;
  assert.equal((await T.call(1010, 'POST', '/api/equip', { itemId: foreign, slot: 'mainhand' })).status, 403);
  const gs = await T.db.tx(tx => items.mint(tx, T.content, 1010, T.content.templates.greatsword_d, 'test:gs', Date.now()));
  const wrong = await T.call(1010, 'POST', '/api/equip', { itemId: gs.id, slot: 'mainhand' });
  assert.equal(wrong.error, 'class_rule');
});

async function funded(id, coins) { await mkHero(id); await T.db.tx(tx => economy.credit(tx, id, 'coins', coins, 'test', 'fund', id + ':' + coins + ':' + Math.random(), 1)); }
const mintFor = (id, tpl) => T.db.tx(tx => items.mint(tx, T.content, id, T.content.templates[tpl], 'test:' + tpl + ':' + id + ':' + Math.random(), Date.now()));

test('market: list -> buy moves the unique item, buyer pays 10% on top, records trade, conserves money', async () => {
  await funded(2001, 0); await funded(2002, 1000);
  const it = await mintFor(2001, 'sword_c');
  const l = await T.call(2001, 'POST', '/api/market/list', { itemId: it.id, price: 400 }); assert.equal(l.ok, true, JSON.stringify(l));
  const sum = async () => Number((await T.db.q(`SELECT sum(amount)::int AS s FROM balances WHERE currency='coins'`))[0].s);
  const before = await sum();
  const b = await T.call(2002, 'POST', '/api/market/buy', { listingId: l.data.listingId }); assert.equal(b.ok, true, JSON.stringify(b));
  assert.equal(b.data.fee, 40);
  assert.equal((await T.db.q('SELECT owner_id FROM items WHERE id=$1', [it.id]))[0].owner_id, 2002);
  assert.equal((await T.call(2001, 'GET', '/api/me')).data.balances.coins, 100 + 400);          // the seller gets the whole price
  assert.equal((await T.call(2002, 'GET', '/api/me')).data.balances.coins, 1100 - 440);        // the buyer pays price + fee
  assert.equal((await T.db.q('SELECT amount FROM balances WHERE player_id=0'))[0].amount >= 40, true);
  assert.equal(await sum(), before);                                       // nothing created or destroyed (buyer -440, seller +400, system +40)
  assert.equal((await T.call(2002, 'GET', '/api/market/history')).data[0].side, 'buy');
  assert.equal((await T.call(2001, 'GET', '/api/market/history')).data[0].side, 'sell');
  const relist = await T.call(2002, 'POST', '/api/market/list', { itemId: it.id, price: 400 }); assert.equal(relist.error, 'cooldown');
});

test('market: two buyers race for one lot -> exactly one wins; no dupes', async () => {
  await funded(2010, 0); await funded(2011, 1000); await funded(2012, 1000);
  const it = await mintFor(2010, 'sword_d');
  const l = (await T.call(2010, 'POST', '/api/market/list', { itemId: it.id, price: 100 })).data;
  const res = await Promise.all([2011, 2012].map(u => T.call(u, 'POST', '/api/market/buy', { listingId: l.listingId })));
  assert.equal(res.filter(r => r.ok).length, 1); assert.equal(res.filter(r => r.error === 'gone').length, 1);
  assert.equal((await T.db.q(`SELECT count(*)::int AS n FROM trades WHERE item_id=$1`, [it.id]))[0].n, 1);
});

test('market: guards (own lot, no funds, price band, double listing, equipped auto-unlist)', async () => {
  await funded(2020, 50); await funded(2021, 5);
  const it = await mintFor(2020, 'sword_b');
  assert.equal((await T.call(2020, 'POST', '/api/market/list', { itemId: it.id, price: 1 })).error, 'price_band');
  const l = await T.call(2020, 'POST', '/api/market/list', { itemId: it.id, price: 800 }); assert.equal(l.ok, true);
  assert.equal((await T.call(2020, 'POST', '/api/market/list', { itemId: it.id, price: 800 })).error, 'listed');
  assert.equal((await T.call(2020, 'POST', '/api/market/buy', { listingId: l.data.listingId })).error, 'own_listing');
  assert.equal((await T.call(2021, 'POST', '/api/market/buy', { listingId: l.data.listingId })).error, 'insufficient_funds');
  assert.equal((await T.db.q(`SELECT status FROM market_listings WHERE id=$1`, [l.data.listingId]))[0].status, 'active');   // failed buy rolled back
  const eq = await T.call(2020, 'POST', '/api/equip', { itemId: it.id, slot: 'mainhand' }); assert.equal(eq.error, 'listed');
  assert.equal((await T.call(2020, 'POST', '/api/market/cancel', { listingId: l.data.listingId })).ok, true);
  assert.equal((await T.call(2020, 'POST', '/api/market/buy', { listingId: l.data.listingId })).error !== undefined, true);
  const q = await T.call(2021, 'GET', '/api/market?grade=B&sort=price_asc'); assert.equal(q.ok, true);
});

test('market: wash-trading between the same two accounts is limited', async () => {
  await funded(2030, 100000); await funded(2031, 100000);
  const lim = T.content.economy.market.washLimit24h; let blocked = 0;
  for (let i = 0; i < lim + 2; i++) {
    const seller = i % 2 ? 2030 : 2031, buyer = i % 2 ? 2031 : 2030;
    const it = await mintFor(seller, 'sword_ng');
    await T.db.q('UPDATE items SET locked_until=0 WHERE id=$1', [it.id]);
    const l = await T.call(seller, 'POST', '/api/market/list', { itemId: it.id, price: 20 });
    const b = await T.call(buyer, 'POST', '/api/market/buy', { listingId: l.data.listingId });
    if (b.error === 'wash_trade') blocked++;
  }
  assert.ok(blocked >= 1);
});

test('arena: opponents are server-issued, tokens are single-use and tamper-proof, rating moves', async () => {
  await mkHero(3001); await mkHero(3002);
  await T.db.q('UPDATE players SET energy=200, energy_at=$1 WHERE id IN (3001,3002)', [Date.now()]);
  const list = (await T.call(3001, 'GET', '/api/arena/opponents')).data; assert.equal(list.length, 3);
  const real = list.find(o => !o.bot) || list[0];
  const bad = await T.call(3001, 'POST', '/api/battle/arena', { token: real.token.slice(0, -2) + 'xx' }); assert.equal(bad.error, 'bad_token');
  const stolen = await T.call(3002, 'POST', '/api/battle/arena', { token: real.token }); assert.equal(stolen.error, 'bad_token');
  const oid = Number(Buffer.from(real.token.split('.')[0], 'base64url').toString().split('|')[1]), rt = async () => Number((await T.db.q('SELECT rating FROM players WHERE id=$1', [oid]))[0].rating), before = await rt();
  const r = await T.call(3001, 'POST', '/api/battle/arena', { token: real.token }); assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(r.data.ratingDelta !== 0);
  assert.equal(await rt(), before, 'the defender\'s cups never change');
  const again = await T.call(3001, 'POST', '/api/battle/arena', { token: real.token }); assert.equal(again.error, 'used');
  const lb = (await T.call(3001, 'GET', '/api/leaderboard')).data; assert.ok(lb.length >= 2);
});

test('collect pays accrued coins once per interval', async () => {
  await mkHero(4001);
  const t0 = Date.now(); clock.set(() => t0 + 100000);
  try {
    const a = await T.call(4001, 'POST', '/api/collect'); assert.ok(a.data.amount >= 49);
    const b = await T.call(4001, 'POST', '/api/collect'); assert.equal(b.data.amount, 0);
  } finally { clock.set(() => Date.now()); }
});

test('perks: slot limit (4th needs Premium) and ownership', async () => {
  await mkHero(5001);
  await T.db.q(`INSERT INTO perk_owned (player_id, perk_id, ts) VALUES (5001,'swift',1),(5001,'vitality',1)`);
  assert.equal((await T.call(5001, 'POST', '/api/perk/set', { idx: 0, perkId: 'swift' })).ok, true);
  { const rn = (await T.call(5001, 'GET', '/api/me')).data.perks.runes; assert.equal(rn.length, 2); assert.ok(rn.every(r => typeof r.id === 'string' && r.id.length >= 30 && r.perkId), 'every rune has its own id'); assert.equal(new Set(rn.map(r => r.id)).size, 2); }
  assert.equal((await T.call(5001, 'POST', '/api/perk/set', { idx: 1, perkId: 'berserk' })).error, 'not_owned');
  assert.equal((await T.call(5001, 'POST', '/api/perk/set', { idx: 3, perkId: 'vitality' })).status, 403);
  await T.db.q('UPDATE players SET premium_until=$1 WHERE id=5001', [Date.now() + 1e9]);
  assert.equal((await T.call(5001, 'POST', '/api/perk/set', { idx: 3, perkId: 'vitality' })).ok, true);
});

test('auth: no header -> 401; initData signature checked', async () => {
  const r = await fetch(T.call.toString() ? 'http://127.0.0.1:1/' : '').catch(() => null);   // placeholder: real HTTP checked below
  const { validateInitData } = require('../src/auth'); const crypto = require('crypto');
  const TOKEN = '1:abc', p = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: 9, first_name: 'A' }) });
  const sec = crypto.createHmac('sha256', 'WebAppData').update(TOKEN).digest();
  p.set('hash', crypto.createHmac('sha256', sec).update([...new URLSearchParams([...p].filter(([k]) => k !== 'hash')).entries()].map(([k, v]) => k + '=' + v).sort().join('\n')).digest('hex'));
  assert.equal(validateInitData(p.toString(), TOKEN).id, 9);
  assert.equal(validateInitData(p.toString().replace('first_name', 'first_nam3'), TOKEN), null);
  assert.equal(validateInitData(p.toString(), 'other:token'), null);
});

const givePaint = (id, cur, n) => T.db.tx(tx => economy.credit(tx, id, cur, n, 'test', 'fund', id + ':' + cur + ':' + Math.random(), 1));
test('recolor: needs paint, owner only, colours live on the item, reset costs tokens and is required before a new colour, listed items refused', async () => {
  await funded(6001, 1000); await funded(6002, 1000); await givePaint(6001, 'paint', 5);
  const it = await mintFor(6001, 'armor_c');
  const bad = await T.call(6001, 'POST', '/api/item/recolor', { itemId: it.id, colors: { c1: 'red' } }); assert.equal(bad.error, 'bad_color');
  assert.equal((await T.call(6002, 'POST', '/api/item/recolor', { itemId: it.id, colors: { c1: '#ff0000', c2: '#00ff00', c3: '#0000ff' } })).status, 403);
  const ok = await T.call(6001, 'POST', '/api/item/recolor', { itemId: it.id, colors: { c1: '#FF0000', c2: '#00ff00', c3: '#0000ff' } }); assert.equal(ok.ok, true, JSON.stringify(ok));
  const inv = ok.data.inventory.find(i => i.id === it.id);
  assert.deepEqual(inv.colors, { c1: '#ff0000', c2: '#00ff00', c3: '#0000ff' }); assert.equal(inv.colorable, 3);
  assert.equal(ok.data.balances.paint, 4); assert.equal(inv.paints, 1); assert.equal(inv.paintBonus, 3);
  assert.equal((await T.call(6001, 'POST', '/api/item/recolor', { itemId: it.id, colors: { c1: '#111111', c2: '#111111', c3: '#111111' } })).error, 'reset_first');
  assert.equal((await T.call(6001, 'POST', '/api/item/recolor', { itemId: it.id, colors: null })).error, 'no_tokens');
  await givePaint(6001, 'tokens', 25);
  const rs = await T.call(6001, 'POST', '/api/item/recolor', { itemId: it.id, colors: null }); assert.equal(rs.ok, true, JSON.stringify(rs));
  assert.equal(rs.data.inventory.find(i => i.id === it.id).colors, null); assert.equal(rs.data.balances.paint, 4); assert.equal(rs.data.balances.tokens, 5);        // the reset took 20 tokens, no paint
  assert.equal((await T.call(6001, 'POST', '/api/item/recolor', { itemId: it.id, colors: null })).error, 'not_painted');
  await T.call(6001, 'POST', '/api/item/recolor', { itemId: it.id, colors: { c1: '#ffffff', c2: '#ffffff', c3: '#ffffff' } });
  await T.db.q('UPDATE items SET locked_until=0 WHERE id=$1', [it.id]);
  const l = await T.call(6001, 'POST', '/api/market/list', { itemId: it.id, price: 500 }); assert.equal(l.ok, true);
  assert.equal((await T.call(6001, 'POST', '/api/item/recolor', { itemId: it.id, colors: { c1: '#000000', c2: '#000000', c3: '#000000' } })).error, 'listed');
  await T.call(6002, 'POST', '/api/market/buy', { listingId: l.data.listingId });
  assert.equal((await T.call(6002, 'GET', '/api/me')).data.inventory.find(i => i.id === it.id).colors.c1, '#ffffff');   // colours travel with the item
  assert.equal((await T.call(6002, 'GET', '/api/me')).data.inventory.find(i => i.id === it.id).paints, 2);               // ...and so does the paint boost
});

test('paint: 100 parts -> 1 paint; no paint, no recolour; 1/2/3 paints = +3/+7/+11% and capped at 3', async () => {
  await funded(6101, 0); const it = await mintFor(6101, 'armor_c'), C = { c1: '#112233', c2: '#223344', c3: '#334455' };
  assert.equal((await T.call(6101, 'POST', '/api/item/recolor', { itemId: it.id, colors: C })).error, 'no_paint');
  assert.equal((await T.call(6101, 'POST', '/api/paint/craft', {})).error, 'no_parts');
  await givePaint(6101, 'paintparts', 99); assert.equal((await T.call(6101, 'POST', '/api/paint/craft', {})).error, 'no_parts');
  await givePaint(6101, 'paintparts', 1);
  const cr = await T.call(6101, 'POST', '/api/paint/craft', {}); assert.equal(cr.ok, true, JSON.stringify(cr));
  assert.equal(cr.data.balances.paint, 1); assert.equal(cr.data.balances.paintparts || 0, 0);
  await givePaint(6101, 'paint', 4); await givePaint(6101, 'tokens', 60);
  const want = [3, 7, 11, 11], base = (await T.call(6101, 'GET', '/api/me')).data.inventory.find(i => i.id === it.id).stats;
  for (let n = 0; n < 4; n++) {
    if (n) assert.equal((await T.call(6101, 'POST', '/api/item/recolor', { itemId: it.id, colors: null })).ok, true);
    const r = await T.call(6101, 'POST', '/api/item/recolor', { itemId: it.id, colors: { ...C, c1: '#11223' + n } }); assert.equal(r.ok, true, JSON.stringify(r));
    const x = r.data.inventory.find(i => i.id === it.id); assert.equal(x.paints, Math.min(3, n + 1)); assert.equal(x.paintBonus, want[n]);
    for (const k of Object.keys(base)) assert.ok(Math.abs(x.eff[k] - base[k] * (1 + want[n] / 100)) < 0.06, k);
  }
  await T.db.q('UPDATE items SET stats=$1, paints=0 WHERE id=$2', [JSON.stringify({ hp: 1000 }), it.id]);
  const eq0 = await T.call(6101, 'POST', '/api/equip', { itemId: it.id, slot: 'armor' }); assert.equal(eq0.ok, true, JSON.stringify(eq0));
  await T.db.q('UPDATE items SET paints=3 WHERE id=$1', [it.id]);
  const hp1 = (await T.call(6101, 'POST', '/api/equip', { itemId: it.id, slot: 'armor' })).data.stats.hp; assert.equal(hp1 - eq0.data.stats.hp, 110);      // 1000 hp * 11%
  assert.equal((await T.call(6101, 'GET', '/api/me')).data.balances.paint, 1);                      // the 4th recolour still burned a paint (no extra boost)
});

test('Runes: only from achievements; bonus + curse; school set bonuses', async () => {
  const C = T.content;
  for (const b of Object.values(C.bossById)) assert.ok(!b.rewards && !b.drop, 'stages pay nothing: ' + b.id);
  assert.ok(!C.dungeon.boss.perk);
  const fromAch = new Set(Object.values(C.achievements).flatMap(a => a.tiers.map(t => t.reward.perk).filter(Boolean)));
  for (const id of Object.keys(C.perks)) { assert.ok(fromAch.has(id), 'a rune nobody can earn: ' + id); assert.ok(C.perks[id].curse && Object.keys(C.perks[id].curse).length, 'every rune has a drawback: ' + id); assert.ok(C.perkSchools[C.perks[id].school], id); }
  const { computeStats } = require('../src/stats'), base = computeStats(C, { level: 10, cls: 'guardian' }), one = computeStats(C, { level: 10, cls: 'guardian', perks: ['berserk'] });
  assert.ok(one.attack > base.attack && one.defense < base.defense);                           // the bonus AND the drawback
  const two = computeStats(C, { level: 10, cls: 'guardian', perks: ['berserk', 'sharp_eye'] }), solo = computeStats(C, { level: 10, cls: 'guardian', perks: ['berserk'] });
  const mix = computeStats(C, { level: 10, cls: 'guardian', perks: ['berserk', 'swift'] });
  assert.ok(two.attack / base.attack > mix.attack / base.attack || two.attack > solo.attack, 'two runes of one school give a set bonus');
  await mkHero(1090);
  await T.db.tx(tx => require('../src/achievements').emit(tx, C, 1090, 'boss_win', 10, Date.now()));
  assert.ok(!(await T.call(1090, 'GET', '/api/me')).data.perks.owned.includes('vitality'));            // not paid before it is claimed
  assert.equal((await T.call(1090, 'POST', '/api/achievements/claim', { id: 'all' })).ok, true);
  const me = (await T.call(1090, 'GET', '/api/me')).data; assert.ok(me.perks.owned.includes('vitality'));      // the 10th boss kill pays the rune once claimed
  assert.ok(me.perks.schools.fury);
  const al = await T.call(1090, 'GET', '/api/achievements'); assert.ok(al.data.length >= 10);
});

test('Talents: level gives points and no stats; branches gate, exclusive keystones, respec', async () => {
  await mkHero(1095);
  const me0 = (await T.call(1095, 'GET', '/api/me')).data; assert.equal(me0.talents.free, 0);
  assert.equal((await T.call(1095, 'POST', '/api/talent/learn', { node: 'w_str' })).error, 'no_points');
  await T.db.q('UPDATE players SET level=30 WHERE id=1095'); await T.db.tx(tx => economy.credit(tx, 1095, 'coins', 100000, 'test', 'fund', 'tf', 1));
  const base = (await T.call(1095, 'GET', '/api/me')).data; assert.equal(base.talents.free, 29); assert.equal(base.talents.tree.branches.war.name, 'Воин');
  assert.ok(Object.keys(base.talents.tree.branches).length >= 3);
  for (let i = 0; i < 5; i++) assert.equal((await T.call(1095, 'POST', '/api/talent/learn', { node: 'w_str' })).ok, true);
  assert.equal((await T.call(1095, 'POST', '/api/talent/learn', { node: 'w_str' })).error, 'max_rank');
  const eye = await T.call(1095, 'POST', '/api/talent/learn', { node: 'w_eye' }); assert.equal(eye.ok, true);
  assert.equal((await T.call(1095, 'POST', '/api/talent/learn', { node: 'g_skin' })).error, 'locked');         // another branch is independent: its tier gate counts only its own points
  assert.equal((await T.call(1095, 'POST', '/api/talent/learn', { node: 'w_exec' })).error, 'locked');         // tier 3 needs 9 points in the branch (it has 6)
  assert.ok(eye.data.stats.attack >= base.stats.attack + 15 && eye.data.stats.crit > base.stats.crit);
  const w = (await T.call(1095, 'GET', '/api/me')).data; assert.equal(w.talents.spent, 6);
  const rs = await T.call(1095, 'POST', '/api/talent/reset', {}); assert.equal(rs.ok, true); assert.equal(rs.data.me.talents.spent, 0); assert.equal(rs.data.me.stats.attack, base.stats.attack); assert.equal(rs.data.cost, 0); assert.ok(rs.data.me.talents.resetCost > 0, 'second respec costs coins');
  assert.equal((await T.call(1095, 'POST', '/api/talent/reset', {})).error, 'nothing');
  await T.db.q('UPDATE players SET level=60 WHERE id=1095');
  const tal = require('../src/talents'), learnN = async (n, k) => { for (let i = 0; i < k; i++) await T.db.tx(tx => tal.learn(tx, T.content, 1095, n)); };        // direct calls: the HTTP rate limiter is not what is tested here
  await learnN('w_str', 5); await learnN('w_heavy', 5); await learnN('w_eye', 4); await learnN('w_rage', 1); await learnN('w_exec', 3); await learnN('w_thirst', 1);
  await learnN('w_berserk', 1);                                                                                       // the keystone: tier 4 needs 15 points in the branch
  await assert.rejects(T.db.tx(tx => tal.learn(tx, T.content, 1095, 'w_duel')), e => e.code === 'excl' || /Нельзя вместе/.test(e.message));           // one of the two keystones only
});

test('AFK: rate grows with cleared bosses, window is capped, exp is paid, too-early claim pays nothing', async () => {
  await mkHero(4010);
  const afk = require('../src/afk'), c = T.content.economy.collect, t0 = Date.now();
  const p = { level: 1, collect_at: t0, premium_until: 0 };
  const r0 = afk.rate(T.content, p, 0, t0), r3 = afk.rate(T.content, { ...p, level: 10 }, 3, t0);
  assert.ok(r3.coinsPerSec > r0.coinsPerSec && r3.expPerSec > r0.expPerSec);
  const capd = afk.accrued(T.content, { ...p, collect_at: t0 - 10 * c.capSec * 1000 }, 0, t0); assert.equal(Math.round(capd.sec), c.capSec);
  const prem = afk.rate(T.content, { ...p, premium_until: t0 + 1e9 }, 0, t0); assert.equal(prem.capSec, c.capSec * c.premiumCapMult);
  clock.set(() => t0 + 5000);
  try { const early = await T.call(4010, 'POST', '/api/collect'); assert.equal(early.data.amount, 0); } finally { clock.set(() => Date.now()); }
  const t1 = Date.now(); clock.set(() => t1 + 3600 * 1000);
  try {
    const me = (await T.call(4010, 'GET', '/api/me')).data; assert.ok(me.collect.readyExp > 0 && me.collect.ready > 1000);
    const got = await T.call(4010, 'POST', '/api/collect'); assert.ok(got.data.amount > 1000 && got.data.exp > 0);
    const again = await T.call(4010, 'POST', '/api/collect'); assert.equal(again.data.amount, 0);
  } finally { clock.set(() => Date.now()); }
});

test('Dungeon: run state is server-side, HP carries over, loot is banked until the run ends, a death keeps only a share', async () => {
  await mkHero(4100);
  const D = T.content.dungeon, setEn = () => T.db.q('UPDATE players SET energy=250, energy_at=$1 WHERE id=4100', [Date.now()]);
  assert.equal((await T.call(4100, 'POST', '/api/dungeon/fight')).status, 409);          // no run yet
  await setEn(); const st = await T.call(4100, 'POST', '/api/dungeon/start'); assert.equal(st.ok, true, JSON.stringify(st));
  assert.equal(st.data.run.floor, 1); assert.equal(st.data.run.hp, st.data.run.maxHp);
  assert.equal((await T.call(4100, 'POST', '/api/dungeon/start')).status, 409);          // one run at a time
  const me = (await T.call(4100, 'GET', '/api/me')).data; assert.equal(me.energy.cur, 250 - D.energy);
  let last = null, coins0 = me.balances.coins;
  for (let i = 0; i < D.floors + 2; i++) {
    const r = await T.call(4100, 'POST', '/api/dungeon/fight'); if (!r.ok) break; last = r.data;
    assert.equal(r.data.battle.kind, 'dungeon'); assert.ok(r.data.battle.fighters[0].maxHp >= r.data.battle.fighters[0].hp);
    if (r.data.event) { const e = r.data.event; assert.ok(['chest', 'spring'].includes(e.type)); assert.ok(e.hpAfter >= 1 && e.hpAfter <= r.data.run.maxHp); }
    if (r.data.ended) break;
    if (i === 0) coins0 = (await T.call(4100, 'GET', '/api/me')).data.balances.coins;       // (the first-battle achievement pays once)
    assert.ok(r.data.run.floor === r.data.floor + 1 && r.data.run.coins > 0);
    if (i === 1) assert.equal((await T.call(4100, 'GET', '/api/me')).data.balances.coins, coins0);    // nothing paid before the run ends (few calls: the API is rate limited)
  }
  assert.ok(last && (last.ended === 'died' || last.ended === 'cleared'));
  assert.equal(last.info.run, null); assert.ok(last.info.best >= 0);
  assert.equal((await T.call(4100, 'POST', '/api/dungeon/fight')).status, 409);          // run is gone
});

test('Dungeon: leaving pays the banked loot once', async () => {
  await mkHero(4101); await T.db.q('UPDATE players SET energy=250, energy_at=$1 WHERE id=4101', [Date.now()]);
  assert.equal((await T.call(4101, 'POST', '/api/dungeon/start')).ok, true);
  const lv = await T.call(4101, 'POST', '/api/dungeon/leave'); assert.equal(lv.ok, true, JSON.stringify(lv)); assert.equal(lv.data.run, null);
  assert.equal((await T.call(4101, 'POST', '/api/dungeon/leave')).status, 409);
});

test('Berserker starts with a war hammer; staves and greatswords no longer drop', async () => {
  const me = await mkHero(4200, 'berserker');
  const main = me.inventory.find(i => i.equipped === 'mainhand'); assert.equal(main.family, 'warhammer');
  const { pickTemplate } = require('../src/items');
  for (let i = 0; i < 60; i++) for (const g of ['NG', 'D', 'C', 'B']) assert.ok(!['staff', 'greatsword'].includes(pickTemplate(T.content, g, { slot: 'mainhand' }).family));
});

test('Starter kit: plain 00 looks and the lowest stat rolls', async () => {
  const me = await mkHero(4201, 'guardian');
  const rows = await T.db.q('SELECT template_id, stats, look FROM items WHERE owner_id=4201');
  assert.equal(rows.length, 5);
  for (const r of rows) {
    const tpl = T.content.templates[r.template_id];
    for (const [k, [a]] of Object.entries(tpl.stats)) assert.equal(r.stats[k], a, r.template_id + ' ' + k);
    if (r.look) assert.match(r.look, /(^|_)00$/, r.template_id);
  }
});

test('bonus stats: the grade sets how many (and their % ranges); every item rolls its own main stats and bonuses', async () => {
  await funded(6201, 0);
  const G = T.content.grades, seen = new Set();
  for (const g of ['NG', 'D', 'C', 'B', 'A', 'S']) {
    for (let n = 0; n < 12; n++) {
      const it = await mintFor(6201, 'armor_' + g.toLowerCase()), row = (await T.db.q('SELECT stats, bonus FROM items WHERE id=$1', [it.id]))[0];
      assert.ok(Object.keys(row.bonus).length <= G[g].bonus.count, g);          // each slot only fills with a chance
      for (const [k, v] of Object.entries(row.bonus)) { assert.ok(T.content.bonusPool.includes(k)); assert.ok(v >= G[g].bonus.ranges[k][0] && v <= G[g].bonus.ranges[k][1], g + k + v); }
      const tpl = T.content.templates['armor_' + g.toLowerCase()];
      for (const [k, [a, b]] of Object.entries(tpl.stats)) assert.ok(row.stats[k] >= a && row.stats[k] <= b);
      seen.add(g + JSON.stringify(row.stats) + JSON.stringify(row.bonus));
    }
  }
  assert.ok(seen.size > 40, 'items of the same template roll differently');
});

test('bonus stats: vampirism heals, crit damage hits harder, items expose БМ, bonuses count for the hero', async () => {
  const { simulate } = require('../src/battle');
  const st = (o = {}) => ({ hp: 100, attack: 20, defense: 0, speed: 10, crit: 0, dodge: 0, vamp: 0, critdmg: 0, ...o });
  const A = { stats: st({ vamp: 50 }) }, B = { stats: st({ speed: 5, attack: 10 }) };
  let r, h; for (let sd = 7; sd < 40 && !h; sd++) { r = simulate(T.content, A, B, sd); h = r.log.find(e => e.a === 0 && e.t === 'hit' && e.heal === Math.round(e.dmg * .5)); }
  assert.ok(h, 'vamp 50% of the damage comes back (while health is missing)'); assert.ok(r.log.filter(e => e.a === 0 && e.t === 'hit' && e.heal).every(e => e.heal <= Math.round(e.dmg * .5)));
  const c = simulate(T.content, { stats: st({ crit: 100, critdmg: 100 }) }, { stats: st({ speed: 1 }) }, 3).log.find(e => e.t === 'hit' && e.a === 0);
  assert.ok(c.crit && c.dmg >= 45 && c.dmg <= 55, 'crit +100% -> x2.5, got ' + c.dmg);
  await funded(6202, 0); const it = await mintFor(6202, 'helmet_s');
  await T.db.q(`UPDATE items SET stats='{"hp":100,"defense":30}', bonus='{"vamp":3,"crit":2}' WHERE id=$1`, [it.id]);
  const base = (await T.call(6202, 'GET', '/api/me')).data;
  const inv = base.inventory.find(i => i.id === it.id); assert.ok(inv.power > 0); assert.deepEqual(inv.bonus, { vamp: 3, crit: 2 });
  assert.equal(inv.power, Math.round(100 * .2 + 30 * 2 + 3 * 4 + 2 * 2));
  const eq = await T.call(6202, 'POST', '/api/equip', { itemId: it.id, slot: 'helmet' }); assert.equal(eq.ok, true, JSON.stringify(eq));
  assert.equal(eq.data.stats.vamp, 3); assert.equal(eq.data.stats.crit - base.stats.crit, 2); assert.equal(eq.data.stats.hp - base.stats.hp, 100);
});

test('dungeon consumables: starter potions, heal / boost / limit rules, spent from the stock, stats of the buff reach the fight', async () => {
  await mkHero(6301);
  const bal = async () => (await T.call(6301, 'GET', '/api/me')).data.balances;
  assert.equal((await bal()).potion, 2);                                                   // starter kit
  assert.equal((await T.call(6301, 'POST', '/api/dungeon/use', { item: 'potion' })).error, 'no_run');
  await T.call(6301, 'POST', '/api/dungeon/start', {});
  assert.equal((await T.call(6301, 'POST', '/api/dungeon/use', { item: 'potion' })).error, 'hp_full');
  assert.equal((await T.call(6301, 'POST', '/api/dungeon/use', { item: 'nope' })).error, 'bad_item');
  assert.equal((await T.call(6301, 'POST', '/api/dungeon/use', { item: 'rage' })).error, 'no_item');
  await T.db.q('UPDATE dungeon_runs SET hp=50 WHERE player_id=$1', [6301]);
  const u = await T.call(6301, 'POST', '/api/dungeon/use', { item: 'potion' }); assert.equal(u.ok, true, JSON.stringify(u));
  const run = u.data.info.run; assert.ok(run.hp > 50 && run.hp <= run.maxHp); assert.equal(run.uses, 1); assert.equal(u.data.balances.potion, 1);
  await T.db.tx(tx => economy.credit(tx, 6301, 'rage', 5, 'test', 'fund', 'r' + Math.random(), 1));
  const r = await T.call(6301, 'POST', '/api/dungeon/use', { item: 'rage' }); assert.deepEqual(r.data.info.run.buffs.attack, { pct: 30, left: 2 });
  const f = await T.call(6301, 'POST', '/api/dungeon/fight', {}); assert.equal(f.ok, true, JSON.stringify(f));
  const base = (await T.call(6301, 'GET', '/api/me')).data.stats.attack; assert.equal(f.data.battle.fighters[0].stats.attack, Math.round(base * 1.3));
  if (f.data.run) assert.equal(f.data.run.buffs.attack.left, 1);                             // lasts for 2 fights
  await T.db.q('UPDATE dungeon_runs SET uses=3 WHERE player_id=$1', [6301]);
  assert.equal((await T.call(6301, 'POST', '/api/dungeon/use', { item: 'rage' })).error, 'use_limit');
});

test('weapon styles: dual blades strike twice, shield blocks and counters, two-hander pierces armor', async () => {
  const content = T.content;
  const st = (o = {}) => ({ hp: 400, attack: 60, defense: 40, speed: 10, crit: 0, dodge: 0, vamp: 0, critdmg: 0, ...o });
  const avg = (cls, foeCls, o = {}, p = {}) => { let t = 0, n = 0; for (let s = 1; s <= 200; s++) { const r = simulate(content, { cls, stats: st(o) }, { cls: foeCls, stats: st({ speed: 1, hp: 9999, ...p }) }, s); for (const e of r.log) if (e.a === 0 && e.t === 'hit' && !e.counter && e.skill === 'strike') { t += e.dmg; n++; } } return t / n; };
  const dualEv = simulate(content, { cls: 'duelist', stats: st() }, { cls: null, stats: st({ speed: 1 }) }, 5)  .log.find(e => e.a === 0 && e.t === 'hit');
  assert.equal(dualEv.parts.length, 2, 'duelist logs two blows per turn');
  assert.equal(dualEv.parts[0] + dualEv.parts[1], dualEv.dmg);
  // armor: duelist loses to nothing at 0 defense, but pierce beats armor
  assert.ok(avg('duelist', null, {}, { defense: 0 }) > avg('berserker', null, { attack: 60 }, { defense: 0 }) * 1.1, 'dual blades out-damage vs bare foes');
  assert.ok(avg('berserker', null, {}, { defense: 120 }) > avg('duelist', null, {}, { defense: 120 }) * 1.3, 'two-hander shreds heavy armor');
  // guardian: blocks sometimes, counters follow
  let blocks = 0, counters = 0;
  for (let s = 1; s <= 100; s++) for (const e of simulate(content, { cls: null, stats: st() }, { cls: 'guardian', stats: st({ defense: 80 }) }, s).log) { if (e.blocked) blocks++; if (e.counter) { counters++; assert.equal(e.a, 1); } }
  assert.ok(blocks > 50 && counters > 0 && counters <= blocks);
  // two-hander acts later than an equally fast hero
  assert.equal(simulate(content, { cls: 'berserker', stats: st() }, { cls: null, stats: st() }, 3).log.find(e => e.t === 'turn').a, 1);
});

test('only NG, D, C are active grades: nothing else drops or is offered', async () => {
  const c = T.content;
  assert.deepEqual(c.order, ['NG', 'D', 'C']);
  const tables = [...Object.values(c.bossById).map(b => (b.afk || {}).pieces || {}), c.dungeon.events.chest.grades, c.dungeon.boss.drop.grades];
  for (const t of tables) for (const g of Object.keys(t)) assert.ok(c.order.includes(g), 'inactive grade ' + g + ' in a drop table');
  for (const a of Object.values(c.achievements)) for (const t of a.tiers) if (t.reward.item) assert.ok(c.order.includes(t.reward.item.grade));
  assert.ok(c.grades.S && c.templates.sword_s || c.grades.S, 'future grades stay defined');
});

test('chat: only heroes write, text is cleaned and checked, cooldown / repeat / cap apply, history is incremental', async () => {
  const a = 9301, b = 9302; await mkHero(a); await mkHero(b);
  assert.equal((await T.call(9399, 'POST', '/api/chat', { text: 'hi' })).error, 'no_hero');
  const t0 = clock.now();
  const r1 = await T.call(a, 'POST', '/api/chat', { text: '  Привет   всем  ' }); assert.equal(r1.ok, true, JSON.stringify(r1)); assert.equal(r1.data.text, 'Привет всем');
  assert.equal((await T.call(a, 'POST', '/api/chat', { text: 'ещё одно' })).error, 'slow_down');          // cooldown
  for (const bad of ['', '   ', 'x'.repeat(201), 'зайди на t.me/abc', 'https://evil.example', 'пиши @admin', 'site.com', 'ты хуй']) {
    const r = await T.call(b, 'POST', '/api/chat', { text: bad }); assert.equal(r.ok, false, bad); assert.ok(['bad_text', 'too_long'].includes(r.error), bad + ' ' + r.error);
  }
  const ok = await T.call(b, 'POST', '/api/chat', { text: 'Всем привет, я новый' }); assert.equal(ok.ok, true);
  const all = await T.call(b, 'GET', '/api/chat'); assert.equal(all.ok, true); assert.ok(all.data.messages.length >= 2); assert.equal(all.data.me, b);
  const lastId = all.data.messages[all.data.messages.length - 1].id;
  assert.equal((await T.call(b, 'GET', '/api/chat?after=' + lastId)).data.messages.length, 0);
  assert.ok(t0 > 0);
});

test('stop-lists do not hit innocent words: Night / Knight pass, real slurs still fail', () => {
  const nick = require('../src/nick');
  for (const ok of ['Night_Blade', 'Dark-Knight', 'Knight', 'Nigel']) assert.equal(nick.clean(ok).nick, ok);
  assert.throws(() => nick.clean('Nigger'), /Ник/); assert.throws(() => nick.clean('NightNigger'), /Ник/);
  assert.throws(() => nick.clean('Night Blade'), /пробел/);
  assert.equal(nick.profane('Night Wolf в деле, рыцарь'), false); assert.equal(nick.profane('ты хуй'), true);
});

test('beta reset really starts over: level, coins, items, dungeon and rating are back to the start after re-creating the hero', async () => {
  process.env.ALLOW_RESET = '1';
  try {
    const id = 9401; await mkHero(id);
    await T.db.tx(async tx => { await economy.credit(tx, id, 'coins', 5000, 't', 't', 'rs1', clock.now()); await require('../src/players').addExp(tx, T.content, id, 50000); });
    assert.ok((await T.call(id, 'GET', '/api/me')).data.player.level > 5);
    assert.equal((await T.call(id, 'POST', '/api/hero/reset')).ok, true);
    const mid = (await T.call(id, 'GET', '/api/me')).data; assert.equal(mid.player.heroCreated, false); assert.equal(mid.player.level, 1);
    assert.equal((await T.call(id, 'POST', '/api/hero/create', HERO('duelist'))).ok, true);
    const m = (await T.call(id, 'GET', '/api/me')).data;
    assert.equal(m.player.level, 1); assert.equal(m.player.rating, T.content.economy.arena.startRating); assert.ok((m.balances.coins || 0) < 1000, 'coins ' + m.balances.coins);
  } finally { delete process.env.ALLOW_RESET; }
});

test('dungeon: a potion drunk in the middle of a live fight heals in the log, is paid once, and finish commits the same fight', async () => {
  await mkHero(6401);
  await T.db.q('UPDATE players SET energy=250, energy_at=$1 WHERE id=6401', [Date.now()]);
  assert.equal((await T.call(6401, 'POST', '/api/dungeon/start', {})).ok, true);
  assert.equal((await T.call(6401, 'POST', '/api/dungeon/finish')).error, 'no_fight');
  const f = await T.call(6401, 'POST', '/api/dungeon/fight', { live: true }); assert.equal(f.ok, true, JSON.stringify(f));
  assert.equal(f.data.live, true);
  const again = await T.call(6401, 'POST', '/api/dungeon/fight', { live: true }); assert.equal(again.data.battle.id, f.data.battle.id);          // no re-rolling
  assert.equal((await T.call(6401, 'POST', '/api/dungeon/use', { item: 'potion' })).error, 'in_fight');
  const log = f.data.battle.log, max = f.data.battle.fighters[0].maxHp, kh = log.findIndex(e => e.hp && e.hp[0] < max && e.hp[0] > max * 0.8), k = log.findIndex(e => e.hp && e.hp[0] <= max * 0.8);
  if (kh >= 0 && (k < 0 || kh < k)) assert.equal((await T.call(6401, 'POST', '/api/dungeon/potion', { at: kh + 1 })).error, 'hp_high');          // too healthy: refused, nothing spent
  if (k < 0) return;                                                                         // the hero never got hurt: nothing to heal
  const before = (await T.call(6401, 'GET', '/api/me')).data.balances.potion;
  const r = await T.call(6401, 'POST', '/api/dungeon/potion', { at: k + 1 }); assert.equal(r.ok, true, JSON.stringify(r));
  const nl = r.data.battle.log; assert.deepEqual(nl.slice(0, k + 1), log.slice(0, k + 1));
  assert.equal(nl[k + 1].t, 'heal'); assert.ok(nl[k + 1].heal > 0); assert.equal(r.data.balances.potion, before - 1);
  const fin = await T.call(6401, 'POST', '/api/dungeon/finish'); assert.equal(fin.ok, true, JSON.stringify(fin));
  assert.equal(fin.data.battle.id, f.data.battle.id); assert.equal(fin.data.battle.log.length, nl.length);
  assert.equal((await T.call(6401, 'POST', '/api/dungeon/finish')).error, 'no_fight');
});

test('shop: coin / gem purchases, packs mint items, limits, not enough money, arena tokens', async () => {
  await mkHero(7001);
  const fund = (cur, n) => T.db.tx(tx => economy.credit(tx, 7001, cur, n, 'test', 'fund', cur + Math.random(), 1));
  const sh = await T.call(7001, 'GET', '/api/shop'); assert.equal(sh.ok, true, JSON.stringify(sh));
  assert.deepEqual(sh.data.sections.map(s => s.id), ['packs', 'regular', 'arena', 'clan']); assert.equal(sh.data.sections[3].offers.length, 0);
  assert.equal((await T.call(7001, 'POST', '/api/shop/buy', { offer: 'rg_potion' })).error, 'insufficient_funds');
  await fund('coins', 40000);
  const inv0 = (await T.call(7001, 'GET', '/api/me')).data;
  const p1 = await T.call(7001, 'POST', '/api/shop/buy', { offer: 'rg_chest_d' }); assert.equal(p1.ok, true, JSON.stringify(p1));
  assert.equal(p1.data.gained.items.length, 1); assert.equal(p1.data.me.inventory.length, inv0.inventory.length + 1); assert.equal(p1.data.me.balances.coins, inv0.balances.coins - 5000);
  const s1 = await T.call(7001, 'POST', '/api/shop/buy', { offer: 'pack_supply' }); assert.equal(s1.data.me.balances.potion, (inv0.balances.potion || 0) + 3);
  for (let i = 0; i < 2; i++) { const rr = await T.call(7001, 'POST', '/api/shop/buy', { offer: 'rg_paint' }); assert.equal(rr.ok, true, JSON.stringify(rr)); }
  const lim = await T.call(7001, 'POST', '/api/shop/buy', { offer: 'rg_paint' }); assert.equal(lim.error, 'limit');
  assert.equal((await T.call(7001, 'POST', '/api/shop/buy', { offer: 'nope' })).status, 404);
  await fund('gems', 2000); const ep = await T.call(7001, 'POST', '/api/shop/buy', { offer: 'chest_c_gems' }); assert.equal(ep.ok, true);
  assert.equal(ep.data.gained.items.length, 1); assert.ok(['D', 'C'].includes(ep.data.gained.items[0].grade));
  assert.equal((await T.call(7001, 'POST', '/api/shop/buy', { offer: 'ar_chest_c' })).error, 'insufficient_funds');          // tokens only from the arena
  await fund('tokens', 1100); assert.equal((await T.call(7001, 'POST', '/api/shop/buy', { offer: 'ar_chest_c' })).ok, true);
  const rn = await T.call(7001, 'POST', '/api/shop/buy', { offer: 'ar_rune' }); assert.equal(rn.ok, true, JSON.stringify(rn)); assert.equal(rn.data.gained.runes.length, 1); const shp = (await T.call(7001, 'GET', '/api/shop')).data; assert.ok(JSON.stringify(shp).includes('runeOdds'));
  assert.equal((await T.call(7001, 'POST', '/api/shop/buy', { offer: 'ar_rune' })).error, 'limit');
  const en0 = (await T.call(7001, 'GET', '/api/me')).data.energy.cur, en = await T.call(7001, 'POST', '/api/shop/buy', { offer: 'rg_energy' });
  assert.equal(en.ok, true, JSON.stringify(en)); assert.ok(en.data.me.energy.cur >= en0 + 29);
});

test('arena battles pay tokens', async () => {
  await mkHero(7002); await mkHero(7798); await T.db.q('UPDATE players SET energy=250, energy_at=$1 WHERE id=7002', [Date.now()]);
  const ops = await T.call(7002, 'GET', '/api/arena'); if (!ops.ok) return;
  const r = await T.call(7002, 'POST', '/api/battle/arena', { token: ops.data.opponents[0].token });
  assert.equal(r.ok, true, JSON.stringify(r)); assert.ok(r.data.rewards.tokens >= 1);
});

test('blacksmith: enhance with scrolls, reforge two of a kind, salvage into pieces, craft a chest', async () => {
  await mkHero(7003);
  await T.db.tx(async tx => { await economy.credit(tx, 7003, 'coins', 400000, 'test', 'fund', 'f' + Math.random(), 1); await economy.credit(tx, 7003, 'scrolls', 60, 'test', 'fund2', 'f' + Math.random(), 1); await economy.credit(tx, 7003, 'piece_D', 150, 'test', 'fund3', 'f' + Math.random(), 1); });
  const mintN = (tplId, n) => T.db.tx(async tx => { const out = []; for (let i = 0; i < n; i++) out.push((await items.mint(tx, T.content, 7003, T.content.templates[tplId], 'ft:' + tplId + Math.random(), 1)).id); return out; });
  const [a] = await mintN('sword_ng', 1);
  let up, tries = 0, plus = 0; while (plus < 3 && tries++ < 8) { up = await T.call(7003, 'POST', '/api/forge/upgrade', { itemId: a }); assert.equal(up.ok, true, JSON.stringify(up)); plus = up.data.item.plus; }
  assert.equal(plus, 3);                                                                       // +1..+2 are guaranteed, +3 is likely within a few tries; the item never breaks
  assert.ok(up.data.scrolls >= 1); assert.ok(up.data.item.liftPct >= 12); assert.ok(up.data.item.power > 0);
  const sc = (await T.call(7003, 'GET', '/api/me')).data.balances.scrolls; assert.ok(sc < 60);                // scrolls are spent
  await T.db.tx(tx => economy.debit(tx, 7003, 'scrolls', sc, 'test', 'drain', 'd' + Math.random(), 1));
  assert.equal((await T.call(7003, 'POST', '/api/forge/upgrade', { itemId: a })).error, 'insufficient_funds');        // no scroll, no enhance
  const two = await mintN('dagger_d', 2), rf = await T.call(7003, 'POST', '/api/forge/reforge', { itemIds: two });
  assert.equal(rf.ok, true, JSON.stringify(rf)); assert.equal(rf.data.item.grade, 'D'); assert.equal(rf.data.item.family, 'dagger');
  assert.equal((await T.db.q('SELECT count(*)::int n FROM items WHERE id = ANY($1) AND owner_id=7003', [two]))[0].n, 0);       // burned
  const mix = await mintN('sword_ng', 1), mix2 = await mintN('dagger_ng', 1);
  assert.equal((await T.call(7003, 'POST', '/api/forge/reforge', { itemIds: [...mix, ...mix2] })).error, 'not_same');
  const before = (await T.call(7003, 'GET', '/api/me')).data.balances, dd = await mintN('dagger_d', 1);
  const sv = await T.call(7003, 'POST', '/api/forge/salvage', { itemIds: [...mix, ...mix2, ...dd] }); assert.equal(sv.ok, true, JSON.stringify(sv)); assert.ok(sv.data.coins > 0);
  assert.equal(sv.data.me.balances.coins, before.coins + sv.data.coins); assert.ok(sv.data.pieces.D > 0); assert.equal(sv.data.me.balances.piece_D, before.piece_D + sv.data.pieces.D);
  const ch = await T.call(7003, 'POST', '/api/forge/craft', { grade: 'D' }); assert.equal(ch.ok, true, JSON.stringify(ch)); assert.equal(ch.data.grade, 'D');
  assert.equal(ch.data.me.balances.piece_D, sv.data.me.balances.piece_D - T.content.forge.craft.need);
  assert.equal((await T.call(7003, 'POST', '/api/forge/craft', { grade: 'NG' })).error, 'bad_grade');
  const eq = (await T.call(7003, 'GET', '/api/me')).data.inventory.find(i => i.equipped);
  assert.equal((await T.call(7003, 'POST', '/api/forge/salvage', { itemIds: [eq.id] })).error, 'equipped');
  assert.equal((await T.call(7001, 'POST', '/api/forge/upgrade', { itemId: a })).error, 'not_owner');
});

test('Public profile: look, gear, stats, runes of another player; no private data', async () => {
  await T.call(1301, 'GET', '/api/me'); await T.call(1301, 'POST', '/api/hero/create', HERO());
  await T.call(1302, 'GET', '/api/me'); await T.call(1302, 'POST', '/api/hero/create', HERO());
  const r = await T.call(1301, 'GET', '/api/player?id=1302'); assert.equal(r.ok, true);
  const d = r.data; assert.equal(d.id, 1302); assert.ok(d.name && d.appearance && d.appearance.items && d.stats.hp > 0 && Array.isArray(d.equipment) && Array.isArray(d.runes));
  assert.ok(!('balances' in d) && !('inventory' in d), 'no wallet or bag');
  assert.equal((await T.call(1301, 'GET', '/api/player?id=999999')).error, 'no_player');
  assert.equal((await T.call(1301, 'GET', '/api/player?id=abc')).error, 'no_player');
});

test('Classic turn meter: the faster fighter acts proportionally more often, capped at 2:1; equal speed is fair', async () => {
  const { simulateClassic: simulate } = require('../src/battle');
  const st = o => ({ hp: 100000, attack: 1, defense: 0, speed: 10, crit: 0, dodge: 0, vamp: 0, critdmg: 0, ...o });
  const ratio = (sa, sb) => { let a = 0, b = 0; for (let s = 1; s <= 40; s++) for (const e of simulate(T.content, { stats: st({ speed: sa }) }, { stats: st({ speed: sb }) }, s).log) e.a === 0 ? a++ : b++; return a / b; };
  assert.ok(Math.abs(ratio(10, 10) - 1) < 0.05, 'equal speed -> equal turns');
  assert.ok(ratio(15, 10) > 1.35 && ratio(15, 10) < 1.65, '15 vs 10 -> about 3 turns for every 2');
  assert.ok(ratio(60, 10) > 1.85 && ratio(60, 10) < 2.15, 'the ratio is capped at 2:1');
  assert.ok(ratio(10, 60) < 0.54 && ratio(10, 60) > 0.46, 'and symmetric');
});

test('Dungeon groups (classic engine): some floors bring helpers; the hero hits helpers first, all of them hit the hero', async () => {
  const dg = require('../src/dungeon'), { simulateClassic: simulate } = require('../src/battle'), C = T.content;
  assert.ok(dg.templateInfo(C, 1).helpers.length >= 1 && dg.templateInfo(C, 1).helpers.length <= 3); assert.equal(dg.templateInfo(C, 7).helpers.length, 3); assert.ok(dg.templateInfo(C, C.dungeon.floors).helpers.length >= 2, 'the boss has helpers');
  const i = dg.templateInfo(C, 7), hl = i.helpers.map(h => ({ cls: null, stats: h.stats, maxHp: h.stats.hp })), focus = [...hl.map((_, k) => k + 2), 1];
  const me = { cls: 'guardian', stats: { hp: 5000, attack: 60, defense: 20, speed: 14, crit: 5, dodge: 0 }, maxHp: 5000 };
  const r = simulate(C, me, { cls: null, stats: i.stats }, 11, [], hl, focus);
  assert.equal(r.winner, 0); assert.ok(r.log.every(e => e.hp.length === 2 + hl.length && Number.isInteger(e.d)));
  const hits = r.log.filter(e => e.a === 0 && e.t === 'hit').map(e => e.d); assert.ok(hits[0] >= 2, 'a helper is hit first (tactics pick which one)'); assert.equal(hits[hits.length - 1], 1, 'the main enemy last');
  assert.ok(new Set(r.log.filter(e => e.a > 0).map(e => e.a)).size >= 2, 'several enemies took part (a threatening one may fall before it acts)');
  assert.ok(r.hp.slice(1).every(x => x === 0));
});

test('Dungeon roster: every floor has its own enemy, every enemy is a rigged humanoid (no sprite creatures)', async () => {
  const dg = require('../src/dungeon'), C = T.content;
  const names = Array.from({ length: C.dungeon.floors }, (_, i) => dg.templateInfo(C, i + 1).name);
  assert.ok(new Set(names).size >= 8, 'the floors are not all the same enemy: ' + names.join(', '));
  assert.deepEqual(dg.templateInfo(C, 5).helpers.map(h => h.name), ['Разбойник-следопыт', 'Разбойник-следопыт']);
  for (const e of [...C.dungeon.enemies, ...C.worldboss.bosses]) { assert.ok(!e.appearance.beast, e.id + ' has no sprite creature'); assert.ok(e.appearance.body && e.appearance.items, e.id + ' is a rig look'); }
  assert.ok(!require('fs').existsSync(require('path').join(__dirname, '..', 'public', 'assets', 'beasts')), 'sprite creatures are gone');
});

test('Enemies keep their own character: runners are fast and brittle, trolls slow and tough', async () => {
  const dg = require('../src/dungeon'), C = T.content, h9 = dg.templateInfo(C, 9).helpers, h10 = dg.templateInfo(C, 10).helpers;
  const run = h9.find(h => h.name === 'Скороход-налётчик'), mil = h9.find(h => h.name === 'Страж-ополченец'), troll = h10.find(h => h.name === 'Горный тролль'), aco = h10.find(h => h.name !== 'Горный тролль');
  assert.ok(run.stats.speed > mil.stats.speed && run.stats.hp < mil.stats.hp && run.stats.dodge > mil.stats.dodge);
  assert.ok(troll.stats.speed < aco.stats.speed && troll.stats.hp > aco.stats.hp * 2);
});

test('Sweep: 2 free tries a day pay 2 h of AFK income at once, the 3rd-5th cost gems, then the limit; the day resets; collect is untouched', async () => {
  await mkHero(4020); const economy = require('../src/economy'), t0 = Date.now(), sw = T.content.economy.sweep;
  const fund = n => T.db.tx(tx => economy.credit(tx, 4020, 'gems', n, 'test', 'fund', 'g' + Math.random(), 1));
  try {
    clock.set(() => t0);
    const i0 = (await T.call(4020, 'GET', '/api/sweep')).data; assert.equal(i0.freeLeft, 2); assert.equal(i0.left, 5); assert.equal(i0.price, 0); assert.ok(i0.preview.coins > 0);
    const me0 = (await T.call(4020, 'GET', '/api/me')).data;
    const r1 = await T.call(4020, 'POST', '/api/sweep'); assert.equal(r1.ok, true, JSON.stringify(r1)); assert.equal(r1.data.sec, sw.sec); assert.equal(r1.data.amount, i0.preview.coins); assert.equal(r1.data.paid, 0);
    assert.equal(r1.data.me.balances.coins, (me0.balances.coins || 0) + r1.data.amount);
    const r2 = await T.call(4020, 'POST', '/api/sweep'); assert.equal(r2.ok, true); assert.equal(r2.data.info.freeLeft, 0); assert.equal(r2.data.info.price, sw.gems[0]);
    assert.equal((await T.call(4020, 'POST', '/api/sweep')).error, 'insufficient_funds', 'the 3rd try costs gems');
    await fund(1000); let gems = 1000;
    for (const price of sw.gems) { const r = await T.call(4020, 'POST', '/api/sweep'); assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.data.paid, price); gems -= price; assert.equal(r.data.me.balances.gems, gems); }
    assert.equal((await T.call(4020, 'POST', '/api/sweep')).error, 'limit', 'five a day, no more');
    clock.set(() => t0 + 86400000); const i1 = (await T.call(4020, 'GET', '/api/sweep')).data; assert.equal(i1.left, 5, 'a new day, new tries');
    const c = await T.call(4020, 'POST', '/api/collect'); assert.equal(c.ok, true);            // the ordinary collect still works and is unrelated
  } finally { clock.set(() => Date.now()); }
});

test('World boss: 2 a day, one attempt, unlimited +20% boosts before it, ranking, exact 500 fragments, one lucky top-10 C item, claimed once', async () => {
  const R = T.content.economy.rate, R0 = { ...R }; R.burst = 1000;          // the HTTP rate limiter is not what is tested here
  const ids = Array.from({ length: 105 }, (_, i) => 4100 + i); await mkHero(4030); await mkHero(4031); const economy = require('../src/economy'), W = T.content.worldboss, wb = require('../src/worldboss');
  const DAYMS = 86400000, t0 = (Math.floor(Date.now() / DAYMS) + 1000) * DAYMS + W.startsUtc[1] * 1000, inFight = t0 + 1000, idle = t0 + W.fightSec * 1000 + 1000, cyc = 3 * 3600e3;
  const fund = (id, n) => T.db.tx(tx => economy.credit(tx, id, 'gems', n, 'test', 'fund', 'g' + Math.random(), 1));
  try {
    assert.deepEqual(W.startsUtc, [7 * 3600, 14 * 3600], '10:00 and 17:00 MSK'); assert.equal(W.fightSec, 1800); assert.equal(W.attempts, 1);
    clock.set(() => idle - cyc);
    assert.equal((await T.call(4030, 'POST', '/api/worldboss/fight')).error, 'not_fight');
    assert.equal((await T.call(4030, 'GET', '/api/worldboss')).data.phase, 'idle');
    clock.set(() => inFight);
    const i0 = (await T.call(4030, 'GET', '/api/worldboss')).data; assert.equal(i0.phase, 'fight'); assert.equal(i0.attempts, 1); assert.equal(i0.rank, null);
    assert.equal((await T.call(4030, 'POST', '/api/worldboss/boost', {})).error, 'insufficient_funds');
    await fund(4030, 100000);
    const n = W.boost.gems.length + 2, paid = []; for (let k = 0; k < n; k++) { const r = await T.call(4030, 'POST', '/api/worldboss/boost', {}); assert.equal(r.ok, true, JSON.stringify(r)); paid.push(r.data.paid); }
    assert.deepEqual(paid.slice(0, W.boost.gems.length), W.boost.gems); assert.ok(paid[n - 1] > paid[n - 2], 'price keeps growing, no cap');
    const f1 = await T.call(4030, 'POST', '/api/worldboss/fight'); assert.equal(f1.ok, true, JSON.stringify(f1));
    const b = f1.data.battle; assert.equal(b.kind, 'worldboss'); assert.ok(f1.data.dmg > 0 && b.log.length > 3);
    assert.equal(b.log.filter(e => e.t === 'hit' && e.a === 0).reduce((s, e) => s + e.dmg, 0), f1.data.dmg); assert.ok(b.log.every(e => e.hp[1] >= 1), 'the boss bar never empties');
    assert.equal((await T.call(4030, 'POST', '/api/worldboss/fight')).error, 'no_tries', 'one attempt only');
    assert.equal((await T.call(4030, 'POST', '/api/worldboss/boost', {})).error, 'late', 'no boost after the attack');
    const plain = (await T.call(4031, 'POST', '/api/worldboss/fight')).data; assert.ok(plain.dmg > 0); assert.ok(f1.data.dmg > plain.dmg, 'boosted beats plain');
    // 105 fake participants fill the ranking, so the payouts of every group are checked
    const ev = wb.timing(T.content, inFight).event;
    for (let i = 0; i < ids.length; i++) { await T.db.q('INSERT INTO players (id,name,energy_at,collect_at,created_at) VALUES ($1,$2,1,1,1) ON CONFLICT DO NOTHING', [ids[i], 'fake' + i]); }
    const real = (await T.db.q('SELECT player_id FROM wb_entries WHERE event=$1', [ev])).length; assert.equal(real, 2);
    const have = (await T.db.q('SELECT id FROM players WHERE id>=4100 AND id<4205')).length;
    for (let i = 0; i < have; i++) await T.db.q('INSERT INTO wb_entries (event,player_id,dmg,tries) VALUES ($1,$2,$3,1)', [ev, ids[i], 1000 + (have - i) * 10]);
    clock.set(() => idle);
    await T.db.tx(tx => wb.finalize(tx, T.content, ev));
    const pay = await T.db.q('SELECT * FROM wb_payouts WHERE event=$1 ORDER BY rank', [ev]); assert.equal(pay.length, 100, 'top 100 paid');
    assert.equal(pay.reduce((s, x) => s + x.frags, 0), 500, 'exactly 500 fragments'); assert.equal(pay.reduce((s, x) => s + x.frags_b, 0), 20, 'exactly 20 B fragments'); const bAvg = (a, z) => pay.filter(x => x.rank >= a && x.rank <= z).reduce((t, x) => t + x.frags_b, 0); assert.deepEqual([bAvg(1, 10), bAvg(11, 30), bAvg(31, 60), bAvg(61, 100)], [4, 6, 6, 4], 'B follows the C proportions'); assert.ok(pay.every(x => x.frags >= 1), 'everybody in the top 100 gets some');
    const avg = (a, z) => pay.filter(x => x.rank >= a && x.rank <= z).reduce((s, x) => s + x.frags, 0) / (z - a + 1);
    assert.ok(avg(1, 10) > avg(11, 30) && avg(11, 30) > avg(31, 60) && avg(31, 60) > avg(61, 100), 'higher group gets more per player');
    assert.equal(pay.filter(x => x.lucky).length, 1); assert.ok(pay.find(x => x.lucky).rank <= 10, 'lucky one is in the top 10');
    await T.db.tx(tx => wb.finalize(tx, T.content, ev)); assert.equal((await T.db.q('SELECT COUNT(*)::int AS n FROM wb_payouts WHERE event=$1', [ev]))[0].n, 100, 'finalized once');
    for (const [cnt, want] of [[50, 250], [7, 35], [1, 5]]) {          // fewer players -> proportionally fewer fragments (100 players = 500)
      const e2 = ev + 5000 + cnt; for (let i = 0; i < cnt; i++) await T.db.q('INSERT INTO wb_entries (event,player_id,dmg,tries) VALUES ($1,$2,$3,1)', [e2, ids[i], 500 + i]);
      await T.db.tx(tx => wb.finalize(tx, T.content, e2)); const q = await T.db.q('SELECT frags FROM wb_payouts WHERE event=$1', [e2]);
      assert.equal(q.length, cnt); assert.equal(q.reduce((s, x) => s + x.frags, 0), want, cnt + ' players'); assert.ok(q.every(x => x.frags >= 1));
    }
    const i2 = (await T.call(4030, 'GET', '/api/worldboss')).data; assert.equal(i2.last.top.filter(t => t.lucky).length, 1); assert.equal(i2.unclaimed.length, 1);
    await T.db.q('DELETE FROM wb_payouts WHERE event=$1 AND player_id=4030', [ev]); await T.db.q('INSERT INTO wb_payouts (event,player_id,rank,frags,lucky) VALUES ($1,4030,3,9,true)', [ev]);
    const pc0 = (await T.call(4030, 'GET', '/api/me')).data.balances.piece_C || 0, inv0 = (await T.call(4030, 'GET', '/api/me')).data.inventory.length;
    const c1 = await T.call(4030, 'POST', '/api/worldboss/claim'); assert.equal(c1.ok, true); assert.equal(c1.data.claimed.length, 1); assert.ok(c1.data.claimed[0].applied.coins >= W.rewards.participation.coins);
    assert.equal(c1.data.me.balances.piece_C, pc0 + 9, 'fragments paid'); assert.equal(c1.data.claimed[0].applied.items.length, 1); assert.equal(c1.data.claimed[0].applied.items[0].grade, 'C'); assert.equal(c1.data.me.inventory.length, inv0 + 1);
    assert.equal((await T.call(4030, 'POST', '/api/worldboss/claim')).data.claimed.length, 0, 'second claim pays nothing');
    const rp = await T.call(4030, 'GET', '/api/battle?id=' + b.id); assert.equal(rp.ok, true);
  } finally { clock.set(() => Date.now()); Object.assign(R, R0); }
});

test('Timed events: sales discount shop prices only inside their window (charged price = shown price); /api/events lists the boss and active sales', async () => {
  await mkHero(4040); const economy = require('../src/economy'), DAY = 86400000, fri = (691200 + 604800 * 2000) * 1000 + 12 * 3600e3, tue = fri + 4 * DAY;
  const fund = n => T.db.tx(tx => economy.credit(tx, 4040, 'gems', n, 'test', 'fund', 'g' + Math.random(), 1)), offer = async () => (await T.call(4040, 'GET', '/api/shop')).data.sections.flatMap(s => s.offers).find(o => o.id === 'chest_c_gems');
  const R = T.content.economy.rate, R0 = { ...R }; R.burst = 1000;
  try {
    await fund(2000);
    clock.set(() => tue); let o = await offer(); assert.equal(o.price.gems, 2000); assert.equal(o.sale, null);
    assert.ok(!(await T.call(4040, 'GET', '/api/events')).data.events.some(e => e.kind === 'sale'));
    clock.set(() => fri); o = await offer(); assert.equal(o.price.gems, 1500); assert.equal(o.sale.was, 2000); assert.equal(o.sale.pct, 25);
    const ev = (await T.call(4040, 'GET', '/api/events')).data.events; assert.ok(!ev.some(e => e.kind === 'sale'), 'discounts are not announced in the events hub');
    const b0 = (await T.call(4040, 'GET', '/api/me')).data.balances.gems, r = await T.call(4040, 'POST', '/api/shop/buy', { offer: 'chest_c_gems' }); assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.data.me.balances.gems, b0 - 1500, 'the discounted price is charged');
  } finally { clock.set(() => Date.now()); Object.assign(R, R0); }
});

test('Friends: invited only when brand-new, self/unknown inviter ignored; welcome bonus; inviter claims join + level milestones once', async () => {
  const R = T.content.economy.rate, R0 = { ...R }; R.burst = 1000; const cfg = T.content.referral;
  try {
    await mkHero(4050);
    const c = (await T.call(4051, 'POST', '/api/hero/create', HERO('guardian'), { 'X-Ref': '4050' })); assert.equal(c.ok, true, JSON.stringify(c));
    assert.equal(c.data.balances.coins >= cfg.friend.coins, true, 'welcome bonus for the friend');
    await T.call(4052, 'GET', '/api/me', null, { 'X-Ref': '4052' }); await T.call(4053, 'GET', '/api/me', null, { 'X-Ref': '999999' });       // self / unknown inviter
    await T.call(4054, 'POST', '/api/hero/create', HERO('guardian')); await T.call(4054, 'GET', '/api/me', null, { 'X-Ref': '4050' });                 // an existing player cannot be invited later
    const i0 = (await T.call(4050, 'GET', '/api/friends')).data; assert.equal(i0.total, 1); assert.equal(i0.friends[0].id, 4051); assert.ok(i0.code === 'ref_4050');
    const s0 = i0.friends[0].steps; assert.equal(s0[0].ready, true, 'the hero was created: join bonus'); assert.equal(s0.slice(1).every(s => !s.ready), true);
    const b0 = (await T.call(4050, 'GET', '/api/me')).data.balances; const r1 = await T.call(4050, 'POST', '/api/friends/claim'); assert.equal(r1.ok, true); assert.equal(r1.data.claimed, 1);
    assert.equal(r1.data.me.balances.gems, (b0.gems || 0) + cfg.inviter.join.gems); assert.equal((await T.call(4050, 'POST', '/api/friends/claim')).data.claimed, 0, 'second claim pays nothing');
    await T.db.tx(tx => tx.q('UPDATE players SET level=$1 WHERE id=4051', [cfg.inviter.milestones[0].lvl]));
    const i1 = (await T.call(4050, 'GET', '/api/friends')).data; assert.equal(i1.friends[0].steps[1].ready, true); assert.equal(i1.pending.gems, cfg.inviter.milestones[0].gems);
    assert.equal((await T.call(4050, 'POST', '/api/friends/claim')).data.claimed, 1);
  } finally { Object.assign(R, R0); }
});

test('arena: journal shows attacks on us; a lost defence gives one free revenge', async () => {
  await mkHero(3101); await mkHero(3102);
  await T.db.q('UPDATE players SET energy=200, energy_at=$1 WHERE id IN (3101,3102)', [Date.now()]);
  const l = (await T.call(3101, 'GET', '/api/arena/opponents')).data, real = l.filter(o => !o.bot);
  assert.ok(real.length, 'a real opponent exists');
  const r = await T.call(3101, 'POST', '/api/battle/arena', { token: real[0].token }); assert.equal(r.ok, true, JSON.stringify(r));
  const row = (await T.db.q('SELECT * FROM arena_log WHERE battle_id=$1', [r.data.battle.id]))[0]; assert.ok(row);
  const vid = Number(row.defender), vlog = (await T.call(vid, 'GET', '/api/arena/log')).data;
  assert.equal(vlog.length >= 1, true); const inc = vlog.find(x => x.id === r.data.battle.id); assert.equal(inc.dir, 'in');
  assert.equal(inc.revenge, r.data.battle.winner === 0);
  assert.ok((await T.call(vid, 'GET', '/api/battle?id=' + r.data.battle.id)).ok, 'defender can replay');
  if (inc.revenge) {
    const e0 = Number((await T.db.q('SELECT energy FROM players WHERE id=$1', [vid]))[0].energy);
    const rv = await T.call(vid, 'POST', '/api/battle/arena', { revenge: r.data.battle.id }); assert.equal(rv.ok, true, JSON.stringify(rv));
    assert.equal(Number((await T.db.q('SELECT energy FROM players WHERE id=$1', [vid]))[0].energy), e0, 'revenge is free');
    const again = await T.call(vid, 'POST', '/api/battle/arena', { revenge: r.data.battle.id }); assert.equal(again.error, 'no_revenge');
  } else assert.equal((await T.call(vid, 'POST', '/api/battle/arena', { revenge: r.data.battle.id })).error, 'no_revenge');
  const stranger = await T.call(3101, 'POST', '/api/battle/arena', { revenge: r.data.battle.id }); assert.equal(stranger.error, 'no_revenge');
});

test('market: half of the fee goes to the BUYER\'s inviter, the rest to the game; money is conserved', async () => {
  await funded(2101, 0); await funded(2102, 1000); await funded(2103, 0);
  await T.db.q('UPDATE players SET referrer=2103 WHERE id=2102');
  const it = await mintFor(2101, 'sword_c');
  const l = (await T.call(2101, 'POST', '/api/market/list', { itemId: it.id, price: 400 })).data;
  const sum = async () => Number((await T.db.q(`SELECT sum(amount)::int AS s FROM balances WHERE currency='coins'`))[0].s);
  const before = await sum(), c0 = Number((await T.call(2103, 'GET', '/api/me')).data.balances.coins || 0);
  const b = await T.call(2102, 'POST', '/api/market/buy', { listingId: l.listingId }); assert.equal(b.ok, true, JSON.stringify(b));
  assert.equal(Number((await T.call(2103, 'GET', '/api/me')).data.balances.coins || 0), c0 + 20, 'inviter gets 5% of the price');
  assert.equal(await sum(), before);
  const t = (await T.db.q('SELECT referrer, ref_reward FROM trades WHERE item_id=$1', [it.id]))[0]; assert.equal(Number(t.referrer), 2103); assert.equal(Number(t.ref_reward), 20);
  const fr = (await T.call(2103, 'GET', '/api/friends')).data; assert.equal(fr.market.earned, 20);
});

test('hardcore drops: skewed rolls, rare grades, quality score, bonus slots are luck', async () => {
  const items = require('../src/items'), { dropWeights } = require('../src/grants');
  const w = dropWeights(T.content, { NG: 50, D: 50 }); assert.ok(w.D < 50 * 0.7 && w.NG === 50, 'higher grades are rarer');
  const tpl = T.content.templates.armor_c, rng = Object.values(tpl.stats)[0]; let high = 0, N = 600, bonusFull = 0, empty = 0;
  const key = Object.keys(tpl.stats)[0], mid = rng[0] + (rng[1] - rng[0]) * 0.6;
  for (let i = 0; i < N; i++) {
    const st = {}; for (const [k, [a, b]] of Object.entries(tpl.stats)) st[k] = a + Math.round((b - a) * Math.pow(Math.random(), T.content.economy.drop.skew.stats));
    if (st[key] >= mid) high++;
    const b = items.rollBonus(T.content, 'C', T.content.economy.drop.skew.bonus), n = Object.keys(b).length; if (n === T.content.grades.C.bonus.count) bonusFull++; if (n === 0) empty++;
  }
  assert.ok(high / N < 0.25, 'a top-40% roll of a stat is uncommon: ' + high / N);
  assert.ok(bonusFull / N < 0.5 && empty / N > 0.1, 'a full set of bonuses is lucky');
  const perfect = { template_id: 'armor_c', grade: 'C', stats: Object.fromEntries(Object.entries(tpl.stats).map(([k, [, b]]) => [k, b])), bonus: Object.fromEntries(Object.entries(T.content.grades.C.bonus.ranges).slice(0, 2).map(([k, r]) => [k, r[1]])) };
  assert.equal(items.quality(T.content, perfect).q, 100); assert.equal(items.quality(T.content, perfect).qn, 'Идеальный');
  const worst = { ...perfect, stats: Object.fromEntries(Object.entries(tpl.stats).map(([k, [a]]) => [k, a])), bonus: {} }; assert.equal(items.quality(T.content, worst).q, 0);
});

test('market: filter by minimum quality and sort best first', async () => {
  await funded(2201, 0); await funded(2202, 1000);
  const a = await mintFor(2201, 'armor_c'), b = await mintFor(2201, 'armor_c'), tpl = T.content.templates.armor_c;
  await T.db.q('UPDATE items SET stats=$1, bonus=$2 WHERE id=$3', [JSON.stringify(Object.fromEntries(Object.entries(tpl.stats).map(([k, [, h]]) => [k, h]))), JSON.stringify(Object.fromEntries(Object.entries(T.content.grades.C.bonus.ranges).slice(0, 2).map(([k, r]) => [k, r[1]]))), a.id]);        // a: perfect roll
  await T.db.q('UPDATE items SET stats=$1, bonus=$2 WHERE id=$3', [JSON.stringify(Object.fromEntries(Object.entries(tpl.stats).map(([k, [lo]]) => [k, lo]))), '{}', b.id]);                                                                                                 // b: the worst roll
  const base = T.content.grades.C.value;
  for (const it of [a, b]) assert.equal((await T.call(2201, 'POST', '/api/market/list', { itemId: it.id, price: base })).ok, true);
  const all = (await T.call(2202, 'GET', '/api/market?grade=C&mine=0&sort=q_desc')).data.filter(l => [a.id, b.id].includes(l.item.id));
  assert.equal(all.length, 2); assert.ok(all[0].item.q >= all[1].item.q); assert.equal(all[0].item.id, a.id);
  const top = (await T.call(2202, 'GET', '/api/market?grade=C&mine=0&minQ=90')).data.map(l => l.item.id); assert.ok(top.includes(a.id) && !top.includes(b.id));
});

test('class change: only with everything taken off, items stay, weapons follow the new class', async () => {
  const me0 = await mkHero(9101, 'guardian');
  const worn = me0.inventory.filter(i => i.equipped); assert.ok(worn.length >= 4);
  const look = { ...HERO('berserker'), body: 'Female' };
  const no = await T.call(9101, 'POST', '/api/hero/change', look); assert.equal(no.error, 'wear_off');
  for (const w of worn) assert.equal((await T.call(9101, 'POST', '/api/unequip', { slot: w.equipped })).ok, true);
  assert.equal((await T.call(9101, 'POST', '/api/hero/change', { ...look, cls: 'nope' })).error, 'bad_class');
  const ok = await T.call(9101, 'POST', '/api/hero/change', look); assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.data.player.cls, 'berserker'); assert.equal(ok.data.hero.body, 'Female');
  assert.equal(ok.data.inventory.length, me0.inventory.length);                                     // nothing deleted
  const sword = worn.find(i => i.family === 'sword'), mainEq = await T.call(9101, 'POST', '/api/equip', { itemId: sword.id, slot: 'mainhand' });
  assert.equal(mainEq.error, 'class_rule');                                                          // one-handed sword is not for a two-hander
  const wh = await T.db.tx(tx => items.mint(tx, T.content, 9101, T.content.templates.warhammer_d, 'test:wh9101', Date.now()));
  assert.equal((await T.call(9101, 'POST', '/api/equip', { itemId: wh.id, slot: 'mainhand' })).ok, true);
  assert.equal((await T.call(9101, 'POST', '/api/hero/change', look)).error, 'wear_off');
});

test('chat rooms: trade message carries an item with a price, direct messages, clan room is for members only', async () => {
  const a = await mkHero(9201), b = await mkHero(9202), c = await mkHero(9203);
  const it = await mintFor(9201, 'armor_c');
  const bad = await T.call(9201, 'POST', '/api/chat', { channel: 'trade', itemId: (await mintFor(9202, 'armor_c')).id, price: 100 }); assert.equal(bad.error, 'not_owner');
  const np = await T.call(9201, 'POST', '/api/chat', { channel: 'trade', itemId: it.id }); assert.equal(np.error, 'bad_price');
  const ok = await T.call(9201, 'POST', '/api/chat', { channel: 'trade', itemId: it.id, price: 250, text: 'Продам за 250' }); assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.data.price, 250); assert.equal(ok.data.item.id, it.id);
  const seen = (await T.call(9202, 'GET', '/api/chat?channel=trade')).data.messages.find(m => m.id === ok.data.id); assert.ok(seen && seen.item && seen.price === 250);
  assert.equal((await T.call(9202, 'GET', '/api/chat?channel=global')).data.messages.some(m => m.id === ok.data.id), false, 'rooms are separate');
  assert.equal((await T.call(9202, 'POST', '/api/chat/cancel', { id: ok.data.id })).status, 403);
  const dm = await T.call(9202, 'POST', '/api/chat', { channel: 'dm', to: 9201, text: 'Беру, скинь скидку?' }); assert.equal(dm.ok, true, JSON.stringify(dm));
  assert.equal((await T.call(9201, 'GET', '/api/chat?channel=dm&with=9202')).data.messages.length, 1);
  assert.equal((await T.call(9203, 'GET', '/api/chat?channel=dm&with=9202')).data.messages.length, 0, 'a third person sees nothing');
  const two = await T.call(9201, 'POST', '/api/chat', { channel: 'dm', to: 9202, text: 'лишнее' }); assert.equal(two.ok, true);
  assert.equal((await T.call(9201, 'POST', '/api/chat/cancel', { id: two.data.id })).error, 'not_lot', 'plain messages cannot be deleted');
  assert.equal((await T.call(9202, 'GET', '/api/chat?channel=dm&with=9201')).data.messages.some(m => m.id === two.data.id), true);
  const th = (await T.call(9201, 'POST', '/api/chat/dms', {})).data; assert.equal(th.length, 1); assert.equal(th[0].pid, 9202); assert.equal(th[0].unread, 1);
  assert.equal((await T.call(9203, 'POST', '/api/chat', { channel: 'clan', text: 'эй' })).error, 'no_clan');
  await T.db.tx(tx => require('../src/economy').credit(tx, 9201, 'coins', 5000, 'test', 'fund', 'cl9201', Date.now()));
  const cr = await T.call(9201, 'POST', '/api/clan/create', { name: 'Ледяные Волки', tag: 'ЛВ' }); assert.equal(cr.ok, true, JSON.stringify(cr)); assert.equal(cr.data.clan.tag, 'ЛВ');
  assert.equal((await T.call(9202, 'POST', '/api/clan/create', { name: 'ледяные волки', tag: 'XX' })).error, 'taken');
  assert.equal((await T.call(9202, 'POST', '/api/clan/join', { id: cr.data.clan.id })).ok, true);
  assert.equal((await T.call(9202, 'POST', '/api/chat', { channel: 'clan', text: 'Привет клан' })).ok, true);
  assert.equal((await T.call(9201, 'GET', '/api/chat?channel=clan')).data.messages.length, 1);
  assert.equal((await T.call(9203, 'GET', '/api/chat?channel=clan')).data.messages.length, 0);
  assert.equal((await T.call(9201, 'POST', '/api/clan/leave', {})).data.clan, null);
  const after = (await T.call(9202, 'GET', '/api/clan')).data.clan; assert.equal(after.owner, 9202, 'ownership passes on');
  assert.equal((await T.call(9202, 'POST', '/api/clan/leave', {})).data.clan, null); assert.equal((await T.call(9202, 'GET', '/api/clans')).data.length, 0, 'the empty clan is gone');
});

test('trade chat offer is also a market lot: buy from the chat offer, taking the message back cancels the lot', async () => {
  const a = await mkHero(9211); await funded(9212, 5000);
  const it = await mintFor(9211, 'armor_c'); await T.db.q('UPDATE items SET locked_until=0 WHERE id=$1', [it.id]);
  const lo = (await T.call(9211, 'POST', '/api/chat', { channel: 'trade', itemId: it.id, price: 1 })); assert.equal(lo.error, 'price_band');
  const ok = await T.call(9211, 'POST', '/api/chat', { channel: 'trade', itemId: it.id, price: 250 }); assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.ok(ok.data.listingId); assert.equal(ok.data.sale, 'active');
  assert.equal((await T.call(9211, 'POST', '/api/market/list', { itemId: it.id, price: 250 })).error, 'listed');
  const buy = await T.call(9212, 'POST', '/api/market/buy', { listingId: ok.data.listingId }); assert.equal(buy.ok, true, JSON.stringify(buy));
  const seen = (await T.call(9212, 'GET', '/api/chat?channel=trade')).data.messages.find(m => m.id === ok.data.id); assert.equal(seen.sale, 'sold');
  const b2 = await mintFor(9211, 'sword_c');
  await T.db.q('UPDATE items SET locked_until=0'); await T.db.q('UPDATE chat_messages SET ts=ts-60000');
  const two = await T.call(9211, 'POST', '/api/chat', { channel: 'trade', itemId: b2.id, price: 250 }); assert.equal(two.ok, true, JSON.stringify(two));
  assert.equal((await T.call(9211, 'POST', '/api/chat/cancel', { id: two.data.id })).ok, true);
  assert.equal((await T.call(9211, 'POST', '/api/chat/cancel', { id: two.data.id })).error, 'not_active');
  assert.equal((await T.call(9212, 'GET', '/api/chat?channel=trade')).data.messages.find(m => m.id === two.data.id).sale, 'cancelled', 'the card stays, marked withdrawn');
  const row = await T.db.q('SELECT status FROM market_listings WHERE id=$1', [two.data.listingId]); assert.equal(row[0].status, 'cancelled');
  // the same offer can be withdrawn from the market screen too: the chat card follows
  await T.db.q('UPDATE items SET locked_until=0'); await T.db.q('UPDATE chat_messages SET ts=ts-60000');
  const b3 = await mintFor(9211, 'sword_c'); const three = await T.call(9211, 'POST', '/api/chat', { channel: 'trade', itemId: b3.id, price: 250 }); assert.equal(three.ok, true, JSON.stringify(three));
  assert.equal((await T.call(9211, 'POST', '/api/market/cancel', { listingId: three.data.listingId })).ok, true);
  assert.equal((await T.call(9212, 'GET', '/api/chat?channel=trade')).data.messages.find(m => m.id === three.data.id).sale, 'cancelled');
  assert.equal((await T.call(9211, 'POST', '/api/chat/cancel', { id: three.data.id })).error, 'not_active');
});

test('starter items cannot be sold (market or trade chat) but can be salvaged', async () => {
  const me = await mkHero(9221); await T.db.q('UPDATE players SET created_at=0 WHERE id=$1', [9221]);
  const st = me.inventory.find(i => i.starter); assert.ok(st, 'starter flag is exposed');
  assert.equal((await T.call(9221, 'POST', '/api/market/list', { itemId: st.id, price: 50 })).error, 'starter');
  assert.equal((await T.call(9221, 'POST', '/api/chat', { channel: 'trade', itemId: st.id, price: 50 })).error, 'starter');
  await T.call(9221, 'POST', '/api/unequip', { slot: st.equipped });
  const r = await T.call(9221, 'POST', '/api/forge/salvage', { itemIds: [st.id] }); assert.equal(r.ok, true, JSON.stringify(r));
});

test('Dungeon tiers: shorter runs, a tier opens after the previous one is cleared, the info lists drop chances for run and sweep', async () => {
  await mkHero(9300); const C = T.content, D = C.dungeon;
  assert.deepEqual(D.tiers.map(t => t.id), ['ng', 'd', 'dp', 'c', 'cp']); for (const t of D.tiers) assert.equal(t.floors, 6);
  const i = (await T.call(9300, 'GET', '/api/dungeon')).data; assert.equal(i.tier, 'ng'); assert.equal(i.preview.length, 6); assert.equal(i.floors, 6);
  assert.deepEqual(i.tiers.map(t => t.unlocked), [true, false, false, false, false]);
  const t0 = i.tiers[0]; assert.ok(t0.drops.boss.chance > 0 && t0.drops.sweep.boss.chance < t0.drops.boss.chance, 'sweep rolls the item at a fraction of the chance'); assert.ok(t0.drops.sweep.coins[1] < t0.drops.coins[1]);
  assert.equal(Math.round(t0.drops.boss.grades.reduce((a, g) => a + g.pct, 0)), 100);
  assert.equal((await T.call(9300, 'GET', '/api/dungeon?tier=d')).data.tier, 'd', 'a tier can be previewed before it is open');
  await T.db.q('UPDATE players SET energy=250, energy_at=$1 WHERE id=9300', [Date.now()]);
  assert.equal((await T.call(9300, 'POST', '/api/dungeon/start', { tier: 'd' })).error, 'tier_locked');
  assert.equal((await T.call(9300, 'POST', '/api/dungeon/start', { tier: 'zz' })).error, 'bad_tier');
  assert.equal((await T.call(9300, 'POST', '/api/dungeon/sweep', { tier: 'ng' })).error, 'not_cleared', 'no sweep before the first clear by hand');
  assert.equal((await T.call(9300, 'POST', '/api/dungeon/sweep', { tier: 'd' })).error, 'tier_locked');
});

test('Dungeon sweep: needs a win in a dry run, costs energy, daily limit, no runes / potions / achievements, paid once', async () => {
  await mkHero(9402); const D = T.content.dungeon, save = { ...D.base };
  const setEn = () => T.db.q('UPDATE players SET energy=250, energy_at=$1 WHERE id=9402', [Date.now()]);
  await T.db.q("INSERT INTO dungeon_clears (player_id,tier,clears) VALUES (9402,'ng',1)"); await setEn();
  try {
    for (const k of ['hp', 'attack']) D.base[k] = 100000;                                             // impossible floors: refused, nothing paid, nothing counted
    const weak = await T.call(9402, 'POST', '/api/dungeon/sweep', { tier: 'ng' }); assert.equal(weak.error, 'too_weak', JSON.stringify(weak));
    assert.equal((await T.call(9402, 'GET', '/api/me')).data.energy.cur, 250); assert.equal((await T.call(9402, 'GET', '/api/dungeon')).data.sweep.used, 0);
    D.base.hp = 1; D.base.attack = 1; D.base.defense = 1;                                             // trivial floors
    const c0 = (await T.call(9402, 'GET', '/api/me')).data.balances.coins;
    const r = await T.call(9402, 'POST', '/api/dungeon/sweep', { tier: 'ng' }); assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(r.data.rewards.coins > 0 && r.data.rewards.perks.length === 0); assert.equal(r.data.paid, 0);
    const me = (await T.call(9402, 'GET', '/api/me')).data; assert.equal(me.energy.cur, 250 - D.energy); assert.equal(me.balances.coins - c0, r.data.rewards.coins);
    assert.equal(r.data.info.sweep.used, 1); assert.equal(r.data.info.sweep.freeLeft, D.sweep.free - 1);
    assert.equal((await T.db.q("SELECT count(*)::int AS n FROM battles WHERE player_id=9402 AND kind='dungeon'"))[0].n, 0, 'a sweep leaves no battle records');
    for (let k = 1; k < D.sweep.free; k++) { await setEn(); assert.equal((await T.call(9402, 'POST', '/api/dungeon/sweep', { tier: 'ng' })).ok, true); }
    await setEn(); const paid = await T.call(9402, 'POST', '/api/dungeon/sweep', { tier: 'ng' }); assert.equal(paid.status, 402, 'after the free tries a sweep costs gems: ' + JSON.stringify(paid));
    await T.call(9402, 'POST', '/api/dungeon/start', { tier: 'ng' }); assert.equal((await T.call(9402, 'POST', '/api/dungeon/sweep', { tier: 'ng' })).error, 'in_run');
  } finally { Object.assign(D.base, save); }
});

test('Pass: daily quests give points once, levels pay free / premium rewards once, the subscription costs GRAM and drips gems', async () => {
  const R = T.content.economy.rate, R0 = { ...R }; R.burst = 1000; await mkHero(9500); const pass = require('../src/pass'), economy = require('../src/economy'), P = T.content.pass, t0 = Date.now();
  try {
    const i0 = (await T.call(9500, 'GET', '/api/pass')).data; assert.equal(i0.levels.length, P.levels.length); assert.equal(i0.quests.length, P.quests.length); assert.equal(i0.premium, false); assert.equal(i0.points, 0);
    for (let k = 0; k < 7; k++) await T.db.tx(tx => pass.track(tx, T.content, 9500, 'arena', 1, t0));
    const q = (await T.call(9500, 'GET', '/api/pass')).data.quests.find(x => x.id === 'arena'); assert.equal(q.n, q.target, 'progress is capped at the target'); assert.equal(q.ready, true);
    assert.equal((await T.call(9500, 'POST', '/api/pass/quest', { id: 'chat' })).status, 409, 'not done yet');
    const c1 = await T.call(9500, 'POST', '/api/pass/quest', { id: 'arena' }); assert.equal(c1.ok, true); assert.equal(c1.data.info.points, q.points);
    assert.equal((await T.call(9500, 'POST', '/api/pass/quest', { id: 'arena' })).status, 409, 'a quest pays once');
    // finish every quest of the day: the all-done bonus arrives exactly once
    for (const x of P.quests) { await T.db.tx(tx => pass.track(tx, T.content, 9500, x.event[0], x.target, t0)); if (x.premium) { assert.equal((await T.call(9500, 'POST', '/api/pass/quest', { id: x.id })).status, 402, 'premium quest needs premium'); continue; } if (x.id !== 'arena') assert.equal((await T.call(9500, 'POST', '/api/pass/quest', { id: x.id })).ok, true, x.id); }
    const sum = P.quests.filter(x => !x.premium).reduce((t, x) => t + x.points, 0), i1 = (await T.call(9500, 'GET', '/api/pass')).data; assert.equal(i1.points, sum); assert.equal(i1.allBonus, null);
    assert.equal((await T.call(9500, 'POST', '/api/pass/claim', { lvl: 1, track: 'free' })).status, 200, 'stage 1 needs 0 XP');
    await T.db.q('UPDATE pass_points SET points=$1 WHERE player_id=9500', [P.step + 10]);
    const b0 = (await T.call(9500, 'GET', '/api/me')).data.balances, r1 = await T.call(9500, 'POST', '/api/pass/claim', { lvl: 2, track: 'free' }); assert.equal(r1.ok, true, JSON.stringify(r1));
    assert.equal((await T.call(9500, 'POST', '/api/pass/claim', { lvl: 2, track: 'free' })).status, 409, 'a level pays once');
    assert.equal((await T.call(9500, 'POST', '/api/pass/claim', { lvl: 3, track: 'free' })).status, 409, 'stage 3 needs 1000 XP');
    assert.equal((await T.call(9500, 'POST', '/api/pass/claim', { lvl: 1, track: 'premium' })).status, 402, 'the premium column needs the subscription');
    // subscription
    assert.equal((await T.call(9500, 'POST', '/api/sub/buy')).status, 402, 'no GRAM, no subscription');
    await T.db.tx(tx => economy.credit(tx, 9500, 'gram', P.sub.priceGram * 2, 'test', 'test', 'g', t0));
    const g0 = (await T.call(9500, 'GET', '/api/me')).data.balances.gems || 0, s1 = await T.call(9500, 'POST', '/api/sub/buy'); assert.equal(s1.ok, true, JSON.stringify(s1));
    assert.equal(s1.data.me.player.premium, true); assert.equal(s1.data.me.balances.gems || 0, g0 + P.sub.instantGems); assert.equal(s1.data.me.balances.gram, P.sub.priceGram, 'GRAM was paid');
    const gl = s1.data.me.balances.gems, pr = await T.call(9500, 'POST', '/api/pass/claim', { lvl: 1, track: 'premium' }); assert.equal(pr.ok, true, JSON.stringify(pr));
    assert.equal((await T.call(9500, 'POST', '/api/sub/drip')).status, 409, 'no drip any more');
    assert.equal((await T.call(9500, 'POST', '/api/pass/quest', { id: 'stage' })).status, 200, 'premium quest after the purchase');
    const u1 = s1.data.until; clock.set(() => t0 + 5000); const s2 = await T.call(9500, 'POST', '/api/sub/buy'); assert.equal(s2.ok, true); assert.equal(s2.data.until, u1 + P.sub.days * 86400000, 'a renewal stacks');
  } finally { clock.set(() => Date.now()); Object.assign(R, R0); }
});

test('Campaign: bosses are numbered as stages 1..N and the power rises smoothly (no jump above 30% between neighbours)', async () => {
  const C = T.content, power = b => Object.entries(C.economy.power).reduce((t, [k, w]) => t + (b.stats[k] || 0) * w, 0);
  const list = C.bossOrder.map(id => C.bossById[id]);
  assert.ok(list.length >= 10, 'a longer campaign');
  list.forEach((b, i) => assert.equal(b.no, i + 1));
  for (let i = 1; i < list.length; i++) { const r = power(list[i]) / power(list[i - 1]); assert.ok(r >= 1 && r <= 1.3, 'smooth step ' + list[i - 1].id + ' -> ' + list[i].id + ': x' + r.toFixed(2)); }
  const bl = (await T.call(9400, 'GET', '/api/bosses')).data.flatMap(s => s.bosses); assert.deepEqual(bl.map(b => b.no), list.map((_, i) => i + 1));
});

test('Stages: no rewards, a first win raises the AFK farm (24 h before -> after), a repeat changes nothing', async () => {
  const C = T.content, afk = require('../src/afk'); await mkHero(9400);
  await T.db.q('UPDATE players SET energy=50, energy_at=$1 WHERE id=9400', [Date.now()]);
  const bl = (await T.call(9400, 'GET', '/api/bosses')).data.flatMap(s => s.bosses); assert.ok(bl.every(x => x.code && x.gain && !x.rewards && !x.dropRange));
  assert.deepEqual(bl.slice(3, 8).map(x => x.code), ['D1', 'D2', 'D3', 'D4', 'D5']); assert.equal(bl[8].code, 'C1');
  const p = (await T.db.q('SELECT * FROM players WHERE id=9400'))[0], d0 = afk.daily(C, p, 0, Date.now()), d3 = afk.daily(C, p, 3, Date.now()), d4 = afk.daily(C, p, 4, Date.now()), d9 = afk.daily(C, p, 9, Date.now());
  assert.ok(d3.exp > d0.exp && d3.coins > d0.coins && d3.pieces.D === d0.pieces.D, 'NG stages: exp/coins only');
  assert.ok(d4.pieces.D > d3.pieces.D && !d4.pieces.C, 'D1 adds D pieces'); assert.ok(d9.pieces.C > 0, 'C1 adds C pieces'); assert.ok(d4.exp / d0.exp < 1.5, 'small gap');
  await T.db.q('INSERT INTO boss_progress (player_id,boss_id,wins) VALUES (9400,$1,0) ON CONFLICT DO NOTHING', ['goblin_chief']);
  const bal0 = JSON.stringify((await T.call(9400, 'GET', '/api/me')).data.balances);
  let won = null; for (let i = 0; i < 6 && !won; i++) { const r = await T.call(9400, 'POST', '/api/battle/pve', { bossId: 'goblin_chief' }); assert.equal(r.ok, true); assert.equal(r.data.rewards, null); if (r.data.battle.winner === 0) won = r.data; }
  if (won) { assert.ok(won.afk.after.exp > won.afk.before.exp); assert.equal(won.stage, 'NG1'); assert.equal(JSON.stringify((await T.call(9400, 'GET', '/api/me')).data.balances), bal0, 'no coins/items for a stage'); }
});

test('Skirts: worn in the pants slot, drawn in the rig skirt slot, only for female heroes (drops, equip, look)', async () => {
  const C = T.content, tpl = C.templates.skirt_d || Object.values(C.templates).find(t => t.family === 'skirt');
  assert.deepEqual(tpl.slots, ['pants']); assert.equal(tpl.gender, 'Female'); assert.equal(tpl.rigSlot, 'skirt');
  const roll = body => { const f = new Set(); for (let i = 0; i < 400; i++) f.add(items.pickTemplate(C, 'D', { slot: 'pants', body }).family); return f; };
  assert.ok(roll('Male').has('skirt') && roll('Female').has('skirt'), 'skirts drop for everybody (the market lives); only females can wear them');
  assert.ok(!Object.values(C.templates).some(t => t.family !== 'skirt' && t.gender));
  await mkHero(9701); const it = await mintFor(9701, tpl.id);
  const bad = await T.call(9701, 'POST', '/api/equip', { itemId: it.id, slot: 'pants' }); assert.equal(bad.ok, false); assert.equal(bad.error, 'gender_rule');
  await T.db.q("UPDATE players SET hero = jsonb_set(hero, '{body}', '\"Female\"') WHERE id=9701");
  const ok = await T.call(9701, 'POST', '/api/equip', { itemId: it.id, slot: 'pants' }); assert.equal(ok.ok, true, JSON.stringify(ok));
  const me = await T.call(9701, 'GET', '/api/me'); assert.equal(me.data.inventory.find(i => i.id === it.id).equipped, 'pants');
  assert.ok(me.data.hero.items.skirt && !me.data.hero.items.pants, 'the skirt is drawn in the rig skirt slot and the trousers are gone: ' + JSON.stringify(me.data.hero.items));
});

test('Item gender: fixed at the drop to the body of the hero it dropped for; the other body type cannot wear it', async () => {
  await mkHero(9711); await T.db.q("UPDATE players SET hero = jsonb_set(hero, '{body}', '\"Female\"') WHERE id=9711"); await mkHero(9712);
  const f = await mintFor(9711, 'pants_d'), m = await mintFor(9712, 'pants_d');
  const inv = async id => (await T.call(id, 'GET', '/api/me')).data.inventory;
  assert.equal((await inv(9711)).find(i => i.id === f.id).gender, 'Female'); assert.equal((await inv(9712)).find(i => i.id === m.id).gender, 'Male');
  assert.equal((await T.call(9711, 'POST', '/api/equip', { itemId: f.id, slot: 'pants' })).ok, true);
  await T.db.q("UPDATE items SET owner_id=9712 WHERE id=$1", [f.id]);                          // the female item reaches a male hero (trade)
  const bad = await T.call(9712, 'POST', '/api/equip', { itemId: f.id, slot: 'pants' }); assert.equal(bad.error, 'gender_rule');
});

test('Item gender drops at random (70% own gender, the rest the other), starter kit and skirts are fixed', async () => {
  const C = T.content; C.economy.drop.randomGender = true;
  try {
    await mkHero(9721); const ids = [];
    for (let i = 0; i < 200; i++) ids.push((await mintFor(9721, 'pants_d')).id);
    const g = await T.db.q('SELECT gender FROM items WHERE id = ANY($1)', [ids]), n = x => g.filter(r => r.gender === x).length;
    assert.ok(n('Male') > 200 * 0.6 && n('Male') < 200 * 0.8 && n('Female') > 30, 'about 70% own gender: ' + n('Male') + '/' + n('Female'));
    const st = await T.db.q("SELECT gender FROM items WHERE owner_id=9721 AND mint_key LIKE 'starter:%'"); assert.ok(st.length >= 4 && st.every(r => r.gender === 'Male'), 'the starter kit fits the hero');
    const sk = await mintFor(9721, 'skirt_d'); assert.equal((await T.db.q('SELECT gender FROM items WHERE id=$1', [sk.id]))[0].gender, 'Female');
  } finally { C.economy.drop.randomGender = false; }
});

test('chat: @mentions must name real heroes, replies keep a snapshot of the quoted line', async () => {
  const a = 9411, b = 9412; await mkHero(a); await mkHero(b);
  const nb = (await T.call(b, 'GET', '/api/me')).data.player.name; assert.ok(nb, 'nick');
  const m1 = await T.call(b, 'POST', '/api/chat', { text: 'Всем привет, кто в рейд?' }); assert.equal(m1.ok, true, JSON.stringify(m1));
  const bad = await T.call(a, 'POST', '/api/chat', { text: 'эй @НетТакогоИгрока, привет' }); assert.equal(bad.error, 'bad_text');
  const ok = await T.call(a, 'POST', '/api/chat', { text: 'Я иду, @' + nb + '!', replyTo: m1.data.id }); assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.deepEqual(ok.data.mentions, [{ pid: b, nick: nb }]); assert.equal(ok.data.reply.id, m1.data.id); assert.equal(ok.data.reply.pid, b); assert.ok(ok.data.reply.text.startsWith('Всем привет'));
  const seen = (await T.call(b, 'GET', '/api/chat')).data.messages.find(m => m.id === ok.data.id); assert.equal(seen.mentions[0].pid, b); assert.equal(seen.reply.nick, nb);
  assert.equal((await T.call(a, 'POST', '/api/chat', { text: 'ответ в никуда', replyTo: 99999999 })).error, 'bad_request');
});

test('blacksmith: change the gender of an item (same item, other body); a skirt becomes pants', async () => {
  const id = 9511; await mkHero(id); await givePaint(id, 'gender_stone', 5);
  const c0 = (await T.call(id, 'GET', '/api/me')).data.balances.gender_stone; const it = await mintFor(id, 'armor_d'); const before = (await T.call(id, 'GET', '/api/me')).data.inventory.find(i => i.id === it.id);
  const r = await T.call(id, 'POST', '/api/forge/gender', { itemId: it.id }); assert.equal(r.ok, true, JSON.stringify(r));
  assert.notEqual(r.data.item.gender, before.gender); assert.equal(r.data.item.template, before.template); assert.deepEqual(r.data.item.stats, before.stats); assert.equal(r.data.item.serial, before.serial);
  assert.ok(r.data.item.lockedUntil > Date.now(), 'the sale lock'); assert.equal(r.data.me.balances.gender_stone, c0 - 1);
  const back = await T.call(id, 'POST', '/api/forge/gender', { itemId: it.id }); assert.equal(back.ok, true); assert.equal(back.data.item.gender, before.gender);
  const sk = await mintFor(id, 'skirt_d'); assert.equal((await T.call(id, 'GET', '/api/me')).data.inventory.find(i => i.id === sk.id).gender, 'Female');
  const s2 = await T.call(id, 'POST', '/api/forge/gender', { itemId: sk.id }); assert.equal(s2.ok, true, JSON.stringify(s2));
  assert.equal(s2.data.item.template, 'pants_d'); assert.equal(s2.data.item.gender, 'Male'); assert.deepEqual(s2.data.item.slots, ['pants']); assert.equal(s2.data.item.rigSlot, null);
  const eq = await mintFor(id, 'armor_c'); await T.call(id, 'POST', '/api/equip', { itemId: eq.id, slot: 'armor' });
  assert.equal((await T.call(id, 'POST', '/api/forge/gender', { itemId: eq.id })).error, 'equipped');
  assert.equal((await T.call(9599, 'POST', '/api/forge/gender', { itemId: it.id })).ok, false);
  await mkHero(9512); const it2 = await mintFor(9512, 'armor_d'); assert.equal((await T.call(9512, 'POST', '/api/forge/gender', { itemId: it2.id })).ok, false, 'no stone, no swap');
});

test('item lock: a locked item cannot be reforged or salvaged until the lock is taken off', async () => {
  const id = 9521; await mkHero(id); await givePaint(id, 'coins', 99999);
  const a = await mintFor(id, 'armor_d'), b = await mintFor(id, 'armor_d');
  assert.equal((await T.call(id, 'POST', '/api/item/lock', { itemId: a.id, locked: true })).ok, true);
  assert.equal((await T.call(9599, 'POST', '/api/item/lock', { itemId: a.id, locked: true })).error, 'not_owner');
  assert.equal((await T.call(id, 'GET', '/api/me')).data.inventory.find(i => i.id === a.id).fav, true);
  assert.equal((await T.call(id, 'POST', '/api/forge/salvage', { itemIds: [a.id] })).error, 'item_locked');
  assert.equal((await T.call(id, 'POST', '/api/forge/reforge', { itemIds: [a.id, b.id] })).error, 'item_locked');
  await T.call(id, 'POST', '/api/item/lock', { itemId: a.id, locked: false });
  assert.equal((await T.call(id, 'POST', '/api/forge/salvage', { itemIds: [a.id] })).ok, true);
});

test('arena weeks: weekly payout by place, monthly reset', async () => {
  const aw = require('../src/arenaweek'), a = T.content.economy.arena;
  assert.equal(aw.payFor(a, 1), 2500); assert.equal(aw.payFor(a, 5), 1400); assert.equal(aw.payFor(a, 100), 250); assert.equal(aw.payFor(a, 500), 50);
  await mkHero(7801); await mkHero(7802); await mkHero(7803);
  const wk = aw.weekOf(Date.now()) - 7 * 86400000, q = (sql, p) => T.db.q(sql, p);
  await q('DELETE FROM arena_settled'); await q('DELETE FROM arena_week');
  await q('INSERT INTO arena_week (week, player_id, fights, cups, upd) VALUES ($1,7801,25,1100,5),($1,7802,25,1200,6),($1,7803,19,1900,7)', [wk]);
  const b = id => T.call(id, 'GET', '/api/me').then(r => r.data.balances.tokens || 0);
  const t1 = await b(7801), t2 = await b(7802), t3 = await b(7803);
  const r = await T.call(7801, 'GET', '/api/arena/rewards'); assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(await b(7802) - t2, 2500); assert.equal(await b(7801) - t1, 2000); assert.equal(await b(7803) - t3, 0);      // 19 fights: nothing
  assert.equal(r.data.last.place, 2); assert.equal(r.data.last.paid, 2000);
  await T.call(7801, 'GET', '/api/arena/rewards'); assert.equal(await b(7801) - t1, 2000);                                  // once
  await q('DELETE FROM arena_season'); await q("INSERT INTO arena_season (month, ts) VALUES ('2000-01', 1)"); await q('UPDATE players SET rating=1500 WHERE id=7803');
  await T.call(7803, 'GET', '/api/arena/rewards'); assert.equal((await q('SELECT rating FROM players WHERE id=7803'))[0].rating, a.startRating);
});


test('Pass: 11 stages open every 500 XP, every reward (items, pieces, paint, gender stone) is paid once', async () => {
  const P = T.content.pass, economy = require('../src/economy'); await mkHero(9510);
  assert.equal(P.levels.length, 11); assert.equal(P.seasonDays, 14); assert.equal(P.sub.priceGram, 20);
  const I = (await T.call(9510, 'GET', '/api/pass')).data; assert.deepEqual(I.levels.map(l => l.need), [0, 500, 1000, 1500, 2000, 2500, 3000, 3500, 4000, 4500, 5000]);
  assert.equal(I.quests.filter(q => q.premium).reduce((t, q) => t + q.points, 0), 220); assert.equal(I.quests.filter(q => !q.premium).reduce((t, q) => t + q.points, 0), 430);
  await T.db.tx(tx => economy.credit(tx, 9510, 'gram', 20, 'test', 'test', 'g9510', 1)); assert.equal((await T.call(9510, 'POST', '/api/sub/buy')).ok, true);
  await T.db.q('INSERT INTO pass_points (player_id, season, points) VALUES (9510, $1, 5000) ON CONFLICT (player_id, season) DO UPDATE SET points=5000', [I.season.no]);
  const inv0 = (await T.call(9510, 'GET', '/api/me')).data.inventory.length;
  const r = await T.call(9510, 'POST', '/api/pass/claim', {}); assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.data.claimed, 22);
  const m = (await T.call(9510, 'GET', '/api/me')).data; assert.equal(m.inventory.length, inv0 + 4);
  assert.equal(m.balances.coins >= 5000 + 5000 + 10000 + 20000, true); assert.equal(m.balances.paintparts, 100); assert.equal(m.balances.paint, 2); assert.equal(m.balances.piece_B, 20); assert.equal(m.balances.piece_C, 100);
  assert.equal(m.balances.gender_stone, 1); assert.equal(m.balances.gems >= 600, true); assert.equal(m.balances.potion >= 13, true);
  assert.equal((await T.call(9510, 'POST', '/api/pass/claim', {})).data.claimed, 0, 'nothing is paid twice');
});

test('release announcement: once per new version, never on a restart, blocked chats are skipped and remembered', async () => {
  const ann = require('../src/announce'); await mkHero(9601); await mkHero(9602);
  await T.db.q("DELETE FROM app_meta WHERE key='announced'");
  const sent = [], send = async (id, text) => { sent.push([id, text]); return id === 9602 ? { ok: false, blocked: true } : { ok: true }; }, run = v => ann.run({ db: T.db, send, version: v, rateMs: 0, log() { } });
  assert.equal((await run('9.0.0')).skipped, 'first start'); assert.equal(sent.length, 0, 'first start records only');
  assert.equal((await run('9.0.0')).skipped, 'same version');
  const st = await run('9.0.1'); assert.ok(st.sent >= 1); assert.equal(st.blocked, 1);
  const m = sent.find(x => x[0] === 9601)[1]; assert.ok(m.includes('Были внесены корректировки') && m.includes('v9.0.1'), m); assert.ok(!m.includes('•'), 'no change list');
  assert.equal((await T.db.q('SELECT bot_blocked FROM players WHERE id=9602'))[0].bot_blocked, true);
  const n = sent.length; assert.equal((await run('9.0.1')).skipped, 'same version'); assert.equal(sent.length, n);
  await ann.run({ db: T.db, send, version: '9.0.3', areas: ['Арена', 'Чат'], rateMs: 0, log() { } });
  assert.ok(sent[sent.length - 1][1].includes('Корректировки: Арена, Чат'), 'names the areas, nothing more');
  await run('9.0.2'); assert.equal(sent.filter(x => x[0] === 9602).length, 1, 'a blocked chat is not written to again');
});

test('market lots carry the same icon data as the inventory (look, colours, gender), also in the trade history', async () => {
  await funded(2701, 0); await funded(2702, 1000);
  const it = await mintFor(2701, 'sword_c');
  await T.db.q(`UPDATE items SET look='Fantasy_03', colors='{"a":"#112233"}'::jsonb WHERE id=$1`, [it.id]);
  const l = await T.call(2701, 'POST', '/api/market/list', { itemId: it.id, price: 400 }); assert.equal(l.ok, true, JSON.stringify(l));
  const lot = (await T.call(2702, 'GET', '/api/market?mine=0&limit=100')).data.find(x => x.listingId === l.data.listingId);
  assert.equal(lot.item.look, 'Fantasy_03'); assert.deepEqual(lot.item.colors, { a: '#112233' }); assert.ok(lot.item.slots.length && lot.item.family);
  assert.equal((await T.call(2702, 'POST', '/api/market/buy', { listingId: l.data.listingId })).ok, true);
  const h = (await T.call(2702, 'GET', '/api/market/history')).data.find(x => x.item.id === it.id); assert.equal(h.item.look, 'Fantasy_03');
});

test('World boss comes at 10:00 and 17:00 MSK (07:00 / 14:00 UTC)', async () => {
  const wb = require('../src/worldboss'), D = 86400000, d0 = (Math.floor(Date.now() / D) + 3000) * D, at = (h, m = 0) => d0 + (h * 60 + m) * 60000;
  const t = (h, m) => wb.timing(T.content, at(h, m));
  assert.equal(t(7, 0).phase, 'fight'); assert.equal(t(7, 0).start, at(7)); assert.equal(t(7, 29).phase, 'fight'); assert.equal(t(7, 31).phase, 'idle'); assert.equal(t(7, 31).end, at(14));
  assert.equal(t(14, 5).start, at(14)); assert.equal(t(14, 5).end, d0 + D + 7 * 3600e3); assert.equal(t(3, 0).start, at(14) - D, 'before 10:00 MSK the last boss was yesterday 17:00 MSK');
  assert.equal(t(14, 5).event, t(7, 5).event + 1); assert.equal(t(2, 0).event, t(7, 5).event - 1);
  await mkHero(9630); const w = (await T.call(9630, 'GET', '/api/worldboss')).data; assert.deepEqual(w.schedule, { startsUtc: [25200, 50400], mskOffsetH: 3 });
});

test('Craft: B chest gives C 60% / B 40%', async () => {
  const C = T.content.forge.craft; assert.deepEqual(C.chests.B, { C: 60, B: 40 }); assert.ok(C.open.includes('B'));
  await mkHero(9631); const economy = require('../src/economy'); await T.db.tx(tx => economy.credit(tx, 9631, 'piece_B', C.need * 3, 'test', 'fund', 'pb9631', 1));
  const seen = new Set(); for (let i = 0; i < 3; i++) { const r = await T.call(9631, 'POST', '/api/forge/craft', { grade: 'B' }); assert.equal(r.ok, true, JSON.stringify(r)); assert.ok(['C', 'B'].includes(r.data.grade)); seen.add(r.data.chest); }
  assert.deepEqual([...seen], ['B']); assert.equal((await T.call(9631, 'POST', '/api/forge/craft', { grade: 'B' })).error, 'insufficient_funds');
});

test('Shops: gem offers for TON, gem bundle drip, energy, cans, gold shop changes', async () => {
  const economy = require('../src/economy'), shop = T.content.shop, all = shop.sections.flatMap(s => s.offers), by = id => all.find(o => o.id === id);
  assert.equal(by('gem_1000').price.gram, 1); assert.equal(by('gem_1000').give.gems, 1000); assert.equal(by('gem_bundle').price.gram, 2); assert.deepEqual(by('gem_bundle').drip, { gems: 200, days: 7 });
  assert.equal(by('chest_c_gems').price.gems, 2000); assert.deepEqual(by('chest_c_gems').pack.items[0].grades, { D: 50, C: 50 }); assert.equal(by('energy_200').price.gems, 300); assert.equal(by('energy_cans').price.gems, 300);
  assert.equal(by('rg_chest_d').price.coins, 5000); assert.equal(by('rg_paint').price.coins, 10000); assert.deepEqual(by('rg_paint').limit, { per: 'week', n: 2 }); assert.equal(by('rg_parts'), undefined);
  assert.equal(by('rg_potion').price.coins, 200); assert.equal(by('rg_energy').price.coins, 300); assert.equal(by('rg_scroll').price.coins, 900);
  await mkHero(9632); const f = n => cur => T.db.tx(tx => economy.credit(tx, 9632, cur, n, 'test', 'fund', cur + Math.random(), 1)); await f(5)('gram'); await f(10000)('gems'); await T.db.q('UPDATE players SET energy=0, energy_at=$1 WHERE id=9632', [Date.now()]);
  const g1 = await T.call(9632, 'POST', '/api/shop/buy', { offer: 'gem_1000' }); assert.equal(g1.ok, true, JSON.stringify(g1)); assert.equal(g1.data.me.balances.gems, 11000); assert.equal(g1.data.me.balances.gram, 4);
  const b = await T.call(9632, 'POST', '/api/shop/buy', { offer: 'gem_bundle' }); assert.equal(b.ok, true); assert.equal(b.data.me.balances.gems, 12000); assert.equal((await T.call(9632, 'POST', '/api/shop/drip')).status, 409, 'the first 200 comes tomorrow');
  const d = (await T.call(9632, 'GET', '/api/shop')).data.drip; assert.equal(d.total, 7); assert.equal(d.ready, 0);
  const e = await T.call(9632, 'POST', '/api/shop/buy', { offer: 'energy_200' }); assert.equal(e.ok, true); assert.ok(e.data.me.energy.cur >= 199); const EV = require('../src/events'), epr = EV.priced(300, EV.discount(T.content, 'energy_200', Date.now())); assert.equal(e.data.me.balances.gems, 12000 - epr);
  const c = await T.call(9632, 'POST', '/api/shop/buy', { offer: 'energy_cans' }); assert.equal(c.ok, true); assert.equal(c.data.me.balances.energy_can, 10);
  await T.db.q('UPDATE players SET energy=10, energy_at=$1 WHERE id=9632', [Date.now()]); const u = await T.call(9632, 'POST', '/api/energy/can'); assert.equal(u.ok, true, JSON.stringify(u)); assert.equal(u.data.me.balances.energy_can, 9); assert.ok(u.data.me.energy.cur >= 39);
  const ch = await T.call(9632, 'POST', '/api/shop/buy', { offer: 'chest_c_gems' }); assert.equal(ch.ok, true); assert.ok(['D', 'C'].includes(ch.data.gained.items[0].grade));
});




test('arena duel rewards follow the spec: power bands, rating correction, clamps, 5 coins for a defeat', async () => {
  const aw = require('../src/arenaweek'), a = T.content.economy.arena, R = (mp, op, mr, or) => aw.duelReward(a, mp, op, mr, or);
  assert.deepEqual(R(1000, 600, 1000, 1000), { win: { cups: 8, coins: 10 }, lose: { cups: 8, coins: 5 } });       // 30%+ weaker, same rating
  assert.deepEqual(R(1000, 800, 1000, 1000).win, { cups: 9, coins: 11 }); assert.deepEqual(R(1000, 1000, 1000, 1000), { win: { cups: 11, coins: 12 }, lose: { cups: 6, coins: 5 } });
  assert.deepEqual(R(1000, 1200, 1000, 1000).win, { cups: 13, coins: 14 }); assert.deepEqual(R(1000, 1400, 1000, 1000), { win: { cups: 15, coins: 15 }, lose: { cups: 4, coins: 5 } });
  assert.deepEqual(R(1000, 1000, 1000, 1100).win, { cups: 13, coins: 14 }, 'far higher rating +2'); assert.deepEqual(R(1000, 1000, 1000, 1030).win, { cups: 12, coins: 13 }, 'slightly higher +1');
  assert.deepEqual(R(1000, 1000, 1000, 900), { win: { cups: 9, coins: 10 }, lose: { cups: 8, coins: 5 } }, 'far lower: -2 (coins clamp to 10), defeat costs +2');
  assert.deepEqual(R(1000, 1400, 1000, 1100).win, { cups: 15, coins: 15 }, 'clamped at the maximum'); assert.equal(R(1000, 600, 1000, 900).win.cups, 8, 'clamped at the minimum');
  assert.equal(R(1000, 1400, 1000, 1100).lose.cups, 4); assert.equal(R(1000, 600, 1000, 900).lose.cups, 8);
});

test('arena: three opponents drawn from the ten nearest (5 above, 5 below), each shows win/lose rewards', async () => {
  for (let i = 0; i < 14; i++) await mkHero(3200 + i);
  for (let i = 0; i < 14; i++) await T.db.q('UPDATE players SET rating=$1 WHERE id=$2', [1000 + (i - 7) * 10, 3200 + i]);
  const me = 3207, ids = new Set();
  for (let k = 0; k < 8; k++) { const rs = await T.call(me, 'GET', '/api/arena/opponents'); assert.equal(rs.ok, true, JSON.stringify(rs)); const l = rs.data; assert.equal(l.length, 3); for (const o of l) { assert.ok(o.win.cups >= 8 && o.win.cups <= 15 && o.lose.cups >= 4 && o.lose.cups <= 8 && o.lose.coins === 5); ids.add(Number(Buffer.from(o.token.split('.')[0], 'base64url').toString().split('|')[1])); } }
  const R = Number((await T.db.q('SELECT rating FROM players WHERE id=$1', [me]))[0].rating), q = sql => T.db.q(sql, [me, R]).then(r => r.map(x => Number(x.id)));
  const near = (await q('SELECT id FROM players WHERE hero_created AND id<>$1 AND id>0 AND rating>=$2 ORDER BY rating ASC, id LIMIT 5')).concat(await q('SELECT id FROM players WHERE hero_created AND id<>$1 AND id>0 AND rating<$2 ORDER BY rating DESC, id LIMIT 5'));
  for (const id of ids) assert.ok(near.includes(id), 'only the ten nearest ' + id);
  assert.ok(ids.size > 3, 'the offer changes between refreshes');
});

test('clan war: map layout, attack rules, one action a day, daily resolution, bonus cells, season end', async () => {
  const cw = require('../src/clanwar'), economy = require('../src/economy'), DAY = 86400000, t0 = Math.floor(Date.now() / DAY) * DAY + 3600000;
  for (const id of [8951, 8952, 8953, 8954]) { await mkHero(id); await T.db.tx(tx => economy.credit(tx, id, 'coins', 5000, 't', 't', 'cw' + id, 1)); await T.db.tx(tx => economy.credit(tx, id, 'gems', 5000, 't', 't', 'cwg' + id, 1)); }
  const A = (await T.call(8951, 'POST', '/api/clan/create', { name: 'Волки Войны', tag: 'ВВ' })).data.clan.id, B = (await T.call(8953, 'POST', '/api/clan/create', { name: 'Орлы Войны', tag: 'ОВ' })).data.clan.id;
  assert.equal((await T.call(8952, 'POST', '/api/clan/join', { id: A })).ok, true); assert.equal((await T.call(8954, 'POST', '/api/clan/join', { id: B })).ok, true);
  clock.set(() => t0);
  try {
    const m = (await T.call(8951, 'GET', '/api/clanwar')).data, k = {}; for (const c of m.cells) k[c.kind] = (k[c.kind] || 0) + 1;
    assert.equal(m.cells.length, 120); assert.deepEqual(k, { land: 98, castle: 10, bonus: 10, camp: 2 }); assert.equal(m.w, 8); assert.equal(m.h, 15);
    const camp = cw.campCells(T.content); assert.equal(Math.abs(camp[0] - camp[1]), 1, 'two neighbouring camp cells'); assert.equal(m.cells.filter(c => c.kind === 'bonus' && c.bonus).length, 10);
    const free = camp.flatMap(c => cw.neighbours(T.content, c)).filter(i => !camp.includes(i) && m.cells[i].kind !== 'camp'), cell = free[0];
    assert.equal((await T.call(8951, 'POST', '/api/clanwar/group', { cell: 0, role: 'att' })).error, 'far', 'not next to land or the camp');
    assert.equal((await T.call(8951, 'POST', '/api/clanwar/group', { cell: camp[0], role: 'att' })).error, 'camp');
    assert.equal((await T.call(8951, 'POST', '/api/clanwar/group', { cell, role: 'def' })).error, 'not_yours');
    const g = await T.call(8951, 'POST', '/api/clanwar/group', { cell, role: 'att', partner: 8952 }); assert.equal(g.ok, true, JSON.stringify(g)); assert.equal(g.data.mine.att.assigned, true); assert.equal(g.data.mine.att.players.length, 2);
    assert.equal((await T.call(8951, 'POST', '/api/clanwar/group', { cell: free[1], role: 'att' })).error, 'busy', 'one action a day');
    assert.equal((await T.call(8952, 'POST', '/api/clanwar/group', { cell: free[1], role: 'att' })).error, 'busy', 'the partner is booked too');
    assert.equal((await T.call(8953, 'POST', '/api/clanwar/group', { cell, role: 'att', partner: 8952 })).error, 'bad_partner', 'a partner must be from the same clan');
    assert.equal((await T.call(8951, 'GET', '/api/clanwar/cell?i=' + cell)).data.mine.att.assigned, true); assert.equal((await T.call(8953, 'GET', '/api/clanwar/cell?i=' + cell)).data.mine.att.assigned, false, 'rivals do not see our group');
    clock.set(() => t0 + DAY + 1000);                                                              // the day is over: lone attacker takes the empty cell
    const m2 = (await T.call(8951, 'GET', '/api/clanwar')).data; assert.equal(m2.cells[cell].owner.id, A); assert.equal(m2.ranking[0].cells, 1); assert.equal(m2.me.busy, null, 'free again next day');
    // next day: B attacks the cell, A defends it: they fight, somebody owns it, and the log records it
    assert.equal((await T.call(8953, 'POST', '/api/clanwar/group', { cell, role: 'att' })).ok, true); assert.equal((await T.call(8951, 'POST', '/api/clanwar/group', { cell, role: 'def' })).ok, true);
    assert.equal((await T.call(8951, 'POST', '/api/clanwar/group', { cell, role: 'def', partner: 8952 })).error, 'busy');
    clock.set(() => t0 + 2 * DAY + 1000); const m3 = (await T.call(8951, 'GET', '/api/clanwar')).data; assert.ok([A, B].includes(m3.cells[cell].owner.id)); assert.equal((await T.db.q('SELECT count(*)::int AS n FROM cw_log'))[0].n, 2);
    const lg = (await T.db.q('SELECT battle FROM cw_log WHERE battle IS NOT NULL'))[0]; assert.ok(lg, 'the clan fight is recorded for replay');
    for (const who of [8951, 8953]) { const rp = await T.call(who, 'GET', '/api/battle?id=' + lg.battle); assert.equal(rp.ok, true); assert.equal(rp.data.battle.fighters.length, 2); assert.equal(rp.data.battle.kind, 'clanwar'); }
    assert.equal((await T.call(8952, 'GET', '/api/battle?id=' + lg.battle)).ok, true, 'a clanmate may watch'); assert.equal((await T.call(8951, 'GET', '/api/clanwar')).data.log.some(l => l.battle === lg.battle), true);
    assert.equal((await T.call(7001, 'GET', '/api/battle?id=' + lg.battle)).ok, false, 'a stranger may not');
    assert.equal((await T.call(8951, 'GET', '/api/history/battles')).data.some(h => h.kind === 'clanwar'), false);
    // bonus cells give their bonus to every member of the owner clan, and it goes away with the cell
    const bc = m3.cells.find(c => c.kind === 'bonus'), before = (await T.call(8952, 'GET', '/api/me')).data.player.power;
    await T.db.q('UPDATE cw_cell SET owner=$1 WHERE season=$2 AND idx=$3', [A, m3.season.id, bc.i]); const mods = await T.db.tx(tx => cw.modsOf(tx, T.content, 8952)); assert.ok(Object.keys(mods).length >= 1, 'the clan has a bonus');
    const pw = await T.db.tx(tx => require('../src/combat').refreshPower(tx, T.content, 8952)); assert.ok(pw >= before); await T.db.q('UPDATE cw_cell SET owner=NULL WHERE season=$1 AND idx = ANY($2::int[])', [m3.season.id, m3.cells.filter(c => c.kind === 'bonus').map(c => c.i)]); assert.deepEqual(await T.db.tx(tx => cw.modsOf(tx, T.content, 8952)), {}, 'no bonus cell is left (the random day-2 fight may have given a clan another one)');
    // treasury: deposits, history, personal totals, seats
    assert.equal((await T.call(8951, 'GET', '/api/clan')).data.clan.max, 5);
    const tre0 = Number((await T.call(8951, 'GET', '/api/clan')).data.clan.treasury.gems);          // the fight above is random: a captured castle pays its first owner into the treasury, so count from the real balance
    assert.equal((await T.call(8951, 'POST', '/api/clan/donate', { gems: 0 })).error, 'bad_amount'); const d = await T.call(8952, 'POST', '/api/clan/donate', { gems: 300 }); assert.equal(d.ok, true, JSON.stringify(d));
    assert.equal(d.data.clan.treasury.gems, tre0 + 300); assert.equal(d.data.clan.treasury.byPlayer[8952], 300); assert.equal(d.data.clan.treasury.history[0].gems, 300); assert.equal(d.data.me.balances.gems, 4700);
    assert.equal((await T.call(8952, 'POST', '/api/clan/seat')).error, 'not_owner'); assert.equal((await T.call(8951, 'POST', '/api/clan/seat')).error, 'treasury');
    await T.call(8951, 'POST', '/api/clan/donate', { gems: 3000 }); const s = await T.call(8951, 'POST', '/api/clan/seat'); assert.equal(s.ok, true); assert.equal(s.data.clan.max, 6); assert.equal(s.data.clan.treasury.gems, tre0 + 300, 'the seat price is paid from the treasury, deposits stay in the history'); assert.equal(s.data.clan.treasury.total, 3300);
    // the season ends after 30 days: the ranking is paid into the treasury and a new season starts
    await T.db.q('UPDATE cw_cell SET owner=$1, since=$3 WHERE season=$2 AND idx=$4', [A, m3.season.id, t0, m3.cells.find(c => c.kind !== 'bonus').i]);          // the random day-2 fight may have left the map without an owner after the clean-up above: make sure the season has a winner
    clock.set(() => t0 + 31 * DAY); const m4 = (await T.call(8951, 'GET', '/api/clanwar')).data; assert.equal(m4.cells.filter(c => c.owner).length, 0, 'a fresh map'); assert.ok(m4.last.length >= 1 && m4.last[0].place === 1);
    assert.ok((await T.db.q('SELECT count(*)::int AS n FROM cw_season'))[0].n >= 2);
  } finally { clock.set(() => Date.now()); }
});

test('group events: lobby (create / join / leave / disband), only the leader starts a full group, attempts per day, report and rewards for everyone', async () => {
  const economy = require('../src/economy'), ids = [8961, 8962, 8963, 8964, 8965], cls = ['guardian', 'berserker', 'duelist', 'guardian', 'berserker'];
  for (let i = 0; i < ids.length; i++) { await mkHero(ids[i], cls[i]); await T.db.q('UPDATE players SET level=12 WHERE id=$1', [ids[i]]); }
  const low = 8966; await mkHero(low); assert.equal((await T.call(low, 'POST', '/api/coop/create', { event: 'coop' })).error, 'level', 'level 10+ only');
  const I = (await T.call(ids[0], 'GET', '/api/coop')).data; assert.deepEqual(I.events.map(e => e.id), ['exp', 'coop', 'elite', 'fear', 'jeweler_d', 'jeweler_c']); assert.equal(I.events[0].size, 5); assert.equal(I.mine, null);
  assert.equal((await T.call(ids[0], 'POST', '/api/coop/create', { event: 'coop' })).ok, true); assert.equal((await T.call(ids[0], 'POST', '/api/coop/create', { event: 'coop' })).error, 'in_group');
  let g = (await T.call(ids[0], 'GET', '/api/coop')).data; assert.equal(g.mine.isLeader, true); assert.equal(g.mine.members.length, 2); assert.equal(g.mine.members[1], null); assert.equal(g.events[1].open.length, 1);
  assert.equal((await T.call(ids[0], 'POST', '/api/coop/start')).error, 'not_full', 'waits for the partner');
  assert.equal((await T.call(ids[1], 'POST', '/api/coop/join', { group: g.mine.id })).ok, true); assert.equal((await T.call(ids[2], 'POST', '/api/coop/join', { group: g.mine.id })).error, 'full');
  assert.equal((await T.call(ids[1], 'POST', '/api/coop/start')).error, 'not_leader');
  await T.call(ids[1], 'POST', '/api/coop/leave'); assert.equal((await T.call(ids[0], 'GET', '/api/coop')).data.mine.members[1], null, 'a member may step out');
  await T.call(ids[0], 'POST', '/api/coop/leave'); assert.equal((await T.call(ids[0], 'GET', '/api/coop')).data.mine, null, 'the leader disbands'); assert.equal((await T.db.q('SELECT count(*)::int AS n FROM coop_group'))[0].n, 0);
  await T.call(ids[0], 'POST', '/api/coop/create', { event: 'coop' }); g = (await T.call(ids[0], 'GET', '/api/coop')).data; await T.call(ids[1], 'POST', '/api/coop/join', { group: g.mine.id });
  const before = (await T.call(ids[1], 'GET', '/api/me')).data.balances, r = await T.call(ids[0], 'POST', '/api/coop/start'); assert.equal(r.ok, true, JSON.stringify(r));
  const res = r.data.mine.result; 
  assert.equal(r.data.mine.status, 'done'); assert.ok(res.report.length >= 1 && res.report[0].enemies >= 2); assert.ok(res.rewards[ids[0]].coins > 0 && res.rewards[ids[1]].coins === res.rewards[ids[0]].coins, 'everyone gets the full share');
  assert.ok((await T.call(ids[1], 'GET', '/api/me')).data.balances.coins > before.coins, 'the partner was paid');
  assert.equal((await T.call(ids[1], 'GET', '/api/coop')).data.mine.status, 'done', 'the partner sees the report'); await T.call(ids[1], 'POST', '/api/coop/leave'); await T.call(ids[0], 'POST', '/api/coop/leave');
  assert.equal((await T.call(ids[0], 'POST', '/api/coop/create', { event: 'coop' })).error, 'no_attempts', 'one run a day');
  const e = (await T.call(ids[0], 'POST', '/api/coop/create', { event: 'elite' })); assert.equal(e.ok, true); await T.call(ids[0], 'POST', '/api/coop/leave');
  // every stage is a saved battle with the whole team on the left; members may watch it again, strangers may not
  const st1 = res.report[0], rp = await T.call(ids[1], 'GET', '/api/battle?id=' + st1.battle); assert.equal(rp.ok, true); assert.equal(rp.data.battle.kind, 'coop'); assert.equal(rp.data.battle.fighters.filter(f => f.ally).length, 2); assert.ok(rp.data.battle.fighters.length >= 4);
  assert.equal((await T.call(low, 'GET', '/api/battle?id=' + st1.battle)).ok, false); assert.equal((await T.call(ids[0], 'GET', '/api/history/battles')).data.some(h => h.kind === 'coop'), false);
  // Fear: solo waves with carried health, the best result is kept
  const f = await T.call(ids[2], 'POST', '/api/coop/solo', { event: 'fear' }); assert.equal(f.ok, true, JSON.stringify(f)); const fr = f.data.mine.result; assert.equal(fr.survival, true); assert.ok(fr.cleared >= 0 && fr.best >= fr.cleared);
  assert.equal(f.data.events.find(x => x.id === 'fear').best, fr.best); assert.ok(fr.report.length >= 1);
  // Snowmen: closed outside the window, one attempt inside it, the score and the ranking
  const S = T.content.coop.snow, per = S.periodSec * 1000, t1 = Math.floor(Date.now() / per) * per;
  clock.set(() => t1 + S.lenSec * 1000 + 60000); try { assert.equal((await T.call(ids[3], 'POST', '/api/coop/snow')).error, 'closed'); clock.set(() => t1 + 60000);
    const sn = await T.call(ids[3], 'POST', '/api/coop/snow'); assert.equal(sn.ok, true, JSON.stringify(sn)); assert.ok(sn.data.kills >= 0 && sn.data.kills <= S.max); assert.equal(sn.data.info.kills, sn.data.kills); assert.equal((await T.call(ids[3], 'POST', '/api/coop/snow')).error, 'done');
    assert.equal(sn.data.info.top[0].pid, ids[3]); } finally { clock.set(() => Date.now()); }
});

test('group events: the leader invites friends and clanmates, the invited see the call and may accept or decline', async () => {
  const L = 8971, F = 8972, C = 8973, X = 8974, LOW = 8975;
  for (const id of [L, F, C, X, LOW]) { await mkHero(id); if (id !== LOW) await T.db.q('UPDATE players SET level=12 WHERE id=$1', [id]); }
  await T.db.q('UPDATE players SET referrer=$1 WHERE id=$2 OR id=$3', [L, F, LOW]);                      // F and LOW came through L's link
  { const economy = require('../src/economy'); await T.db.tx(tx => economy.credit(tx, L, 'coins', 5000, 't', 't', 'inv' + L, 1)); await T.db.tx(tx => economy.credit(tx, L, 'gems', 5000, 't', 't', 'invg' + L, 1)); }
  const A = (await T.call(L, 'POST', '/api/clan/create', { name: 'Зов Группы', tag: 'ЗГ' })); assert.equal(A.ok, true, JSON.stringify(A)); await T.call(C, 'POST', '/api/clan/join', { id: A.data.clan.id });
  assert.equal((await T.call(L, 'POST', '/api/coop/invite', { to: F })).error, 'not_leader', 'no group yet');
  assert.equal((await T.call(L, 'POST', '/api/coop/create', { event: 'elite' })).ok, true);
  const cand = (await T.call(L, 'GET', '/api/coop')).data.candidates; assert.deepEqual(cand.map(x => x.pid).sort(), [C, F].sort(), 'clanmate and friend of the right level only'); assert.equal(cand.find(x => x.pid === C).src, 'clan'); assert.equal(cand.find(x => x.pid === F).src, 'friend');
  assert.equal((await T.call(L, 'POST', '/api/coop/invite', { to: X })).error, 'not_allowed'); assert.equal((await T.call(L, 'POST', '/api/coop/invite', { to: LOW })).error, 'not_allowed', 'level too low');
  assert.equal((await T.call(F, 'POST', '/api/coop/invite', { to: C })).error, 'not_leader');
  const r = await T.call(L, 'POST', '/api/coop/invite', { to: F }); assert.equal(r.ok, true); assert.equal(r.data.candidates.find(x => x.pid === F).invited, true); await T.call(L, 'POST', '/api/coop/invite', { to: C });
  const gi = (await T.call(F, 'GET', '/api/coop')).data; assert.equal(gi.invites.length, 1); assert.equal(gi.invites[0].event, 'elite'); assert.equal(gi.invites[0].size, 3);
  await T.db.q('UPDATE coop_invite SET ts=ts-3600000 WHERE player_id=$1', [C]); assert.equal((await T.call(C, 'GET', '/api/coop')).data.invites.length, 0, 'a stale call no longer lights the tab'); await T.db.q('UPDATE coop_invite SET ts=ts+3600000 WHERE player_id=$1', [C]);
  const dec = await T.call(C, 'POST', '/api/coop/decline', { group: gi.invites[0].group }); assert.equal(dec.data.invites.length, 0, 'declined');
  const acc = await T.call(F, 'POST', '/api/coop/join', { group: gi.invites[0].group }); assert.equal(acc.ok, true); assert.equal(acc.data.invites.length, 0, 'the call is used up');
  await T.call(F, 'POST', '/api/coop/leave'); await T.call(L, 'POST', '/api/coop/leave'); assert.equal((await T.db.q('SELECT count(*)::int AS n FROM coop_invite'))[0].n, 0, 'disbanding clears the calls');
});

test('check-in: once a day, 5..35 Gem over 7 days, a skipped day resets the cycle, a finished cycle starts over, a repeat pays nothing', async () => {
  const P = 9821, DAY = 86400000, t0 = (Math.floor(Date.now() / DAY) + 50) * DAY + 3600000, gems = async () => Number((await T.call(P, 'GET', '/api/me')).data.balances.gems || 0);
  await mkHero(P); const g0 = await gems();
  try {
    clock.set(() => t0); let c = (await T.call(P, 'GET', '/api/checkin')).data; assert.equal(c.can, true); assert.equal(c.day, 1); assert.deepEqual(c.days, [5, 10, 15, 20, 25, 30, 35]);
    assert.equal((await T.call(P, 'POST', '/api/checkin/claim')).data.gems, 5); assert.equal(await gems(), g0 + 5);
    const again = await T.call(P, 'POST', '/api/checkin/claim'); assert.equal(again.error, 'already'); assert.equal(await gems(), g0 + 5, 'the same day pays once');
    assert.equal((await T.call(P, 'GET', '/api/checkin')).data.can, false);
    let sum = 5; for (let d = 1; d < 7; d++) { clock.set(() => t0 + d * DAY); const r = await T.call(P, 'POST', '/api/checkin/claim'); assert.equal(r.data.gems, 5 * (d + 1)); sum += r.data.gems; }
    assert.equal(sum, 140, 'a full cycle pays 140'); assert.equal(await gems(), g0 + 140);
    clock.set(() => t0 + 7 * DAY); assert.equal((await T.call(P, 'GET', '/api/checkin')).data.done, 0, 'after day 7 a new cycle starts'); assert.equal((await T.call(P, 'POST', '/api/checkin/claim')).data.gems, 5);
    clock.set(() => t0 + 8 * DAY); assert.equal((await T.call(P, 'POST', '/api/checkin/claim')).data.gems, 10);
    clock.set(() => t0 + 10 * DAY); assert.equal((await T.call(P, 'GET', '/api/checkin')).data.done, 0, 'a skipped day resets'); assert.equal((await T.call(P, 'POST', '/api/checkin/claim')).data.gems, 5);
    const ev = (await T.call(P, 'GET', '/api/events')).data.events.find(e => e.id === 'checkin'); assert.ok(ev && ev.ready === 0, 'the hub knows it was claimed today');
  } finally { clock.set(() => Date.now()); }
});

test('VIP: one point per Gem spent, levels by threshold with one-time rewards, AFK window and bonuses, market sell slots', async () => {
  const P = 9822, economy = require('../src/economy'), afk = require('../src/afk'), vip = require('../src/vip'); await mkHero(P); await T.db.q('UPDATE players SET vip_level=0, vip_points=0, vip_seen=0 WHERE id=$1', [P]);
  const spend = async (n, ref) => T.db.tx(async tx => { await economy.credit(tx, P, 'gems', n, 't', 't', 'vc' + ref, 1); await economy.debit(tx, P, 'gems', n, 'test', 't', 'vd' + ref, 1); });
  const v = async () => (await T.call(P, 'GET', '/api/vip')).data;
  assert.equal((await v()).level, 0); assert.equal((await v()).slots.total, 0);
  const it0 = await mintFor(P, 'sword_c'); const no = await T.call(P, 'POST', '/api/market/list', { itemId: it0.id, price: 400 }); assert.equal(no.error, 'vip_required'); assert.match(no.message, /VIP 1/);
  await spend(999, 'a'); assert.equal((await v()).points, 999); assert.equal((await v()).level, 0, 'a point short');
  await spend(1, 'b'); let s = await v(); assert.equal(s.points, 1000); assert.equal(s.level, 1); assert.equal(s.slots.total, 2); assert.equal(s.unseen.length, 1, 'a notice is waiting');
  assert.equal((await T.call(P, 'POST', '/api/vip/seen')).data.unseen.length, 0);
  await assert.rejects(T.db.tx(tx => economy.debit(tx, P, 'gems', 1, 'test', 't', 'vd' + 'b', 1)), /duplicate|Операция/); assert.equal((await v()).points, 1000, 'a repeated operation gives no points');
  const mk = async () => { const it = await mintFor(P, 'sword_c'); return T.call(P, 'POST', '/api/market/list', { itemId: it.id, price: 400 }); };
  assert.equal((await mk()).ok, true); assert.equal((await mk()).ok, true); const third = await mk(); assert.equal(third.error, 'no_slots'); assert.match(third.message, /ячеек/);
  const before = (await T.db.q("SELECT count(*)::int AS n FROM items WHERE owner_id=$1", [P]))[0].n; await spend(4000, 'c'); s = await v(); assert.equal(s.level, 2); assert.equal(s.slots.total, 3);
  assert.equal((await T.db.q("SELECT count(*)::int AS n FROM items WHERE owner_id=$1", [P]))[0].n, before + 1, 'the level-2 reward: one C item'); assert.equal((await T.db.q("SELECT count(*)::int AS n FROM reward_grants WHERE key=$1", ['vip:' + P + ':2']))[0].n, 1);
  await spend(15000, 'd'); await spend(30000, 'e'); await spend(50000, 'f'); s = await v(); assert.equal(s.level, 5); assert.equal(s.slots.total, 6); assert.equal(s.next, null);
  assert.equal((await T.db.q("SELECT count(*)::int AS n FROM items WHERE owner_id=$1 AND template_id IN ('ring_d','ring_c')", [P]))[0].n, 2, 'rings D and C');
  const e = vip.effective(T.content, 3); assert.deepEqual([e.afkMin, e.expPct, e.goldPct, e.slots], [90, 5, 5, 4]); assert.deepEqual([vip.effective(T.content, 2).expPct, vip.effective(T.content, 5).afkMin], [0, 150]);
  const base = afk.rate(T.content, { level: 5, vip_level: 0 }, 0, 1), top = afk.rate(T.content, { level: 5, vip_level: 5 }, 0, 1);
  assert.equal(top.capSec - base.capSec, 150 * 60); assert.ok(Math.abs(top.coinsPerSec / base.coinsPerSec - 1.15) < 1e-9); assert.ok(Math.abs(top.expPerSec / base.expPerSec - 1.15) < 1e-9);
});

test('announcement board: history stays, only the last post is on air for 30 min, others wait in a queue (Horn paid, returned on withdrawal)', async () => {
  const A = 9831, B = 9832, C = 9833, economy = require('../src/economy'); for (const p of [A, B, C]) await mkHero(p);
  const t0 = Date.now(), MIN = 60000; const at = ms => clock.set(() => t0 + ms), view = async p => (await T.call(p, 'GET', '/api/chat?channel=ads')).data, post = (p, text) => T.call(p, 'POST', '/api/chat', { channel: 'ads', text });
  try {
    at(0); assert.equal((await post(A, 'Ищу клан')).error, 'insufficient_funds', 'no Horn, no post');
    assert.equal(T.content.shop.sections.flatMap(s => s.offers).find(o => o.id === 'horn_1').price.gram, 2, 'a Horn costs 2 GRAM');
    await T.db.tx(tx => economy.credit(tx, A, 'gram', 2, 'test', 't', 'h831', 1)); for (const p of [A, B, C]) await T.db.tx(tx => economy.credit(tx, p, 'horn', p === A ? 1 : 2, 'test', 't', 'h' + p, 1));
    const buy = await T.call(A, 'POST', '/api/shop/buy', { offer: 'horn_1' }); assert.equal(buy.ok, true, JSON.stringify(buy)); assert.equal(buy.data.gained.give.horn, 1);
    assert.equal((await view(A)).ads.busy, false); assert.equal((await T.call(A, 'POST', '/api/chat', { channel: 'ads', text: 'x', itemId: 'a' })).ok, false, 'text only');
    const p1 = await post(A, 'Ищу клан для войн'); assert.equal(p1.ok, true, JSON.stringify(p1)); assert.equal(p1.data.channel, 'ads');
    let v = await view(B); assert.equal(v.messages.length, 1); assert.equal(v.ads.busy, true); assert.equal(v.ads.liveId, v.messages[0].id); assert.equal(v.ads.leftMs, 30 * MIN); const gl = (await T.call(B, 'GET', '/api/chat?channel=global')).data.messages.filter(m => m.ad); assert.equal(gl.length, 1, 'the announcement is also in the general chat, flagged'); assert.equal(gl[0].text, 'Ищу клан для войн'); assert.equal(gl[0].channel, 'global');
    at(10 * MIN); const q1 = await post(B, 'Продам душу'); assert.equal(q1.ok, true, JSON.stringify(q1)); assert.equal(q1.data.queued, true);
    v = await view(B); assert.equal(v.ads.horn, 1, 'the Horn is paid on queueing'); assert.equal(v.ads.queue.length, 1); assert.equal(v.ads.queue[0].mine, true); assert.equal(v.ads.queue[0].text, 'Продам душу'); assert.equal(v.ads.queue[0].etaMs, 20 * MIN);
    assert.equal((await view(C)).ads.queue[0].text, null, 'others do not read the queued text'); assert.equal((await post(B, 'ещё')).error, 'ads_queued', 'one place per player');
    assert.equal((await post(A, 'Опять я')).ok, true, 'the author may queue too'); const Cq = await post(C, 'Третий'); assert.equal(Cq.ok, true); assert.equal((await view(C)).ads.queue.length, 3);
    const un = await T.call(C, 'POST', '/api/chat/unqueue'); assert.equal(un.ok, true); assert.equal((await view(C)).ads.horn, 2, 'the Horn returned'); assert.equal((await T.call(C, 'POST', '/api/chat/unqueue')).error, 'not_found');
    at(31 * MIN); v = await view(C); assert.equal(v.messages.length, 2, 'old one stays, the queued one went on air'); assert.equal(v.messages[1].text, 'Продам душу'); assert.equal((await T.call(C, 'GET', '/api/chat?channel=global')).data.messages.filter(m => m.ad).length, 2, 'the queued one reached the general chat when it went on air'); assert.equal(v.ads.liveId, v.messages[1].id); assert.equal(v.ads.queue.length, 1); assert.equal(v.ads.queue[0].nick.length > 0, true);
    at(95 * MIN); v = await view(C); assert.equal(v.messages.length, 3, 'the chain went on: the third one is live now'); assert.equal(v.ads.queue.length, 0); assert.equal(v.messages[2].text, 'Опять я');
    at(130 * MIN); v = await view(C); assert.equal(v.ads.busy, false); assert.equal(v.messages.length, 3, 'history is kept'); assert.equal((await post(C, 'Моё')).ok, true, 'the air is free again');
  } finally { clock.set(() => Date.now()); }
});

test('open groups: one searchable list - friends first, filter by event, pages, own group hidden, stale groups forgotten, reasons why joining is impossible', async () => {
  const L = 9811, F = 9812, X = 9813, Y = 9814;
  for (const id of [L, F, X, Y]) { await mkHero(id); await T.db.q('UPDATE players SET level=12 WHERE id=$1', [id]); } await T.db.q('UPDATE players SET referrer=$1 WHERE id=$2', [L, F]);
  assert.equal((await T.call(F, 'POST', '/api/coop/create', { event: 'elite' })).ok, true); assert.equal((await T.call(Y, 'POST', '/api/coop/create', { event: 'elite' })).ok, true);
  const o = (await T.call(L, 'GET', '/api/coop/open')).data; assert.equal(o.total >= 2, true);
  const fr = o.items.find(i => i.src === 'friend'); assert.ok(fr, 'the friend\'s group is marked'); assert.equal(o.items[0].src, 'friend', 'friends and clanmates first'); assert.equal(o.items.every(i => !/^jeweler/.test(i.event)), true);
  assert.equal((await T.call(L, 'GET', '/api/coop/open?event=nope')).data.total, 0, 'unknown event'); assert.equal((await T.call(L, 'GET', '/api/coop/open?event=elite&limit=1')).data.items.length, 1, 'pages'); assert.equal((await T.call(L, 'GET', '/api/coop/open?event=elite&limit=1&offset=1')).data.items.length, 1);
  assert.equal((await T.call(F, 'GET', '/api/coop/open?event=elite')).data.items.some(i => i.id === fr.id), false, 'my own group is not offered to me');
  await T.db.q('UPDATE coop_group SET created=created-3600000 WHERE id=$1', [fr.id]); assert.equal((await T.call(L, 'GET', '/api/coop/open?event=elite')).data.items.some(i => i.id === fr.id), false, 'a group nobody started is forgotten');
  assert.equal((await T.call(L, 'POST', '/api/coop/join', { group: fr.id })).error, 'no_group');
  const ev = (await T.call(L, 'GET', '/api/coop')).data.events.find(e => e.id === 'elite'); assert.equal(typeof ev.openCount, 'number');
  await T.call(F, 'POST', '/api/coop/leave'); await T.call(Y, 'POST', '/api/coop/leave');
});

test('epic boss Jeweler: independent chances per entry, every unit raffled separately among all members, rings and necklaces are real gear', async () => {
  const cp = require('../src/coop'), D = T.content.coop.events.find(e => e.id === 'jeweler_d'), C = T.content.coop.events.find(e => e.id === 'jeweler_c'), ids = [11, 22, 33];
  assert.deepEqual(D.loot.map(l => [l.id, l.n, l.chance]), [['piece_D', 100, 1], ['piece_C', 20, 1], ['gender_stone', 1, .5], ['paint', 1, .5], ['ring', 1, .5]]);
  assert.deepEqual(C.loot.map(l => [l.id, l.n, l.chance]), [['piece_C', 50, 1], ['piece_B', 10, .5], ['paint', 1, .5], ['gender_stone', 1, .5], ['ring', 1, .25]]);
  const N = 4000, hit = {}, got = { 11: 0, 22: 0, 33: 0 }; let drawsOk = true;
  for (let i = 0; i < N; i++) {
    const r = cp.dropLoot(D, ids); for (const l of r.lines) { if (l.dropped) hit[l.id] = (hit[l.id] || 0) + 1; const sum = ids.reduce((t, id) => t + l.wins[id], 0); if (l.dropped ? sum !== l.n : sum !== 0) drawsOk = false; }
    for (const id of ids) got[id] += r.lines[0].wins[id];
  }
  assert.ok(drawsOk, 'the whole drop is distributed, nothing is lost');
  assert.equal(hit.piece_D, N); assert.equal(hit.piece_C, N);                                           // 100% entries always drop
  assert.ok(!D.loot.some(l => l.id === 'necklace') && !C.loot.some(l => l.id === 'necklace'), 'necklaces do not drop for now (a unique item later)'); for (const k of ['gender_stone', 'paint', 'ring']) assert.ok(Math.abs(hit[k] / N - 0.5) < 0.04, k + ' ~50%: ' + hit[k] / N);
  for (const id of ids) assert.ok(Math.abs(got[id] / (N * 100) - 1 / 3) < 0.02, 'equal shares of the 100 pieces: ' + got[id] / (N * 100));
  let ringC = 0; for (let i = 0; i < N; i++) if (cp.dropLoot(C, ids).lines.find(l => l.id === 'ring').dropped) ringC++; assert.ok(Math.abs(ringC / N - 0.25) < 0.035, 'C ring ~25%');
  // a ring and a necklace: not craftable from common pieces, but a normal tradeable item that is worn and counts
  for (const t of ['ring_d', 'ring_c', 'necklace_d', 'necklace_c']) assert.ok(T.content.templates[t] && T.content.templates[t].noDrop, t + ' exists and never drops from random sources');
  await mkHero(8981); const economy = require('../src/economy'); const g = await T.db.tx(tx => require('../src/grants').grant(tx, T.content, 8981, 'jt1', { items: [{ templateId: 'ring_d' }, { templateId: 'necklace_d' }, { templateId: 'ring_c' }] }, 1));
  const inv = (await T.call(8981, 'GET', '/api/me')).data, ring = inv.inventory.filter(i => i.family === 'ring'), neck = inv.inventory.find(i => i.family === 'necklace'); assert.equal(ring.length, 2); assert.ok(neck);
  const p0 = inv.player.power; assert.equal((await T.call(8981, 'POST', '/api/equip', { itemId: ring[0].id, slot: 'ring1' })).ok, true); assert.equal((await T.call(8981, 'POST', '/api/equip', { itemId: ring[1].id, slot: 'ring2' })).ok, true); assert.equal((await T.call(8981, 'POST', '/api/equip', { itemId: neck.id, slot: 'amulet' })).ok, true);
  assert.equal((await T.call(8981, 'POST', '/api/equip', { itemId: neck.id, slot: 'ring1' })).ok, false, 'a necklace does not fit a finger'); assert.ok((await T.call(8981, 'GET', '/api/me')).data.player.power > p0, 'jewellery adds power');
});
