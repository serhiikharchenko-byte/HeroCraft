-- who attacked whom in the arena (the defender sees it, and gets one free revenge for a lost defence)
CREATE TABLE IF NOT EXISTS arena_log (
  battle_id    uuid PRIMARY KEY,
  attacker     bigint NOT NULL,
  defender     bigint NOT NULL,
  att_won      boolean NOT NULL,
  att_delta    int NOT NULL,
  revenge_used boolean NOT NULL DEFAULT false,
  ts           bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS arena_log_def ON arena_log (defender, ts DESC);
