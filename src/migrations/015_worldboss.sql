-- World boss (see src/worldboss.js): one row per (event, player). Event = floor(ms / cycle).
CREATE TABLE IF NOT EXISTS wb_entries (
  event     bigint  NOT NULL,
  player_id bigint  NOT NULL,
  dmg       bigint  NOT NULL DEFAULT 0,      -- total damage over the event's attempts
  best      bigint  NOT NULL DEFAULT 0,
  tries     int     NOT NULL DEFAULT 0,
  b_attack  int     NOT NULL DEFAULT 0,      -- boosts bought: number of +step% purchases
  b_defense int     NOT NULL DEFAULT 0,
  b_hp      int     NOT NULL DEFAULT 0,
  claimed   boolean NOT NULL DEFAULT false,
  PRIMARY KEY (event, player_id)
);
CREATE INDEX IF NOT EXISTS wb_entries_rank ON wb_entries (event, dmg DESC, player_id);
