// Season pass + daily quests + subscription. Content = src/content/pass.json.
// Quests give pass points; every `step` points unlock a level with two rewards: the free one (everyone) and the premium one (while the subscription is active).
// Every payout is one reward_grants key (pass:<pid>:<season>:<lvl>:<track>, sub:<pid>:<n>:<day>), so claiming twice pays nothing twice.
const { GameError } = require('./errors');
const economy = require('./economy');
const players = require('./players');
const { grant } = require('./grants');

const DAY = 86400000, dayOf = now => Math.floor(now / DAY);
const epochDay = c => Math.floor(Date.parse(c.pass.epoch) / DAY);
function season(c, now) {
  const P = c.pass, d = dayOf(now), num = Math.max(1, Math.floor((d - epochDay(c)) / P.seasonDays) + 1), no = (P.seasonBase || 0) + num, start = (epochDay(c) + (num - 1) * P.seasonDays) * DAY;
  return { no, num, start, endsAt: start + P.seasonDays * DAY, daysLeft: Math.max(1, Math.ceil((start + P.seasonDays * DAY - now) / DAY)) };
}
const bundleOf = (b, cls) => ({ ...b, items: (b.items || []).map(i => ({ grade: i.grade, cls, paid: true })) });

// every game event goes through achievements.emit; the quests listen to it
async function track(tx, content, pid, event, amount, now) {
  if (!(pid > 0) || !(amount > 0)) return;
  const day = dayOf(now);
  for (const q of content.pass.quests) {
    if (!q.event.includes(event)) continue;
    const add = event === 'dungeon_floor' ? 1 : amount;                 // that event carries the depth, the quest counts floors
    await tx.q(`INSERT INTO quest_progress (player_id,day,quest,n) VALUES ($1,$2,$3,LEAST($4::int,$5::int)) ON CONFLICT (player_id,day,quest) DO UPDATE SET n = LEAST(quest_progress.n + $4::int, $5::int) WHERE NOT quest_progress.claimed`, [pid, day, q.id, add, q.target]);
  }
}
async function addPoints(tx, pid, s, pts) {
  await tx.q(`INSERT INTO pass_points (player_id,season,points) VALUES ($1,$2,$3) ON CONFLICT (player_id,season) DO UPDATE SET points = pass_points.points + $3`, [pid, s, pts]);
}
async function info(tx, content, pid, now) {
  const P = content.pass, S = season(content, now), p = (await tx.q('SELECT premium_until, cls FROM players WHERE id=$1', [pid]))[0], premium = Number(p.premium_until) > now;
  const pts = Number(((await tx.q('SELECT points FROM pass_points WHERE player_id=$1 AND season=$2', [pid, S.no]))[0] || { points: 0 }).points);
  const done = new Set((await tx.q('SELECT key FROM reward_grants WHERE player_id=$1 AND key LIKE $2', [pid, `pass:${pid}:${S.no}:%`])).map(r => r.key));
  const levels = P.levels.map((L, i) => { const lvl = i + 1, need = i * P.step, reached = pts >= need;
    const side = t => { const k = `pass:${pid}:${S.no}:${lvl}:${t}`, claimed = done.has(k); return { bundle: L[t], claimed, ready: reached && !claimed && (t === 'free' || premium) }; };
    return { lvl, need, reached, free: side('free'), premium: side('premium') }; });
  const day = dayOf(now), rows = {}; for (const r of await tx.q('SELECT quest, n, claimed FROM quest_progress WHERE player_id=$1 AND day=$2', [pid, day])) rows[r.quest] = r;
  const quests = P.quests.map(q => { const r = rows[q.id] || { n: 0, claimed: false }; const locked = !!q.premium && !premium; return { id: q.id, name: q.name, desc: q.desc, target: q.target, n: Math.min(q.target, r.n), points: q.points, premium: !!q.premium, locked, claimed: r.claimed, ready: !locked && !r.claimed && r.n >= q.target }; });
  const allDone = P.allBonus > 0 && quests.every(q => q.claimed), bonusRow = rows._all;
  const buys = await tx.q('SELECT n, ts FROM sub_purchases WHERE player_id=$1 ORDER BY n', [pid]);
  const dk = new Set((await tx.q('SELECT key FROM reward_grants WHERE player_id=$1 AND key LIKE $2', [pid, `sub:${pid}:%`])).map(r => r.key));
  let dripTotal = 0, dripDone = 0, dripReady = 0;
  for (const b of buys) for (let i = 1; i <= P.sub.dripDays; i++) { dripTotal++; const claimed = dk.has(`sub:${pid}:${b.n}:${i}`); if (claimed) dripDone++; else if (now >= Number(b.ts) + i * DAY) dripReady++; }
  const sub = { ...P.sub, active: premium, until: premium ? Number(p.premium_until) : 0, buys: buys.length, drip: { total: dripTotal, claimed: dripDone, ready: dripReady, gems: dripReady * P.sub.dripGems } };
  const badge = quests.filter(q => q.ready).length + (allDone && !(bonusRow && bonusRow.claimed) ? 1 : 0) + levels.filter(l => l.free.ready || l.premium.ready).length + (dripReady ? 1 : 0);
  return { season: S, points: pts, step: P.step, levels, premium, quests, resetAt: (day + 1) * DAY, allBonus: P.allBonus > 0 ? { points: P.allBonus, ready: allDone && !(bonusRow && bonusRow.claimed), claimed: !!(bonusRow && bonusRow.claimed) } : null, sub, badge };
}
async function claimQuest(tx, content, pid, qid, now) {
  const q = content.pass.quests.find(x => x.id === qid); if (!q) throw new GameError('bad_quest', 'Нет такого задания', 404);
  const pl = await players.lock(tx, pid); const S = season(content, now), day = dayOf(now);
  if (q.premium && !(Number(pl.premium_until) > now)) throw new GameError('need_sub', 'Задание доступно с Премиум-пропуском', 402);
  const r = await tx.q('UPDATE quest_progress SET claimed=true WHERE player_id=$1 AND day=$2 AND quest=$3 AND n>=$4 AND NOT claimed RETURNING n', [pid, day, qid, q.target]);
  if (!r.length) throw new GameError('not_ready', 'Задание ещё не выполнено', 409);
  let gained = q.points;
  await addPoints(tx, pid, S.no, q.points);
  const left = Number((await tx.q('SELECT count(*)::int AS n FROM quest_progress WHERE player_id=$1 AND day=$2 AND claimed AND quest = ANY($3)', [pid, day, content.pass.quests.map(x => x.id)]))[0].n);
  if (content.pass.allBonus > 0 && left >= content.pass.quests.length) {
    const b = await tx.q('INSERT INTO quest_progress (player_id,day,quest,n,claimed) VALUES ($1,$2,$3,1,true) ON CONFLICT DO NOTHING RETURNING n', [pid, day, '_all']);
    if (b.length) { await addPoints(tx, pid, S.no, content.pass.allBonus); gained += content.pass.allBonus; }
  }
  return { points: gained, info: await info(tx, content, pid, now) };
}
async function claimLevels(tx, content, pid, now, only) {
  await players.lock(tx, pid); const I = await info(tx, content, pid, now), cls = (await tx.q('SELECT cls FROM players WHERE id=$1', [pid]))[0].cls, paid = { coins: 0, gems: 0, exp: 0, tokens: 0, potion: 0, rage: 0, ward: 0 }, items = []; let n = 0;
  for (const L of I.levels) for (const t of ['free', 'premium']) {
    if (only && !(only.lvl === L.lvl && only.track === t)) continue;
    if (!L[t].ready) continue;
    const g = await grant(tx, content, pid, `pass:${pid}:${I.season.no}:${L.lvl}:${t}`, bundleOf(L[t].bundle, cls), now);
    if (g.duplicate) continue; n++;
    for (const k of Object.keys(paid)) paid[k] += g.applied[k] || 0; items.push(...g.applied.items);
  }
  if (!n && only) { const L = I.levels[only.lvl - 1]; if (L && only.track === 'premium' && L.reached && !I.premium) throw new GameError('need_sub', 'Нужна подписка', 402); throw new GameError('not_ready', 'Награда недоступна', 409); }
  return { claimed: n, paid, items, info: await info(tx, content, pid, now) };
}
async function buySub(tx, content, pid, now, cur = 'gram') {
  const p = await players.lock(tx, pid), S = content.pass.sub; if (!p.hero_created) throw new GameError('no_hero', 'Сначала создайте героя', 409);
  const n = Number((await tx.q('SELECT COALESCE(MAX(n),0)::int AS n FROM sub_purchases WHERE player_id=$1', [pid]))[0].n) + 1;
  if (cur !== 'gram' && cur !== 'gems') throw new GameError('bad_currency', 'Неверная валюта', 400);
  await economy.debit(tx, pid, cur, cur === 'gems' ? S.priceGems : S.priceGram, 'sub', 'sub', `${pid}:${n}`, now);
  await tx.q('INSERT INTO sub_purchases (player_id,n,ts) VALUES ($1,$2,$3)', [pid, n, now]);
  const until = Math.max(Number(p.premium_until), now) + S.days * DAY;
  await tx.q('UPDATE players SET premium_until=$1 WHERE id=$2', [until, pid]);
  await grant(tx, content, pid, `sub:${pid}:${n}:0`, { gems: S.instantGems }, now);
  return { until, gems: S.instantGems, info: await info(tx, content, pid, now) };
}
async function claimDrip(tx, content, pid, now) {
  await players.lock(tx, pid); const S = content.pass.sub; let gems = 0;
  for (const b of await tx.q('SELECT n, ts FROM sub_purchases WHERE player_id=$1 ORDER BY n', [pid]))
    for (let i = 1; i <= S.dripDays; i++) if (now >= Number(b.ts) + i * DAY) { const g = await grant(tx, content, pid, `sub:${pid}:${b.n}:${i}`, { gems: S.dripGems }, now); if (!g.duplicate) gems += S.dripGems; }
  if (!gems) throw new GameError('not_ready', 'Пока нечего забирать', 409);
  return { gems, info: await info(tx, content, pid, now) };
}
module.exports = { track, info, claimQuest, claimLevels, buySub, claimDrip, season };
