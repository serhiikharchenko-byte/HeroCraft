const { normalizeSliders } = require('./bodyshape');
const { GameError } = require('./errors');
const { grant } = require('./grants');
const items = require('./items');

const HEX = /^#[0-9a-fA-F]{6}$/, ID = /^[\w\- .]{1,48}$/;
// allowed appearance ids per body come from the exported manifests that the server itself serves (if present)
function appearanceFromManifests(m) {          // m = { Male: manifest, Female: manifest }
  const out = {};
  for (const [bt, man] of Object.entries(m || {})) { out[bt] = {}; for (const s of man.slots || []) if (s.appearance) out[bt][s.id] = new Set((s.items || []).map(i => i.id)); }
  return out;
}
async function create(tx, content, pid, input, allowed, now) {
  const p = (await tx.q('SELECT * FROM players WHERE id=$1 FOR UPDATE', [pid]))[0];
  if (p.hero_created) throw new GameError('already', 'Герой уже создан: внешность меняется только при создании', 409);
  if (!input || !['Male', 'Female'].includes(input.body)) throw new GameError('bad_body', 'Выберите пол');
  if (!content.classes[input.cls]) throw new GameError('bad_class', 'Неизвестный класс');
  if (!HEX.test(input.skin || '')) throw new GameError('bad_skin', 'Неверный цвет кожи');
  const colors = {}; for (const [k, v] of Object.entries(input.colors || {})) { if (!ID.test(k) || !HEX.test(v)) throw new GameError('bad_color', 'Неверный цвет'); colors[k] = v; }
  const app = {}, ok = allowed && allowed[input.body];
  for (const [slot, id] of Object.entries(input.items || {})) {
    if (!ID.test(slot) || !ID.test(String(id))) throw new GameError('bad_item', 'Неверный элемент внешности');
    if (ok && !(ok[slot] && ok[slot].has(id))) continue;                  // not an appearance slot / not in the export: ignored (equipment is NEVER taken from the client)
    app[slot] = id;
  }
  const nick = require('./nick');
  const nickName = nick.clean(input.nick).nick;                          // validated before anything is written
  const hero = { body: input.body, skin: input.skin, colors, items: app };
  const sl = normalizeSliders(content, input.sliders, 'player'); if (Object.keys(sl).length) hero.sliders = sl;
  await nick.claim(tx, pid, nickName);
  await tx.q('UPDATE players SET hero=$1, cls=$2, hero_created=true WHERE id=$3', [JSON.stringify(hero), input.cls, pid]);
  const c = content.classes[input.cls];
  const starter = [c.mainhand === 'two' ? 'greatsword_ng' : 'sword_ng'];
  if (c.offhand === 'one') starter.push('sword_ng'); if (c.offhand === 'shield') starter.push('shield_ng');
  const g = await grant(tx, content, pid, 'starter:' + pid, { coins: 100, items: starter.map(t => ({ templateId: t })) }, now);
  const slots = ['mainhand', 'offhand']; let k = 0;
  for (const it of (g.applied ? g.applied.items : [])) await items.equip(tx, content, pid, it.id, slots[k++]);
  await require('./combat').refreshPower(tx, content, pid);
  return hero;
}
// Beta-testing aid: wipe the player's character and progress so it can be created again (premium time is kept). Only reachable when ALLOW_RESET=1 is set on the server.
async function reset(tx, content, pid) {
  await tx.q('SELECT id FROM players WHERE id=$1 FOR UPDATE', [pid]);
  await tx.q("DELETE FROM market_listings WHERE seller_id=$1 AND status='active'", [pid]);
  for (const t of ['equipped', 'perk_owned', 'perk_slots', 'boss_progress', 'achievements', 'balances', 'ledger', 'reward_grants', 'battles']) await tx.q(`DELETE FROM ${t} WHERE player_id=$1`, [pid]);
  await tx.q('DELETE FROM items WHERE owner_id=$1', [pid]);
  await tx.q('UPDATE players SET nick=NULL, nick_key=NULL, cls=NULL, hero=NULL, hero_created=false, level=1, exp=0, rating=$2, power=0, energy=$3, energy_at=$4, collect_at=$4 WHERE id=$1',
    [pid, content.economy.arena.startRating, content.economy.energy.start, Date.now()]);
}
module.exports = { create, reset, appearanceFromManifests };
