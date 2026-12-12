CREATE TABLE IF NOT EXISTS chat_messages (
  id        bigserial PRIMARY KEY,
  player_id bigint NOT NULL,
  nick      text   NOT NULL,
  level     int    NOT NULL DEFAULT 1,
  text      text   NOT NULL,
  ts        bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS chat_player_ts ON chat_messages (player_id, ts);
