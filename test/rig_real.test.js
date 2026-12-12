// The committed real export (public/assets/<body>/rig) must stay valid and complete: catches a bad re-export before it is deployed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), path = require('path');
const { validateRig } = require('../tools/validate-rig');
const { toManifest } = require('../public/rigmanifest');
const catalogue = require('../src/catalogue');

for (const bt of ['male', 'female']) {
  const dir = path.join(__dirname, '..', 'public', 'assets', bt, 'rig');
  if (!fs.existsSync(path.join(dir, 'rig.json'))) continue;
  test(`real rig export (${bt}) validates`, () => {
    const r = validateRig(dir); assert.deepEqual(r.errors, []);
  });
  test(`real rig export (${bt}) feeds the server catalogue: every equipment slot has items, no bows/guns`, () => {
    const man = toManifest(JSON.parse(fs.readFileSync(path.join(dir, 'rig.json'), 'utf8')));
    const cat = catalogue.build({ Male: man });
    for (const slot of ['helmet', 'armor', 'pants', 'boots', 'gloves', 'mainhand', 'offhand']) assert.ok(cat.Male[slot].length > 5, slot + ' has items');
    assert.ok(cat.Male.mainhand.some(e => e.kind === 'one') && cat.Male.mainhand.some(e => e.kind === 'two'), 'one- and two-handed weapons');
    assert.ok(cat.Male.offhand.some(e => e.kind === 'shield'), 'shields');
    for (const s of man.slots) for (const it of s.items) assert.ok(!/bow|gun|rifle|pistol/i.test(it.id), it.id);
    assert.ok(man.slots.find(s => s.id === 'skindetails').items.length > 0, 'tattoos / scars');
    assert.ok(!man.slots.some(s => s.id === 'bodyskin'), 'body skin is not a choice');
  });
}
