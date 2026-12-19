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
  const DAY = 86400000, HOUR = 3600000, T = wb.timing(content, now), W = content.worldboss, fight = T.phase === 'fight', ev = [], up = [];
  // the boss card: while it fights, the time left; while it is away, shown only during the last hour before it comes, counting down to its arrival
  if (fight) ev.push({ id: 'worldboss', kind: 'boss', name: 'Мировой босс', phase: T.phase, label: 'Бой', startsAt: T.start, endsAt: T.fightEnd, eventEnd: T.end, attempts: W.attempts, boost: W.boost.stepPct, top: W.rewards.lucky.top });
  else if (T.end - now <= HOUR) ev.push({ id: 'worldboss', kind: 'boss', name: 'Мировой босс', phase: T.phase, pre: true, label: 'Скоро', startsAt: now, endsAt: T.end, eventEnd: T.end, attempts: W.attempts, boost: W.boost.stepPct, top: W.rewards.lucky.top });
  // (shop discounts are not announced here: the shop shows them where they apply)
  const pass = await require('./pass').info(tx, content, pid, now);
  const ck = await require('./vip').checkinInfo(tx, content, pid, now); ev.push({ id: 'checkin', kind: 'checkin', name: 'Ежедневная награда', startsAt: ck.nextAt - DAY, endsAt: ck.nextAt, ready: ck.can ? 1 : 0, day: ck.day, days: ck.days.length, can: ck.can });
  ev.push({ id: 'pass', kind: 'pass', name: 'Сезон пропуска', startsAt: pass.season.start, endsAt: pass.season.endsAt, season: pass.season.num || pass.season.no, points: pass.points, ready: pass.levels.filter(l => l.free.ready || l.premium.ready).length });
  ev.push({ id: 'quests', kind: 'quests', name: 'Ежедневные задания', startsAt: pass.resetAt - DAY, endsAt: pass.resetAt, ready: pass.quests.filter(q => q.ready).length, left: pass.quests.filter(q => !q.claimed).length, total: pass.quests.length });
  up.sort((a, b) => a.startsAt - b.startsAt);
  return { now, events: ev, upcoming: up };
}
function list(content, now) {
  const T = wb.timing(content, now), out = [{ id: 'worldboss', kind: 'boss', name: 'Мировой босс', icon: '🐉', label: T.phase === 'fight' ? 'Бой' : 'Ждём босса', endsAt: T.phase === 'fight' ? T.fightEnd : T.end }];
  for (const e of sales(content, now)) if (e.on) out.push({ id: e.id, kind: 'sale', name: e.name, icon: e.icon, pct: e.pct, endsAt: e.endsAt });
  return out;
}
module.exports = { hub, list, discount, priced, sales };
