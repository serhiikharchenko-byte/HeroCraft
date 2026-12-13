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
const shopNames = (content, ids) => { const all = content.shop.sections.flatMap(x => x.offers); return (ids === 'all' ? all : all.filter(o => ids.includes(o.id))).map(o => o.name); };
// the hub for the events screen: what runs now, what starts next, and the pass season / daily quests (those need the player)
async function hub(tx, content, pid, now) {
  const DAY = 86400000, T = wb.timing(content, now), W = content.worldboss, prep = T.phase === 'prep', ev = [], up = [];
  ev.push({ id: 'worldboss', kind: 'boss', name: 'Мировой босс', phase: prep ? 'prep' : 'fight', label: prep ? 'Подготовка' : 'Бой', startsAt: prep ? T.start : T.prepEnd, endsAt: prep ? T.prepEnd : T.end, eventEnd: T.end, attempts: W.attempts, boost: W.boost.stepPct, boostMax: W.boost.maxPurchases * W.boost.stepPct, top: W.rewards.tiers[0] });
  for (const e of sales(content, now)) {
    const base = { id: e.id, kind: 'sale', name: e.name, icon: e.icon, pct: e.pct, offers: shopNames(content, e.offers), lenSec: e.lenSec };
    if (e.on) ev.push({ ...base, startsAt: e.endsAt - e.lenSec * 1000, endsAt: e.endsAt }); else up.push({ ...base, startsAt: e.startsAt, endsAt: e.startsAt + e.lenSec * 1000 });
  }
  const pass = await require('./pass').info(tx, content, pid, now);
  ev.push({ id: 'pass', kind: 'pass', name: 'Сезон пропуска', startsAt: pass.season.start, endsAt: pass.season.endsAt, season: pass.season.no, points: pass.points, ready: pass.levels.filter(l => l.free.ready || l.premium.ready).length });
  ev.push({ id: 'quests', kind: 'quests', name: 'Ежедневные задания', startsAt: pass.resetAt - DAY, endsAt: pass.resetAt, ready: pass.quests.filter(q => q.ready).length, left: pass.quests.filter(q => !q.claimed).length });
  up.sort((a, b) => a.startsAt - b.startsAt);
  return { now, events: ev, upcoming: up };
}
function list(content, now) {
  const T = wb.timing(content, now), out = [{ id: 'worldboss', kind: 'boss', name: 'Мировой босс', icon: '🐉', label: T.phase === 'prep' ? 'Подготовка' : 'Бой', endsAt: T.phase === 'prep' ? T.prepEnd : T.end }];
  for (const e of sales(content, now)) if (e.on) out.push({ id: e.id, kind: 'sale', name: e.name, icon: e.icon, pct: e.pct, endsAt: e.endsAt });
  return out;
}
module.exports = { hub, list, discount, priced, sales };
