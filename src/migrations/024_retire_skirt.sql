-- The skirt had a slot of its own that the hero screen never had (and it clashed with pants): it no longer drops, and worn skirts are taken off.
DELETE FROM equipped WHERE slot = 'skirt';
