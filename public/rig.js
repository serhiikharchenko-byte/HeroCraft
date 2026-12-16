// Hero Craft skeletal rig player (format cc2d-rig v1, see docs/RIG_FORMAT.md).
// A hero = ~50 small sprites + 2 skinned meshes, moved by per-clip matrix tracks. No PNG per clip.
// Recolouring (CC2D colour masks, skin / hair tint, tattoos) is baked ONCE per sprite on the CPU, so there are no filters at runtime.
(function (g) {
  'use strict';
  // clip tracks: compact binary (<clip>.bin, see tools/pack-tracks.js) when present, else the exporter's .json
  async function loadTrackFile(u) {
    if (/\.json$/.test(u)) {
      try {
        const r = await fetch(u.replace(/\.json$/, '.bin'));
        if (r.ok) {
          const buf = await r.arrayBuffer(), hl = new DataView(buf).getUint32(0, true), t = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, hl)));
          let o = 4 + hl; const take = n => { const a = new Float32Array(buf, o, n); o += n * 4; return a; };
          for (const k of ['m', 'bm', 'ln']) if (typeof t[k] === 'number') t[k] = take(t[k]);
          for (const lo of Object.keys(t.fx || {})) t.fx[lo] = take(t.fx[lo]);
          return t;
        }
      } catch (e) { /* fall back to json */ }
    }
    return jget(u);
  }
  // a phone on a bad connection drops requests now and then: an asset that failed once is retried (with growing pauses) instead of leaving the hero without clothes or a face
  const retry = async (fn, n = 4) => { for (let i = 0; ; i++) { try { return await fn(i); } catch (e) { if (i >= n - 1) throw e; await new Promise(r => setTimeout(r, 350 * (i + 1) * (i + 1))); } } };
  const jget = u => retry(async () => { const r = await fetch(u); if (!r.ok) throw new Error(u + ' -> ' + r.status); return r.json(); });
  const loadImg = u => retry(a => new Promise((res, rej) => { const i = new Image(); i.crossOrigin = 'anonymous'; i.onload = () => res(i); i.onerror = () => rej(new Error('image ' + u)); i.src = a ? u + (u.includes('?') ? '&' : '?') + 'r=' + a : u; }));          // retries bypass a cached failure
  const hexRgb = h => { const m = /^#?([0-9a-f]{6})$/i.exec(h || ''); const n = m ? parseInt(m[1], 16) : 0xffffff; return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };
  const mulAff = (A, B) => [A[0] * B[0] + A[2] * B[1], A[1] * B[0] + A[3] * B[1], A[0] * B[2] + A[2] * B[3], A[1] * B[2] + A[3] * B[3], A[0] * B[4] + A[2] * B[5] + A[4], A[1] * B[4] + A[3] * B[5] + A[5]];
  // Locals recorded from 3D transforms are not exact for bones that rotate out of the plane (the spring bones of the cape): their parents can even collapse to a line.
  // Re-derive such locals from the baked worlds, relative to the nearest ancestor that is still a proper 2D transform (node.fk), so that composing the locals always
  // reproduces the baked pose and the node still follows its ancestors when body sliders move them
  function repairLocals(M, t) {
    const nodes = M.nodes, N = nodes ? nodes.length : 0; if (!N || !t.lnf) return;
    const baked = new Array(N).fill(null);
    (M.renderers || []).forEach((r, i) => { if (r.node >= 0) baked[r.node] = [t.mf, i]; });
    (M.bones || []).forEach((b, i) => { if (b.node >= 0 && t.bmf.length) baked[b.node] = [t.bmf, i]; });
    const F = t.frames || Math.round(t.lnf.length / (N * 6)), R = (M.renderers || []).length, B = (M.bones || []).length, W = new Array(N);
    const sound = P => { const det = P[0] * P[3] - P[1] * P[2], m = Math.abs(P[0]) + Math.abs(P[1]) + Math.abs(P[2]) + Math.abs(P[3]); return Math.abs(det) > 1e-3 * m * m && Math.abs(det) > 1e-9; };
    for (let f = 0; f < F; f++) {
      for (let n = 0; n < N; n++) {
        const q = (f * N + n) * 6, loc = [t.lnf[q], t.lnf[q + 1], t.lnf[q + 2], t.lnf[q + 3], t.lnf[q + 4], t.lnf[q + 5]];
        let par = nodes[n].fk !== undefined ? nodes[n].fk : nodes[n].parent;
        let w = par < 0 ? loc : mulAff(W[par], loc);
        const bk = baked[n];
        if (bk) {
          const per = bk[0] === t.mf ? R : B, o = (f * per + bk[1]) * 6, tw = [bk[0][o], bk[0][o + 1], bk[0][o + 2], bk[0][o + 3], bk[0][o + 4], bk[0][o + 5]];
          let err = 0; for (let k = 0; k < 6; k++) err = Math.max(err, Math.abs(tw[k] - w[k]));
          if (err > 0.01) {
            if (nodes[n].fk === undefined) { let a = nodes[n].parent; while (a >= 0 && !sound(W[a])) a = nodes[a].fk !== undefined ? nodes[a].fk : nodes[a].parent; nodes[n].fk = a; par = a; }
            if (par < 0) { for (let k = 0; k < 6; k++) t.lnf[q + k] = tw[k]; }
            else {
              const P = W[par]; if (sound(P)) {
                const det = P[0] * P[3] - P[1] * P[2], ia = P[3] / det, ib = -P[1] / det, ic = -P[2] / det, id = P[0] / det, inv = [ia, ib, ic, id, -(ia * P[4] + ic * P[5]), -(ib * P[4] + id * P[5])], l2 = mulAff(inv, tw);
                for (let k = 0; k < 6; k++) t.lnf[q + k] = l2[k];
              }
            }
            w = tw;
          }
        }
        W[n] = w;
      }
    }
  }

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
      this.atlas.set(path, p); p.catch(() => this.atlas.delete(path)); return p;
    }
    track(name) {
      if (this.tracks.has(name)) return this.tracks.get(name);
      const c = this.clipByName.get(name); if (!c) return Promise.resolve(null);
      const p = (this.opts.loadTrack ? this.opts.loadTrack(c) : loadTrackFile(this.dir + c.file)).then(t => { const F = a => a instanceof Float32Array ? a : Float32Array.from(a); t.mf = F(t.m); t.bmf = F(t.bm || []); t.lnf = t.ln && t.ln.length ? F(t.ln) : null; if (t.lnf) repairLocals(this.meta, t); t.fxf = {}; for (const [lo, a] of Object.entries(t.fx || {})) t.fxf[lo] = F(a); this.ready.set(name, t); return t; });
      this.tracks.set(name, p); return p;
    }
    // a picture of one rig item (weapon, shield, armour piece...) for inventory slots: its real sprites from the atlas, recoloured like in the game, placed as in the
    // rest pose of the Idle clip, then fitted into a px x px canvas. Weapons are straightened (blade up-right). Skinned (mesh) items cannot be flattened: returns null.
    async itemIcon(slotId, itemId, colors, px) {
      px = px || 96; const key = [slotId, itemId, colors ? [colors.c1, colors.c2, colors.c3].join() : '', px].join('|');
      this.icons = this.icons || new Map(); if (this.icons.has(key)) return this.icons.get(key);
      const iconM = (T, o, sc, weapon) => { const k = this.k; return [T.mf[o] * sc, -T.mf[o + 1] * sc, -T.mf[o + 2] * sc, T.mf[o + 3] * sc, T.mf[o + 4] * k, -T.mf[o + 5] * k]; };
      const p = (async () => {
        const item = this.item(slotId, itemId); if (!item || !item.parts) return null;
        const atlas = await this.atlasData(item.atlas); if (!atlas) return null; const mask = item.mask ? await this.atlasData(item.mask) : null;
        const clip = this.meta.clips.find(c => /^idle$/i.test(c.name)) || this.meta.clips[0], T = clip && await this.track(clip.name); if (!T) return null;
        const R = this.meta.renderers, NR = R.length, k = this.k, weapon = slotId === 'mainhand' || slotId === 'offhand';
        const cols = colors ? [colors.c1, colors.c2, colors.c3].map(hexRgb) : (item.defaultColors || []).map(hexRgb), parts = [];
        const rot = weapon && !(item.weaponCategory === 'Shield') ? Math.PI / 4 : 0, cr = Math.cos(rot), sr = Math.sin(rot);
        for (const [ridS, e] of Object.entries(item.parts).sort((a, b) => a[0] - b[0])) {
          const rid = +ridS, rd = R[rid]; if (!rd) continue;
          const [, , w, h] = e, pxl = crop(atlas, e); if (mask && item.colorable && cols.length) recolor(pxl, crop(mask, e), cols);
          if (slotId === 'skindetails') {             // tattoo / scar: ink in its colour over the bare skin of the same limb, so it reads as a mark on a body
            tint(pxl, colors && colors.c1 ? hexRgb(colors.c1) : [40, 30, 50]);
            const bs = (this.meta.slots.find(x => x.id === 'bodyskin') || { items: [] }).items[0], be = bs && bs.parts && bs.parts[rid], batl = be && rd.kind !== 'skinned' ? await this.atlasData(bs.atlas) : null;
            if (batl) { const bp = crop(batl, be); tint(bp, [222, 178, 148], SKIN_GAIN); const o2 = rid * 6, s0 = k / be[6]; parts.push({ cv: toCanvas(bp, be[2], be[3]), w: be[2], h: be[3], ax: be[4] / be[2], ay: 1 - be[5] / be[3], m: iconM(T, o2, s0, false) }); }
          }
          if (rd.kind === 'skinned') {              // mesh: skin the vertices with the Idle frame-0 bones (as the player does), then draw the textured triangles
            const mesh = this.meta.meshes[rid], B = this.meta.bones.length; if (!mesh || !T.bmf || !B) return null;
            const comp = {}; for (const [bid, bind] of Object.entries(mesh.bind)) { const q = bid * 6; comp[bid] = mulAff([T.bmf[q], T.bmf[q + 1], T.bmf[q + 2], T.bmf[q + 3], T.bmf[q + 4], T.bmf[q + 5]], bind); }
            const V = mesh.verts, W = mesh.bw, n = V.length / 2, vx = new Float32Array(n), vy = new Float32Array(n);
            for (let i = 0; i < n; i++) {
              const x = V[i * 2], y = V[i * 2 + 1]; let X = 0, Y = 0, ws = 0;
              for (let j = 0; j < 4; j++) { const b2 = W[i * 8 + j * 2], w2 = W[i * 8 + j * 2 + 1]; if (b2 < 0 || !w2) continue; const c = comp[b2]; if (!c) continue; X += w2 * (c[0] * x + c[2] * y + c[4]); Y += w2 * (c[1] * x + c[3] * y + c[5]); ws += w2; }
              if (ws === 0) { X = x; Y = y; } else if (Math.abs(ws - 1) > 0.001) { X /= ws; Y /= ws; }
              vx[i] = X * k; vy[i] = -Y * k;
            }
            parts.push({ cv: toCanvas(pxl, w, h), w, h, mesh: { vx, vy, uv: mesh.uvs, tris: mesh.tris } }); continue;
          }
          const o = rid * 6, sc = k / e[6]; let a = T.mf[o], b = T.mf[o + 1], c = T.mf[o + 2], d = T.mf[o + 3], tx = T.mf[o + 4] * k, ty = -T.mf[o + 5] * k;
          let ma = a * sc, mb = -b * sc, mc = -c * sc, md = d * sc;
          if (weapon) { const s1 = Math.hypot(ma, mb) || sc, s2 = Math.hypot(mc, md) || sc; ma = s1; mb = 0; mc = 0; md = s2; }
          // rotate the whole group by rot
          const A = cr * ma - sr * mb, B = sr * ma + cr * mb, C = cr * mc - sr * md, D = sr * mc + cr * md, X = cr * tx - sr * ty, Y = sr * tx + cr * ty;
          parts.push({ cv: toCanvas(pxl, w, h), w, h, ax: e[4] / w, ay: 1 - e[5] / h, m: [A, B, C, D, X, Y] });
        }
        if (!parts.length) return null;
        const draw = flat => {
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const q of parts) if (q.mesh && !flat) { for (let i = 0; i < q.mesh.vx.length; i++) { const X = q.mesh.vx[i], Y = q.mesh.vy[i]; if (X < x0) x0 = X; if (X > x1) x1 = X; if (Y < y0) y0 = Y; if (Y > y1) y1 = Y; } }
        else for (const [u, v] of [[0, 0], [q.w, 0], [0, q.h], [q.w, q.h]]) {
          if (q.mesh) { if (u < x0) x0 = u; if (u > x1) x1 = u; if (v < y0) y0 = v; if (v > y1) y1 = v; continue; }            // flat fallback: the texture as it is
          const lx = u - q.ax * q.w, ly = v - q.ay * q.h, X = q.m[0] * lx + q.m[2] * ly + q.m[4], Y = q.m[1] * lx + q.m[3] * ly + q.m[5];
          if (X < x0) x0 = X; if (X > x1) x1 = X; if (Y < y0) y0 = Y; if (Y > y1) y1 = Y;
        }
        const pad = px * 0.08, f = (px - 2 * pad) / Math.max(x1 - x0, y1 - y0, 1), ox = (px - (x1 - x0) * f) / 2, oy = (px - (y1 - y0) * f) / 2;
        const cv = document.createElement('canvas'); cv.width = cv.height = px; const g = cv.getContext('2d'); g.imageSmoothingQuality = 'high';
        for (const q of parts) {
          if (q.mesh && flat) { g.setTransform(f, 0, 0, f, -x0 * f + ox, -y0 * f + oy); g.drawImage(q.cv, 0, 0); continue; }
          if (q.mesh) {
            const { vx, vy, uv, tris } = q.mesh;
            for (let t = 0; t < tris.length; t += 3) {
              const id = [tris[t], tris[t + 1], tris[t + 2]], S = id.map(i => [uv[i * 2] * q.w, (1 - uv[i * 2 + 1]) * q.h]), D = id.map(i => [(vx[i] - x0) * f + ox, (vy[i] - y0) * f + oy]);
              const det = (S[1][0] - S[0][0]) * (S[2][1] - S[0][1]) - (S[2][0] - S[0][0]) * (S[1][1] - S[0][1]); if (Math.abs(det) < 1e-6) continue;
              const A = ((D[1][0] - D[0][0]) * (S[2][1] - S[0][1]) - (D[2][0] - D[0][0]) * (S[1][1] - S[0][1])) / det, C = ((D[2][0] - D[0][0]) * (S[1][0] - S[0][0]) - (D[1][0] - D[0][0]) * (S[2][0] - S[0][0])) / det;
              const B = ((D[1][1] - D[0][1]) * (S[2][1] - S[0][1]) - (D[2][1] - D[0][1]) * (S[1][1] - S[0][1])) / det, Dd = ((D[2][1] - D[0][1]) * (S[1][0] - S[0][0]) - (D[1][1] - D[0][1]) * (S[2][0] - S[0][0])) / det;
              g.save(); g.setTransform(1, 0, 0, 1, 0, 0); g.beginPath();
              const cx = (D[0][0] + D[1][0] + D[2][0]) / 3, cy = (D[0][1] + D[1][1] + D[2][1]) / 3;        // clip a hair larger than the triangle: no seams between neighbours
              D.forEach((d, i) => { const dx = d[0] - cx, dy = d[1] - cy, l = Math.hypot(dx, dy) || 1, X = d[0] + dx / l * 0.6, Y = d[1] + dy / l * 0.6; i ? g.lineTo(X, Y) : g.moveTo(X, Y); });
              g.closePath(); g.clip(); g.setTransform(A, B, C, Dd, D[0][0] - A * S[0][0] - C * S[0][1], D[0][1] - B * S[0][0] - Dd * S[0][1]); g.drawImage(q.cv, 0, 0); g.restore();
            }
            continue;
          }
          g.setTransform(q.m[0] * f, q.m[1] * f, q.m[2] * f, q.m[3] * f, (q.m[4] - x0) * f + ox, (q.m[5] - y0) * f + oy);
          g.drawImage(q.cv, -q.ax * q.w, -q.ay * q.h);
        }
        g.setTransform(1, 0, 0, 1, 0, 0); const dat = g.getImageData(0, 0, px, px).data; let solid = 0; for (let i = 3; i < dat.length; i += 4) if (dat[i] > 40) solid++;
        return solid < px * px * (slotId === 'skindetails' ? 0.0005 : 0.004) ? null : cv.toDataURL('image/png');          // nothing recognisable drawn (degenerate cloth bones...)
        };
        return draw(false) || (parts.some(q => q.mesh) ? draw(true) : null);
      })().catch(() => null);
      this.icons.set(key, p); return p;
    }
    // loadout of a set of equipped items: none | one | two | oneshield | dual
    static loadoutOf(assets, items) {
      const cat = s => { const it = assets.item(s, (items || {})[s]); return it ? it.weaponCategory : null; };
      const m = cat('mainhand'), o = cat('offhand');
      for (const c of [o, m]) if (c === 'Bow' || c === 'Gun' || c === 'Rifle') return c.toLowerCase();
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
  // CC2D skin / hair textures are mid-grey (~0.5): tint is applied with x2 gain (clamped), so mid-grey shows the pure colour; k=1 for detail ink
  const SKIN_GAIN = 2;
  function tint(px, col, k) { k = k || 1; const r = col[0] / 255 * k, gg = col[1] / 255 * k, b = col[2] / 255 * k; for (let i = 0; i < px.length; i += 4) { px[i] = Math.min(255, px[i] * r); px[i + 1] = Math.min(255, px[i + 1] * gg); px[i + 2] = Math.min(255, px[i + 2] * b); } }

  // ---- body sliders (CC2D BodySegmentScaler): each segment (0..1 per axis, 0.5 = default) rescales / moves skeleton nodes; poses are then rebuilt by forward kinematics from the local matrices of the track
  // clip-to-clip blend length (s): snappy into strikes and hits, softer when settling back to a stance
  const kindOf = n => /^(Attack|Cast|Punch|Kick)/.test(n || '') ? 'atk' : /^(Hit|Hurt)/.test(n || '') ? 'hit' : /^Die/.test(n || '') ? 'die' : /^(Run|Sprint|Walk)/.test(n || '') ? 'move' : /^Shield/.test(n || '') ? 'block' : 'idle';
  function fadeBetween(from, to, def) {
    const a = kindOf(from), b = kindOf(to), d = def === undefined ? 0.12 : def;
    if (!from) return 0;
    if (b === 'die') return 0.05; if (b === 'hit') return 0.04; if (b === 'atk') return a === 'move' ? 0.07 : 0.06; if (b === 'block') return 0.05;
    if (a === 'atk') return 0.2; if (a === 'hit') return 0.16; if (a === 'move' && b === 'idle') return 0.16;
    return d;
  }
  // time warp of a strike (0..1 -> 0..1, endpoints and the midpoint fixed): starts slowly (anticipation), races through the impact at the middle, eases out
  const warpTime = u => u <= 0 ? 0 : u >= 1 ? 1 : u - 0.55 * Math.sin(2 * Math.PI * u) / (2 * Math.PI);
  const SLIDER_DEFAULT = 0.5;
  const lerp = (a, b, t) => a + (b - a) * t;
  const seg = (v, def, mn, mx) => v > 0.5 ? lerp(def, mx, (v - 0.5) * 2) : v < 0.5 ? lerp(mn, def, v * 2) : def;
  // sliders: { Head: [x, y], ... } -> per-node modifiers [sx, sy, dx, dy] (null when everything is default)
  function sliderMods(meta, sliders) {
    const segs = meta.segments || [], N = (meta.nodes || []).length; if (!segs.length || !N || !sliders) return null;
    const mods = new Array(N).fill(null); let any = false;
    const mod = n => mods[n] || (mods[n] = [1, 1, 0, 0]);
    for (const sg of segs) {
      let v = sliders[sg.type]; if (!v) continue; v = [+v[0], +v[1]]; if (!(v[0] >= 0 && v[1] >= 0)) continue;
      if (sg.symmetrical) v[1] = v[0];
      if (v[0] === SLIDER_DEFAULT && v[1] === SLIDER_DEFAULT) continue;
      for (const o of sg.scaled) {
        const nx = seg(v[0], o.def[0], o.min[0], o.max[0]), ny = seg(v[1], o.def[1], o.min[1], o.max[1]), m = mod(o.node);
        m[0] *= o.def[0] ? nx / o.def[0] : 1; m[1] *= o.def[1] ? ny / o.def[1] : 1; any = true;
      }
      for (const o of sg.positioned) {
        const m = mod(o.node);
        if (o.sx) { m[2] += seg(v[0], o.def[0], o.minX[0], o.maxX[0]) - o.def[0]; m[3] += seg(v[0], o.def[1], o.minX[1], o.maxX[1]) - o.def[1]; }
        if (o.sy) { m[2] += seg(v[1], o.def[0], o.minY[0], o.maxY[0]) - o.def[0]; m[3] += seg(v[1], o.def[1], o.minY[1], o.maxY[1]) - o.def[1]; }
        any = true;
      }
    }
    return any ? mods : null;
  }

  class RigHero {
    // look = { items: {slot: itemId}, skin: '#hex', colors: {slot: '#hex'}, itemColors: {slot: {c1,c2,c3}} }
    constructor(assets, look) { this.A = assets; this.look = look || {}; this.root = new PIXI.Container(); this.objs = []; this.textures = []; this.t = 0; this.clip = null; this.track = null; this.speed = 1; this.destroyed = false; this.defaultFade = 0.12; this.autoBlink = true; this.sliders = (look && look.sliders) || null; this._mods = null; if (look && look.scale > 0) this.root.scale.set(look.scale); }
    static async create(assets, look) { const h = new RigHero(assets, look); await h.build(); return h; }
    get loadout() { return this._lo || (this._lo = RigAssets.loadoutOf(this.A, this.look.items)); }

    async build() {
      this._mods = sliderMods(this.A.meta, this.sliders);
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
      // bake one sprite (CPU): tint / recolour / tattoo overlay -> PIXI.Texture
      const bake = (rid, u, e, ov) => {
        const rd = R[rid], [, , w, h] = e;
        const px = crop(u.atlas, e);
        if (rd.tint === 'skin') tint(px, skin, SKIN_GAIN); else if (rd.tint === 'slot') tint(px, hexRgb((L.colors || {})[rd.slot] || '#ffffff'), SKIN_GAIN);
        else if (u.mask && u.item.colorable) {
          const ic = (L.itemColors || {})[u.slotId], cols = ic ? [ic.c1, ic.c2, ic.c3].map(hexRgb) : (u.item.defaultColors || []).map(hexRgb);
          if (cols.length) recolor(px, crop(u.mask, e), cols);
        }
        const canvas = toCanvas(px, w, h);
        if (ov && rd.tint === 'skin') {            // tattoo / scar / dirt: details texture tinted by its colour, drawn over the skin only where the skin has pixels
          const [, , ow, oh] = ov.e, opx = crop(ov.u.atlas, ov.e), ic = (L.itemColors || {}).skindetails;
          tint(opx, hexRgb(ic ? ic.c1 : '#ffffff'));
          const oc = toCanvas(opx, ow, oh), cx = canvas.getContext('2d'); cx.globalCompositeOperation = 'source-atop'; cx.drawImage(oc, 0, 0, w, h); cx.globalCompositeOperation = 'source-over';
        }
        const tex = PIXI.Texture.from(canvas); this.textures.push(tex);
        return { tex, ax: e[4] / w, ay: 1 - e[5] / h, sc: k / e[6] };
      };
      for (let rid = 0; rid < R.length; rid++) {
        const s = src[rid]; if (!s) continue; const rd = R[rid];
        const bk = bake(rid, s.u, s.e, overlay[rid]);
        let obj;
        if (rd.kind === 'skinned') {
          const m = M.meshes[rid]; if (!m) continue;
          const n = m.verts.length / 2; obj = new PIXI.SimpleMesh(bk.tex, new Float32Array(n * 2), Float32Array.from(m.uvs.map((v, i) => (i & 1) ? 1 - v : v)), Uint16Array.from(m.tris));
          obj.__mesh = m; obj.__sc = 0;
        } else {
          obj = new PIXI.Sprite(bk.tex); obj.anchor.set(bk.ax, bk.ay); obj.__sc = bk.sc;
        }
        obj.__cloth = M.renderers[rid] && M.renderers[rid].slot === 'cape'; obj.__rest = bk; obj.visible = false; obj.__rid = rid; this.objs.push(obj); this.root.addChild(obj);        // renderers are already sorted back-to-front
      }
      // weapon FX (slash arcs): sprite swaps recorded in the tracks; plain sprites (no tint) drawn on top of the hero
      this.fx = [];
      if (M.fx && M.fx.item && M.fx.item.atlas) {
        const atlas = await A.atlasData(M.fx.item.atlas);
        if (atlas) {
          const sprites = [];
          for (const [i, e] of Object.entries(M.fx.item.parts || {})) { const w = e[2], h = e[3], tex = PIXI.Texture.from(toCanvas(crop(atlas, e), w, h)); this.textures.push(tex); sprites[+i] = { tex, ax: e[4] / w, ay: 1 - e[5] / h, sc: k / e[6] }; }
          for (let i = 0; i < M.fx.count; i++) { const o = new PIXI.Sprite(PIXI.Texture.EMPTY); o.visible = false; o.__fxs = sprites; this.fx.push(o); this.root.addChild(o); }
        }
      }
      // facial emotes: alternative sprites for the eyebrow / eyes / nose / mouth / ear renderers, swapped for a moment (blink, hurt, attack)
      this.emotes = {};
      for (const [name, per] of Object.entries(M.emotes || {})) {
        const list = [];
        for (const [slotId, item] of Object.entries(per)) {
          if (!item.atlas) continue;
          const u = { slotId, item, atlas: await A.atlasData(item.atlas), mask: item.mask ? await A.atlasData(item.mask) : null }; if (!u.atlas) continue;
          for (const [rid, e] of Object.entries(item.parts || {})) { if (R[+rid] && R[+rid].kind === 'sprite') list.push({ rid: +rid, bk: bake(+rid, u, e, null) }); }
        }
        if (list.length) this.emotes[name] = list;
      }
    }
    // swap the face for an emote ('Blink' | 'Attack' | 'Hurt' | 'Talk') for ms milliseconds, then back (null = clear)
    emote(name, ms) {
      clearTimeout(this._emoT); this._emoUntil = name && ms > 0 ? Date.now() + ms : 0;
      const set = (obj, bk) => { obj.texture = bk.tex; obj.anchor.set(bk.ax, bk.ay); obj.__sc = bk.sc; };
      for (const o of this.objs) if (o.__rest && o.__emoted) { set(o, o.__rest); o.__emoted = false; }
      const list = name && this.emotes && this.emotes[name]; if (!list) return false;
      for (const { rid, bk } of list) { const o = this.objs.find(x => x.__rid === rid); if (o) { set(o, bk); o.__emoted = true; } }
      if (ms > 0) this._emoT = setTimeout(() => { if (!this.destroyed) this.emote(null); }, ms);
      return true;
    }

    // change the body sliders of a built hero: { Head: [x, y], ... } (0..1, 0.5 = default); returns true when the skeleton supports them
    setSliders(sl) {
      this.sliders = sl || null; this._mods = sliderMods(this.A.meta, this.sliders);
      if (this.track && !this.destroyed) { this.pose(this.t); this.ground(); }
      return !!(this.A.meta.segments || []).length;
    }
    async load(name) { const t = await this.A.track(name); return !!t; }
    has(name) { return this.A.clipByName.has(name); }
    clipInfo(name) { return this.A.clipByName.get(name) || null; }
    async play(name, opts) {
      opts = opts || {}; const t = this.A.ready.get(name) || await this.A.track(name); if (!t || this.destroyed) return false;      // synchronous when the clip is already loaded
      const fade = opts.fade === undefined ? fadeBetween(this.clip, name, this.defaultFade) : opts.fade;
      this.warp = !opts.once ? false : /^(Attack|Cast|Punch|Kick)/.test(name);       // strikes: slow wind-up, snap through the impact, slower recovery
      if (this._cur && fade > 0 && this.track) { this._from = this._cur.slice(); this._fromB = this._curB.slice(); this._fade = fade; this._blendT = 0; } else { this._fade = 0; }
      const dp = this._gy0 === undefined ? undefined : this._gy0 + this._dropOf(name, t);
      this.track = t; this.clip = name; this.t = 0; this.once = !!opts.once; this.hold = !!opts.hold; this.speed = opts.speed || 1; this.onEnd = opts.onEnd || null; this.ended = false;
      if (dp !== undefined) { this._pvFrom = this.root.pivot.y; this._pvTo = dp; if (!(this._fade > 0)) this.root.pivot.y = dp; }      // the floor moves smoothly together with the pose cross-fade
      this.pose(0);
      return true;
    }
    tick(dt) {
      const T = this.track; if (!T || this.ended || this.destroyed) return;
      this._spring(dt);
      if (this.autoBlink && this.emotes && this.emotes.Blink && Date.now() > (this._emoUntil || 0) && ((this._blinkT = (this._blinkT === undefined ? 1.5 : this._blinkT) - dt) < 0)) { this.emote('Blink', 110); this._blinkT = 2 + Math.random() * 3; }
      if (this._fade > 0) { this._blendT += dt; if (this._blendT >= this._fade) { this._fade = 0; this._from = this._fromB = null; } }
      if (this._pvTo !== undefined) this.root.pivot.y = this._fade > 0 ? this._pvFrom + (this._pvTo - this._pvFrom) * Math.min(1, this._blendT / this._fade) : this._pvTo;
      this.t += dt * this.speed; const len = T.length || 0;
      if (T.frames <= 1 || len <= 0) { this.pose(0); return; }
      if (this.t >= len) {
        if (this.once) { this.t = len - 1e-4; this.ended = true; this.pose(this.t); if (this.onEnd) this.onEnd(); return; }
        this.t %= len;
      }
      this.pose(this.t);
    }
    // secondary motion: cape (and any hanging cloth) trails behind the hero's movement on screen and settles with a damped spring; a faint breathing sway keeps it alive at rest
    _spring(dt) {
      if (!(dt > 0)) return; dt = Math.min(dt, 0.05);
      const wt = this.root.worldTransform; if (!wt) return; const x = wt.tx, flip = wt.a < 0 ? -1 : 1;
      let vx = this._px === undefined ? 0 : (x - this._px) / dt; this._px = x; if (Math.abs(vx) > 6000) vx = 0;        // a jump (re-layout), not movement
      this._vs = (this._vs || 0) + (vx - (this._vs || 0)) * Math.min(1, dt * 14);                   // smoothed screen velocity (px/s)
      const target = -Math.max(-1, Math.min(1, this._vs / 900)) * flip * 34, calm = 3 * Math.sin(Date.now() / 700);
      const sw = this._sw || 0, sv = this._swv || 0, acc = 90 * (target + calm - sw) - 11 * sv;
      this._swv = sv + acc * dt; this._sw = Math.max(-45, Math.min(45, sw + this._swv * dt));
    }
    // apply the pose of clip time t (linear interpolation between exported frames; short cross-fade from the previous clip's last pose)
    pose(t) {
      const T = this.track, A = this.A, M = A.meta, R = M.renderers.length, B = M.bones.length, n = T.frames;
      // a looping clip played once (Die, Hit...) must not blend its last frame back into the first: the loser would stand up again
      const len = T.length || 1, lp = T.loop && !this.once; if (this.warp) t = warpTime(t / len) * len;
      const f = n <= 1 ? 0 : (lp ? ((t / len * n) % n) : T.loop ? Math.min(n - 1, t / len * n) : Math.min(n - 1, t / len * (n - 1)));
      const i0 = Math.floor(f), i1 = n <= 1 ? 0 : (lp ? (i0 + 1) % n : Math.min(n - 1, i0 + 1)), a = f - i0;
      const vis = (T.vis[this.loadout] || T.vis.none || [])[i0] || '';
      const cur = this._cur || (this._cur = new Float32Array(R * 6)), curB = this._curB || (this._curB = new Float32Array(B * 6));
      const m = T.mf, o0 = i0 * R * 6, o1 = i1 * R * 6;
      for (let j = 0; j < R * 6; j++) cur[j] = m[o0 + j] + (m[o1 + j] - m[o0 + j]) * a;
      if (B) { const bm = T.bmf, b0 = i0 * B * 6, b1 = i1 * B * 6; for (let j = 0; j < B * 6; j++) curB[j] = bm[b0 + j] + (bm[b1 + j] - bm[b0 + j]) * a; }
      if (this._mods && T.lnf && M.nodes) this._fk(T, i0, i1, a, cur, curB);
      const w = this._fade > 0 && this._from ? 1 - this._blendT / this._fade : 0;       // weight of the previous clip's last pose
      if (w > 0) { const F = this._from, FB = this._fromB, e = w * w * (3 - 2 * w); for (let j = 0; j < R * 6; j++) cur[j] += (F[j] - cur[j]) * e; for (let j = 0; j < B * 6; j++) curB[j] += (FB[j] - curB[j]) * e; }
      const k = A.k;
      for (const obj of this.objs) {
        const rid = obj.__rid; obj.visible = vis[rid] !== '0';
        if (!obj.visible || obj.__mesh) continue;
        const p = rid * 6, sc = obj.__sc;
        // Unity is y-up, Pixi y-down:  S*M*S  (+ sprite pixel -> unit scale)
        obj.transform.setFromMatrix((this._mx || (this._mx = new PIXI.Matrix())).set(cur[p] * sc, -cur[p + 1] * sc, -cur[p + 2] * sc, cur[p + 3] * sc, cur[p + 4] * k, -cur[p + 5] * k));
        if (obj.__cloth && this._sw) obj.skew.x += this._sw * 0.004;
      }
      this.skin(curB);
      const fxA = this.fx.length && T.fxf && T.fxf[this.loadout];
      for (let i = 0; i < this.fx.length; i++) {
        const o = this.fx[i]; if (!fxA) { o.visible = false; continue; }
        const F = this.fx.length, p0 = (i0 * F + i) * 7, p1 = (i1 * F + i) * 7, si = fxA[p0 + 6], bk = si >= 0 && o.__fxs[si];
        if (!bk) { o.visible = false; continue; }
        const mix = j => fxA[p0 + j] + (fxA[p1 + j] - fxA[p0 + j]) * (fxA[p1 + 6] >= 0 ? a : 0), sc = bk.sc;
        o.texture = bk.tex; o.anchor.set(bk.ax, bk.ay); o.visible = true;
        o.transform.setFromMatrix((this._mx || (this._mx = new PIXI.Matrix())).set(mix(0) * sc, -mix(1) * sc, -mix(2) * sc, mix(3) * sc, mix(4) * k, -mix(5) * k));
      }
    }
    // forward kinematics: local 2x3 matrices (interpolated) with the slider modifiers -> world matrices of renderers and bones
    _fk(T, i0, i1, a, cur, curB) {
      const M = this.A.meta, nodes = M.nodes, N = nodes.length, L = T.lnf, o0 = i0 * N * 6, o1 = i1 * N * 6, mods = this._mods;
      const W = this._W || (this._W = new Float32Array(N * 6));
      for (let n = 0; n < N; n++) {
        const q = n * 6; let A0 = lerp(L[o0 + q], L[o1 + q], a), B0 = lerp(L[o0 + q + 1], L[o1 + q + 1], a), C0 = lerp(L[o0 + q + 2], L[o1 + q + 2], a), D0 = lerp(L[o0 + q + 3], L[o1 + q + 3], a), X0 = lerp(L[o0 + q + 4], L[o1 + q + 4], a), Y0 = lerp(L[o0 + q + 5], L[o1 + q + 5], a);
        const m = mods[n]; if (m) { A0 *= m[0]; B0 *= m[0]; C0 *= m[1]; D0 *= m[1]; X0 += m[2]; Y0 += m[3]; }
        const par = nodes[n].fk !== undefined ? nodes[n].fk : nodes[n].parent;
        if (par < 0) { W[q] = A0; W[q + 1] = B0; W[q + 2] = C0; W[q + 3] = D0; W[q + 4] = X0; W[q + 5] = Y0; }
        else { const p = par * 6, pa = W[p], pb = W[p + 1], pc = W[p + 2], pd = W[p + 3]; W[q] = pa * A0 + pc * B0; W[q + 1] = pb * A0 + pd * B0; W[q + 2] = pa * C0 + pc * D0; W[q + 3] = pb * C0 + pd * D0; W[q + 4] = pa * X0 + pc * Y0 + W[p + 4]; W[q + 5] = pb * X0 + pd * Y0 + W[p + 5]; }
      }
      M.renderers.forEach((r, i) => { if (r.node >= 0) for (let j = 0; j < 6; j++) cur[i * 6 + j] = W[r.node * 6 + j]; });
      M.bones.forEach((b, i) => { if (b.node >= 0) for (let j = 0; j < 6; j++) curB[i * 6 + j] = W[b.node * 6 + j]; });
    }
    skin(bm) {
      const M = this.A.meta, k = this.A.k, B = M.bones.length; if (!B) return;
      for (const obj of this.objs) {
        const mesh = obj.__mesh; if (!mesh || obj.visible === false) continue;
        const comp = {};
        for (const [bid, bind] of Object.entries(mesh.bind)) { const p = bid * 6; comp[bid] = mulAff([bm[p], bm[p + 1], bm[p + 2], bm[p + 3], bm[p + 4], bm[p + 5]], bind); }
        const V = mesh.verts, W = mesh.bw, out = obj.vertices, n = V.length / 2;
        if (obj.__cloth) {
          // The exported cape skin is a 3D cloth whose bones turn edge-on when flattened to 2D (the skinned mesh collapses to a sliver), but the ORIGINS of its 3 chains x 3 bones are baked and animated:
          // they are the corners of a 3x3 control grid of the hanging cloth. The panel is laid out over that grid from its UVs, so it follows the walk / run / hit animation exactly.
          const ids = Object.keys(mesh.bind).map(Number).sort((a, b) => a - b), uvs = mesh.uvs, root = ids[0], chain = ids.slice(1);
          if (chain.length === 9) {
            const P = c => [bm[c * 6 + 4] * k, -bm[c * 6 + 5] * k], G = [0, 1, 2].map(ci => [0, 1, 2].map(ri => P(chain[ci * 3 + ri])));
            const L = t => [2 * (t - 0.5) * (t - 1), -4 * t * (t - 1), 2 * t * (t - 0.5)];
            for (let i = 0; i < n; i++) {
              const lu = L(Math.max(0, Math.min(1, uvs[i * 2]))), lv = L(Math.max(0, Math.min(1, 1 - uvs[i * 2 + 1]))); let X = 0, Y = 0;
              for (let ci = 0; ci < 3; ci++) for (let ri = 0; ri < 3; ri++) { const w = lu[ci] * lv[ri]; X += w * G[ci][ri][0]; Y += w * G[ci][ri][1]; }
              out[i * 2] = X; out[i * 2 + 1] = Y;
            }
          } else {
            const hang = this.A.capeHang || (this.A.capeHang = { w: 0.32, h: 0.62, dx: -0.08 }), bx = bm[root * 6 + 4] * k, by = -bm[root * 6 + 5] * k, H = Math.abs(by) / 0.75 || 1200;
            for (let i = 0; i < n; i++) { const u = uvs[i * 2], v = 1 - uvs[i * 2 + 1]; out[i * 2] = bx + hang.dx * H + (u - 0.5) * hang.w * H; out[i * 2 + 1] = by + v * hang.h * H - 0.02 * H; }
          }
        } else
        for (let i = 0; i < n; i++) {
          const x = V[i * 2], y = V[i * 2 + 1]; let X = 0, Y = 0, ws = 0;
          for (let j = 0; j < 4; j++) { const b = W[i * 8 + j * 2], w = W[i * 8 + j * 2 + 1]; if (b < 0 || !w) continue; const c = comp[b]; if (!c) continue; X += w * (c[0] * x + c[2] * y + c[4]); Y += w * (c[1] * x + c[3] * y + c[5]); ws += w; }
          if (ws === 0) { X = x; Y = y; } else if (Math.abs(ws - 1) > 0.001) { X /= ws; Y /= ws; }
          out[i * 2] = X * k; out[i * 2 + 1] = -Y * k;
        }
        if (obj.__cloth && this._sw) {          // hang factor: 0 at the top (shoulders) -> 1 at the hem; the hem swings further than the neckline
          let y0 = Infinity, y1 = -Infinity; for (let i = 0; i < n; i++) { const y = out[i * 2 + 1]; if (y < y0) y0 = y; if (y > y1) y1 = y; }
          const hgt = y1 - y0 || 1, amp = this._sw * 1.1;
          for (let i = 0; i < n; i++) { const t = (out[i * 2 + 1] - y0) / hgt; out[i * 2] += amp * t * t; }
        }
        obj.geometry.getBuffer('aVertexPosition').update();
      }
    }
    // put the feet at (0,0) and the hero horizontally centred (call after a first pose); returns height in rig pixels
    ground() { const b = this._bodyBounds(); this.root.pivot.set(b.x + b.width / 2, b.y + b.height); this._gy0 = b.y + b.height; this._gb = this._floorY(); this._drops = {}; this._pvTo = this._pvFrom = this.root.pivot.y; this.height = b.height; this.width = b.width; return b.height; }
    _bodyBounds() {
      // the body (skin, trousers, boots) decides where the floor is: a weapon, shield, cape or skirt hanging below the feet must not lift the hero off the ground
      const M = this.A.meta, BODY = { bodyskin: 1, pants: 1, boots: 1 }; let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const o of this.objs) {
        const rd = M.renderers[o.__rid]; if (!rd || !BODY[rd.slot] || !o.visible || !o.getLocalBounds) continue;
        const lb = o.getLocalBounds(); if (!(lb.width > 0 && lb.height > 0)) continue; o.transform.updateLocalTransform(); const L = o.transform.localTransform;
        for (const [px, py] of [[lb.x, lb.y], [lb.x + lb.width, lb.y], [lb.x, lb.y + lb.height], [lb.x + lb.width, lb.y + lb.height]]) { const p = L.apply({ x: px, y: py }); x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y); }
      }
      return x1 > x0 && y1 > y0 ? { x: x0, y: y0, width: x1 - x0, height: y1 - y0 } : this.root.getLocalBounds();
    }
    // the lowest point of the body (skin, trousers, boots) in root-local px, from the real drawn bounds
    _floorY() {
      if (typeof this.root.updateTransform !== 'function' || !this.root.transform) return undefined;          // (no real renderer: unit tests)
      const M = this.A.meta, BODY = { bodyskin: 1, pants: 1, boots: 1 }; let y = -Infinity;
      const had = this.root.parent; if (!had) this.root.parent = RigHero._tmp || (RigHero._tmp = new PIXI.Container());
      this.root.updateTransform();          // fresh transforms for the whole figure first (a changed pivot / pose), then read the bounds without a second update
      for (const o of this.objs) { const rd = M.renderers[o.__rid]; if (!rd || !BODY[rd.slot] || !o.visible || !o.getBounds) continue; const bb = o.getBounds(); if (bb.height > 0) y = Math.max(y, bb.y + bb.height); }
      const wt = this.root.transform.worldTransform, r = y > -Infinity && wt.d ? (y - wt.ty) / wt.d : undefined; if (!had) this.root.parent = null; return r;
    }
    // where the floor of a clip is: the Idle pose sets the pivot, but the other standing poses (wide / relaxed / narrow / straight) have the feet higher or lower and the figure hovers over its cell or sinks into it; their lowest point is put on the same floor (moving clips are left alone: their bounds are noisy)
    _dropOf(name, t) {
      this._drops = this._drops || {}; if (this._drops[name] !== undefined) return this._drops[name];
      let d = 0; const len = t.length || 0;
      if (this._gb !== undefined && t.frames > 1 && len > 0 && name !== 'Idle' && /^idle/i.test(name)) {
        const keep = { t: this.t, tr: this.track, cl: this.clip, f: this._fade, w: this.warp, o: this.once }; this.track = t; this._fade = 0; this.warp = false; this.once = false; d = -1e9;
        for (let i = 0; i < 8; i++) { this.pose(len * i / 8 * 0.999); const y = this._floorY(); if (y !== undefined) d = Math.max(d, y - this._gb); }
        this.track = keep.tr; this.clip = keep.cl; this._fade = keep.f; this.warp = keep.w; this.once = keep.o; this.t = keep.t; if (keep.tr) this.pose(keep.t);
        if (!isFinite(d) || d < -1e8) d = 0; d = Math.max(-90, Math.min(90, d));
      }
      return (this._drops[name] = d);
    }
    // face rectangle in root-local px (for the creator zoom), from the Head sprite
    faceRect() {
      const M = this.A.meta, head = this.objs.find(o => M.renderers[o.__rid].name === 'Head'); if (!head) return null;
      const lb = head.getLocalBounds(), L = head.transform.localTransform, xs = [], ys = [];
      for (const [px, py] of [[lb.x, lb.y], [lb.x + lb.width, lb.y], [lb.x, lb.y + lb.height], [lb.x + lb.width, lb.y + lb.height]]) { const p = L.apply({ x: px, y: py }); xs.push(p.x); ys.push(p.y); }
      const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys), w = x1 - x0, h = y1 - y0;
      const pv = this.root.pivot;                       // root-local -> relative to the feet pivot; add root.position for parent space
      return { x: x0 - w * 0.35 - pv.x, y: y0 - h * 0.45 - pv.y, w: w * 1.7, h: h * 1.75 };
    }
    destroy() { this.destroyed = true; clearTimeout(this._emoT); for (const t of this.textures) { try { t.destroy(true); } catch (e) { } } this.textures = []; this.objs = []; try { this.root.destroy({ children: true }); } catch (e) { } }
  }
  g.Rig = { RigAssets, RigHero, hexRgb, sliderMods, SLIDER_DEFAULT, repairLocals };
})(typeof window !== 'undefined' ? window : globalThis);
