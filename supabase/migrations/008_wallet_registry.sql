-- Migration: 008_wallet_registry.sql
-- Phase 2A: Named wallet registry — separates oracle, treasury, fee, insurance wallets
-- Safe: IF NOT EXISTS + ON CONFLICT DO NOTHING

CREATE TABLE IF NOT EXISTS wallet_registry (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  role           TEXT UNIQUE NOT NULL,
  address        TEXT NOT NULL DEFAULT '',
  label          TEXT,
  is_hot         BOOLEAN DEFAULT TRUE,
  max_balance    BIGINT DEFAULT 0,      -- 0 = unlimited
  created_at     TIMESTAMPTZ DEFAULT NOW(),
  updated_at     TIMESTAMPTZ DEFAULT NOW()
);

INSERT INTO wallet_registry (role, address, label, is_hot, max_balance) VALUES
  ('oracle',    '',  'Oracle Signer',     TRUE,  500000000),   -- 500 ALGO cap
  ('treasury',  '',  'Treasury Capital',  FALSE, 0),
  ('fee',       '',  'Fee Collector',     TRUE,  0),
  ('insurance', '',  'Insurance Reserve', TRUE,  0)
ON CONFLICT (role) DO NOTHING;

CREATE INDEX IF NOT EXISTS idx_wallet_role ON wallet_registry(role);
