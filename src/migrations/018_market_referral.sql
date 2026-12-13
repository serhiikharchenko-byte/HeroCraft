-- the inviter of a seller earns a share of the market fee; recorded per trade (amount fixed at the time of the sale)
ALTER TABLE trades ADD COLUMN IF NOT EXISTS referrer bigint;
ALTER TABLE trades ADD COLUMN IF NOT EXISTS ref_reward bigint NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS trades_referrer ON trades (referrer, ts DESC) WHERE referrer IS NOT NULL;
