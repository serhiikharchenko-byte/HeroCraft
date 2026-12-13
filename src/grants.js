// A reward bundle is granted EXACTLY ONCE per key (reward_grants.key PRIMARY KEY). Coins/items are additionally protected by
// ledger / mint_key unique keys, so even a crash-retry cannot duplicate anything.
const { credit } = require('./economy');
const { addExp } = require('./players');
const items = require('./items');
const { randInt, weighted } = require('./rng');

async function grant(tx, content, pid, key, bundle, ts) {
  const ins = await tx.q('INSERT INTO reward_grants (key,player_id,bundle,ts) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING key', [key, pid, JSON.stringify(bundle), ts]);
  if (!ins.length) return { duplicate: true, applied: null };
  const applied = { coins: 0, gems: 0, exp: 0, items: [], perks: [], level: null };
  for (const cur of content.economy.currencies) {
    const amt = bundle[cur] || 0;
    if (amt > 0 && await credit(tx, pid, cur, amt, 'reward', 'grant', key, ts)) applied[cur] = amt;
  }
  if (bundle.exp > 0) { applied.exp = bundle.exp; applied.level = await addExp(tx, content, pid, bundle.exp); }
  let n = 0;
  for (const spec of bundle.items || []) {
    const tpl = spec.templateId ? content.templates[spec.templateId] : items.pickTemplate(content, spec.grade, spec);
    const it = await items.mint(tx, content, pid, tpl, `${key}:${n++}`, ts, { min: !!spec.min, plain: !!spec.plain });
    if (it) applied.items.push(it);
  }
  for (const perk of bundle.perks || []) {
    const r = await tx.q('INSERT INTO perk_owned (id,player_id,perk_id,ts) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id', [require('crypto').randomUUID(), pid, perk, ts]);
    if (r.length) { applied.perks.push(perk); (applied.runes = applied.runes || []).push({ id: r[0].id, perkId: perk }); }
  }
  await tx.q('UPDATE reward_grants SET result=$1 WHERE key=$2', [JSON.stringify(applied), key]);
  if (applied.exp > 0) await require('./combat').refreshPower(tx, content, pid);       // level changed -> power changed
  if (applied.items.length) await require('./achievements').emit(tx, content, pid, 'item_gain', applied.items.length, ts);
  return { duplicate: false, applied };
}

// boss drop: chance + grade weights from content (harder stage -> better grades)
function rollBossDrop(boss) {
  if (Math.random() >= boss.drop.chance) return [];
  return [{ grade: weighted(boss.drop.grades) }];
}
const rollRange = ([a, b]) => randInt(a, b);
module.exports = { grant, rollBossDrop, rollRange };
