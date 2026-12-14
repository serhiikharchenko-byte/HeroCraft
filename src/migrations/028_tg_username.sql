-- the Telegram @username of a player (shown next to the nick in the chat); null when the account has none
ALTER TABLE players ADD COLUMN IF NOT EXISTS tg_username text;
