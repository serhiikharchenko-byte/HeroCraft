-- a player can lock an item against reforge and salvage (the lock icon on the item card)
ALTER TABLE items ADD COLUMN IF NOT EXISTS fav boolean NOT NULL DEFAULT false;
