// Hero Craft skeletal rig player (format cc2d-rig v1, see docs/RIG_FORMAT.md).
// A hero = ~50 small sprites + 2 skinned meshes, moved by per-clip matrix tracks. No PNG per clip.
// Recolouring (CC2D colour masks, skin / hair tint, tattoos) is baked ONCE per sprite on the CPU, so there are no filters at runtime.
(function (g) {
  'use strict';
  const jget = async u => { const r = await fetch(u); if (!r.ok) throw new Error(u + ' -> ' + r.status); return r.json(); };
  const loadImg = u => new Promise((res, rej) => { const i = new Image(); i.crossOrigin = 'anonymous'; i.onload = () => res(i); i.onerror = () => rej(new Error('image ' + u)); i.src = u; });
  const hexRgb = h => { const m = /^#?([0-9a-f]{6})$/i.exec(h || ''); const n = m ? parseInt(m[1], 16) : 0xffffff; return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };
  const mulAff = (A, B) => [A[0] * B[0] + A[2] * B[1], A[1] * B[0] + A[3] * B[1], A[0] * B[2] + A[2] * B[3], A[1] * B[2] + A[3] * B[3], A[0] * B[4] + A[2] * B[5] + A[4], A[1] * B[4] + A[3] * B[5] + A[5]];

  class RigAssets {
    constructor(meta, dir, opts) {
      this.meta = meta; this.dir = dir || ''; this.k = meta.ppu || 100; this.opts = opts || {};
      this.atlas = new Map(); this.tracks = new Map(); this.ready = new Map();
      this.clipByName = new Map(meta.clips.map(c => [c.name, c]));
      this.slot = new Map(meta.slots.map(s => [s.id, s]));
    }
    static async load(dir, opts) { return new RigAssets(await jget(dir + 'rig.json'), dir, opts); }
    item(slotId, id) { if (slotId === 'base') return this.meta.base; const s = this.slot.get(slotId); return s && s.items.find(i => i.id === id) || null; }
    // decoded RGBA pixels of an atlas png (cached)
    atlasData(path) {
      if (!path) return Promise.resolve(null);
      if (this.atlas.has(path)) return this.atlas.get(path);
      const p = (async () => {
        const o = this.opts.decode; if (o) return o(this.dir + path);                       // tests can inject a decoder
        const img = await loadImg(this.dir + path); const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
        const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(img, 0, 0); const d = x.getImageData(0, 0, img.width, img.height);
        return { w: img.width, h: img.height, data: d.data };
      })();
      this.atlas.set(path, p); return p;
    }
    track(name) {
      if (this.tracks.has(name)) return this.tracks.get(name);
      const c = this.clipByName.get(name); if (!c) return Promise.resolve(null);
      const p = (this.opts.loadTrack ? this.opts.loadTrack(c) : jget(this.dir + c.file)).then(t => { t.mf = Float32Array.from(t.m); t.bmf = Float32Array.from(t.bm || []); this.ready.set(name, t); return t; });
      this.tracks.set(name, p); return p;
    }
    // loadout of a set of equipped items: none | one | two | oneshield | dual
    static loadoutOf(assets, items) {
      const cat = s => { const it = assets.item(s, (items || {})[s]); return it ? it.weaponCategory : null; };
      const m = cat('mainhand'), o = cat('offhand');
      if (m === 'TwoHanded') return 'two';
      if (m === 'OneHanded' && o === 'OneHanded') return 'dual';
      if (m === 'OneHanded' && o === 'Shield') return 'oneshield';
      if (m === 'OneHanded') return 'one';
      if (o === 'Shield') return 'oneshield';
      return 'none';
    }
  }

  // ---- CPU bake of one sprite: tint (skin / hair), CC2D colour mask (3 regions), tattoo overlay -> canvas
  function crop(atlas, e) {
    const [x, y, w, h] = e, out = new Uint8ClampedArray(w * h * 4);
    for (let j = 0; j < h; j++) { const so = ((y + j) * atlas.w + x) * 4; out.set(atlas.data.subarray(so, so + w * 4), j * w * 4); }
    return out;
  }
  function toCanvas(px, w, h) { const c = document.createElement('canvas'); c.width = w; c.height = h; c.getContext('2d').putImageData(new ImageData(px, w, h), 0, 0); return c; }
  // out = base * (1 + sum_k mask_k * (colour_k - 1))   (CC2D colour mask model; white colours = unchanged)
  function recolor(px, mpx, cols) {
    const c0 = cols[0], c1 = cols[1] || c0, c2 = cols[2] || c0;
    for (let i = 0; i < px.length; i += 4) {
      const a = mpx[i] / 255, b = mpx[i + 1] / 255, c = mpx[i + 2] / 255; if (a + b + c === 0) continue;
      for (let ch = 0; ch < 3; ch++) { const f = 1 + a * (c0[ch] / 255 - 1) + b * (c1[ch] / 255 - 1) + c * (c2[ch] / 255 - 1); const v = px[i + ch] * f; px[i + ch] = v > 255 ? 255 : v < 0 ? 0 : v; }
    }
  }
  function tint(px, col) { const r = col[0] / 255, gg = col[1] / 255, b = col[2] / 255; for (let i = 0; i < px.length; i += 4) { px[i] *= r; px[i + 1] *= gg; px[i + 2] *= b; } }

  class RigHero {
    // look = { items: {slot: itemId}, skin: '#hex', colors: {slot: '#hex'}, itemColors: {slot: {c1,c2,c3}} }
    constructor(assets, look) { this.A = assets; this.look = look || {}; this.root = new PIXI.Container(); this.objs = []; this.textures = []; this.t = 0; this.clip = null; this.track = null; this.speed = 1; this.destroyed = false; }
    static async create(assets, look) { const h = new RigHero(assets, look); await h.build(); return h; }
    get loadout() { return this._lo || (this._lo = RigAssets.loadoutOf(this.A, this.look.items)); }

    async build() {
      const A = this.A, M = A.meta, L = this.look, items = L.items || {}, k = A.k, R = M.renderers;
      const src = new Array(R.length).fill(null), overlay = new Array(R.length).fill(null);
      const used = [{ slotId: 'base', item: M.base }];
      for (const s of M.slots) { const it = A.item(s.id, items[s.id]) || (s.required && s.items[0]) || null; if (it) used.push({ slotId: s.id, item: it }); }
      await Promise.all(used.map(async u => { u.atlas = await A.atlasData(u.item.atlas); u.mask = u.item.mask ? await A.atlasData(u.item.mask) : null; }));
      for (const u of used) {
        if (!u.atlas) continue;
        for (const [rid, e] of Object.entries(u.item.parts || {})) { if (u.slotId === 'skindetails') overlay[+rid] = { u, e }; else src[+rid] = { u, e }; }
      }
      const skin = hexRgb(L.skin || '#e0b090');
      for (let rid = 0; rid < R.length; rid++) {
        const s = src[rid]; if (!s) continue; const rd = R[rid], [x, y, w, h, pvx, pvy, ppu] = s.e;
        const px = crop(s.u.atlas, s.e);
        if (rd.tint === 'skin') tint(px, skin); else if (rd.tint === 'slot') tint(px, hexRgb((L.colors || {})[rd.slot] || '#ffffff'));
        else if (s.u.mask && s.u.item.colorable) {
          const ic = (L.itemColors || {})[s.u.slotId], cols = ic ? [ic.c1, ic.c2, ic.c3].map(hexRgb) : (s.u.item.defaultColors || []).map(hexRgb);
          if (cols.length) recolor(px, crop(s.u.mask, s.e), cols);
        }
        let canvas = toCanvas(px, w, h);
        const ov = rd.tint === 'skin' && overlay[rid];
        if (ov) {            // tattoo / scar / dirt: details texture tinted by its colour, drawn over the skin only where the skin has pixels
          const [, , ow, oh] = ov.e, opx = crop(ov.u.atlas, ov.e), ic = (L.itemColors || {}).skindetails;
          tint(opx, hexRgb(ic ? ic.c1 : '#ffffff'));
          const oc = toCanvas(opx, ow, oh), cx = canvas.getContext('2d'); cx.globalCompositeOperation = 'source-atop'; cx.drawImage(oc, 0, 0, w, h); cx.globalCompositeOperation = 'source-over';
        }
        const tex = PIXI.Texture.from(canvas); this.textures.push(tex);
        let obj;
        if (rd.kind === 'skinned') {
          const m = M.meshes[rid]; if (!m) continue;
          const n = m.verts.length / 2; obj = new PIXI.SimpleMesh(tex, new Float32Array(n * 2), Float32Array.from(m.uvs.map((v, i) => (i & 1) ? 1 - v : v)), Uint16Array.from(m.tris));
          obj.__mesh = m; obj.__sc = 0;
        } else {
          obj = new PIXI.Sprite(tex); obj.anchor.set(pvx / w, 1 - pvy / h); obj.__sc = k / ppu;
        }
        obj.visible = false; obj.__rid = rid; this.objs.push(obj); this.root.addChild(obj);        // renderers are already sorted back-to-front
      }
    }

    async load(name) { const t = await this.A.track(name); return !!t; }
    has(name) { return this.A.clipByName.has(name); }
    clipInfo(name) { return this.A.clipByName.get(name) || null; }
    async play(name, opts) {
      opts = opts || {}; const t = this.A.ready.get(name) || await this.A.track(name); if (!t || this.destroyed) return false;      // synchronous when the clip is already loaded
      this.track = t; this.clip = name; this.t = 0; this.once = !!opts.once; this.hold = !!opts.hold; this.speed = opts.speed || 1; this.onEnd = opts.onEnd || null; this.ended = false; this.pose(0);
      return true;
    }
    tick(dt) {
      const T = this.track; if (!T || this.ended || this.destroyed) return;
      this.t += dt * this.speed; const len = T.length || 0;
      if (T.frames <= 1 || len <= 0) { this.pose(0); return; }
      if (this.t >= len) {
        if (this.once) { this.t = len - 1e-4; this.ended = true; this.pose(this.t); if (this.onEnd) this.onEnd(); return; }
        this.t %= len;
      }
      this.pose(this.t);
    }
    // apply the pose of clip time t (linear interpolation between exported frames)
    pose(t) {
      const T = this.track, A = this.A, M = A.meta, k = A.k, R = M.renderers.length, n = T.frames;
      const len = T.length || 1, f = n <= 1 ? 0 : (T.loop ? ((t / len * n) % n) : Math.min(n - 1, t / len * (n - 1)));
      const i0 = Math.floor(f), i1 = n <= 1 ? 0 : (T.loop ? (i0 + 1) % n : Math.min(n - 1, i0 + 1)), a = f - i0;
      const vis = (T.vis[this.loadout] || T.vis.none || [])[i0] || '';
      const m = T.mf, o0 = i0 * R * 6, o1 = i1 * R * 6;
      for (const obj of this.objs) {
        const rid = obj.__rid; obj.visible = vis[rid] !== '0';
        if (!obj.visible || obj.__mesh) continue;
        const p = o0 + rid * 6, q = o1 + rid * 6, sc = obj.__sc;
        const A_ = m[p] + (m[q] - m[p]) * a, B_ = m[p + 1] + (m[q + 1] - m[p + 1]) * a, C_ = m[p + 2] + (m[q + 2] - m[p + 2]) * a, D_ = m[p + 3] + (m[q + 3] - m[p + 3]) * a;
        const tx = m[p + 4] + (m[q + 4] - m[p + 4]) * a, ty = m[p + 5] + (m[q + 5] - m[p + 5]) * a;
        // Unity is y-up, Pixi y-down:  S*M*S  (+ sprite pixel -> unit scale)
        obj.transform.setFromMatrix((this._mx || (this._mx = new PIXI.Matrix())).set(A_ * sc, -B_ * sc, -C_ * sc, D_ * sc, tx * k, -ty * k));
      }
      this.skin(T, vis, i0, i1, a);
    }
    skin(T, vis, i0, i1, a) {
      const M = this.A.meta, k = this.A.k, B = M.bones.length; if (!B) return;
      const bm = T.bmf, b0 = i0 * B * 6, b1 = i1 * B * 6;
      for (const obj of this.objs) {
        const mesh = obj.__mesh; if (!mesh || obj.visible === false) continue;
        const comp = {};
        for (const [bid, bind] of Object.entries(mesh.bind)) {
          const p = b0 + bid * 6, q = b1 + bid * 6, cur = [0, 1, 2, 3, 4, 5].map(j => bm[p + j] + (bm[q + j] - bm[p + j]) * a);
          comp[bid] = mulAff(cur, bind);
        }
        const V = mesh.verts, W = mesh.bw, out = obj.vertices, n = V.length / 2;
        for (let i = 0; i < n; i++) {
          const x = V[i * 2], y = V[i * 2 + 1]; let X = 0, Y = 0, ws = 0;
          for (let j = 0; j < 4; j++) { const b = W[i * 8 + j * 2], w = W[i * 8 + j * 2 + 1]; if (b < 0 || !w) continue; const c = comp[b]; if (!c) continue; X += w * (c[0] * x + c[2] * y + c[4]); Y += w * (c[1] * x + c[3] * y + c[5]); ws += w; }
          if (ws === 0) { X = x; Y = y; } else if (Math.abs(ws - 1) > 0.001) { X /= ws; Y /= ws; }
          out[i * 2] = X * k; out[i * 2 + 1] = -Y * k;
        }
        obj.geometry.getBuffer('aVertexPosition').update();
      }
    }
    // put the feet at (0,0) and the hero horizontally centred (call after a first pose); returns height in rig pixels
    ground() {
      const b = this.root.getLocalBounds(); this.root.pivot.set(b.x + b.width / 2, b.y + b.height); this.height = b.height; this.width = b.width; return b.height;
    }
    // face rectangle in root-local px (for the creator zoom), from the Head sprite
    faceRect() {
      const A = this.A, M = A.meta; const head = this.objs.find(o => /\/Head$/.test(M.renderers[o.__rid].path) || M.renderers[o.__rid].name === 'Head');
      if (!head) return null; const b = head.getBounds(); return b;
    }
    destroy() { this.destroyed = true; for (const t of this.textures) { try { t.destroy(true); } catch (e) { } } this.textures = []; this.objs = []; try { this.root.destroy({ children: true }); } catch (e) { } }
  }
  g.Rig = { RigAssets, RigHero, hexRgb };
})(typeof window !== 'undefined' ? window : globalThis);
