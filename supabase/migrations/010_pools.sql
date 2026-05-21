-- Migration: 010_pools.sql
-- Phase 4A: Community pool tables (pools, pool_shares, pool_transactions)
-- + Phase 4B: pool_id and treasury/pool portion columns on loan_applications

-- ── Pools table ───────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS pools (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name                 TEXT NOT NULL,
  wallet_address       TEXT NOT NULL UNIQUE,
  total_shares         NUMERIC(30,8) NOT NULL DEFAULT 0,
  nav_per_share        NUMERIC(20,8) NOT NULL DEFAULT 1.0,
  total_assets_micro   BIGINT NOT NULL DEFAULT 0,
  max_utilization_bps  INT NOT NULL DEFAULT 7500,   -- 75% cap
  lp_yield_bps         INT NOT NULL DEFAULT 8000,   -- 80% of interest to LPs
  protocol_fee_bps     INT NOT NULL DEFAULT 1500,   -- 15% protocol fee
  insurance_bps        INT NOT NULL DEFAULT 500,    -- 5% insurance
  status               TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','closed')),
  created_at           TIMESTAMPTZ DEFAULT NOW(),
  updated_at           TIMESTAMPTZ DEFAULT NOW()
);

-- ── LP share positions ────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS pool_shares (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pool_id        UUID NOT NULL REFERENCES pools(id) ON DELETE RESTRICT,
  wallet_address TEXT NOT NULL,
  shares         NUMERIC(30,8) NOT NULL DEFAULT 0,
  nav_at_entry   NUMERIC(20,8) NOT NULL DEFAULT 1.0,
  created_at     TIMESTAMPTZ DEFAULT NOW(),
  updated_at     TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(pool_id, wallet_address)
);

-- ── Pool transaction log ──────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS pool_transactions (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pool_id        UUID NOT NULL REFERENCES pools(id),
  wallet_address TEXT NOT NULL,
  type           TEXT NOT NULL CHECK (type IN ('deposit','withdrawal','yield_credit')),
  amount_micro   BIGINT NOT NULL CHECK (amount_micro > 0),
  shares_delta   NUMERIC(30,8),
  nav_at_time    NUMERIC(20,8),
  tx_id          TEXT UNIQUE,
  created_at     TIMESTAMPTZ DEFAULT NOW()
);

-- ── Pool-related columns on loan_applications ─────────────────────────────────
ALTER TABLE loan_applications
  ADD COLUMN IF NOT EXISTS pool_id          UUID REFERENCES pools(id),
  ADD COLUMN IF NOT EXISTS treasury_portion BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS pool_portion     BIGINT NOT NULL DEFAULT 0;

-- ── Indexes ───────────────────────────────────────────────────────────────────
CREATE INDEX IF NOT EXISTS idx_pool_status         ON pools(status);
CREATE INDEX IF NOT EXISTS idx_pool_shares_wallet  ON pool_shares(wallet_address);
CREATE INDEX IF NOT EXISTS idx_pool_shares_pool    ON pool_shares(pool_id);
CREATE INDEX IF NOT EXISTS idx_pool_tx_pool        ON pool_transactions(pool_id);
CREATE INDEX IF NOT EXISTS idx_pool_tx_wallet      ON pool_transactions(wallet_address);
CREATE INDEX IF NOT EXISTS idx_loans_pool_id       ON loan_applications(pool_id) WHERE pool_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_loans_capital_pool  ON loan_applications(pool_id, status) WHERE capital_source = 'pool';
