const players = require('./players');
const afk = require('./afk');
const economy = require('./economy');
const items = require('./items');
const combat = require('./combat');
const ach = require('./achievements');
const { expNeeded } = require('./stats');

// what beating a stage adds to the 24 h AFK farm (the stage itself pays nothing)
function stageGain(content, b) {
  const c = content.economy.collect, pieces = {}; for (const [g, v] of Object.entries((b.afk || {}).pieces || {})) if (content.order.includes(g)) pieces[g] = Math.round(v * 86400);
  return { coins: Math.round(c.perBoss * 86400), exp: Math.round(c.expPerBoss * 86400), pieces };
}
async function bossList(tx, content, pid) {
  const wins = {}; for (const r of await tx.q('SELECT boss_id, wins FROM boss_progress WHERE player_id=$1', [pid])) wins[r.boss_id] = r.wins;
  return content.stages.map(st => ({ id: st.id, name: st.name, bosses: st.bosses.map(b => {
    const idx = content.bossOrder.indexOf(b.id), unlocked = idx === 0 || (wins[content.bossOrder[idx - 1]] || 0) > 0;
    return { id: b.id, name: b.name, level: b.level, no: content.bossById[b.id].no, wins: wins[b.id] || 0, unlocked, code: b.code, gain: stageGain(content, b), power: Math.round(Object.entries(content.economy.power).reduce((t, [k, w]) => t + (b.stats[k] || 0) * w, 0)) };
  }) }));
}
async function getMe(tx, content, pid, now) {
  const p = (await tx.q('SELECT * FROM players WHERE id=$1', [pid]))[0];
  const c = await combat.loadCombatant(tx, content, pid);
  const inv = await items.inventory(tx, content, pid);
  const runes = (await tx.q('SELECT id, perk_id FROM perk_owned WHERE player_id=$1 ORDER BY ts, id', [pid])).map(r => ({ id: r.id, perkId: r.perk_id })), owned = runes.map(r => r.perkId);
  const slots = await tx.q('SELECT idx, perk_id FROM perk_slots WHERE player_id=$1 ORDER BY idx', [pid]);
  const cur = players.energyNow(content, p, now), e = content.economy.energy;
  const next = cur >= e.max ? 0 : e.regenSec - Math.floor(((now - p.energy_at) / 1000) % e.regenSec);
  return {
    player: { id: p.id, name: p.nick || p.name, tgName: p.name, level: p.level, exp: p.exp, expNeed: expNeed(content, p.level), rating: p.rating, power: c.power, cls: p.cls, heroCreated: p.hero_created, vip: { level: Number(p.vip_level) || 0, points: Number(p.vip_points) || 0 }, premium: players.isPremium(p, now), premiumUntil: Number(p.premium_until) > now ? Number(p.premium_until) : 0 }, achReady: await ach.ready(tx, pid), passBadge: (await require('./pass').info(tx, content, pid, now)).badge,
    balances: await economy.balances(tx, pid), stats: c.stats, hero: c.appearance, bodyType: (p.hero || {}).body,
    energy: { cur, max: e.max, regenSec: e.regenSec, nextIn: next, costs: { pve: e.pve, arena: e.arena } },
    inventory: inv, perks: { owned, runes, slots, slotCount: content.economy.perkSlotsBase + (players.isPremium(p, now) ? content.economy.premium.perkSlots : 0), all: content.perks, schools: content.perkSchools }, talents: await require('./talents').info(tx, content, pid, p.level),
    tbs: (({ SKILLS, RULES }) => ({ skills: SKILLS, rules: RULES }))(require('./tbs')), classes: content.classes, grades: content.grades, order: content.order,
    collect: collectInfo(content, p, await afk.beaten(tx, pid), now),
    arenaCfg: content.economy.arena, powerW: content.economy.power, sweepPrices: content.economy.sweep.gems, clanCost: content.economy.clan.createCost, levelMax: content.economy.level.max, paint: content.economy.paint, consumables: content.dungeon.consumables, forge: content.forge, marketCfg: { feePct: content.economy.market.feePct, priceBand: content.economy.market.priceBand, maxActive: content.economy.market.maxActive, minAgeSec: content.economy.market.minAccountAgeSec, relistSec: content.economy.market.relistCooldownSec, washLimit: content.economy.market.washLimit24h, currency: content.economy.market.currency },
    contentVersion: content.version, appVersion: require('./version').label, canReset: process.env.ALLOW_RESET === '1', support: process.env.SUPPORT_URL || '',
  };
}
function collectInfo(content, p, bosses, now) {
  const a = afk.accrued(content, p, bosses, now);
  const F = content.forge.afk, E = content.economy.collect, pieces = {}, pp = a.piecesPerSec; for (const g of content.order) if (pp[g]) pieces[g] = pp[g];
  return { perSec: a.coinsPerSec, expPerSec: a.expPerSec, capSec: a.capSec, cap: Math.floor(a.capSec * a.coinsPerSec), sec: a.sec, away: a.away, ready: a.coins, readyExp: a.exp, minSec: a.minSec,
    // what the AFK info sheet explains: every rate per second, so the client can show per hour / per 24 h without a second copy of the formulas
    partsPerSec: a.partsPerSec, scrollsPerSec: F.scrollsPerSec + F.scrollsPerBoss * bosses, pieces, bosses, perLevel: E.perLevel, perBoss: E.perBoss, premiumMult: E.premiumCapMult, baseCapSec: E.capSec };
}
const expNeed = (content, level) => expNeeded(content, level);
module.exports = { getMe, bossList };
