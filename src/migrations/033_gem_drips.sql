-- Gem bundle (1000 Gem now + 200 Gem a day for 7 days): one row per purchase, the daily payouts are idempotent grants (gemdrip:<pid>:<n>:<day>)
CREATE TABLE IF NOT EXISTS gem_drips (
  player_id bigint NOT NULL,
  n         int    NOT NULL,
  ts        bigint NOT NULL,
  gems      int    NOT NULL,
  days      int    NOT NULL,
  PRIMARY KEY (player_id, n)
);
