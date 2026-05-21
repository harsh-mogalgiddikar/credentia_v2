/**
 * recover_repayment.js
 * ---------------------
 * Manually records a confirmed on-chain repayment that was lost due to
 * the algosdk v3 `txn.payment.amount` bug (was reading undefined from txn.amount).
 *
 * The ALGO was deducted on-chain and is confirmed. This script syncs the DB.
 * Run once: node recover_repayment.js
 */

require('dotenv').config({ path: './backend/backend/.env' });
const { createClient } = require('@supabase/supabase-js');

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

// ── Data from on-chain tx + backend error log ─────────────────────────────────
const LOAN_ID        = '8231d72a-3db1-44a6-bcbd-27e4c65569f1';
const WALLET_ADDRESS = 'KVKLZCZCB33QF2LGWK3D6HTTDEQDF4RZ5LF7G32LDG4OX3DO64M7WUDPJI';
const TX_ID          = 'Y6THITKQOWGTQATZ5II6FTM3OID3FSJVZOPBW2JFCYTU4JYUW4TA';
const AMOUNT_MICRO   = 5_041_096;   // exact on-chain amount
const CONFIRMED_ROUND = 63471300;

// ── Interest split helpers ────────────────────────────────────────────────────
function calcOwed(principalMicro, interestBps, tenureDays, overdueDays = 0) {
  const annualRate    = interestBps / 10_000;
  const proratedRate  = annualRate * (tenureDays / 365);
  const interestMicro = Math.ceil(principalMicro * proratedRate);
  const LATE_FEE_FLAT = 100_000;
  const DAILY_PENALTY =  10_000;
  const lateFee = overdueDays > 0
    ? LATE_FEE_FLAT + (overdueDays * DAILY_PENALTY)
    : 0;
  return { principal: principalMicro, interest: interestMicro, lateFee,
           total: principalMicro + interestMicro + lateFee };
}

async function main() {
  console.log('=== Repayment Recovery Script ===\n');

  // 1. Fetch loan
  const { data: loan, error: loanErr } = await supabase
    .from('loan_applications')
    .select('amount_algo, interest_bps, tenure_days, amount_repaid, status, overdue_since')
    .eq('id', LOAN_ID)
    .single();

  if (loanErr || !loan) {
    console.error('❌ Loan not found:', loanErr?.message);
    process.exit(1);
  }

  console.log('Loan:', {
    id: LOAN_ID,
    status: loan.status,
    amount_algo: loan.amount_algo,
    interest_bps: loan.interest_bps,
    tenure_days: loan.tenure_days,
  });

  if (loan.status === 'repaid') {
    console.log('✅ Loan is already marked as repaid. Nothing to do.');
    process.exit(0);
  }

  if (!['active', 'overdue'].includes(loan.status)) {
    console.error(`❌ Loan status '${loan.status}' — cannot record repayment`);
    process.exit(1);
  }

  // 2. Compute breakdown
  const overdueDays = loan.overdue_since
    ? Math.ceil((Date.now() - new Date(loan.overdue_since).getTime()) / 86_400_000)
    : 0;

  const breakdown      = calcOwed(loan.amount_algo, loan.interest_bps, loan.tenure_days, overdueDays);
  const newAmountRepaid = (loan.amount_repaid || 0) + AMOUNT_MICRO;
  const DUST_TOLERANCE  = 1_000;
  const isFullyRepaid   = newAmountRepaid >= breakdown.total - DUST_TOLERANCE;

  const interestPaid   = Math.min(AMOUNT_MICRO, breakdown.interest);
  const lateFeeApplied = Math.min(Math.max(0, AMOUNT_MICRO - interestPaid), breakdown.lateFee);
  const principalPaid  = Math.max(0, AMOUNT_MICRO - interestPaid - lateFeeApplied);
  const repayType      = !isFullyRepaid ? 'partial' : overdueDays > 0 ? 'late' : 'full';

  console.log('\nBreakdown:', { ...breakdown, overdueDays });
  console.log('Split:',     { principalPaid, interestPaid, lateFeeApplied });
  console.log('isFullyRepaid:', isFullyRepaid, '| type:', repayType);

  // 3. Insert repayment row (idempotent — will skip on duplicate tx_id)
  const { data: repRow, error: insErr } = await supabase
    .from('repayments')
    .insert({
      loan_id:         LOAN_ID,
      wallet_address:  WALLET_ADDRESS,
      amount_micro:    AMOUNT_MICRO,
      principal_micro: principalPaid,
      interest_micro:  interestPaid,
      late_fee_micro:  lateFeeApplied,
      tx_id:           TX_ID,
      confirmed_round: CONFIRMED_ROUND,
      type:            repayType,
    })
    .select()
    .single();

  if (insErr) {
    if (insErr.code === '23505') {
      console.log('⚠️  Repayment row already exists (duplicate tx_id) — skipping insert.');
    } else {
      console.error('❌ Failed to insert repayment row:', insErr.message);
      process.exit(1);
    }
  } else {
    console.log('\n✅ Repayment row inserted:', repRow.id);
  }

  // 4. Update loan status
  const loanUpdate = { amount_repaid: newAmountRepaid };
  if (isFullyRepaid) loanUpdate.status = 'repaid';

  const { error: updateErr } = await supabase
    .from('loan_applications')
    .update(loanUpdate)
    .eq('id', LOAN_ID);

  if (updateErr) {
    console.error('❌ Failed to update loan:', updateErr.message);
    process.exit(1);
  }

  console.log(`✅ Loan ${LOAN_ID} updated → status: ${isFullyRepaid ? 'repaid' : 'active'}, amount_repaid: ${newAmountRepaid}`);
  console.log('\n✅ Recovery complete. The loan is now correctly recorded in the database.');
}

main().catch(err => {
  console.error('Fatal:', err);
  process.exit(1);
});
