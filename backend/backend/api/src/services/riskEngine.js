'use strict';
/**
 * RiskEngine — underwriting rules, credit scoring, and risk-based pricing.
 *
 * Credit Score: 0–1000 (base 700)
 *   +50 per repaid loan
 *   -200 per defaulted loan
 *   Clamped: [0, 1000]
 *
 * Risk Tiers:
 *   premium    (score ≥ 800): max 50 ALGO, interest × 0.85
 *   standard   (score ≥ 600): max 20 ALGO, interest × 1.00
 *   restricted (score < 600): max  5 ALGO, interest × 1.25
 *
 * Phase 3B scope: eligibility gate at application time + score recalc on events.
 */

const supabase = require('../supabase');

// ── Score constants ───────────────────────────────────────────────────────────
const SCORE_BASE            = 700;
const SCORE_REPAY_BONUS     =  50;
const SCORE_DEFAULT_PENALTY = 200;
const SCORE_MIN             =   0;
const SCORE_MAX             = 1000;

// ── Risk tiers ────────────────────────────────────────────────────────────────
const RISK_TIERS = {
  premium: {
    minScore:     800,
    maxLoanMicro: 50_000_000,   // 50 ALGO
    interestMult: 0.85,
    label:        'Premium Borrower',
  },
  standard: {
    minScore:     600,
    maxLoanMicro: 20_000_000,   // 20 ALGO
    interestMult: 1.00,
    label:        'Standard Borrower',
  },
  restricted: {
    minScore:     0,
    maxLoanMicro: 5_000_000,    // 5 ALGO
    interestMult: 1.25,
    label:        'Restricted Borrower',
  },
};

// ── Helpers ───────────────────────────────────────────────────────────────────
function getTier(score) {
  if (score >= RISK_TIERS.premium.minScore)  return 'premium';
  if (score >= RISK_TIERS.standard.minScore) return 'standard';
  return 'restricted';
}

// ── Score recalculation ───────────────────────────────────────────────────────

/**
 * Recalculate credit score from full loan history and persist to risk_metrics.
 * Called after every SCORE_UPDATE event (repayment, default).
 */
async function recalcScore(walletAddress) {
  const { data: loans } = await supabase
    .from('loan_applications')
    .select('status, amount_algo')
    .eq('wallet_address', walletAddress)
    .in('status', ['repaid', 'defaulted']);

  const repaid   = (loans || []).filter(l => l.status === 'repaid');
  const defaults = (loans || []).filter(l => l.status === 'defaulted');

  const score = Math.max(SCORE_MIN, Math.min(SCORE_MAX,
    SCORE_BASE
    + (repaid.length   * SCORE_REPAY_BONUS)
    - (defaults.length * SCORE_DEFAULT_PENALTY)
  ));
  const tier = getTier(score);

  // Upsert risk_metrics (creates row if not exists)
  await supabase.from('risk_metrics').upsert({
    wallet_address:  walletAddress,
    credit_score:    score,
    repaid_loans:    repaid.length,
    defaulted_loans: defaults.length,
    total_repaid:    repaid.reduce((s, l) => s + (l.amount_algo || 0), 0),
    updated_at:      new Date().toISOString(),
  }, { onConflict: 'wallet_address' });

  // Sync risk_tier onto users table
  await supabase.from('users')
    .update({ risk_tier: tier })
    .eq('wallet_address', walletAddress);

  console.log(`[Risk] Score recalculated for ${walletAddress}: ${score} (${tier})`);
  return { score, tier };
}

// ── Eligibility check ─────────────────────────────────────────────────────────

/**
 * Full eligibility check before a loan application is accepted.
 * @returns {{ eligible: boolean, reason?: string, score?: number, tier?: string, limit?: number }}
 */
async function checkEligibility(walletAddress, requestedMicro) {
  // Fetch user record
  const { data: user } = await supabase
    .from('users')
    .select('kyc_status, role, is_blacklisted')
    .eq('wallet_address', walletAddress)
    .single();

  if (!user)             return { eligible: false, reason: 'User not found' };
  if (user.is_blacklisted) return { eligible: false, reason: 'Account is blacklisted — contact support' };
  if (user.kyc_status !== 'verified') return { eligible: false, reason: 'KYC verification required' };
  if (!['borrower', 'both'].includes(user.role)) return { eligible: false, reason: 'Account not eligible to borrow' };

  // One-active-loan rule (belt + suspenders — DB unique index is the hard guard)
  const { data: activeLoans } = await supabase
    .from('loan_applications')
    .select('id')
    .eq('wallet_address', walletAddress)
    .in('status', ['pending', 'approved', 'active', 'overdue']);

  if ((activeLoans || []).length > 0) {
    return { eligible: false, reason: 'You already have an active or pending loan' };
  }

  // Fetch credit score (use base score for new users without history)
  const { data: metrics } = await supabase
    .from('risk_metrics')
    .select('credit_score')
    .eq('wallet_address', walletAddress)
    .single();

  const score = metrics?.credit_score ?? SCORE_BASE;
  const tier  = getTier(score);
  const limit = RISK_TIERS[tier].maxLoanMicro;

  if (requestedMicro > limit) {
    return {
      eligible: false,
      reason:   `Requested amount exceeds your tier limit (${tier}: max ${limit / 1_000_000} ALGO)`,
      score,
      tier,
      limit,
    };
  }

  return { eligible: true, score, tier, limit };
}

// ── Risk-based interest adjustment ───────────────────────────────────────────

/**
 * Adjust base interest BPS for the borrower's risk tier.
 * Premium borrowers pay less; restricted borrowers pay more.
 */
function adjustInterestForTier(baseBps, tier) {
  const mult = RISK_TIERS[tier]?.interestMult ?? 1;
  return Math.round(baseBps * mult);
}

module.exports = {
  recalcScore,
  checkEligibility,
  adjustInterestForTier,
  getTier,
  RISK_TIERS,
  SCORE_BASE,
  SCORE_REPAY_BONUS,
  SCORE_DEFAULT_PENALTY,
};
