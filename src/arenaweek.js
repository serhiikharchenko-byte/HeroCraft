// Arena weeks: per-fight reward scaling, weekly rank payouts (arena coins = 'tokens') and the monthly cup reset. All lazy and idempotent.
const economy = require('./economy');
const DAY = 86400000;
const weekOf = now => Math.floor((now / DAY + 4) / 7) * 7 * DAY - 4 * DAY;                      // Monday 00:00 UTC (same as the shop's weekly limits)
const monthOf = now => new Date(now).toISOString().slice(0, 7);
const bmMul = (a, mine, theirs) => { const r = theirs / Math.max(1, mine); for (const t of a.bm) if (r < t.max) return t.mul; return a.bm[a.bm.length - 1].mul; };
const payFor = (a, place) => { const t = a.weekRewards.find(x => place >= x.from && (x.to == null || place <= x.to)); return t ? t.tokens : 0; };

// how much a fight earns: BM ratio x (decay for repeats against the same opponent this week) x bots
async function fightMul(tx, content, pid, opp, myPower, oppPower, now) {
  const a = content.economy.arena, wk = weekOf(now);
  const n = (await tx.q('SELECT n FROM arena_pair WHERE week=$1 AND player_id=$2 AND opp=$3', [wk, pid, opp]))[0];
  const k = n ? n.n : 0, rep = a.repeat[Math.min(k, a.repeat.length - 1)];
  await tx.q('INSERT INTO arena_pair (week, player_id, opp, n) VALUES ($1,$2,$3,1) ON CONFLICT (week, player_id, opp) DO UPDATE SET n = arena_pair.n + 1', [wk, pid, opp]);
  return { mul: bmMul(a, myPower, oppPower) * rep, bm: bmMul(a, myPower, oppPower), repeat: rep };
}
// the BM of the opponent only cuts a reward when he is ALSO below you in the rating (farming weaklings). A higher-rated opponent always pays in full, however weak his BM is.
const effMul = (a, fm, myRating, oppRating) => (oppRating >= myRating ? Math.max(1, fm.bm) : fm.bm) * fm.repeat;
async function noteFight(tx, pid, cups, now) {
  await tx.q('INSERT INTO arena_week (week, player_id, fights, cups, upd) VALUES ($1,$2,1,$3,$4) ON CONFLICT (week, player_id) DO UPDATE SET fights = arena_week.fights + 1, cups=$3, upd=$4', [weekOf(now), pid, cups, now]);
}
async function noteCups(tx, pid, cups, now) { await tx.q('UPDATE arena_week SET cups=$3 WHERE week=$1 AND player_id=$2', [weekOf(now), pid, cups]); }

async function settleWeek(tx, content, wk, now) {
  if (!(await tx.q('INSERT INTO arena_settled (week, ts) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING week', [wk, now])).length) return;
  const a = content.economy.arena;
  const rows = await tx.q('SELECT player_id FROM arena_week WHERE week=$1 AND fights>=$2 ORDER BY cups DESC, upd ASC, player_id ASC', [wk, a.weekMinFights]);
  let place = 0;
  for (const r of rows) {
    place++; const amt = payFor(a, place);
    await tx.q('UPDATE arena_week SET place=$3, paid=$4 WHERE week=$1 AND player_id=$2', [wk, r.player_id, place, amt]);
    await economy.credit(tx, r.player_id, 'tokens', amt, 'arena_week', 'arena_week', wk + ':' + r.player_id, now);
  }
}
// settle finished weeks (the latest one if none was ever settled), then the monthly reset
async function tick(tx, content, now) {
  const cur = weekOf(now), last = (await tx.q('SELECT max(week) AS w FROM arena_settled'))[0].w;
  const from = last == null ? cur - 7 * DAY : Number(last) + 7 * DAY;
  for (let w = from, i = 0; w < cur && i < 8; w += 7 * DAY, i++) await settleWeek(tx, content, w, now);
  const m = monthOf(now);
  if ((await tx.q('INSERT INTO arena_season (month, ts) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING month', [m, now])).length
      && (await tx.q('SELECT count(*)::int AS n FROM arena_season'))[0].n > 1)
    await tx.q('UPDATE players SET rating=$1 WHERE hero_created AND id>0', [content.economy.arena.startRating]);
}
async function info(tx, content, pid, now) {
  const a = content.economy.arena, wk = weekOf(now);
  const cur = (await tx.q('SELECT fights FROM arena_week WHERE week=$1 AND player_id=$2', [wk, pid]))[0];
  const prev = (await tx.q('SELECT place, paid, fights FROM arena_week WHERE week=$1 AND player_id=$2', [wk - 7 * DAY, pid]))[0];
  const settled = (await tx.q('SELECT 1 FROM arena_settled WHERE week=$1', [wk - 7 * DAY])).length > 0;
  return { tiers: a.weekRewards, minFights: a.weekMinFights, fights: cur ? cur.fights : 0, weekEnds: wk + 7 * DAY,
    last: prev ? { fights: prev.fights, place: prev.place, paid: prev.paid, settled } : null };
}
module.exports = { effMul, weekOf, monthOf, bmMul, payFor, fightMul, noteFight, noteCups, tick, info };
