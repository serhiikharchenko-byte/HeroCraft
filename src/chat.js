'use strict';
// Chat rooms. The server is authoritative: only players with a created hero can write, text is cleaned and checked (no links / @mentions / obscenity)
// and every player is rate limited. Rooms: global, trade (a message may carry one of the player's items and an asking price), clan (members only)
// direct messages between two players and the announcement board: a post there costs one Horn (bought for GRAM) and stays pinned for a day.
const { GameError } = require('./errors');
const nick = require('./nick');
const items = require('./items');

const CFG = { maxLen: 200, cooldownMs: 2000, perMinute: 15, repeatMs: 30000, keep: 500, first: 50, page: 100 };
const LINK = /(https?:|www\.|t\.me|\b[a-z0-9-]+\.(com|ru|net|org|io|me|ua|by|kz|su|xyz|gg|tv)\b)/i;
const ROOMS = ['global', 'trade', 'clan', 'dm', 'ads'];

function clean(raw, allowEmpty) {
  if (typeof raw !== 'string') { if (allowEmpty) return ''; throw new GameError('bad_text', 'Пустое сообщение'); }
  const t = raw.normalize('NFC').replace(/[\u0000-\u001f\u007f​-‏‪-‮⁠﻿]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t) { if (allowEmpty) return ''; throw new GameError('bad_text', 'Пустое сообщение'); }
  if (t.length > CFG.maxLen) throw new GameError('too_long', 'Слишком длинное сообщение (до ' + CFG.maxLen + ' символов)');
  if (LINK.test(t)) throw new GameError('bad_text', 'Ссылки в чате запрещены');
  if (nick.profane(t)) throw new GameError('bad_text', 'Сообщение содержит недопустимые слова');
  return t;
}
const rowOut = r => ({ id: Number(r.id), pid: Number(r.player_id), nick: r.nick, level: r.level, text: r.text, ts: Number(r.ts), channel: r.channel || 'global',
  reply: r.reply_to == null ? null : { id: Number(r.reply_to), pid: r.reply_pid == null ? null : Number(r.reply_pid), nick: r.reply_nick || '', text: r.reply_text || '' },
  mentions: Array.isArray(r.mentions) ? r.mentions : (typeof r.mentions === 'string' ? JSON.parse(r.mentions) : []),
  ad: !!r.ad, tg: r.tg || null, to: r.to_pid == null ? null : Number(r.to_pid), item: r.item || null, price: r.price == null ? null : Number(r.price), listingId: r.listing_id == null ? null : Number(r.listing_id), sale: r.sale || null });
// a trade offer is also a market lot: tell the reader whether it is still for sale
async function withSale(tx, rows) {
  const pids = [...new Set(rows.map(r => Number(r.player_id)))];
  if (pids.length) { const t = await tx.q('SELECT id, tg_username FROM players WHERE id = ANY($1::bigint[])', [pids]), m = new Map(t.map(x => [Number(x.id), x.tg_username])); rows = rows.map(r => ({ ...r, tg: m.get(Number(r.player_id)) || null })); }
  const ids = [...new Set(rows.filter(r => r.listing_id != null).map(r => Number(r.listing_id)))]; if (!ids.length) return rows;
  const st = await tx.q('SELECT id, status FROM market_listings WHERE id = ANY($1::bigint[])', [ids]), m = new Map(st.map(x => [Number(x.id), x.status]));
  return rows.map(r => r.listing_id == null ? r : { ...r, sale: m.get(Number(r.listing_id)) || 'cancelled' });
}

// @nick -> players: every "@" must name a real hero (longest nick that fits, case / look-alike folded), at most 3 per message, no self-mentions
const ALNUM = /[A-Za-zА-Яа-яЁёІіЇїЄєҐґ0-9]/;
async function mentionsOf(tx, text, pid) {
  const out = [];
  for (const m of text.matchAll(/@/g)) {
    const rest = text.slice(m.index + 1, m.index + 18); let hit = null;
    const cand = []; for (let n = Math.min(16, rest.length); n >= 3; n--) { const w = rest.slice(0, n); if (/[ _-]$/.test(w) || (rest[n] && ALNUM.test(rest[n]))) continue; cand.push([n, nick.key(w)]); }
    if (cand.length) { const rows = await tx.q('SELECT id, nick, nick_key FROM players WHERE nick_key = ANY($1::text[]) AND hero_created', [cand.map(c => c[1])]); for (const [, k] of cand) { const r = rows.find(x => x.nick_key === k); if (r) { hit = r; break; } } }
    if (!hit) throw new GameError('bad_text', 'Игрок после @ не найден');
    if (Number(hit.id) !== pid && !out.some(o => o.pid === Number(hit.id))) out.push({ pid: Number(hit.id), nick: hit.nick });
    if (out.length > 3) throw new GameError('bad_text', 'Можно упомянуть не больше 3 игроков');
  }
  return out;
}
const myClan = async (tx, pid) => { const r = await tx.q('SELECT c.id, c.name, c.tag FROM clan_members m JOIN clans c ON c.id=m.clan_id WHERE m.player_id=$1', [pid]); return r[0] || null; };
function dmClause(pid, other) { return { sql: `channel='dm' AND ((player_id=$1 AND to_pid=$2) OR (player_id=$2 AND to_pid=$1))`, par: [pid, other] }; }

// GET: the room's latest messages (or the ones after `afterId`)
async function list(tx, content, pid, q = {}) {
  const room = ROOMS.includes(q.channel) ? q.channel : 'global', after = Number.isInteger(q.after) && q.after > 0 ? q.after : 0;
  let where, par;
  if (room === 'ads') return adsView(tx, content, pid);
  if (room === 'clan') { const c = await myClan(tx, pid); if (!c) return { messages: [], me: pid, clan: null }; where = `channel='clan' AND scope=$1`; par = [Number(c.id)]; }
  else if (room === 'dm') { const o = parseInt(q.with, 10); if (!Number.isInteger(o)) throw new GameError('bad_request', 'Не указан собеседник'); ({ sql: where, par } = dmClause(pid, o)); }
  else { where = `channel=$1`; par = [room]; }
  const n = par.length;
  const rows = after
    ? await tx.q(`SELECT * FROM chat_messages WHERE ${where} AND id>$${n + 1} ORDER BY id ASC LIMIT $${n + 2}`, [...par, after, CFG.page])
    : (await tx.q(`SELECT * FROM chat_messages WHERE ${where} ORDER BY id DESC LIMIT $${n + 1}`, [...par, CFG.first])).reverse();
  return { messages: (await withSale(tx, rows)).map(rowOut), me: pid };
}
// direct-message threads of the player: the other side, the last line and how many of its messages are newer than what the player has read
async function threads(tx, pid, seen = {}) {
  const rows = await tx.q(`SELECT DISTINCT ON (peer) peer, id, text, ts, player_id, item_id FROM (
      SELECT CASE WHEN player_id=$1 THEN to_pid ELSE player_id END AS peer, id, text, ts, player_id, item_id FROM chat_messages WHERE channel='dm' AND (player_id=$1 OR to_pid=$1)) t ORDER BY peer, id DESC`, [pid]);
  const out = [];
  for (const r of rows) {
    const p = (await tx.q('SELECT nick, level FROM players WHERE id=$1', [r.peer]))[0]; if (!p) continue;
    const since = Number(seen[r.peer] || 0);
    const unread = Number((await tx.q(`SELECT count(*)::int AS n FROM chat_messages WHERE channel='dm' AND player_id=$1 AND to_pid=$2 AND id>$3`, [r.peer, pid, since]))[0].n);
    out.push({ pid: Number(r.peer), nick: p.nick, level: p.level, text: r.item_id ? '📦' : r.text, ts: Number(r.ts), id: Number(r.id), mine: Number(r.player_id) === pid, unread });
  }
  return out.sort((a, b) => b.ts - a.ts);
}

// ---- announcement board: the history stays like a normal chat, only the last post (younger than ttl) is "on air"; posts made meanwhile queue up
async function adsAdvance(tx, content, now) {                              // the queue's head goes on air the moment the live post burns out (a chain if nobody looked for a long time)
  if (!(await tx.q('SELECT 1 FROM ads_queue LIMIT 1')).length) return;
  await tx.q('SELECT pg_advisory_xact_lock(7788)');
  const A = content.economy.chat.ads, last = (await tx.q("SELECT ts FROM chat_messages WHERE channel='ads' ORDER BY id DESC LIMIT 1"))[0]; let start = last ? Number(last.ts) + A.ttlMs : 0;
  while (start <= now) {
    const n = (await tx.q('SELECT q.id, q.player_id, q.text, q.mentions, p.nick, p.level FROM ads_queue q JOIN players p ON p.id=q.player_id ORDER BY q.id LIMIT 1'))[0]; if (!n) break;
    await tx.q('INSERT INTO chat_messages (player_id, nick, level, text, ts, channel, scope, mentions) VALUES ($1,$2,$3,$4,$5,$6,0,$7)', [n.player_id, n.nick, n.level, n.text, Math.max(start, 1), 'ads', n.mentions ? JSON.stringify(n.mentions) : null]);
    await tx.q("INSERT INTO chat_messages (player_id, nick, level, text, ts, channel, scope, mentions, ad) VALUES ($1,$2,$3,$4,$5,'global',0,$6,true)", [n.player_id, n.nick, n.level, n.text, Math.max(start, 1), n.mentions ? JSON.stringify(n.mentions) : null]);
    await tx.q('DELETE FROM ads_queue WHERE id=$1', [n.id]); start = Math.max(start, 1) + A.ttlMs;
  }
}
async function adsView(tx, content, pid) {
  const A = content.economy.chat.ads, now = require('./clock').now(); await adsAdvance(tx, content, now);
  const rows = (await tx.q('SELECT * FROM chat_messages WHERE channel=$1 ORDER BY id DESC LIMIT $2', ['ads', A.show])).reverse(), live = rows.length && Number(rows[rows.length - 1].ts) > now - A.ttlMs ? rows[rows.length - 1] : null;
  const end = live ? Number(live.ts) + A.ttlMs : now, Q = await tx.q('SELECT q.id, q.player_id, q.text, p.nick FROM ads_queue q JOIN players p ON p.id=q.player_id ORDER BY q.id');
  return { messages: (await withSale(tx, rows)).map(rowOut), me: pid, ads: { ttlMs: A.ttlMs, now, busy: !!live, liveId: live ? Number(live.id) : null, leftMs: live ? end - now : 0, queueMax: A.queueMax,
    horn: Number((await tx.q("SELECT amount FROM balances WHERE player_id=$1 AND currency='horn'", [pid]))[0]?.amount || 0),
    queue: Q.map((x, k) => ({ id: Number(x.id), nick: x.nick, mine: Number(x.player_id) === pid, text: Number(x.player_id) === pid ? x.text : null, etaMs: end + k * A.ttlMs - now })) } };
}
async function adsUnqueue(tx, pid, now) {                                   // take the waiting post back: the Horn returns
  const r = await tx.q('DELETE FROM ads_queue WHERE player_id=$1 RETURNING id', [pid]);
  if (!r.length) throw new GameError('not_found', 'Вас нет в очереди', 404);
  await require('./economy').credit(tx, pid, 'horn', 1, 'chat_ad_refund', 'adq', 'r' + r[0].id, now); return { ok: true };
}
async function post(tx, content, pid, body, now) {
  body = body || {}; const room = ROOMS.includes(body.channel) ? body.channel : 'global';
  const p = (await tx.q('SELECT nick, level, hero_created, tg_username FROM players WHERE id=$1 FOR UPDATE', [pid]))[0];
  if (!p || !p.hero_created || !p.nick) throw new GameError('no_hero', 'Сначала создайте героя', 403);
  const E = content.economy.chat; let scope = 0, to = null, item = null, itemId = null, listingId = null, price = null, perMinute = CFG.perMinute, cooldown = CFG.cooldownMs;
  if (room === 'clan') { const c = await myClan(tx, pid); if (!c) throw new GameError('no_clan', 'Вы не состоите в клане', 403); scope = Number(c.id); }
  if (room === 'dm') {
    to = parseInt(body.to, 10); if (!Number.isInteger(to) || to === pid) throw new GameError('bad_request', 'Некорректный получатель');
    const t = (await tx.q('SELECT hero_created FROM players WHERE id=$1', [to]))[0]; if (!t || !t.hero_created) throw new GameError('no_player', 'Игрок не найден', 404);
    perMinute = E.dm.perMinute;
  }
  if (room === 'trade') { perMinute = E.trade.perMinute; cooldown = E.trade.cooldownMs; }
  if (room === 'ads') {
    if (body.itemId || body.replyTo != null) throw new GameError('bad_request', 'В объявлении только текст');
    perMinute = 3; cooldown = 0;
  }
  let text = clean(body.text, room === 'trade' && !!body.itemId);
  if (body.itemId) {
    if (room !== 'trade' && room !== 'dm') throw new GameError('bad_request', 'Предмет можно прикрепить только в торговом чате или в личном сообщении');
    const it = (await tx.q('SELECT owner_id FROM items WHERE id=$1', [String(body.itemId)]))[0];
    if (!it || Number(it.owner_id) !== pid) throw new GameError('not_owner', 'Предмет не ваш', 403);
    item = await items.one(tx, content, String(body.itemId)); itemId = String(body.itemId);
    if (room === 'trade') {
      price = Number(body.price); if (!Number.isInteger(price) || price <= 0 || price > E.trade.maxPrice) throw new GameError('bad_price', 'Укажите цену (целое число монет)');
      if (!text) text = 'Продам';
    }
  } else if (!text) throw new GameError('bad_text', 'Пустое сообщение');
  const men = text ? await mentionsOf(tx, text, pid) : []; let rep = null;
  if (body.replyTo != null) {
    const id = parseInt(body.replyTo, 10), q = (await tx.q('SELECT id, player_id, nick, text, item FROM chat_messages WHERE id=$1 AND channel=$2 AND scope=$3', [Number.isInteger(id) ? id : 0, room, scope]))[0];
    if (!q || (room === 'dm' && !((Number(q.player_id) === pid) || Number(q.player_id) === to))) throw new GameError('bad_request', 'Сообщение для ответа не найдено', 404);
    const it = q.item && (typeof q.item === 'string' ? JSON.parse(q.item) : q.item);
    rep = { id: Number(q.id), pid: Number(q.player_id), nick: q.nick, text: String(q.text || (it && it.name) || '').slice(0, 80) };
  }
  const last = (await tx.q('SELECT text, ts FROM chat_messages WHERE player_id=$1 AND channel=$2 ORDER BY id DESC LIMIT 1', [pid, room]))[0];
  if (last && now - Number(last.ts) < cooldown) throw new GameError('slow_down', 'Не так быстро', 429);
  if (!itemId && last && last.text === text && now - Number(last.ts) < CFG.repeatMs) throw new GameError('repeat', 'Это сообщение уже отправлено', 409);
  const n = (await tx.q('SELECT count(*)::int AS n FROM chat_messages WHERE player_id=$1 AND channel=$2 AND ts>$3', [pid, room, now - 60000]))[0].n;
  if (n >= perMinute) throw new GameError('slow_down', 'Слишком много сообщений, подождите минуту', 429);
  if (room === 'ads') {
    await adsAdvance(tx, content, now); await tx.q('SELECT pg_advisory_xact_lock(7788)');
    const live = (await tx.q('SELECT 1 FROM chat_messages WHERE channel=$1 AND ts>$2 LIMIT 1', ['ads', now - E.ads.ttlMs])).length > 0;
    if (live) {                                                              // the air is busy: wait in the queue (the Horn is paid now, returned if the player withdraws)
      const Q = await tx.q('SELECT player_id FROM ads_queue');
      if (Q.some(x => Number(x.player_id) === pid)) throw new GameError('ads_queued', 'Вы уже в очереди', 409);
      if (Q.length >= E.ads.queueMax) throw new GameError('ads_full', 'Очередь заполнена', 409);
      const q = (await tx.q('INSERT INTO ads_queue (player_id, text, mentions, ts) VALUES ($1,$2,$3,$4) RETURNING id', [pid, text, men.length ? JSON.stringify(men) : null, now]))[0];
      await require('./economy').debit(tx, pid, 'horn', 1, 'chat_ad', 'adq', 'q' + q.id, now);
      return { queued: true, view: await adsView(tx, content, pid) };
    }
    await require('./economy').debit(tx, pid, 'horn', 1, 'chat_ad', 'ad', pid + ':' + now + ':' + require('crypto').randomBytes(3).toString('hex'), now);
  }
  if (room === 'trade' && itemId) {                                         // the offer goes to the market at the same price (the buyer pays the commission on top there)
    listingId = (await require('./market').list(tx, content, pid, itemId, price, now)).listingId; item = await items.one(tx, content, itemId);
  }
  const r = await tx.q('INSERT INTO chat_messages (player_id, nick, level, text, ts, channel, scope, to_pid, item_id, item, price, listing_id, reply_to, reply_pid, reply_nick, reply_text, mentions) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING *',
    [pid, p.nick, p.level, text, now, room, scope, to, itemId, item ? JSON.stringify(item) : null, price, listingId, rep && rep.id, rep && rep.pid, rep && rep.nick, rep && rep.text, men.length ? JSON.stringify(men) : null]);
  if (room === 'ads') await tx.q("INSERT INTO chat_messages (player_id, nick, level, text, ts, channel, scope, mentions, ad) VALUES ($1,$2,$3,$4,$5,'global',0,$6,true)", [pid, p.nick, p.level, text, now, men.length ? JSON.stringify(men) : null]);
  if (room === 'dm') await tx.q(`DELETE FROM chat_messages WHERE channel='dm' AND ((player_id=$1 AND to_pid=$2) OR (player_id=$2 AND to_pid=$1)) AND id <= $3::bigint - $4::bigint`, [pid, to, Number(r[0].id), E.dm.keep]);
  else await tx.q('DELETE FROM chat_messages WHERE channel=$1 AND scope=$2 AND id <= $3::bigint - $4::bigint', [room, scope, Number(r[0].id), room === 'clan' ? E.clan.keep : room === 'ads' ? E.ads.keep : CFG.keep]);
  if (room !== 'dm' && room !== 'ads') await require('./achievements').emit(tx, content, pid, 'chat', 1, now);
  return rowOut({ ...r[0], tg: p.tg_username, sale: listingId ? 'active' : null });
}
// messages are never deleted; the only thing an author can take back is an active trade offer (the lot leaves the market, the card stays and reads "withdrawn")
async function remove(tx, pid, id) {
  const r = await tx.q('SELECT player_id, listing_id FROM chat_messages WHERE id=$1', [id]);
  if (!r.length) throw new GameError('not_found', 'Сообщение не найдено', 404);
  if (Number(r[0].player_id) !== pid) throw new GameError('not_yours', 'Можно снять только своё объявление', 403);
  if (r[0].listing_id == null) throw new GameError('not_lot', 'Сообщения удалять нельзя', 400);
  const u = await tx.q(`UPDATE market_listings SET status='cancelled', closed_at=$2 WHERE id=$1 AND seller_id=$3 AND status='active' RETURNING id`, [r[0].listing_id, require('./clock').now(), pid]);
  if (!u.length) throw new GameError('not_active', 'Лот уже продан или снят', 409);
  return { ok: true };
}
module.exports = { list, post, threads, clean, remove, adsUnqueue, CFG };
