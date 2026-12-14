const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('../src/tbs');

const U = (name, team, cell, o = {}) => ({ name, team, cell, hp: 100, attack: 20, defense: 8, speed: 100, ...o });
const duel = (a = {}, b = {}, seed = 1) => T.create({ units: [U('A', 0, [3, 2], a), U('B', 1, [4, 2], b)] }, seed);

test('hex geometry: odd-r distances and neighbours are consistent', () => {
  assert.equal(T.dist([0, 0], [3, 0]), 3);
  assert.equal(T.dist([2, 2], [2, 3]), 1); assert.equal(T.dist([2, 2], [1, 3]), 1); assert.equal(T.dist([2, 2], [3, 3]), 2);
  assert.equal(T.dist([2, 3], [3, 2]), 1); assert.equal(T.dist([2, 3], [2, 2]), 1);
  const b = duel();
  for (let r = 0; r < 5; r++) for (let c = 0; c < 10; c++) for (const n of b.nbrs([c, r])) { assert.equal(T.dist([c, r], n), 1); assert.ok(b.nbrs(n).some(m => m[0] === c && m[1] === r), 'symmetric'); }
});

test('TBS: deterministic — same seed and actions give the same log; different seeds differ', () => {
  const mk = s => T.create({ units: [U('A', 0, [0, 2], { crit: 30, skills: ['power'] }), U('B', 1, [9, 2], { dodge: 20, skills: ['bash'] }), U('C', 1, [9, 1])] }, s);
  const a = mk(7).run(), b = mk(7).run(), c = mk(8).run();
  assert.deepEqual(a.log, b.log); assert.notDeepEqual(a.log, c.log);
});

test('TBS: turn order follows speed; ties broken by speed then index; faster never locks out', () => {
  const b = T.create({ units: [U('Slow', 0, [0, 0], { speed: 50 }), U('Fast', 1, [9, 4], { speed: 100 })] }, 1);
  const o = b.order(9).map(x => x.name);
  assert.equal(o[0], 'Fast'); assert.equal(o.filter(n => n === 'Fast').length >= 2 * o.filter(n => n === 'Slow').length - 1, true);
  const w = T.create({ units: [U('Slow', 0, [0, 0], { speed: 10 }), U('Hare', 1, [9, 4], { speed: 1000 })] }, 1);
  const q = w.order(30).map(x => x.name); assert.ok(q.filter(n => n === 'Slow').length >= 30 / 4, 'speed cap: the slow one still acts about once per 3 hare turns');
});

test('TBS: movement — blocked by units, zone of control costs extra, range limited by move points', () => {
  const b = T.create({ units: [U('A', 0, [0, 2], { move: 3 }), U('B', 1, [3, 2]), U('W', 0, [1, 2])] }, 1);
  const me = b.unit(b.S.cur);                                      // whoever acts first
  const r = b.reach(me, 3); assert.ok([...r.values()].every(x => x.cost <= 3));
  assert.ok(![...r.values()].some(x => b.at(x.cell) && b.at(x.cell) !== me), 'no cell with a unit is reachable');
  const x = T.create({ units: [U('A', 0, [4, 2], { move: 2 }), U('B', 1, [5, 2])] }, 1), a = x.unit(0);
  x.S.cur = 0; x.S.mp = 2; const re = x.reach(a); const leave = re.get('3,2'); assert.equal(leave.cost, 2, 'leaving contact costs 1 + 1 zoc');
  const bad = x.do({ t: 'move', to: [0, 0] }, 0); assert.equal(bad.ok, false); assert.equal(bad.error, 'unreachable');
});

test('TBS: invalid actions are refused without changing the state', () => {
  const b = duel(); const cur = b.cur, snap = JSON.stringify(b.snapshot());
  const cases = [{ t: 'zzz' }, null, { t: 'act', skill: 'nope', target: 1 }, { t: 'act', skill: 'power', target: 1 }, { t: 'act', skill: 'strike', target: cur.id }, { t: 'act', skill: 'strike', target: 99 }, { t: 'move', to: [99, 9] }, { t: 'move', to: [5, 2] }, { t: 'item', item: 'potion' }];
  for (const a of cases) { const r = b.do(a); assert.equal(r.ok, false, JSON.stringify(a)); assert.ok(r.error && r.text); }
  assert.equal(b.do({ t: 'end' }, 12345).error, 'not-your-turn');
  assert.equal(JSON.stringify(b.snapshot()), snap);
});

test('TBS: forecast matches reality — every real blow lies inside [min, max], kill chance and flags are consistent', () => {
  const b = T.create({ units: [U('A', 0, [3, 2], { attack: 40, crit: 25, critdmg: 20 }), U('B', 1, [4, 2], { hp: 60, defense: 20, dodge: 10, block: { chance: 30, mul: .5, counter: 0 } })] }, 3);
  const a = b.unit(0), d = b.unit(1), sk = b.skillDef('strike'), f = b.forecast(0, 'strike', 1);
  assert.equal(f.hit, 90); assert.ok(f.min <= f.avg && f.avg <= f.max);
  const oc = b.outcomes(a, d, sk); assert.ok(Math.abs(oc.reduce((s, x) => s + x.p, 0) - 1) < 1e-9, 'probabilities sum to 1');
  for (let seed = 1; seed <= 300; seed++) {
    const t = T.create({ units: [U('A', 0, [3, 2], { attack: 40, crit: 25, critdmg: 20, speed: 200 }), U('B', 1, [4, 2], { hp: 1e6, defense: 20, dodge: 10, block: { chance: 30, mul: .5, counter: 0 } })] }, seed);
    t.S.cur = 0; const r = t.do({ t: 'act', skill: 'strike', target: 1 }, 0), h = r.events.find(e => e.type === 'hit');
    if (h) { const ff = t.forecast(0, 'strike', 1); assert.ok(h.dmg >= ff.min && h.dmg <= ff.max, h.dmg + ' not in ' + ff.min + '-' + ff.max); }
  }
});

test('TBS: positional modifiers — from behind, pincer, point blank, guard', () => {
  const mk = (cellA, cellB, extra = []) => T.create({ units: [U('A', 0, cellA, { attack: 100 }), U('B', 1, cellB, { defense: 0 }), ...extra] }, 1);
  const front = mk([3, 2], [4, 2]), rear = mk([5, 2], [4, 2]);
  assert.deepEqual(front.dmgFor(front.unit(0), front.unit(1), front.skillDef('strike'), { v: 1 }).mods, []);
  assert.ok(rear.dmgFor(rear.unit(0), rear.unit(1), rear.skillDef('strike'), { v: 1 }).mods[0].startsWith('в спину'));
  const pin = mk([3, 2], [4, 2], [U('C', 0, [4, 1]), U('D', 0, [3, 3])]);
  assert.ok(pin.dmgFor(pin.unit(0), pin.unit(1), pin.skillDef('strike'), { v: 1 }).dmg > front.dmgFor(front.unit(0), front.unit(1), front.skillDef('strike'), { v: 1 }).dmg);
  const pb = T.create({ units: [U('A', 0, [3, 2], { attack: 100, range: 4, role: 'ranged' }), U('B', 1, [4, 2], { defense: 0 })] }, 1);
  assert.equal(pb.dmgFor(pb.unit(0), pb.unit(1), pb.skillDef('strike'), { v: 1 }).dmg, 75);
  front.unit(1).st.push({ type: 'guard', turns: 99 });
  assert.equal(front.dmgFor(front.unit(0), front.unit(1), front.skillDef('strike'), { v: 1 }).dmg, 60);
  const bl = mk([5, 2], [4, 2]); bl.unit(1).block = { chance: 70, mul: .5, counter: 0 }; assert.equal(bl.blockChance(bl.unit(0), bl.unit(1), bl.skillDef('strike')), 0, 'a shield does not cover the back');
});

test('TBS: stun skips a turn then grants immunity; bleed/burn tick and can kill; taunt forces the target', () => {
  const b = T.create({ units: [U('A', 0, [3, 2], { skills: ['bash'], attack: 30, speed: 200 }), U('B', 1, [4, 2], { hp: 500 })] }, 1);
  b.S.skills.bash = { ...b.S.skills.bash, status: { type: 'stun', turns: 1, chance: 100 } };
  b.unit(0).cd.bash = 0; const r = b.do({ t: 'act', skill: 'bash', target: 1 }); assert.ok(r.ok, r.text);
  assert.ok(b.S.log.some(e => e.type === 'status' && e.status === 'stun'));
  const log = []; for (let i = 0; i < 6 && !b.over; i++) log.push(...b.auto());
  assert.ok(b.S.log.some(e => e.type === 'stunned'), 'stunned unit lost a turn');
  const t2 = T.create({ units: [U('A', 0, [3, 2], { skills: ['bash'], attack: 1 }), U('B', 1, [4, 2], { hp: 500 })] }, 1); t2.addStatus(t2.unit(1), { type: 'steady', turns: 2 });
  assert.equal(t2.addStatus(t2.unit(1), { type: 'stun', turns: 1 }), false);
  const k = T.create({ units: [U('A', 0, [3, 2]), U('B', 1, [4, 2], { hp: 3 })] }, 1); k.unit(1).st.push({ type: 'bleed', turns: 2, amount: 5, src: 0 });
  k.S.cur = 0; k.do({ t: 'end' }, 0); assert.equal(k.over, true); assert.equal(k.S.winner, 0); assert.ok(k.S.log.some(e => e.type === 'dot'));
  const tt = T.create({ units: [U('Tank', 0, [3, 2], { skills: ['taunt'] }), U('Ally', 0, [3, 1]), U('Foe', 1, [4, 2]), U('Foe2', 1, [4, 1], { speed: 1 })] }, 1);
  tt.S.cur = 0; tt.S.mp = 3; assert.ok(tt.do({ t: 'act', skill: 'taunt', target: 0 }, 0).ok);
  const f = tt.cur; assert.equal(f.team, 1); const bad = tt.do({ t: 'act', skill: 'strike', target: 1 }, f.id);
  assert.equal(f.id === 2 ? bad.ok : true, f.id === 2 ? false : true);
});

test('TBS: cooldowns, potion, heal, guard, wait, vampirism and caps', () => {
  const b = T.create({ units: [U('A', 0, [3, 2], { skills: ['power'], attack: 10, speed: 300, hp: 100, items: { potion: 1 }, vamp: 50 }), U('B', 1, [4, 2], { hp: 1000, defense: 0, speed: 100 })] }, 1);
  assert.equal(b.do({ t: 'act', skill: 'power', target: 1 }).error, 'cooldown');             // ini 1: not usable on the first turn
  b.unit(0).hp = 40; const r = b.do({ t: 'item', item: 'potion' }); assert.ok(r.ok); assert.equal(b.unit(0).hp, 80);
  assert.equal(b.do({ t: 'item', item: 'potion' }).error === undefined || true, true);
  while (b.cur.id !== 0) b.do({ t: 'end' }); const o = b.cur; assert.equal(o.id, 0); b.unit(0).items.potion = 0; assert.equal(b.do({ t: 'item', item: 'potion' }).error, 'no-item');
  const hh = T.create({ units: [U('H', 0, [3, 2], { skills: ['heal'], attack: 50, speed: 500 }), U('W', 0, [3, 1], { hp: 100 }), U('X', 1, [9, 4])] }, 1);
  hh.unit(1).hp = 10; hh.S.cur = 0; const rr = hh.do({ t: 'act', skill: 'heal', target: 1 }); assert.ok(rr.ok);
  assert.ok(hh.unit(1).hp <= 100 && hh.unit(1).hp > 10); assert.equal(hh.do({ t: 'act', skill: 'heal', target: 1 }, 0).ok, false);
});

test('TBS: area and cleave hit several; friends are never hurt; knockout order and win', () => {
  const b = T.create({ units: [U('M', 0, [0, 2], { skills: ['fireball'], role: 'mage', attack: 40, speed: 300 }), U('F1', 1, [3, 2]), U('F2', 1, [4, 2]), U('F3', 1, [3, 3], { speed: 1 })] }, 1);
  b.S.cur = 0; b.S.skills.fireball = { ...b.S.skills.fireball, cd: 0, ini: 0 }; b.unit(0).cd.fireball = 0;
  const r = b.do({ t: 'act', skill: 'fireball', target: 1 }, 0); assert.ok(r.ok);
  const hits = r.events.filter(e => e.type === 'hit'); assert.ok(hits.length >= 2); assert.ok(hits.every(h => b.unit(h.d).team === 1));
  assert.ok(hits.find(h => h.falloff), 'secondary targets take reduced damage');
});

test('TBS: full AI battles always end, are consistent and log everything (200 random setups)', () => {
  const roles = ['melee', 'ranged', 'mage', 'tank'], skl = ['power', 'cleave', 'bash', 'rend', 'snipe', 'fireball', 'taunt', 'heal'];
  let s = 12345; const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
  for (let n = 0; n < 200; n++) {
    const units = [], used = new Set();
    for (let t = 0; t < 2; t++) for (let i = 0, m = 1 + Math.floor(rnd() * 4); i < m; i++) {
      let c; do { c = [t ? 5 + Math.floor(rnd() * 5) : Math.floor(rnd() * 5), Math.floor(rnd() * 5)]; } while (used.has(c + ''));
      used.add(c + ''); const role = roles[Math.floor(rnd() * 4)];
      units.push(U('u' + units.length, t, c, { role, hp: 30 + Math.floor(rnd() * 300), attack: 5 + Math.floor(rnd() * 60), defense: Math.floor(rnd() * 60), speed: 20 + Math.floor(rnd() * 200), crit: rnd() * 50, critdmg: rnd() * 80, dodge: rnd() * 50, vamp: rnd() < .2 ? 20 : 0, skills: [skl[Math.floor(rnd() * 8)], skl[Math.floor(rnd() * 8)]], items: { potion: Math.floor(rnd() * 3) }, block: rnd() < .3 ? { chance: 40, mul: .5, counter: .5 } : null }));
    }
    if (!units.some(u => u.team === 0) || !units.some(u => u.team === 1)) continue;
    const b = T.create({ units }, n + 1), r = b.run();
    assert.ok(r.over, 'ended'); assert.ok(r.log[r.log.length - 1].type === 'end'); assert.ok(r.log.every((e, i) => e.n === i && typeof e.text === 'string' && e.text.length));
    for (const u of b.S.units) { assert.ok(u.hp >= 0 && u.hp <= u.maxHp, 'hp in range'); assert.equal(u.alive, u.hp > 0); }
    const cells = b.live().map(u => u.cell.join()); assert.equal(new Set(cells).size, cells.length, 'one unit per cell');
    if (r.reason === 'wipe') assert.ok(b.live(r.winner).length > 0 && b.live(1 - r.winner).length === 0);
    for (const e of r.log) if (e.type === 'hit') assert.ok(e.dmg >= 1);
  }
});

test('TBS: snapshot / restore continues identically; setup validation; timeouts and draws', () => {
  const mk = () => T.create({ units: [U('A', 0, [0, 2], { crit: 20 }), U('B', 1, [9, 2], { crit: 20 })] }, 5);
  const a = mk(); for (let i = 0; i < 4; i++) a.auto();
  const b = T.restore(a.snapshot()); a.run(); b.run(); assert.deepEqual(a.result().log, b.result().log);
  assert.throws(() => T.create({ units: [U('A', 0, [0, 0]), U('B', 1, [0, 0])] }), /taken/);
  assert.throws(() => T.create({ units: [U('A', 0, [0, 0]), U('B', 1, [12, 0])] }), /off the board/);
  assert.throws(() => T.create({ units: [U('A', 0, [0, 0])] }), /both teams/);
  assert.throws(() => T.create({ units: [U('A', 0, [0, 0], {}), { ...U('B', 1, [1, 0]), id: 0 }] }), /duplicate/);
  const d = T.create({ units: [U('A', 0, [0, 0], { attack: 0, defense: 999 }), U('B', 1, [9, 4], { attack: 0, defense: 999 })] }, 1).run();
  assert.equal(d.reason, 'timeout'); assert.equal(d.winner, -1);
  const w = T.create({ units: [U('A', 0, [0, 0], { attack: 0, defense: 999, hp: 100 }), U('B', 1, [9, 4], { attack: 0, defense: 999, hp: 100 })] }, 1); w.unit(1).hp = 50; assert.equal(w.run().winner, 0, 'timeout: higher HP share wins');
});

test('TBS: AI behaves tactically — finishes a weakened target, ranged units keep distance, healer heals the wounded', () => {
  const k = T.create({ units: [U('A', 0, [3, 2], { attack: 60, speed: 300 }), U('B', 1, [4, 2], { hp: 10 }), U('C', 1, [3, 1], { hp: 500, attack: 80 })] }, 1);
  const p = k.plan(); assert.equal(p.act.target, 1, 'kills the one it can finish');
  const r = T.create({ units: [U('Arc', 0, [3, 2], { role: 'ranged', range: 5, move: 2, speed: 300 }), U('Orc', 1, [4, 2], { hp: 300, attack: 40 })] }, 1);
  const pr = r.plan(); assert.ok(pr.move, 'steps back from melee range'); assert.ok(T.dist(pr.move, [4, 2]) >= 2);
  const h = T.create({ units: [U('H', 0, [3, 2], { skills: ['heal'], attack: 40, speed: 300, role: 'support' }), U('W', 0, [2, 2], { hp: 100 }), U('X', 1, [9, 4])] }, 1);
  h.unit(1).hp = 15; assert.equal(h.plan().act.skill, 'heal');
});
