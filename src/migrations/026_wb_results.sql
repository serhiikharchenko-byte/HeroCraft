-- World boss final results: one row per finished event, one payout row per ranked player (top 100); built once when the fight window has ended.
CREATE TABLE IF NOT EXISTS wb_results (
  event     bigint PRIMARY KEY,
  lucky     bigint,                           -- the top-10 player who won the ready item (null when nobody fought)
  ts        bigint NOT NULL
);
CREATE TABLE IF NOT EXISTS wb_payouts (
  event     bigint  NOT NULL,
  player_id bigint  NOT NULL,
  rank      int     NOT NULL,
  frags     int     NOT NULL DEFAULT 0,
  lucky     boolean NOT NULL DEFAULT false,
  PRIMARY KEY (event, player_id)
);
