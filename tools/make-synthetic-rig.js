#!/usr/bin/env node
// Writes a small synthetic cc2d-rig export (rig.json, tracks/, items/ atlases) to test the player / validator without Unity.
// Usage: node tools/make-synthetic-rig.js <outDir> [Male|Female]
const fs = require('fs'), path = require('path'), zlib = require('zlib');

const crcT = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc = b => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function png(w, h, rgba) {
  const raw = Buffer.alloc((w * 4 + 1) * h); for (let y = 0; y < h; y++) { raw[y * (w * 4 + 1)] = 0; Buffer.from(rgba.buffer, rgba.byteOffset + y * w * 4, w * 4).copy(raw, y * (w * 4 + 1) + 1); }
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ih = Buffer.alloc(13); ih.writeUInt32BE(w, 0); ih.writeUInt32BE(h, 4); ih[8] = 8; ih[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ih), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// ---- tiny affine helpers: [a,b,c,d,tx,ty] (x' = a x + c y + tx ; y' = b x + d y + ty), y up
const mul = (A, B) => [A[0] * B[0] + A[2] * B[1], A[1] * B[0] + A[3] * B[1], A[0] * B[2] + A[2] * B[3], A[1] * B[2] + A[3] * B[3], A[0] * B[4] + A[2] * B[5] + A[4], A[1] * B[4] + A[3] * B[5] + A[5]];
const trs = (tx, ty, deg) => { const r = deg * Math.PI / 180, c = Math.cos(r), s = Math.sin(r); return [c, s, -s, c, tx, ty]; };
const inv = M => { const det = M[0] * M[3] - M[2] * M[1]; const a = M[3] / det, b = -M[1] / det, c = -M[2] / det, d = M[0] / det; return [a, b, c, d, -(a * M[4] + c * M[5]), -(b * M[4] + d * M[5])]; };

const PPU = 100;
// renderers back -> front (ids = z rank)
const R = [
  { name: 'Mesh_Cape', kind: 'skinned', slot: 'cape' }, { name: 'Arm L', kind: 'sprite', slot: 'bodyskin', tint: 'skin' }, { name: 'Leg L', kind: 'sprite', slot: 'bodyskin', tint: 'skin' },
  { name: 'Leg R', kind: 'sprite', slot: 'bodyskin', tint: 'skin' }, { name: 'Body', kind: 'sprite', slot: 'bodyskin', tint: 'skin' }, { name: 'Armor Body', kind: 'sprite', slot: 'armor', tint: null },
  { name: 'Head', kind: 'sprite', slot: 'bodyskin', tint: 'skin' }, { name: 'Hair S', kind: 'sprite', slot: 'hair', tint: 'slot' }, { name: 'Arm R', kind: 'sprite', slot: 'bodyskin', tint: 'skin' },
  { name: 'Weapon R', kind: 'sprite', slot: 'mainhand', tint: null }, { name: 'Weapon L', kind: 'sprite', slot: 'offhand', tint: null }, { name: 'Shield F', kind: 'sprite', slot: 'offhand', tint: null },
].map((r, id) => ({ id, path: 'Root/' + r.name, tint: null, ...r }));
const ID = Object.fromEntries(R.map(r => [r.name, r.id]));
// sprite sizes in px and pivots (bottom-left origin)
const SZ = { 'Arm L': [18, 70, 9, 66], 'Leg L': [20, 80, 10, 76], 'Leg R': [20, 80, 10, 76], Body: [56, 80, 28, 40], 'Armor Body': [60, 84, 30, 42], Head: [40, 44, 20, 22], 'Hair S': [46, 30, 23, 8], 'Arm R': [18, 70, 9, 66], 'Weapon R': [10, 90, 5, 12], 'Weapon L': [10, 90, 5, 12], 'Shield F': [44, 52, 22, 26] };

function pose(clip, t) {                      // returns world matrices (units) per renderer + 2 cape bones
  const ph = t * 2 * Math.PI;
  let bodyY = 1.0, armR = 10, armL = -10, legL = 0, legR = 0, root = [1, 0, 0, 1, 0, 0], capeSwing = 4 * Math.sin(ph), headTilt = 0;
  switch (clip) {
    case 'Idle': bodyY += 0.012 * Math.sin(ph); armR = 8 + 3 * Math.sin(ph); armL = -8 - 3 * Math.sin(ph); break;
    case 'Run': legL = 40 * Math.sin(ph); legR = -40 * Math.sin(ph); armR = -40 * Math.sin(ph); armL = 40 * Math.sin(ph); bodyY += 0.03 * Math.abs(Math.sin(ph)); capeSwing = 25 * Math.sin(ph); break;
    case 'Run Back': legL = -40 * Math.sin(ph); legR = 40 * Math.sin(ph); armR = 40 * Math.sin(ph); armL = -40 * Math.sin(ph); capeSwing = -25 * Math.sin(ph); break;
    case 'Hit': headTilt = -18 * Math.sin(Math.min(1, t * 1.5) * Math.PI); root = trs(-0.12 * Math.sin(Math.min(1, t * 2) * Math.PI), 0, 6 * Math.sin(t * Math.PI)); break;
    case 'Die': root = trs(-0.2 * t, 0, 85 * t * t); armR = 40 * t; break;
    case 'Shield Block': armL = -100 * Math.sin(Math.min(1, t * 4) * Math.PI / 2); break;
    default: if (/^Attack/.test(clip)) { const s = Math.min(1, t / 0.9); const sw = s < 0.35 ? -s / 0.35 * 150 : -150 + (s - 0.35) / 0.65 * 190; if (/Off Hand/.test(clip)) armL = sw; else armR = sw; if (/Two|Both/.test(clip)) { armR = sw; armL = sw * 0.9; } if (/Punch/.test(clip)) armR = sw * 0.6; root = trs(0.05 * Math.sin(s * Math.PI), 0, 0); capeSwing = -15 * Math.sin(s * Math.PI); }
  }
  const body = mul(root, trs(0, bodyY, 0)), shoulderR = mul(body, trs(0.31, 0.25, armR)), shoulderL = mul(body, trs(-0.31, 0.25, armL));
  const hipL = mul(root, trs(-0.12, 0.8, legL)), hipR = mul(root, trs(0.12, 0.8, legR)), head = mul(body, trs(0, 0.6, headTilt));
  const M = [];
  M[ID['Arm L']] = mul(shoulderL, trs(0, 0, 0)); M[ID['Leg L']] = hipL; M[ID['Leg R']] = hipR; M[ID.Body] = body; M[ID['Armor Body']] = body; M[ID.Head] = head; M[ID['Hair S']] = mul(head, trs(0, 0.22, 0));
  M[ID['Arm R']] = shoulderR; M[ID['Weapon R']] = mul(shoulderR, trs(0, -0.62, 0)); M[ID['Weapon L']] = mul(shoulderL, trs(0, -0.62, 0)); M[ID['Shield F']] = mul(shoulderL, trs(-0.1, -0.5, 0));
  const bone0 = mul(body, trs(0, 0.3, 0)), bone1 = mul(body, trs(0, -0.1, capeSwing));
  M[ID.Mesh_Cape] = [1, 0, 0, 1, 0, 0];
  return { M, bones: [bone0, bone1] };
}
const CLIPS = [['Idle', 2, true], ['Run', 0.75, true], ['Run Back', 0.75, true], ['Hit', 0.25, false], ['Die', 0.75, false], ['Shield Block', 0.25, false],
  ['Attack Main Hand 1', 0.433, false], ['Attack Main Hand 2', 0.433, false], ['Attack Off Hand 1', 0.433, false], ['Attack Off Hand 2', 0.433, false], ['Attack Two Handed 1', 0.75, false], ['Attack Punch 1', 0.217, false]];
// skeleton nodes (parents first): the hierarchy the body sliders work on
const NODE_DEF = [['Body', -1], ['Leg L', -1], ['Leg R', -1], ['Head', 0], ['Arm L', 0], ['Arm R', 0], ['Armor Body', 0], ['Hair S', 3], ['Weapon L', 4], ['Shield F', 4], ['Weapon R', 5], ['Bone0', 0], ['Bone1', 0]];
const NODE_ID = Object.fromEntries(NODE_DEF.map(([n], i) => [n, i]));
const SEGMENTS = [
  { type: 'Head', symmetrical: true, scaled: [{ node: NODE_ID.Head, def: [1, 1], min: [0.6, 0.6], max: [1.6, 1.6] }], positioned: [] },
  { type: 'Body', symmetrical: false, scaled: [{ node: NODE_ID.Body, def: [1, 1], min: [0.8, 0.8], max: [1.2, 1.2] }], positioned: [] },
  { type: 'UpperLeg', symmetrical: false, scaled: [{ node: NODE_ID['Leg L'], def: [1, 1], min: [1, 0.7], max: [1, 1.3] }, { node: NODE_ID['Leg R'], def: [1, 1], min: [1, 0.7], max: [1, 1.3] }],
    positioned: [{ node: NODE_ID['Leg L'], def: [-0.12, 0.8], sx: 0, minX: [0, 0], maxX: [0, 0], sy: 1, minY: [-0.12, 0.7], maxY: [-0.12, 0.9] }, { node: NODE_ID['Leg R'], def: [0.12, 0.8], sx: 0, minX: [0, 0], maxX: [0, 0], sy: 1, minY: [0.12, 0.7], maxY: [0.12, 0.9] }] },
];
function nodeWorlds(P) { return NODE_DEF.map(([n]) => (n === 'Bone0' ? P.bones[0] : n === 'Bone1' ? P.bones[1] : P.M[ID[n]])); }
const BIND = [inv(pose('Idle', 0).bones[0]), inv(pose('Idle', 0).bones[1])];
// the cape mesh is authored in world space at the bind pose
const CAPE = { verts: [-0.2, 1.4, 0.2, 1.4, -0.2, 0.75, 0.2, 0.75], uvs: [0, 1, 1, 1, 0, 0, 1, 0], tris: [0, 1, 2, 1, 3, 2], bw: [0, 1, -1, 0, -1, 0, -1, 0, 0, 1, -1, 0, -1, 0, -1, 0, 1, 1, -1, 0, -1, 0, -1, 0, 1, 1, -1, 0, -1, 0, -1, 0], bind: { 0: BIND[0], 1: BIND[1] } };

function makeAtlas(sprites) {        // sprites: [{rid, w, h, fn(x,y)->[r,g,b,a], mask?}]  laid out in one row
  const W = sprites.reduce((a, s) => a + s.w + 2, 0), H = Math.max(...sprites.map(s => s.h)) + 2;
  const img = new Uint8Array(W * H * 4), msk = new Uint8Array(W * H * 4); const parts = {}; let x0 = 1;
  for (const s of sprites) {
    for (let y = 0; y < s.h; y++) for (let x = 0; x < s.w; x++) { const o = ((1 + y) * W + x0 + x) * 4, c = s.fn(x, y); img.set(c, o); if (s.mask) msk.set(s.mask(x, y), o); }
    parts[s.rid] = [x0, 1, s.w, s.h, s.pv ? s.pv[0] : s.w / 2, s.pv ? s.pv[1] : s.h / 2, PPU]; x0 += s.w + 2;
  }
  return { W, H, img, msk, parts, hasMask: sprites.some(s => s.mask) };
}
const gray = (g, edge) => (x, y, w, h) => (x < 2 || y < 2 || x >= w - 2 || y >= h - 2) ? [60, 60, 60, 255] : [g, g, g, 255];

function build(outDir, body) {
  body = body || 'Male';
  const rig = { format: 'cc2d-rig', version: 2, exporterBuild: 'synthetic', bodyType: body, fps: 30, ppu: PPU, loadouts: ['none', 'one', 'two', 'oneshield', 'dual'],
    renderers: R.map(r => ({ id: r.id, node: r.kind === 'skinned' ? -1 : NODE_ID[r.name], name: r.name, path: r.path, kind: r.kind, slot: r.slot, tint: r.tint })), bones: [{ id: 0, node: NODE_ID.Bone0, path: 'Root/Bone_Cape0' }, { id: 1, node: NODE_ID.Bone1, path: 'Root/Bone_Cape1' }], nodes: NODE_DEF.map(([n, par], i) => ({ id: i, parent: par, path: 'Root/' + n })), segments: SEGMENTS, meshes: { [ID.Mesh_Cape]: CAPE }, base: { id: 'base', name: 'Base', parts: {} }, slots: [], clips: [], warnings: [] };
  const write = (rel, buf) => { const f = path.join(outDir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, buf); };
  const slot = (id, label, items, extra) => rig.slots.push({ id, label, appearance: false, tab: '', required: false, items, ...extra });
  const sp = (name, fn, mask) => { const [w, h, px, py] = SZ[name]; return { rid: ID[name], w, h, pv: [px, py], fn: (x, y) => fn(x, y, w, h), mask: mask && ((x, y) => mask(x, y, w, h)) }; };
  const item = (slotId, id, sprites, o) => { const a = makeAtlas(sprites); write(`items/${slotId}/${id}.png`, png(a.W, a.H, a.img)); if (a.hasMask) write(`items/${slotId}/${id}_m.png`, png(a.W, a.H, a.msk)); return { id, name: id, package: 'Synth', weaponCategory: '', colorable: a.hasMask ? 3 : 0, defaultColors: a.hasMask ? ['#ffffff', '#ffffff', '#ffffff'] : [], atlas: `items/${slotId}/${id}.png`, mask: a.hasMask ? `items/${slotId}/${id}_m.png` : null, size: [a.W, a.H], parts: a.parts, ...o }; };
  const skinFn = (x, y, w, h) => (x < 2 || y < 2 || x >= w - 2 || y >= h - 2) ? [70, 50, 40, 255] : [235, 235, 235, 255];
  slot('bodyskin', 'Body skin', [item('bodyskin', 'Base_00', ['Arm L', 'Leg L', 'Leg R', 'Body', 'Head', 'Arm R'].map(n => sp(n, skinFn)))], { appearance: true, tab: 'body', required: true });
  slot('hair', 'Hair', [item('hair', '00', [sp('Hair S', (x, y, w, h) => (y < 6 || x < 3 || x > w - 4) ? [50, 50, 50, 255] : [230, 230, 230, 255])])], { appearance: true });
  const armor = (id, g) => item('armor', id, [sp('Armor Body', (x, y, w, h) => (x < 2 || y < 2 || x >= w - 2 || y >= h - 2) ? [40, 40, 40, 255] : [g, g, g, 255], (x, y, w, h) => y < h / 2 ? [255, 0, 0, 255] : (x < w / 3 ? [0, 0, 255, 255] : [0, 255, 0, 255]))]);
  slot('armor', 'Armor', [armor('Fantasy_00', 235), armor('Fantasy_01', 200)]);
  const wpn = (slotId, name, id, cat, shade) => item(slotId, id, [sp(name, (x, y, w, h) => [shade, shade, shade, 255], (x, y, w, h) => y < h * 0.7 ? [255, 0, 0, 255] : [0, 255, 0, 255])], { weaponCategory: cat });
  slot('mainhand', 'MainHand', [wpn('mainhand', 'Weapon R', 'Sword_00', 'OneHanded', 230), wpn('mainhand', 'Weapon R', 'Great_00', 'TwoHanded', 210)]);
  slot('offhand', 'OffHand', [wpn('offhand', 'Weapon L', 'Sword_01', 'OneHanded', 220), item('offhand', 'Shield_00', [sp('Shield F', (x, y, w, h) => [235, 235, 235, 255], (x, y) => [255, 0, 0, 255])], { weaponCategory: 'Shield' })]);
  // cape: one full texture for the mesh
  const cw = 32, ch = 32, cape = new Uint8Array(cw * ch * 4), cm = new Uint8Array(cw * ch * 4);
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) { const o = (y * cw + x) * 4; cape.set([225, 225, 225, 255], o); cm.set(y < ch / 2 ? [255, 0, 0, 255] : [0, 255, 0, 255], o); }
  write('items/cape/Base_00.png', png(cw, ch, cape)); write('items/cape/Base_00_m.png', png(cw, ch, cm));
  slot('cape', 'Cape', [{ id: 'Base_00', name: 'Base 00', package: 'Synth', weaponCategory: '', colorable: 3, defaultColors: ['#ffffff', '#ffffff', '#ffffff'], atlas: 'items/cape/Base_00.png', mask: 'items/cape/Base_00_m.png', size: [cw, ch], parts: { [ID.Mesh_Cape]: [0, 0, cw, ch, 0, 0, 1] } }]);
  // tattoo: stripes over the body skin
  const tw = 56, th = 80, tt = new Uint8Array(tw * th * 4); for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) if (((x + y) >> 3) % 2 === 0) tt.set([255, 255, 255, 255], (y * tw + x) * 4);
  write('items/skindetails/Tattoo_00.png', png(tw, th, tt));
  slot('skindetails', 'Body accessory (tattoo/scar)', [{ id: 'Tattoo_00', name: 'Tattoo 00', package: 'Synth', weaponCategory: '', colorable: 1, defaultColors: ['#ffffff'], atlas: 'items/skindetails/Tattoo_00.png', mask: null, size: [tw, th], parts: { [ID.Body]: [0, 0, tw, th, 28, 40, PPU] } }]);
  // weapon FX: two slash sprites, shown mid-swing in the 'one' / 'dual' loadouts of the attack clips
  { const fa = makeAtlas([{ rid: 0, w: 24, h: 12, pv: [0, 6], fn: () => [255, 255, 255, 200] }, { rid: 1, w: 30, h: 8, pv: [0, 4], fn: () => [200, 230, 255, 200] }]);
    write('fx/fx.png', png(fa.W, fa.H, fa.img)); rig.fx = { count: 1, item: { id: 'fx', name: 'FX', package: 'FX', weaponCategory: '', colorable: 0, defaultColors: [], atlas: 'fx/fx.png', mask: null, size: [fa.W, fa.H], parts: fa.parts } }; }
  // tracks
  const fps = 30;
  for (const [name, len, loop] of CLIPS) {
    const n = Math.max(2, Math.round(len * fps)), m = [], bm = [], ln = [], vis = {}, fxo = {};
    const hasFx = /^Attack/.test(name);
    for (const lo of rig.loadouts) vis[lo] = [];
    if (hasFx) for (const lo of ['one', 'dual']) fxo[lo] = [];
    for (let f = 0; f < n; f++) {
      const P = pose(name, f / n * len / (len) * (loop ? 1 : 1));         // phase 0..1 of the clip
      for (let i = 0; i < R.length; i++) m.push(...(P.M[i] || [1, 0, 0, 1, 0, 0]).map(v => +v.toFixed(4)));
      for (const b of P.bones) bm.push(...b.map(v => +v.toFixed(4)));
      { const W = nodeWorlds(P); NODE_DEF.forEach(([, par], i) => ln.push(...(par < 0 ? W[i] : mul(inv(W[par]), W[i])).map(v => +v.toFixed(5)))); }
      for (const lo of Object.keys(fxo)) { const ph = f / n, si = ph > 0.4 && ph < 0.7 ? (ph < 0.55 ? 0 : 1) : -1; fxo[lo].push(1, 0, 0, 1, +(0.5 + ph * 0.3).toFixed(3), 1.1, si); }
      for (const lo of rig.loadouts) vis[lo].push(R.map(r => {
        if (r.name === 'Weapon R') return lo === 'none' ? '0' : '1'; if (r.name === 'Weapon L') return lo === 'dual' ? '1' : '0'; if (r.name === 'Shield F') return lo === 'oneshield' ? '1' : '0'; return '1';
      }).join(''));
    }
    const file = 'tracks/' + name.replace(/[^A-Za-z0-9_-]/g, '_') + '.json';
    write(file, JSON.stringify({ name, frames: n, length: len, loop, fps, m, bm, ln, vis, ...(hasFx ? { fx: fxo } : {}) }));
    rig.clips.push({ name, frames: n, fps, length: len, loop, file });
  }
  write('rig.json', JSON.stringify(rig));
  return rig;
}
// minimal PNG decoder for files written by png() above (8-bit RGBA, filter 0) - used by tests
function decodePng(buf) {
  let o = 8, w = 0, h = 0; const idat = [];
  while (o < buf.length) { const len = buf.readUInt32BE(o), type = buf.toString('latin1', o + 4, o + 8), d = buf.subarray(o + 8, o + 8 + len); if (type === 'IHDR') { w = d.readUInt32BE(0); h = d.readUInt32BE(4); } if (type === 'IDAT') idat.push(d); o += 12 + len; }
  const raw = zlib.inflateSync(Buffer.concat(idat)), out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) out.set(raw.subarray(y * (w * 4 + 1) + 1, (y + 1) * (w * 4 + 1)), y * w * 4);
  return { w, h, data: out };
}
module.exports = { build, png, decodePng, R, ID, pose, NODE_ID };
if (require.main === module) { const out = process.argv[2]; if (!out) { console.error('usage: make-synthetic-rig.js <outDir> [Male|Female]'); process.exit(2); } const r = build(out, process.argv[3]); console.log('wrote', out, r.renderers.length, 'renderers,', r.clips.length, 'clips'); }
