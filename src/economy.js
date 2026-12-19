const { GameError } = require('./errors');
// Every money movement = one ledger row with a UNIQUE (player, currency, reason, ref) key. Replaying the same operation is a no-op.
async function credit(tx, pid, cur, amt, reason, refType, refId, ts) {
  if (!(amt > 0)) return false;
  const ins = await tx.q(`INSERT INTO ledger (player_id,currency,delta,balance_after,reason,ref_type,ref_id,ts) VALUES ($1,$2,$3,0,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING id`,
    [pid, cur, amt, reason, refType, String(refId), ts]);
  if (!ins.length) return false;                                           // duplicate -> already applied
  const b = await tx.q(`INSERT INTO balances (player_id,currency,amount) VALUES ($1,$2,$3) ON CONFLICT (player_id,currency) DO UPDATE SET amount = balances.amount + $3 RETURNING amount`, [pid, cur, amt]);
  await tx.q('UPDATE ledger SET balance_after=$1 WHERE id=$2', [b[0].amount, ins[0].id]);
  return true;
}
async function debit(tx, pid, cur, amt, reason, refType, refId, ts) {
  if (!(amt > 0)) throw new GameError('bad_amount', 'Некорректная сумма');
  const ins = await tx.q(`INSERT INTO ledger (player_id,currency,delta,balance_after,reason,ref_type,ref_id,ts) VALUES ($1,$2,$3,0,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING id`,
    [pid, cur, -amt, reason, refType, String(refId), ts]);
  if (!ins.length) throw new GameError('duplicate', 'Операция уже выполнена', 409);
  const b = await tx.q('UPDATE balances SET amount = amount - $3 WHERE player_id=$1 AND currency=$2 AND amount >= $3 RETURNING amount', [pid, cur, amt]);
  if (!b.length) throw new GameError('insufficient_funds', 'Недостаточно средств', 402);
  await tx.q('UPDATE ledger SET balance_after=$1 WHERE id=$2', [b[0].amount, ins[0].id]);
  if (cur === 'gems') await require('./vip').onGemSpent(tx, pid, amt, ts);          // VIP: one point per Gem spent
}
async function balances(tx, pid) {
  const r = await tx.q('SELECT currency, amount FROM balances WHERE player_id=$1', [pid]);
  const o = {}; for (const x of r) o[x.currency] = x.amount; return o;
}
module.exports = { credit, debit, balances };
