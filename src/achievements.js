// emit(event, amount) updates progress and the number of reached tiers; the rewards are claimed by hand (claim()), each tier exactly once (grant key ach:<pid>:<id>:<tier>).
async function emit(tx, content, pid, event, amount, ts) {
  await require('./pass').track(tx, content, pid, event, amount, ts);
  for (const [id, a] of Object.entries(content.achievements)) {
    if (a.event !== event) continue;
    const mode = a.mode || 'sum';
    await tx.q(`INSERT INTO achievements (player_id,ach_id,progress,tier_done,tier_claimed) VALUES ($1,$2,0,0,0) ON CONFLICT DO NOTHING`, [pid, id]);
    const row = (await tx.q('SELECT progress, tier_done FROM achievements WHERE player_id=$1 AND ach_id=$2 FOR UPDATE', [pid, id]))[0];
    const progress = mode === 'max' ? Math.max(row.progress, amount) : row.progress + amount;
    let tier = row.tier_done;
    while (tier < a.tiers.length && progress >= a.tiers[tier].target) tier++;
    await tx.q('UPDATE achievements SET progress=$1, tier_done=$2 WHERE player_id=$3 AND ach_id=$4', [progress, tier, pid, id]);
  }
}
const bundleOf = r => ({ coins: r.coins, gems: r.gems, exp: r.exp, items: r.item ? [{ grade: r.item.grade }] : [], perks: r.perk ? [r.perk] : [] });
// pay every reached, unclaimed tier of one achievement (id) or of all of them (id = 'all')
async function claim(tx, content, pid, id, ts) {
  const { grant } = require('./grants'), { GameError } = require('./errors');
  if (id !== 'all' && !content.achievements[id]) throw new GameError('no_ach', 'Нет такого достижения', 404);
  const rows = await tx.q('SELECT ach_id, tier_done, tier_claimed FROM achievements WHERE player_id=$1 AND tier_done > tier_claimed' + (id === 'all' ? '' : ' AND ach_id=$2') + ' ORDER BY ach_id FOR UPDATE', id === 'all' ? [pid] : [pid, id]);
  const paid = { coins: 0, gems: 0, exp: 0 }, items = [], runes = []; let n = 0;
  for (const row of rows) {
    const a = content.achievements[row.ach_id]; if (!a) continue;
    for (let t = row.tier_claimed; t < row.tier_done; t++) {
      const g = await grant(tx, content, pid, `ach:${pid}:${row.ach_id}:${t}`, bundleOf(a.tiers[t].reward), ts);
      n++; if (g.duplicate) continue;
      for (const k of Object.keys(paid)) paid[k] += g.applied[k] || 0;
      items.push(...g.applied.items); runes.push(...(g.applied.perks || []));
    }
    await tx.q('UPDATE achievements SET tier_claimed=tier_done WHERE player_id=$1 AND ach_id=$2', [pid, row.ach_id]);
  }
  if (!n) throw new GameError('nothing', 'Нет наград к получению', 409);
  return { claimed: n, paid, items, runes };
}
async function ready(tx, pid) {
  return Number((await tx.q('SELECT COALESCE(SUM(tier_done - tier_claimed),0)::int AS n FROM achievements WHERE player_id=$1', [pid]))[0].n);
}
async function list(tx, content, pid) {
  const rows = await tx.q('SELECT ach_id, progress, tier_done, tier_claimed FROM achievements WHERE player_id=$1', [pid]);
  const m = {}; for (const r of rows) m[r.ach_id] = r;
  return Object.entries(content.achievements).map(([id, a]) => {
    const r = m[id] || { progress: 0, tier_done: 0, tier_claimed: 0 }, next = a.tiers[Math.min(r.tier_done, a.tiers.length - 1)];
    return { id, name: a.name, desc: a.desc, progress: Number(r.progress), tierDone: r.tier_done, tierClaimed: r.tier_claimed, ready: r.tier_done - r.tier_claimed, tiers: a.tiers.map(t => ({ target: t.target, reward: t.reward })), next: next.target, done: r.tier_done >= a.tiers.length };
  });
}
module.exports = { emit, claim, ready, list };
