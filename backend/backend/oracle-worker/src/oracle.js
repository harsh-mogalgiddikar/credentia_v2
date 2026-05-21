/**
 * Oracle Worker — Credencia CreditFlow
 *
 * Single-instance BullMQ worker consuming "oracle_tasks" queue.
 * This process holds the oracle wallet mnemonic and is the ONLY
 * process that signs and submits transactions to Algorand.
 *
 * Jobs:
 *   KYC_APPROVAL       — Write KYC status to KYCRegistry contract
 *   SCORE_UPDATE       — Write score delta to CreditScore contract
 *   LOAN_DISBURSEMENT  — Create loan on-chain + trigger pool disburse
 *
 * Phase 1 additions:
 *   - Idempotency guard: checks disbursement_tx_id before signing
 *   - Stores disbursement_tx_id, disbursement_at, due_date on completion
 *   - Writes ledger entry after every confirmed disbursement
 */

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });

// ── Startup env validation ──────────────────────────────────────────────────
const REQUIRED_ENV = ['ORACLE_MNEMONIC', 'SUPABASE_URL', 'SUPABASE_SERVICE_KEY'];
for (const key of REQUIRED_ENV) {
  if (!process.env[key]) {
    console.error(`[Oracle] FATAL: required env var ${key} is not set`);
    process.exit(1);
  }
}

const { Worker } = require('bullmq');
const Redis      = require('ioredis');
const algosdk    = require('algosdk');
const { createClient } = require('@supabase/supabase-js');

// Phase 1 — LedgerService
const ledger = require(path.resolve(__dirname, '../../api/src/services/ledger'));
// Phase 2A — WalletService (single signing authority)
const wallet = require(path.resolve(__dirname, '../../api/src/services/wallet'));
// Folks Finance Integrations — PoolService (idle capital + staking)
const poolSvc    = require(path.resolve(__dirname, '../../api/src/services/pool'));
// Folks Finance Integrations — TreasuryService (xALGO reserves)
const treasurySvc = require(path.resolve(__dirname, '../../api/src/services/treasury'));

// ── Config ──────────────────────────────────────────────────────────────────
const config = {
  redis: process.env.REDIS_URL || 'redis://localhost:6379',
  algod: {
    server: process.env.ALGOD_SERVER || 'https://testnet-api.algonode.cloud',
    token:  process.env.ALGOD_TOKEN  || '',
    port:   parseInt(process.env.ALGOD_PORT || '443'),
  },
  contracts: {
    kycRegistryAppId: parseInt(process.env.KYC_REGISTRY_APP_ID  || '0'),
    creditScoreAppId: parseInt(process.env.CREDIT_SCORE_APP_ID  || '0'),
    lendingPoolAppId: parseInt(process.env.LENDING_POOL_APP_ID  || '0'),
    loanManagerAppId: parseInt(process.env.LOAN_MANAGER_APP_ID  || '0'),
  },
  oracleMnemonic: process.env.ORACLE_MNEMONIC || '',
};

// ── Clients ─────────────────────────────────────────────────────────────────
const algod    = new algosdk.Algodv2(config.algod.token, config.algod.server, config.algod.port);
const redis    = new Redis(config.redis, { maxRetriesPerRequest: null });
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

// ── Oracle account — now delegated to WalletService ─────────────────────────
// WalletService caches the account and enforces per-txn caps.
// Direct use of oracleAccount.sk still works for ARC4 app calls (contract interactions).
let oracleAccount = null;
function getOracle() {
  if (!oracleAccount) {
    oracleAccount = wallet.oracleAccount; // Uses WalletService's cached account
    console.log(`[Oracle] Wallet loaded via WalletService: ${oracleAccount.addr.toString()}`);
  }
  return oracleAccount;
}

// ── ARC4 Encoding Helpers ────────────────────────────────────────────────────
function encodeUint8(n) {
  const buf = new Uint8Array(1);
  buf[0] = n & 0xFF;
  return buf;
}
function encodeUint64(n)      { return algosdk.encodeUint64(n); }
function encodeAddress(addr)  { return algosdk.decodeAddress(addr).publicKey; }
function getSelector(sig)     { return algosdk.ABIMethod.fromSignature(sig).getSelector(); }

// ── Transaction Helpers ──────────────────────────────────────────────────────
async function signAndSubmit(txn) {
  const oracle    = getOracle();
  const signedTxn = txn.signTxn(oracle.sk);
  await algod.sendRawTransaction(signedTxn).do();
  const txId   = txn.txID();
  console.log(`[Oracle] Submitted txn: ${txId}`);
  const result = await algosdk.waitForConfirmation(algod, txId, 12);
  console.log(`[Oracle] Confirmed in round ${result['confirmed-round']}`);
  return { txId, confirmedRound: result['confirmed-round'] };
}

async function signAndSubmitGroup(txns) {
  const oracle     = getOracle();
  const grouped    = algosdk.assignGroupID(txns);
  const signedTxns = grouped.map(txn => txn.signTxn(oracle.sk));
  await algod.sendRawTransaction(signedTxns).do();
  const txId   = grouped[0].txID();
  console.log(`[Oracle] Submitted group txn: ${txId}`);
  const result = await algosdk.waitForConfirmation(algod, txId, 12);
  console.log(`[Oracle] Group confirmed in round ${result['confirmed-round']}`);
  return { txId, confirmedRound: result['confirmed-round'] };
}

async function makeAppCallTxn(appId, appArgs = [], accounts = [], foreignApps = [], boxes = []) {
  const oracle          = getOracle();
  const suggestedParams = await algod.getTransactionParams().do();
  return algosdk.makeApplicationNoOpTxnFromObject({
    sender:      oracle.addr.toString(),
    appIndex:    appId,
    appArgs,
    accounts,
    foreignApps,
    boxes,
    suggestedParams,
  });
}

async function makePaymentTxn(to, amount) {
  const oracle          = getOracle();
  const suggestedParams = await algod.getTransactionParams().do();
  return algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender:   oracle.addr.toString(),
    receiver: to,
    amount,
    suggestedParams,
  });
}

function getAppAddress(appId) {
  return algosdk.getApplicationAddress(appId);
}

// ── Job Processors ────────────────────────────────────────────────────────────

async function handleKycApproval(data) {
  const { address, role } = data;
  console.log(`[Oracle] KYC approval for ${address}, role=${role}`);
  const appId = config.contracts.kycRegistryAppId;
  if (!appId) throw new Error('KYC_REGISTRY_APP_ID not configured');

  const roleMap = { lender: 2, borrower: 1, both: 3 };
  const roleNum = roleMap[role] || 1;

  const selector   = getSelector('register(address,uint8,byte[32])void');
  const addressArg = encodeAddress(address);
  const roleArg    = encodeUint8(roleNum);
  const kycHash    = new Uint8Array(32);
  const boxName    = Buffer.concat([Buffer.from('kyc_'), Buffer.from(encodeAddress(address))]);
  const boxes      = [{ appIndex: appId, name: boxName }];
  const appCallTxn = await makeAppCallTxn(appId, [selector, addressArg, roleArg, kycHash], [address], [], boxes);

  let result;
  try {
    result = await signAndSubmit(appCallTxn);
  } catch (err) {
    if (err.message && err.message.includes('box')) {
      console.log('[Oracle] Box MBR required — sending pay + app_call group');
      const appAddr   = getAppAddress(appId);
      const BOX_MBR   = 2500 + 400 * (4 + 32 + 42);
      const payTxn    = await makePaymentTxn(appAddr.toString(), BOX_MBR);
      const appCall2  = await makeAppCallTxn(appId, [selector, addressArg, roleArg, kycHash], [address], [], boxes);
      result = await signAndSubmitGroup([payTxn, appCall2]);
    } else {
      throw err;
    }
  }

  await supabase.from('users')
    .update({ kyc_status: 'verified', kyc_tier: 1 })
    .eq('wallet_address', address);

  console.log(`[Oracle] KYC approved on-chain: ${result.txId}`);
  return result;
}

async function handleScoreUpdate(data) {
  const { address, action, delta } = data;
  console.log(`[Oracle] Score update for ${address}: ${action} delta=${delta}`);
  const appId = config.contracts.creditScoreAppId;
  if (!appId) throw new Error('CREDIT_SCORE_APP_ID not configured');

  const methodSig  = action === 'increase'
    ? 'increase_score(address,uint64)void'
    : 'decrease_score(address,uint64)void';
  const selector   = getSelector(methodSig);
  const addressArg = encodeAddress(address);
  const deltaArg   = encodeUint64(delta);
  const boxName    = Buffer.concat([Buffer.from('score_'), Buffer.from(encodeAddress(address))]);
  const boxes      = [{ appIndex: appId, name: boxName }];
  const txn        = await makeAppCallTxn(appId, [selector, addressArg, deltaArg], [address], [], boxes);
  const result     = await signAndSubmit(txn);

  console.log(`[Oracle] Score updated on-chain: ${result.txId}`);
  return result;
}

async function handleLoanDisbursement(data) {
  const { loanId, walletAddress, amountMicroAlgo } = data;
  console.log(`[Oracle] Loan disbursement: loan=${loanId} borrower=${walletAddress} amount=${amountMicroAlgo}`);

  // ── Phase 1: Idempotency guard — never double-disburse ──────────────────
  const { data: currentLoan } = await supabase
    .from('loan_applications')
    .select('status, disbursement_tx_id')
    .eq('id', loanId)
    .single();

  if (currentLoan && currentLoan.disbursement_tx_id) {
    console.log(`[Oracle] Loan ${loanId} already disbursed (${currentLoan.disbursement_tx_id}) — skipping`);
    return { loanId, skipped: true, reason: 'already_disbursed', txId: currentLoan.disbursement_tx_id };
  }
  if (currentLoan && ['active', 'repaid', 'defaulted'].includes(currentLoan.status)) {
    console.log(`[Oracle] Loan ${loanId} in terminal state '${currentLoan.status}' — skipping`);
    return { loanId, skipped: true, reason: 'terminal_state' };
  }
  // ── End idempotency guard ─────────────────────────────────────────────────

  const loanManagerAppId = config.contracts.loanManagerAppId;
  const lendingPoolAppId = config.contracts.lendingPoolAppId;
  let txId;
  let disbursedVia;

  // ── Path 1: LoanManager.disburse(address, uint64) → LendingPool sends ALGO ──
  if (loanManagerAppId && lendingPoolAppId) {
    try {
      const selector   = getSelector('disburse(address,uint64)void');
      const addressArg = encodeAddress(walletAddress);
      const amountArg  = encodeUint64(amountMicroAlgo);
      const boxName    = Buffer.concat([Buffer.from('loan_'), Buffer.from(encodeAddress(walletAddress))]);
      const txn        = await makeAppCallTxn(
        loanManagerAppId,
        [selector, addressArg, amountArg],
        [walletAddress],
        [lendingPoolAppId],
        [{ appIndex: loanManagerAppId, name: boxName }],
      );
      const result  = await signAndSubmit(txn);
      txId          = result.txId;
      disbursedVia  = 'LoanManager';
      console.log(`[Oracle] Disbursed via LoanManager: ${txId}`);
    } catch (err) {
      console.warn(`[Oracle] LoanManager.disburse() failed (${err.message}), falling back to direct payment`);
    }
  }

  // ── Path 2: Fallback — use WalletService.oraclePay (Phase 2A) ──
  if (!txId) {
    try {
      console.log(`[Oracle] Fallback: WalletService direct payment ${amountMicroAlgo} µALGO → ${walletAddress}`);
      const result = await wallet.oraclePay({
        to:          walletAddress,
        amountMicro: amountMicroAlgo,
        memo:        `Credencia loan ${loanId}`,
        loanId,
      });
      txId        = result.txId;
      disbursedVia = 'oracle-direct';
      console.log(`[Oracle] Disbursed via WalletService: ${txId}`);
    } catch (payErr) {
      console.error(`[Oracle] WalletService payment failed: ${payErr.message}`);
      await supabase.from('loan_applications')
        .update({ status: 'approved' })
        .eq('id', loanId);
      throw payErr;
    }
  }

  // ── Phase 1: Mark loan active, store disbursement_tx_id + due_date ───────
  const dueDate = new Date();
  dueDate.setDate(dueDate.getDate() + (data.tenureDays || 30));

  await supabase.from('loan_applications')
    .update({
      status:             'active',
      disbursement_tx_id: txId,
      disbursement_at:    new Date().toISOString(),
      due_date:           dueDate.toISOString(),
      amount_owed:        amountMicroAlgo,
    })
    .eq('id', loanId);

  // ── Phase 1: Write ledger entry (non-blocking — never fails the job) ─────
  try {
    await ledger.loanDisbursed(loanId, amountMicroAlgo);
  } catch (ledgerErr) {
    console.error(`[Oracle] Ledger write failed for loan ${loanId}:`, ledgerErr.message);
    // Reconciliation will catch discrepancy — do NOT fail the disbursement job
  }

  console.log(`[Oracle] Loan ${loanId} marked active. Disbursed via ${disbursedVia}: ${txId}`);
  return { loanId, status: 'active', txId, disbursedVia };
}

// ── Folks Finance Job Processors ────────────────────────────────────────────

/**
 * Integration 1: Deploy idle ALGO from Credencia pool into Folks Finance fALGO pool.
 * Signs and submits the unsigned txn group returned by poolSvc.deployIdleCapital().
 * On success, upserts oracle's fALGO position in `folks_positions`.
 */
async function handleDeployIdleCapital(data) {
  const { idleAmount, signerAddr } = data;
  console.log(`[Oracle] DEPLOY_IDLE_CAPITAL: ${idleAmount} µALGO → Folks Finance`);

  const oracle   = getOracle();
  const txnGroup = await poolSvc.deployIdleCapital(idleAmount, signerAddr || oracle.addr.toString());

  const { txId } = await signAndSubmitGroup(txnGroup);

  // Track fALGO position in database
  await supabase.from('folks_positions').upsert({
    wallet_address: signerAddr || oracle.addr.toString(),
    algo_deployed:  idleAmount,
    last_updated:   new Date().toISOString(),
    tx_id:          txId,
  }, { onConflict: 'wallet_address' });

  console.log(`[Oracle] DEPLOY_IDLE_CAPITAL confirmed: ${txId}`);
  return { txId, idleAmount };
}

/**
 * Integration 1: Recall ALGO from Folks Finance pool before a loan disbursement.
 * Signs and submits the withdrawal txn group. Updates `folks_positions` record.
 */
async function handleRecallForDisbursement(data) {
  const { requiredAmount, fTokenBalance, signerAddr } = data;
  console.log(`[Oracle] RECALL_FOR_DISBURSEMENT: need ${requiredAmount} µALGO, fToken balance=${fTokenBalance}`);

  const oracle   = getOracle();
  const addr     = signerAddr || oracle.addr.toString();
  const txnGroup = await poolSvc.recallCapitalForDisbursement(requiredAmount, fTokenBalance, addr);

  const { txId } = await signAndSubmitGroup(txnGroup);

  // Reset fALGO position after full recall
  await supabase.from('folks_positions').upsert({
    wallet_address: addr,
    f_token_balance: 0,
    algo_deployed:   0,
    last_updated:    new Date().toISOString(),
    tx_id:           txId,
  }, { onConflict: 'wallet_address' });

  console.log(`[Oracle] RECALL_FOR_DISBURSEMENT confirmed: ${txId}`);
  return { txId, requiredAmount };
}

/**
 * Integration 2: Stake treasury/insurance ALGO allocation as xALGO.
 * Signs and submits the staking txn group built by treasurySvc.stakeReservesAsXAlgo().
 * Updates treasury_accounts with new xALGO balance.
 */
async function handleConvertToXAlgo(data) {
  const { wallet: walletAddr, amount, purpose, repaymentId } = data;
  console.log(`[Oracle] CONVERT_TO_XALGO: ${amount} µALGO → xALGO (${purpose})`);

  if (!amount || amount <= 0) {
    console.warn('[Oracle] CONVERT_TO_XALGO: amount is zero or missing, skipping');
    return { skipped: true };
  }

  const oracle   = getOracle();
  const addr     = walletAddr || oracle.addr.toString();
  const txnGroup = await treasurySvc.stakeReservesAsXAlgo(addr, amount);

  const { txId } = await signAndSubmitGroup(txnGroup);

  // Read post-transaction xALGO balance
  const newXAlgoValue = await treasurySvc.getReservesValueInAlgo(addr);

  // Update treasury_accounts with new xALGO position
  await supabase.from('treasury_accounts').upsert({
    wallet_address:     addr,
    xalgo_balance:      Number(newXAlgoValue),
    algo_value_at_stake: amount,
    last_staked_at:     new Date().toISOString(),
    purpose,
  }, { onConflict: 'wallet_address' });

  console.log(`[Oracle] CONVERT_TO_XALGO confirmed: ${txId} (${purpose})`);
  return { txId, amount, purpose };
}

/**
 * Integration 2: Redeem xALGO back to ALGO when reserves are needed.
 * Signs and submits the unstaking txn group. Updates treasury_accounts.
 */
async function handleUnstakeXAlgo(data) {
  const { wallet: walletAddr, xAlgoAmount, purpose } = data;
  console.log(`[Oracle] UNSTAKE_XALGO: ${xAlgoAmount} xALGO → ALGO (${purpose})`);

  const oracle   = getOracle();
  const addr     = walletAddr || oracle.addr.toString();
  const txnGroup = await treasurySvc.unstakeReservesToAlgo(addr, xAlgoAmount);

  const { txId } = await signAndSubmitGroup(txnGroup);

  // Reset xALGO balance in treasury_accounts after redemption
  await supabase.from('treasury_accounts').upsert({
    wallet_address: addr,
    xalgo_balance:  0,
    last_staked_at: new Date().toISOString(),
    purpose,
  }, { onConflict: 'wallet_address' });

  console.log(`[Oracle] UNSTAKE_XALGO confirmed: ${txId}`);
  return { txId, xAlgoAmount };
}

/**
 * Integration 5: Stake oracle's fALGO tokens into the Folks Finance deposit
 * staking program for additional staking rewards on top of base deposit yield.
 * Called after a successful DEPLOY_IDLE_CAPITAL job.
 */
async function handleSyncStake(data) {
  const { fTokenAmount, oracleAddr } = data;
  console.log(`[Oracle] SYNC_STAKE: staking ${fTokenAmount} fALGO`);

  const oracle   = getOracle();
  const addr     = oracleAddr || oracle.addr.toString();
  const txnGroup = await poolSvc.stakeFTokens(addr, fTokenAmount);

  if (!txnGroup) {
    console.log('[Oracle] SYNC_STAKE: no txnGroup returned, skipping');
    return { skipped: true };
  }

  const { txId } = await signAndSubmitGroup(txnGroup);

  // Update staking_positions table
  await supabase.from('staking_positions').upsert({
    oracle_wallet:  addr,
    staking_app_id: 0, // populated from config in DB trigger if needed
    f_token_staked: fTokenAmount,
    is_active:      true,
  }, { onConflict: 'oracle_wallet' });

  console.log(`[Oracle] SYNC_STAKE confirmed: ${txId}`);
  return { txId, fTokenAmount };
}

/**
 * Integration 5: Claim accumulated staking rewards from the Folks Finance
 * deposit staking program and distribute them proportionally to all lenders.
 */
async function handleClaimStakingRewards(data) {
  const { oracleAddr } = data;
  console.log(`[Oracle] CLAIM_STAKING_REWARDS for ${oracleAddr}`);

  const oracle = getOracle();
  const addr   = oracleAddr || oracle.addr.toString();

  // claimStakingRewards returns null if below minimum threshold
  const txnGroup = await poolSvc.claimStakingRewards(addr);
  if (!txnGroup) {
    console.log('[Oracle] CLAIM_STAKING_REWARDS: below threshold — no claim needed');
    return { skipped: true, reason: 'below_threshold' };
  }

  const { txId } = await signAndSubmitGroup(txnGroup);

  // Read the actual on-chain reward amount from the confirmed transaction
  // (Approximate: use MIN_CLAIM_THRESHOLD as a lower bound until indexer support)
  const claimedAmount = data.estimatedReward || 100_000; // µALGO

  // Record reward claim event in database
  await supabase.from('staking_reward_events').insert({
    claimed_at:            new Date().toISOString(),
    reward_amount:         claimedAmount,
    reward_asset_id:       0, // 0 = ALGO
    tx_id:                 txId,
    distributed_to_lenders: false,
  });

  // Distribute rewards to lenders via pool yield mechanism
  await poolSvc.distributeRewardsToLenders(claimedAmount, txId);

  // Mark as distributed
  await supabase.from('staking_reward_events')
    .update({ distributed_to_lenders: true })
    .eq('tx_id', txId);

  console.log(`[Oracle] CLAIM_STAKING_REWARDS confirmed: ${txId} — distributed ${claimedAmount} µALGO to lenders`);
  return { txId, claimedAmount };
}

// ── Worker Setup ──────────────────────────────────────────────────────────────
const worker = new Worker(
  'oracle_tasks',
  async (job) => {
    console.log(`[Oracle] Processing job: ${job.name} (id=${job.id})`);
    switch (job.name) {
      case 'KYC_APPROVAL':
        return await handleKycApproval(job.data);
      case 'SCORE_UPDATE':
        return await handleScoreUpdate(job.data);
      case 'LOAN_DISBURSEMENT':
        return await handleLoanDisbursement(job.data);
      // ── Folks Finance: Integration 1 (Idle Capital) ──
      case 'DEPLOY_IDLE_CAPITAL':
        return await handleDeployIdleCapital(job.data);
      case 'RECALL_FOR_DISBURSEMENT':
        return await handleRecallForDisbursement(job.data);
      // ── Folks Finance: Integration 2 (xALGO Reserves) ──
      case 'CONVERT_TO_XALGO':
        return await handleConvertToXAlgo(job.data);
      case 'UNSTAKE_XALGO':
        return await handleUnstakeXAlgo(job.data);
      // ── Folks Finance: Integration 5 (Deposit Staking) ──
      case 'SYNC_STAKE':
        return await handleSyncStake(job.data);
      case 'CLAIM_STAKING_REWARDS':
        return await handleClaimStakingRewards(job.data);
      default:
        throw new Error(`Unknown job type: ${job.name}`);
    }
  },
  {
    connection:  redis,
    concurrency: 1,  // Single consumer — prevents nonce conflicts on Algorand
    limiter:     { max: 5, duration: 1000 },
  }
);

worker.on('completed', (job) => {
  console.log(`[Oracle] ✅ Job ${job.name} (${job.id}) completed`);
});
worker.on('failed', (job, err) => {
  console.error(`[Oracle] ❌ Job ${job.name} (${job.id}) failed: ${err.message}`);
  if (job.attemptsMade >= 3) {
    console.error(`[Oracle] 💀 Job ${job.name} moved to DLQ after ${job.attemptsMade} attempts`);
  }
});
worker.on('error', (err) => {
  console.error('[Oracle] Worker error:', err.message);
});

console.log('[Oracle] Worker started — listening on oracle_tasks queue');
console.log(`[Oracle] Contracts: KYC=${config.contracts.kycRegistryAppId}, Score=${config.contracts.creditScoreAppId}, Pool=${config.contracts.lendingPoolAppId}, Loans=${config.contracts.loanManagerAppId}`);
console.log(`[Oracle] Folks Finance: pool=${config.folks?.algoPool ? 'configured' : 'NOT SET'}, depositStaking=${config.folks?.depositStakingAppId || 'NOT SET'}, consensus=${config.folks?.consensusConfig ? 'configured' : 'NOT SET'}`);