-- Migration: 006_treasury_accounts.sql
-- Phase 1: Treasury balance tracking per account code
-- balance_micro is updated by a scheduled reconciliation job,
-- NOT on every transaction (that would create write contention).

CREATE TABLE IF NOT EXISTS treasury_accounts (
  account_code   TEXT PRIMARY KEY REFERENCES coa_accounts(code),
  balance_micro  BIGINT NOT NULL DEFAULT 0,
  wallet_address TEXT,
  updated_at     TIMESTAMPTZ DEFAULT NOW()
);

INSERT INTO treasury_accounts (account_code, balance_micro) VALUES
  ('TREASURY',       0),
  ('INSURANCE_FUND', 0),
  ('FEE_WALLET',     0)
ON CONFLICT (account_code) DO NOTHING;
