// Blacksmith: enhance (coins + scroll, never breaks), reforge (2 identical-type items -> 1 new of the same type and grade), salvage (coins, paint, pieces), craft (pieces -> chest).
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
  const cost = costOf(F, it.grade, it.plus), chance = F.enhance.chance[it.plus] ?? 0.01, scrolls = F.enhance.scrolls[it.plus] ?? 1;
  await economy.debit(tx, pid, 'coins', cost, 'forge_up', 'item', itemId + ':' + (it.forge_n + 1), now);
  await economy.debit(tx, pid, 'scrolls', scrolls, 'forge_up_scroll', 'item', itemId + ':' + (it.forge_n + 1), now);
  const ok = Math.random() < chance;
  await tx.q('UPDATE items SET forge_n=forge_n+1, plus=plus+$2 WHERE id=$1', [itemId, ok ? 1 : 0]);
  if (ok) await require('./achievements').emit(tx, content, pid, 'enhance_ok', 1, now);
  if (await isEquipped(tx, itemId)) await require('./combat').refreshPower(tx, content, pid);
  return { success: ok, cost, scrolls, chance, item: await items.one(tx, content, itemId) };
}
async function reforge(tx, content, pid, ids, now) {
  const F = content.forge; await players.lock(tx, pid);
  if (!Array.isArray(ids) || ids.length !== 2) throw new GameError('bad_items', 'Нужно ровно 2 предмета');
  const rows = await lockMany(tx, pid, ids, { unequipped: true }), fam = r => content.templates[r.template_id].family;
  if (fam(rows[0]) !== fam(rows[1]) || rows[0].grade !== rows[1].grade) throw new GameError('not_same', 'Нужны два предмета одного типа и грейда', 409);
  const grade = rows[0].grade, cost = F.reforge.cost[grade]; if (!cost) throw new GameError('bad_items', 'Этот грейд нельзя перековать', 409);
  await economy.debit(tx, pid, 'coins', cost, 'forge_reforge', 'items', h(ids), now);
  await tx.q('UPDATE items SET owner_id=0 WHERE id = ANY($1)', [ids]);
  const tpl = items.pickTemplate(content, grade, { family: fam(rows[0]), body: await items.bodyOf(tx, pid) });
  const it = await items.mint(tx, content, pid, tpl, 'reforge:' + h(ids), now);
  await require('./achievements').emit(tx, content, pid, 'item_gain', 1, now);
  return { cost, item: await items.one(tx, content, it.id) };
}
async function salvage(tx, content, pid, ids, now) {
  const F = content.forge.salvage; await players.lock(tx, pid);
  if (!Array.isArray(ids) || !ids.length || ids.length > F.max) throw new GameError('bad_items', 'Выберите от 1 до ' + F.max + ' предметов');
  const rows = await lockMany(tx, pid, ids, { unequipped: true });
  let coins = 0, parts = 0; const pieces = {};
  for (const r of rows) { coins += Math.floor(content.grades[r.grade].value * F.coinsPct / 100 * (1 + r.plus * F.plusPct / 100)); parts += F.parts[r.grade] || 0; if (F.pieces[r.grade]) pieces[r.grade] = (pieces[r.grade] || 0) + F.pieces[r.grade]; }
  await tx.q('UPDATE items SET owner_id=0 WHERE id = ANY($1)', [ids]);
  const key = h(ids);
  if (coins > 0) await economy.credit(tx, pid, 'coins', coins, 'salvage', 'items', key, now);
  if (parts > 0) await economy.credit(tx, pid, 'paintparts', parts, 'salvage_parts', 'items', key, now);
  for (const [g, n] of Object.entries(pieces)) await economy.credit(tx, pid, 'piece_' + g, n, 'salvage_pieces', 'items', key, now);
  await require('./achievements').emit(tx, content, pid, 'salvage', rows.length, now);
  return { coins, parts, pieces, count: rows.length };
}
async function craft(tx, content, pid, grade, now) {                  // N pieces of a grade -> a chest of that grade: one item, usually of a lower grade
  const C = content.forge.craft, odds = C.chests[grade], pl = await players.lock(tx, pid);
  if (!odds || !content.order.includes(grade)) throw new GameError('bad_grade', 'Для этого грейда нет сундука', 400);
  const key = pid + ':' + now + ':' + crypto.randomUUID().slice(0, 8);
  await economy.debit(tx, pid, 'piece_' + grade, C.need, 'craft_chest', 'chest', key, now);
  let x = Math.random() * Object.values(odds).reduce((a, b) => a + b, 0), got = grade;
  for (const [g, w] of Object.entries(odds)) { if ((x -= w) < 0) { got = g; break; } }
  const tpl = items.pickTemplate(content, got, { cls: pl.cls || undefined, body: await items.bodyOf(tx, pid) });
  const it = await items.mint(tx, content, pid, tpl, 'craft:' + key, now);
  await require('./achievements').emit(tx, content, pid, 'item_gain', 1, now);
  await require('./achievements').emit(tx, content, pid, 'craft', 1, now);
  return { chest: grade, grade: got, item: await items.one(tx, content, it.id) };
}
module.exports = { upgrade, reforge, salvage, craft, costOf };
