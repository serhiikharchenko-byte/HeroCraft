'use strict';
// Reads one clip track of a rig folder as the plain object the exporter wrote (m / bm / ln / fx as number arrays): from <clip>.bin if packed (tools/pack-tracks.js), else the .json.
const fs = require('fs'), path = require('path');
function readTrack(dir, file) {
  const bin = path.join(dir, file.replace(/\.json$/, '.bin'));
  if (fs.existsSync(bin)) {
    const b = fs.readFileSync(bin), hl = b.readUInt32LE(0), t = JSON.parse(b.toString('utf8', 4, 4 + hl)); let o = 4 + hl;
    const take = n => { const a = new Array(n); for (let i = 0; i < n; i++, o += 4) a[i] = b.readFloatLE(o); return a; };
    for (const k of ['m', 'bm', 'ln']) if (typeof t[k] === 'number') t[k] = take(t[k]);
    for (const lo of Object.keys(t.fx || {})) t.fx[lo] = take(t.fx[lo]);
    return t;
  }
  return JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
}
module.exports = { readTrack };
