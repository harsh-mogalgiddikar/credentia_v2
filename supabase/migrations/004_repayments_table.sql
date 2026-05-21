-- Migration: 004_repayments_table.sql
-- Phase 1: Repayment tracking table
-- Every confirmed on-chain repayment gets one row here.
-- tx_id is UNIQUE — duplicate submissions return 409, never double-record.

CREATE TABLE IF NOT EXISTS repayments (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  loan_id          UUID    NOT NULL REFERENCES loan_applications(id) ON DELETE RESTRICT,
  wallet_address   TEXT    NOT NULL,
  amount_micro     BIGINT  NOT NULL CHECK (amount_micro > 0),
  principal_micro  BIGINT  NOT NULL DEFAULT 0,
  interest_micro   BIGINT  NOT NULL DEFAULT 0,
  late_fee_micro   BIGINT  NOT NULL DEFAULT 0,
  tx_id            TEXT    UNIQUE NOT NULL,
  confirmed_round  BIGINT,
  type             TEXT    NOT NULL DEFAULT 'full' CHECK (type IN ('full', 'partial', 'late')),
  created_at       TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_repayments_loan   ON repayments(loan_id);
CREATE INDEX IF NOT EXISTS idx_repayments_wallet ON repayments(wallet_address);
CREATE INDEX IF NOT EXISTS idx_repayments_tx     ON repayments(tx_id);
