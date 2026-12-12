const crypto = require('crypto');
const { GameError } = require('./errors');
const { randInt, weighted } = require('./rng');

function rollStats(tpl) { const s = {}; for (const [k, [a, b]] of Object.entries(tpl.stats)) s[k] = randInt(a, b); return s; }

// Creates a NEW unique item. mintKey is UNIQUE in the DB: the same reward can never mint the same item twice.
// opts.min: the lowest roll of every stat; opts.plain: the plain "00" look (the first exported variant) - used for the starter kit
function plainLook(content, tpl) {
  if (!content.catalogue) return null;
  const c = require('./catalogue').candidates(content.catalogue, tpl, 'Male', tpl.slots[0]);
  return (c.find(e => /(^|_)00$/.test(e.key)) || c[0] || {}).key || null;
}
const minStats = tpl => { const s = {}; for (const [k, [a]] of Object.entries(tpl.stats)) s[k] = a; return s; };
async function mint(tx, content, pid, tpl, mintKey, ts, opts = {}) {
  const id = crypto.randomUUID(), stats = opts.min ? minStats(tpl) : rollStats(tpl), look = opts.plain ? (plainLook(content, tpl) || content.rollLook(tpl)) : content.rollLook(tpl);
  const r = await tx.q(`INSERT INTO items (id,template_id,grade,stats,owner_id,mint_key,minted_at,look) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (mint_key) DO NOTHING RETURNING id, serial`,
    [id, tpl.id, tpl.grade, JSON.stringify(stats), pid, mintKey, ts, look]);
  if (!r.length) return null;                                      // already minted for this key
  return { id, serial: r[0].serial, template_id: tpl.id, grade: tpl.grade, stats, name: tpl.name };
}
function pickTemplate(content, grade, filter) {                    // filter: {slot?, family?, weaponKinds?}
  const c = filter && filter.cls ? content.classes[filter.cls] : null;
  const all = Object.values(content.templates).filter(t => t.grade === grade && (!t.noDrop || (filter && filter.family === t.family))
    && (!filter || ((!filter.slot || t.slots.includes(filter.slot)) && (!filter.family || t.family === filter.family)))
    && (!c || !t.weapon || t.weapon === c.mainhand || t.weapon === c.offhand));        // drops fit the player's class
  const real = content.catalogue ? all.filter(t => content.catalogueHas(t)) : all;     // prefer items that really exist in the Unity export
  if (real.length) all.splice(0, all.length, ...real);
  if (!all.length) throw new GameError('no_template', 'Нет шаблона предмета для грейда ' + grade, 500);
  return all[crypto.randomInt(0, all.length)];
}
async function equippedRows(tx, pid) {
  return tx.q(`SELECT e.slot, i.id, i.serial, i.template_id, i.grade, i.stats, i.colors, i.look, i.paints FROM equipped e JOIN items i ON i.id = e.item_id WHERE e.player_id=$1`, [pid]);
}
async function equip(tx, content, pid, itemId, slot) {
  const r = await tx.q('SELECT * FROM items WHERE id=$1 FOR UPDATE', [itemId]);
  if (!r.length || r[0].owner_id !== pid) throw new GameError('not_owner', 'Предмет не ваш', 403);
  const it = r[0], tpl = content.templates[it.template_id];
  if (!tpl.slots.includes(slot)) throw new GameError('bad_slot', 'Предмет не подходит в этот слот');
  if ((await tx.q(`SELECT 1 FROM market_listings WHERE item_id=$1 AND status='active'`, [itemId])).length) throw new GameError('listed', 'Предмет выставлен на рынок', 409);
  const p = (await tx.q('SELECT cls FROM players WHERE id=$1', [pid]))[0], cls = content.classes[p.cls];
  if (!cls) throw new GameError('no_class', 'Сначала создайте героя', 409);
  if (tpl.weapon) {                                                // class rules: duelist 1h+1h, guardian 1h+shield, berserker 2h
    const want = slot === 'mainhand' ? cls.mainhand : slot === 'offhand' ? cls.offhand : null;
    if (want !== tpl.weapon) throw new GameError('class_rule', `Класс «${cls.name}» не может использовать это оружие в этой руке`);
  }
  await tx.q('DELETE FROM equipped WHERE player_id=$1 AND (slot=$2 OR item_id=$3)', [pid, slot, itemId]);
  await tx.q('INSERT INTO equipped (player_id,slot,item_id) VALUES ($1,$2,$3)', [pid, slot, itemId]);
}
async function unequip(tx, pid, slot) { await tx.q('DELETE FROM equipped WHERE player_id=$1 AND slot=$2', [pid, slot]); }
async function inventory(tx, content, pid) {
  const rows = await tx.q(`SELECT i.id, i.serial, i.template_id, i.grade, i.stats, i.colors, i.recolors, i.paints, i.look, i.locked_until, e.slot AS equipped_slot,
      (SELECT l.id FROM market_listings l WHERE l.item_id=i.id AND l.status='active') AS listing_id
    FROM items i LEFT JOIN equipped e ON e.item_id=i.id WHERE i.owner_id=$1 ORDER BY i.serial DESC`, [pid]);
  return rows.map(r => publicItem(content, r));
}
const HEX = /^#[0-9a-fA-F]{6}$/;
// Paint: every recolour burns 1 paint; the paints that ended up on the item (max 3) boost ALL its stats (+3% / +7% / +11%).
const paintBonus = (content, n) => { const b = content.economy.paint.bonusPct; return b[Math.min(n || 0, b.length - 1)] || 0; };
const boosted = (content, stats, n) => { const m = 1 + paintBonus(content, n) / 100, o = {}; for (const [k, v] of Object.entries(stats || {})) o[k] = v * m; return o; };      // fractional; the hero's total is rounded once
// Recolour a unique item (CC2D 3-colour mask: Color1/2/3). Colours live on the item row, so they travel with it through the market.
async function recolor(tx, content, pid, itemId, colors, now) {
  const economy = require('./economy');
  const r = await tx.q('SELECT * FROM items WHERE id=$1 FOR UPDATE', [itemId]);
  if (!r.length || r[0].owner_id !== pid) throw new GameError('not_owner', 'Предмет не ваш', 403);
  const it = r[0], tpl = content.templates[it.template_id];
  if (!tpl.colorable) throw new GameError('not_colorable', 'Этот предмет нельзя перекрашивать', 409);
  if ((await tx.q(`SELECT 1 FROM market_listings WHERE item_id=$1 AND status='active'`, [itemId])).length) throw new GameError('listed', 'Предмет выставлен на рынок', 409);
  if (colors === null) { await tx.q('UPDATE items SET colors=NULL WHERE id=$1', [itemId]); return { cost: 0 }; }       // back to the original colours: free
  const out = {};
  for (let k = 1; k <= tpl.colorable; k++) {
    const v = colors && colors['c' + k]; if (!HEX.test(v || '')) throw new GameError('bad_color', 'Неверный цвет c' + k);
    out['c' + k] = v.toLowerCase();
  }
  const cap = content.economy.paint.maxPaints;
  if (!((await economy.balances(tx, pid)).paint > 0)) throw new GameError('no_paint', 'Нужна краска: собирайте части краски в АФК и создайте её', 402);
  await economy.debit(tx, pid, 'paint', 1, 'recolor', 'item', itemId + ':' + (it.recolors + 1), now);
  await tx.q('UPDATE items SET colors=$1, recolors=recolors+1, paints=LEAST($3, paints+1) WHERE id=$2', [JSON.stringify(out), itemId, cap]);
  return { cost: 1 };
}
function publicItem(content, r) {
  const t = content.templates[r.template_id];
  return { id: r.id, serial: r.serial, template: r.template_id, name: t.name, family: t.family, grade: r.grade, slots: t.slots, weapon: t.weapon, stats: r.stats, colorable: t.colorable, colors: r.colors || null, look: r.look || null, recolors: r.recolors || 0, paints: r.paints || 0, paintBonus: paintBonus(content, r.paints), eff: r.paints ? Object.fromEntries(Object.entries(boosted(content, r.stats, r.paints)).map(([k, v]) => [k, Math.round(v * 10) / 10])) : r.stats,
    equipped: r.equipped_slot || null, listingId: r.listing_id || null, lockedUntil: Number(r.locked_until || 0) };
}
module.exports = { boosted, paintBonus, recolor, mint, pickTemplate, equippedRows, equip, unequip, inventory, publicItem };
