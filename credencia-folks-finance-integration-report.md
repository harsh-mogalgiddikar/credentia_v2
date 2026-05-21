# Credencia × Folks Finance — Integration Report

**Date:** 2026-05-21
**SDK:** `@folks-finance/algorand-sdk` v0.2.5
**Scope:** 5 integration opportunities mapped against Credencia's existing architecture

---

## Table of Contents

1. [Idle Pool Liquidity Yield](#1-idle-pool-liquidity-yield)
2. [xALGO for Treasury & Insurance Reserves](#2-xalgo-for-treasury--insurance-reserves)
3. [Interest Rate Engine Replacement](#3-interest-rate-engine-replacement)
4. [Decentralized Oracle Price Feeds](#4-decentralized-oracle-price-feeds)
5. [Deposit Staking Rewards for Lenders](#5-deposit-staking-rewards-for-lenders)
6. [Implementation Roadmap](#6-implementation-roadmap)

---

## 1. Idle Pool Liquidity Yield

### Overview

**Priority: High | Effort: Medium | Uplift: High**

Credencia's `LendingPool` contract and `services/pool.js` currently hold deposited ALGO in a single-purpose escrow — capital earns yield only when actively loaned to an MSME borrower. During the gap between a lender's deposit and a borrower's approval, and again between a repayment arriving and the next loan disbursement, that capital is entirely idle.

For a lending platform targeting MSMEs, loan utilization will naturally be uneven — applications go through KYC, underwriting, and oracle signing before disbursement. This creates dead time where lenders earn nothing, weakening the platform's competitive yield story.

The Folks Finance ALGO pool on Algorand Testnet (`TestnetPools`) provides a permissionless, audited liquidity layer. By routing uninvested ALGO into Folks Finance and pulling it back on-demand for disbursements, Credencia can guarantee lenders a baseline yield floor even at 0% internal utilization.

### How It Fits Credencia's Architecture

The integration lives entirely in the backend — specifically across `services/pool.js`, `oracle-worker/src/oracle.js`, and the `deposits` table. The frontend's `Lend.tsx` gains a new display metric: effective APY (base pool yield + internal loan yield), which can be sourced from `retrievePoolInfo`.

```
Lender deposits ALGO
        │
        ▼
  Credencia LendingPool (on-chain)
        │
        ├── Loan pending/no active loans → prepareDepositIntoPool → Folks ALGO Pool
        │                                   (earns fALGO / interest index)
        │
        └── Loan approved → prepareWithdrawFromPool ← oracle-worker triggers
                             (redeems fALGO + accrued yield, funds disbursement)
```

The oracle worker already has a concurrency=1 queue (BullMQ) and is the designated signer for on-chain transactions. It is the natural place to trigger deposit/withdraw operations against Folks Finance.

### SDK Functions Required

```
Installation:
npm install @folks-finance/algorand-sdk
```

| Function | Purpose |
|---|---|
| `retrievePoolInfo(algodClient, pool)` | Read current pool state — deposit interest rate, utilization, available liquidity |
| `prepareDepositIntoPool(algodClient, pool, amount, userAddr, params)` | Build unsigned txn group to deposit ALGO into Folks pool |
| `prepareWithdrawFromPool(algodClient, pool, amount, userAddr, params)` | Build unsigned txn group to withdraw ALGO + yield |
| `calcDepositInterestRate(poolInfo)` | Compute current APY for the Folks pool for frontend display |
| `calcDepositReturn(poolInfo, fTokenAmount)` | Compute ALGO redeemable from a given fToken balance |
| `calcAvailableLiquidity(poolInfo)` | Confirm Folks pool has sufficient liquidity before withdrawal |
| `TestnetPools.ALGO` | Pre-configured pool reference for Algorand Testnet |
| `MainnetPools.ALGO` | Pre-configured pool reference for Algorand Mainnet |

### Files to Modify

**`backend/backend/api/src/services/pool.js`**

Add two new service functions: `deployIdleCapital()` and `recallCapitalForDisbursement()`.

```javascript
// services/pool.js (additions)
const {
  retrievePoolInfo,
  prepareDepositIntoPool,
  prepareWithdrawFromPool,
  calcDepositInterestRate,
  calcDepositReturn,
  TestnetPools
} = require('@folks-finance/algorand-sdk');

const FOLKS_ALGO_POOL = TestnetPools.ALGO; // swap to MainnetPools.ALGO for production

/**
 * Deploy idle ALGO from Credencia pool into Folks Finance for yield.
 * Called by oracle worker after a deposit arrives with no pending loans.
 * @param {bigint} idleAmount - ALGO (in microALGO) to deploy
 * @param {string} poolSignerAddr - oracle wallet address
 */
async function deployIdleCapital(idleAmount, poolSignerAddr) {
  const algodClient = getAlgodClient(); // existing algorand.js factory
  const poolInfo = await retrievePoolInfo(algodClient, FOLKS_ALGO_POOL);

  // Safety check: don't deploy if Folks pool is near capacity
  const availableLiquidity = calcAvailableLiquidity(poolInfo);
  if (availableLiquidity < idleAmount) {
    throw new Error('Folks Finance pool insufficient capacity');
  }

  const params = await algodClient.getTransactionParams().do();
  const txnGroup = await prepareDepositIntoPool(
    algodClient,
    FOLKS_ALGO_POOL,
    idleAmount,
    poolSignerAddr,
    params
  );

  // txnGroup is returned unsigned — push to oracle worker queue for signing
  return txnGroup;
}

/**
 * Recall ALGO from Folks Finance ahead of a loan disbursement.
 * @param {bigint} requiredAmount - ALGO needed for the loan
 * @param {bigint} fTokenBalance - current fToken balance held by oracle wallet
 */
async function recallCapitalForDisbursement(requiredAmount, fTokenBalance) {
  const algodClient = getAlgodClient();
  const poolInfo = await retrievePoolInfo(algodClient, FOLKS_ALGO_POOL);

  // Calculate how many fTokens to redeem to get the required ALGO
  const redeemableAlgo = calcDepositReturn(poolInfo, fTokenBalance);
  if (redeemableAlgo < requiredAmount) {
    throw new Error('Insufficient fToken balance to cover disbursement');
  }

  const params = await algodClient.getTransactionParams().do();
  const txnGroup = await prepareWithdrawFromPool(
    algodClient,
    FOLKS_ALGO_POOL,
    requiredAmount,
    poolSignerAddr,
    params
  );

  return txnGroup;
}

/**
 * Get current effective APY from Folks Finance pool for frontend display.
 */
async function getFolksPoolAPY() {
  const algodClient = getAlgodClient();
  const poolInfo = await retrievePoolInfo(algodClient, FOLKS_ALGO_POOL);
  return calcDepositInterestRate(poolInfo); // returns annualized rate as bigint
}
```

**`oracle-worker/src/oracle.js`**

The oracle worker processes BullMQ jobs. Add two new job handlers: `DEPLOY_IDLE_CAPITAL` and `RECALL_FOR_DISBURSEMENT`. The existing `concurrency=1` design is ideal — it prevents race conditions between simultaneous deposit/withdraw operations.

```javascript
// oracle.js (additions to job processor)
worker.process('DEPLOY_IDLE_CAPITAL', async (job) => {
  const { idleAmount, signerAddr } = job.data;
  const txnGroup = await deployIdleCapital(idleAmount, signerAddr);
  // sign with oracle mnemonic (existing signing pattern)
  const signedTxns = signTxnGroup(txnGroup, oracleMnemonicAccount);
  await algodClient.sendRawTransaction(signedTxns).do();
  await waitForConfirmation(algodClient, txnGroup[0].txID());
});

worker.process('RECALL_FOR_DISBURSEMENT', async (job) => {
  const { requiredAmount, fTokenBalance, signerAddr } = job.data;
  const txnGroup = await recallCapitalForDisbursement(requiredAmount, fTokenBalance);
  const signedTxns = signTxnGroup(txnGroup, oracleMnemonicAccount);
  await algodClient.sendRawTransaction(signedTxns).do();
  await waitForConfirmation(algodClient, txnGroup[0].txID());
});
```

**`routes/pool.js`**

Add a new endpoint that returns effective APY (Folks base yield + Credencia loan yield blended):

```javascript
// GET /pool/apy
router.get('/apy', async (req, res) => {
  const folksAPY = await getFolksPoolAPY();
  const internalAPY = await getInternalLoanYield(); // existing rateEngine calculation
  const utilizationRatio = await getCurrentUtilization();

  // Blended APY: portion in Folks earns folksAPY, portion in loans earns internalAPY
  const blendedAPY = (utilizationRatio * internalAPY) + ((1 - utilizationRatio) * folksAPY);
  res.json({ folksAPY, internalAPY, blendedAPY, utilizationRatio });
});
```

**`frontend/src/pages/app/Lend.tsx`**

Surface the blended APY via TanStack Query. Replace or augment the static yield display with a live metric:

```tsx
const { data: apyData } = useQuery({
  queryKey: ['pool-apy'],
  queryFn: () => api.get('/pool/apy'),
  refetchInterval: 60_000, // refresh every minute
});

// In the yield card:
<div className="flex items-baseline gap-1">
  <span className="text-3xl font-bold">{formatPercent(apyData?.blendedAPY)}</span>
  <span className="text-sm text-muted-foreground">effective APY</span>
</div>
<div className="text-xs text-muted-foreground mt-1">
  {formatPercent(apyData?.folksAPY)} base (Folks Finance) +{' '}
  {formatPercent(apyData?.internalAPY)} loan yield
</div>
```

### Database Changes

Add a `folks_positions` table to track fToken balances and deployed amounts:

```sql
-- Migration 014: Folks Finance pool positions
CREATE TABLE folks_positions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  wallet_address TEXT NOT NULL REFERENCES users(wallet_address),
  f_token_balance BIGINT NOT NULL DEFAULT 0,   -- fALGO units held
  algo_deployed BIGINT NOT NULL DEFAULT 0,      -- microALGO currently in Folks
  last_updated TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  tx_id TEXT,
  CONSTRAINT positive_balance CHECK (f_token_balance >= 0)
);

CREATE INDEX idx_folks_positions_wallet ON folks_positions(wallet_address);
```

### Trigger Logic

The key design decision is **when** to deploy vs. hold. A recommended threshold-based approach:

```
DEPLOY trigger: idle ALGO in pool > 50% of total deposits AND no loans
               in PENDING_APPROVAL or APPROVED status
RECALL trigger: loan moves to DISBURSEMENT_QUEUED status in loan_applications
RECALL safety margin: recall 110% of loan amount to cover Folks withdrawal fees
```

The `job-worker/src/jobs.js` cron is the right place to run the idle capital check on a 5-minute interval.

### Risks & Mitigations

| Risk | Mitigation |
|---|---|
| Folks pool liquidity dries up mid-disbursement | Always maintain 20% of pool as raw ALGO (never fully deploy). Check `calcAvailableLiquidity` before every withdrawal. |
| fToken depegs (edge case) | Monitor `calcDepositReturn` — if ratio deviates >2% from 1:1, pause deployments and alert admin |
| Oracle worker crashes mid-deploy | BullMQ job retry logic + idempotency checks against `folks_positions` table |
| Testnet vs. Mainnet pool config | Use environment-gated pool config: `process.env.ALGORAND_NETWORK === 'mainnet' ? MainnetPools.ALGO : TestnetPools.ALGO` |

### Effort Estimate

| Task | Est. Days |
|---|---|
| SDK install + pool service functions | 1 |
| Oracle worker job handlers | 1 |
| Database migration + position tracking | 0.5 |
| Trigger logic in job worker | 1 |
| API endpoint + frontend APY display | 1 |
| Integration testing on testnet | 2 |
| **Total** | **6.5 days** |

---

## 2. xALGO for Treasury & Insurance Reserves

### Overview

**Priority: Medium-High | Effort: Low | Uplift: Medium**

Every repayment processed by Credencia splits 80% to the pool, 15% to an insurance fund, and 5% to the treasury. These 20% reserves currently sit as raw ALGO in designated wallets, doing nothing between loan cycles.

Folks Finance's `xALGO` (liquid governance token) is ALGO staked into the Algorand consensus layer via a smart contract. Holders earn staking rewards (~8-10% APY on Algorand Mainnet) and can convert back to ALGO at any time. Crucially, it is liquid — there is no unbonding period as with direct consensus participation.

This means Credencia's insurance and treasury reserves can passively compound at staking rate with no operational overhead and no liquidity risk.

### How It Fits Credencia's Architecture

The `services/treasury.js` module handles treasury disbursements. The `RepaymentEscrow` contract on-chain calls the 80/15/5 split. The backend's `services/repayment.js` records the split in the ledger.

The xALGO integration adds a single step after the repayment split: a conversion of the 15% + 5% allocations from ALGO to xALGO before they are stored. When reserves are needed (insurance payout or treasury expense), a conversion back to ALGO is triggered.

```
Repayment arrives → RepaymentEscrow splits
                         │
                         ├── 80% → Pool (existing)
                         │
                         ├── 15% → Insurance wallet
                         │            └── convertAlgoToXAlgoWhenImmediate()
                         │                → xALGO accrues staking rewards
                         │
                         └── 5% → Treasury wallet
                                      └── convertAlgoToXAlgoWhenImmediate()
                                          → xALGO accrues staking rewards
```

### SDK Functions Required

| Function | Purpose |
|---|---|
| `prepareImmediateStakeTransactions(algodClient, xAlgoAddr, sender, amount, minReceived, params)` | Build txn to stake ALGO → xALGO immediately |
| `prepareUnstakeTransactions(algodClient, xAlgoAddr, sender, xAlgoAmount, minReceived, params)` | Build txn to redeem xALGO → ALGO |
| `convertAlgoToXAlgoWhenImmediate(consensusState, algoAmount)` | Calculate expected xALGO for a given ALGO input |
| `convertXAlgoToAlgo(consensusState, xAlgoAmount)` | Calculate ALGO redeemable for a given xALGO balance |
| `getConsensusState(algodClient, consensusConfig)` | Read current xALGO:ALGO exchange rate and staking parameters |
| `TestnetConsensusConfig` / `MainnetConsensusConfig` | Pre-configured addresses for the xALGO consensus contract |

### Files to Modify

**`services/repayment.js`**

After recording the 15% and 5% splits in the ledger, enqueue conversion jobs:

```javascript
// services/repayment.js (addition after existing split logic)
const {
  convertAlgoToXAlgoWhenImmediate,
  getConsensusState,
  TestnetConsensusConfig
} = require('@folks-finance/algorand-sdk');

async function processRepaymentSplit(repaymentAmount, wallets) {
  // ... existing 80/15/5 split logic ...

  const insuranceAlloc = (repaymentAmount * 15n) / 100n;
  const treasuryAlloc  = (repaymentAmount * 5n) / 100n;

  // Enqueue xALGO conversion for both reserves via oracle worker
  await queue.add('CONVERT_TO_XALGO', {
    wallet: wallets.insurance,
    amount: insuranceAlloc,
    purpose: 'insurance'
  });

  await queue.add('CONVERT_TO_XALGO', {
    wallet: wallets.treasury,
    amount: treasuryAlloc,
    purpose: 'treasury'
  });
}
```

**`services/treasury.js`**

Add functions for converting reserves and tracking xALGO balance:

```javascript
// services/treasury.js (additions)
const {
  prepareImmediateStakeTransactions,
  prepareUnstakeTransactions,
  getConsensusState,
  convertXAlgoToAlgo,
  TestnetConsensusConfig
} = require('@folks-finance/algorand-sdk');

const CONSENSUS_CONFIG = process.env.ALGORAND_NETWORK === 'mainnet'
  ? MainnetConsensusConfig
  : TestnetConsensusConfig;

async function stakeReservesAsXAlgo(walletAddr, algoAmount) {
  const algodClient = getAlgodClient();
  const consensusState = await getConsensusState(algodClient, CONSENSUS_CONFIG);

  const expectedXAlgo = convertAlgoToXAlgoWhenImmediate(consensusState, algoAmount);
  const minReceived = (expectedXAlgo * 99n) / 100n; // 1% slippage tolerance

  const params = await algodClient.getTransactionParams().do();
  const txnGroup = await prepareImmediateStakeTransactions(
    algodClient,
    CONSENSUS_CONFIG.xAlgoId,
    walletAddr,
    algoAmount,
    minReceived,
    params
  );
  return txnGroup;
}

async function unstakeReservesToAlgo(walletAddr, xAlgoAmount) {
  const algodClient = getAlgodClient();
  const consensusState = await getConsensusState(algodClient, CONSENSUS_CONFIG);

  const expectedAlgo = convertXAlgoToAlgo(consensusState, xAlgoAmount);
  const minReceived = (expectedAlgo * 99n) / 100n;

  const params = await algodClient.getTransactionParams().do();
  const txnGroup = await prepareUnstakeTransactions(
    algodClient,
    CONSENSUS_CONFIG.xAlgoId,
    walletAddr,
    xAlgoAmount,
    minReceived,
    params
  );
  return txnGroup;
}

async function getReservesValueInAlgo(walletAddr) {
  const algodClient = getAlgodClient();
  const consensusState = await getConsensusState(algodClient, CONSENSUS_CONFIG);
  const xAlgoBalance = await getXAlgoBalance(walletAddr, algodClient);
  return convertXAlgoToAlgo(consensusState, xAlgoBalance);
}
```

**`oracle-worker/src/oracle.js`**

```javascript
worker.process('CONVERT_TO_XALGO', async (job) => {
  const { wallet, amount, purpose } = job.data;
  const txnGroup = await stakeReservesAsXAlgo(wallet, amount);
  const signedTxns = signTxnGroup(txnGroup, oracleMnemonicAccount);
  await algodClient.sendRawTransaction(signedTxns).do();

  // Record in DB
  await supabase.from('treasury_accounts').upsert({
    wallet_address: wallet,
    xalgo_balance: newXAlgoBalance,
    last_staked_at: new Date().toISOString(),
    purpose
  });
});
```

### Database Changes

Extend `treasury_accounts` (already exists from migration 006):

```sql
-- Migration 015: Add xALGO tracking to treasury_accounts
ALTER TABLE treasury_accounts
  ADD COLUMN xalgo_balance BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN algo_value_at_stake BIGINT,          -- snapshot ALGO value when staked
  ADD COLUMN last_staked_at TIMESTAMPTZ,
  ADD COLUMN total_yield_earned BIGINT NOT NULL DEFAULT 0;
```

### Admin Dashboard Impact

The existing `admin/AdminUsers.tsx` and planned analytics dashboard (from audit report Priority 3 enhancements) can surface:

- Total insurance fund value (in both xALGO and ALGO equivalent)
- Total treasury value
- Accumulated staking yield (difference between `algo_value_at_stake` and current `convertXAlgoToAlgo` output)
- Staking yield APY (calculated over time)

This gives the admin a live treasury health view that currently doesn't exist in the platform.

### Risks & Mitigations

| Risk | Mitigation |
|---|---|
| xALGO liquidity crunch (can't redeem ALGO quickly) | Keep a 30% raw ALGO buffer in insurance wallet; only stake 70% as xALGO |
| Consensus contract upgrade by Folks Finance | Pin to a specific `ConsensusConfig` version; add monitoring alert if contract IDs change |
| Slippage on large conversions | Use `convertAlgoToXAlgoWhenImmediate` to preview rate; abort if slippage > 1.5% |
| Oracle mnemonic compromise | xALGO is held in the same oracle-controlled wallet — this risk already exists for raw ALGO; xALGO doesn't add new exposure |

### Effort Estimate

| Task | Est. Days |
|---|---|
| SDK staking functions in treasury service | 0.5 |
| Oracle worker job handler | 0.5 |
| Hook into repayment.js split logic | 0.5 |
| DB migration + balance tracking | 0.5 |
| Admin dashboard xALGO display | 1 |
| Integration testing | 1 |
| **Total** | **4 days** |

---

## 3. Interest Rate Engine Replacement

### Overview

**Priority: Medium | Effort: Low | Uplift: Medium**

Credencia's `services/rateEngine.js` implements custom interest rate calculations. The Folks Finance SDK exports a comprehensive set of audited, battle-tested rate calculation functions that power a live DeFi protocol with real economic value at stake. These are not utility helpers — they are production financial math that has been reviewed and validated on Algorand Mainnet.

Replacing or cross-validating Credencia's custom engine with Folks Finance's functions eliminates a category of financial calculation bugs and gives the rate model a formal, documented basis.

### SDK Functions Available

The SDK exposes the following rate calculation functions, all of which map directly to concepts Credencia already uses:

**Utilization & Borrow Rates**

| SDK Function | Credencia Equivalent | Purpose |
|---|---|---|
| `calcUtilisationRatio(poolInfo)` | Custom util calc in rateEngine.js | Total borrows / total deposits |
| `calcBorrowUtilisationRatio(loanInfo)` | Per-loan utilization check | Loan value / collateral value |
| `calcVariableBorrowInterestRate(poolInfo)` | Variable rate formula | Rate based on pool utilization kink model |
| `calcStableBorrowInterestRate(poolInfo)` | Stable rate formula | Fixed-ish rate for stable loan types |
| `calcOverallBorrowInterestRate(poolInfo)` | Blended rate | Weighted average across loan types |

**Deposit & Yield Rates**

| SDK Function | Credencia Equivalent | Purpose |
|---|---|---|
| `calcDepositInterestRate(poolInfo)` | Lender APY calc | Deposit yield = borrow rate × utilization |
| `calcDepositInterestIndex(poolInfo, timestamp)` | Accrual tracking | Compound interest index since last update |
| `calcBorrowInterestIndex(poolInfo, timestamp)` | Borrow accrual | Compound borrow index |

**Compounding Math**

| SDK Function | Purpose |
|---|---|
| `compoundEverySecond(rate, periods)` | Per-second compounding (high precision) |
| `compoundEveryHour(rate, periods)` | Per-hour compounding (lower gas cost equivalent) |

**Loan Health & LTV**

| SDK Function | Purpose |
|---|---|
| `calcLTVRatio(loanInfo)` | Loan-to-value ratio |
| `calcLiquidationMargin(loanInfo)` | Safety margin before liquidation threshold |
| `calcBorrowBalance(loanInfo, timestamp)` | Current outstanding borrow including accrued interest |

### Files to Modify

**`services/rateEngine.js`**

This file handles all rate calculations for Credencia. The approach is to replace the internal implementations with Folks Finance SDK calls while keeping the same function signatures, so callers in `routes/loans.js` and `routes/pool.js` don't change.

```javascript
// services/rateEngine.js — refactored with Folks Finance math
const {
  calcUtilisationRatio,
  calcVariableBorrowInterestRate,
  calcDepositInterestRate,
  calcDepositInterestIndex,
  calcBorrowInterestIndex,
  calcBorrowBalance,
  calcLTVRatio,
  compoundEverySecond,
  mulScale,
  ONE_16_DP // 1e16 — Folks Finance uses 16 decimal place fixed-point
} = require('@folks-finance/algorand-sdk');

/**
 * Calculate the interest rate for a new MSME loan.
 * Replaces Credencia's custom formula with Folks Finance's kink model.
 */
function calcLoanInterestRate(totalDeposits, totalBorrows, riskScore) {
  // Construct a minimal PoolInfo shape for the calc functions
  const poolInfo = buildPoolInfoFromState(totalDeposits, totalBorrows);

  const utilizationRatio = calcUtilisationRatio(poolInfo);
  const baseRate = calcVariableBorrowInterestRate(poolInfo);

  // Apply Credencia's risk-based spread on top of Folks' base rate
  // riskScore 0-1000: higher score = lower spread (creditworthy borrower)
  const riskSpread = calcRiskSpread(riskScore); // existing logic retained
  return baseRate + riskSpread;
}

/**
 * Calculate current outstanding balance for a loan including accrued interest.
 */
function calcOutstandingBalance(principal, interestRate, disbursedAt) {
  const secondsElapsed = BigInt(Math.floor((Date.now() - disbursedAt) / 1000));
  const interestIndex = calcBorrowInterestIndex(
    { borrowInterestRate: interestRate },
    secondsElapsed
  );
  // interestIndex is in ONE_16_DP scale
  return mulScale(principal, interestIndex, ONE_16_DP);
}

/**
 * Calculate effective APY for lenders based on current pool state.
 */
function calcLenderAPY(totalDeposits, totalBorrows) {
  const poolInfo = buildPoolInfoFromState(totalDeposits, totalBorrows);
  return calcDepositInterestRate(poolInfo);
}
```

**Helper: `buildPoolInfoFromState`**

Folks Finance calc functions accept a `PoolInfo` object. Credencia's pool state (from Supabase `deposits` and `loan_applications` tables) needs to be mapped into this shape:

```javascript
function buildPoolInfoFromState(totalDeposits, totalBorrows) {
  return {
    // Core pool values (microALGO as BigInt)
    totalDeposits: BigInt(totalDeposits),
    totalBorrows: BigInt(totalBorrows),

    // Rate model parameters — configurable, match Credencia's current model
    variableBorrowInterestRateModel: {
      optimalUtilisationRatio: BigInt('800000000000000000'), // 80% in 1e18
      variableBorrowInterestRateSlope1: BigInt('40000000000000000'), // 4%
      variableBorrowInterestRateSlope2: BigInt('600000000000000000'), // 60% above kink
      baseVariableBorrowInterestRate: BigInt('20000000000000000'), // 2% base
    },

    // Indexes (start at 1.0 in 1e16 scale for new deployments)
    variableBorrowInterestIndex: ONE_16_DP,
    depositInterestIndex: ONE_16_DP,
    latestUpdate: BigInt(Math.floor(Date.now() / 1000)),
  };
}
```

### Calibrating the Rate Model

Folks Finance uses a **two-slope utilization model** (standard in DeFi, pioneered by Aave). Credencia should tune the four parameters to reflect its MSME credit profile:

```
Interest Rate
     │          Slope 2 (steep)
     │                     /
     │                    /
     │    Slope 1        /
     │         /        /
     │        /        /
base +-------/--------/─────────────────> Utilization
             0%    optimal         100%
                   (80%)
```

Recommended starting parameters for MSME lending (higher risk than blue-chip DeFi):

| Parameter | Value | Reasoning |
|---|---|---|
| Base rate | 2% | Floor rate even at 0% utilization |
| Slope 1 | 6% | Gradual increase to kink point |
| Optimal utilization | 75% | MSME loans are illiquid; keep buffer higher than DeFi |
| Slope 2 | 80% | Steep disincentive to over-utilize (MSME default risk) |

### Parallel Validation Approach (Recommended)

Rather than a hard cutover, run both engines in parallel for 30 days and log discrepancies:

```javascript
// Validation mode: run both and compare
async function validateRateEngines(params) {
  const [legacyRate, folksRate] = await Promise.all([
    legacyRateEngine.calcLoanInterestRate(params),
    folksRateEngine.calcLoanInterestRate(params)
  ]);

  const discrepancy = Math.abs(legacyRate - folksRate) / legacyRate;
  if (discrepancy > 0.01) { // >1% difference
    await supabase.from('audit_log').insert({
      event: 'RATE_ENGINE_DISCREPANCY',
      legacy_rate: legacyRate,
      folks_rate: folksRate,
      discrepancy_pct: discrepancy,
      params
    });
  }

  // Use legacy rate for actual calculations during validation period
  return legacyRate;
}
```

### Risks & Mitigations

| Risk | Mitigation |
|---|---|
| Folks Finance precision model (1e16/1e18) differs from Credencia's current scale | Audit all BigInt conversions; write unit tests that compare specific input→output pairs against known-good values |
| Rate model parameters don't match MSME risk profile | Tune parameters gradually; start conservative (lower slope2, higher optimal utilization) |
| Compounding frequency change (if Credencia uses daily vs Folks' per-second) | `compoundEverySecond` is more accurate; existing loans should be grandfathered at old rate until maturity |

### Effort Estimate

| Task | Est. Days |
|---|---|
| Replace rateEngine.js implementations | 1 |
| Build PoolInfo adapter/mapper | 0.5 |
| Parameter calibration + documentation | 1 |
| Unit tests (parallel validation setup) | 1.5 |
| 30-day parallel run + discrepancy monitoring | 0 (passive) |
| **Total** | **4 days** |

---

## 4. Decentralized Oracle Price Feeds

### Overview

**Priority: Medium (Future-Facing) | Effort: Low-Medium | Uplift: Medium**

Credencia today is a single-asset platform (ALGO-denominated loans and deposits). The existing `oracle-worker` handles transaction signing, not price discovery. However, two development directions on the roadmap make price feeds imminently necessary:

1. **Multi-pool support** — Migration 010 added a `pools` table, signaling intent to support multiple asset pools (potentially USDC, other ASAs).
2. **Mainnet readiness** — On mainnet, ALGO/USD pricing is required for regulatory reporting, risk management, and potential stablecoin loan products.

Folks Finance maintains an `OracleAdapter` contract on Algorand that aggregates prices from multiple sources (Chainlink via oracle adapters, Pyth, and internal LP pricing). Their SDK provides direct read access and refresh capability.

### SDK Functions Required

| Function | Purpose |
|---|---|
| `getOraclePrices(algodClient, oracle, poolManagerInfo, pools)` | Read current on-chain prices for all registered assets |
| `prepareRefreshPricesInOracleAdapter(algodClient, oracle, sender, params)` | Build txn to trigger a price refresh in the oracle adapter |
| `calcAssetDollarValue(amount, assetDecimals, price)` | Convert an asset amount to USD value |
| `calcLPPrice(lpTokenPool, poolInfo, prices)` | Price LP tokens using underlying asset prices |
| `TestnetOracle` / `MainnetOracle` | Pre-configured oracle contract addresses |

### Current Oracle Worker vs. Proposed Extension

```
CURRENT oracle-worker:
  - Job: Sign Algorand transactions (KYC, credit score writes, loan ops)
  - No price feed capability

PROPOSED extension:
  - New job type: REFRESH_PRICE_FEED (runs every 5 minutes via job worker cron)
  - Reads getOraclePrices() on each cron tick
  - Stores ALGO/USD (and future ASA/USD) in Redis for sub-second API access
  - Triggers prepareRefreshPricesInOracleAdapter() if prices are stale (>5 min)
```

### Files to Modify

**`oracle-worker/src/oracle.js`**

```javascript
const {
  getOraclePrices,
  prepareRefreshPricesInOracleAdapter,
  calcAssetDollarValue,
  TestnetOracle,
  TestnetPools,
  ONE_10_DP
} = require('@folks-finance/algorand-sdk');

const ORACLE = process.env.ALGORAND_NETWORK === 'mainnet' ? MainnetOracle : TestnetOracle;

/**
 * Fetch current ALGO/USD price from Folks Finance oracle.
 * Returns price in USD with 10 decimal precision (Folks Finance standard).
 */
async function fetchAlgoUsdPrice() {
  const algodClient = getAlgodClient();
  const poolManagerInfo = await retrievePoolManagerInfo(algodClient, poolManagerAppId);

  const prices = await getOraclePrices(
    algodClient,
    ORACLE,
    poolManagerInfo,
    [TestnetPools.ALGO] // expand to [TestnetPools.ALGO, TestnetPools.USDC] for multi-asset
  );

  return prices; // OraclePrices map: assetId → { price, decimals, isVerified }
}

/**
 * Convert a microALGO loan amount to USD value.
 * Used for reporting and risk management.
 */
async function convertAlgoToUsd(microAlgoAmount) {
  const prices = await fetchAlgoUsdPrice();
  const algoPrice = prices[0]; // ALGO = asset ID 0 on Algorand
  return calcAssetDollarValue(microAlgoAmount, 6, algoPrice); // ALGO has 6 decimals
}
```

**`job-worker/src/jobs.js`**

Add a price refresh cron (this also refreshes on-chain prices if stale):

```javascript
// Every 5 minutes: refresh prices and cache in Redis
cron.schedule('*/5 * * * *', async () => {
  const prices = await fetchAlgoUsdPrice();

  // Cache in Redis for O(1) access by API routes
  await redis.setex('oracle:algo_usd_price', 300, JSON.stringify({
    price: prices[0].price.toString(),
    timestamp: Date.now(),
    isVerified: prices[0].isVerified
  }));

  // If price is stale on-chain (Folks oracle hasn't been updated recently),
  // submit a refresh transaction
  if (pricesAreStale(prices)) {
    await queue.add('REFRESH_ONCHAIN_ORACLE', {});
  }
});

// Oracle worker handles on-chain refresh
worker.process('REFRESH_ONCHAIN_ORACLE', async (job) => {
  const params = await algodClient.getTransactionParams().do();
  const txnGroup = await prepareRefreshPricesInOracleAdapter(
    algodClient, ORACLE, oracleSignerAddr, params
  );
  const signedTxns = signTxnGroup(txnGroup, oracleMnemonicAccount);
  await algodClient.sendRawTransaction(signedTxns).do();
});
```

**New API endpoint: `GET /oracle/price`**

```javascript
// routes/oracle.js (new file)
router.get('/price', async (req, res) => {
  const cached = await redis.get('oracle:algo_usd_price');
  if (cached) {
    return res.json(JSON.parse(cached));
  }
  // Cache miss: fetch live
  const prices = await fetchAlgoUsdPrice();
  res.json({ price: prices[0].price.toString(), source: 'folks-finance' });
});
```

### Multi-Asset Expansion Path

When multi-pool support is activated (migration 010 `pools` table), the price feed expands trivially:

```javascript
// Expand oracle queries to cover all active pools
const activePools = await supabase.from('pools').select('asset_id').eq('is_active', true);
const prices = await getOraclePrices(algodClient, ORACLE, poolManagerInfo, activePools);
```

### Risks & Mitigations

| Risk | Mitigation |
|---|---|
| Oracle manipulation / stale prices | `OraclePrice.isVerified` flag — reject unverified prices; use `latestUpdate` to check staleness |
| Folks Finance oracle downtime | Redis cache provides 5-minute buffer; fall back to CoinGecko API if cache is expired |
| Price precision mismatch (Folks uses 1e10) | Always use `calcAssetDollarValue` from SDK rather than manual division |

### Effort Estimate

| Task | Est. Days |
|---|---|
| Oracle service functions | 0.5 |
| Job worker price refresh cron | 0.5 |
| Redis caching layer | 0.5 |
| API endpoint | 0.5 |
| Multi-asset expansion (future) | 1 |
| Testing + staleness handling | 1 |
| **Total** | **4 days** |

---

## 5. Deposit Staking Rewards for Lenders

### Overview

**Priority: Medium | Effort: Medium | Uplift: Medium**

Folks Finance has a Deposit Staking module where holders of `fTokens` (receipt tokens from depositing into Folks Finance pools) can stake those fTokens into additional staking programs to earn `ALGO` or other ASA rewards on top of the base deposit yield.

If Integration 1 (Idle Pool Liquidity Yield) is implemented, Credencia's pool will hold fALGO (fTokens) when idle ALGO is deployed into Folks Finance. These fTokens can then be staked in Folks Finance's deposit staking programs, adding a third yield layer:

```
Lender yield stack:
  Layer 1: Credencia internal loan interest (existing)
  Layer 2: Folks Finance base deposit APY (Integration 1)
  Layer 3: Folks Finance deposit staking rewards (this integration)
```

This is a direct lender retention tool — it creates a meaningfully higher APY ceiling than any single-protocol platform can offer, without Credencia taking on additional credit risk.

### Dependency

**This integration depends on Integration 1 being implemented first.** The deposit staking module operates on fTokens — Credencia only holds fTokens if idle ALGO has been deployed into Folks Finance pools.

### SDK Functions Required

| Function | Purpose |
|---|---|
| `retrieveDepositStakingInfo(algodClient, depositStakingAppId)` | Read all active staking programs and their reward rates |
| `depositStakingProgramsInfo(depositStakingInfo)` | Parse staking program details (reward token, APY, lock period) |
| `prepareAddDepositStakingEscrow(algodClient, sender, depositStakingAppId, params)` | Create user's staking escrow account (one-time setup per user) |
| `prepareOptDepositStakingEscrowIntoAsset(...)` | Opt the escrow into receiving reward tokens |
| `prepareSyncStakeInDepositStakingEscrow(...)` | Sync staked fToken balance after pool deposits |
| `prepareClaimRewardsOfDepositStakingEscrow(...)` | Build txn to claim accumulated staking rewards |
| `retrieveUserDepositStakingLocalState(...)` | Read a user's current stake and unclaimed rewards |
| `userDepositStakingInfo(...)` | Compute human-readable staking stats for a wallet |
| `TestnetDepositStakingAppId` / `MainnetDepositStakingAppId` | Staking contract app IDs |

### Architecture for Credencia

Credencia's pool is operated by the oracle wallet (not individual user wallets). This means the staking escrow is controlled by the oracle, and rewards are distributed back to lenders proportionally via Credencia's share accounting system.

```
Oracle wallet holds fALGO
        │
        ▼
prepareAddDepositStakingEscrow() → oracle's staking escrow created
        │
        ▼
prepareSyncStakeInDepositStakingEscrow() → fALGO staked
        │
        ▼
Rewards accrue (ALGO or ASA tokens)
        │
        ▼
prepareClaimRewardsOfDepositStakingEscrow() → oracle claims rewards
        │
        ▼
Rewards distributed to lenders proportionally
(via existing share accounting in pool.js + ledger.js)
```

### Files to Modify

**`services/pool.js`**

Add staking lifecycle functions:

```javascript
const {
  retrieveDepositStakingInfo,
  depositStakingProgramsInfo,
  prepareAddDepositStakingEscrow,
  prepareSyncStakeInDepositStakingEscrow,
  prepareClaimRewardsOfDepositStakingEscrow,
  retrieveUserDepositStakingLocalState,
  userDepositStakingInfo,
  TestnetDepositStakingAppId
} = require('@folks-finance/algorand-sdk');

const STAKING_APP_ID = process.env.ALGORAND_NETWORK === 'mainnet'
  ? MainnetDepositStakingAppId
  : TestnetDepositStakingAppId;

/**
 * Initialize staking escrow for oracle wallet (one-time setup).
 */
async function setupStakingEscrow(oracleAddr) {
  const algodClient = getAlgodClient();
  const params = await algodClient.getTransactionParams().do();
  return prepareAddDepositStakingEscrow(
    algodClient,
    oracleAddr,
    STAKING_APP_ID,
    params
  );
}

/**
 * Stake all currently held fALGO into deposit staking program.
 * Called by oracle worker after a successful pool deposit.
 */
async function stakeFTokens(oracleAddr, fTokenAmount) {
  const algodClient = getAlgodClient();
  const params = await algodClient.getTransactionParams().do();
  return prepareSyncStakeInDepositStakingEscrow(
    algodClient,
    oracleAddr,
    STAKING_APP_ID,
    fTokenAmount,
    params
  );
}

/**
 * Claim accumulated staking rewards.
 * Called by job worker on a daily cron.
 */
async function claimStakingRewards(oracleAddr) {
  const algodClient = getAlgodClient();
  const params = await algodClient.getTransactionParams().do();

  const localState = await retrieveUserDepositStakingLocalState(
    algodClient,
    oracleAddr,
    STAKING_APP_ID
  );
  const stakingStats = userDepositStakingInfo(localState);

  // Only claim if rewards are worth the transaction fee
  if (stakingStats.unclaimedRewards < MIN_CLAIM_THRESHOLD) {
    return null;
  }

  return prepareClaimRewardsOfDepositStakingEscrow(
    algodClient,
    oracleAddr,
    STAKING_APP_ID,
    params
  );
}

/**
 * Get current staking APY for a given program.
 * Used for frontend APY breakdown display.
 */
async function getStakingAPY() {
  const algodClient = getAlgodClient();
  const stakingInfo = await retrieveDepositStakingInfo(algodClient, STAKING_APP_ID);
  const programs = depositStakingProgramsInfo(stakingInfo);
  // Return the first active program's APY (expand for multi-program later)
  return programs[0]?.rewardApy ?? 0n;
}
```

**`job-worker/src/jobs.js`**

Add daily reward claim cron:

```javascript
// Daily: claim staking rewards and distribute to lenders
cron.schedule('0 2 * * *', async () => { // 2 AM daily
  await queue.add('CLAIM_STAKING_REWARDS', {
    oracleAddr: config.ORACLE_WALLET_ADDRESS
  });
});

// After a pool deposit: sync fToken stake
eventBus.on('POOL_DEPOSIT_CONFIRMED', async ({ fTokenAmount, oracleAddr }) => {
  await queue.add('SYNC_STAKE', { fTokenAmount, oracleAddr });
});
```

### Reward Distribution to Lenders

When the oracle claims rewards from Folks Finance, those rewards need to be distributed proportionally to Credencia's lenders. The existing `services/ledger.js` (double-entry accounting) and share-based pool model handle this naturally:

```javascript
// In oracle worker, after CLAIM_STAKING_REWARDS job completes:
async function distributeRewardsToLenders(rewardAmount) {
  const totalShares = await getTotalPoolShares();
  const lenders = await supabase.from('deposits').select('wallet_address, shares');

  // Record as a pool yield event — increases share NAV for all holders
  await ledgerService.recordYieldEvent({
    amount: rewardAmount,
    source: 'folks_staking_rewards',
    totalShares,
    perShareIncrease: rewardAmount / totalShares
  });
}
```

### Frontend — APY Breakdown in `Lend.tsx`

Surface the three-layer yield stack transparently to lenders:

```tsx
// Lend.tsx — yield breakdown component
function YieldBreakdown({ apyData }) {
  return (
    <div className="space-y-2 p-4 rounded-lg border">
      <div className="flex justify-between text-sm">
        <span className="text-muted-foreground">Loan interest yield</span>
        <span>{formatPercent(apyData.loanYield)}</span>
      </div>
      <div className="flex justify-between text-sm">
        <span className="text-muted-foreground">Folks Finance base APY</span>
        <span>{formatPercent(apyData.folksBaseYield)}</span>
      </div>
      <div className="flex justify-between text-sm">
        <span className="text-muted-foreground">Staking boost</span>
        <span className="text-green-500">+{formatPercent(apyData.stakingBoost)}</span>
      </div>
      <div className="flex justify-between font-semibold border-t pt-2">
        <span>Effective APY</span>
        <span className="text-green-600">{formatPercent(apyData.totalAPY)}</span>
      </div>
    </div>
  );
}
```

### Database Changes

Track staking program enrollment and reward history:

```sql
-- Migration 016: Deposit staking tracking
CREATE TABLE staking_positions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  oracle_wallet TEXT NOT NULL,
  staking_app_id BIGINT NOT NULL,
  f_token_staked BIGINT NOT NULL DEFAULT 0,
  total_rewards_claimed BIGINT NOT NULL DEFAULT 0,
  last_claim_at TIMESTAMPTZ,
  is_active BOOLEAN NOT NULL DEFAULT true
);

CREATE TABLE staking_reward_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reward_amount BIGINT NOT NULL,
  reward_asset_id BIGINT NOT NULL DEFAULT 0, -- 0 = ALGO
  tx_id TEXT NOT NULL,
  distributed_to_lenders BOOLEAN NOT NULL DEFAULT false
);
```

### Risks & Mitigations

| Risk | Mitigation |
|---|---|
| Staking program ends or reward rate drops to zero | Monitor `depositStakingProgramsInfo` on each cron tick; auto-unstake if APY < threshold |
| Staking locks fTokens needed for pool withdrawals | Folks Finance deposit staking is non-custodial and withdrawable — `prepareWithdrawFromDepositStakingEscrow` can be called anytime |
| Reward token is an ASA (not ALGO) | SDK's `prepareOptDepositStakingEscrowIntoAsset` opts the escrow into the reward token; handle ASA-to-ALGO conversion via Tinyman if needed |
| Complexity overhead for lender reward accounting | Use the existing `ledger.js` double-entry system; staking rewards are just another credit event to the pool |

### Effort Estimate

| Task | Est. Days |
|---|---|
| Staking lifecycle functions in pool.js | 1.5 |
| Oracle worker staking job handlers | 1 |
| Reward distribution logic | 1 |
| Job worker cron + event hooks | 0.5 |
| DB migrations | 0.5 |
| Frontend APY breakdown | 1 |
| Integration testing | 2 |
| **Total** | **7.5 days** — requires Integration 1 first |

---

## 6. Implementation Roadmap

### Phased Delivery

| Phase | Integrations | Total Effort | Dependencies |
|---|---|---|---|
| **Phase 1** | Integration 3 (Rate Engine) | 4 days | None — standalone |
| **Phase 2** | Integration 1 (Idle Yield) | 6.5 days | Phase 1 recommended first |
| **Phase 3** | Integration 2 (xALGO Reserves) | 4 days | None — standalone |
| **Phase 4** | Integration 4 (Oracle Prices) | 4 days | None — standalone |
| **Phase 5** | Integration 5 (Deposit Staking) | 7.5 days | Integration 1 required |
| **Total** | All 5 integrations | ~26 days | — |

### Recommended Order

Start with Integration 3 (rate engine) as it has zero blockchain dependencies and directly improves financial correctness. Then Integration 1 (idle yield) as it delivers the most lender value. Then Integration 2 (xALGO) for reserve yield as it's low-effort and piggybacks on Integration 1's oracle worker patterns. Integration 4 (oracle prices) is a parallel track that enables future multi-asset work. Integration 5 (deposit staking) completes the yield stack but requires Integration 1 to be live first.

### Shared Infrastructure

All 5 integrations share one installation:

```bash
npm install @folks-finance/algorand-sdk
```

And one environment-aware config pattern used across all integrations:

```javascript
// config.js — add to existing config
const isMainnet = process.env.ALGORAND_NETWORK === 'mainnet';

module.exports = {
  // ... existing config ...
  folks: {
    algoPool: isMainnet ? MainnetPools.ALGO : TestnetPools.ALGO,
    oracle: isMainnet ? MainnetOracle : TestnetOracle,
    consensusConfig: isMainnet ? MainnetConsensusConfig : TestnetConsensusConfig,
    depositStakingAppId: isMainnet ? MainnetDepositStakingAppId : TestnetDepositStakingAppId,
    poolManagerAppId: isMainnet ? MainnetPoolManagerAppId : TestnetPoolManagerAppId,
  }
};
```

---

*Report generated: 2026-05-21 | SDK version: @folks-finance/algorand-sdk v0.2.5*
