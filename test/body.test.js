// Body sliders / enemy size: server-side validation and storage
const test = require('node:test');
const assert = require('node:assert/strict');
const { boot, HERO } = require('./helpers');
const { normalizeSliders, normalizeScale } = require('../src/bodyshape');

let T;
test.before(async () => { T = await boot(); });
test.after(async () => { await T.close(); });

test('player sliders are clamped to the allowed range, defaults are not stored, unknown segments are dropped', () => {
  const r = normalizeSliders(T.content, { Head: [0, 1], Body: [0.5, 0.5], Nope: [1, 1], Hand: [0.4, 0.55] }, 'player');
  assert.deepEqual(r, { Head: [0.3, 0.7], Hand: [0.4, 0.55] });
  assert.throws(() => normalizeSliders(T.content, { Head: 'big' }, 'player'), /Неверное значение/);
  assert.throws(() => normalizeSliders(T.content, { Head: [NaN, 0.5] }, 'player'), /Неверное значение/);
  assert.deepEqual(normalizeSliders(T.content, { Head: [0, 1] }, 'enemy'), { Head: [0, 1] });   // bosses use the full range
  assert.throws(() => normalizeSliders(T.content, { Nope: [0.5, 1] }, 'enemy', true), /Неизвестная/);
});

test('enemy size multiplier is clamped; 1 means "unchanged"', () => {
  assert.equal(normalizeScale(T.content, 1), undefined); assert.equal(normalizeScale(T.content, 9), 3); assert.equal(normalizeScale(T.content, 0.1), 0.5); assert.equal(normalizeScale(T.content, 1.456), 1.46);
  assert.throws(() => normalizeScale(T.content, 'x'), /Неверный размер/);
});

test('hero creation stores validated sliders and they reach /api/me and the battle snapshot', async () => {
  const r = await T.call(2001, 'POST', '/api/hero/create', { ...HERO('guardian'), sliders: { Head: [0.9, 0.9], Body: [0.6, 0.4], Evil: [1, 1] } });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.data.hero.sliders, { Head: [0.7, 0.7], Body: [0.6, 0.4] });
  const w = await T.call(2002, 'POST', '/api/hero/create', HERO('guardian'));
  assert.equal(w.data.hero.sliders, undefined);                           // no sliders -> nothing stored
  const bad = await T.call(2003, 'POST', '/api/hero/create', { ...HERO('guardian'), sliders: { Head: [1] } });
  assert.equal(bad.ok, false);
});

test('boss content with a bad slider or size fails fast at load time', () => {
  const content = require('../src/content');
  const fs = require('fs'), path = require('path'), os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'content-'));
  for (const f of fs.readdirSync(path.join(__dirname, '..', 'src', 'content'))) fs.copyFileSync(path.join(__dirname, '..', 'src', 'content', f), path.join(dir, f));
  const b = JSON.parse(fs.readFileSync(path.join(dir, 'bosses.json'), 'utf8')); b.stages[0].bosses[0].appearance.sliders = { Nope: [1, 1] };
  fs.writeFileSync(path.join(dir, 'bosses.json'), JSON.stringify(b));
  assert.throws(() => content.load(dir), /Неизвестная часть тела/);
});

test('committed bosses use items that exist in the committed export and valid colours', () => {
  const fs = require('fs'), path = require('path');
  const { toManifest } = require('../public/rigmanifest'), { bossProblems } = require('../src/bossCheck');
  const man = {};
  for (const [bt, dir] of [['Male', 'male'], ['Female', 'female']]) { try { man[bt] = toManifest(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'public', 'assets', dir, 'rig', 'rig.json'), 'utf8'))); } catch (e) { } }
  assert.deepEqual(bossProblems(T.content, man), []);
});

test('enemy appearance: style must be melee or caster, magic a hex colour', () => {
  const fs = require('fs'), os = require('os'), path = require('path'), cp = require('child_process');
  const src = path.join(__dirname, '..', 'src', 'content'), tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-'));
  for (const f of fs.readdirSync(src)) fs.copyFileSync(path.join(src, f), path.join(tmp, f));
  const b = JSON.parse(fs.readFileSync(path.join(tmp, 'bosses.json'), 'utf8')); const boss = b.stages[0].bosses[0];
  const run = () => cp.spawnSync(process.execPath, ['-e', `require(${JSON.stringify(path.join(__dirname, '..', 'src', 'content.js'))}).load(${JSON.stringify(tmp)})`], { encoding: 'utf8' });
  boss.appearance.style = 'caster'; boss.appearance.magic = '#44aaff'; fs.writeFileSync(path.join(tmp, 'bosses.json'), JSON.stringify(b));
  assert.equal(run().status, 0, run().stderr);
  boss.appearance.style = 'wizard'; fs.writeFileSync(path.join(tmp, 'bosses.json'), JSON.stringify(b));
  assert.notEqual(run().status, 0);
});

test('reset: disabled by default, wipes the character when ALLOW_RESET=1 and lets it be created again', async () => {
  const u = 2101;
  assert.equal((await T.call(u, 'POST', '/api/hero/create', HERO('guardian'))).ok, true);
  const denied = await T.call(u, 'POST', '/api/hero/reset'); assert.equal(denied.ok, false); assert.equal(denied.status, 403);
  process.env.ALLOW_RESET = '1';
  try {
    const me0 = await T.call(u, 'GET', '/api/me'); assert.equal(me0.data.canReset, true); assert.ok(me0.data.inventory.length > 0);
    const r = await T.call(u, 'POST', '/api/hero/reset'); assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.data.player.heroCreated, false); assert.equal(r.data.inventory.length, 0);
    const again = await T.call(u, 'POST', '/api/hero/create', HERO('berserker', 'Female')); assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.data.player.cls, 'berserker'); assert.ok(again.data.inventory.length > 0);
  } finally { delete process.env.ALLOW_RESET; }
  assert.equal((await T.call(u, 'GET', '/api/me')).data.canReset, false);
});

test('a finished battle can be fetched again by its owner (replay), nobody else can read it', async () => {
  const u = 2201;
  assert.equal((await T.call(u, 'POST', '/api/hero/create', HERO('guardian'))).ok, true);
  const bl = await T.call(u, 'GET', '/api/bosses'); const boss = bl.data.flatMap(s => s.bosses).find(b => b.unlocked);
  const f = await T.call(u, 'POST', '/api/battle/pve', { bossId: boss.id }); assert.equal(f.ok, true, JSON.stringify(f));
  const h = await T.call(u, 'GET', '/api/history/battles'); assert.equal(h.data[0].id, f.data.battle.id);
  const r = await T.call(u, 'GET', '/api/battle?id=' + f.data.battle.id); assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.data.battle.log, f.data.battle.log); assert.equal(r.data.battle.seed, f.data.battle.seed); assert.deepEqual(r.data.battle.fighters, f.data.battle.fighters);
  assert.equal((await T.call(u + 1, 'GET', '/api/battle?id=' + f.data.battle.id)).status, 404);
  assert.equal((await T.call(u, 'GET', '/api/battle?id=nope')).ok, false);
});

test('nickname: required, filtered, unique; telegram name stays separate', async () => {
  const H = (nick) => ({ ...HERO('guardian'), nick });
  for (const bad of [undefined, '', 'ab', '@vasya', 'x'.repeat(17), 'Fuck_you', 'Хуй', 'h u y', 'Рыцарь 88', 'Admin', 'Аdmin', '😀😀😀', '12345', 'a<b>c']) {
    const r = await T.call(3001, 'POST', '/api/hero/create', H(bad)); assert.equal(r.ok, false, String(bad)); assert.equal(r.error, 'bad_nick', String(bad));
  }
  const ok = await T.call(3001, 'POST', '/api/hero/create', H('Рыцарь_88')); assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.data.player.name, 'Рыцарь_88'); assert.ok(ok.data.player.tgName);
  const dup = await T.call(3002, 'POST', '/api/hero/create', H('рыцарь-88')); assert.equal(dup.error, 'nick_taken');
  const chk = await T.call(3002, 'GET', '/api/nick/check?nick=' + encodeURIComponent('Рыцарь_88')); assert.equal(chk.data.ok, false);
  assert.equal((await T.call(3002, 'GET', '/api/nick/check?nick=Free_one')).data.ok, true);
  assert.equal((await T.call(3002, 'POST', '/api/hero/create', H('Free_one'))).ok, true);
  const lb = await T.call(3001, 'GET', '/api/leaderboard'); assert.ok(lb.data.some(r => r.name === 'Рыцарь_88'));
});
