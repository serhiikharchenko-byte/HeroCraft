const { GameError } = require('./errors');
const { credit } = require('./economy');
const { expNeeded } = require('./stats');

async function ensure(tx, content, id, name, ts, ref, tg) {
  const r = await tx.q(`INSERT INTO players (id,name,rating,energy,energy_at,collect_at,created_at) VALUES ($1,$2,$3,$4,$5,$5,$5) ON CONFLICT (id) DO NOTHING RETURNING id`,
    [id, String(name || 'Hero').slice(0, 32), content.economy.arena.startRating, content.economy.energy.start, ts]);
  if (tg !== undefined) await tx.q('UPDATE players SET tg_username=$2 WHERE id=$1 AND tg_username IS DISTINCT FROM $2', [id, tg]);
  if (r.length && ref && ref !== id && (await tx.q('SELECT 1 FROM players WHERE id=$1', [ref])).length) await tx.q('UPDATE players SET referrer=$1 WHERE id=$2', [ref, id]);          // only a brand-new player can be invited, by an existing one
}
async function lock(tx, id) {                                   // row lock: all mutations of one player are serialised
  const r = await tx.q('SELECT * FROM players WHERE id=$1 FOR UPDATE', [id]);
  if (!r.length) throw new GameError('no_player', 'Игрок не найден', 404);
  return r[0];
}
function energyNow(content, p, now) {
  const e = content.economy.energy, gained = Math.floor((now - p.energy_at) / 1000 / e.regenSec);
  return Math.min(e.max, p.energy + Math.max(0, gained));
}
async function spendEnergy(tx, content, p, n, now) {
  const e = content.economy.energy, cur = energyNow(content, p, now);
  if (cur < n) throw new GameError('no_energy', 'Не хватает энергии', 409);
  const gained = Math.floor((now - p.energy_at) / 1000 / e.regenSec);
  const at = cur >= e.max ? now : p.energy_at + Math.max(0, gained) * e.regenSec * 1000;
  await tx.q('UPDATE players SET energy=$1, energy_at=$2 WHERE id=$3', [cur - n, at, p.id]);
  p.energy = cur - n; p.energy_at = at;
}
async function addExp(tx, content, pid, exp) {
  const r = await tx.q('SELECT level, exp FROM players WHERE id=$1', [pid]);
  let { level, exp: cur } = r[0]; cur += exp;
  while (level < content.economy.level.max && cur >= expNeeded(content, level)) { cur -= expNeeded(content, level); level++; }
  await tx.q('UPDATE players SET level=$1, exp=$2 WHERE id=$3', [level, cur, pid]);
  await require('./achievements').emit(tx, content, pid, 'level', level, Date.now());
  return level;
}
const isPremium = (p, now) => Number(p.premium_until) > now;
module.exports = { ensure, lock, energyNow, spendEnergy, addExp, isPremium };
