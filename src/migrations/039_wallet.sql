-- GRAM = TON. A player's linked wallet, every incoming transfer we have seen, the sub-GRAM remainder, and the manual claims.
CREATE TABLE IF NOT EXISTS wallet_link (
  player_id bigint PRIMARY KEY,
  address   text   NOT NULL,           -- raw form "wc:hex"
  friendly  text   NOT NULL DEFAULT '',
  ts        bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS wallet_link_addr ON wallet_link (address);
CREATE TABLE IF NOT EXISTS wallet_deposit (
  id         bigserial PRIMARY KEY,
  tx_hash    text   NOT NULL UNIQUE,   -- hex, lower case: the same transfer can never be counted twice
  lt         bigint NOT NULL DEFAULT 0,
  from_addr  text   NOT NULL DEFAULT '',
  amount_nano bigint NOT NULL,
  comment    text   NOT NULL DEFAULT '',
  player_id  bigint,
  status     text   NOT NULL,          -- credited | unmatched | pending | rejected
  gram       bigint NOT NULL DEFAULT 0,
  via        text   NOT NULL DEFAULT 'auto',   -- auto | manual | admin
  note       text   NOT NULL DEFAULT '',
  tx_ts      bigint NOT NULL DEFAULT 0,
  ts         bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS wallet_deposit_player ON wallet_deposit (player_id, id DESC);
CREATE INDEX IF NOT EXISTS wallet_deposit_status ON wallet_deposit (status);
CREATE TABLE IF NOT EXISTS wallet_dust (
  player_id bigint PRIMARY KEY,
  nano      bigint NOT NULL DEFAULT 0 CHECK (nano >= 0)
);
CREATE TABLE IF NOT EXISTS wallet_state (
  k text PRIMARY KEY,
  v text NOT NULL
);
