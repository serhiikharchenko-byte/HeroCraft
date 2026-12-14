// Item "looks": the REAL exported equipment variants (Unity export manifests) become the catalogue the game draws items from.
// Every minted item gets a `look` (a gender-neutral key such as "Fantasy_01"), so two armors of the same template can look different,
// and any look resolves to the right sprite id for Male / Female (CC2D suffixes ids with _Male / _Female).
const GENDER = /_(Male|Female)$/i;
const norm = id => String(id).replace(GENDER, '');
const KIND = { onehanded: 'one', twohanded: 'two', shield: 'shield' };
const kindOf = it => KIND[String(it.weaponCategory || '').toLowerCase()] || null;

// manifests = { Male: manifest, Female: manifest }  ->  { Male: { slotId: [ {id, key, kind} ] }, Female: ... }
function build(manifests) {
  const out = {};
  for (const [bt, man] of Object.entries(manifests || {})) {
    out[bt] = {};
    for (const s of man.slots || []) {
      if (s.appearance) continue;
      out[bt][s.id] = (s.items || []).filter(i => i.files && Object.keys(i.files).length)
        .map(i => ({ id: i.id, key: norm(i.id), kind: kindOf(i), colorable: i.colorable || 0 }));   // bows / guns / rifles have no kind => never match a weapon family
    }
  }
  return out;
}
function matches(tpl, slot, e) {
  const want = tpl.rigWeapon || tpl.weapon;             // rigWeapon: the export has no two-handed axe, so the battle axe is drawn from the one-handed axes
  if (want && e.kind !== want) return false;
  if (tpl.match && !new RegExp(tpl.match, 'i').test(e.id)) return false;
  return true;
}
function candidates(cat, tpl, bodyType, slot) {
  slot = tpl.rigSlot || slot;                            // a skirt is worn in the pants slot but drawn in the rig's own skirt slot
  const list = (cat && (cat[bodyType] || cat.Male) || {})[slot] || [];
  return list.filter(e => matches(tpl, slot, e));
}
// a random look for a new item: only keys that exist for the body types we have
function rollLook(cat, tpl, slot, rnd) {
  const c = candidates(cat, tpl, 'Male', slot); if (!c.length) return null;
  return c[Math.floor(rnd() * c.length)].key;
}
// sprite id for the body type; null = no export for this item (caller falls back to the placeholder list)
function resolve(cat, tpl, bodyType, slot, look) {
  const c = candidates(cat, tpl, bodyType, slot); if (!c.length) return null;
  const hit = look && c.find(e => e.key === look);
  return (hit || c[(tpl.gradeIdx || 0) % c.length]).id;
}
const has = (cat, tpl) => tpl.slots.some(sl => candidates(cat, tpl, 'Male', sl).length > 0);
module.exports = { has, build, rollLook, resolve, candidates };
