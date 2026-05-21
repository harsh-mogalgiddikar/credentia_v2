-- Migration: 003_phase1_loan_columns.sql
-- Phase 1: Add tracking columns to loan_applications needed by ledger + repayment system
-- Safe: all ADD COLUMN IF NOT EXISTS — idempotent, re-runnable

ALTER TABLE loan_applications
  ADD COLUMN IF NOT EXISTS disbursement_tx_id  TEXT,
  ADD COLUMN IF NOT EXISTS disbursement_at     TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS due_date            TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS amount_repaid       BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS amount_owed         BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS capital_source      TEXT NOT NULL DEFAULT 'treasury';

CREATE INDEX IF NOT EXISTS idx_loans_due_date       ON loan_applications(due_date);
CREATE INDEX IF NOT EXISTS idx_loans_capital_source ON loan_applications(capital_source);
CREATE INDEX IF NOT EXISTS idx_loans_disbursement   ON loan_applications(disbursement_tx_id);
