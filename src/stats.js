const STATS = ['hp', 'attack', 'defense', 'speed', 'crit', 'dodge'];
const EXTRA = ['vamp', 'critdmg'];                  // bonus-only stats: % of damage healed, % extra crit damage
// base(level) + class + equipped items (rolled, immutable) + perks. Computed ONLY on the server.
function computeStats(content, { level, cls, itemStats = [], perks = [], talents = {}, clanMods = null }) {
  const e = content.economy, s = { ...e.baseStats };
  for (const k of Object.keys(e.perLevel)) s[k] += e.perLevel[k] * (level - 1);
  const c = content.classes[cls]; if (c && c.mods) for (const [k, v] of Object.entries(c.mods)) s[k] += v;
  for (const st of itemStats) for (const [k, v] of Object.entries(st)) s[k] = (s[k] || 0) + v;
  const mul = {}, add = {};
  const put = mods => { for (const [k, m] of Object.entries(mods || {})) { add[k] = (add[k] || 0) + (m.add || 0); mul[k] = (mul[k] || 0) + (m.mul || 0); } }, school = {};
  for (const id of perks) { const p = content.perks[id]; if (!p) continue; put(p.mods); put(p.curse); if (p.school) school[p.school] = (school[p.school] || 0) + 1; }      // every rune: a bonus AND a drawback
  for (const [id, r] of Object.entries(talents)) { const n = content.talentNodes && content.talentNodes[id]; if (!n || !(r > 0)) continue; for (const [k, m] of Object.entries(n.mods || {})) { add[k] = (add[k] || 0) + (m.add || 0) * r; mul[k] = (mul[k] || 0) + (m.mul || 0) * r; } put(n.curse); }      // talent ranks scale the node's bonus; a keystone's drawback applies once
  put(clanMods);                                          // clan war: bonus cells held by the player's clan
  for (const [sc, n] of Object.entries(school)) { const sets = (content.perkSchools[sc] || {}).sets || {}; for (const k of Object.keys(sets).map(Number).sort((a, b) => a - b)) if (n >= k) put(sets[k]); }       // runes of one school together: set bonuses
  for (const k of STATS) s[k] = Math.max(k === 'hp' || k === 'attack' ? 1 : 0, Math.round(((s[k] || 0) + (add[k] || 0)) * (1 + (mul[k] || 0))));
  for (const k of EXTRA) s[k] = Math.max(0, (s[k] || 0) + (add[k] || 0));
  s.crit = Math.min(75, s.crit); s.dodge = Math.min(60, s.dodge);
  for (const k of EXTRA) s[k] = Math.round((s[k] || 0) * 10) / 10;
  s.vamp = Math.min(50, s.vamp);
  return s;
}
const power = (content, s) => Math.round(Object.entries(content.economy.power).reduce((t, [k, w]) => t + (s[k] || 0) * w, 0));
const expNeeded = (content, level) => Math.round(content.economy.level.expBase * Math.pow(content.economy.level.expGrowth, level - 1));
module.exports = { computeStats, power, expNeeded, STATS, EXTRA };
