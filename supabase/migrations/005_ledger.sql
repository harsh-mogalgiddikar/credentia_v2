-- Migration: 005_ledger.sql
-- Phase 1: Internal double-entry accounting ledger
-- Every money movement = one debit + one credit entry.
-- idempotency_key UNIQUE prevents duplicate entries on job retry.

CREATE TABLE IF NOT EXISTS ledger_entries (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entry_type       TEXT    NOT NULL,
  debit_account    TEXT    NOT NULL,
  credit_account   TEXT    NOT NULL,
  amount_micro     BIGINT  NOT NULL CHECK (amount_micro > 0),
  reference_id     TEXT,
  reference_type   TEXT    CHECK (reference_type IN ('loan','repayment','deposit','withdrawal','fee','adjustment')),
  memo             TEXT,
  idempotency_key  TEXT    UNIQUE,
  created_at       TIMESTAMPTZ DEFAULT NOW(),
  CONSTRAINT debit_ne_credit CHECK (debit_account <> credit_account)
);

CREATE INDEX IF NOT EXISTS idx_ledger_ref    ON ledger_entries(reference_id);
CREATE INDEX IF NOT EXISTS idx_ledger_debit  ON ledger_entries(debit_account);
CREATE INDEX IF NOT EXISTS idx_ledger_credit ON ledger_entries(credit_account);
CREATE INDEX IF NOT EXISTS idx_ledger_time   ON ledger_entries(created_at DESC);

-- Chart of Accounts — reference data, defines valid account codes
CREATE TABLE IF NOT EXISTS coa_accounts (
  code        TEXT PRIMARY KEY,
  label       TEXT NOT NULL,
  type        TEXT NOT NULL CHECK (type IN ('asset','liability','revenue','expense')),
  description TEXT
);

INSERT INTO coa_accounts (code, label, type, description) VALUES
  ('TREASURY',            'Platform Treasury',       'asset',     'Primary ALGO capital held by platform'),
  ('LOANS_RECEIVABLE',    'Loans Receivable',        'asset',     'Outstanding loan principal owed to platform'),
  ('INTEREST_RECEIVABLE', 'Interest Receivable',     'asset',     'Accrued but uncollected interest'),
  ('INSURANCE_FUND',      'Insurance Fund',          'asset',     'Default reserve capital'),
  ('FEE_WALLET',          'Fee Revenue Wallet',      'asset',     'Collected platform fees'),
  ('POOL_CASH',           'Community Pool Cash',     'asset',     'Uninvested LP deposits in pool'),
  ('POOL_DEPOSITS',       'Pool Deposits Liability', 'liability', 'Capital owed back to LP holders'),
  ('INTEREST_INCOME',     'Interest Income',         'revenue',   'Earned interest on deployed loans'),
  ('FEE_INCOME',          'Fee Income',              'revenue',   'Origination and late fees earned'),
  ('LOAN_LOSSES',         'Loan Losses',             'expense',   'Written-off defaulted loan principal'),
  ('INSURANCE_PAYOUT',    'Insurance Payouts',       'expense',   'Insurance fund disbursements on default')
ON CONFLICT (code) DO NOTHING;
