// Deterministic auto-battle. Input: two stat snapshots + seed. Output: winner + full event log (client only REPLAYS it).
const { mulberry32 } = require('./rng');

function simulate(content, a, b, seed) {
  const cfg = content.economy.battle, rng = mulberry32(seed);
  const f = [{ ...a.stats }, { ...b.stats }], hp = [f[0].hp, f[1].hp], max = [...hp];
  const order = f[0].speed === f[1].speed ? (rng() < .5 ? [0, 1] : [1, 0]) : (f[0].speed > f[1].speed ? [0, 1] : [1, 0]);
  const log = []; let winner = -1, round = 0;
  for (round = 1; round <= cfg.maxRounds && winner < 0; round++) {
    for (const i of order) {
      const j = 1 - i;
      if (hp[0] <= 0 || hp[1] <= 0) break;
      if (rng() * 100 < f[j].dodge) { log.push({ r: round, a: i, t: 'miss', hp: [...hp] }); continue; }
      let dmg = Math.max(1, Math.round(f[i].attack * (0.9 + 0.2 * rng()) - f[j].defense * 0.5));
      const crit = rng() * 100 < f[i].crit; if (crit) dmg = Math.round(dmg * cfg.critMult);
      hp[j] = Math.max(0, hp[j] - dmg);
      log.push({ r: round, a: i, t: 'hit', dmg, crit, hp: [...hp] });
      if (hp[j] <= 0) { winner = i; break; }
    }
  }
  if (winner < 0) winner = hp[0] / max[0] >= hp[1] / max[1] ? 0 : 1;      // timeout: higher HP% wins (tie -> attacker)
  return { winner, rounds: Math.min(round - 1, cfg.maxRounds), log, hp };
}
module.exports = { simulate };
