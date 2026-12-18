-- group event stages are saved as ordinary battles; this says who may watch them
CREATE TABLE IF NOT EXISTS coop_battle (
  battle_id uuid   NOT NULL,
  player_id bigint NOT NULL,
  PRIMARY KEY (battle_id, player_id)
);
-- the best result of a player in a survival event (Fear): waves survived
CREATE TABLE IF NOT EXISTS coop_best (
  player_id bigint NOT NULL,
  event     text   NOT NULL,
  best      int    NOT NULL DEFAULT 0,
  PRIMARY KEY (player_id, event)
);
-- Snowmen: one attempt per window, the score is the number of snowmen smashed
CREATE TABLE IF NOT EXISTS snow_score (
  win       bigint NOT NULL,
  player_id bigint NOT NULL,
  kills     int    NOT NULL,
  ts        bigint NOT NULL,
  paid      boolean NOT NULL DEFAULT false,
  PRIMARY KEY (win, player_id)
);
