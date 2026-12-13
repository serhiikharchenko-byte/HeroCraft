-- AFK sweeps used per UTC day (see src/sweep.js)
CREATE TABLE IF NOT EXISTS sweeps (
  player_id bigint NOT NULL,
  day       bigint NOT NULL,          -- floor(ms / 86400000)
  n         int    NOT NULL DEFAULT 0,
  PRIMARY KEY (player_id, day)
);
