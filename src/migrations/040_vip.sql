-- Daily check-in (a cycle of N days) and the VIP ladder (points = Gem spent).
ALTER TABLE players ADD COLUMN IF NOT EXISTS vip_points bigint NOT NULL DEFAULT 0;
ALTER TABLE players ADD COLUMN IF NOT EXISTS vip_level  int    NOT NULL DEFAULT 0;
ALTER TABLE players ADD COLUMN IF NOT EXISTS vip_seen   int    NOT NULL DEFAULT 0;     -- the highest level whose «new level» notice the player has already seen
CREATE TABLE IF NOT EXISTS checkin (
  player_id bigint PRIMARY KEY,
  streak    int    NOT NULL DEFAULT 0,       -- days of the current cycle already claimed (0 .. cycle length)
  last_day  bigint NOT NULL DEFAULT -1       -- the day number (server time, shifted by the reset hour) of the last claim
);
