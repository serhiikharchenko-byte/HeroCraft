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
  return { ...r, sec, away: Math.max(0, (now - Number(p.collect_at)) / 1000), coins: Math.floor(sec * r.coinsPerSec), exp: Math.floor(sec * r.expPerSec), minSec: c.minSec };
}
module.exports = { beaten, rate, accrued };
