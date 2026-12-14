// Game content (items, grades, perks, bosses, achievements, economy) is DATA in src/content/*.json.
// New grade / item family / perk / boss / achievement = edit JSON, no code changes.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function load(dir = path.join(__dirname, 'content')) {
  const read = f => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  const economy = read('economy.json'), gradesJson = read('grades.json'), classes = read('classes.json');
  const families = read('item_families.json').families, talents = read('talents.json'), perksJson = read('perks.json'), perks = perksJson.perks, perkSchools = perksJson.schools;
  const names = read('names.json'), dungeon = read('dungeon.json'), forge = read('forge.json'), shop = read('shop.json'), body = read('body.json'), worldboss = read('worldboss.json'), events = read('events.json'), referral = read('referral.json'), pass = read('pass.json'), stages = read('bosses.json').stages, achievements = read('achievements.json').achievements, bots = read('bots.json');
  const allOrder = gradesJson.order, grades = gradesJson.grades;
  // Only `active` grades are in the game for now (NG, D, C); B/A/S stay defined as future content: they never drop, never roll in rewards, and are hidden from the client's grade lists.
  const order = (gradesJson.active || allOrder).filter(g => grades[g]);
  if (!order.length) throw new Error('grades: no active grades');
  const live = t => { for (const g of Object.keys(t)) if (!order.includes(g) && grades[g]) delete t[g]; return t; };       // drop weights of grades that are not active yet

  const templates = {};
  for (const fam of families) {
    allOrder.forEach((g, gi) => {
      const m = grades[g].statMult, stats = {};
      for (const [k, [a, b]] of Object.entries(fam.stats)) stats[k] = [Math.max(1, Math.round(a * m)), Math.max(1, Math.round(b * m))];
      const id = fam.id + '_' + g.toLowerCase();
      templates[id] = { id, family: fam.id, name: fam.name + (g === 'NG' ? '' : ' [' + g + ']'), slots: fam.slots, rigWeapon: fam.rigWeapon || null, noDrop: !!fam.noDrop, rigSlot: fam.rigSlot || null, gender: fam.gender || null, colorable: fam.colorable || 0, match: fam.match || null, weapon: fam.weapon || null, grade: g, gradeIdx: gi,
        stats, value: grades[g].value, visual: fam.visual };
    });
  }
  const bossById = {}, bossOrder = [];
  stages.forEach((st, si) => st.bosses.forEach(b => { bossById[b.id] = { ...b, stage: st.id, stageIdx: si, no: bossOrder.length + 1 }; bossOrder.push(b.id); }));

  // ---- validation (fail fast on broken content)
  for (const b of Object.values(bossById)) live(b.drop.grades);
  live(dungeon.events.chest.grades); live(dungeon.boss.drop.grades);
  for (const t of dungeon.tiers) { live(t.boss.grades); live(t.chest); }                        // tiers: only grades that are in the game drop
  for (const a of Object.values(achievements)) for (const t of a.tiers) if (t.reward.item && grades[t.reward.item.grade] && !order.includes(t.reward.item.grade)) t.reward.item.grade = order[order.length - 1];
  for (const b of Object.values(bossById)) if (!Object.keys(b.drop.grades).length) throw new Error(`boss ${b.id}: no active drop grades`);
  for (const [id, a] of Object.entries(achievements)) for (const t of a.tiers) {
    if (t.reward.perk && !perks[t.reward.perk]) throw new Error(`achievement ${id}: unknown perk ${t.reward.perk}`);
    if (t.reward.item && !grades[t.reward.item.grade]) throw new Error(`achievement ${id}: unknown grade`);
  }
  for (const b of Object.values(bossById)) { if (b.rewards.perk && !perks[b.rewards.perk]) throw new Error(`boss ${b.id}: unknown perk ${b.rewards.perk}`); const pc = b.rewards.perkChance; if (pc !== undefined && !(pc >= 0 && pc <= 1)) throw new Error(`boss ${b.id}: perkChance must be 0..1`); }
  for (const b of Object.values(bossById)) for (const g of Object.keys(b.drop.grades)) if (!grades[g]) throw new Error(`boss ${b.id}: unknown grade ${g}`);
  for (const b of Object.values(bossById)) {          // enemy looks: sliders / size are validated by the same rules the server uses
    const a = b.appearance || {}; const { normalizeSliders, normalizeScale } = require('./bodyshape');
    const ct = { body }; normalizeSliders(ct, a.sliders, 'enemy', true); normalizeScale(ct, a.scale);
    if (a.style !== undefined && !['melee', 'caster'].includes(a.style)) throw new Error(`boss ${b.id}: appearance.style must be melee or caster`);
    if (a.magic !== undefined && !/^#[0-9a-fA-F]{6}$/.test(a.magic)) throw new Error(`boss ${b.id}: appearance.magic must be a #rrggbb colour`);
  }
  for (const k of ['hp', 'attack', 'defense', 'speed', 'crit', 'dodge']) if (!(dungeon.base[k] > 0) || !(dungeon.growth[k] >= 1)) throw new Error(`dungeon: base/growth.${k} missing`);
  if (!(dungeon.floors >= 2) || !dungeon.enemies.length) throw new Error('dungeon: floors >= 2 and at least one enemy required');
  const ids = new Set(); for (const e of dungeon.enemies) { if (!e.id || ids.has(e.id)) throw new Error(`dungeon enemy ${e.name}: unique id required`); ids.add(e.id);
    for (const [k, m] of Object.entries(e.mods || {})) if (!(k in dungeon.base) || !(m >= 0.1 && m <= 3)) throw new Error(`dungeon enemy ${e.name}: bad mod ${k}`);
    const bs = (e.appearance || {}).beast; if (bs !== undefined && (!/^[a-z]+$/.test(bs) || !require('fs').existsSync(require('path').join(__dirname, '..', 'public', 'assets', 'beasts', bs + '.json')))) throw new Error(`dungeon enemy ${e.name}: unknown beast ${bs} (run tools/make-beast.py)`); }
  for (const [f, id] of Object.entries(((dungeon.roster || {}).floors) || {})) if (!(+f >= 1 && +f < dungeon.floors) || !ids.has(id)) throw new Error(`dungeon roster: bad floor ${f} / enemy ${id}`);
  for (const [f, hs] of Object.entries(dungeon.groups.floors)) { if (!(+f >= 1 && +f <= dungeon.floors) || !Array.isArray(hs) || hs.length < 1 || hs.length > 3 || hs.some(i => !ids.has(i))) throw new Error(`dungeon groups: bad floor ${f}`); }
  { const tiers = dungeon.tiers, sw = dungeon.sweep; if (!Array.isArray(tiers) || !tiers.length) throw new Error('dungeon: tiers missing');
    const tid = new Set(); for (const t of tiers) { if (!/^[a-z]+$/.test(t.id || '') || tid.has(t.id)) throw new Error('dungeon tier: unique id [a-z] required'); tid.add(t.id);
      if (!(t.floors >= 2) || !Array.isArray(t.map) || t.map.length !== t.floors || t.map.some(f => !(f >= 1 && f <= dungeon.floors)) || t.map[t.floors - 1] !== dungeon.floors) throw new Error(`dungeon tier ${t.id}: map must list ${'`floors`'} template floors and end with the boss floor`);
      if (!(t.from >= 1) || !(t.step > 0) || !(t.rewardMult > 0)) throw new Error(`dungeon tier ${t.id}: bad from / step / rewardMult`);
      for (const g of [...Object.keys(t.boss.grades), ...Object.keys(t.chest)]) if (!grades[g]) throw new Error(`dungeon tier ${t.id}: unknown grade ${g}`);
      if (!Object.keys(t.boss.grades).length || !Object.keys(t.chest).length) throw new Error(`dungeon tier ${t.id}: no active drop grades`); }
    if (!sw || !(sw.free >= 0) || !Array.isArray(sw.gems) || !(sw.coinMult > 0 && sw.coinMult <= 1) || !(sw.expMult > 0 && sw.expMult <= 1) || !(sw.itemMult >= 0 && sw.itemMult <= 1) || !(sw.energyMult >= 1)) throw new Error('dungeon.sweep invalid'); }
  const ev = dungeon.events; if (!(ev.chance >= 0 && ev.chance <= 1) || !Object.keys(ev.weights).every(k => ['chest', 'spring'].includes(k))) throw new Error('dungeon: bad events');
  for (const g of Object.keys(ev.chest.grades)) if (!grades[g]) throw new Error(`dungeon chest: unknown grade ${g}`);
  if (dungeon.boss.perk && !perks[dungeon.boss.perk]) throw new Error(`dungeon boss: unknown perk ${dungeon.boss.perk}`);
  for (const g of Object.keys(dungeon.boss.drop.grades)) if (!grades[g]) throw new Error(`dungeon boss: unknown grade ${g}`);
  const KINDS = ['intro', 'hit', 'low', 'win', 'die'], chkLines = (who, l) => { if (l === undefined) return; for (const [k, a] of Object.entries(l)) if (!KINDS.includes(k) || !Array.isArray(a) || !a.length || !a.every(x => typeof x === 'string' && x.length <= 80)) throw new Error(`${who}: bad lines.${k}`); };
  for (const b of Object.values(bossById)) chkLines('boss ' + b.id, b.lines);
  for (const e of [...dungeon.enemies, dungeon.elite, dungeon.boss]) chkLines('dungeon ' + e.name, e.lines);
  const pool = gradesJson.bonusPool || [];
  for (const g of allOrder) { const b = grades[g].bonus || { count: 0, ranges: {} }; grades[g].bonus = b;
    if (!(b.count >= 0 && b.count <= pool.length)) throw new Error(`grade ${g}: bonus.count must be 0..${pool.length}`);
    if (b.count) for (const k of pool) { const r = b.ranges[k]; if (!r || !(r[0] >= 0 && r[1] >= r[0])) throw new Error(`grade ${g}: bonus range for ${k}`); } }
  const stat = new Set(['hp', 'attack', 'defense', 'speed', 'crit', 'dodge']);
  for (const t of Object.values(templates)) for (const k of Object.keys(t.stats)) if (!stat.has(k)) throw new Error(`item ${t.id}: unknown stat ${k}`);

  for (const sec of shop.sections) for (const o of sec.offers) {                  // every offer must be buyable: known currency, real grades, positive prices
    const cur = Object.keys(o.price || {}); if (cur.length !== 1 || !(o.price[cur[0]] > 0)) throw new Error(`shop ${o.id}: price must be one positive currency`);
    for (const it of (o.pack && o.pack.items) || []) { live(it.grades); if (!Object.keys(it.grades).length) throw new Error(`shop ${o.id}: no active grades`); for (const g of Object.keys(it.grades)) if (!grades[g]) throw new Error(`shop ${o.id}: unknown grade ${g}`); }
  }
  { const sw = economy.sweep; if (!sw || !(sw.sec > 0) || !(sw.free >= 0) || !Array.isArray(sw.gems) || sw.gems.some(g => !(g > 0))) throw new Error('economy.sweep invalid'); }
  { const w = worldboss, b = w.boost; if (!(w.cycleSec > w.prepSec && w.prepSec > 0 && w.attempts >= 1 && w.maxSec > 0 && w.rageEverySec > 0 && w.barHp > 0) || !w.bosses.length || b.gems.length < b.maxPurchases) throw new Error('worldboss config invalid');
    for (const x of w.bosses) { const bs = (x.appearance || {}).beast; if (!/^[a-z]+$/.test(bs || '') || !require('fs').existsSync(require('path').join(__dirname, '..', 'public', 'assets', 'beasts', bs + '.json'))) throw new Error(`worldboss ${x.id}: unknown beast`); } }
  for (const e of events.sales) { if (!(e.pct > 0 && e.pct < 100 && e.periodSec > 0 && e.lenSec > 0 && e.lenSec <= e.periodSec && e.offsetSec >= 0) || !(e.offers === 'all' || (Array.isArray(e.offers) && e.offers.length))) throw new Error(`events: bad sale ${e.id}`);
    if (Array.isArray(e.offers)) for (const id of e.offers) if (!shop.sections.some(sc => sc.offers.some(o => o.id === id))) throw new Error(`events: sale ${e.id} has unknown offer ${id}`); }
  { const r = referral; if (!r.friend || !r.inviter || !r.inviter.join || !Array.isArray(r.inviter.milestones) || r.inviter.milestones.some(m => !(m.lvl > 1))) throw new Error('referral config invalid'); }
  { const P = pass; if (!(P.step > 0 && P.seasonDays > 0 && P.levels.length > 0 && P.quests.length > 0 && P.sub.priceGram > 0 && P.sub.days > 0 && P.sub.dripDays <= P.sub.days) || Number.isNaN(Date.parse(P.epoch))) throw new Error('pass config invalid');
    const ok = b => Object.entries(b).every(([k, v]) => k === 'items' ? v.every(i => order.includes(i.grade)) : (k === 'exp' || economy.currencies.includes(k)) && v > 0);
    P.levels.forEach((L, i) => { if (!ok(L.free) || !ok(L.premium)) throw new Error('pass level ' + (i + 1) + ' invalid'); }); }
  const version = crypto.createHash('sha1').update(JSON.stringify([economy, gradesJson, classes, families, perksJson, talents, stages, achievements, body, dungeon, forge, shop, worldboss, events, referral, pass])).digest('hex').slice(0, 10);
  const talentNodes = {}; for (const [bid, b] of Object.entries(talents.branches)) for (const [id, n] of Object.entries(b.nodes)) { talentNodes[id] = { ...n, branch: bid, id }; if (n.tier < 1 || n.tier > talents.gates.length || !(n.max >= 1)) throw new Error('talent ' + id + ': bad tier/max'); for (const x of n.excl || []) if (!b.nodes[x]) throw new Error('talent ' + id + ': unknown excl ' + x); }
  return { pass, referral, events, worldboss, talents, talentNodes, perkSchools, bonusPool: pool, dungeon, forge, shop, body, economy, order, grades, classes, families, templates, perks, stages, bossById, bossOrder, achievements, bots, version,
    catalogueHas(tpl) { return !this.catalogue || require('./catalogue').has(this.catalogue, tpl); },
    // display name by look: noun of the family + epithet; each look of a family gets its own pair (ordinal in the catalogue), without a catalogue the item serial is used
    itemName(tpl, look, serial) {
      const nouns = names.nouns[tpl.family], M = names.epithets.length; if (!nouns) return tpl.name;
      let n = serial || 0;
      if (look && this.catalogue) { const c = require('./catalogue').candidates(this.catalogue, tpl, 'Male', tpl.slots[0]).map(e => e.key).filter((k, i, a) => a.indexOf(k) === i).sort(), i = c.indexOf(look); if (i >= 0) n = i; }
      const N = nouns.length, off = [...tpl.family].reduce((a, ch) => a + ch.charCodeAt(0), 0), q = Math.floor(n / N);
      return nouns[n % N] + ' ' + names.epithets[(n * 7 + q + off) % M] + (tpl.grade === 'NG' ? '' : ' [' + tpl.grade + ']');
    },
    catalogue: null,                                  // set by setCatalogue(): real exported variants per body / slot
    setCatalogue(manifests) { this.catalogue = require('./catalogue').build(manifests); },
    rollLook(tpl, slot) { return this.catalogue ? require('./catalogue').rollLook(this.catalogue, tpl, slot || tpl.slots[0], Math.random) : null; },
    // sprite id of an item for a body type: the exported variant chosen by its `look`, else the placeholder list of the family
    visualFor(tpl, bodyType, slot, look) {
      if (this.catalogue) { const v = require('./catalogue').resolve(this.catalogue, tpl, bodyType, slot || tpl.slots[0], look); if (v) return v; }
      const l = (tpl.visual[bodyType] || tpl.visual.Male || []); return l.length ? l[tpl.gradeIdx % l.length] : null;
    } };
}
module.exports = { load };
