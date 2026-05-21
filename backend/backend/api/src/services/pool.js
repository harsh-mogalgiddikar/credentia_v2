'use strict';
/**
 * PoolService — community liquidity pool management.
 *
 * FIX 2: processDeposit and processWithdrawal now delegate to Postgres RPC
 *   functions (process_pool_deposit / process_pool_withdrawal) which use
 *   SELECT ... FOR UPDATE row locks. NAV arithmetic is atomic at DB level.
 *
 * FIX 3: Pool accounting now distinguishes:
 *   - liquid_cash_micro   = actual ALGO sitting idle in pool (can be withdrawn)
 *   - deployed capital    = outstanding pool loans (still an asset, not cash)
 *   - total_assets_micro  = liquid_cash + deployed (= NAV × shares)
 *   Interest (LP yield) increases BOTH total_assets AND liquid_cash — the cash
 *   really arrived from the borrower's repayment. NAV therefore always reflects
 *   economically real value. LPs can only withdraw up to liquid_cash.
 *
 * Capital isolation: pool funds are NEVER mixed with treasury funds.
 *
 * Folks Finance Integrations (added):
 *   Integration 1 — Idle Capital Deployment: deploy idle ALGO into fALGO pool
 *   Integration 5 — Deposit Staking Rewards: stake fTokens for additional yield
 */

const supabase = require('../supabase');
const ledger   = require('./ledger');
const { createAlgodClient } = require('../algorand');
const config   = require('../config');

// ── Folks Finance SDK imports ─────────────────────────────────────────────────
const {
  retrievePoolInfo,
  prepareDepositIntoPool,
  prepareWithdrawFromPool,
  calcDepositInterestRate,
  calcDepositReturn,
  retrieveDepositStakingInfo,
  depositStakingProgramsInfo,
  prepareAddDepositStakingEscrow,
  prepareSyncStakeInDepositStakingEscrow,
  prepareClaimRewardsOfDepositStakingEscrow,
  retrieveUserDepositStakingLocalState,
  userDepositStakingInfo,
} = require('@folks-finance/algorand-sdk');

// Minimum staking reward amount worth claiming: 0.1 ALGO (in microALGO)
const MIN_CLAIM_THRESHOLD_MICRO = 100_000;

// ── NAV Calculation (read-only helper for display) ────────────────────────────

/**
 * Read current NAV from pool row. Does NOT lock — for display only.
 * All write paths go through atomic RPCs.
 */
async function calcNAV(poolId) {
  const { data: pool, error } = await supabase
    .from('pools')
    .select('total_assets_micro, total_shares, nav_per_share')
    .eq('id', poolId)
    .single();

  if (error || !pool) throw new Error(`[Pool] Pool ${poolId} not found`);

  const shares = Number(pool.total_shares);
  if (shares === 0 || pool.total_assets_micro === 0) return 1.0;
  return pool.total_assets_micro / shares;
}

// ── LP Deposit ────────────────────────────────────────────────────────────────

/**
 * Process an LP deposit atomically via Postgres RPC.
 * FIX 2: Row-level lock prevents concurrent NAV corruption.
 * FIX 3: liquid_cash_micro is incremented alongside total_assets.
 *
 * @param {object} opts
 * @param {string}  opts.poolId
 * @param {string}  opts.walletAddress
 * @param {number}  opts.amountMicro
 * @param {string}  opts.txId           - idempotency key
 * @returns {{ sharesToMint, nav, newNAV, liquidCash }}
 */
async function processDeposit({ poolId, walletAddress, amountMicro, txId }) {
  const { data, error } = await supabase.rpc('process_pool_deposit', {
    p_pool_id:      poolId,
    p_wallet:       walletAddress,
    p_amount_micro: amountMicro,
    p_tx_id:        txId,
  });

  if (error) {
    // 23505 = duplicate tx_id (already deposited) — safe to return success
    if (error.code === '23505' || error.message?.includes('duplicate')) {
      console.log(`[Pool] Duplicate deposit tx_id ${txId} — already processed`);
      return { duplicate: true };
    }
    throw new Error(`[Pool] Deposit RPC failed: ${error.message}`);
  }

  // Double-entry ledger: POOL_CASH↑ ← POOL_DEPOSITS↑ (non-blocking)
  ledger.record({
    entryType:      'POOL_DEPOSIT',
    debit:          'POOL_CASH',
    credit:         'POOL_DEPOSITS',
    amountMicro,
    referenceId:    txId,
    referenceType:  'deposit',
    memo:           `LP deposit to pool ${poolId} by ${walletAddress}`,
    idempotencyKey: `pool:deposit:${txId}`,
  }).catch(err => console.error('[Pool] Ledger deposit failed:', err.message));

  const result = {
    sharesToMint: data.sharesToMint,
    nav:          data.nav,
    newNAV:       data.newNAV,
    liquidCash:   data.liquidCash,
  };
  console.log(`[Pool] Deposit: ${walletAddress} → ${data.sharesToMint?.toFixed(4)} shares @ NAV=${data.nav?.toFixed(6)} pool=${poolId}`);
  return result;
}

// ── LP Withdrawal ─────────────────────────────────────────────────────────────

/**
 * Process LP withdrawal atomically via Postgres RPC.
 * FIX 2: Row-level lock prevents concurrent NAV corruption.
 * FIX 3: Withdrawal limited to liquid_cash_micro — deployed capital is NOT withdrawable.
 *
 * @param {object} opts
 * @param {string}  opts.poolId
 * @param {string}  opts.walletAddress
 * @param {number}  opts.amountMicro
 * @param {string}  opts.txId
 * @returns {{ sharesToBurn, nav, newNAV, liquidCash }}
 */
async function processWithdrawal({ poolId, walletAddress, amountMicro, txId }) {
  const { data, error } = await supabase.rpc('process_pool_withdrawal', {
    p_pool_id:      poolId,
    p_wallet:       walletAddress,
    p_amount_micro: amountMicro,
    p_tx_id:        txId,
  });

  if (error) {
    if (error.message?.includes('Insufficient liquid cash')) {
      throw new Error(
        `[Pool] Withdrawal denied: insufficient liquid cash. ` +
        `Capital is deployed in active loans. ` +
        `Error: ${error.message}`
      );
    }
    if (error.message?.includes('Insufficient shares')) {
      throw new Error(`[Pool] Withdrawal denied: insufficient shares. ${error.message}`);
    }
    throw new Error(`[Pool] Withdrawal RPC failed: ${error.message}`);
  }

  // Ledger: POOL_DEPOSITS↓ → POOL_CASH↓ (non-blocking)
  ledger.record({
    entryType:      'POOL_WITHDRAWAL',
    debit:          'POOL_DEPOSITS',
    credit:         'POOL_CASH',
    amountMicro,
    referenceId:    txId,
    referenceType:  'withdrawal',
    idempotencyKey: `pool:withdraw:${txId}`,
  }).catch(err => console.error('[Pool] Ledger withdrawal failed:', err.message));

  console.log(`[Pool] Withdrawal: ${walletAddress} burned ${data.sharesToBurn?.toFixed(4)} shares @ NAV=${data.nav?.toFixed(6)}`);
  return {
    sharesToBurn: data.sharesToBurn,
    nav:          data.nav,
    newNAV:       data.newNAV,
    liquidCash:   data.liquidCash,
  };
}

// ── Yield Distribution (FIX 3 — real cash model) ──────────────────────────────

/**
 * Distribute interest from a pool loan repayment.
 * FIX 3: Uses atomic Postgres RPC — increases BOTH total_assets AND liquid_cash.
 *   LP yield → pool liquid_cash (real cash arrived from borrower repayment)
 *   Protocol fee + insurance → exit the pool to protocol wallet (not tracked in pool)
 *
 * @param {object} opts
 * @param {string}  opts.poolId
 * @param {number}  opts.interestMicro  - total interest collected
 * @param {string}  opts.repaymentId    - idempotency anchor
 * @returns {{ lpYield, protocolFee, insuranceCut, newNAV }}
 */
async function distributePoolYield({ poolId, interestMicro, repaymentId }) {
  const { data: pool } = await supabase
    .from('pools')
    .select('lp_yield_bps, protocol_fee_bps')
    .eq('id', poolId)
    .single();

  const lpYieldBps     = pool?.lp_yield_bps     ?? 8000;
  const protocolFeeBps = pool?.protocol_fee_bps  ?? 1500;

  // First: return principal to liquid_cash (handled by pool_return_capital in repayment.js)
  // Here: distribute only the interest split via atomic RPC
  const { data, error } = await supabase.rpc('distribute_pool_yield', {
    p_pool_id:         poolId,
    p_interest_micro:  interestMicro,
    p_lp_yield_bps:    lpYieldBps,
    p_protocol_fee_bps: protocolFeeBps,
  });

  if (error) {
    throw new Error(`[Pool] Yield distribution RPC failed: ${error.message}`);
  }

  const { lpYield, protocolFee, insurance: insuranceCut, newNAV } = data;

  // Ledger entries (all idempotent)
  await Promise.allSettled([
    ledger.record({
      entryType:      'POOL_YIELD',
      debit:          'POOL_CASH',
      credit:         'POOL_DEPOSITS',
      amountMicro:    lpYield,
      referenceId:    repaymentId,
      referenceType:  'repayment',
      memo:           `Pool ${poolId} LP yield`,
      idempotencyKey: `yield:${repaymentId}`,
    }),
    protocolFee > 0 ? ledger.record({
      entryType:      'POOL_PROTOCOL_FEE',
      debit:          'POOL_CASH',
      credit:         'FEE_INCOME',
      amountMicro:    protocolFee,
      referenceId:    repaymentId,
      referenceType:  'repayment',
      idempotencyKey: `fee:${repaymentId}`,
    }) : Promise.resolve(),
    insuranceCut > 0 ? ledger.record({
      entryType:      'POOL_INSURANCE_CUT',
      debit:          'POOL_CASH',
      credit:         'INSURANCE_FUND',
      amountMicro:    insuranceCut,
      referenceId:    repaymentId,
      referenceType:  'repayment',
      idempotencyKey: `insurance:${repaymentId}`,
    }) : Promise.resolve(),
  ]);

  console.log(`[Pool] Yield: LP=${lpYield}µ protocol=${protocolFee}µ insurance=${insuranceCut}µ NAV=${newNAV?.toFixed(8)}`);
  return { lpYield, protocolFee, insuranceCut, newNAV };
}

// ── Capital deployment tracking (called from loans.js approve route) ──────────

/**
 * FIX 3: Decrement liquid_cash when pool loan is approved/disbursed.
 * total_assets stays the same — the loan is still an asset, just not liquid.
 */
async function deployCapital(poolId, amountMicro) {
  const { error } = await supabase.rpc('pool_deploy_capital', {
    p_pool_id:      poolId,
    p_amount_micro: amountMicro,
  });
  if (error) throw new Error(`[Pool] Capital deployment failed: ${error.message}`);
  console.log(`[Pool] Deployed ${amountMicro}µ from pool ${poolId}`);
}

/**
 * FIX 3: Return principal to liquid_cash when pool loan is repaid.
 * Called from RepaymentService after successful repayment.
 */
async function returnCapital(poolId, principalMicro) {
  const { error } = await supabase.rpc('pool_return_capital', {
    p_pool_id:         poolId,
    p_principal_micro: principalMicro,
  });
  if (error) {
    // Non-fatal — log and continue. Yield distribution is more critical.
    console.error(`[Pool] Capital return failed for pool ${poolId}:`, error.message);
  } else {
    console.log(`[Pool] Returned ${principalMicro}µ principal to pool ${poolId}`);
  }
}

// ── LP Position View ──────────────────────────────────────────────────────────

async function getPosition(poolId, walletAddress) {
  const [nav, sharesRes] = await Promise.all([
    calcNAV(poolId),
    supabase.from('pool_shares')
      .select('shares, nav_at_entry')
      .eq('pool_id', poolId)
      .eq('wallet_address', walletAddress)
      .single(),
  ]);

  if (!sharesRes.data) return { shares: 0, valueMicro: 0, costMicro: 0, unrealizedGain: 0, nav };

  const shares     = Number(sharesRes.data.shares);
  const valueMicro = shares * nav;
  const costMicro  = shares * Number(sharesRes.data.nav_at_entry);
  return { shares, valueMicro, costMicro, unrealizedGain: valueMicro - costMicro, nav };
}

// ── Pool Stats ────────────────────────────────────────────────────────────────

/**
 * FIX 3: Pool stats now expose liquid_cash separately from total_assets.
 * Clients must use liquid_cash for withdrawal eligibility, not total_assets.
 */
async function getPoolStats(poolId) {
  const { data: pool } = await supabase
    .from('pools')
    .select('*')
    .eq('id', poolId)
    .single();

  if (!pool) throw new Error(`[Pool] Pool ${poolId} not found`);

  const nav = await calcNAV(poolId);

  // Deployed = outstanding pool loans (for verification only — source of truth is liquid_cash)
  const { data: activeLoans } = await supabase
    .from('loan_applications')
    .select('amount_algo')
    .eq('pool_id', poolId)
    .in('status', ['active', 'approved', 'overdue']);

  const deployedVerified = (activeLoans || []).reduce((s, l) => s + (l.amount_algo || 0), 0);

  // FIX 3: Solvency invariant check
  const computedAssets = pool.liquid_cash_micro + deployedVerified;
  const drift          = Math.abs(pool.total_assets_micro - computedAssets);
  if (drift > 1_000) {
    console.warn(`[Pool] SOLVENCY DRIFT on pool ${poolId}: total_assets=${pool.total_assets_micro} != liquid+deployed=${computedAssets} drift=${drift}`);
  }

  const utilBps = pool.total_assets_micro > 0
    ? Math.floor((deployedVerified / pool.total_assets_micro) * 10_000)
    : 0;

  return {
    id:                pool.id,
    name:              pool.name,
    nav,
    totalAssetsMicro:  pool.total_assets_micro,
    liquidCashMicro:   pool.liquid_cash_micro,       // FIX 3: real withdrawable cash
    totalShares:       Number(pool.total_shares),
    deployedCapital:   deployedVerified,
    availableCash:     pool.liquid_cash_micro,        // FIX 3: use liquid_cash not derived calc
    utilizationBps:    utilBps,
    utilizationPct:    (utilBps / 100).toFixed(2),
    maxUtilBps:        pool.max_utilization_bps,
    status:            pool.status,
    driftMicro:        drift,                         // FIX 3: expose solvency drift
    solvencyOk:        drift <= 1_000,
  };
}

// ── Folks Finance: Idle Capital Deployment (Integration 1) ───────────────────

/**
 * Deploy idle ALGO from Credencia pool into Folks Finance for fALGO yield.
 * Returns unsigned txn group — oracle worker must sign and submit.
 *
 * @param {number|bigint} idleAmount    - microALGO to deploy
 * @param {string}        poolSignerAddr - oracle wallet address
 * @returns {Promise<object[]>} unsigned Algorand transaction group
 */
async function deployIdleCapital(idleAmount, poolSignerAddr) {
  const algodClient     = createAlgodClient();
  const pool            = config.folks.algoPool;
  const poolManagerAppId = config.folks.poolManagerAppId;

  if (!pool || !poolManagerAppId) {
    throw new Error('[Pool] Folks Finance pool config not set — check config.js');
  }

  const params   = await algodClient.getTransactionParams().do();
  const txnGroup = await prepareDepositIntoPool(
    pool,
    poolManagerAppId,
    poolSignerAddr,
    poolSignerAddr,
    BigInt(idleAmount),
    params,
    undefined
  );

  console.log(`[Pool] deployIdleCapital: queued ${idleAmount} µALGO → Folks Finance ALGO pool`);
  return txnGroup;
}

/**
 * Recall ALGO from Folks Finance ahead of a loan disbursement.
 * Returns unsigned txn group — oracle worker must sign and submit.
 *
 * @param {number|bigint} requiredAmount  - microALGO needed for disbursement
 * @param {number|bigint} fTokenBalance   - oracle's current fALGO balance
 * @param {string}        poolSignerAddr  - oracle wallet address
 * @returns {Promise<object[]>} unsigned Algorand transaction group
 */
async function recallCapitalForDisbursement(requiredAmount, fTokenBalance, poolSignerAddr) {
  const algodClient      = createAlgodClient();
  const pool             = config.folks.algoPool;
  const poolManagerAppId = config.folks.poolManagerAppId;

  if (!pool || !poolManagerAppId) {
    throw new Error('[Pool] Folks Finance pool config not set — check config.js');
  }

  const poolInfo = await retrievePoolInfo(algodClient, pool);

  // Safety check: ensure fToken balance is enough to redeem required ALGO
  const diit           = poolInfo.interest.depositInterestIndex;
  const redeemableAlgo = calcDepositReturn(BigInt(fTokenBalance), diit);
  if (redeemableAlgo < BigInt(requiredAmount)) {
    throw new Error(
      `[Pool] Insufficient fToken balance: can redeem ${redeemableAlgo} µALGO, ` +
      `need ${requiredAmount} µALGO`
    );
  }

  const params   = await algodClient.getTransactionParams().do();
  const txnGroup = await prepareWithdrawFromPool(
    pool,
    poolManagerAppId,
    poolSignerAddr,
    poolSignerAddr,
    BigInt(fTokenBalance),
    BigInt(requiredAmount),
    params
  );

  console.log(`[Pool] recallCapitalForDisbursement: redeeming fTokens to recover ${requiredAmount} µALGO`);
  return txnGroup;
}

/**
 * Get current effective deposit APY from Folks Finance ALGO pool.
 * Used for blended APY calculation in /api/pool/apy endpoint.
 *
 * @returns {Promise<number>} annual yield as a decimal (e.g. 0.04 = 4%)
 */
async function getFolksPoolAPY() {
  try {
    const algodClient = createAlgodClient();
    const pool        = config.folks.algoPool;
    if (!pool) return 0;

    const poolInfo = await retrievePoolInfo(algodClient, pool);
    // Read depositInterestRate directly from the parsed pool interest state
    const rateRaw  = poolInfo.interest.depositInterestRate;
    return Number(rateRaw) / 1e16;
  } catch (err) {
    console.warn('[Pool] getFolksPoolAPY failed, returning 0:', err.message);
    return 0;
  }
}

// ── Folks Finance: Deposit Staking (Integration 5) ───────────────────────────

/**
 * Initialize staking escrow for the oracle wallet (one-time setup).
 * Returns { txns, escrow } where escrow.sk is also needed for signing.
 *
 * @param {string} oracleAddr - oracle wallet public address
 * @returns {Promise<{ txns: object[], escrow: object }>}
 */
async function setupStakingEscrow(oracleAddr) {
  const algodClient  = createAlgodClient();
  const stakingAppId = config.folks.depositStakingAppId;

  if (!stakingAppId) {
    throw new Error('[Pool] depositStakingAppId not configured — check ALGORAND_NETWORK env var');
  }

  const params = await algodClient.getTransactionParams().do();
  return prepareAddDepositStakingEscrow(
    stakingAppId,
    oracleAddr,
    params
  );
}

/**
 * Sync all currently held fALGO into the Folks Finance deposit staking program.
 * Called by oracle worker after a successful pool deposit.
 *
 * @param {string}        oracleAddr  - oracle wallet address
 * @param {number|bigint} fTokenAmount - fALGO units to stake
 * @returns {Promise<object[]>} unsigned txn group
 */
async function stakeFTokens(oracleAddr, fTokenAmount) {
  const algodClient  = createAlgodClient();
  const stakingAppId = config.folks.depositStakingAppId;

  if (!stakingAppId) {
    throw new Error('[Pool] depositStakingAppId not configured');
  }

  const params = await algodClient.getTransactionParams().do();
  return prepareSyncStakeInDepositStakingEscrow(
    algodClient,
    oracleAddr,
    stakingAppId,
    BigInt(fTokenAmount),
    params
  );
}

/**
 * Claim accumulated staking rewards from the Folks Finance deposit staking program.
 * Returns null when rewards are below the minimum claim threshold (0.1 ALGO).
 * Called by job worker on a daily cron at 02:00 UTC.
 *
 * @param {string} oracleAddr - oracle wallet address
 * @returns {Promise<object[]|null>} unsigned txn group, or null if below threshold
 */
async function claimStakingRewards(oracleAddr) {
  const algodClient  = createAlgodClient();
  const stakingAppId = config.folks.depositStakingAppId;

  if (!stakingAppId) {
    throw new Error('[Pool] depositStakingAppId not configured');
  }

  const params = await algodClient.getTransactionParams().do();

  // Read unclaimed rewards before building txn
  const localState  = await retrieveUserDepositStakingLocalState(
    algodClient,
    oracleAddr,
    stakingAppId
  );
  const stakingStats = userDepositStakingInfo(localState);
  const unclaimed    = Number(stakingStats.unclaimedRewards ?? 0);

  if (unclaimed < MIN_CLAIM_THRESHOLD_MICRO) {
    console.log(`[Pool] Staking rewards ${unclaimed} µALGO below threshold ${MIN_CLAIM_THRESHOLD_MICRO} — skipping`);
    return null;
  }

  console.log(`[Pool] Claiming ${unclaimed} µALGO staking rewards for ${oracleAddr}`);
  return prepareClaimRewardsOfDepositStakingEscrow(
    algodClient,
    oracleAddr,
    stakingAppId,
    params
  );
}

/**
 * Get the current staking APY from the Folks Finance deposit staking program.
 * Used for blended APY calculation in /api/pool/apy endpoint.
 *
 * @returns {Promise<number>} staking APY as decimal (e.g. 0.02 = 2%)
 */
async function getStakingAPY() {
  try {
    const algodClient  = createAlgodClient();
    const stakingAppId = config.folks.depositStakingAppId;
    if (!stakingAppId) return 0;

    const stakingInfo = await retrieveDepositStakingInfo(algodClient, stakingAppId);
    const programs    = depositStakingProgramsInfo(stakingInfo);
    const first       = programs[0];
    if (!first) return 0;
    // rewardApy is in ONE_16_DP (1e16) fixed-point
    return Number(first.rewardApy ?? 0n) / 1e16;
  } catch (err) {
    console.warn('[Pool] getStakingAPY failed, returning 0:', err.message);
    return 0;
  }
}

/**
 * Record claimed Folks Finance staking rewards as a pool yield event.
 * Increases NAV for all LP share holders proportionally via atomic RPC.
 *
 * @param {number} rewardAmount - claimed reward in microALGO
 * @param {string} eventId      - idempotency anchor (e.g. tx_id of claim)
 */
async function distributeRewardsToLenders(rewardAmount, eventId) {
  // Resolve the first active pool (Credencia is single-pool for now)
  const { data: pools } = await supabase
    .from('pools')
    .select('id')
    .eq('status', 'active')
    .limit(1);

  const poolId = pools?.[0]?.id;
  if (!poolId) {
    console.warn('[Pool] distributeRewardsToLenders: no active pool — reward not distributed');
    return;
  }

  // 100% of staking rewards go to LPs (0% protocol fee on external rewards)
  const { data, error } = await supabase.rpc('distribute_pool_yield', {
    p_pool_id:          poolId,
    p_interest_micro:   rewardAmount,
    p_lp_yield_bps:     10000,
    p_protocol_fee_bps: 0,
  });

  if (error) {
    throw new Error(`[Pool] distributeRewardsToLenders RPC failed: ${error.message}`);
  }

  // Double-entry ledger: record as staking yield credit to pool deposits
  ledger.record({
    entryType:      'STAKING_YIELD',
    debit:          'POOL_CASH',
    credit:         'POOL_DEPOSITS',
    amountMicro:    rewardAmount,
    referenceId:    eventId,
    referenceType:  'staking_reward',
    memo:           'Folks Finance deposit staking reward distribution to lenders',
    idempotencyKey: `staking:reward:${eventId}`,
  }).catch(err => console.error('[Pool] Ledger staking reward write failed:', err.message));

  console.log(`[Pool] Distributed ${rewardAmount} µALGO staking rewards → pool ${poolId} (NAV=${data?.newNAV})`);
}

module.exports = {
  // ── Core pool operations ──
  processDeposit,
  processWithdrawal,
  distributePoolYield,
  deployCapital,
  returnCapital,
  calcNAV,
  getPosition,
  getPoolStats,
  // ── Folks Finance: Idle Capital (Integration 1) ──
  deployIdleCapital,
  recallCapitalForDisbursement,
  getFolksPoolAPY,
  // ── Folks Finance: Deposit Staking (Integration 5) ──
  setupStakingEscrow,
  stakeFTokens,
  claimStakingRewards,
  getStakingAPY,
  distributeRewardsToLenders,
};
