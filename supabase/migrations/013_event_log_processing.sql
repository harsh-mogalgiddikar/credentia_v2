-- Migration: 013_event_log_processing.sql
-- FIX 5: Add processed tracking columns to event_log
-- FIX 7: Add treasury_accounts balance snapshot table for reconciliation
-- FIX 8: Add TX_FEE_EXPENSE to treasury_accounts seed

-- ── FIX 5: Mark events as processed ─────────────────────────────────────────
ALTER TABLE event_log
  ADD COLUMN IF NOT EXISTS processed    BOOLEAN   DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS processed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS error        TEXT;

CREATE INDEX IF NOT EXISTS idx_event_log_unprocessed
  ON event_log(created_at)
  WHERE processed = FALSE;

-- ── FIX 7: Treasury accounts ledger balance view ─────────────────────────────
-- Source of truth for treasury utilization (replaces deposits-table heuristic)
-- Used by TreasuryService.getCapitalState()
CREATE OR REPLACE VIEW treasury_ledger_state AS
SELECT
  -- LOANS_RECEIVABLE net: outstanding disbursements not yet repaid
  COALESCE(
    (SELECT SUM(amount_micro) FROM ledger_entries WHERE debit_account  = 'LOANS_RECEIVABLE'), 0
  ) -
  COALESCE(
    (SELECT SUM(amount_micro) FROM ledger_entries WHERE credit_account = 'LOANS_RECEIVABLE'), 0
  ) AS outstanding_loans_micro,

  -- TREASURY net: cash inflows minus cash outflows (ledgered)
  COALESCE(
    (SELECT SUM(amount_micro) FROM ledger_entries WHERE debit_account  = 'TREASURY'), 0
  ) -
  COALESCE(
    (SELECT SUM(amount_micro) FROM ledger_entries WHERE credit_account = 'TREASURY'), 0
  ) AS ledger_treasury_balance,

  -- TX fees paid (total historical)
  COALESCE(
    (SELECT SUM(amount_micro) FROM ledger_entries WHERE entry_type = 'TX_FEE_EXPENSE'), 0
  ) AS total_fees_paid,

  NOW() AS snapshot_at;

-- ── FIX 8: Seed TX_FEE_EXPENSE into chart of accounts + treasury_accounts ──
-- Must seed coa_accounts first (FK target) before treasury_accounts (FK source)
INSERT INTO coa_accounts (code, name, account_type, normal_balance)
VALUES ('TX_FEE_EXPENSE', 'Algorand Network Fee Expense', 'EXPENSE', 'DEBIT')
ON CONFLICT (code) DO NOTHING;

INSERT INTO treasury_accounts (account_code, balance_micro)
VALUES ('TX_FEE_EXPENSE', 0)
ON CONFLICT (account_code) DO NOTHING;
