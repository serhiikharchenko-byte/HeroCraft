-- Season pass: points per season, daily quest progress, subscription purchases (premium days + a daily gem drip).
CREATE TABLE IF NOT EXISTS pass_points (
  player_id bigint NOT NULL REFERENCES players(id),
  season int NOT NULL,
  points int NOT NULL DEFAULT 0,
  PRIMARY KEY (player_id, season)
);
CREATE TABLE IF NOT EXISTS quest_progress (
  player_id bigint NOT NULL REFERENCES players(id),
  day int NOT NULL,
  quest text NOT NULL,
  n int NOT NULL DEFAULT 0,
  claimed boolean NOT NULL DEFAULT false,
  PRIMARY KEY (player_id, day, quest)
);
CREATE TABLE IF NOT EXISTS sub_purchases (
  player_id bigint NOT NULL REFERENCES players(id),
  n int NOT NULL,
  ts bigint NOT NULL,
  PRIMARY KEY (player_id, n)
);
