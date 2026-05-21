'use strict';
/**
 * EventWorker — FIX 5: Consumer for the `financial-events` BullMQ queue.
 *
 * Previously this queue had no consumer, causing Redis memory to grow
 * indefinitely as events accumulated.
 *
 * Design:
 *   - Processes each event type with idempotent handlers
 *   - Marks event_log.processed = true on success
 *   - After 3 failures, moves to dead-letter (does NOT crash worker)
 *   - Event processing NEVER blocks financial operations (separate process)
 *
 * Event handlers in this initial implementation:
 *   LOAN_REPAID      → trigger score recalc
 *   LOAN_DEFAULTED   → write bad-debt ledger entry
 *   LOAN_OVERDUE     → log + future webhook hook
 *   POOL_YIELD       → log NAV update
 *   (all others)     → acknowledge + log only
 *
 * To add a new handler: add a case to processEvent() below.
 */

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });

const REQUIRED_ENV = ['SUPABASE_URL', 'SUPABASE_SERVICE_KEY'];
for (const key of REQUIRED_ENV) {
  if (!process.env[key]) {
    console.error(`[EventWorker] FATAL: ${key} not set`);
    process.exit(1);
  }
}

const { Worker, Queue } = require('bullmq');
const Redis             = require('ioredis');
const { createClient }  = require('@supabase/supabase-js');

const redis    = new Redis(process.env.REDIS_URL || 'redis://localhost:6379', { maxRetriesPerRequest: null });
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

// Reference to oracle queue for downstream jobs triggered by events
const oracleQueue = new Queue('oracle_tasks', { connection: redis });

// Dead-letter queue — events that fail 3 times land here for manual review
const dlqQueue = new Queue('financial-events-dlq', { connection: redis });

// ── Event Handlers ────────────────────────────────────────────────────────────

/**
 * LOAN_REPAID: Trigger a full credit score recalculation.
 * The actual recalc runs in oracle-worker (SCORE_UPDATE job).
 * This handler only enqueues the job — idempotent via idempotencyKey.
 */
async function handleLoanRepaid(payload) {
  console.log(`[EventWorker] LOAN_REPAID: loan=${payload.loanId} fully=${payload.isFullyRepaid}`);

  if (payload.isFullyRepaid) {
    // Full repayment → positive score recalc (oracle-worker handles the delta)
    await oracleQueue.add('SCORE_UPDATE', {
      address:        payload.walletAddress,
      action:         'increase',
      delta:          50,
      idempotencyKey: `event:repaid:${payload.loanId}:score`,
    }, {
      attempts:  3,
      backoff:   { type: 'exponential', delay: 2000 },
      jobId:     `score:repaid:${payload.loanId}`,  // deduplication
    });
    console.log(`[EventWorker] Score recalc enqueued for ${payload.walletAddress}`);
  }
}

/**
 * LOAN_DEFAULTED: Write bad-debt ledger entry.
 * Records LOAN_LOSSES debit so financial statements reflect write-off.
 */
async function handleLoanDefaulted(payload) {
  console.log(`[EventWorker] LOAN_DEFAULTED: loan=${payload.loanId} amount=${payload.amountMicro}`);

  if (payload.amountMicro > 0) {
    const ledger = require(path.resolve(__dirname, '../../api/src/services/ledger'));
    await ledger.loanDefaulted(payload.loanId, payload.amountMicro);
    console.log(`[EventWorker] Bad-debt ledger entry written for loan=${payload.loanId}`);
  }
}

/**
 * LOAN_OVERDUE: Log + future webhook/notification hook.
 * Currently: log only. Extend to push notification/webhook here.
 */
async function handleLoanOverdue(payload) {
  console.log(`[EventWorker] LOAN_OVERDUE: loan=${payload.loanId} due=${payload.dueDate}`);
  // Future: push notification to borrower, webhook to admin dashboard
}

/**
 * Catch-all handler for unregistered event types.
 * Acknowledges the event without processing so the queue stays drained.
 */
async function handleUnknown(eventType, payload) {
  console.log(`[EventWorker] Unhandled event type: ${eventType} — acknowledged`);
}

// ── Core processor ────────────────────────────────────────────────────────────

async function processEvent(job) {
  const { type, payload, eventId } = job.data;
  console.log(`[EventWorker] Processing: ${type} (eventId=${eventId})`);

  switch (type) {
    case 'loan.repaid':
      await handleLoanRepaid(payload);
      break;
    case 'loan.defaulted':
      await handleLoanDefaulted(payload);
      break;
    case 'loan.overdue':
      await handleLoanOverdue(payload);
      break;
    default:
      await handleUnknown(type, payload);
  }

  // FIX 5: Mark as processed in event_log for observability
  // Non-blocking — a failed mark doesn't re-process the event
  await supabase.from('event_log')
    .update({ processed: true, processed_at: new Date().toISOString() })
    .eq('event_id', eventId)
    .then(null, err => console.warn(`[EventWorker] Failed to mark event ${eventId} processed:`, err.message));

  console.log(`[EventWorker] Done: ${type} (eventId=${eventId})`);
}

// ── Worker Setup ──────────────────────────────────────────────────────────────

const worker = new Worker(
  'financial-events',
  async (job) => processEvent(job),
  {
    connection:  redis,
    concurrency: 3,         // low concurrency — these jobs touch DB state
    limiter:     { max: 10, duration: 1000 },
  }
);

worker.on('completed', (job) => {
  console.log(`[EventWorker] ✅ ${job.data.type} (${job.id}) completed`);
});

worker.on('failed', async (job, err) => {
  console.error(`[EventWorker] ❌ ${job.data.type} (${job.id}) failed: ${err.message}`);

  // FIX 5: Dead-letter strategy — after 3 failures, route to DLQ for manual review
  if (job.attemptsMade >= 3) {
    console.error(`[EventWorker] 💀 Moving to DLQ: ${job.data.type} (eventId=${job.data.eventId})`);
    await dlqQueue.add('dead-letter', {
      originalEvent: job.data,
      failureReason: err.message,
      attemptsMade:  job.attemptsMade,
      failedAt:      new Date().toISOString(),
    }).catch(dlqErr => console.error('[EventWorker] DLQ write failed:', dlqErr.message));

    // Update event_log to reflect failure for reconciliation visibility
    await supabase.from('event_log')
      .update({ processed: false, error: err.message })
      .eq('event_id', job.data.eventId)
      .then(null, () => {});
  }
});

worker.on('error', (err) => {
  console.error('[EventWorker] Worker error:', err.message);
});

console.log('[EventWorker] Started — consuming financial-events queue');
console.log('[EventWorker] DLQ: financial-events-dlq');
