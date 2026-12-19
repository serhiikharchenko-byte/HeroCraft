// Idle (AFK) income: accrues on the server from `collect_at`, rate grows with level and cleared bosses, capped by a time window.
const players = require('./players');
async function beaten(tx, pid) { const r = await tx.q('SELECT COUNT(*)::int AS n FROM boss_progress WHERE player_id=$1 AND wins>0', [pid]); return r[0].n; }
// crafting pieces per second: the base rate plus what every beaten stage added (stages unlock in order, so the beaten ones are the first `n`)
function piecesPerSec(content, n) {
  const out = { ...content.forge.afk.pieces };
  for (const id of content.bossOrder.slice(0, n)) for (const [g, v] of Object.entries(((content.bossById[id] || {}).afk || {}).pieces || {})) out[g] = (out[g] || 0) + v;
  return out;
}
// what the AFK farm yields in 24 h with `n` stages beaten (shown on the stage result: before -> after)
function daily(content, p, n, now) {
  const a = accrued(content, p, n, now, 86400), pcs = {};
  for (const [g, v] of Object.entries(a.piecesPerSec)) if (content.order.includes(g) && v > 0) pcs[g] = Math.round(v * 86400);
  return { coins: a.coins, exp: a.exp, pieces: pcs };
}
function rate(content, p, bosses, now) {
  const c = content.economy.collect, lvl = Math.max(1, p.level || 1);
  const v = require('./vip').effective(content, Number(p.vip_level) || 0);          // VIP: a longer window and a bonus to the income (the bonus of the current level)
  const coinsPerSec = (c.perSec + c.perLevel * (lvl - 1) + c.perBoss * bosses) * (1 + v.goldPct / 100);
  const expPerSec = (c.expPerSec + c.expPerBoss * bosses) * (1 + v.expPct / 100);
  const capSec = c.capSec * (players.isPremium(p, now) ? c.premiumCapMult : 1) + v.afkMin * 60;
  return { coinsPerSec, expPerSec, capSec };
}
function accrued(content, p, bosses, now, fixedSec) {          // fixedSec: a sweep pays this many seconds at once, whatever the collect timer says
  const r = rate(content, p, bosses, now), c = content.economy.collect;
  const sec = fixedSec !== undefined ? fixedSec : Math.max(0, Math.min(r.capSec, (now - Number(p.collect_at)) / 1000));
  const pc = content.economy.paint, partsPerSec = pc.partsPerSec + pc.partsPerBoss * bosses;
  return { ...r, partsPerSec, sec, away: fixedSec !== undefined ? 0 : Math.max(0, (now - Number(p.collect_at)) / 1000), coins: Math.floor(sec * r.coinsPerSec), exp: Math.floor(sec * r.expPerSec), minSec: c.minSec, piecesPerSec: piecesPerSec(content, bosses) };
}
// rare paint parts: the expected amount of the elapsed time, the fraction is rolled
const rollParts = (a) => { const x = a.sec * a.partsPerSec, n = Math.floor(x); return n + (Math.random() < x - n ? 1 : 0); };
const roll = x => { const n = Math.floor(x); return n + (Math.random() < x - n ? 1 : 0); };
function rollDrops(content, a, bosses) {                       // crafting pieces (only of the grades that are in the game) and enchant scrolls, rolled like paint parts
  const F = content.forge.afk, out = { scrolls: roll(a.sec * (F.scrollsPerSec + F.scrollsPerBoss * bosses)), pieces: {} };
  for (const g of content.order) { const n = a.piecesPerSec[g] ? roll(a.sec * a.piecesPerSec[g]) : 0; if (n > 0) out.pieces[g] = n; }
  return out;
}
// pays an accrual out (coins, XP, paint parts, scrolls, pieces); `tag` keeps every payout's ledger keys unique. Shared by the normal collect and the sweep
async function pay(tx, content, pid, a, tag, now) {
  const economy = require('./economy'), combat = require('./combat'), reason = tag.split(':')[0];
  if (a.coins > 0) await economy.credit(tx, pid, 'coins', a.coins, reason, reason, tag, now);
  let level = null; if (a.exp > 0) { level = await players.addExp(tx, content, pid, a.exp); await combat.refreshPower(tx, content, pid); }
  const parts = rollParts(a); if (parts > 0) await economy.credit(tx, pid, 'paintparts', parts, reason + '_paint', reason, tag, now);
  const dr = rollDrops(content, a, await beaten(tx, pid)); if (dr.scrolls > 0) await economy.credit(tx, pid, 'scrolls', dr.scrolls, reason + '_scroll', reason, tag, now);
  for (const [g, n] of Object.entries(dr.pieces)) await economy.credit(tx, pid, 'piece_' + g, n, reason + '_pieces', reason, tag, now);
  return { amount: a.coins, exp: a.exp, parts, scrolls: dr.scrolls, pieces: dr.pieces, level, sec: Math.round(a.sec) };
}
module.exports = { piecesPerSec, daily, beaten, rate, accrued, rollParts, rollDrops, pay };
