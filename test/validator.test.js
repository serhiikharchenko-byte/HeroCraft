const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const { validate, parity } = require('../tools/validate-export');

function png(w, h) { const b = Buffer.alloc(33); b.writeUInt32BE(0x89504e47, 0); b.writeUInt32BE(0x0d0a1a0a, 4); b.writeUInt32BE(13, 8); b.write('IHDR', 12); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b; }
function make(mut) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exp-'));
  const rel = 'items/armor/A_00/Default_d1.png', mrel = 'items/armor/A_00/Default_d1_mask.png';
  fs.mkdirSync(path.join(dir, 'items/armor/A_00'), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), png(1024, 128)); fs.writeFileSync(path.join(dir, mrel), png(1024, 128));
  const m = { format: 'cc2d-layers', version: 4, exporterBuild: 'x', bodyType: 'Male', frame: { width: 128, height: 128 }, columns: 8, rows: 1, bands: ['d1'],
    animations: ['Default', 'Attack_Main_Hand_1', 'Hit', 'Die', 'Walk'].map(n => ({ name: n, frames: 8 })),
    layers: [{ id: 'armor_d1', slot: 'armor', band: 'd1' }],
    slots: [{ id: 'armor', required: false, items: [{ id: 'A_00', layers: ['armor_d1'], files: { armor_d1: { Default: rel } }, colorable: 3, defaultColors: ['#fff', '#fff', '#fff'], masks: { armor_d1: { Default: mrel } } }] }], warnings: [] };
  if (mut) mut(m, dir);
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(m));
  return path.join(dir, 'manifest.json');
}

test('a good export passes', () => { const r = validate(make()); assert.deepEqual(r.errors, []); });
test('missing file, wrong size, bad layer, duplicate and missing masks are errors', () => {
  const r = validate(make((m, dir) => {
    const it = m.slots[0].items[0];
    fs.writeFileSync(path.join(dir, 'items/armor/A_00/Default_d1.png'), png(512, 128));
    it.files.armor_d1.Hit = 'items/nope.png'; it.layers.push('ghost'); it.masks = {}; it.defaultColors = ['#fff'];
    m.slots[0].items.push({ ...it, masks: { armor_d1: {} } });
  }));
  const t = r.errors.join('\n');
  for (const x of ['expected 1024x128', 'missing file', 'unknown layer ghost', 'no masks', 'defaultColors length', 'duplicate item']) assert.ok(t.includes(x), x + '\n' + t);
});
test('bows/guns are rejected; empty slots and old builds are flagged', () => {
  const r = validate(make((m) => { m.slots[0].items[0].weaponCategory = 'Bow'; m.exporterBuild = ''; m.slots.push({ id: 'cape', items: [] }); m.warnings = ['Slot cape exported NOTHING']; }));
  assert.ok(r.errors.some(e => /bows\/guns/.test(e)));
  assert.ok(r.warnings.some(w => /exporterBuild/.test(w)) && r.warnings.some(w => /cape: 0 items/.test(w)) && r.warnings.some(w => /exporter: Slot cape/.test(w)));
});
test('missing clips warn; bad format errors; parity detects gender gaps', () => {
  const r = validate(make((m) => { m.animations = [{ name: 'Default', frames: 8 }]; }));
  assert.ok(r.warnings.some(w => /no death clip/.test(w)));
  assert.ok(validate(make(m => { m.format = 'x'; })).errors.some(e => /format/.test(e)));
  const a = validate(make()), b = validate(make(m => { m.bodyType = 'Female'; m.slots[0].items[0].id = 'B_00'; }));
  assert.equal(parity(a, b).length, 2);
});
test('the real user manifest (r5) validates structurally except missing PNGs', () => {
  const r = validate(path.join(__dirname, 'fixtures/manifest.male.json'));
  assert.ok(r.errors.every(e => /missing file/.test(e)));
  assert.ok(r.warnings.some(w => /cape: 0 items/.test(w)));
});
