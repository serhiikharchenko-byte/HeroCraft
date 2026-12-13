// Idle (AFK) income: accrues on the server from `collect_at`, rate grows with level and cleared bosses, capped by a time window.
const players = require('./players');
async function beaten(tx, pid) { const r = await tx.q('SELECT COUNT(*)::int AS n FROM boss_progress WHERE player_id=$1 AND wins>0', [pid]); return r[0].n; }
function rate(content, p, bosses, now) {
  const c = content.economy.collect, lvl = Math.max(1, p.level || 1);
  const coinsPerSec = c.perSec + c.perLevel * (lvl - 1) + c.perBoss * bosses;
  const expPerSec = c.expPerSec + c.expPerBoss * bosses;
  const capSec = c.capSec * (players.isPremium(p, now) ? c.premiumCapMult : 1);
  return { coinsPerSec, expPerSec, capSec };
}
function accrued(content, p, bosses, now) {
  const r = rate(content, p, bosses, now), c = content.economy.collect;
  const sec = Math.max(0, Math.min(r.capSec, (now - Number(p.collect_at)) / 1000));
  const pc = content.economy.paint, partsPerSec = pc.partsPerSec + pc.partsPerBoss * bosses;
  return { ...r, partsPerSec, sec, away: Math.max(0, (now - Number(p.collect_at)) / 1000), coins: Math.floor(sec * r.coinsPerSec), exp: Math.floor(sec * r.expPerSec), minSec: c.minSec };
}
// rare paint parts: the expected amount of the elapsed time, the fraction is rolled
const rollParts = (a) => { const x = a.sec * a.partsPerSec, n = Math.floor(x); return n + (Math.random() < x - n ? 1 : 0); };
const roll = x => { const n = Math.floor(x); return n + (Math.random() < x - n ? 1 : 0); };
function rollDrops(content, a, bosses) {                       // crafting pieces (only of the grades that are in the game) and enchant scrolls, rolled like paint parts
  const F = content.forge.afk, out = { scrolls: roll(a.sec * (F.scrollsPerSec + F.scrollsPerBoss * bosses)), pieces: {} };
  for (const g of content.order) { const n = F.pieces[g] ? roll(a.sec * F.pieces[g]) : 0; if (n > 0) out.pieces[g] = n; }
  return out;
}
module.exports = { beaten, rate, accrued, rollParts, rollDrops };
