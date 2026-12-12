// Blacksmith: enhance (+1..+N), merge 3 identical items into the next grade, salvage, reroll bonus stats.
// Items consumed by merge / salvage are "burned": owner_id = 0 (the system account) - the row stays for history, nobody can use it.
const crypto = require('crypto');
const { GameError } = require('./errors');
const economy = require('./economy');
const players = require('./players');
const items = require('./items');

const h = a => crypto.createHash('sha1').update(a.join(',')).digest('hex').slice(0, 20);
async function lockItem(tx, pid, id) {
  const r = await tx.q('SELECT * FROM items WHERE id=$1 FOR UPDATE', [id]);
  if (!r.length || r[0].owner_id !== pid) throw new GameError('not_owner', 'Предмет не ваш', 403);
  if ((await tx.q(`SELECT 1 FROM market_listings WHERE item_id=$1 AND status='active'`, [id])).length) throw new GameError('listed', 'Предмет выставлен на рынок', 409);
  return r[0];
}
async function lockMany(tx, pid, ids, { unequipped }) {
  if (!Array.isArray(ids) || ids.some(x => typeof x !== 'string') || new Set(ids).size !== ids.length) throw new GameError('bad_items', 'Некорректный список предметов');
  const rows = []; for (const id of [...ids].sort()) {
    const it = await lockItem(tx, pid, id);
    if (unequipped && (await tx.q('SELECT 1 FROM equipped WHERE item_id=$1', [id])).length) throw new GameError('equipped', 'Снимите надетый предмет', 409);
    rows.push(it);
  }
  return rows;
}
const isEquipped = async (tx, id) => (await tx.q('SELECT 1 FROM equipped WHERE item_id=$1', [id])).length > 0;
const costOf = (F, grade, plus) => Math.ceil(F.enhance.baseCost[grade] * Math.pow(F.enhance.growth, plus));

async function upgrade(tx, content, pid, itemId, now) {
  const F = content.forge; await players.lock(tx, pid);
  const it = await lockItem(tx, pid, itemId);
  if (it.plus >= F.enhance.maxPlus) throw new GameError('max_plus', 'Достигнут максимум улучшения', 409);
  const cost = costOf(F, it.grade, it.plus), chance = F.enhance.chance[it.plus] ?? 0.1;
  await economy.debit(tx, pid, 'coins', cost, 'forge_up', 'item', itemId + ':' + (it.forge_n + 1), now);
  const ok = Math.random() < chance;
  await tx.q('UPDATE items SET forge_n=forge_n+1, plus=plus+$2 WHERE id=$1', [itemId, ok ? 1 : 0]);
  if (await isEquipped(tx, itemId)) await require('./combat').refreshPower(tx, content, pid);
  return { success: ok, cost, chance, item: await items.one(tx, content, itemId) };
}
async function merge(tx, content, pid, ids, now) {
  const F = content.forge; await players.lock(tx, pid);
  if (!Array.isArray(ids) || ids.length !== F.merge.count) throw new GameError('bad_items', `Нужно ровно ${F.merge.count} предмета`);
  const rows = await lockMany(tx, pid, ids, { unequipped: true });
  if (new Set(rows.map(r => r.template_id)).size !== 1) throw new GameError('not_same', 'Нужны одинаковые предметы (один тип и грейд)', 409);
  const grade = rows[0].grade, nxt = content.order[content.order.indexOf(grade) + 1];
  if (!nxt) throw new GameError('max_grade', 'Это максимальный грейд', 409);
  const cost = F.merge.cost[grade]; await economy.debit(tx, pid, 'coins', cost, 'forge_merge', 'items', h(ids), now);
  await tx.q('UPDATE items SET owner_id=0 WHERE id = ANY($1)', [ids]);
  const tpl = items.pickTemplate(content, nxt, { family: content.templates[rows[0].template_id].family });
  const it = await items.mint(tx, content, pid, tpl, 'merge:' + h(ids), now);
  await require('./achievements').emit(tx, content, pid, 'item_gain', 1, now);
  return { cost, item: await items.one(tx, content, it.id) };
}
async function salvage(tx, content, pid, ids, now) {
  const F = content.forge.salvage; await players.lock(tx, pid);
  if (!Array.isArray(ids) || !ids.length || ids.length > F.max) throw new GameError('bad_items', 'Выберите от 1 до ' + F.max + ' предметов');
  const rows = await lockMany(tx, pid, ids, { unequipped: true });
  let coins = 0, parts = 0;
  for (const r of rows) { coins += Math.floor(content.grades[r.grade].value * F.coinsPct / 100 * (1 + r.plus * F.plusPct / 100)); parts += F.parts[r.grade] || 0; }
  await tx.q('UPDATE items SET owner_id=0 WHERE id = ANY($1)', [ids]);
  const key = h(ids);
  if (coins > 0) await economy.credit(tx, pid, 'coins', coins, 'salvage', 'items', key, now);
  if (parts > 0) await economy.credit(tx, pid, 'paintparts', parts, 'salvage_parts', 'items', key, now);
  return { coins, parts, count: rows.length };
}
async function reroll(tx, content, pid, itemId, now) {
  const F = content.forge; await players.lock(tx, pid);
  const it = await lockItem(tx, pid, itemId), g = content.grades[it.grade];
  if (!g.bonus || !g.bonus.count) throw new GameError('no_bonus', 'У этого предмета нет бонусов', 409);
  const cost = F.reroll.cost[it.grade];
  await economy.debit(tx, pid, 'coins', cost, 'forge_reroll', 'item', itemId + ':' + (it.forge_n + 1), now);
  const bonus = items.rollBonus(content, it.grade);
  await tx.q('UPDATE items SET forge_n=forge_n+1, bonus=$2 WHERE id=$1', [itemId, JSON.stringify(bonus)]);
  if (await isEquipped(tx, itemId)) await require('./combat').refreshPower(tx, content, pid);
  return { cost, before: it.bonus, item: await items.one(tx, content, itemId) };
}
module.exports = { upgrade, merge, salvage, reroll, costOf };
