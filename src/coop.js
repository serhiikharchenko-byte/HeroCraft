'use strict';
// Group events (content/coop.json): a leader opens a group, others join from the open list, the leader starts when every slot is filled.
// The run is simulated at once on the server: stage after stage the whole team fights a wave on the tactical engine (full health every stage);
// the first lost stage ends the run. Rewards go to every member (reward_grants, once), the report is kept for all of them.
const crypto = require('crypto');
const { GameError } = require('./errors');
const { power } = require('./stats');
const tbs = require('./tbs');
const ad = require('./tbsAdapter');
const DAY = 86400000, dayOf = now => Math.floor(now / DAY);
const ALLY_CELLS = [[1, 2], [1, 1], [1, 3], [0, 0], [0, 4], [0, 2], [2, 0], [2, 4]];

const evOf = (content, id) => { const e = content.coop.events.find(x => x.id === id); if (!e) throw new GameError('no_event', 'Такого события нет', 404); return e; };
async function attempts(tx, pid, ev, now) { const r = (await tx.q('SELECT n, last_ts FROM coop_attempt WHERE player_id=$1 AND event=$2 AND day=$3', [pid, ev.id, dayOf(now)]))[0], last = (await tx.q('SELECT max(last_ts) AS t FROM coop_attempt WHERE player_id=$1 AND event=$2', [pid, ev.id]))[0];
  const n = r ? r.n : 0, lastTs = Number((last && last.t) || 0), wait = ev.cooldownMin ? Math.max(0, lastTs + ev.cooldownMin * 60000 - now) : 0; return { used: n, left: Math.max(0, ev.perDay - n), wait }; }
async function nickOf(tx, ids) { const r = ids.length ? await tx.q('SELECT id, COALESCE(nick,name) AS nick, level, cls, power FROM players WHERE id = ANY($1::bigint[])', [ids]) : []; return Object.fromEntries(r.map(x => [Number(x.id), x])); }

async function members(tx, gid) { return (await tx.q('SELECT player_id, slot FROM coop_member WHERE group_id=$1 ORDER BY slot', [gid])).map(m => ({ pid: Number(m.player_id), slot: m.slot })); }
async function groupView(tx, content, g, pid) {
  const ms = await members(tx, g.id), nk = await nickOf(tx, ms.map(m => m.pid)), ev = evOf(content, g.event);
  return { id: g.id, event: g.event, status: g.status, leader: Number(g.leader), isLeader: Number(g.leader) === pid, size: ev.size,
    members: Array.from({ length: ev.size }, (_, i) => { const m = ms.find(x => x.slot === i); if (!m) return null; const p = nk[m.pid] || {}; return { pid: m.pid, nick: p.nick, level: p.level, cls: p.cls, power: Number(p.power || 0), leader: m.pid === Number(g.leader), me: m.pid === pid }; }),
    result: g.status === 'done' ? g.result : null };
}
async function info(tx, content, pid, now) {
  const mine = (await tx.q('SELECT g.* FROM coop_member m JOIN coop_group g ON g.id=m.group_id WHERE m.player_id=$1', [pid]))[0] || null, p = (await tx.q('SELECT level FROM players WHERE id=$1', [pid]))[0] || { level: 1 };
  const events = []; for (const ev of content.coop.events) {
    const a = await attempts(tx, pid, ev, now), open = (await tx.q(`SELECT g.id, g.leader, (SELECT count(*)::int FROM coop_member m WHERE m.group_id=g.id) AS n FROM coop_group g WHERE g.event=$1 AND g.status='open' ORDER BY g.created DESC LIMIT 20`, [ev.id])).filter(x => x.n < ev.size), nk = await nickOf(tx, open.map(x => Number(x.leader)));
    events.push({ id: ev.id, name: ev.name, sub: ev.sub, size: ev.size, minLevel: ev.minLevel, perDay: ev.perDay, left: a.left, wait: a.wait, stages: ev.stages, rules: ev.rules, locked: p.level < ev.minLevel,
      open: open.map(x => ({ id: x.id, leader: (nk[Number(x.leader)] || {}).nick, level: (nk[Number(x.leader)] || {}).level, n: x.n })) });
  }
  return { now, events, soon: content.coop.soon, lair: content.coop.lair, mine: mine ? await groupView(tx, content, mine, pid) : null };
}

async function create(tx, content, pid, body, now) {
  const ev = evOf(content, body && body.event); const p = (await tx.q('SELECT level, hero_created FROM players WHERE id=$1 FOR UPDATE', [pid]))[0];
  if (!p || !p.hero_created) throw new GameError('no_hero', 'Сначала создайте героя', 409);
  if (p.level < ev.minLevel) throw new GameError('level', 'Нужен уровень ' + ev.minLevel, 409);
  if ((await tx.q('SELECT 1 FROM coop_member WHERE player_id=$1', [pid])).length) throw new GameError('in_group', 'Вы уже в группе', 409);
  const a = await attempts(tx, pid, ev, now); if (a.left <= 0) throw new GameError('no_attempts', 'Попытки на сегодня закончились', 409); if (a.wait > 0) throw new GameError('cooldown', 'Подождите перед следующим заходом', 409);
  const id = crypto.randomUUID(); await tx.q('INSERT INTO coop_group (id, event, leader, created) VALUES ($1,$2,$3,$4)', [id, ev.id, pid, now]); await tx.q('INSERT INTO coop_member (player_id, group_id, slot, joined) VALUES ($1,$2,0,$3)', [pid, id, now]);
}
async function join(tx, content, pid, body, now) {
  const g = (await tx.q('SELECT * FROM coop_group WHERE id=$1 FOR UPDATE', [String(body && body.group || '')]))[0]; if (!g || g.status !== 'open') throw new GameError('no_group', 'Группа не найдена', 404);
  const ev = evOf(content, g.event), p = (await tx.q('SELECT level, hero_created FROM players WHERE id=$1 FOR UPDATE', [pid]))[0];
  if (!p || !p.hero_created) throw new GameError('no_hero', 'Сначала создайте героя', 409); if (p.level < ev.minLevel) throw new GameError('level', 'Нужен уровень ' + ev.minLevel, 409);
  if ((await tx.q('SELECT 1 FROM coop_member WHERE player_id=$1', [pid])).length) throw new GameError('in_group', 'Вы уже в группе', 409);
  const a = await attempts(tx, pid, ev, now); if (a.left <= 0) throw new GameError('no_attempts', 'Попытки на сегодня закончились', 409); if (a.wait > 0) throw new GameError('cooldown', 'Подождите перед следующим заходом', 409);
  const used = (await members(tx, g.id)).map(m => m.slot), slot = Array.from({ length: ev.size }, (_, i) => i).find(i => !used.includes(i)); if (slot === undefined) throw new GameError('full', 'Группа уже заполнена', 409);
  await tx.q('INSERT INTO coop_member (player_id, group_id, slot, joined) VALUES ($1,$2,$3,$4)', [pid, g.id, slot, now]);
}
async function leave(tx, content, pid) {                                   // a member steps out; the leader disbands the open group; after a finished run it just closes the report
  const m = (await tx.q('SELECT * FROM coop_member WHERE player_id=$1', [pid]))[0]; if (!m) return;
  const g = (await tx.q('SELECT * FROM coop_group WHERE id=$1 FOR UPDATE', [m.group_id]))[0];
  if (g && g.status === 'open' && Number(g.leader) === pid) { await tx.q('DELETE FROM coop_member WHERE group_id=$1', [g.id]); await tx.q('DELETE FROM coop_group WHERE id=$1', [g.id]); return; }
  await tx.q('DELETE FROM coop_member WHERE player_id=$1', [pid]);
  if (g && g.status === 'done' && !(await tx.q('SELECT 1 FROM coop_member WHERE group_id=$1', [g.id])).length) await tx.q('DELETE FROM coop_group WHERE id=$1', [g.id]);
}

// ---- the run ----------------------------------------------------------------------------------------------------------------------------------------------------
function wave(content, ev, team, stage, rng) {                             // the monsters are cut from the team's own average stats: the event stays fair for any gear; `stage` 1..N brings more of them and a little more strength
  const d = content.dungeon, c = ev.count, F = ev.foe, n = Math.min(c.max, Math.round(c.base + c.perStage * (stage - 1))), g = 1 + F.growth * (stage - 1), out = [];
  const avg = k => team.reduce((t, x) => t + (x.stats[k] || 0), 0) / team.length;
  for (let k = 0; k < n; k++) {
    const e = d.enemies[Math.floor(rng() * d.enemies.length)], st = {}, m = key => (e.mods || {})[key] || 1;
    st.hp = Math.max(1, Math.round(avg('hp') * F.hp * g * m('hp'))); st.attack = Math.max(1, Math.round(avg('attack') * F.attack * g * m('attack'))); st.defense = Math.max(0, Math.round(avg('defense') * F.defense * m('defense')));
    st.speed = Math.max(1, Math.round(avg('speed') * m('speed'))); st.crit = Math.round(Math.max(3, Math.min(30, avg('crit') * 0.8))); st.dodge = Math.round(Math.min(25, avg('dodge') * 0.5)); st.vamp = 0; st.critdmg = 0;
    out.push({ id: 'coop:' + stage + ':' + k, name: e.name, level: Math.round(team.reduce((t, x) => t + x.level, 0) / team.length), stats: st, power: power(content, st), cls: null, appearance: { v: 2, ...e.appearance, colors: e.appearance.colors || {} } });
  }
  return out;
}
function fightStage(content, team, foes, seed) {
  const cfg = content.economy.battle, units = [];
  team.forEach((c, i) => units.push(ad.unitOf(content, c, 0, ALLY_CELLS[i] || ALLY_CELLS[0], i)));
  const fr = ad.FRONT.slice(), bk = ad.BACK.slice();
  foes.forEach((c, k) => { const u = ad.unitOf(content, c, 1, [0, 0], team.length + k); u.cell = (ad.isBack(u) ? (bk.length ? bk : fr) : (fr.length ? fr : bk)).shift(); units.push(u); });
  const eng = tbs.create({ units, rules: { roundLen: 10000 / (units.reduce((x, u) => x + u.speed, 0) / units.length), maxRounds: cfg.maxRounds, speedCapRatio: cfg.speedCap || 2, critMult: cfg.critMult } }, seed);
  for (let i = 0; i < 40000 && !eng.over; i++) eng.auto();
  const r = eng.result(), dealt = team.map((_, i) => Math.round((eng.S.units[i].stat || {}).dealt || 0)), alive = team.map((_, i) => eng.S.units[i].alive !== false && eng.S.units[i].hp > 0);
  return { win: r.winner === 0, rounds: r.rounds, dealt, alive };
}
async function start(tx, content, pid, now) {
  const m = (await tx.q('SELECT * FROM coop_member WHERE player_id=$1', [pid]))[0]; if (!m) throw new GameError('no_group', 'Вы не в группе', 409);
  const g = (await tx.q('SELECT * FROM coop_group WHERE id=$1 FOR UPDATE', [m.group_id]))[0]; if (!g || g.status !== 'open') throw new GameError('no_group', 'Группа не найдена', 404);
  if (Number(g.leader) !== pid) throw new GameError('not_leader', 'Начать может только лидер группы', 403);
  const ev = evOf(content, g.event), ms = await members(tx, g.id); if (ms.length < ev.size) throw new GameError('not_full', 'Ждём остальных участников', 409);
  const combat = require('./combat'), grants = require('./grants'), team = [], ids = ms.map(x => x.pid);
  for (const id of ids) { await tx.q('SELECT id FROM players WHERE id=$1 FOR UPDATE', [id]); const a = await attempts(tx, id, ev, now); if (a.left <= 0) throw new GameError('no_attempts', 'У участника закончились попытки на сегодня', 409); if (a.wait > 0) throw new GameError('cooldown', 'У участника перезарядка события', 409); }
  for (const id of ids) team.push(await combat.loadCombatant(tx, content, id));
  for (const id of ids) await tx.q('INSERT INTO coop_attempt (player_id, event, day, n, last_ts) VALUES ($1,$2,$3,1,$4) ON CONFLICT (player_id, event, day) DO UPDATE SET n = coop_attempt.n + 1, last_ts = $4', [id, ev.id, dayOf(now), now]);
  const avg = team.reduce((t, c) => t + c.level, 0) / team.length, rr = content.dungeon.reward, seedRng = crypto.randomInt(1, 2 ** 31 - 1);
  let s = seedRng >>> 0; const rng = () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const stages = [], total = team.map(() => 0); let cleared = 0;
  for (let st = 1; st <= ev.stages; st++) {
    const foes = wave(content, ev, team, st, rng), r = fightStage(content, team, foes, Math.floor(rng() * 2 ** 31) || 1);
    stages.push({ n: st, enemies: foes.length, enemy: foes[0].name, win: r.win, rounds: r.rounds, dealt: r.dealt, alive: r.alive.filter(Boolean).length }); r.dealt.forEach((x, i) => total[i] += x);
    if (!r.win) break; cleared++;
  }
  const full = cleared === ev.stages, lvlK = Math.pow(rr.coinsGrowth, avg - 1), expK = Math.pow(rr.expGrowth, avg - 1), per = (rr.coins[0] + rr.coins[1]) / 2;
  const bundle = { coins: Math.round(cleared * per * lvlK * ev.reward.coins), exp: Math.round(cleared * rr.exp * expK * ev.reward.exp) }, items = [];
  if (full) { const b = ev.clearBonus; bundle.coins += Math.round(per * lvlK * b.coins * ev.stages / 2); bundle.exp += Math.round(rr.exp * expK * b.exp * ev.stages / 2); if (b.gems) bundle.gems = b.gems; if (b.item && Math.random() < b.item.chance) items.push({ grade: b.item.grade }); }
  const rewards = {}; for (const id of ids) {
    const gr = await grants.grant(tx, content, id, 'coop:' + g.id + ':' + id, { ...bundle, items }, now);
    rewards[id] = { coins: bundle.coins, exp: bundle.exp, gems: bundle.gems || 0, items: gr.applied ? gr.applied.items.map(it => ({ name: it.name || (it.templateId || '') , grade: it.grade })) : [] };
  }
  const nk = await nickOf(tx, ids), result = { win: full, cleared, stages: ev.stages, report: stages, rewards, members: ids.map((id, i) => ({ pid: id, nick: (nk[id] || {}).nick, level: (nk[id] || {}).level, dealt: total[i] })), at: now };
  await tx.q("UPDATE coop_group SET status='done', result=$2 WHERE id=$1", [g.id, JSON.stringify(result)]);
  return result;
}
module.exports = { info, create, join, leave, start, wave, fightStage, attempts };
