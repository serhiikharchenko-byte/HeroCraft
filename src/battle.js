// Deterministic auto-battle. Input: two stat snapshots + seed. Output: winner + full event log (client only REPLAYS it).
const { mulberry32 } = require('./rng');

function simulate(content, a, b, seed, heals) {          // heals: log indices at which side 0 drinks a potion (live dungeon fights); they consume no randomness, so the log before them is unchanged
  const cfg = content.economy.battle, rng = mulberry32(seed);
  const st = [a, b].map(c => (content.classes[c.cls] && content.classes[c.cls].style) || {});      // weapon style of each side (see classes.json)
  const f = [{ ...a.stats }, { ...b.stats }], hp = [f[0].hp, f[1].hp], max = [...hp], cap = [a.maxHp || f[0].hp, b.maxHp || f[1].hp];
  // turn meter: every fighter acts at a rate proportional to his speed (two-hander: heavy swing, slower). The faster one counts for at most
  // `speedCap` times the slower one, so a huge speed gap cannot lock the opponent out. A little jitter keeps the rhythm from being mechanical.
  const raw = [0, 1].map(i => Math.max(1, f[i].speed * (st[i].speedMul || 1))), cap2 = cfg.speedCap || 2;
  const spd = [Math.min(raw[0], raw[1] * cap2), Math.min(raw[1], raw[0] * cap2)];
  const flip = rng() < .5, nextAt = [0.5 / spd[0] + (flip ? 0 : 1e-9), 0.5 / spd[1] + (flip ? 1e-9 : 0)];                          // equal speed: a coin flip decides who opens
  const seq = []; for (let n = 0; n < cfg.maxRounds * 2; n++) { const i = nextAt[0] <= nextAt[1] ? 0 : 1; seq.push(i); nextAt[i] += (1 + (rng() - .5) * (cfg.speedJitter === undefined ? .16 : cfg.speedJitter)) / spd[i]; }
  const log = [], hq = (heals || []).slice().sort((x, y) => x - y); let winner = -1, round = 1;
  const potion = (r) => { while (hq.length && log.length >= hq[0]) { hq.shift(); const h = Math.min(Math.round(cap[0] * (content.dungeon.consumables.items.potion.healPct || .4)), cap[0] - hp[0]); if (h > 0) { hp[0] += h; log.push({ r, a: 0, t: 'heal', heal: h, hp: [...hp] }); } } };
  {
    let idx = 0;
    for (const i of seq) {
      round = Math.floor(idx++ / 2) + 1;                                                 // a "round" = two actions
      const j = 1 - i;
      if (hp[0] <= 0 || hp[1] <= 0) break;
      potion(round);
      if (rng() * 100 < f[j].dodge) { log.push({ r: round, a: i, t: 'miss', hp: [...hp] }); continue; }
      const S = st[i], D = st[j], n = S.strikes || 1, mul = S.hitMul || 1, def = f[j].defense * (1 - (S.pierce || 0)) * .5;
      const cm = cfg.critMult + ((f[i].critdmg || 0) + (S.critdmg || 0)) / 100;
      const parts = []; let crit = false, dmg = 0;
      for (let k = 0; k < n; k++) {                                                      // dual wield: n lighter blows, each rolls its own damage and crit; defense is subtracted from every blow
        let d1 = Math.max(1, Math.round(f[i].attack * mul * (0.9 + 0.2 * rng()) - def));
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
      const ev = { r: round, a: i, t: 'hit', dmg, crit, hp: [...hp] }; if (heal > 0) ev.heal = heal; if (n > 1 && !blocked) ev.parts = parts; if (blocked) ev.blocked = true;
      log.push(ev);
      if (blocked && hp[j] > 0 && D.counter) {
        const cd = Math.max(1, Math.round(f[j].attack * D.counter * (0.9 + 0.2 * rng()) - f[i].defense * .25));
        hp[i] = Math.max(0, hp[i] - cd); log.push({ r: round, a: j, t: 'hit', dmg: cd, crit: false, counter: true, hp: [...hp] });
        if (hp[i] <= 0) { winner = j; break; }
      }
      if (hp[j] <= 0) { winner = i; break; }
    }
  }
  if (winner < 0) round = cfg.maxRounds;
  if (winner < 0) winner = hp[0] / max[0] >= hp[1] / max[1] ? 0 : 1;      // timeout: higher HP% wins (tie -> attacker)
  return { winner, rounds: Math.min(round, cfg.maxRounds), log, hp };
}
module.exports = { simulate };
