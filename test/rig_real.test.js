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
  test(`real rig export (${bt}) feeds the server catalogue: every equipment slot has items, ranged weapons never match a weapon family`, () => {
    const man = toManifest(JSON.parse(fs.readFileSync(path.join(dir, 'rig.json'), 'utf8')));
    const cat = catalogue.build({ Male: man });
    for (const slot of ['helmet', 'armor', 'pants', 'boots', 'gloves', 'mainhand', 'offhand']) assert.ok(cat.Male[slot].length > 5, slot + ' has items');
    assert.ok(cat.Male.mainhand.some(e => e.kind === 'one') && cat.Male.mainhand.some(e => e.kind === 'two'), 'one- and two-handed weapons');
    assert.ok(cat.Male.offhand.some(e => e.kind === 'shield'), 'shields');
    for (const s of man.slots) for (const it of s.items) if (/bow|gun|rifle|pistol/i.test(it.id)) assert.equal(catalogue.build({ Male: man }).Male[s.id].find(e => e.id === it.id).kind, null, it.id + ' must have no kind (the game never draws it)');
    assert.ok(man.slots.find(s => s.id === 'skindetails').items.length > 0, 'tattoos / scars');
    assert.ok(!man.slots.some(s => s.id === 'bodyskin'), 'body skin is not a choice');
  });
}

// forward kinematics must reproduce the baked bone / renderer worlds on the real data (cape spring bones are 3D rotated and need repairLocals)
for (const bt of ['male', 'female']) {
  const dir = path.join(__dirname, '..', 'public', 'assets', bt, 'rig');
  if (!fs.existsSync(path.join(dir, 'rig.json'))) continue;
  test(`real rig (${bt}): composing the local matrices gives the baked poses`, () => {
    const { repairLocals } = require('../public/rig.js').Rig || globalThis.Rig;
    const M = JSON.parse(fs.readFileSync(path.join(dir, 'rig.json'), 'utf8'));
    if (!M.nodes) return;
    const mul = (a, b) => [a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1], a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3], a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5]];
    for (const clip of ['Run', 'Attack Two Handed 1', 'Die']) {
      const c = M.clips.find(x => x.name === clip); if (!c) continue;
      const t = require('../tools/trackfile').readTrack(dir, c.file); t.mf = Float32Array.from(t.m); t.bmf = Float32Array.from(t.bm); t.lnf = Float32Array.from(t.ln);
      repairLocals(M, t);
      const N = M.nodes.length, B = M.bones.length, R = M.renderers.length; let worst = 0;
      for (let f = 0; f < t.frames; f++) {
        const W = []; for (let n = 0; n < N; n++) { const q = (f * N + n) * 6, l = Array.from(t.lnf.slice(q, q + 6)), p = M.nodes[n].fk !== undefined ? M.nodes[n].fk : M.nodes[n].parent; W[n] = p < 0 ? l : mul(W[p], l); }
        M.bones.forEach((b, i) => { for (let k = 0; k < 6; k++) worst = Math.max(worst, Math.abs(t.bmf[(f * B + i) * 6 + k] - W[b.node][k])); });
        M.renderers.forEach((r, i) => { if (r.node >= 0) for (let k = 0; k < 6; k++) worst = Math.max(worst, Math.abs(t.mf[(f * R + i) * 6 + k] - W[r.node][k])); });
      }
      assert.ok(worst < 0.05, `${bt} ${clip}: worst FK error ${worst}`);
    }
  });
}
