-- Achievement tiers are now claimed by hand: tier_done = tiers reached, tier_claimed = tiers paid out.
ALTER TABLE achievements ADD COLUMN IF NOT EXISTS tier_claimed int NOT NULL DEFAULT 0;
UPDATE achievements SET tier_claimed = tier_done;          -- everything reached so far was already paid automatically
