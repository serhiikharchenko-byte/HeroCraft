-- every rune a player owns is its own record with a stable id (so runes can be listed / sold / transferred later);
-- today a player still holds at most one rune per type (PRIMARY KEY player_id+perk_id): drop that key when trading arrives.
ALTER TABLE perk_owned ADD COLUMN IF NOT EXISTS id text NOT NULL DEFAULT gen_random_uuid()::text;
CREATE UNIQUE INDEX IF NOT EXISTS perk_owned_id ON perk_owned (id);
