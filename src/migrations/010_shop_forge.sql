ALTER TABLE items ADD COLUMN IF NOT EXISTS plus int NOT NULL DEFAULT 0;           -- blacksmith enhancement level
ALTER TABLE items ADD COLUMN IF NOT EXISTS forge_n int NOT NULL DEFAULT 0;        -- number of forge attempts (keeps every attempt's ledger key unique)
CREATE TABLE IF NOT EXISTS shop_buys (
  id        bigserial PRIMARY KEY,
  player_id bigint NOT NULL,
  offer_id  text   NOT NULL,
  ts        bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS shop_buys_player ON shop_buys (player_id, offer_id, ts);
