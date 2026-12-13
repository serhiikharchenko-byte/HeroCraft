// "Зачистка": an instant AFK payout of a fixed time (economy.sweep.sec, 2 h). `free` tries per UTC day, then each further try costs gems (the 3rd, 4th, 5th ...); the list of prices is also the day's limit.
// It pays the same things as the normal collect (coins, XP, paint parts, scrolls, pieces) at the hero's current rate and does not touch the collect timer.
const { GameError } = require('./errors');
const economy = require('./economy');
const players = require('./players');
const afk = require('./afk');
const DAY = 86400000, dayOf = now => Math.floor(now / DAY);
const cfg = content => content.economy.sweep;
const priceOf = (content, n) => { const c = cfg(content); return n < c.free ? 0 : c.gems[n - c.free]; };          // n = tries already used today; undefined when the limit is reached
async function used(tx, pid, now) { const r = await tx.q('SELECT n FROM sweeps WHERE player_id=$1 AND day=$2', [pid, dayOf(now)]); return r.length ? r[0].n : 0; }
async function info(tx, content, pid, now) {
  const c = cfg(content), n = await used(tx, pid, now), p = await players.lock(tx, pid), a = afk.accrued(content, p, await afk.beaten(tx, pid), now, c.sec), max = c.free + c.gems.length;
  return { sec: c.sec, free: c.free, max, used: n, left: Math.max(0, max - n), freeLeft: Math.max(0, c.free - n), price: n < max ? priceOf(content, n) : null, prices: c.gems, resetAt: (dayOf(now) + 1) * DAY,
    preview: { coins: a.coins, exp: a.exp, partsPerHour: Math.round(a.partsPerSec * 3600 * 100) / 100 } };
}
async function run(tx, content, pid, now) {
  const p = await players.lock(tx, pid); if (!p.hero_created) throw new GameError('no_hero', 'Сначала создайте героя', 409);
  const c = cfg(content), n = await used(tx, pid, now), price = priceOf(content, n);
  if (price === undefined) throw new GameError('limit', 'Зачисток на сегодня больше нет', 409);
  const tag = `sweep:${pid}:${dayOf(now)}:${n + 1}`;                                    // unique per try: a replayed request pays nothing twice
  if (price > 0) await economy.debit(tx, pid, 'gems', price, 'sweep_buy', 'sweep', tag, now);
  await tx.q('INSERT INTO sweeps (player_id,day,n) VALUES ($1,$2,1) ON CONFLICT (player_id,day) DO UPDATE SET n = sweeps.n + 1', [pid, dayOf(now)]);
  const a = afk.accrued(content, p, await afk.beaten(tx, pid), now, c.sec), got = await afk.pay(tx, content, pid, a, tag, now);
  return { ...got, paid: price, info: await info(tx, content, pid, now) };
}
module.exports = { info, run };
