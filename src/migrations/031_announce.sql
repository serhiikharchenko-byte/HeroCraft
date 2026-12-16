-- app_meta: the last version announced to the players (one broadcast per new version); players.bot_blocked: the bot cannot write to this chat (never started / blocked)
CREATE TABLE IF NOT EXISTS app_meta (key text PRIMARY KEY, value text NOT NULL);
ALTER TABLE players ADD COLUMN IF NOT EXISTS bot_blocked boolean NOT NULL DEFAULT false;
