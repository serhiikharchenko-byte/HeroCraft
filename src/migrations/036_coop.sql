-- group events: a lobby (leader + members), the daily attempts and the finished run's report
CREATE TABLE IF NOT EXISTS coop_group (
  id       uuid PRIMARY KEY,
  event    text   NOT NULL,
  leader   bigint NOT NULL,
  status   text   NOT NULL DEFAULT 'open',      -- open | done
  created  bigint NOT NULL,
  result   jsonb
);
CREATE TABLE IF NOT EXISTS coop_member (
  player_id bigint PRIMARY KEY,                 -- a player is in one group at a time
  group_id  uuid   NOT NULL,
  slot      int    NOT NULL,
  joined    bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS coop_member_group ON coop_member (group_id);
CREATE TABLE IF NOT EXISTS coop_attempt (
  player_id bigint NOT NULL,
  event     text   NOT NULL,
  day       bigint NOT NULL,
  n         int    NOT NULL DEFAULT 0,
  last_ts   bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (player_id, event, day)
);
