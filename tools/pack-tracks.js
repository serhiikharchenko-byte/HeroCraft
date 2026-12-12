#!/usr/bin/env node
'use strict';
// Packs rig animation tracks (tracks/<clip>.json) into compact binary files (tracks/<clip>.bin): float32 arrays read straight into typed arrays, no JSON.parse of
// ~400 KB of numbers per clip (the main cost of loading a clip on a phone). The player prefers <clip>.bin and falls back to the .json.
// Usage: node tools/pack-tracks.js <rig dir | public/assets> [--rm]     (--rm deletes the .json after packing)
// Layout: u32 LE header length, header JSON (utf8, padded with spaces to a multiple of 4), then float32 LE: m, bm, ln, fx[...] in the header's order.
const fs = require('fs'), path = require('path');
const root = process.argv[2], rm = process.argv.includes('--rm');
if (!root) { console.error('usage: node tools/pack-tracks.js <dir> [--rm]'); process.exit(1); }
const dirs = [];
(function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) { if (e.name === 'tracks') dirs.push(p); else walk(p); } } })(root);
let before = 0, after = 0;
for (const d of dirs) for (const f of fs.readdirSync(d).filter(n => n.endsWith('.json'))) {
  const src = path.join(d, f), t = JSON.parse(fs.readFileSync(src, 'utf8'));
  const head = { ...t }, arrs = [];
  for (const k of ['m', 'bm', 'ln']) { if (Array.isArray(t[k])) { arrs.push(t[k]); head[k] = t[k].length; } }
  head.fx = {}; for (const [lo, a] of Object.entries(t.fx || {})) { arrs.push(a); head.fx[lo] = a.length; }
  let h = JSON.stringify(head); while (Buffer.byteLength(h) % 4) h += ' ';
  const hb = Buffer.from(h, 'utf8'), n = arrs.reduce((s, a) => s + a.length, 0), out = Buffer.alloc(4 + hb.length + n * 4);
  out.writeUInt32LE(hb.length, 0); hb.copy(out, 4); let o = 4 + hb.length;
  for (const a of arrs) for (const v of a) { out.writeFloatLE(v, o); o += 4; }
  fs.writeFileSync(path.join(d, f.replace(/\.json$/, '.bin')), out);
  before += fs.statSync(src).size; after += out.length; if (rm) fs.unlinkSync(src);
}
console.log(`packed ${dirs.length} track folders: ${(before / 1e6).toFixed(1)} MB json -> ${(after / 1e6).toFixed(1)} MB bin${rm ? ' (json removed)' : ''}`);
