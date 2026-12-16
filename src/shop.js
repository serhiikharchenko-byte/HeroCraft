// Shop: packs, arena tokens, clan (empty for now) and the regular coin shop. Content = src/content/shop.json.
const { GameError } = require('./errors');
const economy = require('./economy');
const players = require('./players');
const { weighted } = require('./rng');
const events = require('./events');

const DAY = 86400000;
const periodStart = (per, now) => per === 'week' ? Math.floor((now / DAY + 4) / 7) * 7 * DAY - 4 * DAY : Math.floor(now / DAY) * DAY;      // UTC day / ISO-like week (Monday)
function findOffer(content, id) { for (const s of content.shop.sections) for (const o of s.offers) if (o.id === id) return { offer: o, section: s }; return null; }
async function used(tx, pid, o, now) {
  if (!o.limit) return 0;
  return (await tx.q('SELECT count(*)::int AS n FROM shop_buys WHERE player_id=$1 AND offer_id=$2 AND ts >= $3', [pid, o.id, periodStart(o.limit.per, now)]))[0].n;
}
const oddsOf = (content, it) => { const sum = Object.values(it.grades).reduce((a, b) => a + b, 0); return Object.fromEntries(Object.entries(it.grades).filter(([g]) => content.order.includes(g)).map(([g, w]) => [g, Math.round(w / sum * 100)])); };
async function list(tx, content, pid, now) {
  const out = [];
  for (const s of content.shop.sections) {
    const offers = [];
    for (const o of s.offers) {
      const n = await used(tx, pid, o, now);
      const d = events.discount(content, o.id, now), cur0 = Object.keys(o.price)[0];
      offers.push({ id: o.id, name: o.name, desc: o.desc || '', icon: o.icon || '📦', price: d ? { [cur0]: events.priced(o.price[cur0], d) } : o.price, sale: d ? { pct: d.pct, was: o.price[cur0], name: d.name } : null, give: o.give || null, energy: o.energy || 0,
        runeOdds: o.rune ? oddsOf(content, o.rune) : null, pack: o.pack ? o.pack.items.map(it => oddsOf(content, it)) : null, limit: o.limit ? { per: o.limit.per, n: o.limit.n, left: Math.max(0, o.limit.n - n) } : null });
    }
    out.push({ id: s.id, name: s.name, currency: s.currency || null, offers });
  }
  return { sections: out, drip: await dripInfo(tx, pid, now) };
}
async function dripInfo(tx, pid, now) {
  const rows = await tx.q('SELECT n, ts, gems, days FROM gem_drips WHERE player_id=$1 ORDER BY n', [pid]), done = new Set((await tx.q('SELECT key FROM reward_grants WHERE player_id=$1 AND key LIKE $2', [pid, `gemdrip:${pid}:%`])).map(r => r.key));
  let total = 0, claimed = 0, ready = 0, gems = 0;
  for (const b of rows) for (let i = 1; i <= b.days; i++) { total++; if (done.has(`gemdrip:${pid}:${b.n}:${i}`)) claimed++; else if (now >= Number(b.ts) + i * DAY) { ready++; gems += b.gems; } }
  return { total, claimed, ready, gems };
}
async function claimDrip(tx, content, pid, now) {                       // the daily Gem of the bundle: every elapsed day once
  await players.lock(tx, pid); let gems = 0;
  for (const b of await tx.q('SELECT n, ts, gems, days FROM gem_drips WHERE player_id=$1 ORDER BY n', [pid]))
    for (let i = 1; i <= b.days; i++) if (now >= Number(b.ts) + i * DAY) { const g = await require('./grants').grant(tx, content, pid, `gemdrip:${pid}:${b.n}:${i}`, { gems: b.gems }, now); if (!g.duplicate) gems += b.gems; }
  if (!gems) throw new GameError('not_ready', 'Пока нечего забирать', 409);
  return { gems, drip: await dripInfo(tx, pid, now) };
}
async function useCan(tx, content, pid, now) {                          // one stored 30-energy can
  const p = await players.lock(tx, pid), n = content.shop.energyCan || 30;
  if (players.energyNow(content, p, now) >= content.economy.energy.max) throw new GameError('energy_full', 'Энергия уже полная', 409);
  await economy.debit(tx, pid, 'energy_can', 1, 'energy_can', 'can', pid + ':' + now + ':' + require('crypto').randomUUID().slice(0, 6), now);
  await addEnergy(tx, content, pid, n, now); return { energy: n };
}
async function addEnergy(tx, content, pid, n, now) {
  const p = await players.lock(tx, pid), e = content.economy.energy, cur = players.energyNow(content, p, now);
  if (cur >= e.max) throw new GameError('energy_full', 'Энергия уже полная', 409);
  const next = Math.min(e.max, cur + n), gained = Math.floor((now - p.energy_at) / 1000 / e.regenSec), at = next >= e.max ? now : p.energy_at + Math.max(0, gained) * e.regenSec * 1000;
  await tx.q('UPDATE players SET energy=$1, energy_at=$2 WHERE id=$3', [next, at, pid]);
}
async function buy(tx, content, pid, offerId, now) {
  const f = findOffer(content, offerId); if (!f) throw new GameError('no_offer', 'Такого товара нет', 404);
  const { offer: o } = f, p = await players.lock(tx, pid); if (!p.hero_created) throw new GameError('no_hero', 'Сначала создайте героя', 409);
  if (o.limit && await used(tx, pid, o, now) >= o.limit.n) throw new GameError('limit', 'Лимит покупок исчерпан', 409);
  if (o.energy && players.energyNow(content, p, now) >= content.economy.energy.max) throw new GameError('energy_full', 'Энергия уже полная', 409);
  const buyId = (await tx.q('INSERT INTO shop_buys (player_id,offer_id,ts) VALUES ($1,$2,$3) RETURNING id', [pid, o.id, now]))[0].id;
  const [cur, amt0] = Object.entries(o.price)[0], amt = events.priced(amt0, events.discount(content, o.id, now));
  await economy.debit(tx, pid, cur, amt, 'shop', 'buy', buyId, now);
  const gained = { items: [], give: {}, energy: 0 };
  if (o.give) for (const [k, v] of Object.entries(o.give)) { await economy.credit(tx, pid, k, v, 'shop_give', 'buy', buyId + ':' + k, now); gained.give[k] = v; }
  if (o.energy) { await addEnergy(tx, content, pid, o.energy, now); gained.energy = o.energy; }
  if (o.drip) { const n = Number((await tx.q('SELECT COALESCE(MAX(n),0)::int AS n FROM gem_drips WHERE player_id=$1', [pid]))[0].n) + 1; await tx.q('INSERT INTO gem_drips (player_id,n,ts,gems,days) VALUES ($1,$2,$3,$4,$5)', [pid, n, now, o.drip.gems, o.drip.days]); gained.drip = o.drip; }
  if (o.pack) {
    const paid = !!(o.price && o.price.gems), bundle = { items: o.pack.items.map(it => ({ grade: weighted(paid ? it.grades : require('./grants').dropWeights(content, it.grades)), cls: p.cls, paid })) };      // gem packs keep their stated odds and a gentler roll skew; coin packs follow the hardcore rarity
    const g = await require('./grants').grant(tx, content, pid, 'shop:' + buyId, bundle, now); gained.items = g.applied.items;
  }
  if (o.rune) {
    const gr = weighted(o.rune.grades), ids = Object.keys(content.perks).filter(k => content.perks[k].grade === gr), perk = ids[Math.floor(Math.random() * ids.length)];
    const g = await require('./grants').grant(tx, content, pid, 'shop:' + buyId, { perks: [perk] }, now); gained.runes = (g.applied.runes || []).map(r => r.perkId);
  }
  return { offer: o.id, gained, left: o.limit ? o.limit.n - (await used(tx, pid, o, now)) : null };
}
module.exports = { list, buy, claimDrip, useCan };
