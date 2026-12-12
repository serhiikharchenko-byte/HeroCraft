CREATE TABLE IF NOT EXISTS dungeon_runs (
  player_id bigint PRIMARY KEY REFERENCES players(id),
  floor int NOT NULL DEFAULT 1,
  hp int NOT NULL,
  max_hp int NOT NULL,
  coins int NOT NULL DEFAULT 0,
  exp int NOT NULL DEFAULT 0,
  items jsonb NOT NULL DEFAULT '[]',
  perks jsonb NOT NULL DEFAULT '[]',
  started bigint NOT NULL
);
ALTER TABLE players ADD COLUMN IF NOT EXISTS dungeon_best int NOT NULL DEFAULT 0;
