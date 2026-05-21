'use strict';
/**
 * RateEngine — dynamic interest rate calculation (Folks Finance SDK kinked-rate model).
 *
 * Rate model:
 *   Below optimal utilization (75%): rates rise slowly (Slope 1 = 6% APR)
 *   Above optimal utilization (75%): rates rise steeply (Slope 2 = 80% APR)
 *
 * Base rate (floor): 2%
 *
 * Tenure multiplier:
 *   7 days  → ×0.85 (short, low duration risk)
 *   15 days → ×0.92
 *   30 days → ×1.00 (base)
 *   60 days → ×1.15
 *   90 days → ×1.30 (long, high duration risk)
 */

const treasury = require('./treasury');
const {
  calcVariableBorrowInterestRate,
  ONE_16_DP
} = require('@folks-finance/algorand-sdk');

// ── Rate model parameters (env-configurable for tuning) ──────────────────────
const MODEL = {
  OPTIMAL_UTIL_BPS: parseInt(process.env.RATE_ENGINE_OPTIMAL_UTIL_BPS || '7500', 10), // 75%
  BASE_RATE_BPS:     parseInt(process.env.RATE_ENGINE_BASE_RATE_BPS    || '200',  10), // 2% floor
  SLOPE1_BPS:        parseInt(process.env.RATE_ENGINE_SLOPE1_BPS       || '600',  10), // +6% to optimal
  SLOPE2_BPS:        parseInt(process.env.RATE_ENGINE_SLOPE2_BPS       || '8000', 10), // +80% above optimal
};

// Legacy parameters for parallel validation comparison
const LEGACY_MODEL = {
  OPTIMAL_UTIL_BPS: 8000, // 80%
  BASE_RATE_BPS: 300,     // 3%
  SLOPE1_BPS: 700,        // 7%
  SLOPE2_BPS: 5000,       // 50%
};

const TENURE_MULTIPLIERS = {
  7:  0.85,
  15: 0.92,
  30: 1.00,
  60: 1.15,
  90: 1.30,
};

/**
 * Get the closest tenure multiplier for any tenor value.
 */
function getTenureMultiplier(tenureDays) {
  const knownTenors = Object.keys(TENURE_MULTIPLIERS).map(Number).sort((a, b) => a - b);
  // Find closest known tenor (round up)
  const closest = knownTenors.find(t => tenureDays <= t) ?? knownTenors[knownTenors.length - 1];
  return TENURE_MULTIPLIERS[closest] ?? 1.0;
}

/**
 * Calculate dynamic interest rate in BPS for a given tenor.
 * Based on current treasury utilization (fetched live).
 *
 * @param {number} tenureDays
 * @returns {Promise<number>} interest rate in basis points
 */
async function getDynamicRateBps(tenureDays) {
  const utilBps = await treasury.getUtilizationBps();

  // 1. Calculate rate using Folks SDK
  const vr0 = BigInt(MODEL.BASE_RATE_BPS) * 1_000_000_000_000n; // 2% in ONE_16_DP
  const vr1 = BigInt(MODEL.SLOPE1_BPS) * 1_000_000_000_000n;     // 6% in ONE_16_DP
  const vr2 = BigInt(MODEL.SLOPE2_BPS) * 1_000_000_000_000n;     // 80% in ONE_16_DP
  const uopt = BigInt(MODEL.OPTIMAL_UTIL_BPS) * 1_000_000_000_000n; // 75% in ONE_16_DP
  const ut = BigInt(utilBps) * 1_000_000_000_000n;               // Current utilization in ONE_16_DP

  const folksRateRaw = calcVariableBorrowInterestRate(vr0, vr1, vr2, ut, uopt);
  const folksBaseRateBps = Number(folksRateRaw / 1_000_000_000_000n);

  const tenureMult = getTenureMultiplier(tenureDays);
  const folksRateBps = Math.round(folksBaseRateBps * tenureMult);

  // 2. Parallel validation: compute legacy rate
  let legacyBaseRateBps;
  if (utilBps <= LEGACY_MODEL.OPTIMAL_UTIL_BPS) {
    legacyBaseRateBps = LEGACY_MODEL.BASE_RATE_BPS
      + Math.floor((utilBps / LEGACY_MODEL.OPTIMAL_UTIL_BPS) * LEGACY_MODEL.SLOPE1_BPS);
  } else {
    const excessBps   = utilBps - LEGACY_MODEL.OPTIMAL_UTIL_BPS;
    const excessRange = 10_000 - LEGACY_MODEL.OPTIMAL_UTIL_BPS;
    legacyBaseRateBps = LEGACY_MODEL.BASE_RATE_BPS + LEGACY_MODEL.SLOPE1_BPS
      + Math.floor((excessBps / excessRange) * LEGACY_MODEL.SLOPE2_BPS);
  }
  const legacyRateBps = Math.round(legacyBaseRateBps * tenureMult);

  // 3. Log discrepancy if it deviates by more than 1%
  const discrepancy = Math.abs(legacyRateBps - folksRateBps) / Math.max(1, legacyRateBps);
  if (discrepancy > 0.01) {
    const audit = require('./audit');
    audit.log({
      actor: 'system',
      action: 'rate_engine.discrepancy',
      targetType: 'treasury',
      payload: {
        utilizationBps: utilBps,
        tenureDays,
        legacyRateBps,
        folksRateBps,
        discrepancyPct: (discrepancy * 100).toFixed(2),
      }
    }).catch(() => {});
  }

  // Return the new Folks SDK calculated rate
  return folksRateBps;
}

/**
 * Get a full rate snapshot for all tenors at current utilization.
 * Used by the public /rates API endpoint.
 */
async function getRateSnapshot() {
  const utilBps = await treasury.getUtilizationBps();
  const rates   = {};

  for (const days of [7, 15, 30, 60, 90]) {
    rates[`${days}d`] = await getDynamicRateBps(days);
  }

  return {
    utilizationBps: utilBps,
    utilizationPct: (utilBps / 100).toFixed(2),
    rates,
    model: {
      ...MODEL,
      description: 'Folks Finance SDK variable borrow interest rate model.',
    },
  };
}

module.exports = { getDynamicRateBps, getRateSnapshot, MODEL };
