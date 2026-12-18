-- clan treasury + clan war for territory (30-day seasons on an 8x15 grid)
CREATE TABLE IF NOT EXISTS clan_treasury (
  clan_id    bigint PRIMARY KEY REFERENCES clans(id) ON DELETE CASCADE,
  gems       bigint NOT NULL DEFAULT 0 CHECK (gems >= 0),
  extra_seats int   NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS clan_contrib (          -- every deposit (personal totals are summed from here; the balance is kept apart)
  id        bigserial PRIMARY KEY,
  clan_id   bigint NOT NULL,
  player_id bigint NOT NULL,
  gems      bigint NOT NULL CHECK (gems > 0),
  ts        bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS clan_contrib_clan ON clan_contrib (clan_id, ts DESC);
CREATE TABLE IF NOT EXISTS cw_season (
  id        bigserial PRIMARY KEY,
  start_day bigint NOT NULL,                       -- UTC day number
  days      int    NOT NULL,
  seed      bigint NOT NULL,
  settled   boolean NOT NULL DEFAULT false,
  done_day  bigint NOT NULL                        -- last day already resolved
);
CREATE TABLE IF NOT EXISTS cw_cell (
  season bigint NOT NULL REFERENCES cw_season(id) ON DELETE CASCADE,
  idx    int    NOT NULL,
  kind   text   NOT NULL,                          -- land | castle | bonus | camp
  bonus  text,
  owner  bigint,
  since  bigint,
  PRIMARY KEY (season, idx)
);
CREATE TABLE IF NOT EXISTS cw_group (
  id      bigserial PRIMARY KEY,
  season  bigint NOT NULL,
  day     bigint NOT NULL,
  idx     int    NOT NULL,
  clan_id bigint NOT NULL,
  role    text   NOT NULL,                         -- att | def
  p1      bigint NOT NULL,
  p2      bigint,
  UNIQUE (season, day, idx, clan_id, role)
);
CREATE INDEX IF NOT EXISTS cw_group_day ON cw_group (season, day);
CREATE TABLE IF NOT EXISTS cw_log (
  id      bigserial PRIMARY KEY,
  season  bigint NOT NULL,
  day     bigint NOT NULL,
  idx     int    NOT NULL,
  att     bigint,
  def     bigint,
  winner  bigint NOT NULL,
  held    boolean NOT NULL,
  powers  jsonb
);
CREATE TABLE IF NOT EXISTS cw_result (
  season  bigint NOT NULL,
  clan_id bigint NOT NULL,
  place   int    NOT NULL,
  cells   int    NOT NULL,
  paid    bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (season, clan_id)
);
CREATE TABLE IF NOT EXISTS cw_castle_paid (
  season bigint NOT NULL, idx int NOT NULL, clan_id bigint NOT NULL,
  PRIMARY KEY (season, idx, clan_id)
);
