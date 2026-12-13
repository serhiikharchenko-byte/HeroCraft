// Friends / referral. A player who opens the game through an invite link (bot /start ref_<id>, or ?ref= / start_param) is recorded as the inviter's friend (players.referrer, set once, only for a brand-new player).
// Rewards (content/referral.json): the new player gets a welcome bonus when his hero is created; the inviter gets a join bonus for that hero and milestone bonuses when the friend reaches a level. Every payout is one reward_grants key
// (ref:<inviter>:<friend>:<lvl>), so claiming twice pays nothing twice.
const { grant } = require('./grants');
const cfg = c => c.referral;
const milestones = c => [{ lvl: 1, ...cfg(c).inviter.join, join: true }, ...cfg(c).inviter.milestones].map(({ lvl, join, ...b }) => ({ lvl, join: !!join, bundle: b }));
async function welcome(tx, content, pid, now) {                      // called when a hero is created
  const p = (await tx.q('SELECT referrer FROM players WHERE id=$1', [pid]))[0];
  if (p && p.referrer) await grant(tx, content, pid, `ref:friend:${pid}`, { ...cfg(content).friend }, now);
}
async function info(tx, content, pid) {
  const fr = await tx.q('SELECT id, COALESCE(nick,name) AS name, level, power FROM players WHERE referrer=$1 AND hero_created ORDER BY level DESC, id ASC LIMIT $2', [pid, cfg(content).list]);
  const total = Number((await tx.q('SELECT COUNT(*)::int AS n FROM players WHERE referrer=$1 AND hero_created', [pid]))[0].n);
  const done = new Set((await tx.q(`SELECT key FROM reward_grants WHERE player_id=$1 AND key LIKE $2`, [pid, `ref:${pid}:%`])).map(r => r.key));
  const ms = milestones(content), pend = {};
  const friends = fr.map(f => ({ id: Number(f.id), name: f.name, level: f.level, power: f.power, steps: ms.map(m => { const claimed = done.has(`ref:${pid}:${f.id}:${m.lvl}`), ready = !claimed && f.level >= m.lvl; if (ready) for (const [k, v] of Object.entries(m.bundle)) pend[k] = (pend[k] || 0) + v; return { lvl: m.lvl, join: m.join, bundle: m.bundle, claimed, ready }; }) }));
  const mk = (await tx.q('SELECT COALESCE(SUM(ref_reward),0)::bigint AS s, COUNT(*)::int AS n FROM trades WHERE referrer=$1 AND ref_reward>0', [pid]))[0];
  const user = global.__botUsername || process.env.BOT_USERNAME || null;
  return { link: user ? `https://t.me/${user}?start=ref_${pid}` : null, code: `ref_${pid}`, total, friends, pending: pend, welcome: cfg(content).friend, join: cfg(content).inviter.join, milestones: cfg(content).inviter.milestones, market: { earned: Number(mk.s), trades: mk.n, pct: content.economy.market.feePct * content.economy.market.refSharePct / 100, currency: content.economy.market.currency } };
}
async function claim(tx, content, pid, now) {
  const I = await info(tx, content, pid), paid = {}; let n = 0;
  for (const f of I.friends) for (const s of f.steps) if (s.ready) {
    const g = await grant(tx, content, pid, `ref:${pid}:${f.id}:${s.lvl}`, { ...s.bundle }, now);
    if (!g.duplicate) { n++; for (const [k, v] of Object.entries(g.applied)) if (typeof v === 'number' && v > 0) paid[k] = (paid[k] || 0) + v; }
  }
  return { claimed: n, paid, info: await info(tx, content, pid) };
}
module.exports = { welcome, info, claim };
