ALTER TABLE players ADD COLUMN IF NOT EXISTS nick text;
ALTER TABLE players ADD COLUMN IF NOT EXISTS nick_key text;
CREATE UNIQUE INDEX IF NOT EXISTS players_nick_key ON players (nick_key) WHERE nick_key IS NOT NULL;
