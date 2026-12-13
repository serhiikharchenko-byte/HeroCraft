// Timed events: the world boss (its phase comes from worldboss.js) and repeating shop sales (content/events.json). Everything is computed from the UTC clock: nothing is stored.
const wb = require('./worldboss');
const win = (e, now) => { const t = now / 1000 - e.offsetSec, pos = ((t % e.periodSec) + e.periodSec) % e.periodSec, start = now - pos * 1000;
  return pos < e.lenSec ? { on: true, endsAt: start + e.lenSec * 1000 } : { on: false, startsAt: start + e.periodSec * 1000 }; };
const sales = (content, now) => content.events.sales.map(e => ({ ...e, ...win(e, now) }));
function discount(content, offerId, now) {                       // the best active discount (%) on an offer, or null
  let best = null; for (const e of sales(content, now)) if (e.on && (e.offers === 'all' || e.offers.includes(offerId)) && (!best || e.pct > best.pct)) best = { pct: e.pct, id: e.id, name: e.name };
  return best;
}
const priced = (amt, d) => d ? Math.max(1, Math.round(amt * (100 - d.pct) / 100)) : amt;
function list(content, now) {
  const T = wb.timing(content, now), out = [{ id: 'worldboss', kind: 'boss', name: 'Мировой босс', icon: '🐉', label: T.phase === 'prep' ? 'Подготовка' : 'Бой', endsAt: T.phase === 'prep' ? T.prepEnd : T.end }];
  for (const e of sales(content, now)) if (e.on) out.push({ id: e.id, kind: 'sale', name: e.name, icon: e.icon, pct: e.pct, endsAt: e.endsAt });
  return out;
}
module.exports = { list, discount, priced, sales };
