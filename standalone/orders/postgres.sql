-- Run once as the database administrator inside the dedicated order database.
BEGIN;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA journal;
SET LOCAL search_path = journal, pg_catalog;
CREATE TABLE orders (
  sequence bigint PRIMARY KEY CHECK (sequence > 0),
  id text UNIQUE NOT NULL, maker text NOT NULL, nonce text NOT NULL,
  order_json text NOT NULL, signature text NOT NULL,
  status text NOT NULL CHECK (status IN ('open','pending','filled','cancelled','expired')),
  reason text, tx_hash text, created_at bigint NOT NULL, updated_at bigint NOT NULL,
  observation_json text, UNIQUE(maker,nonce)
);
CREATE INDEX orders_by_maker ON orders(maker,sequence);
CREATE TABLE executions (
  id bigint PRIMARY KEY CHECK (id > 0), order_id text NOT NULL REFERENCES orders(id),
  hash text UNIQUE NOT NULL, raw_tx text NOT NULL, signer text NOT NULL,
  nonce bigint NOT NULL CHECK (nonce >= 0), max_cost text NOT NULL CHECK (max_cost ~ '^[0-9]+$'),
  status text NOT NULL CHECK (status IN ('prepared','broadcast','confirmed','reverted','nonce_consumed')),
  actual_cost text CHECK (actual_cost ~ '^[0-9]+$'), UNIQUE(signer,nonce)
);
CREATE INDEX executions_by_order ON executions(order_id);
CREATE TABLE execution_resolutions (
  hash text PRIMARY KEY REFERENCES executions(hash), observation_json text NOT NULL, confirmed_nonce bigint NOT NULL
);
CREATE TABLE keeper_progress (id integer PRIMARY KEY CHECK(id=1), sequence bigint NOT NULL);
CREATE TABLE keeper_budget (id integer PRIMARY KEY CHECK(id=1), total text NOT NULL CHECK(total ~ '^[0-9]+$'));
CREATE TABLE read_progress (maker text PRIMARY KEY, position integer NOT NULL);
CREATE TABLE handoff (id integer PRIMARY KEY CHECK(id=1), signer text NOT NULL);
GRANT USAGE ON SCHEMA journal TO "soda-orders";
GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA journal TO "soda-orders";
GRANT UPDATE(status,reason,tx_hash,updated_at,observation_json) ON orders TO "soda-orders";
GRANT UPDATE(status,actual_cost) ON executions TO "soda-orders";
GRANT UPDATE, DELETE ON execution_resolutions TO "soda-orders";
GRANT UPDATE ON keeper_progress, keeper_budget, read_progress TO "soda-orders";
COMMIT;
