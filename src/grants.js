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
    const tpl = spec.templateId ? content.templates[spec.templateId] : items.pickTemplate(content, spec.grade, { ...spec, body: await items.bodyOf(tx, pid) });
    const it = await items.mint(tx, content, pid, tpl, `${key}:${n++}`, ts, { min: !!spec.min, plain: !!spec.plain, paid: !!spec.paid, gender: spec.gender });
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
// hardcore drops: the chance is cut by economy.drop.chanceMult and every grade above NG is made rarer by economy.drop.gradeMult
const dropWeights = (content, w) => { const m = content.economy.drop.gradeMult, o = {}; for (const [g, v] of Object.entries(w)) o[g] = v * (m[g] === undefined ? 1 : m[g]); return o; };
// the chance itself is random too: every kill draws it between (1 - spread) and (1 + spread) times the nominal value, so the average stays the same but luck swings
const dropRange = (content, c) => { const n = c * content.economy.drop.chanceMult, sp = content.economy.drop.spread || 0; return [Math.max(0, n * (1 - sp)), Math.min(1, n * (1 + sp))]; };
const dropChanceRoll = (content, c) => { const [lo, hi] = dropRange(content, c); return lo + Math.random() * (hi - lo); };
function rollBossDrop(content, boss) {
  if (Math.random() >= dropChanceRoll(content, boss.drop.chance)) return [];
  return [{ grade: weighted(dropWeights(content, boss.drop.grades)) }];
}
const rollRange = ([a, b]) => randInt(a, b);
module.exports = { grant, rollBossDrop, dropWeights, rollRange, dropRange };
