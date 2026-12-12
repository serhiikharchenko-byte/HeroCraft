'use strict';
// Hero nicknames: 3-16 chars, letters (Latin / Cyrillic), digits, and single "_", "-" or space between them. No @, links, symbols or emoji; no obscenity,
// no staff/system names. The uniqueness key folds case and look-alike letters (Latin a / Cyrillic а ...), so "Admin" and "Аdmin" cannot both exist.
const { GameError } = require('./errors');

const SHAPE = /^[A-Za-zА-Яа-яЁёІіЇїЄєҐґ0-9]+(?:[ _-][A-Za-zА-Яа-яЁёІіЇїЄєҐґ0-9]+)*$/;
const FOLD = { a: 'a', 'а': 'a', b: 'b', 'в': 'b', c: 'c', 'с': 'c', e: 'e', 'е': 'e', 'ё': 'e', h: 'h', 'н': 'h', k: 'k', 'к': 'k', m: 'm', 'м': 'm', o: 'o', 'о': 'o', p: 'p', 'р': 'p', t: 't', 'т': 't', x: 'x', 'х': 'x', y: 'y', 'у': 'y', 'і': 'i', 'ї': 'i', 'є': 'e', 'ґ': 'g' };
const LEET = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 6: 'g', 7: 't', 8: 'b', 9: 'g' };
const key = s => [...String(s).toLowerCase()].map(ch => FOLD[ch] || ch).join('').replace(/[ _-]+/g, '');
// for the obscenity check: same folding, digits read as letters, repeats collapsed, separators removed
const flat = s => key(s).replace(/[0-9]/g, d => LEET[d] || d).replace(/(.)\1+/g, '$1');

// stems checked on the folded form (Latin look-alikes already mapped to the Cyrillic-looking latin letters above, so the lists are written in that same alphabet)
const BAD_RU = ['хуй', 'хуе', 'хуя', 'хую', 'хули', 'пизд', 'ебат', 'ебан', 'ебал', 'ебу', 'еби', 'ебл', 'блят', 'блядь', 'бляд', 'сука', 'сучк', 'мудак', 'мудил', 'пидор', 'пидар', 'пидр', 'гандон', 'гондон', 'залуп', 'шлюх', 'говно', 'дроч', 'жопа', 'срать', 'уебок', 'уёбок', 'нахуй', 'манд', 'выеб', 'мразь', 'гнида', 'ниггер', 'нацист', 'гитлер', 'путин', 'зеленск'];
const BAD_EN = ['fuck', 'fuk', 'shit', 'bitch', 'cunt', 'dick', 'cock', 'pussy', 'whore', 'slut', 'nigg', 'fagg', 'rapist', 'nazi', 'hitler', 'porn', 'penis', 'vagin', 'asshole', 'bastard', 'tits', 'suicid', 'pedo', 'retard', 'huy', 'hui', 'xuy', 'xui', 'pizd', 'blyat', 'blyad', 'suka', 'ebat', 'mudak', 'pidor', 'pidar', 'gandon', 'zalup', 'dolbo'];
const RESERVED = ['admin', 'administrator', 'moderator', 'support', 'telegram', 'system', 'herocraft', 'hero craft', 'bot', 'owner', 'staff', 'gm', 'админ', 'администратор', 'модератор', 'поддержка', 'телеграм', 'система', 'герой', 'бот'];
// the BAD lists are lowercase Cyrillic / latin; fold them the same way so one comparison works
const fold = list => list.map(w => flat(w));
const BAD = [...new Set([...fold(BAD_RU), ...fold(BAD_EN)])];
const RES = RESERVED.map(key);
// innocent words that contain a stop-list stem after folding ("night" / "knight" contain the stem "nig"): cut out before the check
const SAFE = ['knight', 'night', 'nigel', 'nigeria', 'nigella'];
const strip = f => SAFE.reduce((a, w) => a.split(w).join(' '), f);

function problem(raw) {
  const s = String(raw == null ? '' : raw).normalize('NFC').trim().replace(/\s+/g, ' ');
  if (s.length < 3) return 'Ник слишком короткий (от 3 символов)';
  if (s.length > 16) return 'Ник слишком длинный (до 16 символов)';
  if (!SHAPE.test(s)) return 'Только буквы, цифры и _ - (без @, ссылок, эмодзи и прочих символов)';
  if (/^[0-9]+$/.test(s.replace(/[ _-]/g, ''))) return 'В нике должны быть буквы';
  if (/(https?|www|t\.me|com|ru|net)$/i.test(s.replace(/[ _-]/g, '')) && /\d|www|http/i.test(s)) return 'Ссылки в нике запрещены';
  const k = key(s), f = flat(s);
  if (RES.includes(k)) return 'Этот ник зарезервирован';
  const sf = strip(f); if (BAD.some(w => w.length >= 3 && sf.includes(w))) return 'Ник содержит недопустимые слова';
  return null;
}
function clean(raw) { const p = problem(raw); if (p) throw new GameError('bad_nick', p); const s = String(raw).normalize('NFC').trim().replace(/\s+/g, ' '); return { nick: s, key: key(s) }; }
// claims the nickname for the player; unique across players
async function claim(tx, pid, raw) {
  const { nick, key: k } = clean(raw);
  if ((await tx.q('SELECT 1 FROM players WHERE nick_key=$1 AND id<>$2', [k, pid])).length) throw new GameError('nick_taken', 'Этот ник уже занят', 409);
  await tx.q('UPDATE players SET nick=$1, nick_key=$2 WHERE id=$3', [nick, k, pid]);
  return nick;
}
async function available(tx, pid, raw) {
  const p = problem(raw); if (p) return { ok: false, message: p };
  const k = key(String(raw).trim().replace(/\s+/g, ' '));
  const taken = (await tx.q('SELECT 1 FROM players WHERE nick_key=$1 AND id<>$2', [k, pid])).length > 0;
  return taken ? { ok: false, message: 'Этот ник уже занят' } : { ok: true };
}
// free text (chat): every word is folded like a nickname and checked against the same stop-lists; long stems are also checked across the whole message without spaces
function profane(text) {
  const words = String(text).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (words.some(w => { const f = strip(flat(w)); return BAD.some(b => b.length >= 3 && f.includes(b)); })) return true;
  const all = strip(flat(words.join('')));
  return BAD.some(b => b.length >= 5 && all.includes(b));
}
module.exports = { clean, claim, available, key, profane };
