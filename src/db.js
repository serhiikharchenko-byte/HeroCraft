// DB adapter. Production: PostgreSQL via DATABASE_URL (Railway Postgres). Dev/tests: embedded Postgres (PGlite) - same SQL.
const fs = require('fs');
const path = require('path');

async function open(opts = {}) {
  let raw;
  if (process.env.DATABASE_URL && !opts.embedded) {
    const pg = require('pg');
    pg.types.setTypeParser(20, v => Number(v));            // bigint -> number (ids/amounts stay far below 2^53)
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.PGSSL === 'require' ? { rejectUnauthorized: false } : undefined, max: 10 });
    raw = {
      kind: 'pg',
      q: (s, p) => pool.query(s, p).then(r => r.rows),
      tx: async fn => {
        const c = await pool.connect();
        try { await c.query('BEGIN'); const r = await fn({ q: (s, p) => c.query(s, p).then(x => x.rows) }); await c.query('COMMIT'); return r; }
        catch (e) { try { await c.query('ROLLBACK'); } catch (_) {} throw e; }
        finally { c.release(); }
      },
      exec: s => pool.query(s),
      close: () => pool.end(),
    };
  } else {
    const { PGlite } = require('@electric-sql/pglite');
    const db = new PGlite(opts.dataDir || undefined, { parsers: { 20: v => Number(v) } });
    await db.waitReady;
    let chain = Promise.resolve();                           // PGlite is single-connection: serialise transactions
    raw = {
      kind: 'pglite',
      q: (s, p) => db.query(s, p).then(r => r.rows),
      tx: fn => { const run = chain.then(() => db.transaction(t => fn({ q: (s, p) => t.query(s, p).then(x => x.rows) }))); chain = run.catch(() => {}); return run; },
      exec: s => db.exec(s),
      close: () => db.close(),
    };
  }
  await migrate(raw);
  return raw;
}

async function migrate(db) {
  await db.exec('CREATE TABLE IF NOT EXISTS schema_version (name text PRIMARY KEY, ts bigint)');
  const dir = path.join(__dirname, 'migrations');
  for (const f of fs.readdirSync(dir).filter(x => x.endsWith('.sql')).sort()) {
    const done = await db.q('SELECT 1 FROM schema_version WHERE name=$1', [f]);
    if (done.length) continue;
    await db.exec(fs.readFileSync(path.join(dir, f), 'utf8'));
    await db.q('INSERT INTO schema_version (name, ts) VALUES ($1,$2)', [f, Date.now()]);
  }
}
module.exports = { open };
