// Unit tests of the skeletal rig player (public/rig.js) with a fake PIXI + canvas, driven by the synthetic rig from tools/make-synthetic-rig.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const { build, decodePng, ID, pose } = require('../tools/make-synthetic-rig');
const { validateRig } = require('../tools/validate-rig');

// ---- fakes
const canvases = [];
class FakeMatrix { set(a, b, c, d, tx, ty) { Object.assign(this, { a, b, c, d, tx, ty }); return this; } }
class FakeContainer { constructor() { this.scale = { x: 1, y: 1, set(x, y) { this.x = x; this.y = y === undefined ? x : y; } }; this.children = []; this.pivot = { x: 0, y: 0, set(x, y) { this.x = x; this.y = y; } }; } addChild(c) { this.children.push(c); return c; } getLocalBounds() { return { x: -50, y: -200, width: 100, height: 200 }; } destroy() { } }
class FakeSprite { constructor(t) { this.texture = t; this.anchor = { set: (x, y) => { this.anchor.x = x; this.anchor.y = y; } }; this.transform = { setFromMatrix: m => { this.m = { ...m }; } }; this.visible = true; } }
class FakeMesh { constructor(t, v, uv, idx) { this.texture = t; this.vertices = v; this.uvs = uv; this.indices = idx; this.transform = {}; this.geometry = { getBuffer: () => ({ update() { } }) }; } }
global.PIXI = { Container: FakeContainer, Sprite: FakeSprite, SimpleMesh: FakeMesh, Matrix: FakeMatrix, Texture: { from: c => ({ canvas: c, destroy() { } }) } };
global.ImageData = class { constructor(data, w, h) { this.data = data; this.width = w; this.height = h; } };
global.document = { createElement: () => { const c = { width: 0, height: 0, ops: [] }; c.getContext = () => ({ putImageData: id => { c.data = id.data; }, drawImage: (...a) => c.ops.push({ op: c.ctxOp, a }), set globalCompositeOperation(v) { c.ctxOp = v; }, get globalCompositeOperation() { return c.ctxOp; } }); canvases.push(c); return c; } };
require('../public/rig.js');
const { RigAssets, RigHero } = global.Rig;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-'));
build(dir, 'Male');
const assets = () => new RigAssets(JSON.parse(fs.readFileSync(path.join(dir, 'rig.json'), 'utf8')), '', {
  decode: p => decodePng(fs.readFileSync(path.join(dir, p))), loadTrack: async c => JSON.parse(fs.readFileSync(path.join(dir, c.file), 'utf8')),
});
const look = (items, extra) => ({ items: { bodyskin: 'Base_00', hair: '00', armor: 'Fantasy_00', cape: 'Base_00', ...items }, skin: '#ffffff', colors: { hair: '#ffffff' }, ...extra });
const byName = (h, name) => h.objs.find(o => h.A.meta.renderers[o.__rid].name === name);
const close = (a, b, e = 1e-3) => assert.ok(Math.abs(a - b) <= e, `${a} !~ ${b}`);

test('the synthetic export passes the rig validator', () => { const r = validateRig(dir); assert.deepEqual(r.errors, []); });

test('validator catches broken tracks, atlases and meshes', () => {
  const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-bad-')); build(d2, 'Male');
  const rig = JSON.parse(fs.readFileSync(path.join(d2, 'rig.json'), 'utf8'));
  rig.slots[0].items[0].parts[99] = [0, 0, 10, 10, 0, 0, 100]; rig.slots[2].items[0].parts[ID['Armor Body']][2] = 9999; rig.meshes[0].bw.pop(); rig.slots.push({ id: 'x', items: [{ id: 'Bow_00', weaponCategory: 'Bow', parts: {}, atlas: 'nope.png' }] });
  fs.writeFileSync(path.join(d2, 'rig.json'), JSON.stringify(rig));
  const t = JSON.parse(fs.readFileSync(path.join(d2, 'tracks/Idle.json'), 'utf8')); t.m.pop(); fs.writeFileSync(path.join(d2, 'tracks/Idle.json'), JSON.stringify(t));
  fs.unlinkSync(path.join(d2, 'items/hair/00.png'));
  const e = validateRig(d2).errors.join('\n');
  for (const x of ['unknown renderer 99', 'outside the atlas', 'bw length', 'no parts', 'm has', 'missing atlas']) assert.ok(e.includes(x), x + '\n' + e);
});

test('sprites are placed with the exported matrix (y flip, pixel scale) and anchored at the sprite pivot', async () => {
  const A = assets(), h = await RigHero.create(A, look({}));
  await h.play('Idle'); h.pose(0);
  const body = byName(h, 'Body'), P = pose('Idle', 0).M[ID.Body];
  close(body.m.a, P[0]); close(body.m.b, -P[1]); close(body.m.c, -P[2]); close(body.m.d, P[3]); close(body.m.tx, P[4] * 100); close(body.m.ty, -P[5] * 100);
  close(body.anchor.x, 28 / 56); close(body.anchor.y, 1 - 40 / 80);
});

test('clip time interpolates between exported frames and loops', async () => {
  const A = assets(), h = await RigHero.create(A, look({}));
  await h.play('Run'); const T = h.track, R = A.meta.renderers.length, i = ID['Leg L'];
  h.pose(0); const m0 = { ...byName(h, 'Leg L').m };
  h.pose(T.length / T.frames); const m1 = { ...byName(h, 'Leg L').m };
  h.pose(T.length / T.frames / 2); const mid = byName(h, 'Leg L').m;
  close(mid.a, (m0.a + m1.a) / 2, 1e-3); close(mid.tx, (m0.tx + m1.tx) / 2, 1e-2);
  h.pose(T.length + 0.0001); close(byName(h, 'Leg L').m.a, m0.a, 5e-3);        // wrapped back to the start
  assert.equal(T.mf.length, T.frames * R * 6);
});

test('visibility follows the weapon loadout (shield only with sword+shield, second weapon only when dual wielding)', async () => {
  const A = assets();
  let h = await RigHero.create(A, look({ mainhand: 'Sword_00', offhand: 'Shield_00' })); assert.equal(h.loadout, 'oneshield'); await h.play('Idle'); h.pose(0);
  assert.equal(byName(h, 'Shield F').visible, true); assert.equal(byName(h, 'Weapon R').visible, true);
  h = await RigHero.create(A, look({ mainhand: 'Great_00' })); assert.equal(h.loadout, 'two'); await h.play('Idle'); h.pose(0);
  assert.equal(byName(h, 'Weapon R').visible, true); assert.equal(byName(h, 'Shield F'), undefined);
  h = await RigHero.create(A, look({ mainhand: 'Sword_00', offhand: 'Sword_01' })); assert.equal(h.loadout, 'dual'); await h.play('Idle'); h.pose(0);
  assert.equal(byName(h, 'Weapon L').visible, true);
  h = await RigHero.create(A, look({})); assert.equal(h.loadout, 'none'); await h.play('Idle'); h.pose(0); assert.equal(byName(h, 'Weapon R'), undefined);
  assert.equal(RigAssets.loadoutOf(A, { mainhand: 'Sword_00' }), 'one');
});

test('colour mask recolour: three regions take three colours; white = unchanged; hair/skin are tinted', async () => {
  const A = assets();
  let h = await RigHero.create(A, look({}, { itemColors: { armor: { c1: '#ff0000', c2: '#00ff00', c3: '#0000ff' } }, skin: '#ff8000', colors: { hair: '#0000ff' } }));
  const armor = byName(h, 'Armor Body').texture.canvas, W = armor.width, px = (x, y) => Array.from(armor.data.slice((y * W + x) * 4, (y * W + x) * 4 + 3));
  assert.deepEqual(px(40, 10).map(Math.round), [235, 0, 0]);         // region 1 (top) -> red
  assert.deepEqual(px(40, 70).map(Math.round), [0, 235, 0]);         // region 2 (bottom right) -> green
  assert.deepEqual(px(10, 70).map(Math.round), [0, 0, 235]);         // region 3 (bottom left) -> blue
  const body = byName(h, 'Body').texture.canvas, bp = (body.data.slice((20 * body.width + 20) * 4, (20 * body.width + 20) * 4 + 3));
  assert.deepEqual(Array.from(bp).map(Math.round), [255, Math.round(Math.min(255, 235 * 2 * 128 / 255)), 0]);   // skin tint has x2 gain (clamped)
  const hair = byName(h, 'Hair S').texture.canvas, hp = hair.data.slice((15 * hair.width + 20) * 4, (15 * hair.width + 20) * 4 + 3);
  assert.deepEqual(Array.from(hp).map(Math.round), [0, 0, 255]);
  h = await RigHero.create(A, look({}));                              // default colours (white): unchanged
  const a2 = byName(h, 'Armor Body').texture.canvas; assert.deepEqual(Array.from(a2.data.slice((10 * a2.width + 40) * 4, (10 * a2.width + 40) * 4 + 3)), [235, 235, 235]);
});

test('tattoo is drawn over the skin sprite only where the skin has pixels (source-atop), tinted by its colour', async () => {
  canvases.length = 0;
  const A = assets(), h = await RigHero.create(A, look({ skindetails: 'Tattoo_00' }, { itemColors: { skindetails: { c1: '#ff0000' } } }));
  const sk = byName(h, 'Body').texture.canvas, ov = sk.ops.find(o => o.op === 'source-atop');
  assert.ok(ov, 'overlay drawn with source-atop');
  const tc = ov.a[0]; assert.deepEqual(Array.from(tc.data.slice(0, 3)), [255, 0, 0]);        // white stripe tinted red
});

test('cape: laid out from its UVs as a hanging panel (the exported spring-bone skin collapses edge-on), a swinging bone moves the bottom vertices only', async () => {
  const A = assets(), h = await RigHero.create(A, look({}));
  await h.play('Idle'); h.pose(0);
  const cape = byName(h, 'Mesh_Cape'), n = cape.vertices.length / 2, ys = [];
  for (let i = 0; i < n; i++) { assert.ok(Number.isFinite(cape.vertices[i * 2]) && Number.isFinite(cape.vertices[i * 2 + 1])); ys.push(cape.vertices[i * 2 + 1]); }
  assert.ok(Math.max(...ys) - Math.min(...ys) > 100, 'the panel has height');          // not collapsed into a line
  const xs0 = Array.from(cape.vertices).filter((_, i) => i % 2 === 0); assert.ok(Math.max(...xs0) - Math.min(...xs0) > 50, 'and width');
  const top0 = cape.vertices.slice(), topIdx = ys.indexOf(Math.min(...ys)), botIdx = ys.indexOf(Math.max(...ys));
  await h.play('Run', { fade: 0 }); h.pose(0.1);
  assert.ok(Math.abs(cape.vertices[botIdx * 2] - top0[botIdx * 2]) > 0 || Math.abs(cape.vertices[topIdx * 2] - top0[topIdx * 2]) < 6);
  assert.ok(cape.texture.canvas.width === 32 && cape.uvs[1] === 0);          // v flipped for the top-left image origin
});

test('one-shot clips call onEnd and hold the last pose; unknown clips are reported', async () => {
  const A = assets(), h = await RigHero.create(A, look({}));
  let ended = 0; assert.equal(await h.play('Attack Main Hand 1', { once: true, hold: false, onEnd: () => ended++ }), true);
  h.tick(0.2); assert.equal(ended, 0); h.tick(0.5); assert.equal(ended, 1); h.tick(0.5); assert.equal(ended, 1);
  assert.equal(await h.play('Nope'), false); assert.equal(h.has('Die'), true); assert.equal(h.has('Nope'), false);
});

test('ground() puts the feet at the origin and clones are independent', async () => {
  const A = assets(), h = await RigHero.create(A, look({})); await h.play('Idle'); h.pose(0); h.ground();
  assert.equal(h.root.pivot.y, 0); assert.equal(h.root.pivot.x, 0);            // fake bounds: centred x, bottom y=0
  const h2 = await RigHero.create(A, look({ mainhand: 'Great_00' })); assert.notEqual(h.objs.length, h2.objs.length);
  h2.destroy(); assert.equal(h2.objs.length, 0);
});

test('clip change cross-fades from the previous pose to the new one over the fade time', async () => {
  const A = assets(), h = await RigHero.create(A, look({}));
  await h.load('Idle'); await h.load('Run');
  await h.play('Idle'); h.pose(0.3); const idlePose = Array.from(h._cur);
  await h.play('Run', { fade: 0.2 }); h.pose(0);
  assert.deepEqual(Array.from(h._cur), idlePose);                              // first frame of the new clip == where the old one was (no pop)
  h.tick(0.1); h.tick(0.1);                                                    // fade finished
  assert.equal(h._fade, 0);
  h.pose(h.t); const run = Array.from(h._cur); h.pose(h.t);                    // after the fade the pose is the pure Run pose
  assert.deepEqual(Array.from(h._cur), run);
  await h.play('Hit', { fade: 0 }).catch(() => 0);
});

test('facial emote swaps the sprite of the renderer for a moment and restores it', async () => {
  const A = assets(), hair = A.meta.slots.find(s => s.id === 'hair').items[0];
  A.meta.emotes = { Hurt: { hair: { ...hair, id: 'emo_Hurt_hair' } } };          // reuse a hair sprite as the "hurt" face part
  const h = await RigHero.create(A, look({}));
  assert.ok(h.emotes.Hurt && h.emotes.Hurt.length >= 1);
  const o = h.objs.find(x => x.__rid === h.emotes.Hurt[0].rid), before = o.texture;
  assert.equal(h.emote('Hurt', 0), true); assert.notEqual(o.texture, before);
  h.emote(null); assert.equal(o.texture, before);
  assert.equal(h.emote('Nope', 0), false);
});

test('weapon FX: slash sprites follow the recorded sprite swaps and only appear in the loadouts that have them', async () => {
  const A = assets(), h = await RigHero.create(A, look({ mainhand: 'Sword_00' }));
  assert.equal(h.fx.length, 1);
  await h.load('Attack Main Hand 1'); await h.play('Attack Main Hand 1', { fade: 0 });
  h.pose(0); assert.equal(h.fx[0].visible, false);                                    // wind-up: no slash yet
  const len = A.clipByName.get('Attack Main Hand 1').length;
  h.pose(len * 0.5); assert.equal(h.fx[0].visible, true); const first = h.fx[0].texture;
  h.pose(len * 0.7); assert.equal(h.fx[0].visible, true); assert.notEqual(h.fx[0].texture, first);   // sprite swapped
  h.pose(len * 0.9); assert.equal(h.fx[0].visible, false);
  const h2 = await RigHero.create(A, look({ mainhand: 'Great_00' })); await h2.play('Attack Main Hand 1', { fade: 0 }); h2.pose(len * 0.5);
  assert.equal(h2.fx[0].visible, false);                                              // two-hander: this clip has no FX recorded for it
});

// ---- body sliders (skeleton format v2): forward kinematics over the local matrices + CC2D segment maths
const mat = h => name => { const o = byName(h, name); return o && o.m ? o.m : null; };
test('forward kinematics with no slider change reproduces the baked world matrices', async () => {
  const A = assets(), h = await RigHero.create(A, look({}));
  await h.load('Run'); await h.play('Run', { fade: 0 }); h.pose(0.3);
  const base = Array.from(h._cur), baseB = Array.from(h._curB);
  h._mods = new Array(A.meta.nodes.length).fill(null);                         // force the FK path with identity modifiers
  h.pose(0.3);
  for (let i = 0; i < base.length; i++) { if (A.meta.renderers[Math.floor(i / 6)].kind === 'skinned') continue; close(h._cur[i], base[i], 2e-3); }
  for (let i = 0; i < baseB.length; i++) close(h._curB[i], baseB[i], 2e-3);
});

test('head slider scales the head and carries its children (hair); symmetrical segments force x = y', async () => {
  const A = assets(), mk = sl => RigHero.create(A, look({}, { sliders: sl }));
  const d = await mk(null), big = await mk({ Head: [1, 0.5] });                  // y ignored: Head is symmetrical -> 1.6x both
  for (const h of [d, big]) { await h.load('Idle'); await h.play('Idle', { fade: 0 }); h.pose(0); }
  const head = h => byName(h, 'Head').m, hair = h => byName(h, 'Hair S').m;
  close(head(big).a / head(d).a, 1.6, 1e-3); close(head(big).d / head(d).d, 1.6, 1e-3);
  const dy = (hair(big).ty - head(big).ty) / (hair(d).ty - head(d).ty); close(dy, 1.6, 0.02);   // the hair offset inside the head grows with it
  const body = h => byName(h, 'Body').m; close(body(big).a, body(d).a, 1e-6);   // nothing else changes
});

test('body slider rescales the whole upper body, upper-leg slider moves the hip (positioned object)', async () => {
  const A = assets(), mk = sl => RigHero.create(A, look({}, { sliders: sl }));
  const d = await mk(null), wide = await mk({ Body: [1, 0.5] }), longLeg = await mk({ UpperLeg: [0.5, 1] });
  for (const h of [d, wide, longLeg]) { await h.load('Idle'); await h.play('Idle', { fade: 0 }); h.pose(0); }
  const m = (h, n) => byName(h, n).m;
  close(m(wide, 'Body').a / m(d, 'Body').a, 1.2, 1e-3); close(m(wide, 'Body').d / m(d, 'Body').d, 1, 1e-3);     // width only
  close(m(wide, 'Arm R').tx / m(d, 'Arm R').tx, 1.2, 0.05);                                                         // arms are on the body: wider shoulders
  assert.ok(m(longLeg, 'Leg L').ty < m(d, 'Leg L').ty - 1);                                                          // hip moved up (Pixi y is down)
  close(m(longLeg, 'Leg L').d / m(d, 'Leg L').d, 1.3, 1e-3);
});

test('setSliders rebuilds the pose without rebuilding sprites; unknown / default values do nothing', async () => {
  const A = assets(), h = await RigHero.create(A, look({}));
  await h.load('Idle'); await h.play('Idle', { fade: 0 }); h.pose(0); const a0 = byName(h, 'Head').m.a, n = h.objs.length;
  assert.equal(h.setSliders({ Head: [0.5, 0.5], Nope: [1, 1] }), true); close(byName(h, 'Head').m.a, a0, 1e-9);
  h.setSliders({ Head: [0, 0] }); close(byName(h, 'Head').m.a / a0, 0.6, 1e-3);
  h.setSliders(null); close(byName(h, 'Head').m.a, a0, 1e-9); assert.equal(h.objs.length, n);
});

test('overall size multiplier (bosses) scales the hero root', async () => {
  const A = assets(), h = await RigHero.create(A, look({}, { scale: 1.8 }));
  assert.equal(h.root.scale.x, 1.8);
});
