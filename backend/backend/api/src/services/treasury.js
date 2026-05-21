'use strict';
/**
 * TreasuryService — tracks capital state, enforces allocation rules.
 *
 * FIX 7: Capital model is now derived from LEDGER STATE, not the deposits table.
 *
 * The `deposits` table was an Algorand LP deposit table — not treasury capital.
 * Basing treasury utilization on it produced wrong numbers whenever it was empty.
 *
 * New model:
 *   deployed      = sum of treasury loans in 'active' or 'overdue' status
 *   committed     = sum of treasury loans in 'approved' status (funded but pre-active)
 *   gross capital = deployed + committed + available
 *   available     = on-chain oracle balance (live Algorand query) - deployed - committed
 *
 * Utilization cap: 90% hard limit. If on-chain balance unavailable, falls back
 * to TREASURY_OVERRIDE_MICRO env var (for testnet/fresh installs).
 *
 * Capital definitions:
 *   AVAILABLE  = oracle wallet balance - deployed - committed  (withdrawable now)
 *   DEPLOYED   = active/overdue treasury loans (expected to repay)
 *   COMMITTED  = approved treasury loans not yet disbursed
 *   RESERVED   = UTILIZATION_CAP buffer (keeps 10% idle for ops)
 *
 * All functions are READ-ONLY — no writes, safe to call from anywhere.
 *
 * Folks Finance Integration (added):
 *   Integration 2 — xALGO Reserves: stake treasury/insurance reserves as xALGO
 *   for Algorand consensus layer staking yield (~8-10% APY on Mainnet).
 */

const supabase = require('../supabase');
const { createAlgodClient } = require('../algorand');
const config = require('../config');

// ── Folks Finance SDK imports (Integration 2: xALGO Reserves) ───────────────
const {
  prepareImmediateStakeTransactions,
  prepareUnstakeTransactions,
  getConsensusState,
  convertAlgoToXAlgoWhenImmediate,
  convertXAlgoToAlgo,
} = require('@folks-finance/algorand-sdk');

// Slippage tolerance: abort if xALGO received would be > 1.5% below expected
const STAKE_SLIPPAGE_BPS = 150; // 1.5%

const UTILIZATION_CAP    = 0.90; // 90% hard limit
const ORACLE_BALANCE_TTL = 30_000; // Cache oracle balance for 30s to reduce algod calls

// ── Oracle balance cache ──────────────────────────────────────────────────────
let _balanceCache = null;

async function getOracleBalanceMicro() {
  const now = Date.now();
  if (_balanceCache && (now - _balanceCache.at) < ORACLE_BALANCE_TTL) {
    return _balanceCache.balance;
  }

  const oracleAddress = process.env.ORACLE_ADDRESS || process.env.PLATFORM_WALLET;
  if (!oracleAddress) {
    // No on-chain address configured — fall back to override
    return null;
  }

  try {
    const algod    = createAlgodClient();
    const account  = await algod.accountInformation(oracleAddress).do();
    const balance  = Number(account.amount);
    _balanceCache  = { balance, at: now };
    return balance;
  } catch (err) {
    console.warn('[Treasury] algod balance fetch failed:', err.message);
    return _balanceCache?.balance ?? null; // Return stale cache if available
  }
}

// ── Capital state snapshot ────────────────────────────────────────────────────

/**
 * FIX 7: Returns a capital state snapshot derived from:
 *   1. On-chain oracle wallet balance (ground truth)
 *   2. Active treasury loan totals from loan_applications table
 *
 * Falls back to TREASURY_OVERRIDE_MICRO if algod is unavailable.
 *
 * Numbers are in microALGO.
 */
async function getCapitalState() {
  // Deployed = treasury loans in active or overdue state
  const [deployedRes, committedRes, overdueRes] = await Promise.all([
    supabase
      .from('loan_applications')
      .select('amount_algo')
      .eq('status', 'active')
      .eq('capital_source', 'treasury'),
    supabase
      .from('loan_applications')
      .select('amount_algo')
      .eq('status', 'approved')
      .eq('capital_source', 'treasury'),
    supabase
      .from('loan_applications')
      .select('amount_algo')
      .eq('status', 'overdue')
      .eq('capital_source', 'treasury'),
  ]);

  const deployed  = (deployedRes.data  || []).reduce((s, r) => s + (r.amount_algo || 0), 0)
                  + (overdueRes.data   || []).reduce((s, r) => s + (r.amount_algo || 0), 0);
  const committed = (committedRes.data || []).reduce((s, r) => s + (r.amount_algo || 0), 0);

  // FIX 7: Gross capital = on-chain balance (real cash) + deployed (receivables)
  // available = onChain - committed  (committed is approved but oracle has not sent it yet)
  const onChainBalance = await getOracleBalanceMicro();
  const overrideMicro  = parseInt(process.env.TREASURY_OVERRIDE_MICRO || '0', 10);

  let grossCapital, available;

  if (onChainBalance !== null) {
    // Primary: use live on-chain balance
    // Gross capital = what we have in wallet now + what we've lent out
    grossCapital = onChainBalance + deployed;
    available    = Math.max(0, onChainBalance - committed);
  } else if (overrideMicro > 0) {
    // Fallback: TREASURY_OVERRIDE_MICRO (testnet/no algod)
    grossCapital = overrideMicro;
    available    = Math.max(0, overrideMicro - deployed - committed);
    console.warn('[Treasury] Using TREASURY_OVERRIDE_MICRO — algod unavailable');
  } else {
    grossCapital = 0;
    available    = 0;
  }

  const utilization = grossCapital > 0
    ? (deployed + committed) / grossCapital
    : 0;

  return {
    grossCapital,     // total economic value (cash + receivables)
    onChainBalance,   // actual wallet cash right now
    deployed,         // active + overdue treasury loans
    committed,        // approved not-yet-disbursed
    available,        // cash usable for new loans
    utilization,      // 0.0–1.0 (deployed+committed / grossCapital)
    usingOverride:    onChainBalance === null,
  };
}

// ── Allocation guard ──────────────────────────────────────────────────────────

/**
 * FIX 7: Check if amountMicro can be allocated from treasury.
 * Guards against: zero liquidity, utilization cap breach, insufficient cash.
 */
async function canAllocate(amountMicro) {
  const state = await getCapitalState();

  // Guard: no capital at all
  if (state.grossCapital === 0) {
    return {
      allowed: false,
      reason:  'Treasury has zero capital — configure TREASURY_OVERRIDE_MICRO or fund oracle wallet',
      state,
    };
  }

  // Guard: individual loan size cap
  const loanCap = parseInt(process.env.TREASURY_MAX_LOAN_MICRO || '20000000', 10);
  if (amountMicro > loanCap) {
    return {
      allowed: false,
      reason:  `Loan amount ${amountMicro} µALGO exceeds per-loan treasury cap ${loanCap} µALGO`,
      state,
    };
  }

  // Guard: utilization cap
  const utilizationAfter = (state.deployed + state.committed + amountMicro) / state.grossCapital;
  if (utilizationAfter > UTILIZATION_CAP) {
    return {
      allowed: false,
      reason:  `Treasury utilization would reach ${(utilizationAfter * 100).toFixed(1)}% (cap: ${UTILIZATION_CAP * 100}%)`,
      state,
    };
  }

  // Guard: absolute cash check
  if (amountMicro > state.available) {
    return {
      allowed: false,
      reason:  `Insufficient available cash: need ${amountMicro} µALGO, have ${state.available} µALGO`,
      state,
    };
  }

  return { allowed: true, state };
}

// ── Utilization summary ───────────────────────────────────────────────────────

/**
 * Returns utilization in basis points (0–10000).
 * Used by RateEngine for dynamic interest rate calculation.
 */
async function getUtilizationBps() {
  const state = await getCapitalState();
  return Math.floor(state.utilization * 10_000);
}

// ── xALGO Reserve Staking (Integration 2) ───────────────────────────────────

/**
 * Build transactions to stake treasury/insurance ALGO into xALGO.
 * Uses Folks Finance consensus staking for ~8-10% APY (Mainnet).
 * Applies 1.5% max slippage tolerance — aborts if exchange rate is unfavourable.
 *
 * Returns unsigned txn group — oracle worker must sign and submit.
 *
 * @param {string}        walletAddr  - oracle-controlled wallet holding ALGO
 * @param {number|bigint} algoAmount  - microALGO to stake as xALGO
 * @returns {Promise<object[]>} unsigned Algorand transaction group
 */
async function stakeReservesAsXAlgo(walletAddr, algoAmount) {
  const algodClient     = createAlgodClient();
  const consensusConfig = config.folks.consensusConfig;

  if (!consensusConfig) {
    throw new Error('[Treasury] consensusConfig not set — check config.js folks section');
  }

  const consensusState = await getConsensusState(algodClient, consensusConfig);
  const amount         = BigInt(algoAmount);

  // Preview expected xALGO and enforce slippage guard
  const expectedXAlgo  = convertAlgoToXAlgoWhenImmediate(consensusState, amount);
  const slippageFactor = BigInt(10000 - STAKE_SLIPPAGE_BPS);
  const minReceived    = (expectedXAlgo * slippageFactor) / 10000n;

  const params   = await algodClient.getTransactionParams().do();
  const txnGroup = await prepareImmediateStakeTransactions(
    algodClient,
    consensusConfig.xAlgoId,
    walletAddr,
    amount,
    minReceived,
    params
  );

  console.log(
    `[Treasury] stakeReservesAsXAlgo: ${algoAmount} µALGO → xALGO ` +
    `(expected=${expectedXAlgo} xALGO, min=${minReceived})`
  );
  return txnGroup;
}

/**
 * Build transactions to redeem xALGO back to ALGO.
 * Called when reserves are needed for an insurance payout or treasury expense.
 * Applies 1.5% max slippage tolerance.
 *
 * Returns unsigned txn group — oracle worker must sign and submit.
 *
 * @param {string}        walletAddr   - oracle-controlled wallet holding xALGO
 * @param {number|bigint} xAlgoAmount  - xALGO units to redeem
 * @returns {Promise<object[]>} unsigned Algorand transaction group
 */
async function unstakeReservesToAlgo(walletAddr, xAlgoAmount) {
  const algodClient     = createAlgodClient();
  const consensusConfig = config.folks.consensusConfig;

  if (!consensusConfig) {
    throw new Error('[Treasury] consensusConfig not set — check config.js folks section');
  }

  const consensusState = await getConsensusState(algodClient, consensusConfig);
  const amount         = BigInt(xAlgoAmount);

  // Preview expected ALGO output and enforce slippage guard
  const expectedAlgo   = convertXAlgoToAlgo(consensusState, amount);
  const slippageFactor = BigInt(10000 - STAKE_SLIPPAGE_BPS);
  const minReceived    = (expectedAlgo * slippageFactor) / 10000n;

  const params   = await algodClient.getTransactionParams().do();
  const txnGroup = await prepareUnstakeTransactions(
    algodClient,
    consensusConfig.xAlgoId,
    walletAddr,
    amount,
    minReceived,
    params
  );

  console.log(
    `[Treasury] unstakeReservesToAlgo: ${xAlgoAmount} xALGO → ALGO ` +
    `(expected=${expectedAlgo} µALGO, min=${minReceived})`
  );
  return txnGroup;
}

/**
 * Calculate the current ALGO equivalent value of xALGO reserves held by walletAddr.
 * Reads the on-chain xALGO:ALGO exchange rate from the consensus contract.
 *
 * @param {string} walletAddr - oracle-controlled wallet
 * @returns {Promise<bigint>} ALGO value in microALGO
 */
async function getReservesValueInAlgo(walletAddr) {
  const algodClient     = createAlgodClient();
  const consensusConfig = config.folks.consensusConfig;

  if (!consensusConfig) {
    console.warn('[Treasury] getReservesValueInAlgo: consensusConfig not set, returning 0');
    return 0n;
  }

  try {
    // Read on-chain xALGO balance for the wallet
    const account      = await algodClient.accountInformation(walletAddr).do();
    const assetHolding = (account.assets || []).find(
      (a) => Number(a['asset-id']) === Number(consensusConfig.xAlgoId)
    );
    const xAlgoBalance = BigInt(assetHolding?.amount ?? 0);

    if (xAlgoBalance === 0n) return 0n;

    const consensusState = await getConsensusState(algodClient, consensusConfig);
    return convertXAlgoToAlgo(consensusState, xAlgoBalance);
  } catch (err) {
    console.warn('[Treasury] getReservesValueInAlgo failed:', err.message);
    return 0n;
  }
}

module.exports = {
  // ── Capital state & guards ──
  getCapitalState,
  canAllocate,
  getUtilizationBps,
  UTILIZATION_CAP,
  // ── xALGO reserves (Integration 2) ──
  stakeReservesAsXAlgo,
  unstakeReservesToAlgo,
  getReservesValueInAlgo,
};
