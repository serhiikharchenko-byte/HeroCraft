'use strict';
// Clan war for territory: an 8x15 hex grid, 30-day seasons. Every UTC day each clan may send ONE attack group (1-2 clanmates) at a cell next to its land / the camp
// and ONE defence group on each of its own cells; a player does a single action a day. At the end of the day every cell with attackers is resolved: the two
// strongest groups (by summed BM) fight, the winner owns the cell. The clan that controls bonus cells gives the bonuses to ALL its members.
const crypto = require('crypto');
const { GameError } = require('./errors');
const { credit, debit } = require('./economy');
const { mulberry32 } = require('./rng');
const DAY = 86400000, dayOf = now => Math.floor(now / DAY);
const cfg = c => c.economy.clanWar;

// ---- layout -------------------------------------------------------------------------------------------------------------------------------------------------
const campCells = c => cfg(c).camp.map(([x, y]) => y * cfg(c).w + x);
function layout(content, seed) {                                     // camp + 10 castles + 10 bonus cells at random, the rest is land
  const W = cfg(content), n = W.w * W.h, rng = mulberry32(seed >>> 0), camp = campCells(content), kinds = new Array(n).fill('land'), bonus = new Array(n).fill(null);
  for (const i of camp) kinds[i] = 'camp';
  const free = []; for (let i = 0; i < n; i++) if (kinds[i] === 'land') free.push(i);
  for (let i = free.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [free[i], free[j]] = [free[j], free[i]]; }
  for (let k = 0; k < W.castles; k++) kinds[free[k]] = 'castle';
  const pool = W.bonusPool.map(b => b.id); for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]]; }
  for (let k = 0; k < W.bonuses; k++) { kinds[free[W.castles + k]] = 'bonus'; bonus[free[W.castles + k]] = pool[k % pool.length]; }
  return { kinds, bonus };
}
const neighbours = (content, i) => { const W = cfg(content), c = i % W.w, r = Math.floor(i / W.w), odd = r % 2; const L = odd ? [[c + 1, r - 1], [c + 1, r], [c + 1, r + 1], [c, r + 1], [c - 1, r], [c, r - 1]] : [[c, r - 1], [c + 1, r], [c, r + 1], [c - 1, r + 1], [c - 1, r], [c - 1, r - 1]]; return L.filter(([x, y]) => x >= 0 && y >= 0 && x < W.w && y < W.h).map(([x, y]) => y * W.w + x); };  // hex grid, odd rows shifted right: 6 neighbours

// ---- clan look: colour and emblem come from the clan id (the same everywhere) --------------------------------------------------------------------------------
const look = (id, tag) => ({ id: Number(id), tag, hue: (Number(id) * 137) % 360, emblem: Number(id) % 8 });

// ---- season -------------------------------------------------------------------------------------------------------------------------------------------------
async function newSeason(tx, content, startDay) {
  const seed = crypto.randomInt(1, 2 ** 31 - 1), W = cfg(content), r = await tx.q('INSERT INTO cw_season (start_day, days, seed, done_day) VALUES ($1,$2,$3,$4) RETURNING id', [startDay, W.seasonDays, seed, startDay - 1]), id = Number(r[0].id);
  const L = layout(content, seed); for (let i = 0; i < L.kinds.length; i++) await tx.q('INSERT INTO cw_cell (season, idx, kind, bonus) VALUES ($1,$2,$3,$4)', [id, i, L.kinds[i], L.bonus[i]]);
  return id;
}
async function resolveCell(tx, content, S, day, idx, groups, now) {
  const cell = (await tx.q('SELECT * FROM cw_cell WHERE season=$1 AND idx=$2 FOR UPDATE', [S.id, idx]))[0], att = groups.filter(g => g.role === 'att');
  if (!att.length) return;
  const gs = []; for (const g of groups) {
    if (g.role === 'def' && Number(g.clan_id) !== Number(cell.owner)) continue;
    const rows = await tx.q('SELECT id, power FROM players WHERE id = ANY($1::bigint[])', [[g.p1, g.p2].filter(x => x != null)]);
    gs.push({ ...g, clan: Number(g.clan_id), power: rows.reduce((t, r) => t + Number(r.power || 0), 0) });
  }
  gs.sort((a, b) => b.power - a.power || a.clan - b.clan);
  const [A, B] = gs; let winner, battleId = null;
  if (!B) winner = A;
  else {
    const combat = require('./combat'), { simulate } = require('./battle'), mk = async g => {
      const ids = [g.p1, g.p2].filter(x => x != null), cs = []; for (const id of ids) cs.push(await combat.loadCombatant(tx, content, Number(id)));
      const c = { ...cs[0] }; if (cs.length > 1) { const s = { ...cs[0].stats }; for (const k of Object.keys(s)) s[k] = ['hp', 'attack', 'defense'].includes(k) ? s[k] + cs[1].stats[k] : Math.round((s[k] + cs[1].stats[k]) / 2 * 10) / 10; c.stats = s; }
      const tag = ((await tx.q('SELECT tag FROM clans WHERE id=$1', [g.clan_id]))[0] || {}).tag; c.name = (tag ? '[' + tag + '] ' : '') + cs.map(x => x.name).join(' + '); c.level = Math.max(...cs.map(x => x.level)); c.power = g.power;
      return c; };
    const seed = (crypto.randomInt(1, 2 ** 31 - 1)), fa = await mk(A), fb = await mk(B), r = simulate(content, fa, fb, seed);
    winner = r.winner === 0 ? A : B;
    battleId = crypto.randomUUID();                                      // the fight is kept so that both clans can watch it again
    const snap = [fa, fb].map(c => ({ id: c.id, name: c.name, lines: null, level: c.level, stageNo: null, cls: c.cls, stats: c.stats, power: c.power, appearance: c.appearance }));
    await combat.saveBattle(tx, content, { id: battleId, kind: 'clanwar', pid: Number(A.p1), opponent: 'cw:' + idx, seed, snap, winner: r.winner, rounds: r.rounds, log: r.log, ts: now });
  }
  const att0 = A.role === 'att' ? A : B || A, held = winner.role === 'def' || Number(cell.owner) === winner.clan;
  if (!held) {
    await tx.q('UPDATE cw_cell SET owner=$3, since=$4 WHERE season=$1 AND idx=$2', [S.id, idx, winner.clan, now]);
    if (cell.kind === 'castle' && cfg(content).castleReward.gems > 0 && (await tx.q('INSERT INTO cw_castle_paid (season, idx, clan_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING idx', [S.id, idx, winner.clan])).length) {
      await tx.q('INSERT INTO clan_treasury (clan_id, gems) VALUES ($1,$2) ON CONFLICT (clan_id) DO UPDATE SET gems = clan_treasury.gems + $2', [winner.clan, cfg(content).castleReward.gems]);
    }
  }
  await tx.q('INSERT INTO cw_log (season, day, idx, att, def, winner, held, powers, battle, clan_a, clan_b) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)', [S.id, day, idx, att.map(g => Number(g.clan_id))[0], cell.owner, winner.clan, held, JSON.stringify(gs.map(g => ({ clan: g.clan, role: g.role, power: g.power }))), battleId, A.clan, B ? B.clan : null]);
}
async function resolveDays(tx, content, S, upto, now) {              // resolve every finished day of the season up to `upto` (inclusive)
  for (let d = Number(S.done_day) + 1; d <= upto; d++) {
    const rows = await tx.q('SELECT * FROM cw_group WHERE season=$1 AND day=$2 ORDER BY idx, id', [S.id, d]), by = new Map();
    for (const g of rows) { if (!by.has(g.idx)) by.set(g.idx, []); by.get(g.idx).push(g); }
    for (const [idx, gl] of by) await resolveCell(tx, content, S, d, idx, gl, (d + 1) * DAY);
    await tx.q('UPDATE cw_season SET done_day=$2 WHERE id=$1', [S.id, d]); S.done_day = d;
  }
}
async function settle(tx, content, S) {
  await tx.q('UPDATE cw_season SET settled=true WHERE id=$1', [S.id]);
  const rank = await tx.q('SELECT owner, count(*)::int AS n FROM cw_cell WHERE season=$1 AND owner IS NOT NULL GROUP BY owner ORDER BY n DESC, min(since) ASC', [S.id]);
  let place = 0; for (const r of rank) {
    place++; const pay = (cfg(content).seasonRewards.find(x => place >= x.from && place <= x.to) || { gems: 0 }).gems;
    await tx.q('INSERT INTO cw_result (season, clan_id, place, cells, paid) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING', [S.id, r.owner, place, r.n, pay]);
    if (pay > 0 && (await tx.q('SELECT 1 FROM clans WHERE id=$1', [r.owner])).length) await tx.q('INSERT INTO clan_treasury (clan_id, gems) VALUES ($1,$2) ON CONFLICT (clan_id) DO UPDATE SET gems = clan_treasury.gems + $2', [r.owner, pay]);
  }
}
async function tick(tx, content, now) {                                   // lazy: runs on every call; creates the first season, resolves finished days, rolls to the next season
  const today = dayOf(now);
  for (let guard = 0; guard < 5; guard++) {
    let S = (await tx.q('SELECT * FROM cw_season WHERE NOT settled ORDER BY id DESC LIMIT 1 FOR UPDATE'))[0];
    if (!S) { const id = await newSeason(tx, content, today); S = (await tx.q('SELECT * FROM cw_season WHERE id=$1', [id]))[0]; }
    S.start_day = Number(S.start_day); S.done_day = Number(S.done_day); S.id = Number(S.id);
    const last = S.start_day + S.days - 1;
    await resolveDays(tx, content, S, Math.min(today - 1, last), now);
    if (today > last) { await settle(tx, content, S); await newSeason(tx, content, last + 1 > today ? today : last + 1); continue; }
    return { ...S, last };
  }
  throw new GameError('season', 'Сезон недоступен', 500);
}

// ---- bonuses for the player's stats ---------------------------------------------------------------------------------------------------------------------------
async function modsOf(tx, content, pid) {
  const rows = await tx.q(`SELECT c.bonus FROM clan_members m JOIN cw_cell c ON c.owner=m.clan_id JOIN cw_season s ON s.id=c.season AND NOT s.settled WHERE m.player_id=$1 AND c.kind='bonus'`, [pid]);
  const out = {}, by = Object.fromEntries(cfg(content).bonusPool.map(b => [b.id, b]));
  for (const r of rows) { const b = by[r.bonus]; if (!b) continue; for (const [k, m] of Object.entries(b.mods)) { const o = out[k] || (out[k] = { add: 0, mul: 0 }); o.add += m.add || 0; o.mul += m.mul || 0; } }
  return out;
}

// ---- views ----------------------------------------------------------------------------------------------------------------------------------------------------
async function myClan(tx, pid) { return (await tx.q('SELECT m.clan_id, m.role, c.tag, c.name FROM clan_members m JOIN clans c ON c.id=m.clan_id WHERE m.player_id=$1', [pid]))[0] || null; }
async function nicks(tx, ids) { const r = ids.length ? await tx.q('SELECT id, COALESCE(nick,name) AS nick, power FROM players WHERE id = ANY($1::bigint[])', [ids]) : []; return Object.fromEntries(r.map(x => [Number(x.id), x])); }
async function info(tx, content, pid, now) {
  const S = await tick(tx, content, now), W = cfg(content), today = dayOf(now), mc = await myClan(tx, pid);
  const cells = await tx.q(`SELECT c.idx, c.kind, c.bonus, c.owner, cl.tag FROM cw_cell c LEFT JOIN clans cl ON cl.id=c.owner WHERE c.season=$1 ORDER BY c.idx`, [S.id]);
  const bonusBy = Object.fromEntries(W.bonusPool.map(b => [b.id, b]));
  const out = { season: { id: S.id, day: today - S.start_day + 1, days: S.days, endsAt: (S.last + 1) * DAY, nextResolve: (today + 1) * DAY }, w: W.w, h: W.h,
    cells: cells.map(c => ({ i: c.idx, kind: c.kind, bonus: c.bonus ? { id: c.bonus, name: bonusBy[c.bonus].name, mods: bonusBy[c.bonus].mods } : null, owner: c.owner ? look(c.owner, c.tag) : null })),
    ranking: [], me: null };
  const rk = await tx.q(`SELECT c.owner, cl.tag, cl.name, count(*)::int AS n FROM cw_cell c JOIN clans cl ON cl.id=c.owner WHERE c.season=$1 AND c.owner IS NOT NULL GROUP BY c.owner, cl.tag, cl.name ORDER BY n DESC, min(c.since) ASC LIMIT 20`, [S.id]);
  out.ranking = rk.map((r, i) => ({ place: i + 1, ...look(r.owner, r.tag), name: r.name, cells: r.n }));
  if (mc) {
    const gs = await tx.q('SELECT * FROM cw_group WHERE season=$1 AND day=$2 AND clan_id=$3', [S.id, today, mc.clan_id]), nk = await nicks(tx, gs.flatMap(g => [g.p1, g.p2]).filter(x => x != null).map(Number));
    const mine = gs.find(g => Number(g.p1) === pid || Number(g.p2) === pid);
    const apps = {}; for (const g of gs) if (g.role === 'def') for (const x of [g.p1, g.p2]) if (x != null && !apps[Number(x)]) apps[Number(x)] = (await require('./combat').loadCombatant(tx, content, Number(x))).appearance;      // defenders stand on their cell on the map
    out.me = { clan: look(mc.clan_id, mc.tag), busy: mine ? { idx: mine.idx, role: mine.role } : null, groups: gs.map(g => ({ idx: g.idx, role: g.role, players: [g.p1, g.p2].filter(x => x != null).map(x => ({ pid: Number(x), nick: (nk[Number(x)] || {}).nick, power: Number((nk[Number(x)] || {}).power || 0), app: apps[Number(x)] || undefined })), own: Number(g.p1) === pid || Number(g.p2) === pid })),
      bonuses: await modsOf(tx, content, pid) };
    const free = await tx.q(`SELECT m.player_id, COALESCE(p.nick,p.name) AS nick, p.power FROM clan_members m JOIN players p ON p.id=m.player_id WHERE m.clan_id=$1 AND m.player_id<>$2 AND NOT EXISTS (SELECT 1 FROM cw_group g WHERE g.season=$3 AND g.day=$4 AND (g.p1=m.player_id OR g.p2=m.player_id)) ORDER BY p.power DESC`, [mc.clan_id, pid, S.id, today]);
    out.me.partners = free.map(x => ({ pid: Number(x.player_id), nick: x.nick, power: Number(x.power) }));
  }
  if (mc) {
    const lg = await tx.q(`SELECT l.day, l.idx, l.held, l.powers, l.battle, l.att, l.def, l.winner, ca.tag AS att_tag, cd.tag AS def_tag, cw.tag AS win_tag FROM cw_log l LEFT JOIN clans ca ON ca.id=l.att LEFT JOIN clans cd ON cd.id=l.def LEFT JOIN clans cw ON cw.id=l.winner
      WHERE l.season=$1 AND (l.att=$2 OR l.def=$2 OR l.winner=$2 OR l.clan_a=$2 OR l.clan_b=$2) ORDER BY l.id DESC LIMIT 10`, [S.id, mc.clan_id]);
    out.log = lg.map(l => ({ day: Number(l.day), cell: l.idx, held: l.held, att: l.att_tag, def: l.def_tag, winner: l.win_tag, mine: Number(l.winner) === Number(mc.clan_id), powers: l.powers, battle: l.battle || null }));
  }
  const last = await tx.q('SELECT r.place, r.cells, r.paid, r.clan_id, c.tag FROM cw_result r LEFT JOIN clans c ON c.id=r.clan_id WHERE r.season=(SELECT max(id) FROM cw_season WHERE settled) ORDER BY r.place LIMIT 3');
  out.last = last.map(r => ({ place: r.place, cells: r.cells, paid: Number(r.paid), tag: r.tag }));
  return out;
}

// ---- actions --------------------------------------------------------------------------------------------------------------------------------------------------
async function setGroup(tx, content, pid, body, now) {
  const S = await tick(tx, content, now), W = cfg(content), today = dayOf(now), idx = Number(body && body.cell), role = body && body.role, partner = body && body.partner != null ? Number(body.partner) : null;
  if (!Number.isInteger(idx) || idx < 0 || idx >= W.w * W.h) throw new GameError('bad_cell', 'Нет такой клетки', 400);
  if (role !== 'att' && role !== 'def') throw new GameError('bad_role', 'Неверная роль', 400);
  const mc = await myClan(tx, pid); if (!mc) throw new GameError('no_clan', 'Вы не состоите в клане', 409);
  await tx.q('SELECT id FROM clans WHERE id=$1 FOR UPDATE', [mc.clan_id]);                                   // one clan at a time: no double booking
  if (partner != null && (partner === pid || !Number.isInteger(partner))) throw new GameError('bad_partner', 'Неверный напарник', 400);
  if (partner != null && !(await tx.q('SELECT 1 FROM clan_members WHERE player_id=$1 AND clan_id=$2', [partner, mc.clan_id])).length) throw new GameError('bad_partner', 'Напарник должен быть из вашего клана', 409);
  const busy = async id => (await tx.q('SELECT 1 FROM cw_group WHERE season=$1 AND day=$2 AND (p1=$3 OR p2=$3)', [S.id, today, id])).length > 0;
  if (await busy(pid)) throw new GameError('busy', 'Сегодня вы уже участвуете в бою', 409);
  if (partner != null && await busy(partner)) throw new GameError('busy', 'Напарник уже занят сегодня', 409);
  const cell = (await tx.q('SELECT * FROM cw_cell WHERE season=$1 AND idx=$2', [S.id, idx]))[0];
  if (cell.kind === 'camp') throw new GameError('camp', 'Лагерь нельзя атаковать', 409);
  if (role === 'def') { if (Number(cell.owner) !== Number(mc.clan_id)) throw new GameError('not_yours', 'Защищать можно только свою клетку', 409); }
  else {
    if (Number(cell.owner) === Number(mc.clan_id)) throw new GameError('own_cell', 'Это ваша клетка', 409);
    const near = neighbours(content, idx), camp = campCells(content);
    const mine = (await tx.q('SELECT idx FROM cw_cell WHERE season=$1 AND owner=$2 AND idx = ANY($3::int[])', [S.id, mc.clan_id, near])).length > 0;
    if (!(mine || near.some(n => camp.includes(n)))) throw new GameError('far', 'Атаковать можно клетки рядом со своей территорией или лагерем', 409);
  }
  if ((await tx.q('SELECT 1 FROM cw_group WHERE season=$1 AND day=$2 AND idx=$3 AND clan_id=$4 AND role=$5', [S.id, today, idx, mc.clan_id, role])).length) throw new GameError('taken', role === 'att' ? 'Атакующий уже назначен' : 'Защитник уже назначен', 409);
  await tx.q('INSERT INTO cw_group (season, day, idx, clan_id, role, p1, p2) VALUES ($1,$2,$3,$4,$5,$6,$7)', [S.id, today, idx, mc.clan_id, role, pid, partner]);
}
async function cancelGroup(tx, content, pid, body, now) {
  const S = await tick(tx, content, now), today = dayOf(now), mc = await myClan(tx, pid); if (!mc) throw new GameError('no_clan', 'Вы не состоите в клане', 409);
  const r = await tx.q('DELETE FROM cw_group WHERE season=$1 AND day=$2 AND idx=$3 AND clan_id=$4 AND role=$5 AND (p1=$6 OR p2=$6 OR $7) RETURNING id', [S.id, today, Number(body && body.cell), mc.clan_id, body && body.role, pid, mc.role === 'owner']);
  if (!r.length) throw new GameError('no_group', 'Группа не найдена', 404);
}
async function cellInfo(tx, content, pid, idx, now) {
  const S = await tick(tx, content, now), W = cfg(content), today = dayOf(now); idx = Number(idx);
  const c = (await tx.q('SELECT c.*, cl.tag, cl.name FROM cw_cell c LEFT JOIN clans cl ON cl.id=c.owner WHERE c.season=$1 AND c.idx=$2', [S.id, idx]))[0]; if (!c) throw new GameError('bad_cell', 'Нет такой клетки', 400);
  const b = c.bonus ? W.bonusPool.find(x => x.id === c.bonus) : null, mc = await myClan(tx, pid), out = { i: idx, kind: c.kind, bonus: b ? { id: b.id, name: b.name, mods: b.mods } : null, owner: c.owner ? { ...look(c.owner, c.tag), name: c.name } : null, since: c.since ? Number(c.since) : null, castleReward: c.kind === 'castle' ? W.castleReward : null };
  const ll = (await tx.q('SELECT l.day, l.held, l.powers, l.battle, l.clan_a, l.clan_b, ca.tag AS att_tag, cw.tag AS win_tag FROM cw_log l LEFT JOIN clans ca ON ca.id=l.att LEFT JOIN clans cw ON cw.id=l.winner WHERE l.season=$1 AND l.idx=$2 ORDER BY l.id DESC LIMIT 1', [S.id, idx]))[0];
  if (ll) out.lastFight = { day: Number(ll.day), held: ll.held, att: ll.att_tag, winner: ll.win_tag };
  if (ll && ll.battle && mc && [ll.clan_a, ll.clan_b].some(x => x != null && Number(x) === Number(mc.clan_id))) out.lastFight.battle = ll.battle;
  out.resolveAt = (today + 1) * DAY;
  if (mc && c.kind !== 'camp') {
    const gs = await tx.q('SELECT * FROM cw_group WHERE season=$1 AND day=$2 AND idx=$3 AND clan_id=$4', [S.id, today, idx, mc.clan_id]), nk = await nicks(tx, gs.flatMap(g => [g.p1, g.p2]).filter(x => x != null).map(Number));
    const near = neighbours(content, idx), campOk = near.some(n => campCells(content).includes(n)), mineNear = (await tx.q('SELECT 1 FROM cw_cell WHERE season=$1 AND owner=$2 AND idx = ANY($3::int[])', [S.id, mc.clan_id, near])).length > 0;
    const side = role => { const g = gs.find(x => x.role === role); return g ? { assigned: true, power: [g.p1, g.p2].filter(x => x != null).reduce((t, x) => t + Number((nk[Number(x)] || {}).power || 0), 0), players: [g.p1, g.p2].filter(x => x != null).map(x => ({ pid: Number(x), nick: (nk[Number(x)] || {}).nick, power: Number((nk[Number(x)] || {}).power || 0) })) } : { assigned: false }; };
    out.mine = { owned: Number(c.owner) === Number(mc.clan_id), canAttack: Number(c.owner) !== Number(mc.clan_id) && (mineNear || campOk), att: side('att'), def: side('def') };
  }
  return out;
}

// ---- treasury ------------------------------------------------------------------------------------------------------------------------------------------------
const maxMembers = async (tx, content, clanId) => { const t = (await tx.q('SELECT extra_seats FROM clan_treasury WHERE clan_id=$1', [clanId]))[0]; return Math.min(content.economy.clan.maxMembers, content.economy.clan.baseMembers + (t ? t.extra_seats : 0)); };
const seatPrice = (content, bought) => { const P = content.economy.clan.seatPrices; return bought < P.length ? P[bought] : null; };
async function treasury(tx, content, clanId) {
  const t = (await tx.q('SELECT gems, extra_seats FROM clan_treasury WHERE clan_id=$1', [clanId]))[0] || { gems: 0, extra_seats: 0 };
  const per = await tx.q('SELECT player_id, sum(gems)::bigint AS g FROM clan_contrib WHERE clan_id=$1 GROUP BY player_id', [clanId]);
  const hist = await tx.q('SELECT c.player_id, COALESCE(p.nick,p.name) AS nick, c.gems, c.ts FROM clan_contrib c LEFT JOIN players p ON p.id=c.player_id WHERE c.clan_id=$1 ORDER BY c.ts DESC, c.id DESC LIMIT 30', [clanId]);
  const total = per.reduce((s, r) => s + Number(r.g), 0), max = await maxMembers(tx, content, clanId);
  return { gems: Number(t.gems), total, seats: { max, bought: t.extra_seats, base: content.economy.clan.baseMembers, cap: content.economy.clan.maxMembers, next: max >= content.economy.clan.maxMembers ? null : seatPrice(content, t.extra_seats) },
    byPlayer: Object.fromEntries(per.map(r => [Number(r.player_id), Number(r.g)])), history: hist.map(h => ({ pid: Number(h.player_id), nick: h.nick, gems: Number(h.gems), ts: Number(h.ts) })) };
}
async function donate(tx, content, pid, gems, now) {
  gems = Math.floor(Number(gems)); if (!(gems > 0) || gems > 1e9) throw new GameError('bad_amount', 'Введите количество Gem', 400);
  const mc = await myClan(tx, pid); if (!mc) throw new GameError('no_clan', 'Вы не состоите в клане', 409);
  const id = crypto.randomUUID();
  await debit(tx, pid, 'gems', gems, 'clan_donate', 'clan', id, now);
  await tx.q('INSERT INTO clan_treasury (clan_id, gems) VALUES ($1,$2) ON CONFLICT (clan_id) DO UPDATE SET gems = clan_treasury.gems + $2', [mc.clan_id, gems]);
  await tx.q('INSERT INTO clan_contrib (clan_id, player_id, gems, ts) VALUES ($1,$2,$3,$4)', [mc.clan_id, pid, gems, now]);
}
async function buySeat(tx, content, pid) {
  const mc = await myClan(tx, pid); if (!mc) throw new GameError('no_clan', 'Вы не состоите в клане', 409); if (mc.role !== 'owner') throw new GameError('not_owner', 'Места покупает лидер клана', 403);
  await tx.q('INSERT INTO clan_treasury (clan_id) VALUES ($1) ON CONFLICT DO NOTHING', [mc.clan_id]);
  const t = (await tx.q('SELECT * FROM clan_treasury WHERE clan_id=$1 FOR UPDATE', [mc.clan_id]))[0], max = await maxMembers(tx, content, mc.clan_id), price = seatPrice(content, t.extra_seats);
  if (max >= content.economy.clan.maxMembers || price == null) throw new GameError('max_seats', 'Больше мест купить нельзя', 409);
  if (Number(t.gems) < price) throw new GameError('treasury', 'В казне не хватает Gem', 402);
  await tx.q('UPDATE clan_treasury SET gems = gems - $2, extra_seats = extra_seats + 1 WHERE clan_id=$1', [mc.clan_id, price]);
}
const canWatch = async (tx, pid, battleId) => (await tx.q('SELECT 1 FROM cw_log l JOIN clan_members m ON m.player_id=$1 AND (m.clan_id=l.clan_a OR m.clan_id=l.clan_b) WHERE l.battle=$2', [pid, battleId])).length > 0;
const sideOf = async (tx, pid, battleId) => { const r = (await tx.q('SELECT l.clan_b, m.clan_id FROM cw_log l JOIN clan_members m ON m.player_id=$1 WHERE l.battle=$2', [pid, battleId]))[0]; return !!r && r.clan_b != null && Number(r.clan_b) === Number(r.clan_id); };
module.exports = { canWatch, sideOf, tick, info, cellInfo, setGroup, cancelGroup, modsOf, layout, neighbours, campCells, treasury, donate, buySeat, maxMembers, dayOf, look };
