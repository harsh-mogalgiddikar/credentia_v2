/**
 * Job Worker — Credencia CreditFlow
 *
 * Scalable BullMQ worker consuming "job_tasks" queue.
 * Handles background tasks that don't require blockchain signing:
 *
 *   NOTIFICATION_EMAIL    — Send email/webhook on loan events
 *   REPAYMENT_REMINDER    — 3-day-before-due reminders
 *   DEFAULT_CHECK         — Daily cron: scan active loans, flag overdue
 *
 * Folks Finance Integrations (added):
 *   PRICE_INDEX_SYNC      — 5-min cron: cache ALGO/USD oracle price in Redis
 *   IDLE_CAPITAL_CHECK    — 5-min cron: deploy idle pool ALGO into Folks Finance
 *   CLAIM_STAKING_REWARDS — Daily cron: claim deposit staking rewards
 */

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });

// Startup env validation — fail fast instead of silent DB failures
const REQUIRED_ENV = ['SUPABASE_URL', 'SUPABASE_SERVICE_KEY'];
for (const key of REQUIRED_ENV) {
  if (!process.env[key]) {
    console.error(`[Jobs] FATAL: required env var ${key} is not set`);
    process.exit(1);
  }
}

const { Worker, Queue } = require('bullmq');
const { runReconciliation } = require(path.resolve(__dirname, '../../api/src/services/reconciliation'));
const Redis = require('ioredis');
const { createClient } = require('@supabase/supabase-js');
// FIX 6: Event bus for LOAN_OVERDUE / LOAN_DEFAULTED events
const eventBus = require(path.resolve(__dirname, '../../api/src/services/eventBus'));
const { EVENT_TYPES, buildEvent } = require(path.resolve(__dirname, '../../api/src/events/schema'));

// Folks Finance: PoolService for idle capital checks + staking APY
const poolSvc = require(path.resolve(__dirname, '../../api/src/services/pool'));
// Folks Finance: Algorand client + config for oracle price feed
const { createAlgodClient } = require(path.resolve(__dirname, '../../api/src/algorand'));
const appConfig = require(path.resolve(__dirname, '../../api/src/config'));

// Folks Finance SDK imports (Integration 4: Oracle price feeds)
let getOraclePrices;
try {
  const folksSdk = require('@folks-finance/algorand-sdk');
  getOraclePrices = folksSdk.getOraclePrices;
} catch (err) {
  console.warn('[Jobs] @folks-finance/algorand-sdk not available — price feed cron will be skipped');
}

// Config

const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379', {
  maxRetriesPerRequest: null,
});

const supabase = createClient(
  process.env.SUPABASE_URL || '',
  process.env.SUPABASE_SERVICE_KEY || ''
);

// Reference to oracle queue for escalation (score updates on default)
const oracleQueue = new Queue('oracle_tasks', { connection: redis });

// Reference to own queue for cron scheduling
const jobQueue = new Queue('job_tasks', { connection: redis });

// Job Processors

async function handleNotification(data) {
  const { type, walletAddress, details } = data;
  console.log(`[Jobs] Notification: ${type} for ${walletAddress}`);
  console.log(`[Jobs]   Details: ${JSON.stringify(details)}`);
  return { notified: true, type, walletAddress };
}

async function handleRepaymentReminder(data) {
  const { loanId, walletAddress, dueDate } = data;
  console.log(`[Jobs] Repayment reminder: loan=${loanId} due=${dueDate} borrower=${walletAddress}`);
  return { reminded: true, loanId };
}

// FIX 1: handleDefaultCheck() REMOVED.
// It bypassed overdue state, grace_days, and the correct active→overdue→defaulted flow.
// The only default handler is now scanOverdueLoans() registered as OVERDUE_SCAN.

// Phase 3A: Proper overdue/default scanner using due_date + grace_days columns
async function scanOverdueLoans() {
  const now = new Date();
  let markedOverdue = 0;
  let markedDefault = 0;

  // ── Step 1: Active loans past due_date → overdue ─────────────────────────
  const { data: overdueLoans } = await supabase
    .from('loan_applications')
    .select('id, due_date, wallet_address')
    .eq('status', 'active')
    .lt('due_date', now.toISOString());

  for (const loan of (overdueLoans || [])) {
    const { error } = await supabase
      .from('loan_applications')
      .update({ status: 'overdue', overdue_since: loan.due_date })
      .eq('id', loan.id)
      .eq('status', 'active');

    if (!error) {
      markedOverdue++;
      console.log(`[Jobs] Loan ${loan.id} → overdue (was due ${loan.due_date})`);
      // FIX 6: Emit LOAN_OVERDUE event (non-blocking)
      eventBus.emit(buildEvent(EVENT_TYPES.LOAN_OVERDUE, {
        loanId:       loan.id,
        walletAddress: loan.wallet_address,
        dueDate:      loan.due_date,
        timestamp:    new Date().toISOString(),
      })).catch(() => {});
    }
  }

  // ── Step 2: Overdue loans past grace period → defaulted ──────────────────
  const { data: graceLoans } = await supabase
    .from('loan_applications')
    .select('id, overdue_since, grace_days, wallet_address, amount_algo')
    .eq('status', 'overdue');

  for (const loan of (graceLoans || [])) {
    const graceDays = loan.grace_days ?? 7;
    const graceEnd  = new Date(loan.overdue_since);
    graceEnd.setDate(graceEnd.getDate() + graceDays);

    if (now > graceEnd) {
      const { error } = await supabase
        .from('loan_applications')
        .update({ status: 'defaulted', defaulted_at: now.toISOString() })
        .eq('id', loan.id)
        .eq('status', 'overdue'); // optimistic lock

      if (!error) {
        markedDefault++;
        console.log(`[Jobs] Loan ${loan.id} → defaulted (grace expired ${graceEnd.toISOString()})`);

        // FIX 6: Emit LOAN_DEFAULTED event (non-blocking)
        eventBus.emit(buildEvent(EVENT_TYPES.LOAN_DEFAULTED, {
          loanId:        loan.id,
          walletAddress: loan.wallet_address,
          amountMicro:   loan.amount_algo,
          overdueSince:  loan.overdue_since,
          graceDays:     loan.grace_days ?? 7,
          timestamp:     new Date().toISOString(),
        })).catch(() => {});

        // Enqueue credit score penalty (-200)
        await oracleQueue.add('SCORE_UPDATE', {
          address:        loan.wallet_address,
          action:         'decrease',
          delta:          200,
          idempotencyKey: `default:${loan.id}:score`,
        }, { attempts: 3, backoff: { type: 'exponential', delay: 2000 } });
      }
    }
  }

  console.log(`[Jobs] Overdue scan complete: ${markedOverdue} → overdue, ${markedDefault} → defaulted`);
  return { markedOverdue, markedDefault };
}

// Phase 5B: Auto-underwriting scan
async function runAutoUnderwrite() {
  const autoUW    = require(path.resolve(__dirname, '../../api/src/services/autoUnderwriter'));
  const supabaseJ = require(path.resolve(__dirname, '../../api/src/supabase'));

  const { data: pendingLoans } = await supabaseJ
    .from('loan_applications')
    .select('*, users!inner(wallet_address, kyc_status, kyc_tier, role, is_blacklisted), risk_metrics(credit_score, defaulted_loans)')
    .eq('status', 'pending')
    .eq('capital_source', 'treasury')
    .is('pool_id', null)
    .order('created_at', { ascending: true })
    .limit(20);

  let approved = 0;
  let skipped  = 0;

  for (const loan of (pendingLoans || [])) {
    const user    = loan.users;
    const metrics = loan.risk_metrics?.[0] ?? null;
    const check   = await autoUW.canAutoApprove(loan, user, metrics);

    if (check.autoApprove) {
      const { error } = await supabaseJ
        .from('loan_applications')
        .update({
          status:           'approved',
          capital_source:   'treasury',
          treasury_portion: loan.amount_algo,
          pool_portion:     0,
        })
        .eq('id', loan.id)
        .eq('status', 'pending'); // optimistic lock

      if (!error) {
        await oracleQueue.add('LOAN_DISBURSEMENT', {
          loanId:          loan.id,
          walletAddress:   loan.wallet_address,
          amountMicroAlgo: loan.amount_algo,
          tenureDays:      loan.tenure_days,
          interestBps:     loan.interest_bps,
          idempotencyKey:  `loan:${loan.id}:auto:disburse`,
        }, { attempts: 3, backoff: { type: 'exponential', delay: 5000 } });

        console.log(`[AutoUW] Auto-approved loan ${loan.id} (${loan.amount_algo}µ ALGO)`);
        approved++;
      }
    } else {
      console.log(`[AutoUW] Loan ${loan.id} skipped: ${check.reasons.join('; ')}`);
      skipped++;
    }
  }

  console.log(`[AutoUW] Scan complete: ${approved} approved, ${skipped} skipped`);
  return { approved, skipped };
}

// Worker Setup

const worker = new Worker(
  'job_tasks',
  async (job) => {
    console.log(`[Jobs] Processing: ${job.name} (id=${job.id})`);

    switch (job.name) {
      case 'NOTIFICATION_EMAIL':
        return await handleNotification(job.data);
      case 'REPAYMENT_REMINDER':
        return await handleRepaymentReminder(job.data);
      // FIX 1: DEFAULT_CHECK case removed — OVERDUE_SCAN is the only default handler.
      case 'RECONCILIATION':
        return await runReconciliation();
      case 'ORACLE_BALANCE_CHECK': {
        const walletSvc = require(path.resolve(__dirname, '../../api/src/services/wallet'));
        return await walletSvc.checkOracleBalance();
      }
      case 'OVERDUE_SCAN':
        return await scanOverdueLoans();
      case 'AUTO_UNDERWRITE':
        return await runAutoUnderwrite();
      case 'SCORE_UPDATE': {
        // Phase 3B: Full recalc replaces delta-based scoring for consistency
        const riskSvc = require(path.resolve(__dirname, '../../api/src/services/riskEngine'));
        return await riskSvc.recalcScore(job.data.address);
      }

      // ── Folks Finance: Integration 4 (Price Feed) ──
      case 'PRICE_INDEX_SYNC':
        return await handlePriceIndexSync();

      // ── Folks Finance: Integration 1 (Idle Capital) ──
      case 'IDLE_CAPITAL_CHECK':
        return await handleIdleCapitalCheck();

      default:
        throw new Error(`Unknown job type: ${job.name}`);
    }
  },
  {
    connection: redis,
    concurrency: 5,
  }
);

worker.on('completed', (job, result) => {
  console.log(`[Jobs] ${job.name} (${job.id}) completed`);
});

worker.on('failed', (job, err) => {
  console.error(`[Jobs] ${job.name} (${job.id}) failed: ${err.message}`);
});

worker.on('error', (err) => {
  console.error('[Jobs] Worker error:', err.message);
});

// Cron: Daily default check
// Guard: BullMQ persists repeatable jobs in Redis. Check before adding to
// prevent duplicate registrations on process restarts.
(async () => {
  try {
    const existing = await jobQueue.getRepeatableJobs();
    // FIX 1: DEFAULT_CHECK cron permanently removed.
    // If a stale 'daily-default-check' job exists in Redis, remove it.
    const staleDefaultCheck = existing.find(j => j.key && j.key.includes('daily-default-check'));
    if (staleDefaultCheck) {
      await jobQueue.removeRepeatableByKey(staleDefaultCheck.key);
      console.log('[Jobs] FIX 1: Removed stale DEFAULT_CHECK cron from Redis');
    }

    // Phase 1: nightly reconciliation at 02:00 UTC
    const hasRecon = existing.some(j => j.key && j.key.includes('nightly-reconciliation'));
    if (!hasRecon) {
      await jobQueue.add('RECONCILIATION', {}, {
        repeat: { pattern: '0 2 * * *' },
        jobId: 'nightly-reconciliation',
        removeOnComplete: 100,
      });
      console.log('[Jobs] Cron: nightly reconciliation scheduled at 02:00 UTC');
    } else {
      console.log('[Jobs] Cron: nightly reconciliation already registered');
    }

    // Phase 2B: Oracle balance check every 6 hours
    const hasBalanceCheck = existing.some(j => j.key && j.key.includes('oracle-balance-check'));
    if (!hasBalanceCheck) {
      await jobQueue.add('ORACLE_BALANCE_CHECK', {}, {
        repeat:          { every: 6 * 60 * 60 * 1000 },
        jobId:           'oracle-balance-check',
        removeOnComplete: 50,
      });
      console.log('[Jobs] Cron: oracle balance check scheduled every 6h');
    } else {
      console.log('[Jobs] Cron: oracle balance check already registered');
    }

    // Phase 3A: Overdue loan scan daily at 06:00 UTC
    const hasOverdueScan = existing.some(j => j.key && j.key.includes('overdue-scan-daily'));
    if (!hasOverdueScan) {
      await jobQueue.add('OVERDUE_SCAN', {}, {
        repeat:           { cron: '0 6 * * *' },
        jobId:            'overdue-scan-daily',
        removeOnComplete: 50,
      });
      console.log('[Jobs] Cron: overdue scan scheduled daily at 06:00 UTC');
    } else {
      console.log('[Jobs] Cron: overdue scan already registered');
    }

    // Phase 5B: Auto-underwriting scan every 15 minutes (disabled by default)
    if (process.env.AUTO_UNDERWRITE === 'true') {
      const hasAutoUW = existing.some(j => j.key && j.key.includes('auto-underwrite'));
      if (!hasAutoUW) {
        await jobQueue.add('AUTO_UNDERWRITE', {}, {
          repeat:           { every: 15 * 60 * 1000 },
          jobId:            'auto-underwrite',
          removeOnComplete: 20,
        });
        console.log('[Jobs] Cron: auto-underwrite scheduled every 15 minutes');
      }
    } else {
      console.log('[Jobs] Auto-underwrite disabled (AUTO_UNDERWRITE != true)');
    }

    // Folks Finance: Price Index Sync (every 5m)
    const hasPriceSync = existing.some(j => j.key && j.key.includes('price-index-sync'));
    if (!hasPriceSync) {
      await jobQueue.add('PRICE_INDEX_SYNC', {}, {
        repeat: { every: 5 * 60 * 1000 },
        jobId: 'price-index-sync',
        removeOnComplete: 10,
      });
      console.log('[Jobs] Cron: price index sync scheduled every 5m');
    }

    // Folks Finance: Idle Capital Check (every 5m)
    const hasIdleCheck = existing.some(j => j.key && j.key.includes('idle-capital-check'));
    if (!hasIdleCheck) {
      await jobQueue.add('IDLE_CAPITAL_CHECK', {}, {
        repeat: { every: 5 * 60 * 1000 },
        jobId: 'idle-capital-check',
        removeOnComplete: 10,
      });
      console.log('[Jobs] Cron: idle capital check scheduled every 5m');
    }

    // Folks Finance: Staking Rewards Claim (daily at 02:00 UTC)
    const hasStakingClaim = existing.some(j => j.key && j.key.includes('staking-rewards-daily'));
    if (!hasStakingClaim) {
      await oracleQueue.add('CLAIM_STAKING_REWARDS', {
        oracleAddr: process.env.ORACLE_ADDRESS || process.env.PLATFORM_WALLET || '',
      }, {
        repeat: { pattern: '0 2 * * *' },
        jobId: 'staking-rewards-daily',
        removeOnComplete: 30,
        attempts: 3,
        backoff: { type: 'exponential', delay: 10000 },
      });
      console.log('[Jobs] Cron: staking rewards claim scheduled daily at 02:00 UTC');
    }
  } catch (err) {
    console.error('[Jobs] Failed to register cron job:', err.message);
  }
})();

console.log('[Jobs] Worker started — listening on job_tasks queue');

// ── Folks Finance: Job Processor Implementations ───────────────────────────

/**
 * Integration 4: Fetch ALGO/USD price from Folks Finance Oracle adapter
 * and cache it in Redis for 5 minutes. The API route /api/oracle/price reads from Redis.
 */
async function handlePriceIndexSync() {
  if (!getOraclePrices) {
    console.warn('[Jobs] PRICE_INDEX_SYNC: Folks SDK getOraclePrices not available — skipping');
    return { skipped: true };
  }

  try {
    const algodClient = createAlgodClient();
    const oracleConfig = appConfig.folks.oracle;
    if (!oracleConfig) {
      console.warn('[Jobs] PRICE_INDEX_SYNC: Folks oracle config not set — skipping');
      return { skipped: true };
    }

    const prices = await getOraclePrices(algodClient, oracleConfig);
    // Folks returns prices as BigInt in 1e14 fixed-point; convert to USD decimal
    const algoUsd = prices.ALGO ? Number(prices.ALGO) / 1e14 : null;

    if (algoUsd !== null && algoUsd > 0) {
      await redis.set('oracle:algo_usd_price', JSON.stringify({
        price: algoUsd,
        updatedAt: new Date().toISOString(),
        source: 'folks_finance_oracle',
      }), 'EX', 300); // TTL: 5 minutes

      console.log(`[Jobs] PRICE_INDEX_SYNC: ALGO/USD = $${algoUsd.toFixed(4)}`);
      return { algoUsd };
    } else {
      console.warn('[Jobs] PRICE_INDEX_SYNC: ALGO price not found in oracle response');
      return { skipped: true, reason: 'no_price' };
    }
  } catch (err) {
    console.error('[Jobs] PRICE_INDEX_SYNC failed:', err.message);
    return { error: err.message };
  }
}

/**
 * Integration 1: Check pool idle capital threshold.
 * If idle ALGO > 50% of total deposits AND no pending/approved loans exist,
 * queue a DEPLOY_IDLE_CAPITAL job to the oracle worker.
 */
async function handleIdleCapitalCheck() {
  try {
    // Get pool liquid cash (idle ALGO)
    const { data: pools } = await supabase
      .from('pools')
      .select('id, liquid_cash_micro, total_assets_micro, status')
      .eq('status', 'active')
      .limit(1);

    const pool = pools?.[0];
    if (!pool) {
      console.log('[Jobs] IDLE_CAPITAL_CHECK: no active pool — skipping');
      return { skipped: true };
    }

    const idleCash    = pool.liquid_cash_micro || 0;
    const totalAssets = pool.total_assets_micro || 0;

    if (totalAssets === 0 || idleCash === 0) {
      return { skipped: true, reason: 'zero_balance' };
    }

    const idleRatio = idleCash / totalAssets;

    // Check for pending/approved loans that will need capital soon
    const { data: pendingLoans } = await supabase
      .from('loan_applications')
      .select('id')
      .in('status', ['pending', 'approved'])
      .limit(1);

    if (pendingLoans && pendingLoans.length > 0) {
      console.log('[Jobs] IDLE_CAPITAL_CHECK: pending loans exist — keeping cash liquid');
      return { skipped: true, reason: 'pending_loans' };
    }

    // Deploy if > 50% of pool assets are idle
    if (idleRatio > 0.50) {
      // Deploy 80% of idle cash (keep 20% buffer for quick withdrawals)
      const deployAmount = Math.floor(idleCash * 0.80);
      const oracleAddr   = process.env.ORACLE_ADDRESS || process.env.PLATFORM_WALLET;

      if (!oracleAddr) {
        console.warn('[Jobs] IDLE_CAPITAL_CHECK: ORACLE_ADDRESS not set — skipping');
        return { skipped: true, reason: 'no_oracle_address' };
      }

      await oracleQueue.add('DEPLOY_IDLE_CAPITAL', {
        idleAmount: deployAmount,
        signerAddr: oracleAddr,
        poolId:     pool.id,
        idempotencyKey: `idle-deploy:${pool.id}:${new Date().toISOString().slice(0, 13)}`, // hourly dedup
      }, {
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
      });

      console.log(`[Jobs] IDLE_CAPITAL_CHECK: queued DEPLOY_IDLE_CAPITAL for ${deployAmount} µALGO (${(idleRatio * 100).toFixed(1)}% idle)`);
      return { deployed: true, deployAmount, idleRatio };
    }

    console.log(`[Jobs] IDLE_CAPITAL_CHECK: idle ratio ${(idleRatio * 100).toFixed(1)}% — below 50% threshold`);
    return { skipped: true, reason: 'below_threshold', idleRatio };
  } catch (err) {
    console.error('[Jobs] IDLE_CAPITAL_CHECK failed:', err.message);
    return { error: err.message };
  }
}
