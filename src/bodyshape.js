// Body sliders / size of a hero or enemy. The server is the authority: unknown segments are dropped, values are clamped to the allowed range.
const { GameError } = require('./errors');

function normalizeSliders(content, input, who /* 'player' | 'enemy' */, strict) {
  const cfg = content.body.sliders, range = cfg[who] || cfg.player, out = {};
  if (input == null) return out;
  if (typeof input !== 'object' || Array.isArray(input)) throw new GameError('bad_sliders', 'Неверные параметры тела');
  for (const [seg, v] of Object.entries(input)) {
    if (!cfg.segments.includes(seg)) { if (strict) throw new GameError('bad_sliders', 'Неизвестная часть тела: ' + seg); continue; }
    if (!Array.isArray(v) || v.length !== 2 || !v.every(x => typeof x === 'number' && isFinite(x))) throw new GameError('bad_sliders', 'Неверное значение: ' + seg);
    const c = x => Math.round(Math.min(range.max, Math.max(range.min, x)) * 1000) / 1000;
    const r = [c(v[0]), c(v[1])];
    if (r[0] !== 0.5 || r[1] !== 0.5) out[seg] = r;                       // defaults are not stored
  }
  return out;
}
function normalizeScale(content, v) {
  if (v == null) return undefined;
  const r = content.body.sliders.scale;
  if (typeof v !== 'number' || !isFinite(v)) throw new GameError('bad_scale', 'Неверный размер');
  const s = Math.round(Math.min(r.max, Math.max(r.min, v)) * 100) / 100;
  return s === 1 ? undefined : s;
}
module.exports = { normalizeSliders, normalizeScale };
