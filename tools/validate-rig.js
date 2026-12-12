#!/usr/bin/env node
// Validates a cc2d-rig export folder (rig.json + tracks + atlases). Usage: node tools/validate-rig.js <dir>... [--strict]
const fs = require('fs'), path = require('path');
const { pngSize } = require('./validate-export');

function validateRig(dir) {
  const errors = [], warnings = [], info = [];
  const rp = path.join(dir, 'rig.json'); let rig;
  try { rig = JSON.parse(fs.readFileSync(rp, 'utf8')); } catch (e) { return { errors: ['rig.json unreadable: ' + e.message], warnings, info }; }
  if (rig.format !== 'cc2d-rig') errors.push('format must be "cc2d-rig"');
  if (rig.version !== 1) errors.push('unsupported version ' + rig.version);
  if (!rig.exporterBuild) warnings.push('no exporterBuild');
  const R = rig.renderers || [], B = (rig.bones || []).length, LO = rig.loadouts || [];
  if (!R.length) errors.push('no renderers');
  R.forEach((r, i) => { if (r.id !== i) errors.push(`renderer #${i} has id ${r.id} (ids must be 0..n-1 in draw order)`); if (!['sprite', 'skinned'].includes(r.kind)) errors.push(`renderer ${r.id} ${r.path}: unsupported kind ${r.kind}`); });
  if (!(rig.ppu > 0)) errors.push('ppu missing');
  for (const lo of ['none', 'one', 'two', 'oneshield', 'dual']) if (!LO.includes(lo)) errors.push('loadout missing: ' + lo);
  // meshes
  for (const r of R.filter(r => r.kind === 'skinned')) {
    const m = (rig.meshes || {})[r.id]; if (!m) { errors.push(`skinned renderer ${r.id} (${r.path}) has no mesh`); continue; }
    const n = m.verts.length / 2;
    if (m.uvs.length !== n * 2) errors.push(`mesh ${r.id}: uvs length`); if (m.bw.length !== n * 8) errors.push(`mesh ${r.id}: bw length ${m.bw.length} != ${n * 8}`);
    if (m.tris.length % 3 || m.tris.some(t => t < 0 || t >= n)) errors.push(`mesh ${r.id}: bad triangle indices`);
    for (let i = 0; i < n; i++) for (let j = 0; j < 4; j++) { const b = m.bw[i * 8 + j * 2], w = m.bw[i * 8 + j * 2 + 1]; if (w > 0 && (b < 0 || b >= B)) errors.push(`mesh ${r.id}: vertex ${i} uses missing bone ${b}`); if (w > 0 && !m.bind[b]) errors.push(`mesh ${r.id}: no bind pose for bone ${b}`); }
    if (!errors.length && m.verts.some(v => !isFinite(v))) errors.push(`mesh ${r.id}: non-finite vertices`);
  }
  // tracks
  const clipNames = (rig.clips || []).map(c => c.name);
  if (!clipNames.length) errors.push('no clips');
  const need = [['Idle', /idle/i], ['Run/Walk', /^(run|walk)(?! back)/i], ['Hit', /^hit/i], ['Die', /^(die|death)/i], ['Attack', /^attack/i]];
  for (const [n, re] of need) if (!clipNames.some(c => re.test(c))) warnings.push('no ' + n + ' clip');
  for (const [n, re] of [['Attack Main Hand', /attack main hand/i], ['Attack Off Hand', /attack off hand/i], ['Attack Two Handed', /attack two handed/i], ['Attack Punch', /attack punch/i], ['Run Back/Walk Back', /(run|walk) back/i], ['Shield Block', /shield block/i]]) if (!clipNames.some(c => re.test(c))) warnings.push('no "' + n + '" clips (the player falls back to simpler animations)');
  let frames = 0;
  for (const c of rig.clips || []) {
    const f = path.join(dir, c.file || ''); let t; try { t = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { errors.push(`clip ${c.name}: cannot read ${c.file}`); continue; }
    frames += t.frames;
    if (t.m.length !== t.frames * R.length * 6) errors.push(`clip ${c.name}: m has ${t.m.length} numbers, expected ${t.frames * R.length * 6}`);
    if ((t.bm || []).length !== t.frames * B * 6) errors.push(`clip ${c.name}: bm has ${(t.bm || []).length} numbers, expected ${t.frames * B * 6}`);
    if (t.m.some(v => !isFinite(v))) errors.push(`clip ${c.name}: non-finite matrix value`);
    for (const [lo, a] of Object.entries(t.fx || {})) { const F = (rig.fx && rig.fx.count) || 0; if (!F || a.length !== t.frames * F * 7) errors.push(`clip ${c.name}: fx track for ${lo} has ${a.length} numbers, expected frames*${F}*7`); else { const nsp = Object.keys(rig.fx.item.parts || {}).length; for (let q = 6; q < a.length; q += 7) if (a[q] >= nsp) { errors.push(`clip ${c.name}: fx sprite index ${a[q]} out of range`); break; } } }
    for (const lo of LO) { const v = (t.vis || {})[lo]; if (!v || v.length !== t.frames || v.some(s => s.length !== R.length)) errors.push(`clip ${c.name}: visibility for loadout ${lo} is malformed`); }
    if (t.frames > 1 && !(t.length > 0)) errors.push(`clip ${c.name}: length must be > 0`);
    if (c.frames !== t.frames) errors.push(`clip ${c.name}: rig.json says ${c.frames} frames, track has ${t.frames}`);
  }
  // items / atlases
  let items = 0, crops = 0, pivotOut = 0; const bySlot = {};
  const checkItem = (slotId, it) => {
    items++; const key = slotId + '/' + it.id;
    if (/bow|gun|rifle/i.test(it.id) || /bow|gun|rifle/i.test(it.weaponCategory || '')) errors.push(`${key}: bows/guns must not be exported`);
    const parts = Object.entries(it.parts || {}); if (slotId !== 'base' && !parts.length) { errors.push(`${key}: no parts`); return; } if (!parts.length) return;
    const ap = path.join(dir, it.atlas || ''); const s = fs.existsSync(ap) ? pngSize(ap) : null; if (!s) { errors.push(`${key}: missing atlas ${it.atlas}`); return; }
    if (it.size && (it.size[0] !== s.w || it.size[1] !== s.h)) errors.push(`${key}: atlas is ${s.w}x${s.h}, rig.json says ${it.size}`);
    if (it.mask) { const ms = pngSize(path.join(dir, it.mask)); if (!ms) errors.push(`${key}: missing mask ${it.mask}`); else if (ms.w !== s.w || ms.h !== s.h) errors.push(`${key}: mask size differs from atlas`); }
    if (it.colorable && slotId !== 'skindetails' && !it.mask) warnings.push(`${key}: colorable=${it.colorable} but no mask file (recolouring will do nothing)`);
    if ((it.defaultColors || []).length !== (it.colorable || 0)) errors.push(`${key}: defaultColors length != colorable`);
    for (const [rid, e] of parts) {
      crops++; const r = R[+rid]; if (!r) { errors.push(`${key}: part for unknown renderer ${rid}`); continue; }
      const [x, y, w, h, , , ppu] = e; if (x < 0 || y < 0 || x + w > s.w || y + h > s.h) errors.push(`${key}: rect of renderer ${rid} is outside the atlas`);
      if (!(ppu > 0)) errors.push(`${key}: ppu of renderer ${rid}`);
      if (slotId !== 'skindetails' && (e[4] > w + 1 || e[5] > h + 1 || e[4] < -1 || e[5] < -1)) pivotOut++;
      if (slotId !== 'base' && slotId !== 'skindetails' && r.slot !== slotId) warnings.push(`${key}: renderer ${rid} (${r.path}) belongs to slot ${r.slot}`);
    }
  };
  checkItem('base', rig.base || { id: 'base', parts: {} });
  for (const sl of rig.slots || []) {
    bySlot[sl.id] = (sl.items || []).length; const ids = new Set();
    for (const it of sl.items || []) { if (ids.has(it.id)) errors.push(`duplicate item ${sl.id}/${it.id}`); ids.add(it.id); checkItem(sl.id, it); }
    if (!(sl.items || []).length) (sl.required ? errors : warnings).push(`slot ${sl.id} has no items`);
  }
  for (const w of rig.warnings || []) warnings.push('exporter: ' + w);
  const emo = Object.entries(rig.emotes || {}); info.push(`emotes: ${emo.length ? emo.map(([n, per]) => n + '(' + Object.keys(per).join('/') + ')').join(' ') : 'none (export with rig4+ to get blink / hurt / attack faces)'}`);
  if (rig.fx) { const fa = rig.fx.item && rig.fx.item.atlas; if (!fa || !pngSize(path.join(dir, fa))) errors.push('fx atlas missing'); info.push('weapon FX sprites: ' + Object.keys((rig.fx.item || {}).parts || {}).length); } else info.push('weapon FX: none');
  if (pivotOut > crops * 0.15) errors.push(`${pivotOut} of ${crops} sprites have a pivot outside their rect: exported with an old exporter (before rig3), sprites would be misplaced - re-export`);
  info.push(`renderers: ${R.length}  bones: ${B}  clips: ${clipNames.length} (${frames} frames)  items: ${items}  sprites: ${crops}`, 'per slot: ' + Object.entries(bySlot).map(([k, v]) => k + '=' + v).join(' '));
  return { errors, warnings, info, rig, bodyType: rig.bodyType };
}
module.exports = { validateRig };
if (require.main === module) {
  const args = process.argv.slice(2), strict = args.includes('--strict'), dirs = args.filter(a => !a.startsWith('--'));
  if (!dirs.length) { console.error('usage: validate-rig.js <dir>... [--strict]'); process.exit(2); }
  let bad = false;
  for (const d of dirs) { const r = validateRig(d); console.log(`\n== ${d} (${r.bodyType || '?'}) ==`); r.info.forEach(x => console.log('  ' + x)); r.warnings.forEach(x => console.log('  WARN  ' + x)); r.errors.forEach(x => console.log('  ERROR ' + x)); if (r.errors.length || (strict && r.warnings.length)) bad = true; }
  console.log(bad ? '\nFAILED' : '\nOK'); process.exit(bad ? 1 : 0);
}
