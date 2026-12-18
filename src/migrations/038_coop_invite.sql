CREATE TABLE IF NOT EXISTS coop_invite (
  group_id  uuid   NOT NULL,
  player_id bigint NOT NULL,
  from_pid  bigint NOT NULL,
  ts        bigint NOT NULL,
  PRIMARY KEY (group_id, player_id)
);
CREATE INDEX IF NOT EXISTS coop_invite_player ON coop_invite (player_id);
