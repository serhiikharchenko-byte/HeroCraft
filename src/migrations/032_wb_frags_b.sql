-- B fragments of the world boss: 20 per event, split between the top 100 like the C fragments
ALTER TABLE wb_payouts ADD COLUMN IF NOT EXISTS frags_b int NOT NULL DEFAULT 0;
