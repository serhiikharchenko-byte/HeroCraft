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
  for (const r of rows) { const v = content.visualFor(content.templates[r.template_id], hero.body, r.slot, r.look); if (v) out[r.slot] = v; if (r.colors) itemColors[r.slot] = r.colors; }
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
  return { id: boss.id, name: boss.name, lines: boss.lines || null, level: boss.level, cls: null, stats, power: power(content, stats), appearance: { v: 2, ...boss.appearance, colors: boss.appearance.colors || {} } };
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
const snapOf = c => ({ id: c.id, name: c.name, lines: c.lines || null, level: c.level, cls: c.cls, stats: c.stats, power: c.power, appearance: c.appearance });      // (dungeon snapshots add maxHp)
async function saveBattle(tx, content, row) {
  await tx.q(`INSERT INTO battles (id,kind,player_id,opponent,seed,snap,winner,rounds,log,rating_delta,token,content_ver,ts) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [row.id, row.kind, row.pid, String(row.opponent), row.seed, JSON.stringify(row.snap), row.winner, row.rounds, JSON.stringify(row.log), row.ratingDelta || 0, row.token || null, content.version, row.ts]);
}
const publicBattle = (id, kind, seed, res, snap) => ({ id, kind, seed, winner: res.winner, rounds: res.rounds, log: res.log, fighters: snap.map(s => ({ name: s.name, level: s.level, power: s.power, hp: s.stats.hp, maxHp: s.maxHp || s.stats.hp, stats: s.stats, cls: s.cls || null, lines: s.lines || null, appearance: s.appearance })) });

// ---------------------------------------------------------------- PvE
async function pve(tx, content, pid, bossId, now) {
  const { grant, rollBossDrop, rollRange } = require('./grants'), ach = require('./achievements');
  const boss = content.bossById[bossId]; if (!boss) throw new GameError('no_boss', 'Босс не найден', 404);
  const p = await players.lock(tx, pid);
  if (!p.hero_created) throw new GameError('no_hero', 'Сначала создайте героя', 409);
  const idx = content.bossOrder.indexOf(bossId);
  if (idx > 0) { const prev = await tx.q('SELECT wins FROM boss_progress WHERE player_id=$1 AND boss_id=$2', [pid, content.bossOrder[idx - 1]]); if (!prev.length || prev[0].wins < 1) throw new GameError('locked', 'Сначала победите предыдущего босса', 409); }
  await players.spendEnergy(tx, content, p, content.economy.energy.pve, now);
  const me = await loadCombatant(tx, content, pid), foe = bossCombatant(content, boss);
  const seed = newSeed(), res = simulate(content, me, foe, seed), id = crypto.randomUUID(), snap = [snapOf(me), snapOf(foe)];
  await saveBattle(tx, content, { id, kind: 'pve', pid, opponent: bossId, seed, snap, winner: res.winner, rounds: res.rounds, log: res.log, ts: now });
  let rewards = null;
  if (res.winner === 0) {
    const bundle = { exp: boss.rewards.exp, coins: rollRange(boss.rewards.coins), items: rollBossDrop(boss).map(d => ({ ...d, cls: p.cls })), perks: boss.rewards.perk && Math.random() < (boss.rewards.perkChance ?? 1) ? [boss.rewards.perk] : [] };
    const g = await grant(tx, content, pid, 'battle:' + id, bundle, now); rewards = g.applied;
    await tx.q(`INSERT INTO boss_progress (player_id,boss_id,wins) VALUES ($1,$2,1) ON CONFLICT (player_id,boss_id) DO UPDATE SET wins = boss_progress.wins + 1`, [pid, bossId]);
    await ach.emit(tx, content, pid, 'boss_win', 1, now);
    await refreshPower(tx, content, pid);
    await tx.q('UPDATE battles SET rewards=$1 WHERE id=$2', [JSON.stringify(rewards), id]);
  }
  await ach.emit(tx, content, pid, 'battle', 1, now);
  return { battle: publicBattle(id, 'pve', seed, res, snap), rewards };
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
  const a = content.economy.arena, me = await loadCombatant(tx, content, pid), w = Math.max(10, Math.round(me.power * a.window));
  const real = await tx.q(`SELECT id, COALESCE(nick,name) AS name, level, rating, power FROM players WHERE hero_created AND id<>$1 AND id>0 AND power BETWEEN $2 AND $3 ORDER BY abs(rating - $4) LIMIT $5`,
    [pid, me.power - w, me.power + w, (await tx.q('SELECT rating FROM players WHERE id=$1', [pid]))[0].rating, a.opponents]);
  const list = real.map(r => ({ token: signToken(pid, r.id, now + 600000), name: r.name, level: r.level, power: r.power, rating: r.rating, bot: false }));
  const myRating = (await tx.q('SELECT rating FROM players WHERE id=$1', [pid]))[0].rating;
  while (list.length < a.opponents) {
    const seed = newSeed(), bot = makeBot(content, seed, me), rating = Math.max(0, myRating + Math.round((mulberry32(seed + 7)() - .5) * 100));
    list.push({ token: signToken(pid, bot.id, now + 600000), name: bot.name, level: bot.level, power: bot.power, rating, bot: true });
  }
  return list;
}
async function arena(tx, content, pid, token, now) {
  const { grant, rollRange } = require('./grants'), ach = require('./achievements');
  const opp = readToken(token, pid, now), a = content.economy.arena;
  const p = await players.lock(tx, pid);
  if (!p.hero_created) throw new GameError('no_hero', 'Сначала создайте героя', 409);
  if ((await tx.q('SELECT 1 FROM battles WHERE token=$1', [token])).length) throw new GameError('used', 'Этот бой уже сыгран', 409);
  await players.spendEnergy(tx, content, p, content.economy.energy.arena, now);
  const me = await loadCombatant(tx, content, pid);
  let foe, oppRating, isBot = opp.startsWith('bot:');
  if (isBot) { const seed = Number(opp.slice(4)); foe = makeBot(content, seed, me); oppRating = Math.max(0, p.rating + Math.round((mulberry32(seed + 7)() - .5) * 100)); }
  else {
    const oid = Number(opp), o = (await tx.q('SELECT rating, hero_created FROM players WHERE id=$1', [oid]))[0];
    if (!o || !o.hero_created || oid === pid) throw new GameError('bad_token', 'Соперник недоступен', 400);
    foe = await loadCombatant(tx, content, oid); oppRating = o.rating;
  }
  const seed = newSeed(), res = simulate(content, me, foe, seed), id = crypto.randomUUID(), snap = [snapOf(me), snapOf(foe)], win = res.winner === 0;
  const expct = 1 / (1 + Math.pow(10, (oppRating - p.rating) / 400));
  let delta = win ? Math.max(1, Math.round(a.k * (1 - expct))) : -Math.max(1, Math.round(a.k * expct));
  if (isBot && win) delta = Math.max(1, Math.round(delta / 2));                                  // bots: half cups
  const newRating = Math.max(0, p.rating + delta); delta = newRating - p.rating;
  await tx.q('UPDATE players SET rating=$1 WHERE id=$2', [newRating, pid]);
  if (!isBot) await tx.q('UPDATE players SET rating=GREATEST(0, rating-$1) WHERE id=$2', [delta, Number(opp)]);   // zero-sum: the defeated defender loses what the attacker won (and gains it when they hold)
  await saveBattle(tx, content, { id, kind: 'arena', pid, opponent: opp, seed, snap, winner: res.winner, rounds: res.rounds, log: res.log, ratingDelta: delta, token, ts: now });
  const g = await grant(tx, content, pid, 'battle:' + id, { coins: rollRange(win ? a.winCoins : a.loseCoins), tokens: rollRange(win ? a.winTokens : a.loseTokens) }, now);
  await tx.q('UPDATE battles SET rewards=$1 WHERE id=$2', [JSON.stringify(g.applied), id]);
  await ach.emit(tx, content, pid, 'battle', 1, now);
  if (win && !isBot) await ach.emit(tx, content, pid, 'arena_win', 1, now);
  await ach.emit(tx, content, pid, 'rating', newRating, now);
  return { battle: publicBattle(id, 'arena', seed, res, snap), rewards: g.applied, rating: newRating, ratingDelta: delta };
}
async function history(tx, pid, limit = 30) {
  return (await tx.q(`SELECT id, kind, opponent, winner, rounds, rating_delta, rewards, snap, ts FROM battles WHERE player_id=$1 ORDER BY ts DESC LIMIT $2`, [pid, limit]))
    .map(r => ({ id: r.id, kind: r.kind, win: r.winner === 0, rounds: r.rounds, ratingDelta: r.rating_delta, rewards: r.rewards, opponent: r.snap[1].name, ts: Number(r.ts) }));
}
// one saved battle of the player, in the same shape the live battle was delivered in (seed + log + fighter snapshot with their gear at that time): enough to play it again
async function replay(tx, pid, id) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id || ''))) throw new GameError('bad_id', 'Неверный номер боя');
  const r = (await tx.q('SELECT * FROM battles WHERE id=$1 AND player_id=$2', [id, pid]))[0];
  if (!r) throw new GameError('no_battle', 'Бой не найден', 404);
  const b = publicBattle(r.id, r.kind, r.seed, { winner: r.winner, rounds: r.rounds, log: r.log }, r.snap); if (r.kind === 'dungeon') b.floor = Number(String(r.opponent).slice(8));
  return { battle: b, rewards: r.rewards, ratingDelta: r.rating_delta, ts: Number(r.ts) };
}
module.exports = { saveBattle, publicBattle, loadCombatant, refreshPower, pve, opponents, arena, history, replay };
