-- chat: replies (a snapshot of the quoted line) and @mentions of other players
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS reply_to   bigint;
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS reply_pid  bigint;
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS reply_nick text;
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS reply_text text;
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS mentions   jsonb;
