'use strict';
/**
 * LedgerService — double-entry accounting for every financial event.
 *
 * Rules (enforced at runtime):
 *   - debit_account must differ from credit_account
 *   - amount_micro must be > 0
 *   - reference_id should always be provided (ties entry to a business object)
 *   - idempotency_key prevents duplicate entries on job retry
 *
 * Chart of accounts used here:
 *   ASSETS:      TREASURY, LOANS_RECEIVABLE, INSURANCE_FUND, FEE_WALLET, POOL_CASH
 *   LIABILITIES: POOL_DEPOSITS
 *   REVENUE:     INTEREST_INCOME, FEE_INCOME
 *   EXPENSES:    LOAN_LOSSES, INSURANCE_PAYOUT
 */

const supabase = require('../supabase');

const ACCOUNTS = {
  TREASURY:           'TREASURY',
  LOANS_RECEIVABLE:   'LOANS_RECEIVABLE',
  INTEREST_INCOME:    'INTEREST_INCOME',
  LOAN_LOSSES:        'LOAN_LOSSES',
  FEE_INCOME:         'FEE_INCOME',
  INSURANCE_FUND:     'INSURANCE_FUND',
  POOL_CASH:          'POOL_CASH',
  POOL_DEPOSITS:      'POOL_DEPOSITS',
  FEE_WALLET:         'FEE_WALLET',
  TX_FEE_EXPENSE:     'TX_FEE_EXPENSE',  // FIX 8: Algorand network fee expense account
};

/**
 * Core journal write. All other functions call this.
 * Silently skips on duplicate idempotency_key (code 23505).
 */
async function record({ entryType, debit, credit, amountMicro, referenceId, referenceType, memo, idempotencyKey }) {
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
    reference_id:    referenceId  ?? null,
    reference_type:  referenceType ?? null,
    memo:            memo          ?? null,
    idempotency_key: idempotencyKey ?? null,
  });

  if (error) {
    if (error.code === '23505') {
      // Duplicate idempotency_key — this is expected on job retry, safe to skip
      console.log(`[Ledger] Duplicate entry skipped (idempotent): ${idempotencyKey}`);
      return;
    }
    console.error('[Ledger] Failed to write entry:', error.message);
    throw error;
  }
}

// ── Business-level helpers ────────────────────────────────────────────────────

/**
 * Called by oracle-worker after successful loan disbursement.
 *   DEBIT  LOANS_RECEIVABLE  — we are now owed this money
 *   CREDIT TREASURY          — cash left our platform wallet
 */
async function loanDisbursed(loanId, amountMicro) {
  await record({
    entryType:      'LOAN_DISBURSEMENT',
    debit:          ACCOUNTS.LOANS_RECEIVABLE,
    credit:         ACCOUNTS.TREASURY,
    amountMicro,
    referenceId:    loanId,
    referenceType:  'loan',
    memo:           `Loan ${loanId} disbursed to borrower`,
    idempotencyKey: `disburse:${loanId}`,
  });
}

/**
 * Called after repayment is confirmed on-chain.
 * Splits into two entries for clean P&L visibility.
 *   DEBIT  TREASURY          — cash back into platform wallet
 *   CREDIT LOANS_RECEIVABLE  — principal receivable cleared
 *   CREDIT INTEREST_INCOME   — revenue recognized
 */
async function repaymentReceived(repaymentId, loanId, principalMicro, interestMicro) {
  if (principalMicro > 0) {
    await record({
      entryType:      'REPAYMENT_PRINCIPAL',
      debit:          ACCOUNTS.TREASURY,
      credit:         ACCOUNTS.LOANS_RECEIVABLE,
      amountMicro:    principalMicro,
      referenceId:    repaymentId,
      referenceType:  'repayment',
      memo:           `Loan ${loanId} — principal repaid`,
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
      memo:           `Loan ${loanId} — interest collected`,
      idempotencyKey: `repay:${repaymentId}:interest`,
    });
  }
}

/**
 * Called when a loan is confirmed defaulted.
 *   DEBIT  LOAN_LOSSES       — bad debt expense
 *   CREDIT LOANS_RECEIVABLE  — receivable written off
 */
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

/**
 * FIX 8: Called after every oracle wallet transaction submission.
 * Algorand deducts a minimum fee (~1000 µALGO) from the oracle wallet on every txn.
 * Without this, reconciliation drifts by ~1000 µALGO per transaction indefinitely.
 *
 *   DEBIT  TX_FEE_EXPENSE  — network fee is an operating expense
 *   CREDIT TREASURY        — fee exits the treasury wallet balance
 *
 * @param {string}  txId          - Algorand transaction ID
 * @param {number}  feeMicro      - actual fee deducted (from algod suggestedParams.fee)
 * @param {string}  [description] - human context (e.g. 'loan disbursement')
 */
async function txFeePaid(txId, feeMicro, description = '') {
  if (!feeMicro || feeMicro <= 0) return; // 0-fee txns (unlikely but safe)
  await record({
    entryType:      'TX_FEE_EXPENSE',
    debit:          ACCOUNTS.TX_FEE_EXPENSE,
    credit:         ACCOUNTS.TREASURY,
    amountMicro:    feeMicro,
    referenceId:    txId,
    referenceType:  'algorand_txn',
    memo:           `Algorand network fee${description ? ': ' + description : ''}`,
    idempotencyKey: `txfee:${txId}`,
  }).catch(err => {
    // Non-fatal — a missing fee entry causes reconciliation noise, not money loss.
    // Log for manual reconciliation review.
    console.error(`[Ledger] TX fee entry failed for ${txId}:`, err.message);
  });
}

module.exports = { record, loanDisbursed, repaymentReceived, loanDefaulted, txFeePaid, ACCOUNTS };
