'use strict';
/**
 * RepaymentService — canonical repayment recording with fee splitting.
 *
 * Responsibilities:
 *   1. Calculate exact breakdown: principal / interest / late_fee
 *   2. Insert row into `repayments` table (idempotent via tx_id UNIQUE)
 *   3. Update loan balance + status (active → repaid, or partial stays active)
 *   4. Write double-entry ledger entries
 *
 * Late fee structure:
 *   - Flat fee: 0.1 ALGO on first overdue day
 *   - Daily penalty: 0.01 ALGO per additional overdue day
 *
 * This service is the single source of truth for repayment recording.
 * loans.js /repay/:id/submit delegates to here.
 *
 * Folks Finance Integration (added):
 *   Integration 2 — xALGO Reserves: after each repayment, enqueue
 *   CONVERT_TO_XALGO background jobs for the 15% insurance and 5% treasury
 *   interest splits so they earn Algorand consensus staking yield.
 */

const supabase = require('../supabase');
const ledger   = require('./ledger');
const poolSvc  = require('./pool');
// FIX 6: Event emission for LOAN_REPAID
const eventBus = require('./eventBus');
const { EVENT_TYPES, buildEvent } = require('../events/schema');

// ── Oracle queue reference (for xALGO conversion jobs) ──────────────────────
const { Queue }   = require('bullmq');
const Redis       = require('ioredis');
const _redis      = new Redis(process.env.REDIS_URL || 'redis://localhost:6379', {
  maxRetriesPerRequest: null,
  lazyConnect: true,
});
const oracleQueue = new Queue('oracle_tasks', { connection: _redis });

// Insurance and treasury split BPS (must sum to 20% — the non-LP portion)
const INSURANCE_BPS = 1500; // 15% of interest
const TREASURY_BPS  =  500; //  5% of interest

const LATE_FEE_FLAT_MICRO  = 100_000; // 0.1 ALGO
const DAILY_PENALTY_MICRO  =  10_000; // 0.01 ALGO per overdue day
const DUST_TOLERANCE       =   1_000; // 0.001 ALGO — ignore sub-dust differences

/**
 * Calculate total owed: principal + prorated interest + optional late fee.
 * @param {number} principalMicro
 * @param {number} interestBps   - annual interest in basis points
 * @param {number} tenureDays    - loan term in days
 * @param {number} overdueDays   - days past due date (0 if not overdue)
 */
function calcOwed(principalMicro, interestBps, tenureDays, overdueDays = 0) {
  const annualRate    = interestBps / 10_000;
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
 * Record a confirmed on-chain repayment and update loan state.
 * Idempotent: duplicate tx_id returns { duplicate: true } without error.
 *
 * @param {object} opts
 * @param {string}  opts.loanId
 * @param {string}  opts.walletAddress
 * @param {number}  opts.amountMicro    - actual amount received (from tx)
 * @param {string}  opts.txId
 * @param {number}  [opts.confirmedRound]
 * @returns {{ repayment, isFullyRepaid, breakdown, duplicate? }}
 */
async function recordRepayment({ loanId, walletAddress, amountMicro, txId, confirmedRound }) {
  // Fetch loan state
  const { data: loan, error: loanErr } = await supabase
    .from('loan_applications')
    .select('amount_algo, interest_bps, tenure_days, amount_repaid, status, overdue_since, due_date, capital_source, pool_id')
    .eq('id', loanId)
    .single();

  if (loanErr || !loan) throw new Error(`[Repayment] Loan ${loanId} not found`);

  if (!['active', 'overdue'].includes(loan.status)) {
    throw new Error(`[Repayment] Loan ${loanId} not in repayable state: ${loan.status}`);
  }

  // Calculate overdue days
  const overdueDays = loan.overdue_since
    ? Math.ceil((Date.now() - new Date(loan.overdue_since).getTime()) / 86_400_000)
    : 0;

  const breakdown      = calcOwed(loan.amount_algo, loan.interest_bps, loan.tenure_days, overdueDays);
  const newAmountRepaid = (loan.amount_repaid || 0) + amountMicro;
  const isFullyRepaid   = newAmountRepaid >= breakdown.total - DUST_TOLERANCE;

  const repayType = !isFullyRepaid       ? 'partial'
    : overdueDays > 0                    ? 'late'
    : 'full';

  // Calculate split: interest and late fee come off the top, rest is principal
  const interestPaid   = Math.min(amountMicro, breakdown.interest);
  const lateFeeApplied = Math.min(Math.max(0, amountMicro - interestPaid), breakdown.lateFee);
  const principalPaid  = Math.max(0, amountMicro - interestPaid - lateFeeApplied);

  // ── Insert repayment row (idempotent via tx_id UNIQUE) ───────────────────
  const { data: repRow, error: insErr } = await supabase
    .from('repayments')
    .insert({
      loan_id:         loanId,
      wallet_address:  walletAddress,
      amount_micro:    amountMicro,
      principal_micro: principalPaid,
      interest_micro:  interestPaid,
      late_fee_micro:  lateFeeApplied,
      tx_id:           txId,
      confirmed_round: confirmedRound ?? null,
      type:            repayType,
    })
    .select()
    .single();

  if (insErr) {
    if (insErr.code === '23505') {
      console.log(`[Repayment] Duplicate tx_id ${txId} — already recorded`);
      return { duplicate: true };
    }
    throw insErr;
  }

  // ── Update loan state ────────────────────────────────────────────────────
  const loanUpdate = { amount_repaid: newAmountRepaid };
  if (isFullyRepaid) loanUpdate.status = 'repaid';

  await supabase.from('loan_applications')
    .update(loanUpdate)
    .eq('id', loanId);

  // ── Write ledger entries (non-blocking) ──────────────────────────────────
  ledger.repaymentReceived(repRow.id, loanId, principalPaid, interestPaid)
    .catch(err => console.error('[Repayment] Ledger write failed:', err.message));

  // ── Phase 4B: Pool yield distribution + capital return (non-blocking) ──────
  if (loan.capital_source === 'pool' && loan.pool_id && interestPaid > 0) {
    poolSvc.distributePoolYield({
      poolId:        loan.pool_id,
      interestMicro: interestPaid,
      repaymentId:   repRow.id,
    }).catch(err => console.error('[Repayment] Pool yield distribution failed:', err.message));
  }

  // FIX 3: Return principal to pool liquid_cash on any pool loan repayment
  if (loan.capital_source === 'pool' && loan.pool_id && principalPaid > 0) {
    poolSvc.returnCapital(loan.pool_id, principalPaid)
      .catch(err => console.error('[Repayment] Pool capital return failed:', err.message));
  }

  console.log(
    `[Repayment] Recorded: loan=${loanId} amount=${amountMicro}µ ` +
    `type=${repayType} fullyRepaid=${isFullyRepaid}`
  );

  // FIX 6: Emit LOAN_REPAID event (non-blocking — never blocks financial operation)
  eventBus.emit(buildEvent(EVENT_TYPES.LOAN_REPAID, {
    loanId,
    walletAddress,
    amountMicro,
    principalPaid,
    interestPaid,
    lateFeeApplied,
    isFullyRepaid,
    repayType,
    capitalSource: loan.capital_source,
    poolId:        loan.pool_id ?? null,
    txId:          repRow.tx_id,
    timestamp:     new Date().toISOString(),
  })).catch(err => console.error('[Repayment] LOAN_REPAID event emit failed:', err.message));

  // ── Integration 2: Queue xALGO conversion for insurance + treasury splits ──
  // Only convert interest income — principal is returned to the pool/treasury as ALGO.
  // Only queue if ORACLE_ADDRESS is configured (no-op in dev without config).
  if (interestPaid > 0 && process.env.ORACLE_ADDRESS) {
    const insuranceWallet = process.env.INSURANCE_WALLET || process.env.ORACLE_ADDRESS;
    const treasuryWallet  = process.env.TREASURY_WALLET  || process.env.ORACLE_ADDRESS;

    // 15% of interest → insurance reserve (staked as xALGO)
    const insuranceAlloc = Math.floor((interestPaid * INSURANCE_BPS) / 10000);
    // 5% of interest → treasury reserve (staked as xALGO)
    const treasuryAlloc  = Math.floor((interestPaid * TREASURY_BPS)  / 10000);

    if (insuranceAlloc > 0) {
      oracleQueue.add('CONVERT_TO_XALGO', {
        wallet:  insuranceWallet,
        amount:  insuranceAlloc,
        purpose: 'insurance',
        loanId,
        repaymentId: repRow.id,
        idempotencyKey: `xalgo:insurance:${repRow.id}`,
      }, {
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
        jobId: `xalgo:insurance:${repRow.id}`,
      }).catch(err => console.error('[Repayment] CONVERT_TO_XALGO (insurance) enqueue failed:', err.message));
    }

    if (treasuryAlloc > 0) {
      oracleQueue.add('CONVERT_TO_XALGO', {
        wallet:  treasuryWallet,
        amount:  treasuryAlloc,
        purpose: 'treasury',
        loanId,
        repaymentId: repRow.id,
        idempotencyKey: `xalgo:treasury:${repRow.id}`,
      }, {
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
        jobId: `xalgo:treasury:${repRow.id}`,
      }).catch(err => console.error('[Repayment] CONVERT_TO_XALGO (treasury) enqueue failed:', err.message));
    }
  }

  return { repayment: repRow, isFullyRepaid, breakdown };
}

module.exports = { recordRepayment, calcOwed, LATE_FEE_FLAT_MICRO, DAILY_PENALTY_MICRO, DUST_TOLERANCE };
