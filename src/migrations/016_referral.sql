-- Friends / referral system (see src/friends.js)
ALTER TABLE players ADD COLUMN IF NOT EXISTS referrer bigint;
CREATE INDEX IF NOT EXISTS players_referrer ON players (referrer) WHERE referrer IS NOT NULL;
