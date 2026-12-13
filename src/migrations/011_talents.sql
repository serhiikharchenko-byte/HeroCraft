-- Talent tree: ranks learned per node (1 point = 1 rank); free points = (level-1)*pointsPerLevel - sum(ranks)
CREATE TABLE IF NOT EXISTS talent_ranks (
  player_id bigint NOT NULL,
  node_id   text   NOT NULL,
  rank      int    NOT NULL,
  PRIMARY KEY (player_id, node_id)
);
