'use strict';
// Group events (content/coop.json): a leader opens a group, others join from the open list, the leader starts when every slot is filled.
// The run is simulated at once on the server: stage after stage the whole team fights a wave on the tactical engine (full health every stage);
// the first lost stage ends the run. Rewards go to every member (reward_grants, once), the report is kept for all of them.
const crypto = require('crypto');
const { GameError } = require('./errors');
const { power } = require('./stats');
const tbs = require('./tbs');
const ad = require('./tbsAdapter');
const DAY = 86400000, dayOf = now => Math.floor(now / DAY);
const ALLY_CELLS = [[1, 2], [1, 1], [1, 3], [0, 0], [0, 4], [0, 2], [2, 0], [2, 4]];

const evOf = (content, id) => { const e = content.coop.events.find(x => x.id === id); if (!e) throw new GameError('no_event', 'Такого события нет', 404); return e; };
async function attempts(tx, pid, ev, now) { const r = (await tx.q('SELECT n, last_ts FROM coop_attempt WHERE player_id=$1 AND event=$2 AND day=$3', [pid, ev.id, dayOf(now)]))[0], last = (await tx.q('SELECT max(last_ts) AS t FROM coop_attempt WHERE player_id=$1 AND event=$2', [pid, ev.id]))[0];
  const n = r ? r.n : 0, lastTs = Number((last && last.t) || 0), wait = ev.cooldownMin ? Math.max(0, lastTs + ev.cooldownMin * 60000 - now) : 0; return { used: n, left: Math.max(0, ev.perDay - n), wait }; }
async function nickOf(tx, ids) { const r = ids.length ? await tx.q('SELECT id, COALESCE(nick,name) AS nick, level, cls, power FROM players WHERE id = ANY($1::bigint[])', [ids]) : []; return Object.fromEntries(r.map(x => [Number(x.id), x])); }

async function members(tx, gid) { return (await tx.q('SELECT player_id, slot FROM coop_member WHERE group_id=$1 ORDER BY slot', [gid])).map(m => ({ pid: Number(m.player_id), slot: m.slot })); }
async function groupView(tx, content, g, pid) {
  const ms = await members(tx, g.id), nk = await nickOf(tx, ms.map(m => m.pid)), ev = evOf(content, g.event);
  return { id: g.id, event: g.event, status: g.status, leader: Number(g.leader), isLeader: Number(g.leader) === pid, size: ev.size,
    members: Array.from({ length: ev.size }, (_, i) => { const m = ms.find(x => x.slot === i); if (!m) return null; const p = nk[m.pid] || {}; return { pid: m.pid, nick: p.nick, level: p.level, cls: p.cls, power: Number(p.power || 0), leader: m.pid === Number(g.leader), me: m.pid === pid }; }),
    result: g.status === 'done' ? g.result : null };
}
const INVITE_TTL = 15 * 60000, OPEN_TTL = 30 * 60000;          // an invitation / an open group that nobody started is forgotten after this long (the list stays short and alive)
async function info(tx, content, pid, now) {
  const mine = (await tx.q('SELECT g.* FROM coop_member m JOIN coop_group g ON g.id=m.group_id WHERE m.player_id=$1', [pid]))[0] || null, p = (await tx.q('SELECT level FROM players WHERE id=$1', [pid]))[0] || { level: 1 };
  const events = []; for (const ev of content.coop.events) {
    const a = await attempts(tx, pid, ev, now), open = (await tx.q(`SELECT g.id, g.leader, (SELECT count(*)::int FROM coop_member m WHERE m.group_id=g.id) AS n FROM coop_group g WHERE g.event=$1 AND g.status='open' AND g.created > $2 ORDER BY g.created DESC LIMIT 20`, [ev.id, now - OPEN_TTL])).filter(x => x.n < ev.size), nk = await nickOf(tx, open.map(x => Number(x.leader)));
    const best = ev.survival ? Number(((await tx.q('SELECT best FROM coop_best WHERE player_id=$1 AND event=$2', [pid, ev.id]))[0] || {}).best || 0) : undefined;
    const openCount = Number(((await tx.q("SELECT count(*)::int AS n FROM coop_group g WHERE g.event=$1 AND g.status='open' AND g.created > $3 AND (SELECT count(*) FROM coop_member m WHERE m.group_id=g.id) < $2", [ev.id, ev.size, now - OPEN_TTL]))[0] || {}).n || 0);
    events.push({ openCount, best, survival: !!ev.survival, id: ev.id, name: ev.name, sub: ev.sub, size: ev.size, minLevel: ev.minLevel, perDay: ev.perDay, left: a.left, wait: a.wait, stages: ev.stages, loot: ev.loot ? ev.loot.map(l => ({ id: l.id, name: l.name, n: l.n, chance: l.chance })) : null, rules: ev.rules, locked: p.level < ev.minLevel,
      open: open.map(x => ({ id: x.id, leader: (nk[Number(x.leader)] || {}).nick, level: (nk[Number(x.leader)] || {}).level, n: x.n })) });
  }
  const invites = (await tx.q(`SELECT i.group_id, i.ts, g.event, g.leader, (SELECT count(*)::int FROM coop_member m WHERE m.group_id=g.id) AS n FROM coop_invite i JOIN coop_group g ON g.id=i.group_id AND g.status='open' WHERE i.player_id=$1 ORDER BY i.ts DESC LIMIT 10`, [pid]));
  const inv = await nickOf(tx, invites.map(x => Number(x.leader)));
  let candidates = null; if (mine && mine.status === 'open' && Number(mine.leader) === pid) candidates = await candidatesOf(tx, content, pid, mine);
  const left = Object.fromEntries(events.map(e => [e.id, e.left]));          // an invitation lights the tab only while it can still be used: fresh (INVITE_TTL), a free seat, an attempt left today and a high enough level
  return { now, invites: invites.filter(x => { const e = content.coop.events.find(y => y.id === x.event); return e && x.n < e.size && now - Number(x.ts) < INVITE_TTL && left[x.event] > 0 && p.level >= e.minLevel; }).map(x => ({ group: x.group_id, event: x.event, name: evOf(content, x.event).name, from: (inv[Number(x.leader)] || {}).nick, n: x.n, size: evOf(content, x.event).size })), candidates, events, soon: content.coop.soon, snow: await snowInfo(tx, content, pid, now), lair: content.coop.lair, mine: mine ? await groupView(tx, content, mine, pid) : null };
}

async function create(tx, content, pid, body, now) {
  const ev = evOf(content, body && body.event); const p = (await tx.q('SELECT level, hero_created FROM players WHERE id=$1 FOR UPDATE', [pid]))[0];
  if (!p || !p.hero_created) throw new GameError('no_hero', 'Сначала создайте героя', 409);
  if (p.level < ev.minLevel) throw new GameError('level', 'Нужен уровень ' + ev.minLevel, 409);
  if ((await tx.q('SELECT 1 FROM coop_member WHERE player_id=$1', [pid])).length) throw new GameError('in_group', 'Вы уже в группе', 409);
  const a = await attempts(tx, pid, ev, now); if (a.left <= 0) throw new GameError('no_attempts', 'Попытки на сегодня закончились', 409); if (a.wait > 0) throw new GameError('cooldown', 'Подождите перед следующим заходом', 409);
  const id = crypto.randomUUID(); await tx.q('INSERT INTO coop_group (id, event, leader, created) VALUES ($1,$2,$3,$4)', [id, ev.id, pid, now]); await tx.q('INSERT INTO coop_member (player_id, group_id, slot, joined) VALUES ($1,$2,0,$3)', [pid, id, now]);
}
async function join(tx, content, pid, body, now) {
  const g = (await tx.q('SELECT * FROM coop_group WHERE id=$1 FOR UPDATE', [String(body && body.group || '')]))[0]; if (!g || g.status !== 'open' || now - Number(g.created) > OPEN_TTL) throw new GameError('no_group', 'Группа не найдена', 404);
  const ev = evOf(content, g.event), p = (await tx.q('SELECT level, hero_created FROM players WHERE id=$1 FOR UPDATE', [pid]))[0];
  if (!p || !p.hero_created) throw new GameError('no_hero', 'Сначала создайте героя', 409); if (p.level < ev.minLevel) throw new GameError('level', 'Нужен уровень ' + ev.minLevel, 409);
  if ((await tx.q('SELECT 1 FROM coop_member WHERE player_id=$1', [pid])).length) throw new GameError('in_group', 'Вы уже в группе', 409);
  const a = await attempts(tx, pid, ev, now); if (a.left <= 0) throw new GameError('no_attempts', 'Попытки на сегодня закончились', 409); if (a.wait > 0) throw new GameError('cooldown', 'Подождите перед следующим заходом', 409);
  const used = (await members(tx, g.id)).map(m => m.slot), slot = Array.from({ length: ev.size }, (_, i) => i).find(i => !used.includes(i)); if (slot === undefined) throw new GameError('full', 'Группа уже заполнена', 409);
  await tx.q('INSERT INTO coop_member (player_id, group_id, slot, joined) VALUES ($1,$2,$3,$4)', [pid, g.id, slot, now]);
  await tx.q('DELETE FROM coop_invite WHERE player_id=$1', [pid]);
}
// ---- invitations: the leader of an open group may call friends (invited through his link / who invited him) and clanmates ----------------------------------------------------
async function candidatesOf(tx, content, pid, g) {
  const ev = evOf(content, g.event);
  const rows = await tx.q(`SELECT p.id, COALESCE(p.nick,p.name) AS nick, p.level, 'clan' AS src FROM clan_members a JOIN clan_members b ON b.clan_id=a.clan_id JOIN players p ON p.id=b.player_id WHERE a.player_id=$1 AND p.id<>$1
    UNION SELECT p.id, COALESCE(p.nick,p.name), p.level, 'friend' FROM players p WHERE p.hero_created AND (p.referrer=$1 OR p.id=(SELECT referrer FROM players WHERE id=$1))`, [pid]);
  const seen = new Set(), out = [], busy = new Set((await tx.q('SELECT player_id FROM coop_member')).map(r => Number(r.player_id))), invited = new Set((await tx.q('SELECT player_id FROM coop_invite WHERE group_id=$1', [g.id])).map(r => Number(r.player_id)));
  for (const r of rows) { const id = Number(r.id); if (seen.has(id) || id === pid) continue; seen.add(id); if (r.level < ev.minLevel || busy.has(id)) continue; out.push({ pid: id, nick: r.nick, level: r.level, src: r.src, invited: invited.has(id) }); }
  return out.sort((a, b) => (a.src === b.src ? 0 : a.src === 'clan' ? -1 : 1) || b.level - a.level).slice(0, 40);
}
async function invite(tx, content, pid, body, now) {
  const m = (await tx.q('SELECT * FROM coop_member WHERE player_id=$1', [pid]))[0], g = m && (await tx.q('SELECT * FROM coop_group WHERE id=$1 FOR UPDATE', [m.group_id]))[0];
  if (!g || g.status !== 'open' || Number(g.leader) !== pid) throw new GameError('not_leader', 'Звать в группу может её лидер', 403);
  const to = Number(body && body.to); if (!Number.isInteger(to)) throw new GameError('bad_player', 'Неверный игрок', 400);
  if (!(await candidatesOf(tx, content, pid, g)).some(c => c.pid === to)) throw new GameError('not_allowed', 'Позвать можно друзей и соклановцев нужного уровня, которые свободны', 409);
  await tx.q('INSERT INTO coop_invite (group_id, player_id, from_pid, ts) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [g.id, to, pid, now]);
}
async function decline(tx, content, pid, body) { await tx.q('DELETE FROM coop_invite WHERE player_id=$1 AND group_id=$2', [pid, String((body && body.group) || '')]); }

async function leave(tx, content, pid) {                                   // a member steps out; the leader disbands the open group; after a finished run it just closes the report
  const m = (await tx.q('SELECT * FROM coop_member WHERE player_id=$1', [pid]))[0]; if (!m) return;
  const g = (await tx.q('SELECT * FROM coop_group WHERE id=$1 FOR UPDATE', [m.group_id]))[0];
  if (g && g.status === 'open' && Number(g.leader) === pid) { await tx.q('DELETE FROM coop_member WHERE group_id=$1', [g.id]); await tx.q('DELETE FROM coop_invite WHERE group_id=$1', [g.id]); await tx.q('DELETE FROM coop_group WHERE id=$1', [g.id]); return; }
  await tx.q('DELETE FROM coop_member WHERE player_id=$1', [pid]);
  if (g && g.status === 'done' && !(await tx.q('SELECT 1 FROM coop_member WHERE group_id=$1', [g.id])).length) await tx.q('DELETE FROM coop_group WHERE id=$1', [g.id]);
}

// ---- the run ----------------------------------------------------------------------------------------------------------------------------------------------------
function wave(content, ev, team, stage, rng) {                             // the monsters are cut from the team's own average stats: the event stays fair for any gear; `stage` 1..N brings more of them and a little more strength
  const d = content.dungeon, c = ev.count, F = ev.foe, n = Math.min(c.max, Math.round(c.base + c.perStage * (stage - 1))), g = 1 + F.growth * (stage - 1), out = [];
  const avg = k => team.reduce((t, x) => t + (k === 'hp' ? (x.maxHp || x.stats.hp) : (x.stats[k] || 0)), 0) / team.length;
  for (let k = 0; k < n; k++) {
    const e = ev.boss ? { ...d.boss, name: ev.boss.name, mods: {} } : d.enemies[Math.floor(rng() * d.enemies.length)], st = {}, m = key => (e.mods || {})[key] || 1;
    st.hp = Math.max(1, Math.round(avg('hp') * F.hp * g * m('hp'))); st.attack = Math.max(1, Math.round(avg('attack') * F.attack * g * m('attack'))); st.defense = Math.max(0, Math.round(avg('defense') * F.defense * m('defense')));
    st.speed = Math.max(1, Math.round(avg('speed') * m('speed'))); st.crit = Math.round(Math.max(3, Math.min(30, avg('crit') * 0.8))); st.dodge = Math.round(Math.min(25, avg('dodge') * 0.5)); st.vamp = 0; st.critdmg = 0;
    out.push({ id: 'coop:' + stage + ':' + k, name: e.name, level: Math.round(team.reduce((t, x) => t + x.level, 0) / team.length), stats: st, power: power(content, st), cls: null, appearance: { v: 2, ...e.appearance, colors: e.appearance.colors || {} } });
  }
  return out;
}
function fightStage(content, team, foes, seed) {                           // the whole team on the left, the wave on the right; returns the full log for the replay
  const C = [...team.map(c => ({ ...c, ally: true })), ...foes], r = ad.simulate(content, C[0], C[1], seed, [], C.slice(2), null, team.length);
  const dealt = team.map((_, i) => r.log.reduce((t, e) => t + (e.t === 'hit' && e.a === i ? (e.dmg || 0) : 0), 0));
  return { win: r.winner === 0, rounds: r.rounds, dealt, hp: r.hp.slice(0, team.length), alive: team.map((_, i) => r.hp[i] > 0), log: r.log, C };
}
const snapOf = C => C.map(c => ({ id: c.id, name: c.name, lines: null, level: c.level, stageNo: null, cls: c.cls || null, stats: c.stats, maxHp: c.maxHp || c.stats.hp, power: c.power, appearance: c.appearance, ...(c.ally ? { ally: true } : {}) }));

// ---- epic boss loot: every entry rolls its own chance (independent); what dropped is then raffled one piece at a time among ALL members of the group, each with the same chance ----------------------
function dropLoot(ev, ids) {
  const per = Object.fromEntries(ids.map(id => [id, { cur: {}, tpl: [], list: {} }])), lines = [], pick = () => ids[crypto.randomInt(0, ids.length)];
  for (const e of ev.loot) {
    const dropped = e.chance >= 1 || crypto.randomInt(0, 1000000) < Math.round(e.chance * 1000000), wins = Object.fromEntries(ids.map(id => [id, 0]));
    if (dropped) for (let k = 0; k < e.n; k++) wins[pick()]++;                       // one raffle per unit: 100 pieces = 100 independent draws
    for (const id of ids) if (wins[id] > 0) { const P = per[id]; if (e.cur) P.cur[e.cur] = (P.cur[e.cur] || 0) + wins[id]; else for (let i = 0; i < wins[id]; i++) P.tpl.push(e.tpl); P.list[e.id] = { id: e.id, name: e.name, n: wins[id] }; }
    lines.push({ id: e.id, name: e.name, n: e.n, chance: e.chance, dropped, wins });
  }
  return { lines, per };
}
async function start(tx, content, pid, now) {
  const m = (await tx.q('SELECT * FROM coop_member WHERE player_id=$1', [pid]))[0]; if (!m) throw new GameError('no_group', 'Вы не в группе', 409);
  const g = (await tx.q('SELECT * FROM coop_group WHERE id=$1 FOR UPDATE', [m.group_id]))[0]; if (!g || g.status !== 'open') throw new GameError('no_group', 'Группа не найдена', 404);
  if (Number(g.leader) !== pid) throw new GameError('not_leader', 'Начать может только лидер группы', 403);
  const ev = evOf(content, g.event), ms = await members(tx, g.id); if (ms.length < ev.size) throw new GameError('not_full', 'Ждём остальных участников', 409);
  const combat = require('./combat'), grants = require('./grants'), team = [], ids = ms.map(x => x.pid);
  for (const id of ids) { await tx.q('SELECT id FROM players WHERE id=$1 FOR UPDATE', [id]); const a = await attempts(tx, id, ev, now); if (a.left <= 0) throw new GameError('no_attempts', 'У участника закончились попытки на сегодня', 409); if (a.wait > 0) throw new GameError('cooldown', 'У участника перезарядка события', 409); }
  for (const id of ids) team.push(await combat.loadCombatant(tx, content, id));
  for (const id of ids) await tx.q('INSERT INTO coop_attempt (player_id, event, day, n, last_ts) VALUES ($1,$2,$3,1,$4) ON CONFLICT (player_id, event, day) DO UPDATE SET n = coop_attempt.n + 1, last_ts = $4', [id, ev.id, dayOf(now), now]);
  const avg = team.reduce((t, c) => t + c.level, 0) / team.length, rr = content.dungeon.reward, seedRng = crypto.randomInt(1, 2 ** 31 - 1);
  let s = seedRng >>> 0; const rng = () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const stages = [], total = team.map(() => 0), cur = team.map(c => ({ ...c, stats: { ...c.stats }, maxHp: c.stats.hp })), saved = []; let cleared = 0;
  for (let st = 1; st <= ev.stages; st++) {
    const foes = wave(content, ev, cur, st, rng), r = fightStage(content, cur, foes, Math.floor(rng() * 2 ** 31) || 1), bid = crypto.randomUUID();
    await combat.saveBattle(tx, content, { id: bid, kind: 'coop', pid: Number(ms[0].pid), opponent: 'coop:' + g.id, seed: 0, snap: snapOf(r.C), winner: r.win ? 0 : 1, rounds: r.rounds, log: r.log, ts: now }); saved.push(bid);
    stages.push({ n: st, enemies: foes.length, enemy: foes[0].name, win: r.win, rounds: r.rounds, dealt: r.dealt, alive: r.alive.filter(Boolean).length, battle: bid }); r.dealt.forEach((x, i) => total[i] += x);
    if (!r.win) break; cleared++;
    if (ev.survival) cur.forEach((c, i) => { c.stats.hp = Math.min(c.maxHp, Math.round(r.hp[i] + c.maxHp * (ev.healPct || 0))); });          // survival: the health carries over to the next wave
  }
  for (const bid of saved) for (const id of ids) await tx.q('INSERT INTO coop_battle (battle_id, player_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [bid, id]);
  const full = !ev.survival && cleared === ev.stages, lvlK = Math.pow(rr.coinsGrowth, avg - 1), expK = Math.pow(rr.expGrowth, avg - 1), per = (rr.coins[0] + rr.coins[1]) / 2;
  const bundle = { coins: Math.round(cleared * per * lvlK * ev.reward.coins), exp: Math.round(cleared * rr.exp * expK * ev.reward.exp) }, items = [];
  if (full && ev.clearBonus) { const b = ev.clearBonus; bundle.coins += Math.round(per * lvlK * b.coins * ev.stages / 2); bundle.exp += Math.round(rr.exp * expK * b.exp * ev.stages / 2); if (b.gems) bundle.gems = b.gems; if (b.item && Math.random() < b.item.chance) items.push({ grade: b.item.grade }); }
  const loot = ev.loot && cleared === ev.stages ? dropLoot(ev, ids) : null, rewards = {}; for (const id of ids) {
    const L = loot ? loot.per[id] : null, gr = await grants.grant(tx, content, id, 'coop:' + g.id + ':' + id, { ...bundle, ...(L ? L.cur : {}), items: [...items, ...(L ? L.tpl.map(t => ({ templateId: t })) : [])] }, now);
    rewards[id] = { coins: bundle.coins, exp: bundle.exp, gems: bundle.gems || 0, items: gr.applied ? gr.applied.items.map(it => ({ name: it.name || (it.templateId || ''), grade: it.grade })) : [], loot: L ? Object.values(L.list) : [] };
  }
  let best = null; if (ev.survival) { best = (await tx.q('INSERT INTO coop_best (player_id, event, best) VALUES ($1,$2,$3) ON CONFLICT (player_id, event) DO UPDATE SET best = GREATEST(coop_best.best, $3) RETURNING best', [pid, ev.id, cleared]))[0].best; }
  const nk = await nickOf(tx, ids), result = { survival: !!ev.survival, best, win: full, cleared, stages: ev.stages, report: stages, rewards, loot: loot ? loot.lines : null, members: ids.map((id, i) => ({ pid: id, nick: (nk[id] || {}).nick, level: (nk[id] || {}).level, dealt: total[i] })), at: now };
  await tx.q('DELETE FROM coop_invite WHERE group_id=$1', [g.id]); await tx.q("UPDATE coop_group SET status='done', result=$2 WHERE id=$1", [g.id, JSON.stringify(result)]);
  return result;
}

// ---- Snowmen: a window every few hours, one 5-minute attempt per window; the score is how many snowmen the hero smashed ------------------------------------------------------
const snowWin = (S, now) => { const t = now / 1000 - S.offsetSec, pos = ((t % S.periodSec) + S.periodSec) % S.periodSec, start = now - pos * 1000, n = Math.floor((start / 1000 - S.offsetSec) / S.periodSec);
  return { n, on: pos < S.lenSec, start, endsAt: start + S.lenSec * 1000, nextAt: start + S.periodSec * 1000 }; };
const snowPay = (S, place) => { const r = S.top.find(x => place >= x.from && place <= x.to); return r ? r.gems : 0; };
async function snowTop(tx, win, limit = 10) { return (await tx.q('SELECT s.player_id, s.kills, COALESCE(p.nick,p.name) AS nick FROM snow_score s JOIN players p ON p.id=s.player_id WHERE s.win=$1 ORDER BY s.kills DESC, s.ts ASC LIMIT $2', [win, limit])); }
async function snowInfo(tx, content, pid, now) {
  const S = content.coop.snow, W = snowWin(S, now), last = W.on ? W.n - 1 : W.n;                              // `last`: the newest window that is already over
  const mine = (await tx.q('SELECT kills FROM snow_score WHERE win=$1 AND player_id=$2', [W.n, pid]))[0];
  const bonus = (await tx.q('SELECT win FROM snow_score WHERE win=$1 AND player_id=$2 AND NOT paid', [last, pid]))[0];            // the finished window's prize for a top place
  let paid = 0; if (bonus) { const top = await snowTop(tx, last, 10), place = top.findIndex(x => Number(x.player_id) === pid) + 1, gems = place ? snowPay(S, place) : 0;
    await tx.q('UPDATE snow_score SET paid=true WHERE win=$1 AND player_id=$2', [last, pid]); if (gems > 0) { const g = await require('./grants').grant(tx, content, pid, 'snowtop:' + last + ':' + pid, { gems }, now); if (!g.duplicate) paid = gems; } }
  const top = await snowTop(tx, W.n, 10);
  return { id: S.id, name: S.name, sub: S.sub, on: W.on, startsAt: W.start, endsAt: W.endsAt, nextAt: W.nextAt, seconds: S.seconds, max: S.max, rules: S.rules, prizes: S.top, kills: mine ? mine.kills : null, paid,
    top: top.map((t, i) => ({ place: i + 1, pid: Number(t.player_id), nick: t.nick, kills: t.kills })) };
}
async function snowPlay(tx, content, pid, now) {
  const S = content.coop.snow, W = snowWin(S, now); if (!W.on) throw new GameError('closed', 'Событие сейчас закрыто', 409);
  const p = (await tx.q('SELECT level, hero_created FROM players WHERE id=$1 FOR UPDATE', [pid]))[0]; if (!p || !p.hero_created) throw new GameError('no_hero', 'Сначала создайте героя', 409);
  if ((await tx.q('SELECT 1 FROM snow_score WHERE win=$1 AND player_id=$2', [W.n, pid])).length) throw new GameError('done', 'Попытка в этом окне уже использована', 409);
  const c = await require('./combat').loadCombatant(tx, content, pid), st = c.stats, cm = content.economy.battle.critMult || 1.5, rate = Math.max(0.6, Math.min(4, st.speed / 6));
  const dmg = Math.max(1, st.attack * (1 + (Math.min(100, st.crit) / 100) * (cm - 1 + (st.critdmg || 0) / 100))), per = Math.ceil(S.hp / dmg) / rate + S.moveSec, kills = Math.max(0, Math.min(S.max, Math.floor(S.seconds / per * (0.94 + Math.random() * 0.12))));
  await tx.q('INSERT INTO snow_score (win, player_id, kills, ts) VALUES ($1,$2,$3,$4)', [W.n, pid, kills, now]);
  const rr = content.dungeon.reward, lvlK = Math.pow(rr.coinsGrowth, c.level - 1), expK = Math.pow(rr.expGrowth, c.level - 1), per0 = (rr.coins[0] + rr.coins[1]) / 2;
  const bundle = { coins: Math.round(kills * per0 * lvlK * S.coinsPerKill), exp: Math.round(kills * rr.exp * expK * S.expPerKill) };
  if (bundle.coins > 0 || bundle.exp > 0) await require('./grants').grant(tx, content, pid, 'snow:' + W.n + ':' + pid, bundle, now);
  return { kills, rewards: bundle };
}
async function solo(tx, content, pid, body, now) { await create(tx, content, pid, body, now); return start(tx, content, pid, now); }

// ---- the open groups of all events in one searchable list (friends and clanmates first, then the fullest, then the newest); jewelers live in Dungeons and are not listed here ----------------------------------------
async function openGroups(tx, content, pid, q, now) {
  const evs = content.coop.events.filter(e => e.size > 1 && !/^jeweler/.test(e.id)), want = q && q.event ? String(q.event) : null, lim = Math.max(1, Math.min(30, parseInt(q && q.limit, 10) || 15)), off = Math.max(0, parseInt(q && q.offset, 10) || 0);
  const ids = evs.filter(e => !want || e.id === want).map(e => e.id); if (!ids.length) return { total: 0, items: [], events: evs.map(e => ({ id: e.id, name: e.name })) };
  const p = (await tx.q('SELECT level FROM players WHERE id=$1', [pid]))[0] || { level: 1 }, mine = (await tx.q('SELECT group_id FROM coop_member WHERE player_id=$1', [pid]))[0];
  const rows = await tx.q(`SELECT g.id, g.event, g.leader, g.created, (SELECT count(*)::int FROM coop_member m WHERE m.group_id=g.id) AS n FROM coop_group g WHERE g.status='open' AND g.created > $2 AND g.event = ANY($1::text[]) ORDER BY g.created DESC LIMIT 500`, [ids, now - OPEN_TTL]);
  const nk = await nickOf(tx, rows.map(r => Number(r.leader)));
  const rel = Object.fromEntries((await tx.q(`SELECT x.id, min(x.src) AS src FROM (SELECT b.player_id AS id, 'clan' AS src FROM clan_members a JOIN clan_members b ON b.clan_id=a.clan_id WHERE a.player_id=$1 UNION SELECT p.id, 'friend' FROM players p WHERE p.referrer=$1 OR p.id=(SELECT referrer FROM players WHERE id=$1)) x GROUP BY x.id`, [pid])).map(r => [Number(r.id), r.src]));
  const att = {}; for (const e of evs) att[e.id] = await attempts(tx, pid, e, now);
  const list = rows.filter(r => { const e = evs.find(x => x.id === r.event); return e && r.n < e.size && !(mine && mine.group_id === r.id) && Number(r.leader) !== pid; }).map(r => {
    const e = evs.find(x => x.id === r.event), a = att[e.id], who = nk[Number(r.leader)] || {}, src = rel[Number(r.leader)] || null;
    return { id: r.id, event: e.id, eventName: e.name, leader: who.nick, level: who.level, n: r.n, size: e.size, src, created: Number(r.created), can: p.level >= e.minLevel ? (a.left <= 0 ? 'no_attempts' : a.wait > 0 ? 'cooldown' : mine ? 'in_group' : null) : 'level', minLevel: e.minLevel };
  }).sort((x, y) => (y.src ? 1 : 0) - (x.src ? 1 : 0) || (!!x.can) - (!!y.can) || y.n - x.n || y.created - x.created);
  return { total: list.length, items: list.slice(off, off + lim), events: evs.map(e => ({ id: e.id, name: e.name })) };
}
module.exports = { openGroups, dropLoot, invite, decline, snowInfo, snowPlay, solo, info, create, join, leave, start, wave, fightStage, attempts };
