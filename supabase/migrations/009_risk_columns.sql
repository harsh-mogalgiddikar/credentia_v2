-- Migration: 009_risk_columns.sql
-- Phase 3A/3B: Risk engine columns + risk_metrics table
-- Safe: all IF NOT EXISTS / NOT NULL DEFAULT

ALTER TABLE loan_applications
  ADD COLUMN IF NOT EXISTS overdue_since  TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS defaulted_at   TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS grace_days     INT NOT NULL DEFAULT 7;

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS is_blacklisted BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS max_loan_micro BIGINT  NOT NULL DEFAULT 5000000,
  ADD COLUMN IF NOT EXISTS risk_tier      TEXT    NOT NULL DEFAULT 'standard';

CREATE TABLE IF NOT EXISTS risk_metrics (
  wallet_address    TEXT PRIMARY KEY REFERENCES users(wallet_address),
  credit_score      INT    NOT NULL DEFAULT 700,
  total_loans       INT    NOT NULL DEFAULT 0,
  active_loans      INT    NOT NULL DEFAULT 0,
  repaid_loans      INT    NOT NULL DEFAULT 0,
  defaulted_loans   INT    NOT NULL DEFAULT 0,
  total_borrowed    BIGINT NOT NULL DEFAULT 0,
  total_repaid      BIGINT NOT NULL DEFAULT 0,
  updated_at        TIMESTAMPTZ DEFAULT NOW()
);

-- Race-condition guard: prevents two concurrent loan applications from same user
CREATE UNIQUE INDEX IF NOT EXISTS idx_one_active_loan
  ON loan_applications(wallet_address)
  WHERE status IN ('pending','approved','active','overdue');

CREATE INDEX IF NOT EXISTS idx_loans_overdue      ON loan_applications(due_date) WHERE status IN ('active','overdue');
CREATE INDEX IF NOT EXISTS idx_users_blacklisted  ON users(is_blacklisted) WHERE is_blacklisted = TRUE;
CREATE INDEX IF NOT EXISTS idx_risk_score         ON risk_metrics(credit_score);
