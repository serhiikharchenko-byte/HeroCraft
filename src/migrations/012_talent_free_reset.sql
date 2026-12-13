-- first talent respec is free: count respecs done
ALTER TABLE players ADD COLUMN IF NOT EXISTS talent_resets int NOT NULL DEFAULT 0;
