// Release announcement: when version.json changes, the bot writes to every player once ("corrections were made, the current version is ...").
// A restart with the same version sends nothing. Env: ANNOUNCE=off disables it, ANNOUNCE_ONLY=<telegram id> sends to one chat only (a preview).
const text = (version, areas) => '🛠 Hero Craft — обновление\n\nБыли внесены корректировки. Актуальная версия приложения: v' + version + (areas && areas.length ? '\nКорректировки: ' + areas.join(', ') : '') + '\n\nЗакройте и заново откройте игру, чтобы получить обновление.';
const sleep = ms => new Promise(r => setTimeout(r, ms));

// send(chatId, text) -> { ok, blocked?, retryAfter? }. Returns the stats; a new version is claimed atomically (several instances cannot both send it).
async function run({ db, send, version, areas = [], rateMs = 50, only = null, log = console.log }) {
  const claim = await db.q(`INSERT INTO app_meta (key, value) VALUES ('announced', $1) ON CONFLICT (key) DO UPDATE SET value=$1 WHERE app_meta.value<>$1 RETURNING (xmax = 0) AS fresh`, [version]);
  if (!claim.length) return { skipped: 'same version' };
  if (claim[0].fresh) return { skipped: 'first start' };                                      // the very first run only records the version: no blast on setup
  const ids = only ? [Number(only)] : (await db.q('SELECT id FROM players WHERE hero_created AND id>0 AND NOT bot_blocked ORDER BY id')).map(r => r.id);
  const msg = text(version, areas), st = { version, total: ids.length, sent: 0, blocked: 0, failed: 0 };
  for (const id of ids) {
    let r = await send(id, msg).catch(() => ({ ok: false }));
    if (r.retryAfter) { await sleep(r.retryAfter * 1000); r = await send(id, msg).catch(() => ({ ok: false })); }
    if (r.ok) st.sent++; else if (r.blocked) { st.blocked++; await db.q('UPDATE players SET bot_blocked=true WHERE id=$1', [id]); } else st.failed++;
    await sleep(rateMs);                                                                      // ~20 messages a second, under Telegram's 30/s limit
  }
  log('[announce] ' + JSON.stringify(st)); return st;
}
module.exports = { run, text };
