// Checks enemy / boss content against the exported catalogue (items must exist for their body type, colours must be hex).
// Used by the app at start-up (warnings), by the tests (must be empty) and mirrored by the enemy editor.
const HEX = /^#[0-9a-fA-F]{6}$/;
function bossProblems(content, manifests) {
  const out = [];
  for (const b of Object.values(content.bossById)) {
    const a = b.appearance || {}, tag = `boss ${b.id}`;
    if (!['Male', 'Female'].includes(a.body)) out.push(`${tag}: body must be Male or Female`);
    if (!HEX.test(a.skin || '')) out.push(`${tag}: bad skin colour`);
    for (const [k, v] of Object.entries(a.colors || {})) if (!HEX.test(v)) out.push(`${tag}: bad colour ${k}`);
    for (const [slot, c] of Object.entries(a.itemColors || {})) for (const k of ['c1', 'c2', 'c3']) if (c[k] !== undefined && !HEX.test(c[k])) out.push(`${tag}: bad item colour ${slot}.${k}`);
    const man = manifests && manifests[a.body]; if (!man) continue;
    for (const [slot, id] of Object.entries(a.items || {})) {
      const s = man.slots.find(x => x.id === slot);
      if (!s) out.push(`${tag}: unknown slot ${slot}`); else if (!s.items.some(i => i.id === id)) out.push(`${tag}: item ${slot}/${id} is not in the ${a.body} export`);
    }
    if (a.items && a.items.mainhand && a.items.offhand) {                      // a two-hander cannot be combined with an off-hand item
      const m = man.slots.find(x => x.id === 'mainhand'), it = m && m.items.find(i => i.id === a.items.mainhand);
      if (it && it.weaponCategory === 'TwoHanded') out.push(`${tag}: a two-handed weapon cannot have an off-hand item`);
    }
  }
  return out;
}
module.exports = { bossProblems };
