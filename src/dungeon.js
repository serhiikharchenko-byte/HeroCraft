// Tunnel run (PvE dungeon): floors in a row, one enemy each, the hero's HP carries over. The server owns the whole run:
// the client only asks "fight the next floor" and replays the returned battle log. Loot is banked in the run and paid
// once (reward_grants key) when the run ends: leave (all), clear (all), death (coins/exp x loseKeep, no items/runes).
const crypto = require('crypto');
const { GameError } = require('./errors');
const { power } = require('./stats');
const { simulate } = require('./battle');
const { newSeed, randInt, weighted } = require('./rng');
const rnd = (a, b) => a + Math.random() * (b - a);
const players = require('./players');
const combat = require('./combat');

const scale = (cfg, f, key) => Math.max(1, Math.round(cfg.base[key] * Math.pow(cfg.growth[key], f - 1)));
const tierOf = (content, id) => content.dungeon.tiers.find(t => t.id === id) || null;
const tierIdx = (content, id) => content.dungeon.tiers.findIndex(t => t.id === id);
// position `pos` (1..tier.floors) of a tier: template floor `tf` picks the enemy / helpers / elite, `lvl` (a real number) the strength
function floorInfo(content, tierId, pos) {
  const T = tierOf(content, tierId); return build(content, T.map[pos - 1], T.from + (pos - 1) * T.step, pos, pos >= T.floors);
}
const templateInfo = (content, f) => build(content, f, f, f, f >= content.dungeon.floors);          // the plain template floor (used by the content tests)
function build(content, tf, lvl, pos, boss) {
  const d = content.dungeon, f = tf, elite = !boss && d.eliteEvery > 0 && tf % d.eliteEvery === 0;
  const mult = boss ? d.boss.mult : elite ? d.eliteMult : 1;
  const stats = {}; for (const k of Object.keys(d.base)) stats[k] = scale(d, lvl, k);
  for (const k of ['hp', 'attack']) stats[k] = Math.round(stats[k] * mult);
  const byId = id => d.enemies.find(e => e.id === id), R = d.roster && d.roster.floors;
  const mod = (st, e) => { const o = { ...st }; for (const [k, m] of Object.entries((e && e.mods) || {})) if (o[k] !== undefined) o[k] = Math.max(1, Math.round(o[k] * m)); return o; };          // the creature's own character on top of the floor's stats
  const def = boss ? d.boss : elite ? d.elite : (R && byId(R[f])) || d.enemies[(f - 1) % d.enemies.length];
  const base = mod(stats, def);
  const G = d.groups, helpers = ((G && G.floors[f]) || []).map((ei, k) => {          // helpers fight beside the main enemy: the floor's stats, weakened
    const e = byId(ei); let hs = {}; for (const key of Object.keys(d.base)) hs[key] = Math.max(1, Math.round(scale(d, lvl, key) * (G.helperMult[key] || 1)));
    hs = mod(hs, e);
    return { id: 'dungeon:' + pos + ':h' + k, name: e.name, lines: e.lines || null, level: pos, stats: hs, power: power(content, hs), appearance: { v: 2, ...e.appearance, colors: e.appearance.colors || {} } };
  });
  return { floor: pos, boss, elite, name: def.name, lines: def.lines || null, stats: base, power: power(content, base), appearance: { v: 2, ...def.appearance, colors: def.appearance.colors || {} }, level: pos, helpers };
}
const rewardOf = (content, tierId, pos, coinsRoll) => { const r = content.dungeon.reward, T = tierOf(content, tierId), tf = T.map[pos - 1], lvl = T.from + (pos - 1) * T.step, k = (1 + content.dungeon.groups.rewardPerHelper * (((content.dungeon.groups.floors[tf]) || []).length)) * T.rewardMult;
  return { coins: Math.round(coinsRoll * Math.pow(r.coinsGrowth, lvl - 1) * k), exp: Math.round(r.exp * Math.pow(r.expGrowth, lvl - 1) * k) }; };
const floorReward = (content, tierId, pos) => { const r = content.dungeon.reward; return rewardOf(content, tierId, pos, randInt(r.coins[0], r.coins[1])); };

const state = (content, r) => r && ({ uses: r.uses, useLimit: content.dungeon.consumables.useLimit, buffs: r.buffs, cons: r.cons, tier: r.tier, floor: r.floor, floors: tierOf(content, r.tier).floors, hp: r.hp, maxHp: r.max_hp, coins: r.coins, exp: r.exp, items: r.items.length, perks: r.perks, next: (({ stats, appearance, helpers, ...i }) => ({ ...i, helpers: helpers.length }))(floorInfo(content, r.tier, r.floor)) });
async function getRun(tx, pid, lock) { return (await tx.q('SELECT * FROM dungeon_runs WHERE player_id=$1' + (lock ? ' FOR UPDATE' : ''), [pid]))[0] || null; }

const DAY = 86400000, dayOf = now => Math.floor(now / DAY);
const pctOf = x => Math.round(x * 1000) / 10;
const gradePct = (content, w) => { const m = require('./grants').dropWeights(content, w), t = Object.values(m).reduce((a, b) => a + b, 0) || 1; return Object.entries(m).map(([g, v]) => ({ g, pct: pctOf(v / t) })); };
async function clearsOf(tx, pid) { const o = {}; for (const r of await tx.q('SELECT tier, clears FROM dungeon_clears WHERE player_id=$1', [pid])) o[r.tier] = r.clears; return o; }
async function sweepsUsed(tx, pid, now) { const r = await tx.q('SELECT n FROM dungeon_sweeps WHERE player_id=$1 AND day=$2', [pid, dayOf(now)]); return r.length ? r[0].n : 0; }
const sweepPrice = (content, n) => { const c = content.dungeon.sweep; return n < c.free ? 0 : c.gems[n - c.free]; };           // n = tries already used today; undefined when the limit is reached
const unlocked = (content, clears, i) => i === 0 || (clears[content.dungeon.tiers[i - 1].id] || 0) > 0;
// what a tier pays by hand and by sweep: the numbers the client shows, computed from the same config the server rolls with
function dropInfo(content, T) {
  const d = content.dungeon, S = d.sweep, r = d.reward, ev = d.events, C = d.consumables, wsum = Object.values(ev.weights).reduce((a, b) => a + b, 0);
  let cmin = 0, cmax = 0, exp = 0; for (let pos = 1; pos <= T.floors; pos++) { cmin += rewardOf(content, T.id, pos, r.coins[0]).coins; cmax += rewardOf(content, T.id, pos, r.coins[1]).coins; exp += rewardOf(content, T.id, pos, 0).exp; }
  const item = T.boss.chance * content.economy.drop.chanceMult, grades = gradePct(content, T.boss.grades);
  return { coins: [cmin, cmax], exp, boss: { chance: pctOf(item), grades, paid: !!T.boss.paid },
    chest: { perFloor: pctOf(ev.chance * ((ev.weights.chest || 0) / wsum) * ev.chest.itemChance * content.economy.drop.chestMult), grades: gradePct(content, T.chest) }, potion: pctOf(C.drops.chance), perk: d.boss.perk ? pctOf(d.boss.perkChance ?? 1) : 0,
    sweep: { coins: [Math.floor(cmin * S.coinMult), Math.floor(cmax * S.coinMult)], exp: Math.floor(exp * S.expMult), boss: { chance: pctOf(item * S.itemMult), grades, paid: !!T.boss.paid }, energy: Math.ceil((T.energy ?? d.energy) * S.energyMult) } };
}
async function info(tx, content, pid, tierId, now) {
  const d = content.dungeon, p = (await tx.q('SELECT dungeon_best FROM players WHERE id=$1', [pid]))[0], run = await getRun(tx, pid), clears = await clearsOf(tx, pid);
  const T = tierOf(content, run ? run.tier : tierId) || d.tiers[0], used = await sweepsUsed(tx, pid, now || Date.now()), S = d.sweep, max = S.free + S.gems.length;
  return { floors: T.floors, tier: T.id, best: p.dungeon_best, energy: T.energy ?? d.energy, healPct: d.healPct, consumables: d.consumables, loseKeep: d.loseKeep, run: state(content, run),
    tiers: d.tiers.map((t, i) => ({ id: t.id, name: t.name, floors: t.floors, energy: t.energy ?? d.energy, unlocked: unlocked(content, clears, i), clears: clears[t.id] || 0, bossPower: floorInfo(content, t.id, t.floors).power, firstPower: floorInfo(content, t.id, 1).power, drops: dropInfo(content, t) })),
    sweep: { free: S.free, max, used, left: Math.max(0, max - used), freeLeft: Math.max(0, S.free - used), price: used < max ? sweepPrice(content, used) : null, prices: S.gems, coinPct: Math.round(S.coinMult * 100), expPct: Math.round(S.expMult * 100), itemPct: Math.round(S.itemMult * 100) },
    preview: Array.from({ length: T.floors }, (_, i) => { const f = floorInfo(content, T.id, i + 1); return { floor: f.floor, boss: f.boss, elite: f.elite, name: f.name, level: f.level, power: f.power, hp: f.stats.hp, stats: f.stats, lines: f.lines, appearance: f.appearance, helpers: f.helpers.map(h => ({ name: h.name, level: h.level, power: h.power, hp: h.stats.hp, stats: h.stats, lines: h.lines, appearance: h.appearance })) }; }) };
}
async function start(tx, content, pid, now, tierId) {
  const p = await players.lock(tx, pid); if (!p.hero_created) throw new GameError('no_hero', 'Сначала создайте героя', 409);
  if (await getRun(tx, pid, true)) throw new GameError('in_run', 'Забег уже идёт', 409);
  const T = tierOf(content, tierId || content.dungeon.tiers[0].id); if (!T) throw new GameError('bad_tier', 'Неизвестное подземелье', 400);
  if (!unlocked(content, await clearsOf(tx, pid), tierIdx(content, T.id))) throw new GameError('tier_locked', 'Сначала пройдите предыдущее подземелье', 409);
  await players.spendEnergy(tx, content, p, T.energy ?? content.dungeon.energy, now);
  const me = await combat.loadCombatant(tx, content, pid);
  await tx.q('INSERT INTO dungeon_runs (player_id,floor,hp,max_hp,started,tier) VALUES ($1,1,$2,$2,$3,$4)', [pid, me.stats.hp, now, T.id]);
  await require('./achievements').emit(tx, content, pid, 'dungeon_enter', 1, now);
  return info(tx, content, pid, T.id, now);
}
async function payout(tx, content, pid, run, keep, now) {
  const { grant } = require('./grants'); const k = keep === 1 ? 1 : keep;
  const bundle = { ...(k === 1 ? run.cons : {}), coins: Math.floor(run.coins * k), exp: Math.floor(run.exp * k), items: k === 1 ? run.items.map(i => ({ ...i })) : [], perks: k === 1 ? run.perks : [] };
  pending.delete(pid); await tx.q('DELETE FROM dungeon_runs WHERE player_id=$1', [pid]);
  const g = await grant(tx, content, pid, 'dungeon:' + pid + ':' + run.started, bundle, now);
  return g.applied;
}
async function leave(tx, content, pid, now) {
  await players.lock(tx, pid); const run = await getRun(tx, pid, true); if (!run) throw new GameError('no_run', 'Забег не начат', 409);
  const rewards = await payout(tx, content, pid, run, 1, now);
  return { rewards, run: null, info: await info(tx, content, pid, run.tier, now) };
}
// use a consumable between two fights: potion = heal, rage / ward = a stat boost for the next fights. Taken from the player's stock, limited per run.
async function use(tx, content, pid, item, now) {
  const C = content.dungeon.consumables, def = C.items[item], economy = require('./economy');
  if (!def) throw new GameError('bad_item', 'Неизвестный предмет');
  await players.lock(tx, pid); const run = await getRun(tx, pid, true); if (!run) throw new GameError('no_run', 'Забег не начат', 409);
  if (pending.has(pid)) throw new GameError('in_fight', 'Идёт бой: зелье можно выпить прямо в бою', 409);
  if (run.uses >= C.useLimit) throw new GameError('use_limit', 'Лимит предметов на забег исчерпан', 409);
  if (!((await economy.balances(tx, pid))[item] > 0)) throw new GameError('no_item', 'Нет такого предмета', 402);
  let hp = run.hp; const buffs = { ...run.buffs };
  if (item === 'potion') { if (run.hp >= run.max_hp) throw new GameError('hp_full', 'Здоровье уже полное', 409); hp = Math.min(run.max_hp, run.hp + Math.round(run.max_hp * def.healPct)); }
  else buffs[def.stat] = { pct: def.pct, left: def.fights };
  await economy.debit(tx, pid, item, 1, 'dungeon_use', 'run', pid + ':' + run.started + ':' + (run.uses + 1), now);
  await tx.q('UPDATE dungeon_runs SET hp=$1, buffs=$2, uses=uses+1 WHERE player_id=$3', [hp, JSON.stringify(buffs), pid]);
  return { used: item, healed: hp - run.hp, balances: await economy.balances(tx, pid), info: await info(tx, content, pid) };
}
const pending = new Map();          // live fights not yet committed: pid -> { started, floor, id, me, foe, fi, seed, heals, res }  (in memory: a lost one is simply fought again, with the same seed while the server stays up)
// the fighters of one floor for a hero with `hp` and `buffs` (the same setup serves the live fight and the dry run of a sweep)
function setup(content, me0, hp, buffs, tierId, pos) {
  const maxHp = me0.stats.hp, stats = { ...me0.stats, hp: Math.max(1, Math.min(hp, maxHp)) }; for (const [k, b] of Object.entries(buffs || {})) stats[k] = Math.round(stats[k] * (1 + b.pct / 100));
  const me = { ...me0, stats, maxHp };
  const fi = floorInfo(content, tierId, pos), foe = { id: 'dungeon:' + fi.floor, name: fi.name, lines: fi.lines, level: fi.level, cls: null, stats: fi.stats, power: fi.power, appearance: fi.appearance, maxHp: fi.stats.hp };
  const helpers = fi.helpers.map(h => ({ id: h.id, name: h.name, lines: h.lines, level: h.level, cls: null, stats: h.stats, power: h.power, appearance: h.appearance, maxHp: h.stats.hp })), focus = [...helpers.map((_, k) => k + 2), 1];
  return { me, foe, helpers, focus, fi, maxHp };
}
async function prepare(tx, content, pid, run) {
  const me0 = await combat.loadCombatant(tx, content, pid), S = setup(content, me0, run.hp, run.buffs, run.tier, run.floor);
  const seed = newSeed(); return { started: run.started, floor: run.floor, id: crypto.randomUUID(), me: S.me, foe: S.foe, helpers: S.helpers, focus: S.focus, fi: S.fi, seed, heals: [], res: simulate(content, S.me, S.foe, seed, [], S.helpers, S.focus) };
}
const liveView = (content, P) => { const snap = [P.me, P.foe, ...P.helpers].map(c => ({ id: c.id, name: c.name, lines: c.lines || null, level: c.level, cls: c.cls, stats: c.stats, power: c.power, appearance: c.appearance, maxHp: c.maxHp })); return { battle: { ...combat.publicBattle(P.id, 'dungeon', P.seed, P.res, snap), floor: P.fi.floor }, floor: P.fi.floor, live: true }; };
async function fight(tx, content, pid, now, live) {
  const p0 = await players.lock(tx, pid); const run0 = await getRun(tx, pid, true); if (!run0) throw new GameError('no_run', 'Забег не начат', 409);
  let P = pending.get(pid); if (P && (P.started !== run0.started || P.floor !== run0.floor)) { pending.delete(pid); P = null; }
  if (live) { if (!P) { P = await prepare(tx, content, pid, run0); pending.set(pid, P); } return liveView(content, P); }
  return commit(tx, content, pid, now, P || await prepare(tx, content, pid, run0));
}
async function finish(tx, content, pid, now) {
  await players.lock(tx, pid); const run = await getRun(tx, pid, true); if (!run) throw new GameError('no_run', 'Забег не начат', 409);
  const P = pending.get(pid); if (!P || P.started !== run.started || P.floor !== run.floor) throw new GameError('no_fight', 'Бой не начат', 409);
  pending.delete(pid); return commit(tx, content, pid, now, P);
}
// a potion in the middle of a live fight: re-simulate the same fight (same seed) with a heal inserted at log index `at`
async function potion(tx, content, pid, at, now) {
  const C = content.dungeon.consumables, economy = require('./economy');
  await players.lock(tx, pid); const run = await getRun(tx, pid, true); if (!run) throw new GameError('no_run', 'Забег не начат', 409);
  const P = pending.get(pid); if (!P || P.started !== run.started || P.floor !== run.floor) throw new GameError('no_fight', 'Бой не начат', 409);
  if (!Number.isInteger(at) || at < 0 || at > P.res.log.length) throw new GameError('bad_at', 'Неверный момент', 400);
  if (run.uses >= C.useLimit) throw new GameError('use_limit', 'Лимит предметов на забег исчерпан', 409);
  if (!((await economy.balances(tx, pid)).potion > 0)) throw new GameError('no_item', 'Нет такого предмета', 402);
  const heals = [...P.heals, at], res = simulate(content, P.me, P.foe, P.seed, heals, P.helpers, P.focus), n = x => x.log.filter(e => e.t === 'heal').length;
  if (n(res) <= n(P.res)) throw new GameError('too_late', 'Поздно или здоровье уже полное', 409);
  const he = res.log.filter(e => e.t === 'heal').find(e => !P.res.log.some(o => o.t === 'heal' && o.r === e.r && o.heal === e.heal && JSON.stringify(o.hp) === JSON.stringify(e.hp))) || res.log.filter(e => e.t === 'heal').pop();
  if (he && he.hp[0] - he.heal > P.me.maxHp * 0.8) throw new GameError('hp_high', 'Здоровье выше 80% — рано', 409);
  await economy.debit(tx, pid, 'potion', 1, 'dungeon_use', 'run', pid + ':' + run.started + ':' + (run.uses + 1), now);
  await tx.q('UPDATE dungeon_runs SET uses=uses+1 WHERE player_id=$1', [pid]);
  P.heals = heals; P.res = res;
  return { ...liveView(content, P), balances: await economy.balances(tx, pid), info: await info(tx, content, pid) };
}
async function commit(tx, content, pid, now, P) {
  const { rollBossDrop } = require('./grants'), ach = require('./achievements'), d = content.dungeon;
  const p = await players.lock(tx, pid); const run = await getRun(tx, pid, true);
  const { me, foe, helpers, fi, seed, res } = P, maxHp = me.maxHp;
  const id = P.id, win = res.winner === 0;
  const snap = [me, foe, ...helpers].map(c => ({ id: c.id, name: c.name, lines: c.lines || null, level: c.level, cls: c.cls, stats: c.stats, power: c.power, appearance: c.appearance, maxHp: c.maxHp }));
  const { saveBattle, publicBattle } = combat;
  await saveBattle(tx, content, { id, kind: 'dungeon', pid, opponent: 'dungeon:' + fi.floor, seed, snap, winner: res.winner, rounds: res.rounds, log: res.log, ts: now });
  await ach.emit(tx, content, pid, 'battle', 1, now);
  const out = { battle: { ...publicBattle(id, 'dungeon', seed, res, snap), floor: fi.floor }, floor: fi.floor };
  if (!win) {
    out.rewards = await payout(tx, content, pid, run, d.loseKeep, now); out.ended = 'died'; out.run = null;
    out.info = await info(tx, content, pid, run.tier, now); return out;
  }
  const fr = floorReward(content, run.tier, fi.floor), T = tierOf(content, run.tier);
  const items = [...run.items], perks = [...run.perks], loot = { coins: fr.coins, exp: fr.exp, items: [], perks: [] };
  if (fi.boss) {
    for (const it of rollBossDrop(content, { drop: { chance: T.boss.chance, grades: T.boss.grades } })) { items.push({ ...it, cls: p.cls, paid: !!T.boss.paid }); loot.items.push(it.grade); }
    if (d.boss.perk && Math.random() < (d.boss.perkChance ?? 1)) { perks.push(d.boss.perk); loot.perks.push(d.boss.perk); }
  }
  const cons = { ...run.cons }, got = {}, gain = (id, n = 1) => { cons[id] = (cons[id] || 0) + n; got[id] = (got[id] || 0) + n; };
  if (!fi.boss && Math.random() < d.consumables.drops.chance) gain(weighted(d.consumables.drops.weights));
  if (fi.boss) for (const [id, n] of Object.entries(d.consumables.drops.boss)) gain(id, n);
  const buffs = {}; for (const [k, b] of Object.entries(run.buffs)) if (b.left > 1) buffs[k] = { ...b, left: b.left - 1 };
  const next = { ...run, cons, buffs, coins: run.coins + fr.coins, exp: run.exp + fr.exp, items, perks, hp: Math.min(maxHp, res.hp[0] + Math.round(maxHp * d.healPct)) };
  if (!fi.boss && Math.random() < d.events.chance) {                       // something on the way to the next floor
    const E = d.events, type = weighted(E.weights), hpBefore = next.hp; let ev = { type, hpBefore };
    if (type === 'chest') { const coins = Math.round(fr.coins * E.chest.coinsMult); next.coins += coins; ev = { ...ev, coins }; if (Math.random() < E.chest.itemChance * content.economy.drop.chestMult) { const g = weighted(require('./grants').dropWeights(content, T.chest)); next.items = [...items, { grade: g, cls: p.cls, paid: !!T.boss.paid }]; ev.grade = g; } }
    else { const heal = Math.round(maxHp * E.spring.healPct); next.hp = Math.min(maxHp, next.hp + heal); ev = { ...ev, heal: next.hp - hpBefore }; }
    if (type === 'chest' && Math.random() < d.consumables.chestChance) { const id = weighted(d.consumables.drops.weights); gain(id); ev.cons = id; next.cons = cons; }
    ev.hpAfter = next.hp; out.event = ev;
  }
  const depth = tierIdx(content, run.tier) * 6 + fi.floor;                   // achievements / the record count the depth over all tiers
  await tx.q('UPDATE players SET dungeon_best=GREATEST(dungeon_best,$1) WHERE id=$2', [depth, pid]);
  loot.cons = got; out.loot = loot;
  await ach.emit(tx, content, pid, 'dungeon_floor', depth, now);
  if (fi.boss) { await tx.q('INSERT INTO dungeon_clears (player_id,tier,clears) VALUES ($1,$2,1) ON CONFLICT (player_id,tier) DO UPDATE SET clears = dungeon_clears.clears + 1', [pid, run.tier]); out.rewards = await payout(tx, content, pid, next, 1, now); out.ended = 'cleared'; out.run = null; await ach.emit(tx, content, pid, 'boss_win', 1, now); }
  else {
    await tx.q('UPDATE dungeon_runs SET floor=$1, hp=$2, max_hp=$3, coins=$4, exp=$5, items=$6, perks=$7, buffs=$9, cons=$10 WHERE player_id=$8', [run.floor + 1, next.hp, maxHp, next.coins, next.exp, JSON.stringify(next.items), JSON.stringify(perks), pid, JSON.stringify(buffs), JSON.stringify(cons)]);
    out.run = state(content, await getRun(tx, pid));
  }
  out.info = await info(tx, content, pid, run.tier, now); return out;
}

// "Зачистка": the server plays a cleared tier by itself. Guards against abuse (see content/dungeon.json -> sweep):
//  - the tier must have been cleared by hand, no run may be going; the hero must win EVERY floor of a dry run (no potions, no buffs, no events): a weak or badly equipped hero is refused before anything is paid
//  - the same energy as a run, `free` tries per UTC day over all tiers, then gems; coins / exp are cut, only the boss item is rolled (at a fraction of its chance): no runes, potions, chests, achievements
//  - one idempotent grant key per try, the whole thing runs under the player's lock
async function sweep(tx, content, pid, tierId, now) {
  const p = await players.lock(tx, pid); if (!p.hero_created) throw new GameError('no_hero', 'Сначала создайте героя', 409);
  if (await getRun(tx, pid, true)) throw new GameError('in_run', 'Сначала завершите текущий забег', 409);
  const T = tierOf(content, tierId); if (!T) throw new GameError('bad_tier', 'Неизвестное подземелье', 400);
  const S = content.dungeon.sweep, clears = await clearsOf(tx, pid);
  if (!unlocked(content, clears, tierIdx(content, T.id))) throw new GameError('tier_locked', 'Сначала пройдите предыдущее подземелье', 409);
  if (!(clears[T.id] > 0)) throw new GameError('not_cleared', 'Зачистка открывается после первого прохождения', 409);
  const used = await sweepsUsed(tx, pid, now), price = sweepPrice(content, used);
  if (price === undefined) throw new GameError('limit', 'Зачисток на сегодня больше нет', 409);
  const me0 = await combat.loadCombatant(tx, content, pid), maxHp = me0.stats.hp; let hp = maxHp, coins = 0, exp = 0;
  for (let pos = 1; pos <= T.floors; pos++) {                                // dry run: carried HP, a little healing between floors, nothing else helps the hero
    const F = setup(content, me0, hp, {}, T.id, pos), res = simulate(content, F.me, F.foe, newSeed(), [], F.helpers, F.focus);
    if (res.winner !== 0) throw new GameError('too_weak', 'Не по силам: этаж ' + pos, 409);
    hp = Math.min(maxHp, res.hp[0] + Math.round(maxHp * content.dungeon.healPct));
    const fr = floorReward(content, T.id, pos); coins += fr.coins; exp += fr.exp;
  }
  const tag = `dsweep:${pid}:${dayOf(now)}:${used + 1}`, economy = require('./economy'), { grant, rollBossDrop } = require('./grants');
  if (price > 0) await economy.debit(tx, pid, 'gems', price, 'dsweep_buy', 'dsweep', tag, now);
  await players.spendEnergy(tx, content, p, Math.ceil((T.energy ?? content.dungeon.energy) * S.energyMult), now);
  await tx.q('INSERT INTO dungeon_sweeps (player_id,day,n) VALUES ($1,$2,1) ON CONFLICT (player_id,day) DO UPDATE SET n = dungeon_sweeps.n + 1', [pid, dayOf(now)]);
  const items = Math.random() < S.itemMult ? rollBossDrop(content, { drop: { chance: T.boss.chance, grades: T.boss.grades } }).map(it => ({ ...it, cls: p.cls, paid: !!T.boss.paid })) : [];
  const g = await grant(tx, content, pid, tag, { coins: Math.floor(coins * S.coinMult), exp: Math.floor(exp * S.expMult), items, perks: [] }, now);
  return { tier: T.id, rewards: g.applied, paid: price, info: await info(tx, content, pid, T.id, now) };
}
module.exports = { floorInfo, templateInfo, sweep, info, start, fight, finish, potion, leave, use, floorInfo };
