'use strict';
// Global chat: one room, the last messages are kept in the database. The server is authoritative: only players with a created hero can write,
// text is cleaned and checked (no links / @mentions / obscenity), and each player is rate limited (cooldown, per-minute cap, no repeats).
const { GameError } = require('./errors');
const nick = require('./nick');

const CFG = { maxLen: 200, cooldownMs: 2000, perMinute: 15, repeatMs: 30000, keep: 500, first: 50, page: 100 };
const LINK = /(https?:|www\.|t\.me|@\w|\b[a-z0-9-]+\.(com|ru|net|org|io|me|ua|by|kz|su|xyz|gg|tv)\b)/i;

function clean(raw) {
  if (typeof raw !== 'string') throw new GameError('bad_text', 'Пустое сообщение');
  const t = raw.normalize('NFC').replace(/[\u0000-\u001f\u007f​-‏‪-‮⁠﻿]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t) throw new GameError('bad_text', 'Пустое сообщение');
  if (t.length > CFG.maxLen) throw new GameError('too_long', 'Слишком длинное сообщение (до ' + CFG.maxLen + ' символов)');
  if (LINK.test(t)) throw new GameError('bad_text', 'Ссылки и @упоминания в чате запрещены');
  if (nick.profane(t)) throw new GameError('bad_text', 'Сообщение содержит недопустимые слова');
  return t;
}
const rowOut = r => ({ id: Number(r.id), pid: Number(r.player_id), nick: r.nick, level: r.level, text: r.text, ts: Number(r.ts) });

async function list(tx, pid, afterId) {
  const after = Number.isInteger(afterId) && afterId > 0 ? afterId : 0;
  const rows = after
    ? await tx.q('SELECT * FROM chat_messages WHERE id>$1 ORDER BY id ASC LIMIT $2', [after, CFG.page])
    : (await tx.q('SELECT * FROM chat_messages ORDER BY id DESC LIMIT $1', [CFG.first])).reverse();
  return { messages: rows.map(rowOut), me: pid };
}
async function post(tx, pid, raw, now) {
  const p = (await tx.q('SELECT nick, level, hero_created FROM players WHERE id=$1 FOR UPDATE', [pid]))[0];
  if (!p || !p.hero_created || !p.nick) throw new GameError('no_hero', 'Сначала создайте героя', 403);
  const text = clean(raw);
  const last = (await tx.q('SELECT text, ts FROM chat_messages WHERE player_id=$1 ORDER BY id DESC LIMIT 1', [pid]))[0];
  if (last && now - Number(last.ts) < CFG.cooldownMs) throw new GameError('slow_down', 'Не так быстро', 429);
  if (last && last.text === text && now - Number(last.ts) < CFG.repeatMs) throw new GameError('repeat', 'Это сообщение уже отправлено', 409);
  const n = (await tx.q('SELECT count(*)::int AS n FROM chat_messages WHERE player_id=$1 AND ts>$2', [pid, now - 60000]))[0].n;
  if (n >= CFG.perMinute) throw new GameError('slow_down', 'Слишком много сообщений, подождите минуту', 429);
  const r = await tx.q('INSERT INTO chat_messages (player_id, nick, level, text, ts) VALUES ($1,$2,$3,$4,$5) RETURNING *', [pid, p.nick, p.level, text, now]);
  await tx.q('DELETE FROM chat_messages WHERE id <= (SELECT max(id) FROM chat_messages) - $1', [CFG.keep]);
  return rowOut(r[0]);
}
module.exports = { list, post, clean, CFG };
