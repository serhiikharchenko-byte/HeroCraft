const { GameError } = require('./errors');
const clock = require('./clock');
const auth = require('./auth');
const players = require('./players');
const economy = require('./economy');
const items = require('./items');
const combat = require('./combat');
const market = require('./market');
const shop = require('./shop');
const forge = require('./forge');
const talents = require('./talents');
const perks = require('./perks');
const afk = require('./afk'), sweep = require('./sweep');
const ach = require('./achievements');
const me = require('./me');
const hero = require('./hero');
const dungeon = require('./dungeon');
const clans = require('./clans'), chat = require('./chat'), wb = require('./worldboss'), friends = require('./friends');

const FACE_SLOTS = ['hair', 'eyes', 'eyebrow', 'mouth', 'nose', 'ear', 'facialhair'];
function look(h) {                                          // just enough of a hero's appearance to draw a face icon (no gear, no stats)
  if (!h || typeof h !== 'object') return null;
  const items = {}; for (const k of FACE_SLOTS) if (h.items && h.items[k]) items[k] = h.items[k];
  return { body: h.body, skin: h.skin, colors: h.colors || {}, items, sliders: h.sliders || {} };
}
function createApi({ db, content, allowedAppearance, botToken }) {
  const buckets = new Map();
  function rateOk(pid) {                                    // token bucket per player
    const r = content.economy.rate, t = Date.now(); let b = buckets.get(pid) || { n: r.burst, t };
    b.n = Math.min(r.burst, b.n + (t - b.t) / 1000 * r.perSec); b.t = t;
    if (b.n < 1) { buckets.set(pid, b); return false; } b.n -= 1; buckets.set(pid, b); return true;
  }
  const int = (v, name) => { if (!Number.isInteger(v)) throw new GameError('bad_' + name, 'Некорректный параметр ' + name); return v; };
  const str = (v, name, max = 80) => { if (typeof v !== 'string' || !v || v.length > max) throw new GameError('bad_' + name, 'Некорректный параметр ' + name); return v; };

  const NET = {                                              // routes that talk to the TON API: they open their own short transactions
    'POST /api/wallet/check': c => require('./wallet').checkNow(db, content, c.pid, c.now),
    'POST /api/wallet/claim': c => require('./wallet').claim(db, content, c.pid, c.body.hash, c.now),
  };
  const walletDomain = host => { const u = process.env.PUBLIC_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? 'https://' + process.env.RAILWAY_PUBLIC_DOMAIN : ''); try { return u ? new URL(u).host : String(host || ''); } catch (e) { return String(host || ''); } };
  const R = {
    'GET /api/me': (tx, c) => me.getMe(tx, content, c.pid, c.now),
    'GET /api/nick/check': (tx, c) => require('./nick').available(tx, c.pid, String(c.query.nick || '')),
    'POST /api/hero/create': async (tx, c) => { await hero.create(tx, content, c.pid, c.body, allowedAppearance, c.now); return me.getMe(tx, content, c.pid, c.now); },
    'POST /api/hero/change': async (tx, c) => { await players.lock(tx, c.pid); await hero.change(tx, content, c.pid, c.body, allowedAppearance); return me.getMe(tx, content, c.pid, c.now); },
    'POST /api/hero/reset': async (tx, c) => { if (process.env.ALLOW_RESET !== '1') throw new GameError('forbidden', 'Недоступно', 403); await hero.reset(tx, content, c.pid); return me.getMe(tx, content, c.pid, c.now); },
    'GET /api/inventory': (tx, c) => items.inventory(tx, content, c.pid),
    'POST /api/equip': async (tx, c) => { await players.lock(tx, c.pid); await items.equip(tx, content, c.pid, str(c.body.itemId, 'itemId'), str(c.body.slot, 'slot')); await combat.refreshPower(tx, content, c.pid); return me.getMe(tx, content, c.pid, c.now); },
    'POST /api/item/lock': async (tx, c) => { const id = str(c.body.itemId, 'itemId'), on = c.body.locked === true; const u = await tx.q('UPDATE items SET fav=$3 WHERE id=$1 AND owner_id=$2 RETURNING id', [id, c.pid, on]); if (!u.length) throw new GameError('not_owner', 'Предмет не ваш', 403); return { ok: true, itemId: id, locked: on }; },
    'POST /api/item/recolor': async (tx, c) => { await players.lock(tx, c.pid); const colors = c.body.colors === null ? null : c.body.colors; if (colors !== null && (typeof colors !== 'object' || Array.isArray(colors))) throw new GameError('bad_color', 'Неверные цвета'); await items.recolor(tx, content, c.pid, str(c.body.itemId, 'itemId'), colors, c.now); return me.getMe(tx, content, c.pid, c.now); },
    'POST /api/paint/craft': async (tx, c) => {                       // N parts -> 1 paint
      await players.lock(tx, c.pid); const per = content.economy.paint.perPaint;
      if (!((await economy.balances(tx, c.pid)).paintparts >= per)) throw new GameError('no_parts', 'Недостаточно частей краски', 402);
      await economy.debit(tx, c.pid, 'paintparts', per, 'paint_craft', 'craft', c.pid + ':' + c.now, c.now);
      await economy.credit(tx, c.pid, 'paint', 1, 'paint_craft', 'craft', c.pid + ':' + c.now, c.now);
      return me.getMe(tx, content, c.pid, c.now);
    },
    'POST /api/unequip': async (tx, c) => { await players.lock(tx, c.pid); await items.unequip(tx, c.pid, str(c.body.slot, 'slot')); await combat.refreshPower(tx, content, c.pid); return me.getMe(tx, content, c.pid, c.now); },
    'POST /api/perk/set': async (tx, c) => { await perks.setSlot(tx, content, c.pid, int(c.body.idx, 'idx'), c.body.perkId || null, c.now); return me.getMe(tx, content, c.pid, c.now); },
    'POST /api/collect': async (tx, c) => {
      const p = await players.lock(tx, c.pid), a = afk.accrued(content, p, await afk.beaten(tx, c.pid), c.now);
      if (a.sec < a.minSec || (a.coins <= 0 && a.exp <= 0)) return { amount: 0, exp: 0, parts: 0 };
      await tx.q('UPDATE players SET collect_at=$1 WHERE id=$2', [c.now, c.pid]);
      const paid = await afk.pay(tx, content, c.pid, a, 'collect:' + c.pid + ':' + c.now, c.now);
      await require('./pass').track(tx, content, c.pid, 'collect', 1, c.now);
      return paid;
    },
    'GET /api/pass': (tx, c) => require('./pass').info(tx, content, c.pid, c.now),
    'POST /api/pass/quest': async (tx, c) => { const r = await require('./pass').claimQuest(tx, content, c.pid, str(c.body.id, 'id'), c.now); return { ...r, me: await me.getMe(tx, content, c.pid, c.now) }; },
    'POST /api/pass/claim': async (tx, c) => { const b = c.body || {}, r = await require('./pass').claimLevels(tx, content, c.pid, c.now, b.lvl ? { lvl: int(b.lvl, 'lvl'), track: b.track === 'premium' ? 'premium' : 'free' } : null); return { ...r, me: await me.getMe(tx, content, c.pid, c.now) }; },
    'POST /api/sub/buy': async (tx, c) => { const r = await require('./pass').buySub(tx, content, c.pid, c.now); return { ...r, me: await me.getMe(tx, content, c.pid, c.now) }; },
    'POST /api/sub/drip': async (tx, c) => { const r = await require('./pass').claimDrip(tx, content, c.pid, c.now); return { ...r, me: await me.getMe(tx, content, c.pid, c.now) }; },
    'GET /api/sweep': (tx, c) => sweep.info(tx, content, c.pid, c.now),
    'POST /api/sweep': async (tx, c) => { const r = await sweep.run(tx, content, c.pid, c.now); return { ...r, me: await me.getMe(tx, content, c.pid, c.now) }; },
    'GET /api/events': async (tx, c) => { const h = await require('./events').hub(tx, content, c.pid, c.now); return { ...h, events: h.events.filter(e => e.kind !== 'sale' || e.endsAt > c.now) }; },
    'GET /api/friends': (tx, c) => friends.info(tx, content, c.pid),
    'POST /api/friends/claim': async (tx, c) => { const r = await friends.claim(tx, content, c.pid, c.now); return { ...r, me: await me.getMe(tx, content, c.pid, c.now) }; },
    'GET /api/worldboss': (tx, c) => wb.info(tx, content, c.pid, c.now),
    'POST /api/worldboss/boost': async (tx, c) => { const r = await wb.boost(tx, content, c.pid, c.now); return { ...r, me: await me.getMe(tx, content, c.pid, c.now) }; },
    'POST /api/worldboss/fight': (tx, c) => wb.fight(tx, content, c.pid, c.now),
    'POST /api/worldboss/claim': async (tx, c) => { const r = await wb.claim(tx, content, c.pid, c.now); return { ...r, me: await me.getMe(tx, content, c.pid, c.now) }; },
    'GET /api/bosses': (tx, c) => me.bossList(tx, content, c.pid),
    'POST /api/battle/pve': (tx, c) => combat.pve(tx, content, c.pid, str(c.body.bossId, 'bossId'), c.now),
    'GET /api/dungeon': (tx, c) => dungeon.info(tx, content, c.pid, c.query && c.query.tier, c.now),
    'GET /api/shop': (tx, c) => shop.list(tx, content, c.pid, c.now),
    'POST /api/shop/drip': async (tx, c) => { const r = await shop.claimDrip(tx, content, c.pid, c.now); return { ...r, me: await me.getMe(tx, content, c.pid, c.now) }; },
    'POST /api/energy/can': async (tx, c) => { const r = await shop.useCan(tx, content, c.pid, c.now); return { ...r, me: await me.getMe(tx, content, c.pid, c.now) }; },
    'POST /api/shop/buy': async (tx, c) => { const r = await shop.buy(tx, content, c.pid, str(c.body.offer, 'offer'), c.now); return { ...r, me: await me.getMe(tx, content, c.pid, c.now) }; },
    'POST /api/talent/learn': async (tx, c) => { await talents.learn(tx, content, c.pid, str(c.body.node, 'node')); return me.getMe(tx, content, c.pid, c.now); },
    'POST /api/talent/reset': async (tx, c) => { const r = await talents.reset(tx, content, c.pid, c.now); return { ...r, me: await me.getMe(tx, content, c.pid, c.now) }; },
    'POST /api/forge/upgrade': async (tx, c) => { const r = await forge.upgrade(tx, content, c.pid, str(c.body.itemId, 'itemId'), c.now); return { ...r, me: await me.getMe(tx, content, c.pid, c.now) }; },
    'POST /api/forge/reforge': async (tx, c) => { const r = await forge.reforge(tx, content, c.pid, c.body.itemIds, c.now); return { ...r, me: await me.getMe(tx, content, c.pid, c.now) }; },
    'POST /api/forge/salvage': async (tx, c) => { const r = await forge.salvage(tx, content, c.pid, c.body.itemIds, c.now); return { ...r, me: await me.getMe(tx, content, c.pid, c.now) }; },
    'POST /api/forge/gender': async (tx, c) => { const r = await forge.gender(tx, content, c.pid, str(c.body.itemId, 'itemId'), c.now); return { ...r, me: await me.getMe(tx, content, c.pid, c.now) }; },
    'POST /api/forge/craft': async (tx, c) => { const r = await forge.craft(tx, content, c.pid, str(c.body.grade, 'grade'), c.now); return { ...r, me: await me.getMe(tx, content, c.pid, c.now) }; },
    'POST /api/dungeon/start': (tx, c) => dungeon.start(tx, content, c.pid, c.now, c.body && c.body.tier),
    'POST /api/dungeon/sweep': (tx, c) => dungeon.sweep(tx, content, c.pid, str(c.body && c.body.tier, 'tier'), c.now),
    'POST /api/dungeon/fight': (tx, c) => dungeon.fight(tx, content, c.pid, c.now, !!(c.body && c.body.live)),
    'POST /api/dungeon/finish': (tx, c) => dungeon.finish(tx, content, c.pid, c.now),
    'POST /api/dungeon/potion': (tx, c) => dungeon.potion(tx, content, c.pid, Number(c.body.at), c.now),
    'POST /api/dungeon/use': (tx, c) => dungeon.use(tx, content, c.pid, str(c.body.item, 'item'), c.now),
    'POST /api/dungeon/leave': (tx, c) => dungeon.leave(tx, content, c.pid, c.now),
    'GET /api/arena/opponents': (tx, c) => combat.opponents(tx, content, c.pid, c.now),
    'POST /api/battle/arena': (tx, c) => combat.arena(tx, content, c.pid, c.body.revenge ? '' : str(c.body.token, 'token', 300), c.now, c.body.revenge ? String(c.body.revenge) : null),
    'GET /api/arena/rewards': async (tx, c) => { const aw = require('./arenaweek'); await aw.tick(tx, content, c.now); return aw.info(tx, content, c.pid, c.now); },
    'GET /api/arena/log': (tx, c) => combat.arenaLog(tx, content, c.pid, c.now),
    'GET /api/battle': (tx, c) => combat.replay(tx, c.pid, c.query.id),
    'GET /api/history/battles': (tx, c) => combat.history(tx, c.pid),
    'GET /api/achievements': (tx, c) => ach.list(tx, content, c.pid),
    'POST /api/achievements/claim': async (tx, c) => { await players.lock(tx, c.pid); const r = await ach.claim(tx, content, c.pid, str(c.body.id, 'id'), c.now); return { ...r, me: await me.getMe(tx, content, c.pid, c.now) }; },
    'GET /api/leaderboard': async (tx, c) => (await require('./arenaweek').tick(tx, content, c.now), await tx.q('SELECT id, COALESCE(nick,name) AS name, level, rating, power, cls, hero FROM players WHERE hero_created AND id>0 ORDER BY rating DESC, id ASC LIMIT 50')).map(({ hero, ...r }, i) => ({ rank: i + 1, ...r, look: look(hero) })),
    'GET /api/player': (tx, c) => require('./profile').view(tx, content, parseInt(c.query.id, 10)),
    'GET /api/chat': (tx, c) => chat.list(tx, content, c.pid, { channel: c.query.channel, after: parseInt(c.query.after, 10), with: c.query.with }),
    'POST /api/chat': (tx, c) => chat.post(tx, content, c.pid, c.body, c.now),
    'POST /api/chat/cancel': (tx, c) => chat.remove(tx, c.pid, parseInt(c.body && c.body.id, 10)),
    'POST /api/chat/unqueue': (tx, c) => chat.adsUnqueue(tx, c.pid, c.now),
    'POST /api/chat/dms': (tx, c) => chat.threads(tx, c.pid, c.body && c.body.seen),
    'GET /api/wallet': (tx, c) => require('./wallet').info(tx, content, c.pid, c.now),
    'POST /api/wallet/payload': (tx, c) => ({ payload: require('./wallet').payloadFor(c.pid, c.now) }),
    'POST /api/wallet/link': (tx, c) => require('./wallet').link(tx, content, c.pid, c.body, c.now, walletDomain(c.host)),
    'POST /api/wallet/unlink': (tx, c) => require('./wallet').unlink(tx, content, c.pid, c.now),
    'GET /api/coop': (tx, c) => require('./coop').info(tx, content, c.pid, c.now),
    'GET /api/checkin': (tx, c) => require('./vip').checkinInfo(tx, content, c.pid, c.now),
    'POST /api/checkin/claim': async (tx, c) => { const r = await require('./vip').checkinClaim(tx, content, c.pid, c.now); return { ...r, checkin: await require('./vip').checkinInfo(tx, content, c.pid, c.now), me: await me.getMe(tx, content, c.pid, c.now) }; },
    'GET /api/vip': (tx, c) => require('./vip').info(tx, content, c.pid),
    'POST /api/vip/seen': async (tx, c) => { await require('./vip').seen(tx, c.pid); return require('./vip').info(tx, content, c.pid); },
    'GET /api/coop/open': (tx, c) => require('./coop').openGroups(tx, content, c.pid, c.query || {}, c.now),
    'POST /api/coop/create': async (tx, c) => { await require('./coop').create(tx, content, c.pid, c.body, c.now); return require('./coop').info(tx, content, c.pid, c.now); },
    'POST /api/coop/join': async (tx, c) => { await require('./coop').join(tx, content, c.pid, c.body, c.now); return require('./coop').info(tx, content, c.pid, c.now); },
    'POST /api/coop/invite': async (tx, c) => { await require('./coop').invite(tx, content, c.pid, c.body, c.now); return require('./coop').info(tx, content, c.pid, c.now); },
    'POST /api/coop/decline': async (tx, c) => { await require('./coop').decline(tx, content, c.pid, c.body); return require('./coop').info(tx, content, c.pid, c.now); },
    'POST /api/coop/leave': async (tx, c) => { await require('./coop').leave(tx, content, c.pid); return require('./coop').info(tx, content, c.pid, c.now); },
    'POST /api/coop/solo': async (tx, c) => { await require('./coop').solo(tx, content, c.pid, c.body, c.now); return { ...(await require('./coop').info(tx, content, c.pid, c.now)), me: await me.getMe(tx, content, c.pid, c.now) }; },
    'POST /api/coop/snow': async (tx, c) => { const r = await require('./coop').snowPlay(tx, content, c.pid, c.now); return { ...r, info: await require('./coop').snowInfo(tx, content, c.pid, c.now), me: await me.getMe(tx, content, c.pid, c.now) }; },
    'POST /api/coop/start': async (tx, c) => { await require('./coop').start(tx, content, c.pid, c.now); return { ...(await require('./coop').info(tx, content, c.pid, c.now)), me: await me.getMe(tx, content, c.pid, c.now) }; },
    'GET /api/clan': (tx, c) => clans.mine(tx, content, c.pid),
    'GET /api/clans': (tx) => clans.list(tx, content),
    'GET /api/clan/view': (tx, c) => clans.view(tx, content, parseInt(c.query.id, 10)),
    'POST /api/clan/create': async (tx, c) => { await clans.create(tx, content, c.pid, c.body, c.now); return clans.mine(tx, content, c.pid); },
    'POST /api/clan/join': async (tx, c) => { await clans.join(tx, content, c.pid, parseInt(c.body.id, 10), c.now); return clans.mine(tx, content, c.pid); },
    'GET /api/clanwar': (tx, c) => require('./clanwar').info(tx, content, c.pid, c.now),
    'GET /api/clanwar/cell': (tx, c) => require('./clanwar').cellInfo(tx, content, c.pid, c.query.i, c.now),
    'POST /api/clanwar/group': async (tx, c) => { await require('./clanwar').setGroup(tx, content, c.pid, c.body, c.now); return require('./clanwar').cellInfo(tx, content, c.pid, c.body.cell, c.now); },
    'POST /api/clanwar/group/cancel': async (tx, c) => { await require('./clanwar').cancelGroup(tx, content, c.pid, c.body, c.now); return require('./clanwar').cellInfo(tx, content, c.pid, c.body.cell, c.now); },
    'POST /api/clan/donate': async (tx, c) => { await require('./clanwar').donate(tx, content, c.pid, c.body && c.body.gems, c.now); const r = await clans.mine(tx, content, c.pid); return { ...r, me: await me.getMe(tx, content, c.pid, c.now) }; },
    'POST /api/clan/seat': async (tx, c) => { await require('./clanwar').buySeat(tx, content, c.pid); return clans.mine(tx, content, c.pid); },
    'POST /api/clan/leave': async (tx, c) => { await clans.leave(tx, content, c.pid); return clans.mine(tx, content, c.pid); },
    'GET /api/market': (tx, c) => market.search(tx, content, c.query, c.pid),
    'POST /api/market/list': (tx, c) => market.list(tx, content, c.pid, str(c.body.itemId, 'itemId'), int(c.body.price, 'price'), c.now),
    'POST /api/market/cancel': async (tx, c) => { await market.cancel(tx, content, c.pid, int(c.body.listingId, 'listingId')); return { ok: true }; },
    'POST /api/market/buy': async (tx, c) => { const r = await market.buy(tx, content, c.pid, int(c.body.listingId, 'listingId'), c.now); return { ...r, me: await me.getMe(tx, content, c.pid, c.now) }; },
    'GET /api/market/history': (tx, c) => market.history(tx, content, c.pid),
  };

  return async function handle(req, res, url, readBody) {
    const send = (code, obj) => { const b = JSON.stringify(obj); res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(b); };
    const key = req.method + ' ' + url.pathname, net = NET[key], route = R[key] || (net && (() => null));
    if (!route) return send(404, { ok: false, error: 'not_found' });
    const user = auth.authenticate(req, botToken);
    if (!user) return send(401, { ok: false, error: 'unauthorized' });
    if (!rateOk(user.id)) return send(429, { ok: false, error: 'rate_limited' });
    let body = {};
    if (req.method === 'POST') { try { body = JSON.parse((await readBody(req, 16 * 1024)) || '{}'); } catch (e) { return send(400, { ok: false, error: 'bad_json' }); } }
    const query = Object.fromEntries(url.searchParams);
    try {
      const now = clock.now();
      let data;
      if (net) { await db.tx(tx => players.ensure(tx, content, user.id, user.name, now, user.ref, user.tg)); data = await net({ pid: user.id, body, now }); }
      else data = await db.tx(async tx => { await players.ensure(tx, content, user.id, user.name, now, user.ref, user.tg); return route(tx, { pid: user.id, body, query, now, host: req.headers.host }); });
      return send(200, { ok: true, data });
    } catch (e) {
      if (e instanceof GameError) return send(e.status, { ok: false, error: e.code, message: e.message });
      if (e && (e.code === '23505' || e.code === '23514')) return send(409, { ok: false, error: 'conflict', message: 'Конфликт данных, повторите' });
      console.error('[api]', req.method, url.pathname, e);
      return send(500, { ok: false, error: 'server_error' });
    }
  };
}
module.exports = { createApi };
