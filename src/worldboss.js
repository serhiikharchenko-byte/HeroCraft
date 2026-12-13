// World boss: a UTC-aligned event (cycleSec). PREPARATION first (gem boosts), then the fight phase with a few attempts. The boss cannot be killed:
// it hits harder every rageEverySec seconds, an attempt ends when the hero falls (or after maxSec). Score = total damage dealt in the event -> ranking.
// The fight is simulated here, time-based (not rounds), and returned in the usual battle-log format so the client just replays it.
const crypto = require('crypto');
const { GameError } = require('./errors');
const { mulberry32, newSeed } = require('./rng');
const economy = require('./economy');
const players = require('./players');
const combat = require('./combat');
const { power } = require('./stats');
const { grant } = require('./grants');

const cfg = c => c.worldboss;
const eventOf = (c, now) => Math.floor(now / (cfg(c).cycleSec * 1000));
function timing(c, now) {
  const w = cfg(c), ms = w.cycleSec * 1000, ev = eventOf(c, now), start = ev * ms, prepEnd = start + w.prepSec * 1000;
  return { event: ev, start, prepEnd, end: start + ms, phase: now < prepEnd ? 'prep' : 'fight' };
}
const bossOf = (c, ev) => cfg(c).bosses[ev % cfg(c).bosses.length];
const BCOL = { attack: 'b_attack', defense: 'b_defense', hp: 'b_hp' };
const bossStats = (c, ev, me) => {                  // the boss is built from the config's base numbers: fixed for everybody, so the ranking is fair
  const b = bossOf(c, ev); return { hp: 1e9, speed: 10, vamp: 0, critdmg: 0, ...b.stats };
};
const boosted = (c, stats, e) => { const k = cfg(c).boost.stepPct / 100, o = { ...stats }; for (const s of cfg(c).boost.stats) o[s] = Math.round(o[s] * (1 + k * e[BCOL[s]])); return o; };

// ---- the duel. Returns { log, dmg, sec, rage, heroHp }.
function duel(c, me, boss, seed) {
  const w = cfg(c), rng = mulberry32(seed), S = (c.classes[me.cls] && c.classes[me.cls].style) || {}, cm0 = c.economy.battle.critMult;
  const f = { ...me.stats }, bs = boss.stats, hp = [f.hp, w.barHp], max = [f.hp, w.barHp];
  const hInt = Math.min(2, Math.max(.5, w.refSpeed / Math.max(1, f.speed * (S.speedMul || 1)))) * w.heroSec;
  const next = [hInt * .5, w.bossSec * .5 + 1e-6], log = []; let dealt = 0, t = 0, rage = 1, last = 1;
  while (hp[0] > 0) {
    const i = next[0] <= next[1] ? 0 : 1; t = next[i];
    if (t > w.maxSec) break;
    next[i] += (i === 0 ? hInt : w.bossSec) * (1 + (rng() - .5) * .16);
    rage = 1 + w.rageStep * Math.floor(t / w.rageEverySec);
    const j = 1 - i, ev = { r: Math.floor(t) + 1, a: i, sec: Math.round(t * 10) / 10 };
    if (rage !== last) { ev.rage = Math.round(rage * 100) / 100; last = rage; }
    const A = i === 0 ? f : bs, D = i === 0 ? bs : f;
    if (rng() * 100 < (D.dodge || 0)) { log.push({ ...ev, t: 'miss', hp: [Math.round(hp[0]), Math.max(1, Math.round(hp[1]))] }); continue; }
    const n = i === 0 ? (S.strikes || 1) : 1, mul = i === 0 ? (S.hitMul || 1) : rage, pierce = i === 0 ? (S.pierce || 0) : 0, def = (D.defense || 0) * (1 - pierce) * .5;
    const cm = cm0 + ((A.critdmg || 0) + (i === 0 ? (S.critdmg || 0) : 0)) / 100; let dmg = 0, crit = false; const parts = [];
    for (let k = 0; k < n; k++) { let d1 = Math.max(1, Math.round(A.attack * mul * (.9 + .2 * rng()) - def)); if (rng() * 100 < (A.crit || 0)) { d1 = Math.round(d1 * cm); crit = true; } parts.push(d1); dmg += d1; }
    let blocked = false; if (i === 1 && S.blockBase !== undefined) { const bc = Math.min(S.blockCap || 45, S.blockBase + f.defense * (S.blockPerDef || 0)); if (rng() * 100 < bc) { blocked = true; dmg = Math.max(1, Math.round(dmg * S.blockMul)); } }
    if (i === 0) dealt += dmg; hp[j] = j === 0 ? Math.max(0, hp[0] - dmg) : Math.max(1, hp[1] - dmg);          // the boss's bar never empties: there is nothing to kill
    if (i === 0 && f.vamp > 0) hp[0] = Math.min(max[0], hp[0] + Math.round(dmg * f.vamp / 100));
    const e = { ...ev, t: 'hit', dmg, crit, hp: [Math.round(hp[0]), Math.round(hp[1])] }; if (n > 1 && !blocked && i === 0) e.parts = parts; if (blocked) e.blocked = true; log.push(e);
    if (blocked && S.counter && hp[0] > 0) { const cd = Math.max(1, Math.round(f.attack * S.counter * (.9 + .2 * rng()) - (bs.defense || 0) * .25)); dealt += cd; log.push({ r: ev.r, t: 'hit', sec: ev.sec, a: 0, dmg: cd, crit: false, counter: true, hp: [Math.round(hp[0]), Math.max(1, Math.round(hp[1] - cd))] }); hp[1] = Math.max(1, hp[1] - cd); }
  }
  return { log, dmg: dealt, sec: Math.round(t), rage, heroHp: Math.round(hp[0]) };
}

async function entryOf(tx, ev, pid, lock) { return (await tx.q('SELECT * FROM wb_entries WHERE event=$1 AND player_id=$2' + (lock ? ' FOR UPDATE' : ''), [ev, pid]))[0] || { event: ev, player_id: pid, dmg: 0, best: 0, tries: 0, b_attack: 0, b_defense: 0, b_hp: 0, claimed: false }; }
async function ensureEntry(tx, ev, pid) { await tx.q('INSERT INTO wb_entries (event,player_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [ev, pid]); return entryOf(tx, ev, pid, true); }
const rankOf = async (tx, ev, e) => e.dmg > 0 ? Number((await tx.q('SELECT COUNT(*)::int AS n FROM wb_entries WHERE event=$1 AND (dmg>$2 OR (dmg=$2 AND player_id<$3))', [ev, e.dmg, e.player_id]))[0].n) + 1 : null;
function rewardFor(c, rank) { const R = cfg(c).rewards, t = R.tiers.find(x => rank <= x.top); return { ...R.participation, ...(t ? Object.fromEntries(Object.entries(t).filter(([k]) => k !== 'top')) : {}), tier: t ? t.top : null }; }
const boostsOf = e => ({ attack: e.b_attack, defense: e.b_defense, hp: e.b_hp });

async function info(tx, content, pid, now) {
  const w = cfg(content), T = timing(content, now), b = bossOf(content, T.event), e = await entryOf(tx, T.event, pid);
  const top = (await tx.q(`SELECT e.player_id AS id, COALESCE(p.nick,p.name) AS name, p.level, e.dmg FROM wb_entries e JOIN players p ON p.id=e.player_id WHERE e.event=$1 AND e.dmg>0 ORDER BY e.dmg DESC, e.player_id ASC LIMIT 20`, [T.event]))
    .map((r, i) => ({ rank: i + 1, id: Number(r.id), name: r.name, level: r.level, dmg: Number(r.dmg) }));
  const tot = (await tx.q('SELECT COUNT(*)::int AS n, COALESCE(SUM(dmg),0) AS d FROM wb_entries WHERE event=$1 AND dmg>0', [T.event]))[0];
  const unclaimed = await pending(tx, content, pid, T.event);
  return { event: T.event, phase: T.phase, now, prepEnd: T.prepEnd, end: T.end, boss: { id: b.id, name: b.name, scale: b.scale, appearance: b.appearance, lines: b.lines || null },
    boost: { stepPct: w.boost.stepPct, max: w.boost.maxPurchases, gems: w.boost.gems, have: boostsOf(e) }, attempts: w.attempts, tries: e.tries, dmg: Number(e.dmg), best: Number(e.best), rank: await rankOf(tx, T.event, e),
    top, players: Number(tot.n), total: Number(tot.d), rageEverySec: w.rageEverySec, rageStep: w.rageStep, maxSec: w.maxSec, rewards: w.rewards, unclaimed };
}
async function pending(tx, content, pid, cur) {
  const rows = await tx.q('SELECT * FROM wb_entries WHERE player_id=$1 AND event<$2 AND NOT claimed AND dmg>0 ORDER BY event DESC LIMIT 10', [pid, cur]), out = [];
  for (const e of rows) { const rank = await rankOf(tx, Number(e.event), e); out.push({ event: Number(e.event), rank, dmg: Number(e.dmg), reward: rewardFor(content, rank) }); }
  return out;
}
async function boost(tx, content, pid, stat, now) {
  const w = cfg(content), T = timing(content, now); if (!w.boost.stats.includes(stat)) throw new GameError('bad_stat', 'Неизвестная характеристика');
  const p = await players.lock(tx, pid); if (!p.hero_created) throw new GameError('no_hero', 'Сначала создайте героя', 409);
  if (T.phase !== 'prep') throw new GameError('not_prep', 'Подготовка закончилась', 409);
  const e = await ensureEntry(tx, T.event, pid), n = e[BCOL[stat]];
  if (n >= w.boost.maxPurchases) throw new GameError('limit', 'Достигнут предел усиления', 409);
  await economy.debit(tx, pid, 'gems', w.boost.gems[n], 'wb_boost', 'wb', `${T.event}:${pid}:${stat}:${n + 1}`, now);
  await tx.q(`UPDATE wb_entries SET ${BCOL[stat]}=${BCOL[stat]}+1 WHERE event=$1 AND player_id=$2`, [T.event, pid]);
  return { paid: w.boost.gems[n], info: await info(tx, content, pid, now) };
}
async function fight(tx, content, pid, now) {
  const w = cfg(content), T = timing(content, now), p = await players.lock(tx, pid); if (!p.hero_created) throw new GameError('no_hero', 'Сначала создайте героя', 409);
  if (T.phase !== 'fight') throw new GameError('not_fight', 'Идёт подготовка: бой ещё не начался', 409);
  const e = await ensureEntry(tx, T.event, pid); if (e.tries >= w.attempts) throw new GameError('no_tries', 'Попытки на это событие закончились', 409);
  const me0 = await combat.loadCombatant(tx, content, pid), stats = boosted(content, me0.stats, e), me = { ...me0, stats, power: power(content, stats), maxHp: stats.hp };
  const b = bossOf(content, T.event), bs = bossStats(content, T.event), foe = { id: b.id, name: b.name, lines: b.lines || null, level: me0.level, cls: null, stats: { ...bs, hp: w.barHp }, power: power(content, { ...bs, hp: w.barHp }), appearance: { v: 2, ...b.appearance, scale: b.scale, colors: {} }, maxHp: w.barHp };
  const seed = newSeed(), r = duel(content, me, { stats: bs }, seed), id = crypto.randomUUID();
  const snap = [me, foe].map(c => ({ id: c.id, name: c.name, lines: c.lines || null, level: c.level, cls: c.cls, stats: c.stats, power: c.power, appearance: c.appearance, maxHp: c.maxHp }));
  await combat.saveBattle(tx, content, { id, kind: 'worldboss', pid, opponent: 'wb:' + T.event, seed, snap, winner: 1, rounds: r.sec, log: r.log, ts: now });
  await tx.q('UPDATE wb_entries SET dmg=dmg+$3, best=GREATEST(best,$3), tries=tries+1 WHERE event=$1 AND player_id=$2', [T.event, pid, r.dmg]);
  const out = { battle: { ...combat.publicBattle(id, 'worldboss', seed, { winner: 1, rounds: r.sec, log: r.log }, snap), wb: true, dmg: r.dmg, sec: r.sec, rage: r.rage }, dmg: r.dmg, sec: r.sec, rage: r.rage };
  out.info = await info(tx, content, pid, now); return out;
}
async function claim(tx, content, pid, now) {
  const T = timing(content, now), list = await pending(tx, content, pid, T.event), got = [];
  await players.lock(tx, pid);
  for (const x of list) {
    const { tier, ...bundle } = x.reward, g = await grant(tx, content, pid, `wb:${x.event}:${pid}`, bundle, now);
    await tx.q('UPDATE wb_entries SET claimed=true WHERE event=$1 AND player_id=$2', [x.event, pid]);
    got.push({ event: x.event, rank: x.rank, dmg: x.dmg, reward: x.reward, applied: g.applied });
  }
  return { claimed: got, info: await info(tx, content, pid, now) };
}
module.exports = { info, boost, fight, claim, timing, duel, boosted };
