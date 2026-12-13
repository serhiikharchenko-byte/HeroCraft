// emit(event, amount) updates progress; every reached tier pays its reward exactly once (grant key ach:<id>:<tier>).
async function emit(tx, content, pid, event, amount, ts) {
  const { grant } = require('./grants');
  await require('./pass').track(tx, content, pid, event, amount, ts);
  for (const [id, a] of Object.entries(content.achievements)) {
    if (a.event !== event) continue;
    const mode = a.mode || 'sum';
    await tx.q(`INSERT INTO achievements (player_id,ach_id,progress,tier_done) VALUES ($1,$2,0,0) ON CONFLICT DO NOTHING`, [pid, id]);
    const row = (await tx.q('SELECT progress, tier_done FROM achievements WHERE player_id=$1 AND ach_id=$2 FOR UPDATE', [pid, id]))[0];
    const progress = mode === 'max' ? Math.max(row.progress, amount) : row.progress + amount;
    let tier = row.tier_done;
    while (tier < a.tiers.length && progress >= a.tiers[tier].target) {
      const r = a.tiers[tier].reward;
      await grant(tx, content, pid, `ach:${pid}:${id}:${tier}`, { coins: r.coins, gems: r.gems, exp: r.exp, items: r.item ? [{ grade: r.item.grade }] : [], perks: r.perk ? [r.perk] : [] }, ts);
      tier++;
    }
    await tx.q('UPDATE achievements SET progress=$1, tier_done=$2 WHERE player_id=$3 AND ach_id=$4', [progress, tier, pid, id]);
  }
}
async function list(tx, content, pid) {
  const rows = await tx.q('SELECT ach_id, progress, tier_done FROM achievements WHERE player_id=$1', [pid]);
  const m = {}; for (const r of rows) m[r.ach_id] = r;
  return Object.entries(content.achievements).map(([id, a]) => {
    const r = m[id] || { progress: 0, tier_done: 0 }, next = a.tiers[Math.min(r.tier_done, a.tiers.length - 1)];
    return { id, name: a.name, desc: a.desc, progress: Number(r.progress), tierDone: r.tier_done, tiers: a.tiers.map(t => ({ target: t.target, reward: t.reward })), next: next.target, done: r.tier_done >= a.tiers.length };
  });
}
module.exports = { emit, list };
