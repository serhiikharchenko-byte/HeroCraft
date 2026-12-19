const { GameError } = require('./errors');
const { credit, debit } = require('./economy');
const players = require('./players');
const { STATS } = require('./stats');
const items = require('./items');

function assertAge(content, p, now) {
  const need = content.economy.market.minAccountAgeSec * 1000;
  if (now - Number(p.created_at) < need) throw new GameError('too_new', 'Торговля доступна через ' + Math.ceil((need - (now - Number(p.created_at))) / 60000) + ' мин после регистрации', 403);
}
async function list(tx, content, pid, itemId, price, now) {
  const cfg = content.economy.market;
  if (!Number.isInteger(price) || price <= 0) throw new GameError('bad_price', 'Некорректная цена');
  const p = await players.lock(tx, pid); assertAge(content, p, now);
  const it = (await tx.q('SELECT * FROM items WHERE id=$1 FOR UPDATE', [itemId]))[0];
  if (!it || it.owner_id !== pid) throw new GameError('not_owner', 'Предмет не ваш', 403);
  if (/^starter:/.test(it.mint_key || '')) throw new GameError('starter', 'Стартовые вещи нельзя продавать — их можно разобрать на части', 409);
  if (Number(it.locked_until) > now) throw new GameError('cooldown', 'Предмет недавно куплен или изменён в кузнице — продать его можно позже', 409);
  const base = content.templates[it.template_id].value, lo = Math.ceil(base * cfg.priceBand[0]), hi = Math.floor(base * cfg.priceBand[1]);
  if (price < lo || price > hi) throw new GameError('price_band', `Цена должна быть от ${lo} до ${hi}`);
  if ((await tx.q(`SELECT 1 FROM market_listings WHERE item_id=$1 AND status='active'`, [itemId])).length) throw new GameError('listed', 'Уже выставлен', 409);
  const vl = Number(((await tx.q('SELECT vip_level FROM players WHERE id=$1', [pid]))[0] || {}).vip_level || 0), slots = require('./vip').effective(content, vl).slots;          // selling needs VIP 1; every level opens one more slot
  if (slots <= 0) throw new GameError('vip_required', 'Для продажи предметов необходим VIP 1', 403);
  const cnt = await tx.q(`SELECT count(*)::int AS n FROM market_listings WHERE seller_id=$1 AND status='active'`, [pid]);
  if (cnt[0].n >= slots) throw new GameError('no_slots', 'Нет свободных ячеек продаж', 409);
  await tx.q('DELETE FROM equipped WHERE item_id=$1', [itemId]);
  const r = await tx.q(`INSERT INTO market_listings (item_id,seller_id,currency,price,created_at) VALUES ($1,$2,$3,$4,$5) RETURNING id`, [itemId, pid, cfg.currency, price, now]);
  await require('./combat').refreshPower(tx, content, pid);
  return { listingId: r[0].id };
}
async function cancel(tx, content, pid, listingId) {
  const r = await tx.q(`UPDATE market_listings SET status='cancelled', closed_at=$3 WHERE id=$1 AND seller_id=$2 AND status='active' RETURNING id`, [listingId, pid, require('./clock').now()]);
  if (!r.length) throw new GameError('no_listing', 'Лот не найден или уже закрыт', 404);
}
async function buy(tx, content, pid, listingId, now) {
  const cfg = content.economy.market;
  const pre = (await tx.q('SELECT seller_id FROM market_listings WHERE id=$1', [listingId]))[0];
  if (!pre) throw new GameError('no_listing', 'Лот не найден', 404);
  if (pre.seller_id === pid) throw new GameError('own_listing', 'Нельзя купить свой лот', 409);
  const ids = [pid, pre.seller_id].sort((a, b) => a - b);                     // fixed lock order -> no deadlocks
  const locked = {}; for (const id of ids) locked[id] = await players.lock(tx, id);
  assertAge(content, locked[pid], now);
  const l = (await tx.q('SELECT * FROM market_listings WHERE id=$1 FOR UPDATE', [listingId]))[0];
  if (!l || l.status !== 'active') throw new GameError('gone', 'Лот уже продан или снят', 409);
  const wash = await tx.q(`SELECT count(*)::int AS n FROM trades WHERE ts > $3 AND ((buyer_id=$1 AND seller_id=$2) OR (buyer_id=$2 AND seller_id=$1))`, [pid, l.seller_id, now - 86400000]);
  if (wash[0].n >= cfg.washLimit24h) throw new GameError('wash_trade', 'Слишком много сделок с этим игроком', 429);
  const it = (await tx.q('SELECT * FROM items WHERE id=$1 FOR UPDATE', [l.item_id]))[0];
  if (!it || it.owner_id !== l.seller_id) throw new GameError('gone', 'Предмет недоступен', 409);
  const fee = Math.floor(l.price * cfg.feePct / 100), total = l.price + fee;                 // the commission is paid by the BUYER on top of the price; the seller receives the whole price
  const ref = (await tx.q('SELECT referrer FROM players WHERE id=$1', [pid]))[0], referrer = ref && ref.referrer && ref.referrer !== pid && ref.referrer !== l.seller_id ? Number(ref.referrer) : null;
  const refReward = referrer ? Math.floor(fee * cfg.refSharePct / 100) : 0;                  // the buyer's inviter gets half of the fee (the rest stays with the game); fixed per trade
  await debit(tx, pid, l.currency, total, 'market_buy', 'listing', l.id, now);
  await credit(tx, l.seller_id, l.currency, l.price, 'market_sell', 'listing', l.id, now);
  if (fee - refReward > 0) await credit(tx, 0, l.currency, fee - refReward, 'market_fee', 'listing', l.id, now);
  if (refReward > 0) await credit(tx, referrer, l.currency, refReward, 'market_ref', 'listing', l.id, now);
  const moved = await tx.q('UPDATE items SET owner_id=$1, locked_until=$2 WHERE id=$3 AND owner_id=$4 RETURNING id', [pid, now + cfg.relistCooldownSec * 1000, l.item_id, l.seller_id]);
  if (!moved.length) throw new GameError('gone', 'Предмет недоступен', 409);                  // rollback of everything above
  await tx.q(`UPDATE market_listings SET status='sold', buyer_id=$1, fee=$2, closed_at=$3 WHERE id=$4`, [pid, fee, now, l.id]);
  await tx.q('INSERT INTO trades (listing_id,item_id,seller_id,buyer_id,currency,price,fee,ts,referrer,ref_reward) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)', [l.id, l.item_id, l.seller_id, pid, l.currency, l.price, fee, now, referrer, refReward]);
  await require('./achievements').emit(tx, content, pid, 'item_gain', 1, now);
  return { itemId: l.item_id, price: l.price, fee, total };
}
async function search(tx, content, q, pid) {
  const cond = [`l.status='active'`], par = [];
  const add = (sql, v) => { par.push(v); cond.push(sql.replace('?', '$' + par.length)); };
  if (q.grade && content.grades[q.grade]) add('i.grade = ?', q.grade);
  if (q.slot) add('i.template_id = ANY(?)', Object.values(content.templates).filter(t => t.slots.includes(q.slot)).map(t => t.id));
  if (q.family) add('i.template_id = ANY(?)', Object.values(content.templates).filter(t => t.family === q.family).map(t => t.id));
  if (q.stat && STATS.includes(q.stat)) add(`COALESCE((i.stats->>'${q.stat}')::int,0) >= ?`, parseInt(q.min || '0', 10) || 0);
  if (q.maxPrice) add('l.price <= ?', parseInt(q.maxPrice, 10));
  if (q.mine === '1') add('l.seller_id = ?', pid); else if (q.mine === '0') add('l.seller_id <> ?', pid);          // my own lots / everybody else's
  const byQ = q.sort === 'q_desc', minQ = Math.max(0, Math.min(100, parseInt(q.minQ || '0', 10) || 0)), post = byQ || minQ > 0;       // quality is computed from the rolls, so these two are applied after the SQL query
  const sort = { price_asc: 'l.price ASC', price_desc: 'l.price DESC', new: 'l.id DESC', q_desc: 'l.price ASC' }[q.sort] || 'l.price ASC';
  const lim = Math.min(100, parseInt(q.limit || '50', 10) || 50), off = parseInt(q.offset || '0', 10) || 0;
  par.push(post ? 1000 : lim); par.push(post ? 0 : off);
  const rows = await tx.q(`SELECT l.id AS listing_id, l.price, l.currency, l.seller_id, l.created_at, i.id, i.serial, i.template_id, i.gender, i.grade, i.stats, i.bonus, i.colors, i.recolors, i.paints, i.plus, i.look
    FROM market_listings l JOIN items i ON i.id = l.item_id WHERE ${cond.join(' AND ')} ORDER BY ${sort} LIMIT $${par.length - 1} OFFSET $${par.length}`, par);
  let out = rows.map(r => ({ listingId: r.listing_id, price: r.price, currency: r.currency, fee: Math.floor(r.price * content.economy.market.feePct / 100), mine: r.seller_id === pid, createdAt: Number(r.created_at), item: items.publicItem(content, r) }));
  if (post) { if (minQ) out = out.filter(l => l.item.q >= minQ); if (byQ) out.sort((a, b) => b.item.q - a.item.q || a.price - b.price); out = out.slice(off, off + lim); }
  return out;
}
async function history(tx, content, pid, limit = 50) {
  const rows = await tx.q(`SELECT t.*, i.template_id, i.gender, i.grade, i.stats, i.bonus, i.colors, i.recolors, i.paints, i.plus, i.look, i.serial FROM trades t JOIN items i ON i.id=t.item_id WHERE t.buyer_id=$1 OR t.seller_id=$1 ORDER BY t.id DESC LIMIT $2`, [pid, limit]);
  return rows.map(r => ({ id: r.id, side: r.buyer_id === pid ? 'buy' : 'sell', price: r.price, fee: r.fee, item: items.publicItem(content, { ...r, id: r.item_id }), ts: Number(r.ts) }));
}
module.exports = { list, cancel, buy, search, history };
