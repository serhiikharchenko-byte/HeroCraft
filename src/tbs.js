'use strict';
// ───────────────────────────────────────────────────────────────────────────────────────────────────────────
//  TBS — tactical turn-based battle engine on the 8×5 hex board (odd-r offset, like the client board).
//  NOT WIRED INTO THE GAME YET: nothing requires this file except its tests. The existing auto-battle (src/battle.js) is untouched.
//
//  Pure + deterministic: the same setup + seed + the same actions always give the same log (own seeded RNG whose state is part of the snapshot).
//  Every number a player can see (forecast) is computed by the very same function that resolves the blow (`dmgFor`) — they cannot disagree.
//
//  TURN ORDER   Every unit has a clock `at` (time of its next turn). The unit with the smallest `at` acts; then `at += 10000 / speed`.
//               Ties: higher speed, then lower index (stable). Slow/haste change speed; defend brings the next turn 20% closer.
//               A "round" is 100 time units (a speed-100 unit acts once per round). The faster unit counts for at most `speedCapRatio`×
//               the slowest living enemy, so nobody can lock the opponent out.
//  A TURN       (1) start: bleed/burn tick, cooldowns −1, guard ends, a stunned unit loses the turn;
//               (2) MOVE any number of times while movement points (`move`) last — leaving an enemy's reach costs +1 (zone of control);
//               units block cells (no passing through anybody); (3) ONE action: skill / defend / potion / wait. The action ends the turn.
//  DAMAGE       attack × skill × variance(±10%) × positional mods − defense×0.5 (pierce lowers it), then crit ×(1.5+critdmg), guard −40%.
//               Positional mods (melee only): from behind +15% (and a shield cannot block), pincer +8% per other ally adjacent to the target (max 3).
//               Ranged/magic attacker adjacent to its target: ×0.75 (point blank). Magic cannot be dodged and ignores half the defense.
//  STATUS       stun (skip a turn; then 2 turns of "steady" immunity), bleed/burn (damage over time, ignore defense), taunt, haste, slow, guard.
//  END          one side wiped out; else after `maxRounds` or `stallRounds` without damage → higher HP share wins (exact tie = draw, winner −1).
// ───────────────────────────────────────────────────────────────────────────────────────────────────────────

const RULES = {
  cols: 8, rows: 5, roundLen: 100, maxRounds: 40, stallRounds: 8, startFrac: 0.5, speedCapRatio: 3,
  critMult: 1.5, variance: 0.1, dodgeCap: 60, resistCap: 80,
  flankBonus: 0.15, pincerBonus: 0.08, pincerMax: 3, pointBlank: 0.75, aoeFalloff: 0.7, magicPierce: 0.5, pierceCap: 0.9, minHit: 0.25,
  guardCut: 0.4, guardAdvance: 0.2, guardBlock: 15, zoc: 1, potionPct: 0.4, counterDef: 0.25, steadyTurns: 2,
};

// Skills. kind: enemy|ally|self. range: 'weapon' (the unit's own) or hexes. cd: own turns before it is usable again. ini: starting cooldown.
const SKILLS = {
  strike:   { ru: 'Удар', kind: 'enemy', range: 'weapon', mult: 1, cd: 0 },
  power:    { ru: 'Мощный удар', kind: 'enemy', range: 'weapon', mult: 1.45, cd: 4, ini: 1, pierce: 0.2 },
  cleave:   { ru: 'Рассекающий удар', kind: 'enemy', range: 1, mult: 0.75, cd: 3, ini: 1, shape: 'adjacent' },
  bash:     { ru: 'Оглушающий удар', kind: 'enemy', range: 1, mult: 0.8, cd: 5, ini: 2, status: { type: 'stun', turns: 1, chance: 50 } },
  rend:     { ru: 'Рваная рана', kind: 'enemy', range: 1, mult: 0.8, cd: 3, status: { type: 'bleed', turns: 3, power: 0.15, chance: 100 } },
  snipe:    { ru: 'Прицельный выстрел', kind: 'enemy', range: 6, mult: 1.3, cd: 4, ini: 1, pierce: 0.3 },
  fireball: { ru: 'Огненный шар', kind: 'enemy', range: 4, mult: 0.85, cd: 3, ini: 1, magic: true, aoe: 1, status: { type: 'burn', turns: 2, power: 0.2, chance: 100 } },
  taunt:    { ru: 'Вызов', kind: 'self', cd: 4, radius: 3, status: { type: 'taunt', turns: 2 } },
  heal:     { ru: 'Исцеление', kind: 'ally', range: 4, cd: 3, healMult: 1.2, magic: true },
};
const STATUS_RU = { stun: 'оглушение', bleed: 'кровотечение', burn: 'горение', taunt: 'вызов', haste: 'ускорение', slow: 'замедление', guard: 'защита', steady: 'стойкость' };

// ── hex geometry (odd-r: odd rows are shifted right by half a cell) ─────────────────────────────────────────
const D_EVEN = [[1, 0], [0, -1], [-1, -1], [-1, 0], [-1, 1], [0, 1]], D_ODD = [[1, 0], [1, -1], [0, -1], [-1, 0], [0, 1], [1, 1]];
const cube = (c, r) => { const x = c - (r - (r & 1)) / 2; return [x, -x - r, r]; };
const dist = (a, b) => { const p = cube(a[0], a[1]), q = cube(b[0], b[1]); return Math.max(Math.abs(p[0] - q[0]), Math.abs(p[1] - q[1]), Math.abs(p[2] - q[2])); };
const wx = c => c[0] + (c[1] & 1 ? 0.5 : 0);                                   // world x of a cell (for "who is behind whom")
const K = c => c[0] + ',' + c[1];
const cellName = c => String.fromCharCode(65 + c[0]) + (c[1] + 1);              // A1…J5
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const num = (x, d) => Number.isFinite(+x) ? +x : d;

function makeRng(seed) {                                                       // mulberry32 with its state exposed (so a battle can be saved and resumed)
  let a = (seed | 0) || 1;
  return { next() { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }, get state() { return a; } };
}

class Battle {
  constructor(S) { this.S = S; this.R = S.rules; this.rng = makeRng(S.rng); }
  // ── lookups ───────────────────────────────────────────────────────────────────────────────────────────
  get over() { return this.S.over; }
  unit(id) { return this.S.units.find(u => u.id === id); }
  live(team) { return this.S.units.filter(u => u.alive && (team === undefined || u.team === team)); }
  foes(u) { return this.live(1 - u.team); }
  mates(u) { return this.live(u.team).filter(o => o !== u); }
  at(cell) { return this.S.units.find(u => u.alive && u.cell[0] === cell[0] && u.cell[1] === cell[1]); }
  inBoard(c, r) { return c >= 0 && c < this.R.cols && r >= 0 && r < this.R.rows; }
  nbrs(cell) { const [c, r] = cell; return (r & 1 ? D_ODD : D_EVEN).map(d => [c + d[0], r + d[1]]).filter(p => this.inBoard(p[0], p[1])); }
  has(u, type) { return u.st.find(s => s.type === type); }
  skillDef(id) { return this.S.skills[id]; }
  rangeOf(u, sk) { return sk.range === 'weapon' ? u.range : sk.range; }
  get cur() { return this.S.over ? null : this.unit(this.S.cur); }

  // ── speed / clock ─────────────────────────────────────────────────────────────────────────────────────
  effSpeed(u) {
    let m = 1; for (const s of u.st) { if (s.type === 'haste') m += s.power; if (s.type === 'slow') m -= s.power; }
    let v = u.speed * clamp(m, 0.4, 2.5); const foe = this.foes(u);
    if (foe.length) v = Math.min(v, this.R.speedCapRatio * Math.min(...foe.map(f => f.speed)));
    return Math.max(1, v);
  }
  interval(u) { return 10000 / this.effSpeed(u); }
  // forecast of the next `n` turns (statuses assumed unchanged; the first stunned turn is flagged). Used for the order strip.
  order(n = 9) {
    const q = this.live().map(u => ({ u, at: u.at })), out = [];
    while (out.length < n && q.length) {
      let b = 0; for (let i = 1; i < q.length; i++) if (this.before(q[i], q[b])) b = i;
      const e = q[b], first = !out.some(o => o.id === e.u.id);
      out.push({ id: e.u.id, name: e.u.name, team: e.u.team, at: Math.round(e.at * 100) / 100, stun: first && !!this.has(e.u, 'stun') });
      e.at += this.interval(e.u);
    }
    return out;
  }
  before(x, y) { return x.at < y.at - 1e-9 || (Math.abs(x.at - y.at) <= 1e-9 && (x.u.speed > y.u.speed || (x.u.speed === y.u.speed && x.u.ord < y.u.ord))); }

  // ── log ───────────────────────────────────────────────────────────────────────────────────────────────
  L(ev, text) { const S = this.S; ev.n = S.log.length; ev.r = S.round; ev.t = Math.round(S.clock * 100) / 100; ev.text = text; S.log.push(ev); return ev; }
  hpMap(...us) { const o = {}; for (const u of us) o[u.id] = u.hp; return o; }

  // ── movement ──────────────────────────────────────────────────────────────────────────────────────────
  // Every cell the unit can reach with `mp` points: Map key → {cell, cost, prev}. Cells with units are impassable; leaving a cell next to an enemy costs +zoc.
  reach(u, mp = this.S.cur === u.id ? this.S.mp : u.move, from = u.cell) {
    const best = new Map([[K(from), { cell: from, cost: 0, prev: null }]]), open = [from];
    while (open.length) {
      open.sort((a, b) => best.get(K(a)).cost - best.get(K(b)).cost || a[1] - b[1] || a[0] - b[0]);
      const cur = open.shift(), cc = best.get(K(cur)).cost;
      const engaged = this.foes(u).some(f => dist(f.cell, cur) === 1), step = 1 + (engaged ? this.R.zoc : 0);
      for (const p of this.nbrs(cur)) {
        const occ = this.at(p); if (occ && occ !== u) continue;
        const nc = cc + step; if (nc > mp) continue;
        const old = best.get(K(p)); if (old && old.cost <= nc) continue;
        best.set(K(p), { cell: p, cost: nc, prev: K(cur) }); if (!open.some(o => K(o) === K(p))) open.push(p);
      }
    }
    return best;
  }
  pathTo(map, to) { const out = []; let k = K(to); while (k && map.has(k)) { out.push(map.get(k).cell); k = map.get(k).prev; } return out.reverse(); }

  // ── targeting ─────────────────────────────────────────────────────────────────────────────────────────
  usable(u, id) { const sk = this.skillDef(id); return !!sk && (id === 'strike' || u.skills.includes(id)) && (u.cd[id] || 0) <= 0; }
  // legal targets of a skill if the unit stood on `from`
  targets(u, id, from = u.cell) {
    const sk = this.skillDef(id); if (!sk) return [];
    if (sk.kind === 'self') return this.foes(u).some(f => dist(f.cell, from) <= sk.radius) ? [u] : [];
    const rg = this.rangeOf(u, sk);
    if (sk.kind === 'ally') return this.live(u.team).filter(a => a.hp < a.maxHp && dist(a.cell, from) <= rg);
    let t = this.foes(u).filter(f => dist(f.cell, from) <= rg);
    const tn = this.has(u, 'taunt'), src = tn && this.unit(tn.src);
    if (src && src.alive && t.includes(src)) t = [src];                          // taunted: must hit the taunter while he is within reach
    return t;
  }

  // ── damage maths (single source of truth for resolve + forecast + AI) ───────────────────────────────────
  // v: variance factor (0.9…1.1), crit: bool, blocked: bool. `from`: the attacker's cell (default: where he stands).
  dmgFor(att, def, sk, o = {}) {
    const R = this.R, from = o.from || att.cell, d = dist(from, def.cell), melee = d === 1, mods = [], magic = !!sk.magic;
    let mul = sk.mult * att.hitMul * (o.falloff || 1), flank = false;
    if (melee && !magic) {
      const rear = def.team === 0 ? wx(def.cell) - wx(from) : wx(from) - wx(def.cell);   // team 0 faces right, team 1 faces left
      if (rear >= 1) { flank = true; mul *= 1 + R.flankBonus; mods.push('в спину +' + Math.round(R.flankBonus * 100) + '%'); }
      const n = Math.min(R.pincerMax, this.mates(att).filter(a => dist(a.cell, def.cell) === 1).length);
      if (n) { mul *= 1 + R.pincerBonus * n; mods.push('в клещи +' + Math.round(R.pincerBonus * n * 100) + '%'); }
    }
    if (att.range > 1 && d === 1) { mul *= R.pointBlank; mods.push('в упор −' + Math.round((1 - R.pointBlank) * 100) + '%'); }
    const pierce = Math.min(R.pierceCap, att.pierce + (sk.pierce || 0) + (magic ? R.magicPierce : 0)), cm = R.critMult + att.critdmg / 100;
    const raw = att.attack * mul * (o.v === undefined ? 1 : o.v);
    let dmg = Math.max(1, Math.round(Math.max(raw - def.defense * (1 - pierce) * 0.5, raw * (R.minHit || 0))));       // armour never cuts a blow below minHit of its raw power
    if (o.crit) dmg = Math.round(dmg * cm);
    if (this.has(def, 'guard')) { dmg = Math.max(1, Math.round(dmg * (1 - R.guardCut))); mods.push('защита −' + Math.round(R.guardCut * 100) + '%'); }
    if (o.blocked && def.block) dmg = Math.max(1, Math.round(dmg * def.block.mul));
    return { dmg, mods, flank, melee };
  }
  hitChance(att, def, sk) { return sk.magic ? 100 : 100 - clamp(def.dodge - att.accuracy, 0, this.R.dodgeCap); }
  blockChance(att, def, sk, from = att.cell) {
    if (!def.block || sk.magic) return 0;
    const dd = dist(from, def.cell), rear = def.team === 0 ? wx(def.cell) - wx(from) : wx(from) - wx(def.cell);
    if (dd === 1 && rear >= 1) return 0;                                           // a shield does not cover the back
    return clamp(def.block.chance + (this.has(def, 'guard') ? this.R.guardBlock : 0), 0, 75);
  }
  // exhaustive distribution of one blow: [{p, dmg, crit, blocked}] over variance × crit × block (hit only)
  outcomes(att, def, sk, o = {}) {
    const out = [], N = 9, crit = clamp(att.crit, 0, 100) / 100, blk = this.blockChance(att, def, sk, o.from) / 100;
    for (const blocked of blk > 0 ? [false, true] : [false]) for (const c of crit > 0 ? [false, true] : [false]) for (let i = 0; i < N; i++) {
      const p = (blocked ? blk : 1 - blk) * (c ? crit : 1 - crit) / N, v = 1 - this.R.variance + 2 * this.R.variance * i / (N - 1);
      out.push({ p, crit: c, blocked, dmg: this.dmgFor(att, def, sk, { ...o, v, crit: c, blocked }).dmg });
    }
    return out;
  }
  // cheap estimate for the AI (3 variance points × crit/no crit, block as an average): expected capped damage and kill chance of one attack
  quick(att, def, sk, from, falloff) {
    const cr = clamp(att.crit, 0, 100) / 100, blk = this.blockChance(att, def, sk, from) / 100, nb = sk.aoe || sk.shape === 'adjacent' ? 1 : att.strikes, bm = 1 - blk * (1 - (def.block ? def.block.mul : 1));
    let exp = 0, kill = 0;
    for (const c of cr > 0 ? [false, true] : [false]) for (const v of [0.9, 1, 1.1]) {
      const p = (c ? cr : 1 - cr) / 3, d = this.dmgFor(att, def, sk, { from, v, crit: c, falloff }).dmg * nb * bm; exp += p * Math.min(d, def.hp); if (d >= def.hp) kill += p;
    }
    return { exp, kill };
  }
  // everything the UI needs to show before the player commits: hit %, damage range, average, kill chance, modifiers
  forecast(actorId, skillId, targetId, from) {
    const a = this.unit(actorId), d = this.unit(targetId), sk = this.skillDef(skillId); if (!a || !d || !sk || sk.kind !== 'enemy') return null;
    const f = from || a.cell, hit = this.hitChance(a, d, sk), oc = this.outcomes(a, d, sk, { from: f }), ds = oc.map(x => x.dmg);
    const exp = oc.reduce((s, x) => s + x.p * x.dmg, 0), kill = oc.reduce((s, x) => s + (x.dmg >= d.hp ? x.p : 0), 0);
    const base = this.dmgFor(a, d, sk, { from: f, v: 1 });
    const nb = sk.aoe || sk.shape === 'adjacent' ? 1 : a.strikes;
    return { hit, blows: nb, min: Math.min(...ds) * nb, max: Math.max(...ds) * nb, avg: Math.round(exp * nb * 10) / 10, crit: clamp(a.crit, 0, 100), block: this.blockChance(a, d, sk, f),
      kill: Math.round(hit * kill) / 100, mods: base.mods, dist: dist(f, d.cell), aoe: !!sk.aoe || sk.shape === 'adjacent' };
  }

  // ── what a player may do right now ────────────────────────────────────────────────────────────────────
  legal() {
    const u = this.cur; if (!u) return null;
    const moves = [...this.reach(u).values()].filter(x => x.cost > 0).map(x => ({ cell: x.cell, cost: x.cost }));
    const skills = ['strike', ...u.skills.filter(s => s !== 'strike')].map(id => {
      const sk = this.skillDef(id), cd = u.cd[id] || 0;
      return { id, ru: sk.ru, cd, ready: cd <= 0, targets: cd <= 0 ? this.targets(u, id).map(t => t.id) : [] };
    });
    return { actor: u.id, mp: this.S.mp, moves, skills, defend: true, wait: true, items: Object.entries(u.items).filter(([k, n]) => n > 0 && u.hp < u.maxHp).map(([k, n]) => ({ id: k, n })) };
  }

  // ── actions ───────────────────────────────────────────────────────────────────────────────────────────
  fail(error, text) { return { ok: false, error, text }; }
  do(a, actor) {
    const S = this.S; if (S.over) return this.fail('over', 'Бой уже закончен');
    const u = this.cur; if (actor !== undefined && actor !== u.id) return this.fail('not-your-turn', 'Сейчас ходит ' + u.name);
    if (!a || typeof a !== 'object') return this.fail('bad-action', 'Неверное действие');
    const from = S.log.length; let r;
    if (a.t === 'move') r = this.doMove(u, a.to);
    else if (a.t === 'act') r = this.doAct(u, a.skill || 'strike', a.target);
    else if (a.t === 'defend') r = this.doDefend(u);
    else if (a.t === 'item') r = this.doItem(u, a.item || 'potion');
    else if (a.t === 'end') { this.L({ type: 'wait', a: u.id }, u.name + ' пропускает ход'); this.endTurn(u); r = { ok: true }; }
    else return this.fail('bad-action', 'Неизвестное действие');
    if (!r.ok) return r;
    return { ok: true, events: S.log.slice(from), over: S.over, next: S.over ? null : S.cur };
  }
  doMove(u, to) {
    if (!Array.isArray(to) || to.length !== 2 || !Number.isInteger(to[0]) || !Number.isInteger(to[1]) || !this.inBoard(to[0], to[1])) return this.fail('bad-cell', 'Нет такой клетки');
    if (K(to) === K(u.cell)) return this.fail('same-cell', 'Вы уже здесь');
    if (this.at(to)) return this.fail('occupied', 'Клетка занята');
    const map = this.reach(u), hit = map.get(K(to)); if (!hit) return this.fail('unreachable', this.S.mp <= 0 ? 'Нет очков движения' : 'Слишком далеко или путь перекрыт');
    const path = this.pathTo(map, to), eng = this.foes(u).some(f => dist(f.cell, u.cell) === 1);
    const was = u.cell; u.cell = to.slice(); this.S.mp -= hit.cost; u.stat.moves += path.length - 1;
    this.L({ type: 'move', a: u.id, from: was, to: u.cell, path, cost: hit.cost, mp: this.S.mp, disengage: eng }, u.name + ' идёт ' + cellName(was) + ' → ' + cellName(u.cell) + ' (ОД ' + hit.cost + ', осталось ' + this.S.mp + ')' + (eng ? ' — выход из боя' : ''));
    return { ok: true };
  }
  doDefend(u) {
    u.st = u.st.filter(s => s.type !== 'guard'); u.st.push({ type: 'guard', turns: 99, power: this.R.guardCut });
    this.L({ type: 'guard', a: u.id }, u.name + ' встаёт в защиту: урон −' + Math.round(this.R.guardCut * 100) + '%, блок +' + this.R.guardBlock + '%, следующий ход раньше');
    this.endTurn(u, 1 - this.R.guardAdvance); return { ok: true };
  }
  doItem(u, item) {
    if (item !== 'potion') return this.fail('bad-item', 'Нет такого предмета');
    if ((u.items.potion || 0) <= 0) return this.fail('no-item', 'Зелий нет');
    if (u.hp >= u.maxHp) return this.fail('full-hp', 'Здоровье уже полное');
    const h = Math.min(Math.round(u.maxHp * this.R.potionPct), u.maxHp - u.hp); u.items.potion--; u.hp += h; u.stat.healed += h;
    this.S.lastEffect = this.S.round;
    this.L({ type: 'heal', a: u.id, d: u.id, heal: h, item: 'potion', hp: this.hpMap(u) }, u.name + ' пьёт зелье: +' + h + ' ЗД (' + u.hp + '/' + u.maxHp + ')');
    this.endTurn(u); return { ok: true };
  }
  // a potion outside the unit's own turn (the live dungeon: the player drinks at any moment). No turn is spent, no randomness is used.
  drink(id, pct) {
    const u = this.unit(id); if (!u || !u.alive || this.S.over) return 0;
    const h = Math.min(Math.round(u.maxHp * (pct === undefined ? this.R.potionPct : pct)), u.maxHp - u.hp); if (h <= 0) return 0;
    u.hp += h; u.stat.healed += h; this.S.lastEffect = this.S.round;
    this.L({ type: 'heal', a: u.id, d: u.id, heal: h, item: 'potion', hp: this.hpMap(u) }, u.name + ' пьёт зелье: +' + h + ' ЗД (' + u.hp + '/' + u.maxHp + ')'); return h;
  }
  doAct(u, id, targetId) {
    const sk = this.skillDef(id); if (!sk) return this.fail('bad-skill', 'Нет такого умения');
    if (!(id === 'strike' || u.skills.includes(id))) return this.fail('bad-skill', 'Умение не изучено');
    if ((u.cd[id] || 0) > 0) return this.fail('cooldown', sk.ru + ': перезарядка ещё ' + u.cd[id] + ' х.');
    const tg = sk.kind === 'self' ? u : this.unit(targetId);
    if (!tg || !tg.alive) return this.fail('bad-target', 'Нужна живая цель');
    if (sk.kind === 'enemy' && tg.team === u.team) return this.fail('bad-target', 'Это свой');
    if (sk.kind === 'ally' && tg.team !== u.team) return this.fail('bad-target', 'Нужен союзник');
    if (!this.targets(u, id).includes(tg)) {
      const tn = this.has(u, 'taunt'); if (sk.kind === 'enemy' && tn && this.unit(tn.src) && this.unit(tn.src).alive && tg.id !== tn.src && dist(u.cell, this.unit(tn.src).cell) <= this.rangeOf(u, sk)) return this.fail('taunted', 'Вызов: нужно бить ' + this.unit(tn.src).name);
      return this.fail('range', sk.kind === 'ally' && tg.hp >= tg.maxHp ? 'Здоровье уже полное' : 'Цель вне досягаемости');
    }
    u.cd[id] = sk.cd || 0;
    if (sk.kind === 'self') this.castTaunt(u, sk, id);
    else if (sk.kind === 'ally') this.castHeal(u, sk, id, tg);
    else this.castAttack(u, sk, id, tg);
    if (!this.checkEnd()) this.endTurn(u); return { ok: true };
  }
  castTaunt(u, sk, id) {
    const hit = this.foes(u).filter(f => dist(f.cell, u.cell) <= sk.radius);
    for (const f of hit) this.addStatus(f, { type: 'taunt', turns: sk.status.turns, src: u.id });
    this.S.lastEffect = this.S.round;
    this.L({ type: 'taunt', a: u.id, skill: id, targets: hit.map(f => f.id) }, u.name + ': «' + sk.ru + '» — ' + hit.map(f => f.name).join(', ') + ' обязаны бить его ' + sk.status.turns + ' х.');
  }
  castHeal(u, sk, id, tg) {
    const h = Math.min(Math.round(u.attack * sk.healMult * (1 - this.R.variance + 2 * this.R.variance * this.rng.next())), tg.maxHp - tg.hp);
    tg.hp += h; u.stat.healed += h; this.S.lastEffect = this.S.round;
    this.L({ type: 'heal', a: u.id, d: tg.id, skill: id, heal: h, hp: this.hpMap(tg) }, u.name + ': «' + sk.ru + '» → ' + tg.name + ' +' + h + ' ЗД (' + tg.hp + '/' + tg.maxHp + ')');
  }
  castAttack(u, sk, id, tg) {
    let list = [{ t: tg, f: 1 }];
    if (sk.aoe) list = list.concat(this.foes(u).filter(f => f !== tg && dist(f.cell, tg.cell) <= sk.aoe).sort((a, b) => a.ord - b.ord).map(f => ({ t: f, f: this.R.aoeFalloff })));
    if (sk.shape === 'adjacent') list = [{ t: tg, f: 1 }].concat(this.foes(u).filter(f => f !== tg && dist(f.cell, u.cell) === 1).sort((a, b) => a.ord - b.ord).map(f => ({ t: f, f: 1 })));
    for (const { t, f } of list) { if (!u.alive) break; if (t.alive) this.strikeOne(u, t, sk, id, f); }
  }
  strikeOne(att, def, sk, id, falloff) {
    const R = this.R, rng = this.rng;
    if (rng.next() * 100 >= this.hitChance(att, def, sk)) {
      def.stat.dodged++; this.L({ type: 'miss', a: att.id, d: def.id, skill: id }, def.name + ' уклоняется от «' + sk.ru + '» (' + att.name + ')'); return;
    }
    const n = sk.aoe || sk.shape === 'adjacent' ? 1 : att.strikes, parts = []; let crit = false, blocked = false, r = { mods: [] };
    const bc = this.blockChance(att, def, sk);
    for (let k = 0; k < n; k++) {                                                    // dual wield: n lighter blows, each with its own variance and crit; one dodge roll and one block roll for the whole attack
      const v = 1 - R.variance + 2 * R.variance * rng.next(), c = rng.next() * 100 < clamp(att.crit, 0, 100);
      r = this.dmgFor(att, def, sk, { v, crit: c, falloff }); parts.push(r.dmg); if (c) crit = true;
    }
    blocked = rng.next() * 100 < bc;
    let total = parts.reduce((x, y) => x + y, 0); if (blocked && def.block) total = Math.max(1, Math.round(total * def.block.mul));
    let dmg = Math.min(total, def.hp); const over = total - dmg; def.hp -= dmg; att.stat.dealt += dmg; def.stat.taken += dmg; this.S.lastEffect = this.S.round;
    let heal = 0; if (att.vamp > 0 && att.alive) { heal = Math.min(Math.round(dmg * att.vamp / 100), att.maxHp - att.hp); att.hp += heal; att.stat.healed += heal; }
    const ev = { type: 'hit', a: att.id, d: def.id, skill: id, dmg, crit, hp: this.hpMap(att, def) }; if (blocked) ev.blocked = true; if (n > 1 && !blocked) ev.parts = parts; if (heal) ev.heal = heal; if (over) ev.over = over; if (r.mods.length) ev.mods = r.mods; if (falloff !== 1) ev.falloff = falloff;
    this.L(ev, att.name + ' → ' + def.name + ': «' + sk.ru + '» −' + dmg + (crit ? ' КРИТ!' : '') + (blocked ? ' (блок)' : '') + (r.mods.length ? ' [' + r.mods.join(', ') + ']' : '') + ' (' + def.hp + '/' + def.maxHp + ')' + (heal ? ' · вампиризм +' + heal : ''));
    if (def.hp <= 0) { this.kill(def, att); return; }
    if (sk.status && sk.kind === 'enemy') this.tryStatus(att, def, sk);
    if (blocked && def.block && def.block.counter && dist(att.cell, def.cell) === 1 && def.alive) {            // block → counter-blow (cannot be countered again)
      const cv = 1 - R.variance + 2 * R.variance * rng.next(), cd = Math.max(1, Math.round(def.attack * def.block.counter * cv - att.defense * R.counterDef)), c2 = Math.min(cd, att.hp);
      att.hp -= c2; def.stat.dealt += c2; att.stat.taken += c2;
      this.L({ type: 'hit', a: def.id, d: att.id, skill: 'counter', dmg: c2, counter: true, crit: false, hp: this.hpMap(def, att) }, def.name + ' отвечает контрударом → ' + att.name + ' −' + c2 + ' (' + att.hp + '/' + att.maxHp + ')');
      if (att.hp <= 0) this.kill(att, def);
    }
  }
  tryStatus(att, def, sk) {
    const st = sk.status; if (rngPct(this.rng, (st.chance === undefined ? 100 : st.chance) * (1 - clamp(def.resist, 0, this.R.resistCap) / 100))) return this.addStatus(def, { type: st.type, turns: st.turns, power: st.power || 0, src: att.id, amount: Math.max(1, Math.round(att.attack * (st.power || 0))) });
    this.L({ type: 'resist', a: att.id, d: def.id, status: st.type }, def.name + ' сопротивляется эффекту «' + STATUS_RU[st.type] + '»');
  }
  addStatus(u, s) {
    if (s.type === 'stun' && this.has(u, 'steady')) { this.L({ type: 'resist', d: u.id, status: 'stun', steady: true }, u.name + ' стойко держится: оглушение не действует'); return false; }
    const old = this.has(u, s.type);
    if (old) { old.turns = Math.max(old.turns, s.turns); if ((s.amount || 0) > (old.amount || 0)) { old.amount = s.amount; old.power = s.power; old.src = s.src; } if (s.type === 'taunt') old.src = s.src; }
    else u.st.push({ ...s });
    this.L({ type: 'status', d: u.id, status: s.type, turns: s.turns, src: s.src }, u.name + ': ' + STATUS_RU[s.type] + ' на ' + s.turns + ' х.' + (s.amount ? ' (' + s.amount + '/ход)' : '')); return true;
  }
  kill(def, by) {
    def.alive = false; def.hp = 0; def.st = []; if (by) by.stat.kills++;
    this.L({ type: 'death', d: def.id, by: by ? by.id : null, cell: def.cell }, def.name + ' повержен' + (by ? ' (' + by.name + ')' : '') + '!');
  }
  checkEnd() {
    const a = this.live(0).length, b = this.live(1).length; if (a && b) return false;
    this.finish(a ? 0 : b ? 1 : -1, 'wipe'); return true;
  }
  finish(winner, reason) {
    const S = this.S; if (S.over) return; S.over = true; S.winner = winner; S.reason = reason; S.cur = null;
    const share = t => { const us = S.units.filter(u => u.team === t); return us.reduce((s, u) => s + u.hp, 0) / us.reduce((s, u) => s + u.maxHp, 0); };
    if (reason === 'timeout') { const x = share(0), y = share(1); S.winner = Math.abs(x - y) < 1e-9 ? -1 : x > y ? 0 : 1; }
    this.L({ type: 'end', winner: S.winner, reason, rounds: S.round, hp: this.hpMap(...S.units) }, S.winner < 0 ? 'Ничья' : (S.winner === 0 ? 'Победа левой стороны' : 'Победа правой стороны') + (reason === 'timeout' ? ' по здоровью (время вышло)' : ''));
  }

  // ── turn flow ─────────────────────────────────────────────────────────────────────────────────────────
  endTurn(u, k = 1) {
    if (this.S.over) return;
    for (const s of [...u.st]) {
      if (s.type === 'guard') continue;                                               // guard ends at the owner's NEXT turn start
      if (--s.turns <= 0) {
        u.st.splice(u.st.indexOf(s), 1);
        this.L({ type: 'statusEnd', d: u.id, status: s.type }, u.name + ': ' + STATUS_RU[s.type] + ' закончилось');
        if (s.type === 'stun') u.st.push({ type: 'steady', turns: this.R.steadyTurns });
      }
    }
    u.at += this.interval(u) * k; this.S.cur = null; this.advance();
  }
  advance() {
    const S = this.S;
    for (let guard = 0; guard < 10000 && !S.over; guard++) {
      if (S.round > this.R.maxRounds || S.round - S.lastEffect >= this.R.stallRounds) { this.finish(0, 'timeout'); return; }
      const q = this.live().map(u => ({ u, at: u.at })); let b = q[0];
      for (const e of q) if (this.before(e, b)) b = e;
      const u = b.u; S.clock = Math.max(S.clock, u.at);
      const rd = Math.floor(S.clock / this.R.roundLen) + 1;
      if (rd !== S.round) { S.round = rd; if (rd > this.R.maxRounds) continue; this.L({ type: 'round', n: rd }, 'Раунд ' + rd); }
      S.cur = u.id; S.mp = u.move; u.stat.turns++;
      this.L({ type: 'turn', a: u.id, order: this.order(9).map(o => o.id) }, 'Ход: ' + u.name);
      const g = this.has(u, 'guard'); if (g) u.st.splice(u.st.indexOf(g), 1);
      for (const s of [...u.st]) if (s.type === 'bleed' || s.type === 'burn') {      // damage over time: ignores defense, may kill before the unit acts
        const d = Math.min(s.amount, u.hp); u.hp -= d; u.stat.taken += d; const src = this.unit(s.src); if (src) src.stat.dealt += d; S.lastEffect = S.round;
        this.L({ type: 'dot', d: u.id, status: s.type, dmg: d, hp: this.hpMap(u) }, u.name + ': ' + STATUS_RU[s.type] + ' −' + d + ' (' + u.hp + '/' + u.maxHp + ')');
        if (u.hp <= 0) { this.kill(u, src && src.alive ? src : null); break; }
      }
      if (!u.alive) { if (this.checkEnd()) return; S.cur = null; continue; }
      for (const id of Object.keys(u.cd)) if (u.cd[id] > 0) u.cd[id]--;
      if (this.has(u, 'stun')) {
        this.L({ type: 'stunned', a: u.id }, u.name + ' оглушён и пропускает ход');
        for (const s of [...u.st]) if (s.type !== 'guard' && --s.turns <= 0) { u.st.splice(u.st.indexOf(s), 1); this.L({ type: 'statusEnd', d: u.id, status: s.type }, u.name + ': ' + STATUS_RU[s.type] + ' закончилось'); if (s.type === 'stun') u.st.push({ type: 'steady', turns: this.R.steadyTurns }); }
        u.at += this.interval(u); S.cur = null; continue;
      }
      return;
    }
  }

  // ── AI ────────────────────────────────────────────────────────────────────────────────────────────────
  // Pure (no randomness): scores every (cell to stand on × skill × target) and also "go closer", "drink", "defend". Ties keep enumeration order.
  threat(e) { return e.attack * e.speed / Math.max(1, e.hp); }
  danger(u, cell) {
    let d = 0; for (const e of this.foes(u)) {
      const dd = dist(e.cell, cell), w = dd <= e.range ? 1 : dd <= e.range + e.move ? 0.6 : 0; if (w) d += w * e.attack * 0.8 / Math.max(1, u.hp);
    }
    return Math.min(3, d);
  }
  plan(u = this.cur) {
    const reach = [...this.reach(u).values()], fr = { ranged: 1, mage: 1, support: 1, melee: 0.4, tank: 0.15 }[u.role] ?? 0.5, foes = this.foes(u);
    const tot = foes.reduce((s, e) => s + this.threat(e), 0) || 1; let best = { score: -1e9, move: null, act: { t: 'defend' } };
    const consider = (score, move, act) => { if (score > best.score + 1e-9) best = { score, move, act }; };
    const lowHp = u.hp / u.maxHp;
    consider(2 + (lowHp < 0.5 ? this.danger(u, u.cell) * 10 : 0), null, { t: 'defend' });
    if ((u.items.potion || 0) > 0 && lowHp < 0.4) consider(70 * (1 - lowHp) + this.danger(u, u.cell) * 10, null, { t: 'item', item: 'potion' });
    for (const rc of reach) {
      const from = rc.cell, mv = rc.cost > 0 ? from : null, pos = -this.danger(u, from) * fr * 30 - rc.cost * 0.6;
      let adj = 0; for (const e of foes) if (dist(e.cell, from) === 1) adj++;
      const posRole = (u.role === 'ranged' || u.role === 'mage') && !adj ? 6 : u.role === 'tank' ? Math.min(adj, 2) * 3 : 0;
      for (const id of ['strike', ...u.skills.filter(s => s !== 'strike')]) {
        if (!this.usable(u, id)) continue; const sk = this.skillDef(id);
        if (sk.kind === 'self') { const n = foes.filter(f => dist(f.cell, from) <= sk.radius && !(this.has(f, 'taunt') && this.has(f, 'taunt').src === u.id)).length; if (n) consider(12 + 6 * n + pos + posRole, mv, { t: 'act', skill: id, target: u.id }); continue; }
        for (const t of this.targets(u, id, from)) {
          let sc = pos + posRole;
          if (sk.kind === 'ally') { const miss = Math.min(t.maxHp - t.hp, Math.round(u.attack * sk.healMult)); sc += miss / t.maxHp * 120 + (t.hp / t.maxHp < 0.35 ? 30 : 0); consider(sc, mv, { t: 'act', skill: id, target: t.id }); continue; }
          const hitList = [t].concat(sk.aoe ? foes.filter(f => f !== t && dist(f.cell, t.cell) <= sk.aoe) : sk.shape === 'adjacent' ? foes.filter(f => f !== t && dist(f.cell, from) === 1) : []);
          for (const h of hitList) {
            const q = this.quick(u, h, sk, from, h === t ? 1 : (sk.aoe ? this.R.aoeFalloff : 1)), hc = this.hitChance(u, h, sk) / 100, exp = hc * q.exp, kp = hc * q.kill;
            sc += exp / h.maxHp * 60 + kp * 50 + (h === t ? this.threat(h) / tot * 15 : 0) + (sk.status && h.hp > exp ? { stun: 25, bleed: 10, burn: 10 }[sk.status.type] * hc : 0) * (this.has(h, sk.status && sk.status.type) ? 0.2 : 1);
          }
          consider(sc, mv, { t: 'act', skill: id, target: t.id });
        }
      }
    }
    if (best.act.t === 'defend' && foes.length) {         // nothing to hit from anywhere: close in on the most dangerous reachable foe (ranged: to firing range)
      const goal = foes.slice().sort((a, b) => dist(a.cell, u.cell) - dist(b.cell, u.cell) || b.id - a.id)[0], want = u.range > 1 ? Math.min(u.range, 4) : 1;
      let bc = null, bs = 1e9; for (const rc of reach) { const d = Math.abs(dist(rc.cell, goal.cell) - want) * 10 + this.danger(u, rc.cell) * (u.range > 1 ? 4 : 1) + rc.cost * 0.1; if (d < bs - 1e-9) { bs = d; bc = rc; } }
      if (bc && bc.cost > 0 && bs < Math.abs(dist(u.cell, goal.cell) - want) * 10 + this.danger(u, u.cell) * (u.range > 1 ? 4 : 1) - 1e-9) return { move: bc.cell, act: { t: 'end' }, score: 0 };
      return { move: null, act: { t: 'end' }, score: 0 };
    }
    return best;
  }
  // Play the current unit's whole turn by AI. Returns the events it produced.
  auto() {
    const u = this.cur; if (!u) return []; const from = this.S.log.length, p = this.plan(u);
    if (p.move) { const r = this.do({ t: 'move', to: p.move }); if (!r.ok) this.do({ t: 'defend' }); }
    if (!this.S.over && this.S.cur === u.id) { const r = this.do(p.act); if (!r.ok) this.do({ t: 'end' }); }
    return this.S.log.slice(from);
  }
  // Play until the battle ends (both sides by AI); `max` caps the number of turns as a last-resort safety net.
  run(max = 5000) { for (let i = 0; i < max && !this.S.over; i++) this.auto(); if (!this.S.over) this.finish(0, 'timeout'); return this.result(); }

  result() {
    const S = this.S;
    return { over: S.over, winner: S.winner, reason: S.reason, rounds: S.round, log: S.log, hp: this.hpMap(...S.units), stats: Object.fromEntries(S.units.map(u => [u.id, { name: u.name, team: u.team, ...u.stat, alive: u.alive, hp: u.hp }])) };
  }
  snapshot() { const o = JSON.parse(JSON.stringify(this.S)); o.rng = this.rng.state; return o; }
  ascii() {
    const rows = []; for (let r = 0; r < this.R.rows; r++) { let s = r & 1 ? ' ' : ''; for (let c = 0; c < this.R.cols; c++) { const u = this.at([c, r]); s += (u ? (u.team ? String.fromCharCode(97 + u.ord % 26) : String.fromCharCode(65 + u.ord % 26)) : '.') + ' '; } rows.push(s); }
    return rows.join('\n');
  }
}
const rngPct = (rng, pct) => rng.next() * 100 < pct;

// ── creation / restore ──────────────────────────────────────────────────────────────────────────────────────
// setup: { units: [{ name, team 0|1, cell [c,r], hp, attack, defense, speed, crit, critdmg, dodge, accuracy, resist, vamp, pierce, range, move, role,
//                    block {chance, mul, counter}, skills [ids], items {potion:n}, id? }], rules?: {...}, skills?: {...custom/override} }
function create(setup, seed = 1) {
  if (!setup || !Array.isArray(setup.units)) throw new Error('tbs: setup.units is required');
  const rules = { ...RULES, ...(setup.rules || {}) }, skills = { ...SKILLS, ...(setup.skills || {}) }, taken = new Set(), ids = new Set();
  const inB = c => Array.isArray(c) && Number.isInteger(c[0]) && Number.isInteger(c[1]) && c[0] >= 0 && c[0] < rules.cols && c[1] >= 0 && c[1] < rules.rows;
  const units = setup.units.map((x, i) => {
    if (x.team !== 0 && x.team !== 1) throw new Error('tbs: unit ' + i + ' needs team 0 or 1');
    if (!inB(x.cell)) throw new Error('tbs: unit ' + i + ' is off the board');
    if (taken.has(K(x.cell))) throw new Error('tbs: cell ' + cellName(x.cell) + ' is taken twice'); taken.add(K(x.cell));
    const id = x.id === undefined ? i : x.id; if (ids.has(id)) throw new Error('tbs: duplicate unit id ' + id); ids.add(id);
    const hp = Math.max(1, Math.round(num(x.hp, 1))), range = Math.max(1, Math.round(num(x.range, x.role === 'ranged' || x.role === 'mage' ? 4 : 1)));
    const sk = (x.skills || []).filter(s => skills[s] && s !== 'strike');
    const u = {
      id, ord: i, name: String(x.name || 'Боец ' + (i + 1)), team: x.team, cell: x.cell.slice(), hp: Math.min(hp, Math.round(num(x.maxHp, hp))) , maxHp: Math.max(hp, Math.round(num(x.maxHp, hp))),
      attack: Math.max(0, num(x.attack, 1)), defense: Math.max(0, num(x.defense, 0)), speed: Math.max(1, num(x.speed, 100)),
      crit: clamp(num(x.crit, 0), 0, 100), critdmg: Math.max(0, num(x.critdmg, 0)), dodge: clamp(num(x.dodge, 0), 0, 100), accuracy: Math.max(0, num(x.accuracy, 0)),
      resist: clamp(num(x.resist, 0), 0, 100), vamp: clamp(num(x.vamp, 0), 0, 100), pierce: clamp(num(x.pierce, 0), 0, 0.9),
      hitMul: Math.max(0.05, num(x.hitMul, 1)), strikes: Math.max(1, Math.round(num(x.strikes, 1))), range, move: Math.max(0, Math.round(num(x.move, range > 1 ? 2 : 3))), role: x.role || (range > 1 ? 'ranged' : 'melee'), skills: sk,
      block: x.block ? { chance: clamp(num(x.block.chance, 0), 0, 75), mul: clamp(num(x.block.mul, 0.5), 0, 1), counter: Math.max(0, num(x.block.counter, 0)) } : null,
      items: { ...(x.items || {}) }, cd: {}, st: [], alive: true, at: 0, stat: { dealt: 0, taken: 0, healed: 0, kills: 0, turns: 0, moves: 0, dodged: 0 },
    };
    for (const s of sk) u.cd[s] = skills[s].ini ? skills[s].ini + 1 : 0;           // ini N: usable from the (N+1)-th own turn (the first turn's start already ticks it once)
    return u;
  });
  if (!units.some(u => u.team === 0) || !units.some(u => u.team === 1)) throw new Error('tbs: both teams need at least one unit');
  const S = { rules, skills, units, clock: 0, round: 1, cur: null, mp: 0, over: false, winner: -1, reason: null, lastEffect: 1, log: [], rng: seed };
  const b = new Battle(S);
  for (const u of units) u.at = b.interval(u) * rules.startFrac + u.ord * 1e-6;
  b.L({ type: 'start', units: units.map(u => ({ id: u.id, name: u.name, team: u.team, cell: u.cell, hp: u.hp, maxHp: u.maxHp, role: u.role, range: u.range, move: u.move, skills: (u.skills || []).slice() })) }, 'Бой начался: ' + units.filter(u => u.team === 0).map(u => u.name).join(', ') + ' против ' + units.filter(u => u.team === 1).map(u => u.name).join(', '));
  b.advance(); return b;
}
function restore(snap) { const S = JSON.parse(JSON.stringify(snap)); return new Battle(S); }

module.exports = { create, restore, RULES, SKILLS, dist, cellName };
