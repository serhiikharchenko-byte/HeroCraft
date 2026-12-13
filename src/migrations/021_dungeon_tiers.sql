-- Dungeon tiers (NG, D, D+, C, C+): a run belongs to a tier, clearing a tier unlocks the next one and allows auto-clearing ("sweep") it.
ALTER TABLE dungeon_runs ADD COLUMN IF NOT EXISTS tier text NOT NULL DEFAULT 'ng';
CREATE TABLE IF NOT EXISTS dungeon_clears (
  player_id bigint NOT NULL REFERENCES players(id),
  tier text NOT NULL,
  clears int NOT NULL DEFAULT 0,
  PRIMARY KEY (player_id, tier)
);
-- sweeps used per UTC day (all tiers together): the daily limit of auto-clears
CREATE TABLE IF NOT EXISTS dungeon_sweeps (
  player_id bigint NOT NULL REFERENCES players(id),
  day int NOT NULL,
  n int NOT NULL DEFAULT 0,
  PRIMARY KEY (player_id, day)
);
-- whoever had already beaten the old 10-floor tunnel keeps the first tier as cleared
INSERT INTO dungeon_clears (player_id, tier, clears) SELECT id, 'ng', 1 FROM players WHERE dungeon_best >= 10 ON CONFLICT DO NOTHING;
