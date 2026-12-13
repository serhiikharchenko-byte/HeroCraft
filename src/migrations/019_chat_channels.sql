-- chat rooms: global / trade / clan / direct messages, optional attached item (a snapshot) with an asking price
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS channel text   NOT NULL DEFAULT 'global';
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS scope   bigint NOT NULL DEFAULT 0;      -- clan id for the clan room
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS to_pid  bigint;                         -- receiver of a direct message
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS item_id text;
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS item    jsonb;
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS price   bigint;
CREATE INDEX IF NOT EXISTS chat_room ON chat_messages (channel, scope, id);
CREATE INDEX IF NOT EXISTS chat_dm ON chat_messages (to_pid, player_id, id) WHERE channel = 'dm';

CREATE TABLE IF NOT EXISTS clans (
  id         bigserial PRIMARY KEY,
  name       text   NOT NULL,
  name_key   text   NOT NULL UNIQUE,
  tag        text   NOT NULL,
  tag_key    text   NOT NULL UNIQUE,
  owner      bigint NOT NULL,
  created_at bigint NOT NULL
);
CREATE TABLE IF NOT EXISTS clan_members (
  player_id bigint PRIMARY KEY,
  clan_id   bigint NOT NULL REFERENCES clans(id) ON DELETE CASCADE,
  role      text   NOT NULL DEFAULT 'member',
  joined_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS clan_members_clan ON clan_members (clan_id);
