const { GameError } = require('./errors');
const players = require('./players');
async function setSlot(tx, content, pid, idx, perkId, now) {
  const p = await players.lock(tx, pid), max = content.economy.perkSlotsBase + (players.isPremium(p, now) ? content.economy.premium.perkSlots : 0);
  if (!Number.isInteger(idx) || idx < 0 || idx >= max) throw new GameError('bad_slot', idx === max ? 'Четвёртая ячейка доступна с Premium' : 'Нет такой ячейки', 403);
  await tx.q('DELETE FROM perk_slots WHERE player_id=$1 AND idx=$2', [pid, idx]);
  if (perkId) {
    if (!(await tx.q('SELECT 1 FROM perk_owned WHERE player_id=$1 AND perk_id=$2', [pid, perkId])).length) throw new GameError('not_owned', 'Перк не получен', 403);
    await tx.q('DELETE FROM perk_slots WHERE player_id=$1 AND perk_id=$2', [pid, perkId]);
    await tx.q('INSERT INTO perk_slots (player_id,idx,perk_id) VALUES ($1,$2,$3)', [pid, idx, perkId]);
  }
  await require('./combat').refreshPower(tx, content, pid);
}
module.exports = { setSlot };
