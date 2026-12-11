-- Hero Craft schema (PostgreSQL). All money / item / reward mutations go through transactions + unique keys.
CREATE TABLE IF NOT EXISTS players (
  id            bigint PRIMARY KEY,               -- Telegram user id (0 = system account for fees)
  name          text    NOT NULL,
  cls           text,
  hero          jsonb,                            -- appearance only (body, skin, colours, face/hair items)
  hero_created  boolean NOT NULL DEFAULT false,   -- appearance is chosen ONCE
  level         int     NOT NULL DEFAULT 1,
  exp           bigint  NOT NULL DEFAULT 0,
  rating        int     NOT NULL DEFAULT 1000,    -- arena cups
  power         int     NOT NULL DEFAULT 0,       -- cached battle power (matchmaking); refreshed on gear / level / perk changes
  energy        int     NOT NULL DEFAULT 100,
  energy_at     bigint  NOT NULL,
  collect_at    bigint  NOT NULL,
  premium_until bigint  NOT NULL DEFAULT 0,
  created_at    bigint  NOT NULL
);

-- balances can never go negative (CHECK) -> no double spending even under races
CREATE TABLE IF NOT EXISTS balances (
  player_id bigint NOT NULL,
  currency  text   NOT NULL,
  amount    bigint NOT NULL DEFAULT 0 CHECK (amount >= 0),
  PRIMARY KEY (player_id, currency)
);

-- append-only journal. The UNIQUE key makes every credit/debit idempotent (retry / replay safe)
CREATE TABLE IF NOT EXISTS ledger (
  id            bigserial PRIMARY KEY,
  player_id     bigint NOT NULL,
  currency      text   NOT NULL,
  delta         bigint NOT NULL,
  balance_after bigint NOT NULL,
  reason        text   NOT NULL,
  ref_type      text   NOT NULL,
  ref_id        text   NOT NULL,
  ts            bigint NOT NULL,
  UNIQUE (player_id, currency, reason, ref_type, ref_id)
);

-- one row per reward bundle ever granted: a reward key can be claimed exactly once
CREATE TABLE IF NOT EXISTS reward_grants (
  key       text PRIMARY KEY,
  player_id bigint NOT NULL,
  bundle    jsonb  NOT NULL,
  result    jsonb,
  ts        bigint NOT NULL
);

-- every item is a unique row (uuid + serial). Stats are rolled ONCE at mint time and never change.
CREATE TABLE IF NOT EXISTS items (
  id          uuid PRIMARY KEY,
  serial      bigserial UNIQUE,
  template_id text   NOT NULL,
  grade       text   NOT NULL,
  stats       jsonb  NOT NULL,
  owner_id    bigint NOT NULL,
  mint_key    text   NOT NULL UNIQUE,           -- <grant key>:<n>  -> the same grant can never mint twice
  minted_at   bigint NOT NULL,
  locked_until bigint NOT NULL DEFAULT 0        -- cooldown after a purchase (anti-flip)
);
CREATE INDEX IF NOT EXISTS items_owner ON items (owner_id);

CREATE TABLE IF NOT EXISTS equipped (
  player_id bigint NOT NULL,
  slot      text   NOT NULL,
  item_id   uuid   NOT NULL UNIQUE,             -- an item can sit in one slot only
  PRIMARY KEY (player_id, slot)
);

CREATE TABLE IF NOT EXISTS perk_owned (
  player_id bigint NOT NULL,
  perk_id   text   NOT NULL,
  ts        bigint NOT NULL,
  PRIMARY KEY (player_id, perk_id)
);
CREATE TABLE IF NOT EXISTS perk_slots (
  player_id bigint NOT NULL,
  idx       int    NOT NULL,
  perk_id   text   NOT NULL,
  PRIMARY KEY (player_id, idx),
  UNIQUE (player_id, perk_id)
);

-- battle history: both stat snapshots + seed + full log => every fight can be audited / replayed
CREATE TABLE IF NOT EXISTS battles (
  id         uuid PRIMARY KEY,
  kind       text   NOT NULL,                   -- pve | arena
  player_id  bigint NOT NULL,
  opponent   text   NOT NULL,                   -- boss id | player id | bot:<seed>
  seed       bigint NOT NULL,
  snap       jsonb  NOT NULL,                    -- [attacker, defender] (stats + names)
  winner     int    NOT NULL,                    -- 0 = player
  rounds     int    NOT NULL,
  log        jsonb  NOT NULL,
  rewards    jsonb,
  rating_delta int  NOT NULL DEFAULT 0,
  token      text UNIQUE,                        -- arena opponent token: single use
  content_ver text,
  ts         bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS battles_player ON battles (player_id, ts DESC);

CREATE TABLE IF NOT EXISTS boss_progress (
  player_id bigint NOT NULL,
  boss_id   text   NOT NULL,
  wins      int    NOT NULL DEFAULT 0,
  PRIMARY KEY (player_id, boss_id)
);

CREATE TABLE IF NOT EXISTS achievements (
  player_id bigint NOT NULL,
  ach_id    text   NOT NULL,
  progress  bigint NOT NULL DEFAULT 0,
  tier_done int    NOT NULL DEFAULT 0,
  PRIMARY KEY (player_id, ach_id)
);

CREATE TABLE IF NOT EXISTS market_listings (
  id        bigserial PRIMARY KEY,
  item_id   uuid   NOT NULL,
  seller_id bigint NOT NULL,
  currency  text   NOT NULL DEFAULT 'coins',
  price     bigint NOT NULL CHECK (price > 0),
  status    text   NOT NULL DEFAULT 'active',   -- active | sold | cancelled
  buyer_id  bigint,
  fee       bigint NOT NULL DEFAULT 0,
  created_at bigint NOT NULL,
  closed_at  bigint
);
-- one ACTIVE listing per item, enforced by the database
CREATE UNIQUE INDEX IF NOT EXISTS listing_one_active ON market_listings (item_id) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS trades (
  id         bigserial PRIMARY KEY,
  listing_id bigint NOT NULL,
  item_id    uuid   NOT NULL,
  seller_id  bigint NOT NULL,
  buyer_id   bigint NOT NULL,
  currency   text   NOT NULL,
  price      bigint NOT NULL,
  fee        bigint NOT NULL,
  ts         bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS trades_seller ON trades (seller_id, ts DESC);
CREATE INDEX IF NOT EXISTS trades_buyer  ON trades (buyer_id, ts DESC);

INSERT INTO players (id, name, energy_at, collect_at, created_at) VALUES (0, 'system', 0, 0, 0) ON CONFLICT DO NOTHING;
