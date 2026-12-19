-- announcement board queue: a post made while the air is busy waits here (its Horn is already paid) and goes on air when the live one burns out
CREATE TABLE IF NOT EXISTS ads_queue (
  id        bigserial PRIMARY KEY,
  player_id bigint NOT NULL,
  text      text   NOT NULL,
  mentions  jsonb,
  ts        bigint NOT NULL
);
