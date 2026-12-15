const crypto = require('crypto');
const { GameError } = require('./errors');
const { randInt, weighted } = require('./rng');

// A roll is skewed towards the low end (u^skew): most drops are mediocre, a top roll of every stat is rare - good gear is what the market is for.
const skewRoll = (a, b, skew) => b <= a ? a : a + Math.round((b - a) * Math.pow(crypto.randomInt(0, 1000001) / 1000000, skew));
function rollStats(tpl, skew = 1) { const s = {}; for (const [k, [a, b]] of Object.entries(tpl.stats)) s[k] = skewRoll(a, b, skew); return s; }

// Creates a NEW unique item. mintKey is UNIQUE in the DB: the same reward can never mint the same item twice.
// opts.min: the lowest roll of every stat; opts.plain: the plain "00" look (the first exported variant) - used for the starter kit
function plainLook(content, tpl) {
  if (!content.catalogue) return null;
  const c = require('./catalogue').candidates(content.catalogue, tpl, 'Male', tpl.slots[0]);
  return (c.find(e => /(^|_)00$/.test(e.key)) || c[0] || {}).key || null;
}
// bonus stats: the grade decides HOW MANY (grades.json -> bonus.count) and the % range of each; which ones is random, every item rolls its own
function rollBonus(content, grade, skew = 1) {          // every bonus slot is only filled with a chance (grades.json bonus.chance): a "proc" is a stroke of luck
  const b = content.grades[grade].bonus, pool = [...content.bonusPool], out = {}, ch = b.chance === undefined ? 1 : b.chance;
  for (let n = 0; n < b.count && pool.length; n++) { const k = pool.splice(crypto.randomInt(0, pool.length), 1)[0]; if (crypto.randomInt(0, 1000000) < ch * 1000000) out[k] = skewRoll(b.ranges[k][0], b.ranges[k][1], skew); }
  return out;
}
// how good an item's roll is, 0..100: the position of every main stat and every bonus slot inside its range (an empty bonus slot counts as 0)
function quality(content, r) {
  const t = content.templates[r.template_id], g = (content.grades[r.grade] || {}).bonus || { count: 0, ranges: {} }; let sum = 0, n = 0;
  for (const [k, [a, b]] of Object.entries(t.stats)) { n++; sum += b > a ? Math.max(0, Math.min(1, ((r.stats || {})[k] - a) / (b - a))) : 1; }
  const have = Object.entries(r.bonus || {}); for (const [k, v] of have) { const rg = g.ranges[k]; if (rg) sum += rg[1] > rg[0] ? Math.max(0, Math.min(1, (v - rg[0]) / (rg[1] - rg[0]))) : 1; }
  n += g.count; const q = n ? Math.round(sum / n * 100) : 0, tiers = content.economy.drop.quality; let tier = 0; for (let i = 0; i < tiers.length; i++) if (q >= tiers[i][0]) tier = i;
  return { q, qt: tier, qn: tiers[tier][1] };
}
const minStats = tpl => { const s = {}; for (const [k, [a]] of Object.entries(tpl.stats)) s[k] = a; return s; };
async function mint(tx, content, pid, tpl, mintKey, ts, opts = {}) {
  const D = content.economy.drop.skew, skS = opts.paid ? D.paid : D.stats, skB = opts.paid ? D.paid : D.bonus, id = crypto.randomUUID(), stats = opts.min ? minStats(tpl) : rollStats(tpl, skS), look = opts.plain ? (plainLook(content, tpl) || content.rollLook(tpl)) : content.rollLook(tpl), bonus = opts.min ? {} : rollBonus(content, tpl.grade, skB);
  const r = await tx.q(`INSERT INTO items (id,template_id,grade,stats,owner_id,mint_key,minted_at,look,bonus,gender) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (mint_key) DO NOTHING RETURNING id, serial`,
    [id, tpl.id, tpl.grade, JSON.stringify(stats), pid, mintKey, ts, look, JSON.stringify(bonus), tpl.gender || opts.gender || await pickGender(tx, content, pid)]);          // the gender is random, mostly the hero's own (economy.drop.ownGenderPct); guaranteed gear (starter kit) takes the hero's own body
  if (!r.length) return null;                                      // already minted for this key
  return { id, serial: r[0].serial, template_id: tpl.id, grade: tpl.grade, stats, bonus, name: content.itemName(tpl, look, r[0].serial) };
}
async function bodyOf(tx, pid) { const r = await tx.q('SELECT hero FROM players WHERE id=$1', [pid]); return (r[0] && r[0].hero && r[0].hero.body) || 'Male'; }
async function pickGender(tx, content, pid) {
  const own = await bodyOf(tx, pid), D = content.economy.drop; if (!D.randomGender) return own;
  return crypto.randomInt(0, 100) < (D.ownGenderPct === undefined ? 70 : D.ownGenderPct) ? own : own === 'Male' ? 'Female' : 'Male';
}
function pickTemplate(content, grade, filter) {                    // filter: {slot?, family?}
  const all = Object.values(content.templates).filter(t => t.grade === grade && (!t.noDrop || (filter && filter.family === t.family))
    && (!filter || ((!filter.slot || t.slots.includes(filter.slot)) && (!filter.family || t.family === filter.family))));        // drops are random over ALL classes' gear (weapons included), so players trade what they cannot use: the market lives
  const real = content.catalogue ? all.filter(t => content.catalogueHas(t)) : all;     // prefer items that really exist in the Unity export
  if (real.length) all.splice(0, all.length, ...real);
  if (!all.length) throw new GameError('no_template', 'Нет шаблона предмета для грейда ' + grade, 500);
  return all[crypto.randomInt(0, all.length)];
}
async function equippedRows(tx, pid) {
  return tx.q(`SELECT e.slot, i.id, i.serial, i.template_id, i.gender, i.grade, i.stats, i.bonus, i.colors, i.look, i.paints, i.plus FROM equipped e JOIN items i ON i.id = e.item_id WHERE e.player_id=$1`, [pid]);
}
async function equip(tx, content, pid, itemId, slot) {
  const r = await tx.q('SELECT * FROM items WHERE id=$1 FOR UPDATE', [itemId]);
  if (!r.length || r[0].owner_id !== pid) throw new GameError('not_owner', 'Предмет не ваш', 403);
  const it = r[0], tpl = content.templates[it.template_id];
  if (!tpl.slots.includes(slot)) throw new GameError('bad_slot', 'Предмет не подходит в этот слот');
  if ((await tx.q(`SELECT 1 FROM market_listings WHERE item_id=$1 AND status='active'`, [itemId])).length) throw new GameError('listed', 'Предмет выставлен на рынок', 409);
  const p = (await tx.q('SELECT cls, hero FROM players WHERE id=$1', [pid]))[0], cls = content.classes[p.cls];
  if (!cls) throw new GameError('no_class', 'Сначала создайте героя', 409);
  const need = it.gender || tpl.gender; if (need && ((p.hero || {}).body || 'Male') !== need) throw new GameError('gender_rule', 'Этот предмет только для ' + (need === 'Female' ? 'женских' : 'мужских') + ' героев', 409);
  if (tpl.weapon) {                                                // class rules: duelist 1h+1h, guardian 1h+shield, berserker 2h
    const want = slot === 'mainhand' ? cls.mainhand : slot === 'offhand' ? cls.offhand : null;
    if (want !== tpl.weapon) throw new GameError('class_rule', `Класс «${cls.name}» не может использовать это оружие в этой руке`);
  }
  await tx.q('DELETE FROM equipped WHERE player_id=$1 AND (slot=$2 OR item_id=$3)', [pid, slot, itemId]);
  await tx.q('INSERT INTO equipped (player_id,slot,item_id) VALUES ($1,$2,$3)', [pid, slot, itemId]);
}
async function unequip(tx, pid, slot) { await tx.q('DELETE FROM equipped WHERE player_id=$1 AND slot=$2', [pid, slot]); }
async function inventory(tx, content, pid) {
  const rows = await tx.q(`SELECT i.id, i.serial, i.template_id, i.gender, i.grade, i.stats, i.bonus, i.colors, i.recolors, i.paints, i.plus, i.look, i.locked_until, i.fav, i.mint_key, e.slot AS equipped_slot,
      (SELECT l.id FROM market_listings l WHERE l.item_id=i.id AND l.status='active') AS listing_id
    FROM items i LEFT JOIN equipped e ON e.item_id=i.id WHERE i.owner_id=$1 ORDER BY i.serial DESC`, [pid]);
  return rows.map(r => publicItem(content, r));
}
const HEX = /^#[0-9a-fA-F]{6}$/;
// Paint: every recolour burns 1 paint; the paints that ended up on the item (max 3) boost ALL its stats (+3% / +7% / +11%).
const paintBonus = (content, n) => { const b = content.economy.paint.bonusPct; return b[Math.min(n || 0, b.length - 1)] || 0; };
// total % lift of an item: paints + blacksmith pluses
const plusPct = (content, r) => (r.plus || 0) * content.forge.enhance.pctPerPlus, liftPct = (content, r) => paintBonus(content, r.paints) + plusPct(content, r);
const boosted = (content, stats, pct) => { const m = 1 + pct / 100, o = {}; for (const [k, v] of Object.entries(stats || {})) o[k] = v * m; return o; };      // fractional; the hero's total is rounded once
// everything an item adds to its wearer: main stats + bonus stats, both lifted by the paints on it
function totalStats(content, r) {
  const pct = liftPct(content, r), b = boosted(content, r.bonus, pct), t = boosted(content, r.stats, pct);
  for (const [k, v] of Object.entries(b)) t[k] = (t[k] || 0) + v; return t;
}
const itemPower = (content, r) => Math.round(Object.entries(totalStats(content, r)).reduce((s, [k, v]) => s + v * (content.economy.power[k] || 0), 0));
// Recolour a unique item (CC2D 3-colour mask: Color1/2/3). Colours live on the item row, so they travel with it through the market.
async function recolor(tx, content, pid, itemId, colors, now) {
  const economy = require('./economy');
  const r = await tx.q('SELECT * FROM items WHERE id=$1 FOR UPDATE', [itemId]);
  if (!r.length || r[0].owner_id !== pid) throw new GameError('not_owner', 'Предмет не ваш', 403);
  const it = r[0], tpl = content.templates[it.template_id];
  if (!tpl.colorable) throw new GameError('not_colorable', 'Этот предмет нельзя перекрашивать', 409);
  if ((await tx.q(`SELECT 1 FROM market_listings WHERE item_id=$1 AND status='active'`, [itemId])).length) throw new GameError('listed', 'Предмет выставлен на рынок', 409);
  const hasPaint = async () => (await economy.balances(tx, pid)).paint > 0;
  if (colors === null) {                                                   // back to the original colours: costs arena tokens, and is the only way to change a colour that is already painted
    if (!it.colors) throw new GameError('not_painted', 'Предмет не перекрашен', 409);
    const fee = content.economy.paint.resetTokens;
    if (!((await economy.balances(tx, pid)).tokens >= fee)) throw new GameError('no_tokens', 'Для сброса нужно жетонов: ' + fee, 402);
    await economy.debit(tx, pid, 'tokens', fee, 'recolor_reset', 'item', itemId + ':r' + (it.recolors || 0), now);
    await tx.q('UPDATE items SET colors=NULL WHERE id=$1', [itemId]); return { cost: fee };
  }
  if (it.colors) throw new GameError('reset_first', 'Сначала сбросьте прежний цвет (стоит жетонов)', 409);
  const out = {};
  for (let k = 1; k <= tpl.colorable; k++) {
    const v = colors && colors['c' + k]; if (!HEX.test(v || '')) throw new GameError('bad_color', 'Неверный цвет c' + k);
    out['c' + k] = v.toLowerCase();
  }
  const cap = content.economy.paint.maxPaints;
  if (!await hasPaint()) throw new GameError('no_paint', 'Нужна краска: собирайте части краски в АФК и создайте её', 402);
  await economy.debit(tx, pid, 'paint', 1, 'recolor', 'item', itemId + ':' + (it.recolors + 1), now);
  await tx.q('UPDATE items SET colors=$1, recolors=recolors+1, paints=LEAST($3, paints+1) WHERE id=$2', [JSON.stringify(out), itemId, cap]);
  return { cost: 1 };
}
function publicItem(content, r) {
  const t = content.templates[r.template_id], pct = liftPct(content, r), lifted = o => Object.fromEntries(Object.entries(boosted(content, o, pct)).map(([k, v]) => [k, Math.round(v * 10) / 10]));
  return { id: r.id, serial: r.serial, template: r.template_id, name: content.itemName(t, r.look, r.serial), family: t.family, grade: r.grade, slots: t.slots, rigSlot: t.rigSlot || null, gender: r.gender || t.gender || null, weapon: t.weapon, stats: r.stats, colorable: t.colorable, colors: r.colors || null, look: r.look || null, recolors: r.recolors || 0, paints: r.paints || 0, plus: r.plus || 0, bonus: r.bonus || {}, rng: t.stats, brng: ((content.grades[r.grade] || {}).bonus || {}).ranges || {}, ...quality(content, r), power: itemPower(content, r), paintBonus: paintBonus(content, r.paints), liftPct: pct,
    beff: pct ? lifted(r.bonus) : (r.bonus || {}), eff: pct ? lifted(r.stats) : r.stats,
    equipped: r.equipped_slot || null, listingId: r.listing_id || null, lockedUntil: Number(r.locked_until || 0), fav: !!r.fav, starter: /^starter:/.test(r.mint_key || '') };
}
// one item of a player with its equipped slot / listing, as the client sees it
async function one(tx, content, id) {
  const r = await tx.q(`SELECT i.id, i.serial, i.template_id, i.gender, i.grade, i.stats, i.bonus, i.colors, i.recolors, i.paints, i.plus, i.look, i.locked_until, i.fav, i.mint_key, e.slot AS equipped_slot,
      (SELECT l.id FROM market_listings l WHERE l.item_id=i.id AND l.status='active') AS listing_id FROM items i LEFT JOIN equipped e ON e.item_id=i.id WHERE i.id=$1`, [id]);
  return r.length ? publicItem(content, r[0]) : null;
}
module.exports = { minStats, bodyOf, quality, one, liftPct, totalStats, itemPower, rollBonus, boosted, paintBonus, recolor, mint, pickTemplate, equippedRows, equip, unequip, inventory, publicItem };
