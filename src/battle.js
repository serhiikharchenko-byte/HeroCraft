// Deterministic auto-battle. Input: two stat snapshots + seed. Output: winner + full event log (client only REPLAYS it).
const { mulberry32 } = require('./rng');

function simulateClassic(content, a, b, seed, heals, extra, focus) {          // heals: log indices at which side 0 drinks a potion (live dungeon fights); they consume no randomness, so the log before them is unchanged
  const cfg = content.economy.battle, rng = mulberry32(seed);
  // `extra`: more enemies fighting alongside `b` (index 2, 3...). The hero (0) hits the first living one of `focus` (default 1, 2, 3...), every enemy hits the hero.
  const C = [a, b, ...(extra || [])], N = C.length, order = focus || C.slice(1).map((_, k) => k + 1), grp = N > 2;
  const st = C.map(c => (content.classes[c.cls] && content.classes[c.cls].style) || {});      // weapon style of each side (see classes.json)
  const f = C.map(c => ({ ...c.stats })), hp = f.map(x => x.hp), max = [...hp], cap = C.map((c, i) => c.maxHp || f[i].hp);
  // turn meter: every fighter acts at a rate proportional to his speed (two-hander: heavy swing, slower). The faster one counts for at most
  // `speedCap` times the slower one, so a huge speed gap cannot lock the opponent out. A little jitter keeps the rhythm from being mechanical.
  const raw = C.map((_, i) => Math.max(1, f[i].speed * (st[i].speedMul || 1))), cap2 = cfg.speedCap || 2, foeRaw = raw.slice(1).reduce((x, y) => x + y, 0) / (N - 1);
  const spd = raw.map((r, i) => i === 0 ? Math.min(r, foeRaw * cap2) : Math.min(r, raw[0] * cap2));
  const flip = rng() < .5, nextAt = spd.map((x, i) => 0.5 / x + (i === 0 ? (flip ? 0 : 1e-9) : i === 1 ? (flip ? 1e-9 : 0) : i * 2e-9));                          // equal speed: a coin flip decides who opens
  const seq = []; for (let n = 0; n < cfg.maxRounds * N; n++) { let i = 0; for (let k = 1; k < N; k++) if (nextAt[k] < nextAt[i]) i = k; seq.push(i); nextAt[i] += (1 + (rng() - .5) * (cfg.speedJitter === undefined ? .16 : cfg.speedJitter)) / spd[i]; }
  // the hero's target is chosen by tactics, not by a fixed queue: the main enemy (last of `order`) is always left for last; among the helpers the hero first finishes
  // anyone he can kill with one blow, otherwise removes the one that threatens him most per point of health it has left (damage x speed / hp). No randomness: replays stay the same.
  const lastK = order[order.length - 1], hit0 = k => Math.max(1, f[0].attack * ((st[0].hitMul || 1) * (st[0].strikes || 1)) - f[k].defense * .5);
  const pickTarget = () => {
    const alive = order.filter(k => hp[k] > 0), pool = alive.length > 1 && grp ? alive.filter(k => k !== lastK) : alive; if (pool.length < 2) return pool[0];
    const kill = pool.filter(k => hp[k] <= hit0(k)); const cand = kill.length ? kill : pool;
    return cand.reduce((best, k) => (f[k].attack * spd[k] / hp[k] > f[best].attack * spd[best] / hp[best] + 1e-9 ? k : best), cand[0]);
  };
  const log = [], hq = (heals || []).slice().sort((x, y) => x - y); let winner = -1, round = 1;
  const potion = (r) => { while (hq.length && log.length >= hq[0]) { hq.shift(); const h = Math.min(Math.round(cap[0] * (content.dungeon.consumables.items.potion.healPct || .4)), cap[0] - hp[0]); if (h > 0) { hp[0] += h; log.push({ r, a: 0, t: 'heal', heal: h, hp: [...hp] }); } } };
  {
    let idx = 0;
    for (const i of seq) {
      round = Math.floor(idx++ / N) + 1;                                                 // a "round" = one action per fighter
      if (hp[i] <= 0) continue;
      if (hp[0] <= 0 || !order.some(k => hp[k] > 0)) break;
      const j = i === 0 ? pickTarget() : 0, tg = grp ? { d: j } : {};
      potion(round);
      if (rng() * 100 < f[j].dodge) { log.push({ r: round, a: i, ...tg, t: 'miss', hp: [...hp] }); continue; }
      const S = st[i], D = st[j], n = S.strikes || 1, mul = S.hitMul || 1, def = f[j].defense * (1 - (S.pierce || 0)) * .5;
      const cm = cfg.critMult + ((f[i].critdmg || 0) + (S.critdmg || 0)) / 100;
      const parts = []; let crit = false, dmg = 0;
      for (let k = 0; k < n; k++) {                                                      // dual wield: n lighter blows, each rolls its own damage and crit; defense is subtracted from every blow
        const raw = f[i].attack * mul * (0.9 + 0.2 * rng()); let d1 = Math.max(1, Math.round(Math.max(raw - def, raw * (cfg.minHit || 0))));
        const c1 = rng() * 100 < f[i].crit; if (c1) { d1 = Math.round(d1 * cm); crit = true; }
        parts.push(d1); dmg += d1;
      }
      let blocked = false;
      if (D.blockBase !== undefined) {                                                   // sword + shield: chance (grows with defense) to take reduced damage and answer with a counter-blow
        const bc = Math.min(D.blockCap || 45, D.blockBase + f[j].defense * (D.blockPerDef || 0));
        if (rng() * 100 < bc) { blocked = true; dmg = Math.max(1, Math.round(dmg * D.blockMul)); }
      }
      hp[j] = Math.max(0, hp[j] - dmg);
      const heal = f[i].vamp > 0 ? Math.min(Math.round(dmg * f[i].vamp / 100), cap[i] - hp[i]) : 0; if (heal > 0) hp[i] += heal;          // vampirism: % of the damage dealt comes back as HP
      const ev = { r: round, a: i, ...tg, t: 'hit', dmg, crit, hp: [...hp] }; if (heal > 0) ev.heal = heal; if (n > 1 && !blocked) ev.parts = parts; if (blocked) ev.blocked = true;
      log.push(ev);
      if (blocked && hp[j] > 0 && D.counter) {
        const cd = Math.max(1, Math.round(f[j].attack * D.counter * (0.9 + 0.2 * rng()) - f[i].defense * .25));
        hp[i] = Math.max(0, hp[i] - cd); log.push({ r: round, a: j, ...(grp ? { d: i } : {}), t: 'hit', dmg: cd, crit: false, counter: true, hp: [...hp] });
        if (hp[i] <= 0) { if (i === 0) { winner = 1; break; } if (!order.some(k => hp[k] > 0)) { winner = 0; break; } }
      }
      if (hp[j] <= 0) { if (j === 0) { winner = 1; break; } if (!order.some(k => hp[k] > 0)) { winner = 0; break; } }
    }
  }
  if (winner < 0) round = cfg.maxRounds;
  if (winner < 0) winner = hp[0] / max[0] >= order.reduce((x, k) => x + hp[k], 0) / order.reduce((x, k) => x + max[k], 0) ? 0 : 1;      // timeout: higher HP% wins (tie -> attacker)
  return { winner, rounds: Math.min(round, cfg.maxRounds), log, hp };
}
// the engine is chosen in economy.json battle.engine: 'tbs' (tactical turn-based, src/tbs.js) or 'classic' (this file's meter-based auto-battle)
function simulate(content, a, b, seed, heals, extra, focus) {
  return (content.economy.battle.engine === 'classic' ? simulateClassic : require('./tbsAdapter').simulate)(content, a, b, seed, heals, extra, focus);
}
module.exports = { simulate, simulateClassic };
