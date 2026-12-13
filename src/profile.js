// Public profile of another player (rating / chat tap): look, gear, stats, runes. No wallet, no inventory, no private ids.
const { GameError } = require('./errors');
const combat = require('./combat');
const items = require('./items');
async function view(tx, content, id) {
  if (!Number.isInteger(id) || id <= 0) throw new GameError('no_player', 'Игрок не найден', 404);
  const p = (await tx.q('SELECT id, level, rating, hero_created FROM players WHERE id=$1', [id]))[0];
  if (!p || !p.hero_created) throw new GameError('no_player', 'Игрок не найден', 404);
  const c = await combat.loadCombatant(tx, content, id), rows = await items.equippedRows(tx, id);
  const equipment = rows.map(r => ({ ...items.publicItem(content, r), slot: r.slot, equipped: r.slot }));
  const runes = (await tx.q('SELECT idx, perk_id FROM perk_slots WHERE player_id=$1 ORDER BY idx', [id])).filter(r => content.perks[r.perk_id]).map(r => ({ id: r.perk_id, name: content.perks[r.perk_id].name, grade: content.perks[r.perk_id].grade, school: content.perks[r.perk_id].school }));
  const ranks = await require('./talents').ranksOf(tx, id), branches = {};
  for (const [n, r] of Object.entries(ranks)) { const b = (content.talentNodes[n] || {}).branch; if (b) branches[b] = (branches[b] || 0) + r; }
  return { id, name: c.name, level: c.level, rating: p.rating, power: c.power, cls: c.cls, appearance: c.appearance, stats: c.stats, equipment, runes, talents: branches };
}
module.exports = { view };
