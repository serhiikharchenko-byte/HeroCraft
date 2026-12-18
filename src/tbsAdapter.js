'use strict';
// Plays an existing fight (two stat snapshots + extra enemies + seed) through the tactical engine (src/tbs.js) and returns it in the shape
// battle.simulate returns: { winner, rounds, log, hp }. Old events keep their old fields ({r,a,d,t:'hit'|'miss'|'heal',dmg,crit,blocked,counter,parts,heal,hp:[…per fighter]}),
// so saved battles and the classic player keep working; the engine adds events (turn, move, status, dot, taunt, death …) and `sk`/`mods`/`text` on blows.
const tbs = require('./tbs');

// formation: the hero on the left; enemies melee / tanks / beasts in front (columns 4-5), shooters, mages and healers behind them (6-7)
const HERO_CELL = [1, 2], FRONT = [[5, 2], [5, 1], [5, 3], [4, 0], [4, 4], [4, 2], [5, 0], [5, 4]], BACK = [[7, 2], [7, 0], [7, 4], [6, 1], [6, 3], [6, 2], [6, 0], [6, 4]];
const isBack = u => u.role === 'ranged' || u.role === 'mage' || u.role === 'support' || (u.range || 1) > 1;

function unitOf(content, c, team, cell, i) {
  const st = (content.classes[c.cls] && content.classes[c.cls].style) || {}, cls = content.classes[c.cls] || {}, S = c.stats, extra = c.tbs || {};
  const def = S.defense || 0, maxHp = c.maxHp || S.hp;
  const u = {
    id: i, name: c.name || ('Боец ' + (i + 1)), team, cell, hp: S.hp, maxHp, attack: S.attack, defense: def, speed: Math.max(1, S.speed * (st.speedMul || 1)),
    crit: S.crit || 0, critdmg: (S.critdmg || 0) + (st.critdmg || 0), dodge: S.dodge || 0, vamp: S.vamp || 0, pierce: st.pierce || 0,
    hitMul: st.hitMul || 1, strikes: st.strikes || 1, role: extra.role || cls.role || (team === 0 ? 'melee' : 'melee'), skills: (extra.skills || cls.skills || []).slice(),
  };
  if (extra.range) u.range = extra.range; if (extra.move !== undefined) u.move = extra.move; if (extra.accuracy) u.accuracy = extra.accuracy; if (extra.resist) u.resist = extra.resist;
  if (st.blockBase !== undefined) u.block = { chance: Math.min(st.blockCap || 45, st.blockBase + def * (st.blockPerDef || 0)), mul: st.blockMul, counter: st.counter || 0 };
  return u;
}

const ALLY_CELLS = [[1, 2], [1, 1], [1, 3], [0, 0], [0, 4], [0, 2], [2, 0], [2, 4]];
function simulate(content, a, b, seed, heals, extra, focus, K = 1) {             // K: how many leading fighters stand on the left (group events); the rest are the enemies
  const cfg = content.economy.battle, C = [a, b, ...(extra || [])], N = C.length;
  const units = C.map((c, i) => unitOf(content, c, i < K ? 0 : 1, i < K ? (ALLY_CELLS[i] || HERO_CELL) : HERO_CELL, i)), fr = FRONT.slice(), bk = BACK.slice();
  for (const u of units) if (u.team === 1) u.cell = (isBack(u) ? (bk.length ? bk : fr) : (fr.length ? fr : bk)).shift();
  const eng = tbs.create({ units, rules: { roundLen: 10000 / (units.reduce((x, u) => x + u.speed, 0) / N), maxRounds: cfg.maxRounds, speedCapRatio: cfg.speedCap || 2, critMult: cfg.critMult } }, seed);
  const hp = C.map(c => c.stats.hp), out = [], hq = (heals || []).slice().sort((x, y) => x - y), pct = (content.dungeon && content.dungeon.consumables && content.dungeon.consumables.items.potion.healPct) || 0.4;
  { const st = eng.S.log.find(e => e.type === 'start'); if (st) out.push({ r: 0, t: 'form', text: 'Расстановка', units: st.units }); }          // the starting formation: cells, roles, skills (the stage and the unit sheet read it)
  let seen = 0;
  const take = () => {
    const L = eng.S.log;
    for (; seen < L.length; seen++) {
      const e = L[seen]; if (e.type === 'start') continue;
      if (e.hp) for (const k of Object.keys(e.hp)) hp[+k] = e.hp[k];
      const o = { r: e.r, t: e.type, text: e.text };
      if (e.a !== undefined) o.a = e.a; if (e.d !== undefined) o.d = e.d;
      if (e.type === 'hit' || e.type === 'miss' || e.type === 'heal' || e.type === 'dot') o.hp = [...hp];
      for (const k of ['dmg', 'crit', 'blocked', 'counter', 'heal', 'parts', 'skill', 'mods', 'over', 'status', 'turns', 'falloff', 'cost', 'from', 'to', 'path', 'order', 'targets', 'winner', 'reason', 'n', 'item', 'disengage']) if (e[k] !== undefined) o[k] = e[k];
      if (e.type === 'hit' && e.skill && eng.S.skills[e.skill]) o.sk = eng.S.skills[e.skill].ru;
      if (e.type === 'heal' && e.skill && eng.S.skills[e.skill]) o.sk = eng.S.skills[e.skill].ru;
      if (e.type === 'turn' || e.type === 'round') o.rd = e.r;
      if (e.type === 'end') { o.hp = [...hp]; continue; }                         // the result is returned separately
      out.push(o);
    }
  };
  const potions = () => { while (hq.length && out.length >= hq[0]) { hq.shift(); eng.drink(0, pct); take(); } };
  take();
  for (let i = 0; i < 20000 && !eng.over; i++) { potions(); if (eng.over) break; eng.auto(); take(); }
  const r = eng.result(); take();
  const winner = r.winner === 0 ? 0 : 1;                                           // a draw (nobody died in time, equal health) counts for the defender
  return { winner, rounds: Math.min(r.rounds, cfg.maxRounds), log: out, hp };
}
module.exports = { simulate, unitOf, HERO_CELL, FRONT, BACK, isBack };
