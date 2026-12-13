// Talent tree: level gives points (no stats); points are spent on nodes of independent branches. Respec costs coins.
const { GameError } = require('./errors');
const economy = require('./economy');
const players = require('./players');
const ranksOf = async (tx, pid) => { const o = {}; for (const r of await tx.q('SELECT node_id, rank FROM talent_ranks WHERE player_id=$1', [pid])) o[r.node_id] = r.rank; return o; };
const spentIn = (content, ranks, branch) => Object.entries(ranks).reduce((t, [id, r]) => t + ((content.talentNodes[id] || {}).branch === branch ? r : 0), 0);
const total = (content, level) => Math.max(0, (level - 1) * content.talents.pointsPerLevel);
async function info(tx, content, pid, level) {
  const ranks = await ranksOf(tx, pid), spent = Object.values(ranks).reduce((a, b) => a + b, 0), done = ((await tx.q('SELECT talent_resets FROM players WHERE id=$1', [pid]))[0] || {}).talent_resets || 0;
  return { ranks, spent, free0: done === 0, free: Math.max(0, total(content, level) - spent), total: total(content, level), tree: content.talents, resetCost: done === 0 ? 0 : content.talents.resetBase + content.talents.resetPerLevel * level };
}
async function learn(tx, content, pid, nodeId) {
  const p = await players.lock(tx, pid), n = content.talentNodes[nodeId]; if (!n) throw new GameError('bad_node', 'Нет такого таланта', 400);
  const ranks = await ranksOf(tx, pid), spent = Object.values(ranks).reduce((a, b) => a + b, 0);
  if (total(content, p.level) - spent < 1) throw new GameError('no_points', 'Нет свободных очков талантов', 409);
  if ((ranks[nodeId] || 0) >= n.max) throw new GameError('max_rank', 'Талант изучен полностью', 409);
  const gate = content.talents.gates[n.tier - 1] || 0; if (spentIn(content, ranks, n.branch) < gate) throw new GameError('locked', `Нужно ${gate} очков в этой ветке`, 409);
  if ((n.excl || []).some(x => ranks[x] > 0)) throw new GameError('excl', 'Нельзя вместе с выбранным талантом', 409);
  await tx.q('INSERT INTO talent_ranks (player_id,node_id,rank) VALUES ($1,$2,1) ON CONFLICT (player_id,node_id) DO UPDATE SET rank = talent_ranks.rank + 1', [pid, nodeId]);
  await require('./combat').refreshPower(tx, content, pid);
}
async function reset(tx, content, pid, now) {
  const p = await players.lock(tx, pid), cost = (p.talent_resets || 0) === 0 ? 0 : content.talents.resetBase + content.talents.resetPerLevel * p.level;
  if (!(await tx.q('SELECT 1 FROM talent_ranks WHERE player_id=$1', [pid])).length) throw new GameError('nothing', 'Нечего сбрасывать', 409);
  if (cost > 0) await economy.debit(tx, pid, 'coins', cost, 'talent_reset', 'talent', pid + ':' + now, now);
  await tx.q('UPDATE players SET talent_resets = talent_resets + 1 WHERE id=$1', [pid]);
  await tx.q('DELETE FROM talent_ranks WHERE player_id=$1', [pid]);
  await require('./combat').refreshPower(tx, content, pid);
  return { cost };
}
module.exports = { ranksOf, info, learn, reset, total };
