# Credencia — Phased Implementation Plan
> Senior Backend Fintech Architecture & Implementation Guide
> Written for safe, incremental delivery without breaking existing functionality.

---

## PHASE 1 — FINANCIAL CORE STABILIZATION

### Architecture Reasoning

The current system disburses ALGO and accepts repayments with no internal accounting trail.
If the DB and chain desync (network error after txn confirms), you have no way to detect or
recover. Before adding any feature, the system needs a financial spine:
double-entry ledger, repayment table, and audit log.

**Why this order matters:**
- Ledger first: every subsequent phase writes to it
- Repayments table before partial repayments: you need the schema before the logic
- Audit log before admin features: every sensitive action must be traceable
- Idempotency before automation: duplicate disbursements = financial loss

---

### 1.1 DB Migrations

Run in this exact order. Each is a separate migration file.

**Migration 001b — Add missing columns to loan_applications**
```sql
-- File: supabase/migrations/003_phase1_loan_columns.sql
ALTER TABLE loan_applications
  ADD COLUMN IF NOT EXISTS disbursement_tx_id  TEXT,
  ADD COLUMN IF NOT EXISTS disbursement_at     TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS due_date            TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS amount_repaid       BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS amount_owed         BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS capital_source      TEXT NOT NULL DEFAULT 'treasury';

CREATE INDEX IF NOT EXISTS idx_loans_due_date ON loan_applications(due_date);
CREATE INDEX IF NOT EXISTS idx_loans_capital_source ON loan_applications(capital_source);
```

**Migration 002 — Repayments table**
```sql
-- File: supabase/migrations/004_repayments_table.sql
CREATE TABLE IF NOT EXISTS repayments (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  loan_id          UUID NOT NULL REFERENCES loan_applications(id) ON DELETE RESTRICT,
  wallet_address   TEXT NOT NULL,
  amount_micro     BIGINT NOT NULL CHECK (amount_micro > 0),
  principal_micro  BIGINT NOT NULL DEFAULT 0,
  interest_micro   BIGINT NOT NULL DEFAULT 0,
  late_fee_micro   BIGINT NOT NULL DEFAULT 0,
  tx_id            TEXT UNIQUE NOT NULL,
  confirmed_round  BIGINT,
  type             TEXT NOT NULL DEFAULT 'full' CHECK (type IN ('full','partial','late')),
  created_at       TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX idx_repayments_loan   ON repayments(loan_id);
CREATE INDEX idx_repayments_wallet ON repayments(wallet_address);
CREATE INDEX idx_repayments_tx     ON repayments(tx_id);
```

**Migration 003 — Internal ledger**
```sql
-- File: supabase/migrations/005_ledger.sql
CREATE TABLE IF NOT EXISTS ledger_entries (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entry_type       TEXT NOT NULL,
  debit_account    TEXT NOT NULL,
  credit_account   TEXT NOT NULL,
  amount_micro     BIGINT NOT NULL CHECK (amount_micro > 0),
  reference_id     TEXT,
  reference_type   TEXT CHECK (reference_type IN ('loan','repayment','deposit','withdrawal','fee','adjustment')),
  memo             TEXT,
  idempotency_key  TEXT UNIQUE,
  created_at       TIMESTAMPTZ DEFAULT NOW(),
  CONSTRAINT debit_ne_credit CHECK (debit_account <> credit_account)
);
CREATE INDEX idx_ledger_ref    ON ledger_entries(reference_id);
CREATE INDEX idx_ledger_debit  ON ledger_entries(debit_account);
CREATE INDEX idx_ledger_credit ON ledger_entries(credit_account);
CREATE INDEX idx_ledger_time   ON ledger_entries(created_at DESC);

-- Chart of accounts (reference data)
CREATE TABLE IF NOT EXISTS coa_accounts (
  code        TEXT PRIMARY KEY,
  label       TEXT NOT NULL,
  type        TEXT NOT NULL CHECK (type IN ('asset','liability','revenue','expense')),
  description TEXT
);

INSERT INTO coa_accounts VALUES
  ('TREASURY',         'Platform Treasury',         'asset',     'Primary ALGO capital held by platform'),
  ('LOANS_RECEIVABLE', 'Loans Receivable',           'asset',     'Outstanding loan principal'),
  ('INTEREST_RECEIVABLE','Interest Receivable',      'asset',     'Accrued but uncollected interest'),
  ('INSURANCE_FUND',   'Insurance Fund',             'asset',     'Default reserve capital'),
  ('FEE_WALLET',       'Fee Revenue Wallet',         'asset',     'Collected fees held by platform'),
  ('POOL_CASH',        'Community Pool Cash',        'asset',     'Uninvested LP deposits'),
  ('POOL_DEPOSITS',    'Pool Deposits Liability',    'liability', 'Amount owed to LP holders'),
  ('INTEREST_INCOME',  'Interest Income',            'revenue',   'Earned interest on loans'),
  ('FEE_INCOME',       'Fee Income',                 'revenue',   'Origination and late fees earned'),
  ('LOAN_LOSSES',      'Loan Losses',                'expense',   'Written-off defaulted loans'),
  ('INSURANCE_PAYOUT', 'Insurance Payouts',          'expense',   'Insurance fund disbursements')
ON CONFLICT (code) DO NOTHING;
```

**Migration 004 — Treasury accounts**
```sql
-- File: supabase/migrations/006_treasury_accounts.sql
CREATE TABLE IF NOT EXISTS treasury_accounts (
  account_code   TEXT PRIMARY KEY REFERENCES coa_accounts(code),
  balance_micro  BIGINT NOT NULL DEFAULT 0,
  wallet_address TEXT,
  updated_at     TIMESTAMPTZ DEFAULT NOW()
);

INSERT INTO treasury_accounts (account_code, balance_micro) VALUES
  ('TREASURY', 0),
  ('INSURANCE_FUND', 0),
  ('FEE_WALLET', 0)
ON CONFLICT DO NOTHING;
```

**Migration 005 — Audit log**
```sql
-- File: supabase/migrations/007_audit_log.sql
CREATE TABLE IF NOT EXISTS audit_log (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor        TEXT NOT NULL,
  action       TEXT NOT NULL,
  target_type  TEXT,
  target_id    TEXT,
  payload      JSONB,
  ip_address   TEXT,
  created_at   TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX idx_audit_actor  ON audit_log(actor);
CREATE INDEX idx_audit_action ON audit_log(action);
CREATE INDEX idx_audit_time   ON audit_log(created_at DESC);
CREATE INDEX idx_audit_target ON audit_log(target_type, target_id);
```

---

### 1.2 New File Structure

```
backend/backend/
+-- api/src/
¦   +-- services/
¦   ¦   +-- ledger.js          NEW — double-entry journal writes
¦   ¦   +-- audit.js           NEW — audit log writes
¦   ¦   +-- reconciliation.js  NEW — nightly ledger vs chain check
¦   +-- middleware/
¦   ¦   +-- auth.js            EXISTING — no change
¦   ¦   +-- auditMiddleware.js NEW — auto-log admin HTTP actions
¦   +-- routes/
¦       +-- loans.js           MODIFY — write ledger on approve/repay
¦       +-- pool.js            MODIFY — write ledger on deposit/withdraw
+-- job-worker/src/
¦   +-- jobs.js               MODIFY — add reconciliation cron
+-- oracle-worker/src/
    +-- oracle.js             MODIFY — write ledger on disbursement
```

---

### 1.3 LedgerService (NEW: api/src/services/ledger.js)

```javascript
'use strict';
const supabase = require('../supabase');

/**
 * LedgerService — double-entry accounting for every financial event.
 * Rules:
 *   - debit_account must differ from credit_account
 *   - amount_micro must be positive
 *   - reference_id links entry to business object (loan, repayment, etc.)
 *   - idempotency_key prevents duplicate entries on retry
 */

const ACCOUNTS = {
  TREASURY:          'TREASURY',
  LOANS_RECEIVABLE:  'LOANS_RECEIVABLE',
  INTEREST_INCOME:   'INTEREST_INCOME',
  LOAN_LOSSES:       'LOAN_LOSSES',
  FEE_INCOME:        'FEE_INCOME',
  INSURANCE_FUND:    'INSURANCE_FUND',
  POOL_CASH:         'POOL_CASH',
  POOL_DEPOSITS:     'POOL_DEPOSITS',
};

async function record(entry) {
  const { entryType, debit, credit, amountMicro, referenceId, referenceType, memo, idempotencyKey } = entry;

  if (!debit || !credit || debit === credit) {
    throw new Error(`[Ledger] Invalid accounts: debit=${debit} credit=${credit}`);
  }
  if (!amountMicro || amountMicro <= 0) {
    throw new Error(`[Ledger] Amount must be positive: ${amountMicro}`);
  }

  const { error } = await supabase.from('ledger_entries').insert({
    entry_type:      entryType,
    debit_account:   debit,
    credit_account:  credit,
    amount_micro:    amountMicro,
    reference_id:    referenceId ?? null,
    reference_type:  referenceType ?? null,
    memo:            memo ?? null,
    idempotency_key: idempotencyKey ?? null,
  });

  if (error) {
    // Unique violation on idempotency_key = duplicate, silently skip
    if (error.code === '23505') {
      console.log(`[Ledger] Duplicate entry skipped: ${idempotencyKey}`);
      return;
    }
    console.error('[Ledger] Failed to write entry:', error);
    throw error;
  }
}

// -- Convenience helpers for common events --

async function loanDisbursed(loanId, amountMicro) {
  await record({
    entryType:      'LOAN_DISBURSEMENT',
    debit:          ACCOUNTS.LOANS_RECEIVABLE,
    credit:         ACCOUNTS.TREASURY,
    amountMicro,
    referenceId:    loanId,
    referenceType:  'loan',
    memo:           `Loan ${loanId} disbursed`,
    idempotencyKey: `disburse:${loanId}`,
  });
}

async function repaymentReceived(repaymentId, loanId, principalMicro, interestMicro) {
  const total = principalMicro + interestMicro;
  // Split into two entries for clarity
  if (principalMicro > 0) {
    await record({
      entryType:      'REPAYMENT_PRINCIPAL',
      debit:          ACCOUNTS.TREASURY,
      credit:         ACCOUNTS.LOANS_RECEIVABLE,
      amountMicro:    principalMicro,
      referenceId:    repaymentId,
      referenceType:  'repayment',
      memo:           `Loan ${loanId} principal repaid`,
      idempotencyKey: `repay:${repaymentId}:principal`,
    });
  }
  if (interestMicro > 0) {
    await record({
      entryType:      'REPAYMENT_INTEREST',
      debit:          ACCOUNTS.TREASURY,
      credit:         ACCOUNTS.INTEREST_INCOME,
      amountMicro:    interestMicro,
      referenceId:    repaymentId,
      referenceType:  'repayment',
      memo:           `Loan ${loanId} interest collected`,
      idempotencyKey: `repay:${repaymentId}:interest`,
    });
  }
}

async function loanDefaulted(loanId, amountMicro) {
  await record({
    entryType:      'LOAN_DEFAULT',
    debit:          ACCOUNTS.LOAN_LOSSES,
    credit:         ACCOUNTS.LOANS_RECEIVABLE,
    amountMicro,
    referenceId:    loanId,
    referenceType:  'loan',
    memo:           `Loan ${loanId} written off as bad debt`,
    idempotencyKey: `default:${loanId}`,
  });
}

module.exports = { record, loanDisbursed, repaymentReceived, loanDefaulted, ACCOUNTS };
```

---

### 1.4 AuditService (NEW: api/src/services/audit.js)

```javascript
'use strict';
const supabase = require('../supabase');

/**
 * AuditService — immutable event log for every sensitive action.
 * Fire-and-forget: never throws, never blocks the main request.
 */
async function log({ actor, action, targetType, targetId, payload, ip }) {
  try {
    await supabase.from('audit_log').insert({
      actor,
      action,
      target_type: targetType ?? null,
      target_id:   targetId   ?? null,
      payload:     payload    ?? null,
      ip_address:  ip         ?? null,
    });
  } catch (err) {
    // Audit must never crash the system
    console.error('[Audit] Failed to write log entry:', err.message);
  }
}

// Middleware for auto-logging admin HTTP actions
function auditMiddleware(action) {
  return (req, res, next) => {
    res.on('finish', () => {
      if (res.statusCode < 400) {
        log({
          actor:      req.session?.address ?? 'unknown',
          action,
          targetType: req.params?.id ? 'loan' : undefined,
          targetId:   req.params?.id,
          payload:    { body: req.body, params: req.params, status: res.statusCode },
          ip:         req.ip,
        }).catch(() => {});
      }
    });
    next();
  };
}

module.exports = { log, auditMiddleware };
```

---

### 1.5 Modify oracle.js — Write ledger on disbursement

In `oracle-worker/src/oracle.js`, after confirming the disbursement txn on-chain,
add the ledger write. This is the critical idempotency point.

```javascript
// ADD at top of oracle.js:
const ledger = require('../../api/src/services/ledger');

// INSIDE handleLoanDisbursement, AFTER the txn is confirmed and DB updated:
try {
  await ledger.loanDisbursed(loanId, amountMicroAlgo);
} catch (ledgerErr) {
  // Ledger write failure should NOT fail the job — log for reconciliation
  console.error(`[Oracle] Ledger write failed for loan ${loanId}:`, ledgerErr.message);
}
```

**Why:** The disbursement may succeed on-chain but the ledger write might fail.
That is acceptable — reconciliation will catch it. What is NOT acceptable is
failing the on-chain txn because of a ledger error.

---

### 1.6 Modify loans.js — Repayment table + ledger

Replace the current repayment submit handler to:
1. Insert into `repayments` table
2. Call `ledger.repaymentReceived()`
3. Calculate `amount_repaid` and update loan balance

```javascript
// In POST /api/loans/repay/:id/submit, after confirmedRound is obtained:

// Calculate interest breakdown
const amountOwed = calcRepaymentMicroAlgo(
  loan.amount_algo, loan.interest_bps, loan.tenure_days
);
const interestMicro    = amountOwed - loan.amount_algo;
const principalMicro   = loan.amount_algo;
const totalPaidMicro   = Math.round(amountPaidMicro); // from txn amount

// Insert repayment record first (idempotent via tx_id UNIQUE)
const { data: repaymentRow, error: repayErr } = await supabase
  .from('repayments')
  .insert({
    loan_id:         id,
    wallet_address:  address,
    amount_micro:    totalPaidMicro,
    principal_micro: principalMicro,
    interest_micro:  interestMicro,
    tx_id:           txId,
    confirmed_round: confirmedRound,
    type:            'full',
  })
  .select()
  .single();

if (repayErr && repayErr.code !== '23505') { // 23505 = duplicate tx_id
  console.error('[Loans] Repayment insert failed:', repayErr);
  // On-chain confirmed — return success with warning
  return res.json({ ok: true, txId, confirmedRound, warning: 'DB record failed — will reconcile' });
}

// Write ledger entries
await ledger.repaymentReceived(
  repaymentRow?.id ?? txId,
  id,
  principalMicro,
  interestMicro
).catch(err => console.error('[Loans] Ledger write failed:', err.message));

// Mark loan repaid
await supabase.from('loan_applications')
  .update({ status: 'repaid', amount_repaid: totalPaidMicro })
  .eq('id', id);
```

---

### 1.7 Reconciliation Service (NEW: api/src/services/reconciliation.js)

```javascript
'use strict';
const supabase = require('../supabase');
const { createAlgodClient } = require('../algorand');
const config = require('../config');
const audit = require('./audit');

const DUST_THRESHOLD_MICRO = 10_000; // 0.01 ALGO tolerance for tx fees

async function runReconciliation() {
  console.log('[Reconciliation] Starting nightly reconciliation…');
  const algod = createAlgodClient();

  try {
    // 1. On-chain balance of platform wallet
    const accountInfo = await algod.accountInformation(config.platformWallet).do();
    const onChainMicro = Number(accountInfo.amount);

    // 2. Internal ledger balance for TREASURY account
    const { data: debits } = await supabase
      .from('ledger_entries')
      .select('amount_micro')
      .eq('debit_account', 'TREASURY');

    const { data: credits } = await supabase
      .from('ledger_entries')
      .select('amount_micro')
      .eq('credit_account', 'TREASURY');

    const totalDebits  = (debits  || []).reduce((s, r) => s + r.amount_micro, 0);
    const totalCredits = (credits || []).reduce((s, r) => s + r.amount_micro, 0);
    const ledgerBalance = totalDebits - totalCredits;

    const discrepancy = Math.abs(onChainMicro - ledgerBalance);

    console.log(`[Reconciliation] On-chain: ${onChainMicro} | Ledger: ${ledgerBalance} | Diff: ${discrepancy}`);

    if (discrepancy > DUST_THRESHOLD_MICRO) {
      const msg = `ALERT: Treasury discrepancy of ${discrepancy} microALGO detected`;
      console.error(`[Reconciliation] ${msg}`);
      await audit.log({
        actor:      'system',
        action:     'reconciliation.mismatch',
        targetType: 'treasury',
        payload:    { onChainMicro, ledgerBalance, discrepancy, timestamp: new Date().toISOString() },
      });
      // TODO Phase 2: send alert to ops channel (Slack/PagerDuty webhook)
    } else {
      console.log('[Reconciliation] ? Treasury balanced within dust tolerance');
      await audit.log({
        actor:   'system',
        action:  'reconciliation.ok',
        payload: { onChainMicro, ledgerBalance, discrepancy },
      });
    }
  } catch (err) {
    console.error('[Reconciliation] Failed:', err.message);
  }
}

module.exports = { runReconciliation };
```

---

### 1.8 Add reconciliation cron to jobs.js

```javascript
// ADD to job-worker/src/jobs.js
const { runReconciliation } = require('../../api/src/services/reconciliation');

// Inside startWorker():
// Nightly reconciliation at 02:00 UTC
await queue.add('RECONCILIATION', {}, {
  repeat: { cron: '0 2 * * *' },
  jobId: 'reconciliation-nightly',
  removeOnComplete: 100,
});

// In the worker switch/case:
case 'RECONCILIATION':
  await runReconciliation();
  break;
```

---

### 1.9 Idempotent Disbursement Guard (oracle.js)

Add a check before signing — if the loan already has a `disbursement_tx_id`, skip:

```javascript
// BEFORE building the txn in handleLoanDisbursement:
const { data: currentLoan } = await supabase
  .from('loan_applications')
  .select('status, disbursement_tx_id')
  .eq('id', loanId)
  .single();

if (currentLoan?.disbursement_tx_id) {
  console.log(`[Oracle] Loan ${loanId} already disbursed (${currentLoan.disbursement_tx_id}), skipping`);
  return { skipped: true, reason: 'already_disbursed' };
}
if (currentLoan?.status === 'active' || currentLoan?.status === 'repaid') {
  console.log(`[Oracle] Loan ${loanId} in terminal state ${currentLoan.status}, skipping`);
  return { skipped: true };
}
```

---

### 1.10 Loan State Machine Enforcement

Add this helper to loans.js — validates that a status transition is legal:

```javascript
const VALID_TRANSITIONS = {
  pending:   ['approved', 'rejected'],
  approved:  ['active', 'rejected'],
  active:    ['repaid', 'overdue'],
  overdue:   ['repaid', 'defaulted'],
  repaid:    [],
  defaulted: [],
  rejected:  [],
};

function assertValidTransition(fromStatus, toStatus) {
  const allowed = VALID_TRANSITIONS[fromStatus] ?? [];
  if (!allowed.includes(toStatus)) {
    throw new Error(`Invalid loan transition: ${fromStatus} ? ${toStatus}`);
  }
}
```

Use in every status update:
```javascript
assertValidTransition(loan.status, 'approved'); // throws if invalid
```

---

### 1.11 Phase 1 Testing Checklist

```
? Apply all 5 SQL migrations on a Supabase test project first
? Verify ledger_entries inserts on loan approval + disbursement + repayment
? Verify repayments table row created on successful repayment
? Simulate duplicate txId repayment ? should get 400, not 500
? Simulate oracle job retry ? second run should skip (disbursement_tx_id check)
? Run reconciliation with known balance ? verify match/mismatch logged
? Verify audit_log entries for: kyc.approve, loan.approve, loan.reject
? Verify loan state machine blocks: repaid ? active, rejected ? approved
? Verify idempotency_key prevents duplicate ledger entries
? Verify existing loan flow (apply ? approve ? disburse ? repay) still works
```

### 1.12 Rollback Plan

```
1. Migrations: All use ADD COLUMN IF NOT EXISTS / CREATE TABLE IF NOT EXISTS
   ? Safe to re-run. To rollback: DROP TABLE ledger_entries, repayments, audit_log;
   ? ALTER TABLE loan_applications DROP COLUMN disbursement_tx_id, ...;

2. Code: ledger.js and audit.js failures are non-blocking (caught internally)
   ? The main loan flow continues even if ledger write fails
   ? Worst case: ledger has gaps, reconciliation flags them

3. Oracle changes: The idempotency guard is additive
   ? If the check query fails, oracle falls through to existing behaviour

4. Jobs: Reconciliation job fails gracefully, logged, does not affect other jobs
```

---

## PHASE 2A — WALLET INFRASTRUCTURE (DB + WalletService)

### Goal
Separate operational wallets so fee revenue, insurance capital, and loan
principal never share the same address. Introduce WalletService as the
single signing authority.

### Architecture Reasoning
Right now oracle_mnemonic IS the treasury wallet. A compromised key = all
capital at risk. Separation limits blast radius: oracle holds < 500 ALGO,
treasury (cold) holds the rest, fee wallet is separate so revenue is clean.

---

### 2A.1 DB Migration

```sql
-- File: supabase/migrations/008_wallet_registry.sql
CREATE TABLE IF NOT EXISTS wallet_registry (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  role           TEXT UNIQUE NOT NULL,
  address        TEXT NOT NULL,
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
  ('insurance', '',  'Insurance Reserve', FALSE, 0)
ON CONFLICT (role) DO NOTHING;

-- Populated via ENV vars on startup, not hardcoded in DB
```

---

### 2A.2 New Environment Variables

```bash
# Add to .env — all existing vars remain unchanged
FEE_WALLET=<algorand_address>
INSURANCE_WALLET=<algorand_address>
TREASURY_WALLET=<algorand_address>       # cold wallet address (no mnemonic here)
ORACLE_MAX_BALANCE=500000000             # 500 ALGO cap in microALGO
ORACLE_TOPUP_THRESHOLD=100000000         # topup when below 100 ALGO
ORACLE_TOPUP_TARGET=300000000            # topup to 300 ALGO
```

Note: Treasury mnemonic is intentionally NOT in .env in production.
Only ORACLE_MNEMONIC lives there. Treasury signs offline.

---

### 2A.3 WalletService (NEW: api/src/services/wallet.js)

```javascript
'use strict';
const algosdk = require('algosdk');
const { createAlgodClient } = require('../algorand');
const config = require('../config');
const ledger = require('./ledger');
const audit = require('./audit');

const algod = createAlgodClient();

// Oracle secret — loaded once at startup, never logged
const oracleMnemonic = process.env.ORACLE_MNEMONIC;
if (!oracleMnemonic) throw new Error('ORACLE_MNEMONIC is required');
const oracleAccount = algosdk.mnemonicToSecretKey(oracleMnemonic);

const WALLETS = {
  oracle:    oracleAccount.addr,
  treasury:  process.env.TREASURY_WALLET  || process.env.PLATFORM_WALLET,
  fee:       process.env.FEE_WALLET       || process.env.PLATFORM_WALLET,
  insurance: process.env.INSURANCE_WALLET || process.env.PLATFORM_WALLET,
};

/** Get on-chain balance in microALGO */
async function getBalance(address) {
  const info = await algod.accountInformation(address).do();
  return Number(info.amount);
}

/**
 * Sign and submit a payment from the oracle wallet.
 * Validates amount cap before signing.
 */
async function oraclePay({ to, amountMicro, memo, loanId }) {
  const MAX = parseInt(process.env.ORACLE_MAX_SINGLE_TXN || '50000000', 10); // 50 ALGO default cap
  if (amountMicro > MAX) {
    throw new Error(`Disbursement ${amountMicro} exceeds single-txn cap ${MAX} — manual review required`);
  }

  const params = await algod.getTransactionParams().do();
  const txn = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender:           oracleAccount.addr,
    receiver:         to,
    amount:           BigInt(amountMicro),
    note:             memo ? new TextEncoder().encode(memo) : undefined,
    suggestedParams:  params,
  });

  const signed = txn.signTxn(oracleAccount.sk);
  await algod.sendRawTransaction(signed).do();
  const result = await algosdk.waitForConfirmation(algod, txn.txID(), 12);

  await audit.log({
    actor:      'oracle',
    action:     'wallet.oracle_pay',
    targetType: loanId ? 'loan' : 'transfer',
    targetId:   loanId,
    payload:    { to, amountMicro, txId: txn.txID() },
  });

  return { txId: txn.txID(), confirmedRound: Number(result['confirmed-round']) };
}

/** Check oracle balance and alert if below threshold */
async function checkOracleBalance() {
  const balance = await getBalance(WALLETS.oracle);
  const threshold = parseInt(process.env.ORACLE_TOPUP_THRESHOLD || '100000000', 10);
  if (balance < threshold) {
    console.warn(`[Wallet] Oracle balance ${balance} below threshold ${threshold} — manual topup needed`);
    await audit.log({
      actor: 'system', action: 'wallet.oracle_low_balance',
      payload: { balance, threshold, wallet: WALLETS.oracle },
    });
  }
  return balance;
}

module.exports = { getBalance, oraclePay, checkOracleBalance, WALLETS, oracleAccount };
```

---

### 2A.4 Modify oracle.js to use WalletService

Replace direct algosdk signing in oracle.js with WalletService:

```javascript
// REPLACE in oracle.js handleLoanDisbursement:
// OLD: manual txn build + sign
// NEW:
const wallet = require('../../api/src/services/wallet');

const { txId, confirmedRound } = await wallet.oraclePay({
  to:          walletAddress,
  amountMicro: amountMicroAlgo,
  memo:        `Credencia loan ${loanId}`,
  loanId,
});
// Then write ledger + update DB as before
```

---

### 2A.5 Security Implications

```
1. ORACLE_MAX_SINGLE_TXN cap: attacker with oracle key can steal at most cap × retries
2. FEE_WALLET separation: even if oracle is compromised, fees are in different address
3. WALLETS object: all wallet addresses resolved at startup — no dynamic address injection
4. oracleAccount.sk: never logged, never serialized to JSON, never put in DB
5. Treasury address is known (for receiving) but mnemonic is offline-only
```

---

### 2A.6 Rollback Plan
```
- WalletService wraps existing logic — if it fails, oracle.js falls back to old pattern
- ORACLE_MNEMONIC unchanged: same key, same address, just abstracted
- FEE_WALLET/INSURANCE_WALLET default to PLATFORM_WALLET if not set
- No DB migrations required for this sub-phase to function
```

---

## PHASE 2B — TREASURY SERVICE + CAPITAL STATE MANAGEMENT

### Goal
Introduce TreasuryService so every part of the system asks "is capital
available?" before approving loans. Prevents over-commitment of funds.

---

### 2B.1 TreasuryService (NEW: api/src/services/treasury.js)

```javascript
'use strict';
const supabase = require('../supabase');

/**
 * TreasuryService — tracks capital state, enforces allocation rules.
 *
 * Capital States:
 *   AVAILABLE  = undeployed, ready to lend
 *   DEPLOYED   = in active loans (status='active')
 *   COMMITTED  = approved but not yet disbursed (status='approved')
 *   RESERVED   = insurance fund + fee reserve
 */

async function getCapitalState() {
  const [deployedRes, committedRes, depositSumRes] = await Promise.all([
    supabase.from('loan_applications')
      .select('amount_algo')
      .eq('status', 'active')
      .eq('capital_source', 'treasury'),
    supabase.from('loan_applications')
      .select('amount_algo')
      .eq('status', 'approved')
      .eq('capital_source', 'treasury'),
    supabase.from('deposits')
      .select('amount_algo, action'),
  ]);

  const deployed  = (deployedRes.data  || []).reduce((s, r) => s + r.amount_algo, 0);
  const committed = (committedRes.data || []).reduce((s, r) => s + r.amount_algo, 0);
  const netLiquidity = (depositSumRes.data || []).reduce((s, r) => {
    return s + (r.action === 'deposit' ? r.amount_algo : -r.amount_algo);
  }, 0);

  const available = Math.max(0, netLiquidity - deployed - committed);

  return { netLiquidity, deployed, committed, available };
}

async function canAllocate(amountMicro) {
  const state = await getCapitalState();

  // Hard cap: utilization must not exceed 90%
  const utilizationAfter = state.netLiquidity > 0
    ? (state.deployed + state.committed + amountMicro) / state.netLiquidity
    : 1;

  if (utilizationAfter > 0.9) {
    return { allowed: false, reason: 'Treasury utilization would exceed 90%', state };
  }
  if (amountMicro > state.available) {
    return { allowed: false, reason: 'Insufficient available capital', state };
  }
  return { allowed: true, state };
}

async function getUtilizationBps() {
  const state = await getCapitalState();
  if (state.netLiquidity === 0) return 0;
  return Math.floor(((state.deployed + state.committed) / state.netLiquidity) * 10000);
}

module.exports = { getCapitalState, canAllocate, getUtilizationBps };
```

---

### 2B.2 Integrate TreasuryService into Loan Approval

In `loans.js` POST `/admin/approve/:id`, add capital check BEFORE updating DB:

```javascript
const treasury = require('../services/treasury');

// ADD before DB status update:
const allocation = await treasury.canAllocate(loan.amount_algo);
if (!allocation.allowed) {
  return res.status(422).json({
    error: `Cannot approve: ${allocation.reason}`,
    treasuryState: allocation.state,
  });
}
```

**Why:** Prevents approving more loans than the treasury can fund.
Without this, oracle jobs fail mid-way when the wallet runs dry.

---

### 2B.3 Treasury Snapshot API (Admin Only)

Add to `loans.js` or a new `admin.js` route:

```javascript
// GET /api/admin/treasury
router.get('/treasury', requireAdmin, async (req, res) => {
  try {
    const [state, utilizationBps] = await Promise.all([
      treasury.getCapitalState(),
      treasury.getUtilizationBps(),
    ]);
    const wallet = require('../services/wallet');
    const onChainBalance = await wallet.getBalance(wallet.WALLETS.oracle).catch(() => null);
    res.json({ ...state, utilizationBps, onChainBalance });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch treasury state' });
  }
});
```

---

### 2B.4 Oracle Balance Check Cron

Add to `jobs.js` — runs every 6 hours:

```javascript
// In startWorker():
await queue.add('ORACLE_BALANCE_CHECK', {}, {
  repeat: { every: 6 * 60 * 60 * 1000 },
  jobId:  'oracle-balance-check',
});

// In worker switch:
case 'ORACLE_BALANCE_CHECK':
  const { checkOracleBalance } = require('../../api/src/services/wallet');
  await checkOracleBalance();
  break;
```

---

### 2B.5 Testing Checklist

```
? getCapitalState() returns correct available when loans exist
? canAllocate() returns allowed:false when utilization would exceed 90%
? Loan approval rejected when treasury insufficient
? GET /api/admin/treasury returns correct snapshot
? Oracle balance check runs and logs correctly
? Audit log written when oracle balance below threshold
? canAllocate() handles zero deposits (netLiquidity=0) without divide-by-zero
? capital_source='treasury' filters correctly in DB queries
```

---

### 2B.6 Rollback Plan
```
- canAllocate() is additive — comment out the check to bypass in emergency
- TreasuryService is read-only (no writes) — safe to remove at any time
- GET /api/admin/treasury is a new route — removing it has zero side effects
- ORACLE_BALANCE_CHECK job: disable by removing from repeatable queue
```

---

## PHASE 3A — REPAYMENT SERVICE + OVERDUE DETECTION

### Goal
Add RepaymentService with correct fee splitting and auto-overdue detection.
Stop relying on manual admin to notice overdue loans.

---

### 3A.1 DB Migration

```sql
-- File: supabase/migrations/009_risk_columns.sql
ALTER TABLE loan_applications
  ADD COLUMN IF NOT EXISTS overdue_since  TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS defaulted_at   TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS grace_days     INT NOT NULL DEFAULT 7;

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS is_blacklisted   BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS max_loan_micro   BIGINT  NOT NULL DEFAULT 5000000,
  ADD COLUMN IF NOT EXISTS risk_tier        TEXT    NOT NULL DEFAULT 'standard';

CREATE TABLE IF NOT EXISTS risk_metrics (
  wallet_address    TEXT PRIMARY KEY REFERENCES users(wallet_address),
  credit_score      INT     NOT NULL DEFAULT 700,
  total_loans       INT     NOT NULL DEFAULT 0,
  active_loans      INT     NOT NULL DEFAULT 0,
  repaid_loans      INT     NOT NULL DEFAULT 0,
  defaulted_loans   INT     NOT NULL DEFAULT 0,
  total_borrowed    BIGINT  NOT NULL DEFAULT 0,
  total_repaid      BIGINT  NOT NULL DEFAULT 0,
  updated_at        TIMESTAMPTZ DEFAULT NOW()
);
```

---

### 3A.2 RepaymentService (NEW: api/src/services/repayment.js)

```javascript
'use strict';
const supabase = require('../supabase');
const ledger   = require('./ledger');

const LATE_FEE_FLAT_MICRO   = 100_000;  // 0.1 ALGO flat fee
const DAILY_PENALTY_MICRO   =  10_000;  // 0.01 ALGO per overdue day

/** Calculate total owed: principal + prorated interest + optional late fee */
function calcOwed(principalMicro, interestBps, tenureDays, overdueDays = 0) {
  const annualRate    = interestBps / 10000;
  const proratedRate  = annualRate * (tenureDays / 365);
  const interestMicro = Math.ceil(principalMicro * proratedRate);
  const lateFee       = overdueDays > 0
    ? LATE_FEE_FLAT_MICRO + (overdueDays * DAILY_PENALTY_MICRO)
    : 0;
  return {
    principal: principalMicro,
    interest:  interestMicro,
    lateFee,
    total:     principalMicro + interestMicro + lateFee,
  };
}

/**
 * Record a confirmed repayment and update loan state.
 * Idempotent: duplicate tx_id returns existing record without error.
 */
async function recordRepayment({ loanId, walletAddress, amountMicro, txId, confirmedRound }) {
  const { data: loan, error: loanErr } = await supabase
    .from('loan_applications')
    .select('amount_algo, interest_bps, tenure_days, amount_repaid, status, overdue_since')
    .eq('id', loanId)
    .single();

  if (loanErr || !loan) throw new Error(`Loan ${loanId} not found`);
  if (!['active', 'overdue'].includes(loan.status)) {
    throw new Error(`Loan ${loanId} not in repayable state: ${loan.status}`);
  }

  const overdueDays = loan.overdue_since
    ? Math.ceil((Date.now() - new Date(loan.overdue_since)) / 86_400_000)
    : 0;

  const breakdown = calcOwed(loan.amount_algo, loan.interest_bps, loan.tenure_days, overdueDays);
  const newAmountRepaid = (loan.amount_repaid || 0) + amountMicro;
  const isFullyRepaid   = newAmountRepaid >= breakdown.total - 1000; // dust tolerance

  const repayType = !isFullyRepaid ? 'partial'
    : overdueDays > 0 ? 'late' : 'full';

  // Insert repayment (idempotent via tx_id UNIQUE)
  const { data: repRow, error: insErr } = await supabase
    .from('repayments')
    .insert({
      loan_id:         loanId,
      wallet_address:  walletAddress,
      amount_micro:    amountMicro,
      principal_micro: Math.min(amountMicro, breakdown.principal),
      interest_micro:  Math.max(0, amountMicro - breakdown.principal),
      late_fee_micro:  breakdown.lateFee,
      tx_id:           txId,
      confirmed_round: confirmedRound,
      type:            repayType,
    })
    .select().single();

  if (insErr) {
    if (insErr.code === '23505') return { duplicate: true }; // already recorded
    throw insErr;
  }

  // Update loan balance and status
  const updates = { amount_repaid: newAmountRepaid };
  if (isFullyRepaid) updates.status = 'repaid';
  await supabase.from('loan_applications').update(updates).eq('id', loanId);

  // Ledger entries
  await ledger.repaymentReceived(repRow.id, loanId, repRow.principal_micro, repRow.interest_micro);

  return { repayment: repRow, isFullyRepaid, breakdown };
}

module.exports = { recordRepayment, calcOwed, LATE_FEE_FLAT_MICRO, DAILY_PENALTY_MICRO };
```

---

### 3A.3 Overdue Detection Cron (jobs.js)

```javascript
// ADD cron job — runs daily at 06:00 UTC
await queue.add('OVERDUE_SCAN', {}, {
  repeat: { cron: '0 6 * * *' },
  jobId: 'overdue-scan-daily',
});

// In worker switch:
case 'OVERDUE_SCAN':
  await scanOverdueLoans();
  break;

// NEW function in jobs.js:
async function scanOverdueLoans() {
  const now = new Date();
  // Flag active loans past due_date as overdue
  const { data: overdueLoans } = await supabase
    .from('loan_applications')
    .select('id, due_date, grace_days, overdue_since, amount_algo, wallet_address')
    .eq('status', 'active')
    .lt('due_date', now.toISOString());

  for (const loan of (overdueLoans || [])) {
    await supabase.from('loan_applications')
      .update({ status: 'overdue', overdue_since: loan.due_date })
      .eq('id', loan.id)
      .eq('status', 'active'); // guard: only update if still active
    console.log(`[Jobs] Loan ${loan.id} marked overdue`);
  }

  // Flag overdue loans past grace period as defaulted
  const { data: defaultLoans } = await supabase
    .from('loan_applications')
    .select('id, overdue_since, grace_days, amount_algo, wallet_address')
    .eq('status', 'overdue');

  for (const loan of (defaultLoans || [])) {
    const graceDays  = loan.grace_days ?? 7;
    const graceEnd   = new Date(loan.overdue_since);
    graceEnd.setDate(graceEnd.getDate() + graceDays);

    if (now > graceEnd) {
      await supabase.from('loan_applications')
        .update({ status: 'defaulted', defaulted_at: now.toISOString() })
        .eq('id', loan.id)
        .eq('status', 'overdue');

      // Enqueue credit score penalty
      await getOracleQueue().add('SCORE_UPDATE', {
        address: loan.wallet_address,
        action:  'decrease',
        delta:   200,
        idempotencyKey: `default:${loan.id}:score`,
      }, { attempts: 3, backoff: { type: 'exponential', delay: 2000 } });

      console.log(`[Jobs] Loan ${loan.id} defaulted`);
    }
  }
}
```

---

### 3A.4 Integrate RepaymentService into loans.js

Replace inline repayment logic in POST `/api/loans/repay/:id/submit`:

```javascript
const repaymentSvc = require('../services/repayment');

// After on-chain confirmation:
const result = await repaymentSvc.recordRepayment({
  loanId:         id,
  walletAddress:  address,
  amountMicro:    amountPaidMicro,
  txId,
  confirmedRound,
});

if (result.duplicate) {
  return res.json({ ok: true, txId, message: 'Already recorded' });
}
// Enqueue SCORE_UPDATE as before
```

---

### 3A.5 Testing Checklist

```
? calcOwed() returns correct totals for full/partial/late scenarios
? Partial repayment: status stays active, amount_repaid incremented
? Full repayment: status = 'repaid', ledger entries created
? Duplicate tx_id repayment: returns {duplicate:true}, no double-write
? OVERDUE_SCAN: active loans past due_date ? status=overdue
? OVERDUE_SCAN: overdue loans past grace ? status=defaulted, score job queued
? Defaulted loan: credit score -200 applied via oracle queue
? repayments table: correct principal/interest/late_fee split
? Existing repayment flow still works (backward compat check)
```

---

## PHASE 3B — RISK ENGINE + CREDIT SCORING

### Goal
Enforce underwriting rules so bad borrowers cannot get loans and good
borrowers get rewarded with better terms.

---

### 3B.1 RiskEngine (NEW: api/src/services/riskEngine.js)

```javascript
'use strict';
const supabase = require('../supabase');

// Score deltas
const SCORE_BASE           = 700;
const SCORE_REPAY_BONUS    =  50;
const SCORE_DEFAULT_PENALTY= 200;

// Risk tiers mapped to max loan (microALGO)
const RISK_TIERS = {
  premium:    { minScore: 800, maxLoanMicro: 50_000_000, interestMult: 0.85 },
  standard:   { minScore: 650, maxLoanMicro: 10_000_000, interestMult: 1.00 },
  restricted: { minScore: 0,   maxLoanMicro:  2_000_000, interestMult: 1.25 },
};

function getTier(score) {
  if (score >= RISK_TIERS.premium.minScore)    return 'premium';
  if (score >= RISK_TIERS.standard.minScore)   return 'standard';
  return 'restricted';
}

/** Recalculate score from loan history */
async function recalcScore(walletAddress) {
  const { data: loans } = await supabase
    .from('loan_applications')
    .select('status')
    .eq('wallet_address', walletAddress)
    .in('status', ['repaid', 'defaulted']);

  const repaid   = (loans || []).filter(l => l.status === 'repaid').length;
  const defaults = (loans || []).filter(l => l.status === 'defaulted').length;
  const score    = Math.max(0, Math.min(1000,
    SCORE_BASE + (repaid * SCORE_REPAY_BONUS) - (defaults * SCORE_DEFAULT_PENALTY)
  ));
  const tier = getTier(score);

  await supabase.from('risk_metrics').upsert({
    wallet_address:  walletAddress,
    credit_score:    score,
    repaid_loans:    repaid,
    defaulted_loans: defaults,
    updated_at:      new Date().toISOString(),
  }, { onConflict: 'wallet_address' });

  return { score, tier };
}

/**
 * Check if borrower is eligible for a loan.
 * Returns { eligible, reason, score, tier }
 */
async function checkEligibility(walletAddress, requestedMicro) {
  const { data: user } = await supabase
    .from('users')
    .select('kyc_status, role, is_blacklisted')
    .eq('wallet_address', walletAddress)
    .single();

  if (!user) return { eligible: false, reason: 'User not found' };
  if (user.is_blacklisted) return { eligible: false, reason: 'Account blacklisted' };
  if (user.kyc_status !== 'verified') return { eligible: false, reason: 'KYC not verified' };
  if (!['borrower','both'].includes(user.role)) return { eligible: false, reason: 'Not a borrower role' };

  // One active loan rule
  const { data: activeLoans } = await supabase
    .from('loan_applications')
    .select('id')
    .eq('wallet_address', walletAddress)
    .in('status', ['pending','approved','active','overdue']);

  if ((activeLoans || []).length > 0) {
    return { eligible: false, reason: 'Existing active/pending loan' };
  }

  // Score + tier check
  const { data: metrics } = await supabase
    .from('risk_metrics')
    .select('credit_score')
    .eq('wallet_address', walletAddress)
    .single();

  const score = metrics?.credit_score ?? SCORE_BASE;
  const tier  = getTier(score);
  const limit = RISK_TIERS[tier].maxLoanMicro;

  if (requestedMicro > limit) {
    return { eligible: false, reason: `Loan exceeds tier limit: ${limit} microALGO`, score, tier };
  }

  return { eligible: true, score, tier, limit };
}

/** Adjust interest BPS based on risk tier */
function adjustInterestForTier(baseBps, tier) {
  const mult = RISK_TIERS[tier]?.interestMult ?? 1;
  return Math.round(baseBps * mult);
}

module.exports = { recalcScore, checkEligibility, adjustInterestForTier, getTier, RISK_TIERS };
```

---

### 3B.2 Integrate RiskEngine into Loan Application

In POST `/api/loans/apply`, add before inserting:

```javascript
const risk = require('../services/riskEngine');

const eligibility = await risk.checkEligibility(address, requestedMicroAlgo);
if (!eligibility.eligible) {
  return res.status(422).json({ error: eligibility.reason, score: eligibility.score });
}

// Adjust interest for tier
const adjustedInterestBps = risk.adjustInterestForTier(baseBps, eligibility.tier);
// Use adjustedInterestBps when inserting the loan application
```

---

### 3B.3 Score Recalculation on Repayment

In oracle.js SCORE_UPDATE job handler:

```javascript
case 'SCORE_UPDATE':
  const risk2 = require('../../api/src/services/riskEngine');
  await risk2.recalcScore(job.data.address);
  break;
// Replace delta-based scoring with full recalc for consistency
```

---

### 3B.4 Admin Risk APIs

```javascript
// GET /api/admin/risk-report
router.get('/risk-report', requireAdmin, async (req, res) => {
  const risk = require('../services/riskEngine');
  const treasury = require('../services/treasury');

  const [state, { data: defaults }, { data: active }] = await Promise.all([
    treasury.getCapitalState(),
    supabase.from('loan_applications').select('id').eq('status','defaulted'),
    supabase.from('loan_applications').select('id').in('status',['active','overdue']),
  ]);

  const { data: total } = await supabase.from('loan_applications').select('id');
  const defaultRate = total?.length > 0 ? (defaults?.length / total.length) * 100 : 0;

  res.json({
    capitalState:  state,
    activeLoanCount: active?.length ?? 0,
    defaultCount:    defaults?.length ?? 0,
    defaultRate:     `${defaultRate.toFixed(2)}%`,
    riskTiers:       risk.RISK_TIERS,
  });
});
```

---

### 3B.5 Testing Checklist

```
? checkEligibility() blocks blacklisted users
? checkEligibility() blocks users with existing active loan
? checkEligibility() enforces tier max loan amount
? Restricted tier borrower gets higher interest (mult=1.25)
? Premium tier borrower gets lower interest (mult=0.85)
? recalcScore() correctly calculates: +50 per repaid, -200 per defaulted
? Score clamped between 0 and 1000
? SCORE_UPDATE job triggers recalcScore (not delta)
? GET /api/admin/risk-report returns valid data
? Default rate calculation handles zero total loans (no divide-by-zero)
```

---

### 3B.6 Operational Risks

```
Edge case 1: User applies, gets approved, then defaults — score drops, but
  the existing pending application is already in system. Score-gate only
  applies at application time. Admin must manually reject stale pendng apps.

Edge case 2: Two concurrent loan applications from same borrower. The
  single-active-loan check is a SELECT before INSERT — race condition possible.
  Mitigation: add unique partial index on loan_applications:
    CREATE UNIQUE INDEX idx_one_active_loan ON loan_applications(wallet_address)
    WHERE status IN ('pending','approved','active','overdue');

Edge case 3: recalcScore after default — runs async via queue. Between default
  event and score update, user might be able to apply. Mitigation: check
  defaulted_loans count directly in checkEligibility as fallback.
```

---

## PHASE 4A — COMMUNITY POOL FOUNDATION (DB + PoolService)

### Goal
Allow external lenders to deposit capital into community pools. Pool capital
must be completely isolated from treasury. Pool loans have higher limits and
higher interest; yield goes to LP holders.

### Key Business Rules
```
Treasury loans:  low limit, low interest, manual approval, profits = company
Pool loans:      high limit, high interest, semi-auto, profits shared with LPs
Pool utilization cap: 75% (25% always kept liquid for withdrawals)
Interest split:  80% to LPs, 15% protocol fee, 5% insurance reserve
```

---

### 4A.1 DB Migration

```sql
-- File: supabase/migrations/010_pools.sql
CREATE TABLE IF NOT EXISTS pools (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name             TEXT NOT NULL,
  wallet_address   TEXT NOT NULL UNIQUE,
  total_shares     NUMERIC(30,8) NOT NULL DEFAULT 0,
  nav_per_share    NUMERIC(20,8) NOT NULL DEFAULT 1.0,
  total_assets_micro BIGINT NOT NULL DEFAULT 0,
  max_utilization_bps INT NOT NULL DEFAULT 7500,   -- 75%
  lp_yield_bps     INT NOT NULL DEFAULT 1500,       -- 15% APY target
  protocol_fee_bps INT NOT NULL DEFAULT 500,        -- 5%
  insurance_bps    INT NOT NULL DEFAULT 500,        -- 5%
  status           TEXT NOT NULL DEFAULT 'active',
  created_at       TIMESTAMPTZ DEFAULT NOW(),
  updated_at       TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS pool_shares (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pool_id         UUID NOT NULL REFERENCES pools(id),
  wallet_address  TEXT NOT NULL,
  shares          NUMERIC(30,8) NOT NULL DEFAULT 0,
  nav_at_entry    NUMERIC(20,8) NOT NULL,
  created_at      TIMESTAMPTZ DEFAULT NOW(),
  updated_at      TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(pool_id, wallet_address)
);

CREATE TABLE IF NOT EXISTS pool_transactions (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pool_id        UUID NOT NULL REFERENCES pools(id),
  wallet_address TEXT NOT NULL,
  type           TEXT NOT NULL CHECK (type IN ('deposit','withdrawal','yield_credit')),
  amount_micro   BIGINT NOT NULL,
  shares_delta   NUMERIC(30,8) NOT NULL DEFAULT 0,
  nav_at_time    NUMERIC(20,8) NOT NULL,
  tx_id          TEXT UNIQUE,
  created_at     TIMESTAMPTZ DEFAULT NOW()
);

-- Add pool_id + pool_portion to loans
ALTER TABLE loan_applications
  ADD COLUMN IF NOT EXISTS pool_id          UUID REFERENCES pools(id),
  ADD COLUMN IF NOT EXISTS pool_portion     BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS treasury_portion BIGINT NOT NULL DEFAULT 0;
```

---

### 4A.2 PoolService (NEW: api/src/services/pool.js)

```javascript
'use strict';
const supabase = require('../supabase');
const ledger   = require('./ledger');

/**
 * Calculate current NAV per share for a pool.
 * NAV = Total Pool Assets / Total Shares Outstanding
 */
async function calcNAV(poolId) {
  const { data: pool } = await supabase
    .from('pools')
    .select('total_assets_micro, total_shares')
    .eq('id', poolId)
    .single();

  if (!pool || pool.total_shares <= 0) return 1.0; // Initial NAV
  return pool.total_assets_micro / pool.total_shares;
}

/**
 * Process LP deposit — mint shares at current NAV.
 * Called after on-chain txn is confirmed.
 */
async function processDeposit({ poolId, walletAddress, amountMicro, txId }) {
  const nav = await calcNAV(poolId);
  const sharesToMint = amountMicro / nav;

  // Atomic: update pool totals + upsert shares
  const { data: pool } = await supabase
    .from('pools')
    .select('total_assets_micro, total_shares')
    .eq('id', poolId)
    .single();

  const newAssets = (pool.total_assets_micro || 0) + amountMicro;
  const newShares = (Number(pool.total_shares) || 0) + sharesToMint;
  const newNAV    = newShares > 0 ? newAssets / newShares : 1.0;

  await supabase.from('pools').update({
    total_assets_micro: newAssets,
    total_shares:       newShares,
    nav_per_share:      newNAV,
    updated_at:         new Date().toISOString(),
  }).eq('id', poolId);

  await supabase.from('pool_shares').upsert({
    pool_id:        poolId,
    wallet_address: walletAddress,
    shares:         sharesToMint,  // Will be summed if existing
    nav_at_entry:   nav,
    updated_at:     new Date().toISOString(),
  }, {
    onConflict: 'pool_id,wallet_address',
    // Note: Supabase doesn't support increment on upsert directly
    // Use RPC or two queries for production
  });

  await supabase.from('pool_transactions').insert({
    pool_id: poolId, wallet_address: walletAddress, type: 'deposit',
    amount_micro: amountMicro, shares_delta: sharesToMint, nav_at_time: nav, tx_id: txId,
  });

  await ledger.record({
    entryType:     'POOL_DEPOSIT',
    debit:         'POOL_CASH',
    credit:        'POOL_DEPOSITS',
    amountMicro,
    referenceId:   txId,
    referenceType: 'deposit',
    memo:          `LP deposit to pool ${poolId}`,
    idempotencyKey: `pool:deposit:${txId}`,
  });

  return { sharesToMint, nav, newNAV };
}

/**
 * Process LP withdrawal — burn shares at current NAV.
 */
async function processWithdrawal({ poolId, walletAddress, amountMicro, txId }) {
  const nav = await calcNAV(poolId);
  const sharesToBurn = amountMicro / nav;

  // Validate pool has liquid cash
  const { data: pool } = await supabase
    .from('pools')
    .select('total_assets_micro, total_shares')
    .eq('id', poolId)
    .single();

  // Check liquidity (cash available after deployed loans)
  const { data: activePoolLoans } = await supabase
    .from('loan_applications')
    .select('amount_algo')
    .eq('pool_id', poolId)
    .in('status', ['active','approved']);

  const deployed = (activePoolLoans || []).reduce((s, l) => s + l.amount_algo, 0);
  const availableCash = Math.max(0, pool.total_assets_micro - deployed);

  if (amountMicro > availableCash) {
    throw new Error(`Insufficient pool liquidity: ${availableCash} available, ${amountMicro} requested`);
  }

  const newAssets = pool.total_assets_micro - amountMicro;
  const newShares = Math.max(0, Number(pool.total_shares) - sharesToBurn);
  const newNAV    = newShares > 0 ? newAssets / newShares : 1.0;

  await supabase.from('pools').update({
    total_assets_micro: newAssets,
    total_shares:       newShares,
    nav_per_share:      newNAV,
    updated_at:         new Date().toISOString(),
  }).eq('id', poolId);

  await supabase.from('pool_transactions').insert({
    pool_id: poolId, wallet_address: walletAddress, type: 'withdrawal',
    amount_micro: amountMicro, shares_delta: -sharesToBurn, nav_at_time: nav, tx_id: txId,
  });

  await ledger.record({
    entryType:      'POOL_WITHDRAWAL',
    debit:          'POOL_DEPOSITS',
    credit:         'POOL_CASH',
    amountMicro,
    referenceId:    txId,
    referenceType:  'withdrawal',
    idempotencyKey: `pool:withdraw:${txId}`,
  });

  return { sharesToBurn, nav, newNAV };
}

/** Get pool position for a wallet */
async function getPosition(poolId, walletAddress) {
  const [nav, sharesRes] = await Promise.all([
    calcNAV(poolId),
    supabase.from('pool_shares')
      .select('shares, nav_at_entry')
      .eq('pool_id', poolId)
      .eq('wallet_address', walletAddress)
      .single(),
  ]);
  if (!sharesRes.data) return { shares: 0, valueAlgo: 0, unrealizedGain: 0 };
  const shares       = Number(sharesRes.data.shares);
  const valueMicro   = shares * nav;
  const costMicro    = shares * Number(sharesRes.data.nav_at_entry);
  return { shares, valueMicro, costMicro, unrealizedGain: valueMicro - costMicro, nav };
}

module.exports = { processDeposit, processWithdrawal, calcNAV, getPosition };
```

---

### 4A.3 Testing Checklist

```
? processDeposit: correct shares minted at NAV=1.0 on first deposit
? processDeposit: NAV rises after interest accrual, new depositor gets fewer shares
? processWithdrawal: blocks withdrawal if pool_cash < requested amount
? processWithdrawal: shares burned correctly, pool totals updated
? Duplicate tx_id deposit: ledger idempotency_key prevents double-write
? getPosition: returns correct value when NAV has appreciated
? Pool and treasury loan totals never overlap (capital_source filter)
? pool_transactions log: all deposits/withdrawals recorded
? Ledger: POOL_CASH and POOL_DEPOSITS entries created correctly
```

---

## PHASE 4B — POOL LOANS + YIELD DISTRIBUTION + CAPITAL TAGGING

### Goal
Enable pool-funded loans with higher limits, route repayments back to the
correct capital source, and distribute yield to LP holders.

---

### 4B.1 Pool Loan Eligibility & Interest Scaling

Pool loans are a separate product from treasury loans:

```javascript
// In riskEngine.js — pool-specific tiers
const POOL_TIERS = {
  premium:    { minScore: 750, maxLoanMicro: 200_000_000, interestMult: 1.0 },
  standard:   { minScore: 600, maxLoanMicro:  80_000_000, interestMult: 1.2 },
  restricted: { minScore: 0,   maxLoanMicro:  20_000_000, interestMult: 1.5 },
};
// Pool loans are ~4-10x higher limits than treasury loans
// Pool loans have 20-50% higher interest than treasury baseline
```

---

### 4B.2 Capital Source Tagging on Approval

When admin approves a loan, the system must tag where capital comes from.
If pool has available liquidity and loan > treasury limit ? pool-funded.

```javascript
// In POST /admin/approve/:id — determine capital source:
const pool = require('../services/pool');
const treasury = require('../services/treasury');

const loanMicro = loan.amount_algo;
const treasuryCheck = await treasury.canAllocate(loanMicro);

let capitalSource = 'treasury';
let poolId        = null;

if (!treasuryCheck.allowed || loanMicro > TREASURY_MAX_LOAN_MICRO) {
  // Try pool allocation
  const { data: activePools } = await supabase
    .from('pools').select('id, total_assets_micro').eq('status','active').limit(1);
  const targetPool = activePools?.[0];

  if (targetPool) {
    capitalSource = 'pool';
    poolId = targetPool.id;
  } else {
    return res.status(422).json({ error: 'No capital available (treasury full, no active pools)' });
  }
}

// Update loan with capital source before disbursement
await supabase.from('loan_applications').update({
  status:           'approved',
  capital_source:   capitalSource,
  pool_id:          poolId,
  treasury_portion: capitalSource === 'treasury' ? loanMicro : 0,
  pool_portion:     capitalSource === 'pool'     ? loanMicro : 0,
}).eq('id', id);
```

---

### 4B.3 Yield Distribution on Repayment

When a pool loan is repaid, the interest must be split before writing to ledger:

```javascript
// In repayment.js — after confirming repayment of a pool loan:
async function distributePoolYield({ pool, interestMicro, poolId }) {
  // Split: 80% to NAV (LP holders via NAV increase), 15% protocol, 5% insurance
  const lpYield        = Math.floor(interestMicro * 0.80);
  const protocolFee    = Math.floor(interestMicro * 0.15);
  const insuranceCut   = interestMicro - lpYield - protocolFee;

  // Increase pool's total_assets by LP portion ? NAV rises automatically
  const { data: currentPool } = await supabase
    .from('pools').select('total_assets_micro, total_shares').eq('id', poolId).single();

  const newAssets = currentPool.total_assets_micro + lpYield;
  const newNAV    = Number(currentPool.total_shares) > 0
    ? newAssets / Number(currentPool.total_shares) : 1.0;

  await supabase.from('pools').update({
    total_assets_micro: newAssets,
    nav_per_share:      newNAV,
    updated_at:         new Date().toISOString(),
  }).eq('id', poolId);

  // Ledger: LP yield accrues to pool
  await ledger.record({
    entryType: 'POOL_YIELD', debit: 'POOL_CASH', credit: 'POOL_DEPOSITS',
    amountMicro: lpYield, referenceType: 'repayment',
    memo: `Pool ${poolId} yield from repayment`,
    idempotencyKey: `yield:${repaymentId}`,
  });

  // Protocol fee ? fee wallet ledger
  await ledger.record({
    entryType: 'POOL_PROTOCOL_FEE', debit: 'POOL_CASH', credit: 'FEE_INCOME',
    amountMicro: protocolFee, referenceType: 'repayment',
    idempotencyKey: `fee:${repaymentId}`,
  });

  return { lpYield, protocolFee, insuranceCut, newNAV };
}
```

---

### 4B.4 Pool Stats API

```javascript
// GET /api/pool/community-stats/:poolId (public)
router.get('/community-stats/:poolId', async (req, res) => {
  const { poolId } = req.params;
  const poolSvc = require('../services/pool');

  const { data: pool } = await supabase
    .from('pools').select('*').eq('id', poolId).single();
  if (!pool) return res.status(404).json({ error: 'Pool not found' });

  const { data: activeLoans } = await supabase
    .from('loan_applications').select('amount_algo')
    .eq('pool_id', poolId).in('status',['active','approved']);

  const deployed     = (activeLoans || []).reduce((s,l) => s + l.amount_algo, 0);
  const availCash    = Math.max(0, pool.total_assets_micro - deployed);
  const utilBps      = pool.total_assets_micro > 0
    ? Math.floor(deployed / pool.total_assets_micro * 10000) : 0;

  res.json({
    poolId:         pool.id,
    name:           pool.name,
    navPerShare:    pool.nav_per_share,
    totalShares:    pool.total_shares,
    totalAssets:    pool.total_assets_micro,
    deployedCapital:deployed,
    availableCash:  availCash,
    utilizationBps: utilBps,
    maxUtilBps:     pool.max_utilization_bps,
  });
});
```

---

### 4B.5 Testing Checklist

```
? Pool loan approval: capital_source='pool', pool_id set correctly
? Treasury loan approval: capital_source='treasury', pool_id=null
? Pool repayment: interest split 80/15/5 correctly
? Pool NAV rises after repayment yield distribution
? New LP depositor after yield accrual gets fewer shares (correct NAV pricing)
? Pool withdrawal blocked when all capital deployed in loans
? Pool stats API returns correct utilization %
? Capital source filter: treasury deployed ? pool deployed (no overlap)
? Ledger: all pool events (deposit/yield/withdrawal) create correct entries
? Hybrid loan (future): treasury_portion + pool_portion = total amount
```

---

### 4B.6 Operational Risks

```
Risk 1: NAV manipulation. If pool assets are updated outside PoolService
  (e.g., direct Supabase edit), NAV drifts. Mitigation: Row Level Security
  on pools table — only service role can update.

Risk 2: Pool underrun. All capital deployed ? withdrawal blocked. Borrowers
  may hold loans longer than tenor. Mitigation: max_utilization_bps cap (75%)
  ensures 25% always liquid.

Risk 3: Double yield distribution. If repayment job retries, yield runs twice.
  Mitigation: idempotency_key on ledger_entries prevents double-write.

Risk 4: Oracle pays from wrong wallet. Pool loans should be funded from pool
  wallet, not oracle/treasury. Mitigation: disbursement job reads
  loan.capital_source and selects signing wallet accordingly.
```

---

## PHASE 5A — EVENT-DRIVEN ARCHITECTURE + DYNAMIC INTEREST RATES

### Goal
All financial events emit structured messages. Interest rates respond
automatically to utilization. System becomes increasingly self-regulating.

---

### 5A.1 Financial Event Schema

Every event follows this contract (add to api/src/events/schema.js):

```javascript
/**
 * Financial Event Schema v1.0
 * All events stored in Redis Streams + written to event_log table.
 */
const EVENT_TYPES = {
  // Loan lifecycle
  LOAN_APPLIED:    'loan.applied',
  LOAN_APPROVED:   'loan.approved',
  LOAN_REJECTED:   'loan.rejected',
  LOAN_DISBURSED:  'loan.disbursed',
  LOAN_REPAID:     'loan.repaid',
  LOAN_OVERDUE:    'loan.overdue',
  LOAN_DEFAULTED:  'loan.defaulted',

  // Pool events
  POOL_DEPOSIT:    'pool.deposit',
  POOL_WITHDRAWAL: 'pool.withdrawal',
  POOL_YIELD:      'pool.yield_distributed',

  // Treasury events
  TREASURY_TOPUP:  'treasury.oracle_topup',
  TREASURY_ALERT:  'treasury.low_balance',

  // Risk events
  SCORE_UPDATED:   'risk.score_updated',
  TIER_CHANGED:    'risk.tier_changed',
  RATE_ADJUSTED:   'risk.rate_adjusted',
};

function buildEvent(type, payload, metadata = {}) {
  return {
    eventId:   crypto.randomUUID(),
    type,
    version:   '1.0',
    timestamp: new Date().toISOString(),
    payload,
    ...metadata,
  };
}

module.exports = { EVENT_TYPES, buildEvent };
```

---

### 5A.2 Event Bus (api/src/services/eventBus.js)

```javascript
'use strict';
const { Queue } = require('bullmq');
const supabase   = require('../supabase');

const eventQueue = new Queue('financial-events', {
  connection: { host: process.env.REDIS_HOST || 'redis', port: 6379 },
});

/**
 * Emit a financial event:
 * 1. Write to event_log table (persistent, queryable)
 * 2. Enqueue in BullMQ for async processing
 */
async function emit(event) {
  // Persist first — if queue enqueue fails, event is still recorded
  await supabase.from('event_log').insert({
    event_id:  event.eventId,
    type:      event.type,
    payload:   event.payload,
    created_at: event.timestamp,
  }).catch(err => console.error('[EventBus] Persist failed:', err.message));

  // Enqueue for processing
  await eventQueue.add(event.type, event, {
    attempts:  3,
    backoff:   { type: 'exponential', delay: 2000 },
    removeOnComplete: 500,
  }).catch(err => console.error('[EventBus] Enqueue failed:', err.message));
}

module.exports = { emit, eventQueue };
```

**DB Migration for event_log:**
```sql
CREATE TABLE IF NOT EXISTS event_log (
  event_id   TEXT PRIMARY KEY,
  type       TEXT NOT NULL,
  payload    JSONB,
  processed  BOOLEAN DEFAULT FALSE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX idx_event_type ON event_log(type);
CREATE INDEX idx_event_time ON event_log(created_at DESC);
```

---

### 5A.3 Dynamic Interest Rate Engine

Interest rates adjust automatically based on treasury utilization.
Based on Compound's kinked rate model (proven in production DeFi):

```javascript
// NEW: api/src/services/rateEngine.js
'use strict';
const treasury = require('./treasury');

const MODEL = {
  OPTIMAL_UTIL_BPS: 8000,  // 80% — target utilization
  BASE_RATE_BPS:     300,  // 3% APR floor
  SLOPE1_BPS:        700,  // +7% from 0% to optimal util
  SLOPE2_BPS:       5000,  // +50% from optimal to 100% (steep disincentive)
};

/**
 * Returns dynamic interest rate in BPS for a given tenure.
 * Rate rises steeply above 80% utilization to:
 *   1. Attract more LP deposits
 *   2. Deter new borrowing when capital is scarce
 */
async function getDynamicRateBps(tenureDays) {
  const utilBps = await treasury.getUtilizationBps();

  let rateBps;
  if (utilBps <= MODEL.OPTIMAL_UTIL_BPS) {
    rateBps = MODEL.BASE_RATE_BPS
      + Math.floor((utilBps / MODEL.OPTIMAL_UTIL_BPS) * MODEL.SLOPE1_BPS);
  } else {
    const excessBps = utilBps - MODEL.OPTIMAL_UTIL_BPS;
    const excessRange = 10000 - MODEL.OPTIMAL_UTIL_BPS;
    rateBps = MODEL.BASE_RATE_BPS + MODEL.SLOPE1_BPS
      + Math.floor((excessBps / excessRange) * MODEL.SLOPE2_BPS);
  }

  // Tenure multiplier: shorter tenors = lower rate (less duration risk)
  const tenureMult = tenureDays <= 15 ? 0.85 : tenureDays <= 30 ? 1.0 : tenureDays <= 60 ? 1.15 : 1.3;
  return Math.round(rateBps * tenureMult);
}

/** Get rate model snapshot for display */
async function getRateSnapshot() {
  const utilBps  = await treasury.getUtilizationBps();
  const rates    = {};
  for (const days of [7, 15, 30, 60, 90]) {
    rates[`${days}d`] = await getDynamicRateBps(days);
  }
  return { utilizationBps: utilBps, rates, model: MODEL };
}

module.exports = { getDynamicRateBps, getRateSnapshot };
```

---

### 5A.4 Integrate Dynamic Rates into Loan Application

In POST `/api/loans/apply`, replace static TENURE_RATES lookup:

```javascript
const rateEngine = require('../services/rateEngine');
const { EVENT_TYPES, buildEvent } = require('../events/schema');
const eventBus = require('../services/eventBus');

// Replace static rate with dynamic:
const interestBps = await rateEngine.getDynamicRateBps(tenureDays);
// Apply risk tier multiplier on top
const adjustedBps = risk.adjustInterestForTier(interestBps, eligibility.tier);

// Insert loan application with adjustedBps...

// Emit event
await eventBus.emit(buildEvent(EVENT_TYPES.LOAN_APPLIED, {
  loanId, walletAddress: address, amountMicro, tenureDays, interestBps: adjustedBps,
}));
```

---

### 5A.5 Public Rate API

```javascript
// GET /api/pool/rates (public — no auth required)
router.get('/rates', async (req, res) => {
  try {
    const rateEngine = require('../services/rateEngine');
    const snapshot = await rateEngine.getRateSnapshot();
    res.json(snapshot);
  } catch {
    res.status(500).json({ error: 'Rate engine unavailable' });
  }
});
```

---

### 5A.6 Testing Checklist

```
? getDynamicRateBps() at 0% utilization returns BASE_RATE_BPS + 0
? getDynamicRateBps() at 80% utilization returns BASE_RATE_BPS + SLOPE1_BPS
? getDynamicRateBps() at 100% utilization returns maximum rate
? Tenure multiplier: 7d rate < 30d rate < 90d rate
? Event emitted on loan.applied, loan.approved, loan.disbursed, loan.repaid
? event_log persisted before queue enqueue (test queue failure scenario)
? Duplicate eventId: idempotent (event_id is PRIMARY KEY)
? GET /api/pool/rates returns snapshot at current utilization
? Dynamic rate rises when test loans push utilization above 80%
```

---

## PHASE 5B — AUTOMATED UNDERWRITING + MONITORING + ROLLOUT

### Goal
Route low-risk, small loans through automated approval. Add observability.
Finalize rollout order and operational playbook.

---

### 5B.1 Automated Underwriting Engine

```javascript
// NEW: api/src/services/autoUnderwriter.js
'use strict';
const riskEngine = require('./riskEngine');
const treasury   = require('./treasury');

// Loans meeting ALL criteria are auto-approved
const AUTO_APPROVE_RULES = {
  minScore:         750,
  maxLoanMicro:  5_000_000,  // 5 ALGO max for auto
  maxTenureDays:        30,
  maxUtilBps:         7500,  // Only auto-approve when treasury < 75% utilized
  kycTierRequired:       1,  // KYC tier 1 minimum
};

/**
 * Returns true if the loan can be auto-approved without admin review.
 * Conservative rules: when in doubt, route to human admin.
 */
async function canAutoApprove(loan, user, riskMetrics) {
  const reasons = [];

  if ((riskMetrics?.credit_score ?? 0) < AUTO_APPROVE_RULES.minScore)
    reasons.push(`Score ${riskMetrics?.credit_score} < ${AUTO_APPROVE_RULES.minScore}`);

  if (loan.amount_algo > AUTO_APPROVE_RULES.maxLoanMicro)
    reasons.push(`Amount ${loan.amount_algo} > ${AUTO_APPROVE_RULES.maxLoanMicro}`);

  if (loan.tenure_days > AUTO_APPROVE_RULES.maxTenureDays)
    reasons.push(`Tenure ${loan.tenure_days} > ${AUTO_APPROVE_RULES.maxTenureDays}`);

  if ((user.kyc_tier ?? 0) < AUTO_APPROVE_RULES.kycTierRequired)
    reasons.push(`KYC tier ${user.kyc_tier} < ${AUTO_APPROVE_RULES.kycTierRequired}`);

  const utilBps = await treasury.getUtilizationBps();
  if (utilBps > AUTO_APPROVE_RULES.maxUtilBps)
    reasons.push(`Treasury util ${utilBps}bps > ${AUTO_APPROVE_RULES.maxUtilBps}bps`);

  return { autoApprove: reasons.length === 0, reasons };
}

module.exports = { canAutoApprove, AUTO_APPROVE_RULES };
```

---

### 5B.2 Auto-Approval Job (jobs.js)

```javascript
// Cron: scan pending loans every 15 minutes
await queue.add('AUTO_UNDERWRITE', {}, {
  repeat: { every: 15 * 60 * 1000 },
  jobId: 'auto-underwrite',
});

case 'AUTO_UNDERWRITE':
  const autoUW = require('../../api/src/services/autoUnderwriter');
  const supabaseJ = require('../../api/src/supabase');

  const { data: pendingLoans } = await supabaseJ
    .from('loan_applications')
    .select('*, users!inner(*), risk_metrics(*)')
    .eq('status', 'pending')
    .eq('capital_source', 'treasury')
    .order('created_at', { ascending: true })
    .limit(20);

  for (const loan of (pendingLoans || [])) {
    const check = await autoUW.canAutoApprove(loan, loan.users, loan.risk_metrics);
    if (check.autoApprove) {
      await supabaseJ.from('loan_applications')
        .update({ status: 'approved', capital_source: 'treasury',
                  treasury_portion: loan.amount_algo })
        .eq('id', loan.id).eq('status', 'pending');
      // Enqueue disbursement
      await getOracleQueue().add('LOAN_DISBURSEMENT', {
        loanId: loan.id, walletAddress: loan.wallet_address,
        amountMicroAlgo: loan.amount_algo,
      }, { attempts: 3, backoff: { type: 'exponential', delay: 5000 } });
      console.log(`[AutoUW] Auto-approved loan ${loan.id}`);
    }
  }
  break;
```

---

### 5B.3 Monitoring Stack

**Structured logging (add to server.js):**
```javascript
// Replace console.log with pino
const pino = require('pino');
const logger = pino({ level: process.env.LOG_LEVEL || 'info' });
// Use logger.info(), logger.error() throughout services
```

**Health metrics endpoint (add to server.js):**
```javascript
// GET /api/health/detailed (admin only in production)
app.get('/api/health/detailed', async (req, res) => {
  const [treasury, pool, queueCounts] = await Promise.all([
    require('./services/treasury').getCapitalState().catch(() => null),
    supabase.from('pools').select('id,name,nav_per_share,total_assets_micro').catch(() => null),
    oracleQueue.getJobCounts().catch(() => null),
  ]);
  res.json({
    status: 'ok', timestamp: new Date().toISOString(),
    treasury, pools: pool?.data, queueCounts,
    version: process.env.npm_package_version || '1.0.0',
  });
});
```

---

### 5B.4 Complete Rollout Order

```
STEP 1 — DB migrations (run on test Supabase project first)
  001b_loan_columns ? 002_repayments ? 003_ledger ? 004_treasury
  ? 005_audit_log ? 008_wallet_registry ? 009_risk_columns
  ? 010_pools ? event_log

STEP 2 — Deploy Phase 1 services (ledger, audit, reconciliation)
  Verify: ledger writes on existing loan actions (no production breakage)
  Rollback: comment out ledger.write() calls if issues

STEP 3 — Deploy Phase 2 services (wallet, treasury)
  Verify: treasury snapshot API returns correct state
  Verify: oracle balance check job runs
  Rollback: WalletService falls back to raw algosdk if removed

STEP 4 — Deploy Phase 3 (repayment service, risk engine)
  Verify: existing repayment flow uses RepaymentService
  Verify: eligibility checks block ineligible borrowers
  Rollback: remove eligibility check in loan apply handler

STEP 5 — Deploy Phase 4 (pool service, pool APIs)
  Verify: pool deposit ? NAV calculated ? shares minted
  Verify: pool withdrawal blocked when capital deployed
  NOTE: No existing functionality affected (additive only)

STEP 6 — Deploy Phase 5 (event bus, dynamic rates, auto-underwriting)
  Deploy with AUTO_UNDERWRITE disabled (env flag: AUTO_UNDERWRITE=false)
  Enable auto-underwriting only after 2 weeks of clean Phase 4 data
  Rollback: set AUTO_UNDERWRITE=false, remove rate engine from apply route
```

---

### 5B.5 Environment Variables — Complete List

```bash
# Phase 1 (existing)
SUPABASE_URL=...
SUPABASE_SERVICE_KEY=...
SUPABASE_ANON_KEY=...
SESSION_SECRET=...
ORACLE_MNEMONIC=...
PLATFORM_WALLET=...
REDIS_URL=...
MOCK_KYC=true

# Phase 2 (new)
FEE_WALLET=<address>
INSURANCE_WALLET=<address>
TREASURY_WALLET=<address>
ORACLE_MAX_BALANCE=500000000
ORACLE_MAX_SINGLE_TXN=50000000
ORACLE_TOPUP_THRESHOLD=100000000
ORACLE_TOPUP_TARGET=300000000

# Phase 3 (new)
DEFAULT_GRACE_DAYS=7
TREASURY_MAX_LOAN_MICRO=10000000
LATE_FEE_FLAT_MICRO=100000
DAILY_PENALTY_MICRO=10000

# Phase 5 (new)
AUTO_UNDERWRITE=false
LOG_LEVEL=info
RATE_ENGINE_OPTIMAL_UTIL_BPS=8000
```

---

### 5B.6 Final Operational Risk Summary

| Risk | Mitigation |
|------|-----------|
| Double disbursement | `disbursement_tx_id` UNIQUE + oracle idempotency guard |
| Ledger drift vs chain | Nightly reconciliation + audit alert |
| Oracle key compromise | Cap at 500 ALGO, separate from treasury |
| Pool underrun | 75% max utilization enforced before approval |
| Auto-approve abuse | Score 750+, KYC tier 1+, amount < 5 ALGO, util < 75% |
| DB + chain desync | Ledger written even if chain write fails; reconciliation catches |
| Race condition (2 loans) | Partial index on active loan status per wallet |
| Yield double-distribution | Ledger idempotency_key on yield entry |
| Score stale on default | Direct DB fallback check in eligibility (not just cached score) |

---

*IMPLEMENTATION_PLAN.md — Phase 1 through 5 complete.*
*Each phase is independently deployable. Each service is independently testable.*
*No phase requires the next phase to function.*
