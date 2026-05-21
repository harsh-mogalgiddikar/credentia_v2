'use strict';
/**
 * AutoUnderwriter — automated loan eligibility for low-risk, small loans.
 *
 * Conservative by design: ALL criteria must pass for auto-approval.
 * When in doubt (any rule fails), loan is routed to human admin review.
 *
 * Auto-approval rules (all configurable via env):
 *   - Credit score ≥ 750 (premium-adjacent)
 *   - Loan amount ≤ 5 ALGO (small loan only)
 *   - Tenure ≤ 30 days
 *   - KYC tier ≥ 1
 *   - Treasury utilization ≤ 75% (don't auto-lend when capital is scarce)
 *
 * Enabled/disabled by AUTO_UNDERWRITE=true env flag.
 * Default: disabled until Phase 4 data matures (see 5B.4 rollout plan).
 */

const riskEngine = require('./riskEngine');
const treasury   = require('./treasury');

const AUTO_APPROVE_RULES = {
  minScore:        parseInt(process.env.AUTO_UW_MIN_SCORE      || '750',       10),
  maxLoanMicro:    parseInt(process.env.AUTO_UW_MAX_LOAN_MICRO || '5000000',   10), // 5 ALGO
  maxTenureDays:   parseInt(process.env.AUTO_UW_MAX_TENURE     || '30',        10),
  maxUtilBps:      parseInt(process.env.AUTO_UW_MAX_UTIL_BPS   || '7500',      10), // 75%
  kycTierRequired: parseInt(process.env.AUTO_UW_KYC_TIER       || '1',         10),
};

/**
 * Check if a pending loan qualifies for automated approval.
 *
 * @param {object} loan        - loan_applications row
 * @param {object} user        - users row (joined)
 * @param {object} riskMetrics - risk_metrics row (may be null for new users)
 * @returns {{ autoApprove: boolean, reasons: string[] }}
 */
async function canAutoApprove(loan, user, riskMetrics) {
  // Guard: feature flag check first
  if (process.env.AUTO_UNDERWRITE !== 'true') {
    return { autoApprove: false, reasons: ['AUTO_UNDERWRITE feature flag is disabled'] };
  }

  const reasons = [];
  const score   = riskMetrics?.credit_score ?? 0;

  // Rule 1: Credit score
  if (score < AUTO_APPROVE_RULES.minScore) {
    reasons.push(`Score ${score} < required ${AUTO_APPROVE_RULES.minScore}`);
  }

  // Rule 2: Loan amount
  if (loan.amount_algo > AUTO_APPROVE_RULES.maxLoanMicro) {
    reasons.push(`Amount ${loan.amount_algo}µ > max ${AUTO_APPROVE_RULES.maxLoanMicro}µ`);
  }

  // Rule 3: Tenure
  if (loan.tenure_days > AUTO_APPROVE_RULES.maxTenureDays) {
    reasons.push(`Tenure ${loan.tenure_days}d > max ${AUTO_APPROVE_RULES.maxTenureDays}d`);
  }

  // Rule 4: KYC tier
  const kycTier = user?.kyc_tier ?? 0;
  if (kycTier < AUTO_APPROVE_RULES.kycTierRequired) {
    reasons.push(`KYC tier ${kycTier} < required ${AUTO_APPROVE_RULES.kycTierRequired}`);
  }

  // Rule 5: Treasury utilization (live check)
  const utilBps = await treasury.getUtilizationBps();
  if (utilBps > AUTO_APPROVE_RULES.maxUtilBps) {
    reasons.push(`Treasury util ${utilBps}bps > max ${AUTO_APPROVE_RULES.maxUtilBps}bps`);
  }

  // Rule 6: No existing defaults (belt + suspenders beyond score)
  if ((riskMetrics?.defaulted_loans ?? 0) > 0) {
    reasons.push(`User has ${riskMetrics.defaulted_loans} historical default(s)`);
  }

  const autoApprove = reasons.length === 0;
  if (autoApprove) {
    console.log(`[AutoUW] Loan ${loan.id} qualifies for auto-approval (score=${score}, amount=${loan.amount_algo}µ)`);
  }
  return { autoApprove, reasons };
}

module.exports = { canAutoApprove, AUTO_APPROVE_RULES };
