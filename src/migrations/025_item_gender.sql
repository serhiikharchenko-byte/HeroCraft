-- An item is for one body type, fixed when it drops (the rigs of the two genders are separate). Existing items take the gender of their owner's hero; skirts are female.
ALTER TABLE items ADD COLUMN IF NOT EXISTS gender text;
UPDATE items SET gender = 'Female' WHERE gender IS NULL AND template_id LIKE 'skirt\_%';
UPDATE items SET gender = COALESCE((SELECT p.hero->>'body' FROM players p WHERE p.id = items.owner_id), 'Male') WHERE gender IS NULL AND owner_id <> 0;
