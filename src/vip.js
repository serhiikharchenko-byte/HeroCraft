// Daily check-in + the VIP ladder. All numbers come from src/content/vip.json.
const { GameError } = require('./errors');
const DAY = 86400000;
let CONTENT = null;                                    // set once by the app: economy.debit has no content at hand
const setContent = c => { CONTENT = c; };
const cfgOf = content => (content || CONTENT).vip;

// ---- VIP ------------------------------------------------------------------------------------------------------------------------------------------------------
const levelFor = (content, pts) => cfgOf(content).vip.levels.reduce((l, x) => (pts >= x.points ? Math.max(l, x.lvl) : l), 0);
function effective(content, lvl) {                     // the values of a level; whatever a level does not state is kept from the lower ones
  const out = { afkMin: 0, expPct: 0, goldPct: 0, slots: 0, sell: false };
  for (const x of cfgOf(content).vip.levels) if (x.lvl <= lvl) { out.afkMin = Math.max(out.afkMin, x.afkMin || 0); out.expPct = Math.max(out.expPct, x.expPct || 0); out.goldPct = Math.max(out.goldPct, x.goldPct || 0); out.slots = Math.max(out.slots, x.slots || 0); out.sell = out.sell || x.slots > 0; }
  return out;
}
async function onGemSpent(tx, pid, gems, ts) {         // called by economy.debit right after a successful Gem debit (the ledger key makes a repeat impossible, so points are never doubled)
  const content = CONTENT; if (!content || !content.vip) return;
  const add = Math.floor(gems * cfgOf(content).vip.pointsPerGem); if (add <= 0) return;
  const r = await tx.q('UPDATE players SET vip_points = vip_points + $2 WHERE id=$1 RETURNING vip_points, vip_level', [pid, add]); if (!r.length) return;
  const lvl = levelFor(content, Number(r[0].vip_points)), old = Number(r[0].vip_level); if (lvl <= old) return;
  await tx.q('UPDATE players SET vip_level=$2 WHERE id=$1', [pid, lvl]);
  for (const L of cfgOf(content).vip.levels.filter(x => x.lvl > old && x.lvl <= lvl)) if (L.bundle && Object.keys(L.bundle).length) await require('./grants').grant(tx, content, pid, `vip:${pid}:${L.lvl}`, L.bundle, ts);          // each reward exactly once
}
async function info(tx, content, pid) {
  const p = (await tx.q('SELECT vip_points, vip_level, vip_seen FROM players WHERE id=$1', [pid]))[0] || { vip_points: 0, vip_level: 0, vip_seen: 0 }, L = cfgOf(content).vip.levels, pts = Number(p.vip_points), lvl = Number(p.vip_level);
  const next = L.find(x => x.lvl > lvl) || null, eff = effective(content, lvl), used = Number(((await tx.q("SELECT count(*)::int AS n FROM market_listings WHERE seller_id=$1 AND status='active'", [pid]))[0] || {}).n || 0);
  const base = lvl ? (L.find(x => x.lvl === lvl) || { points: 0 }).points : 0;
  return { points: pts, level: lvl, rate: cfgOf(content).vip.pointsPerGem, next: next && { lvl: next.lvl, points: next.points, left: Math.max(0, next.points - pts) }, progress: next ? Math.max(0, Math.min(1, (pts - base) / Math.max(1, next.points - base))) : 1, effective: eff, slots: { used, total: eff.slots },
    levels: L.map(x => ({ lvl: x.lvl, points: x.points, afkMin: x.afkMin, expPct: x.expPct, goldPct: x.goldPct, slots: x.slots, text: x.text, unlocked: lvl >= x.lvl })),
    unseen: L.filter(x => x.lvl > Number(p.vip_seen) && x.lvl <= lvl).map(x => ({ lvl: x.lvl, afkMin: x.afkMin, expPct: x.expPct, goldPct: x.goldPct, slots: x.slots, text: x.text })) };
}
async function seen(tx, pid) { await tx.q('UPDATE players SET vip_seen = vip_level WHERE id=$1', [pid]); }

// ---- check-in -------------------------------------------------------------------------------------------------------------------------------------------------
const dayNo = (content, now) => Math.floor((now - (cfgOf(content).checkin.resetHourUTC || 0) * 3600000) / DAY);
function state(content, row, now) {                    // what the player sees now: how many days of the cycle are marked and whether today's can be claimed
  const days = cfgOf(content).checkin.days, d = dayNo(content, now), last = row ? Number(row.last_day) : -1, streak = row ? Number(row.streak) : 0, gap = d - last;
  let done = 0, can = true;
  if (row && gap === 0) { done = streak; can = false; }
  else if (row && gap === 1) done = streak >= days.length ? 0 : streak;          // the cycle was finished yesterday: a fresh one starts
  else done = 0;                                                                   // a day was skipped (or the very first visit): back to day 1
  return { days, done, can, today: d, nextAt: (d + 1) * DAY + (cfgOf(content).checkin.resetHourUTC || 0) * 3600000 };
}
async function checkinInfo(tx, content, pid, now) {
  const row = (await tx.q('SELECT streak, last_day FROM checkin WHERE player_id=$1', [pid]))[0], s = state(content, row, now);
  return { days: s.days, done: s.done, can: s.can, day: s.can ? s.done + 1 : s.done, total: s.days.reduce((a, b) => a + b, 0), nextAt: s.nextAt, now };
}
async function checkinClaim(tx, content, pid, now) {
  await tx.q('INSERT INTO checkin (player_id) VALUES ($1) ON CONFLICT DO NOTHING', [pid]);
  const row = (await tx.q('SELECT streak, last_day FROM checkin WHERE player_id=$1 FOR UPDATE', [pid]))[0], s = state(content, row, now);
  if (!s.can) throw new GameError('already', 'Награда за сегодня уже получена', 409);
  const gems = s.days[s.done]; await require('./grants').grant(tx, content, pid, `checkin:${pid}:${s.today}`, { gems }, now);          // one key per player and day: a repeated request pays nothing
  await tx.q('UPDATE checkin SET streak=$2, last_day=$3 WHERE player_id=$1', [pid, s.done + 1, s.today]);
  return { gems };
}
module.exports = { setContent, levelFor, effective, onGemSpent, info, seen, checkinInfo, checkinClaim };
