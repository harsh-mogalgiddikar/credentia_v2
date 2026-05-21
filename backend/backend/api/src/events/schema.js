'use strict';
/**
 * Financial Event Schema v1.0
 *
 * All financial events emitted by the Credencia platform follow this contract.
 * Events are:
 *   1. Persisted to `event_log` table (durable, queryable)
 *   2. Enqueued in BullMQ `financial-events` queue (async processing)
 *
 * Adding new events:
 *   1. Add to EVENT_TYPES below
 *   2. Call eventBus.emit(buildEvent(EVENT_TYPES.X, payload)) at the source
 *   3. Handle in the event worker (or add to existing handler)
 *
 * Schema version is embedded in every event — allows consumers to handle
 * schema migrations without breaking existing event processors.
 */

const crypto = require('crypto');

// ── Event type registry ────────────────────────────────────────────────────────
const EVENT_TYPES = {
  // Loan lifecycle
  LOAN_APPLIED:    'loan.applied',
  LOAN_APPROVED:   'loan.approved',
  LOAN_REJECTED:   'loan.rejected',
  LOAN_DISBURSED:  'loan.disbursed',
  LOAN_REPAID:     'loan.repaid',
  LOAN_OVERDUE:    'loan.overdue',
  LOAN_DEFAULTED:  'loan.defaulted',

  // Pool events
  POOL_DEPOSIT:    'pool.deposit',
  POOL_WITHDRAWAL: 'pool.withdrawal',
  POOL_YIELD:      'pool.yield_distributed',

  // Treasury events
  TREASURY_TOPUP:  'treasury.oracle_topup',
  TREASURY_ALERT:  'treasury.low_balance',

  // Risk events
  SCORE_UPDATED:   'risk.score_updated',
  TIER_CHANGED:    'risk.tier_changed',
  RATE_ADJUSTED:   'risk.rate_adjusted',
};

// ── Event builder ──────────────────────────────────────────────────────────────

/**
 * Build a structured financial event.
 * @param {string} type       - one of EVENT_TYPES values
 * @param {object} payload    - event-specific data
 * @param {object} [metadata] - optional: actor, sourceService, traceId
 * @returns {FinancialEvent}
 */
function buildEvent(type, payload, metadata = {}) {
  return {
    eventId:   crypto.randomUUID(),
    type,
    version:   '1.0',
    timestamp: new Date().toISOString(),
    payload,
    ...metadata,
  };
}

module.exports = { EVENT_TYPES, buildEvent };
