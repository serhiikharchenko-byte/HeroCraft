// Deterministic PRNG (mulberry32): the same seed + snapshots always give the same fight -> battles are auditable.
const crypto = require('crypto');
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const newSeed = () => crypto.randomInt(1, 2147483647);         // server-side only
const randInt = (a, b) => crypto.randomInt(a, b + 1);           // crypto RNG for drops / stat rolls
function weighted(weights) {                                    // {key: weight} -> key
  const keys = Object.keys(weights), total = keys.reduce((s, k) => s + weights[k], 0);
  let r = crypto.randomInt(0, Math.max(1, Math.round(total * 1000))) / 1000;
  for (const k of keys) { r -= weights[k]; if (r < 0) return k; }
  return keys[keys.length - 1];
}
module.exports = { mulberry32, newSeed, randInt, weighted };
