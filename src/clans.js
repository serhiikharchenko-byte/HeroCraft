'use strict';
// Clans: a name + a short tag, up to N members, one clan per player. Creating costs coins. The owner leaving hands the clan to the longest-serving
// member; the last member leaving disbands it. The clan's chat room lives in chat.js.
const { GameError } = require('./errors');
const { debit } = require('./economy');
const nick = require('./nick'), cw = require('./clanwar');

const NAME = /^[A-Za-zА-Яа-яЁёІіЇїЄєҐґ0-9]+(?:[ _-][A-Za-zА-Яа-яЁёІіЇїЄєҐґ0-9]+)*$/, TAG = /^[A-Za-zА-Яа-яЁёІіЇїЄєҐґ0-9]+$/;
const norm = s => String(s == null ? '' : s).normalize('NFC').trim().replace(/\s+/g, ' ');

const cfgOf = content => { const C = content.economy.clan; return { createCost: C.createCost, maxMembers: C.maxMembers, nameMin: C.nameMin, nameMax: C.nameMax, tagMin: C.tagMin, tagMax: C.tagMax, keep: content.economy.chat.clan.keep }; };
async function mine(tx, content, pid) {
  const m = (await tx.q('SELECT m.clan_id, m.role, c.name, c.tag, c.owner, c.created_at FROM clan_members m JOIN clans c ON c.id=m.clan_id WHERE m.player_id=$1', [pid]))[0];
  if (!m) return { clan: null, createCost: content.economy.clan.createCost, cfg: cfgOf(content) };
  const members = await tx.q(`SELECT m.player_id, m.role, p.nick, p.level, p.rating, p.power FROM clan_members m JOIN players p ON p.id=m.player_id WHERE m.clan_id=$1
    ORDER BY (m.role='owner') DESC, p.rating DESC, m.joined_at`, [m.clan_id]);
  return { clan: { id: Number(m.clan_id), name: m.name, tag: m.tag, role: m.role, owner: Number(m.owner), max: await cw.maxMembers(tx, content, m.clan_id), treasury: await cw.treasury(tx, content, m.clan_id),
    members: members.map(x => ({ pid: Number(x.player_id), nick: x.nick, level: x.level, rating: x.rating, power: x.power, role: x.role })), createdAt: Number(m.created_at) }, createCost: content.economy.clan.createCost, cfg: cfgOf(content) };
}
async function list(tx, content) {
  const rows = await tx.q(`SELECT c.id, c.name, c.tag, count(m.player_id)::int AS n, COALESCE(sum(p.rating),0)::bigint AS score FROM clans c JOIN clan_members m ON m.clan_id=c.id JOIN players p ON p.id=m.player_id
    GROUP BY c.id ORDER BY score DESC, n DESC LIMIT 50`);
  const out = []; for (const r of rows) out.push({ id: Number(r.id), name: r.name, tag: r.tag, members: r.n, max: await cw.maxMembers(tx, content, r.id), score: Number(r.score) });
  return out;
}
async function create(tx, content, pid, body, now) {
  const C = content.economy.clan, p = (await tx.q('SELECT hero_created FROM players WHERE id=$1 FOR UPDATE', [pid]))[0];
  if (!p || !p.hero_created) throw new GameError('no_hero', 'Сначала создайте героя', 403);
  if ((await tx.q('SELECT 1 FROM clan_members WHERE player_id=$1', [pid])).length) throw new GameError('in_clan', 'Вы уже состоите в клане', 409);
  const name = norm(body && body.name), tag = norm(body && body.tag);
  if (name.length < C.nameMin || name.length > C.nameMax || !NAME.test(name)) throw new GameError('bad_name', `Название: ${C.nameMin}–${C.nameMax} символов, буквы и цифры`);
  if (tag.length < C.tagMin || tag.length > C.tagMax || !TAG.test(tag)) throw new GameError('bad_tag', `Тег: ${C.tagMin}–${C.tagMax} буквы или цифры`);
  if (nick.profane(name) || nick.profane(tag)) throw new GameError('bad_name', 'Недопустимое название');
  const nk = nick.key(name), tk = nick.key(tag);
  if ((await tx.q('SELECT 1 FROM clans WHERE name_key=$1 OR tag_key=$2', [nk, tk])).length) throw new GameError('taken', 'Такое название или тег уже заняты', 409);
  await debit(tx, pid, 'coins', C.createCost, 'clan_create', 'clan', String(pid), now);
  const r = await tx.q('INSERT INTO clans (name, name_key, tag, tag_key, owner, created_at) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id', [name, nk, tag.toUpperCase(), tk, pid, now]);
  await tx.q("INSERT INTO clan_members (player_id, clan_id, role, joined_at) VALUES ($1,$2,'owner',$3)", [pid, r[0].id, now]);
  return Number(r[0].id);
}
async function join(tx, content, pid, id, now) {
  const p = (await tx.q('SELECT hero_created FROM players WHERE id=$1 FOR UPDATE', [pid]))[0];
  if (!p || !p.hero_created) throw new GameError('no_hero', 'Сначала создайте героя', 403);
  if ((await tx.q('SELECT 1 FROM clan_members WHERE player_id=$1', [pid])).length) throw new GameError('in_clan', 'Вы уже состоите в клане', 409);
  const c = (await tx.q('SELECT id FROM clans WHERE id=$1 FOR UPDATE', [id]))[0]; if (!c) throw new GameError('no_clan', 'Клан не найден', 404);
  const n = Number((await tx.q('SELECT count(*)::int AS n FROM clan_members WHERE clan_id=$1', [id]))[0].n);
  if (n >= await require('./clanwar').maxMembers(tx, content, id)) throw new GameError('full', 'В клане нет мест', 409);
  await tx.q("INSERT INTO clan_members (player_id, clan_id, role, joined_at) VALUES ($1,$2,'member',$3)", [pid, id, now]);
}
async function leave(tx, content, pid) {
  const m = (await tx.q('SELECT clan_id, role FROM clan_members WHERE player_id=$1 FOR UPDATE', [pid]))[0]; if (!m) throw new GameError('no_clan', 'Вы не состоите в клане', 409);
  await tx.q('DELETE FROM clan_members WHERE player_id=$1', [pid]);
  const rest = await tx.q('SELECT player_id FROM clan_members WHERE clan_id=$1 ORDER BY joined_at LIMIT 1', [m.clan_id]);
  if (!rest.length) { await tx.q('UPDATE cw_cell SET owner=NULL WHERE owner=$1', [m.clan_id]); await tx.q('DELETE FROM cw_group WHERE clan_id=$1', [m.clan_id]); await tx.q('DELETE FROM clans WHERE id=$1', [m.clan_id]); await tx.q("DELETE FROM chat_messages WHERE channel='clan' AND scope=$1", [m.clan_id]); return; }
  if (m.role === 'owner') { await tx.q("UPDATE clan_members SET role='owner' WHERE player_id=$1", [rest[0].player_id]); await tx.q('UPDATE clans SET owner=$1 WHERE id=$2', [rest[0].player_id, m.clan_id]); }
}
// a clan seen from outside (before joining): its members and totals
async function view(tx, content, id) {
  const c = (await tx.q('SELECT id, name, tag, created_at FROM clans WHERE id=$1', [id]))[0]; if (!c) throw new GameError('no_clan', 'Клан не найден', 404);
  const members = await tx.q(`SELECT m.player_id, m.role, p.nick, p.level, p.rating, p.power FROM clan_members m JOIN players p ON p.id=m.player_id WHERE m.clan_id=$1 ORDER BY (m.role='owner') DESC, p.rating DESC, m.joined_at`, [id]);
  return { id: Number(c.id), name: c.name, tag: c.tag, max: await cw.maxMembers(tx, content, id), createdAt: Number(c.created_at), members: members.map(x => ({ pid: Number(x.player_id), nick: x.nick, level: x.level, rating: x.rating, power: x.power, role: x.role })) };
}
module.exports = { mine, list, view, create, join, leave };
