const crypto = require('crypto');
const { GameError } = require('./errors');
const { computeStats, power } = require('./stats');
const items = require('./items');
const { simulate } = require('./battle');
const { mulberry32, newSeed } = require('./rng');
const { credit } = require('./economy');
const players = require('./players');

// ---------------------------------------------------------------- combatants
function visualOf(content, hero, rows) {
  hero = hero || {}; const out = { ...(hero.items || {}) };
  const itemColors = {};
  for (const r of rows) { const tpl = content.templates[r.template_id], v = content.visualFor(tpl, hero.body, r.slot, r.look), rs = tpl.rigSlot || r.slot; if (rs !== r.slot) delete out[r.slot]; if (v) out[rs] = v; if (r.colors) itemColors[rs] = r.colors; }          // a skirt replaces the trousers: the pants slot is emptied, the skirt goes into its own rig slot
  const res = { v: 2, cls: hero.cls, body: hero.body, skin: hero.skin, colors: hero.colors || {}, items: out, itemColors };
  if (hero.sliders) res.sliders = hero.sliders;
  return res;
}
async function loadCombatant(tx, content, pid) {
  const p = (await tx.q('SELECT * FROM players WHERE id=$1', [pid]))[0];
  if (!p) throw new GameError('no_player', 'Игрок не найден', 404);
  const rows = await items.equippedRows(tx, pid);
  const perks = (await tx.q('SELECT perk_id FROM perk_slots WHERE player_id=$1', [pid])).map(r => r.perk_id);
  const talents = await require('./talents').ranksOf(tx, pid);
  const stats = computeStats(content, { level: p.level, cls: p.cls, itemStats: rows.map(r => items.totalStats(content, r)), perks, talents });
  return { id: pid, name: p.nick || p.name, level: p.level, cls: p.cls, stats, power: power(content, stats), appearance: visualOf(content, { ...(p.hero || {}), cls: p.cls }, rows) };
}
async function refreshPower(tx, content, pid) {
  const c = await loadCombatant(tx, content, pid);
  await tx.q('UPDATE players SET power=$1 WHERE id=$2', [c.power, pid]);
  return c.power;
}
function bossCombatant(content, boss) {
  const stats = { ...boss.stats };
  return { id: boss.id, name: boss.name, lines: boss.lines || null, level: boss.level, stageNo: boss.no, tbs: boss.tbs || null, cls: null, stats, power: power(content, stats), appearance: { v: 2, ...boss.appearance, colors: boss.appearance.colors || {} } };
}
function makeBot(content, seed, me) {
  const rng = mulberry32(seed), f = 0.9 + 0.2 * rng(), b = content.bots;
  const stats = {}; for (const [k, v] of Object.entries(me.stats)) stats[k] = Math.max(1, Math.round(v * f));
  const cls = Object.keys(content.classes)[Math.floor(rng() * 3)];
  const pick = a => a[Math.floor(rng() * a.length)];
  return { id: 'bot:' + seed, name: pick(b.names), level: me.level, cls, stats, power: power(content, stats), rating: 0,
    appearance: { v: 2, cls, body: pick(b.bodies), skin: pick(b.skins), colors: {}, items: { hair: pick(['00', '01']), eyes: pick(['00', '01']) } } };
}

// ---------------------------------------------------------------- shared
const snapOf = c => ({ id: c.id, name: c.name, lines: c.lines || null, level: c.level, stageNo: c.stageNo || null, cls: c.cls, stats: c.stats, power: c.power, appearance: c.appearance });      // (dungeon snapshots add maxHp)
async function saveBattle(tx, content, row) {
  await tx.q(`INSERT INTO battles (id,kind,player_id,opponent,seed,snap,winner,rounds,log,rating_delta,token,content_ver,ts) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [row.id, row.kind, row.pid, String(row.opponent), row.seed, JSON.stringify(row.snap), row.winner, row.rounds, JSON.stringify(row.log), row.ratingDelta || 0, row.token || null, content.version, row.ts]);
}
const publicBattle = (id, kind, seed, res, snap) => ({ id, kind, seed, winner: res.winner, rounds: res.rounds, log: res.log, fighters: snap.map(s => ({ name: s.name, level: s.level, stageNo: s.stageNo || null, power: s.power, hp: s.stats.hp, maxHp: s.maxHp || s.stats.hp, stats: s.stats, cls: s.cls || null, lines: s.lines || null, appearance: s.appearance })) });

// ---------------------------------------------------------------- PvE
async function pve(tx, content, pid, bossId, now) {
  const ach = require('./achievements');
  const boss = content.bossById[bossId]; if (!boss) throw new GameError('no_boss', 'Босс не найден', 404);
  const p = await players.lock(tx, pid);
  if (!p.hero_created) throw new GameError('no_hero', 'Сначала создайте героя', 409);
  const idx = content.bossOrder.indexOf(bossId);
  if (idx > 0) { const prev = await tx.q('SELECT wins FROM boss_progress WHERE player_id=$1 AND boss_id=$2', [pid, content.bossOrder[idx - 1]]); if (!prev.length || prev[0].wins < 1) throw new GameError('locked', 'Сначала победите предыдущего босса', 409); }
  await players.spendEnergy(tx, content, p, content.economy.energy.pve, now);
  const me = await loadCombatant(tx, content, pid), foe = bossCombatant(content, boss);
  const seed = newSeed(), res = simulate(content, me, foe, seed), id = crypto.randomUUID(), snap = [snapOf(me), snapOf(foe)];
  await saveBattle(tx, content, { id, kind: 'pve', pid, opponent: bossId, seed, snap, winner: res.winner, rounds: res.rounds, log: res.log, ts: now });
  let afkInfo = null;                          // a stage pays nothing: a first win only raises the AFK farm (24 h figures before -> after)
  if (res.winner === 0) {
    const prev = await tx.q('SELECT wins FROM boss_progress WHERE player_id=$1 AND boss_id=$2', [pid, bossId]), first = !prev.length || prev[0].wins < 1;
    const afk = require('./afk'), n0 = await afk.beaten(tx, pid), before = afk.daily(content, p, n0, now);
    await tx.q(`INSERT INTO boss_progress (player_id,boss_id,wins) VALUES ($1,$2,1) ON CONFLICT (player_id,boss_id) DO UPDATE SET wins = boss_progress.wins + 1`, [pid, bossId]);
    if (first) afkInfo = { before, after: afk.daily(content, p, n0 + 1, now) };
    await ach.emit(tx, content, pid, 'boss_win', 1, now);
    await refreshPower(tx, content, pid);
  }
  await ach.emit(tx, content, pid, 'battle', 1, now);
  return { battle: publicBattle(id, 'pve', seed, res, snap), rewards: null, afk: afkInfo, stage: boss.code, last: content.bossOrder[content.bossOrder.length - 1] === bossId };
}

// ---------------------------------------------------------------- Arena (PvP)
const secret = () => process.env.TOKEN_SECRET || process.env.BOT_TOKEN || (global.__hcSecret ||= crypto.randomBytes(32).toString('hex'));
function signToken(pid, oppId, exp) {
  const nonce = crypto.randomBytes(6).toString('hex'), body = `${pid}|${oppId}|${exp}|${nonce}`;
  return Buffer.from(body).toString('base64url') + '.' + crypto.createHmac('sha256', secret()).update(body).digest('base64url');
}
function readToken(token, pid, now) {
  const [b64, sig] = String(token || '').split('.'); if (!b64 || !sig) throw new GameError('bad_token', 'Неверный соперник', 400);
  const body = Buffer.from(b64, 'base64url').toString(), want = crypto.createHmac('sha256', secret()).update(body).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(want); if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new GameError('bad_token', 'Неверный соперник', 400);
  const [tp, opp, exp] = body.split('|'); if (Number(tp) !== pid) throw new GameError('bad_token', 'Неверный соперник', 400);
  if (Number(exp) < now) throw new GameError('expired', 'Список соперников устарел, обновите', 410);
  return opp;
}
async function opponents(tx, content, pid, now) {
  await aw.tick(tx, content, now);
  const a = content.economy.arena, myRating = (await tx.q('SELECT rating FROM players WHERE id=$1', [pid]))[0].rating;
  const wk = aw.weekOf(now), dead = a.repeat.length - 1;                                          // opponents already fought `dead` times this week pay nothing: skip them
  const pool = await tx.q(`SELECT p.id, COALESCE(p.nick,p.name) AS name, p.level, p.rating, p.power, COALESCE(ap.n,0) AS n FROM players p LEFT JOIN arena_pair ap ON ap.week=$4 AND ap.player_id=$1 AND ap.opp=p.id::text
    WHERE p.hero_created AND p.id<>$1 AND p.id>0 AND COALESCE(ap.n,0) < $5 ORDER BY abs(p.rating - $2), p.id LIMIT $3`, [pid, myRating, a.opponents * 4, wk, dead]);   // closest by rating, from a wider pool so "refresh" changes the list
  const real = pool.slice(0, Math.max(1, a.opponents - 2)), rest = pool.slice(real.length);       // the nearest stay, the rest is drawn at random
  while (real.length < a.opponents && rest.length) real.push(rest.splice(Math.floor(Math.random() * rest.length), 1)[0]);
  real.sort((x, y) => Math.abs(x.rating - myRating) - Math.abs(y.rating - myRating) || x.id - y.id);
  const myPower = (await tx.q('SELECT power FROM players WHERE id=$1', [pid]))[0].power;
  return real.map(r => {                                                                            // `mul`: what a fight with him pays now (same rule as the real fight)
    const fm = { bm: aw.bmMul(a, myPower, r.power), repeat: a.repeat[Math.min(r.n, a.repeat.length - 1)] };
    return { token: signToken(pid, r.id, now + 600000), name: r.name, level: r.level, power: r.power, rating: r.rating, bot: false, mul: Math.round(Math.min(1, aw.effMul(a, fm, myRating, r.rating)) * 100) / 100 };
  });
}
async function arena(tx, content, pid, token, now, revengeId) {
  await aw.tick(tx, content, now);
  const { grant, rollRange } = require('./grants'), ach = require('./achievements');
  const a = content.economy.arena;
  let opp, rv = null;
  if (revengeId) {                                                                                 // free revenge on whoever beat us in defence: once, for a day
    if (!/^[0-9a-f-]{36}$/i.test(String(revengeId))) throw new GameError('bad_id', 'Неверный реванш', 400);
    rv = (await tx.q('SELECT * FROM arena_log WHERE battle_id=$1 AND defender=$2 FOR UPDATE', [revengeId, pid]))[0];
    if (!rv || !rv.att_won || rv.revenge_used || Number(rv.ts) + a.revengeSec * 1000 < now) throw new GameError('no_revenge', 'Реванш недоступен', 409);
    opp = String(rv.attacker); token = 'rv:' + revengeId;
  } else opp = readToken(token, pid, now);
  const p = await players.lock(tx, pid);
  if (!p.hero_created) throw new GameError('no_hero', 'Сначала создайте героя', 409);
  if ((await tx.q('SELECT 1 FROM battles WHERE token=$1', [token])).length) throw new GameError('used', 'Этот бой уже сыгран', 409);
  if (!rv) await players.spendEnergy(tx, content, p, content.economy.energy.arena, now);
  const me = await loadCombatant(tx, content, pid);
  let foe, oppRating; const isBot = false;
  if (opp.startsWith('bot:')) throw new GameError('bad_token', 'Соперник недоступен', 400);
  {
    const oid = Number(opp), o = (await tx.q('SELECT rating, hero_created FROM players WHERE id=$1', [oid]))[0];
    if (!o || !o.hero_created || oid === pid) throw new GameError('bad_token', 'Соперник недоступен', 400);
    foe = await loadCombatant(tx, content, oid); oppRating = o.rating;
  }
  const seed = newSeed(), res = simulate(content, me, foe, seed), id = crypto.randomUUID(), snap = [snapOf(me), snapOf(foe)], win = res.winner === 0;
  const expct = 1 / (1 + Math.pow(10, (oppRating - p.rating) / 400));
  let delta = win ? Math.max(1, Math.round(a.k * (1 - expct))) : -Math.max(1, Math.round(a.k * expct));
  if (isBot && win) delta = Math.max(1, Math.round(delta / 2));                                  // bots: half cups
  const fm = rv ? { mul: 1 } : await aw.fightMul(tx, content, pid, opp, me.power, foe.power, now);        // BM of the opponent + repeat decay: farming one opponent pays less and less
  const mul = rv ? 1 : aw.effMul(a, fm, p.rating, oppRating);
  if (win) delta = mul > 0 ? Math.max(1, Math.round(Math.max(delta, a.winCups || 0) * Math.min(1, mul))) : 0;          // a win is worth at least `winCups` cups (before the farming cuts)
  const newRating = Math.max(0, p.rating + delta); delta = newRating - p.rating;
  await tx.q('UPDATE players SET rating=$1 WHERE id=$2', [newRating, pid]);
  await aw.noteFight(tx, pid, newRating, now);
  if (!isBot) { await tx.q('UPDATE players SET rating=GREATEST(0, rating-$1) WHERE id=$2', [delta, Number(opp)]); await aw.noteCups(tx, Number(opp), Math.max(0, oppRating - delta), now); }   // zero-sum: the defeated defender loses what the attacker won (and gains it when they hold)
  if (!isBot) await tx.q('INSERT INTO arena_log (battle_id, attacker, defender, att_won, att_delta, ts) VALUES ($1,$2,$3,$4,$5,$6)', [id, pid, Number(opp), win, delta, now]);
  if (rv) await tx.q('UPDATE arena_log SET revenge_used=true WHERE battle_id=$1', [revengeId]);
  await saveBattle(tx, content, { id, kind: 'arena', pid, opponent: opp, seed, snap, winner: res.winner, rounds: res.rounds, log: res.log, ratingDelta: delta, token, ts: now });
  const g = await grant(tx, content, pid, 'battle:' + id, { tokens: Math.round(rollRange(win ? a.winTokens : a.loseTokens) * mul) }, now);
  await tx.q('UPDATE battles SET rewards=$1 WHERE id=$2', [JSON.stringify(g.applied), id]);
  await ach.emit(tx, content, pid, 'battle', 1, now);
  await ach.emit(tx, content, pid, 'arena', 1, now);
  if (win && !isBot) await ach.emit(tx, content, pid, 'arena_win', 1, now);
  await ach.emit(tx, content, pid, 'rating', newRating, now);
  return { battle: publicBattle(id, 'arena', seed, res, snap), rewards: g.applied, rating: newRating, ratingDelta: delta };
}
async function history(tx, pid, limit = 30) {
  return (await tx.q(`SELECT id, kind, opponent, winner, rounds, rating_delta, rewards, snap, ts FROM battles WHERE player_id=$1 ORDER BY ts DESC LIMIT $2`, [pid, limit]))
    .map(r => ({ id: r.id, kind: r.kind, win: r.winner === 0, rounds: r.rounds, ratingDelta: r.rating_delta, rewards: r.rewards, opponent: r.snap[1].name, ts: Number(r.ts) }));
}
// the arena journal: our attacks and the attacks on us (with the free-revenge flag)
async function arenaLog(tx, content, pid, now, limit = 40) {
  const out = await tx.q(`SELECT id, winner, rating_delta, snap, ts FROM battles WHERE player_id=$1 AND kind='arena' ORDER BY ts DESC LIMIT $2`, [pid, limit]);
  const inc = await tx.q(`SELECT l.battle_id, l.att_won, l.att_delta, l.revenge_used, l.ts, b.snap FROM arena_log l JOIN battles b ON b.id=l.battle_id WHERE l.defender=$1 ORDER BY l.ts DESC LIMIT $2`, [pid, limit]);
  const ttl = content.economy.arena.revengeSec * 1000;
  const list = out.map(r => ({ id: r.id, dir: 'out', name: r.snap[1].name, win: r.winner === 0, delta: r.rating_delta, ts: Number(r.ts) }))
    .concat(inc.map(r => ({ id: r.battle_id, dir: 'in', name: r.snap[0].name, win: !r.att_won, delta: -r.att_delta, ts: Number(r.ts), revenge: r.att_won && !r.revenge_used && Number(r.ts) + ttl >= now, until: Number(r.ts) + ttl })));
  return list.sort((x, y) => y.ts - x.ts).slice(0, limit);
}
// one saved battle of the player, in the same shape the live battle was delivered in (seed + log + fighter snapshot with their gear at that time): enough to play it again
async function replay(tx, pid, id) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id || ''))) throw new GameError('bad_id', 'Неверный номер боя');
  let r = (await tx.q('SELECT * FROM battles WHERE id=$1 AND player_id=$2', [id, pid]))[0], incoming = false;
  if (!r && (await tx.q('SELECT 1 FROM arena_log WHERE battle_id=$1 AND defender=$2', [id, pid])).length) { r = (await tx.q('SELECT * FROM battles WHERE id=$1', [id]))[0]; incoming = true; }
  if (!r) throw new GameError('no_battle', 'Бой не найден', 404);
  const b = publicBattle(r.id, r.kind, r.seed, { winner: r.winner, rounds: r.rounds, log: r.log }, r.snap); if (r.kind === 'dungeon') b.floor = Number(String(r.opponent).slice(8));
  return { battle: b, rewards: incoming ? null : r.rewards, ratingDelta: incoming ? -r.rating_delta : r.rating_delta, incoming, ts: Number(r.ts) };
}
const aw = require('./arenaweek');
module.exports = { saveBattle, publicBattle, loadCombatant, refreshPower, pve, opponents, arena, arenaLog, history, replay };
