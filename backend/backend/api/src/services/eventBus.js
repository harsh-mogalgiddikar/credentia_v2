'use strict';
/**
 * EventBus — financial event emission and persistence.
 *
 * Design:
 *   1. Persist to `event_log` table FIRST (durable — survives Redis failure)
 *   2. Enqueue in BullMQ `financial-events` queue (async processing)
 *
 * Both steps are non-fatal: if the queue enqueue fails, the event is still
 * in the DB and can be replayed. If the DB write fails, the queue still
 * processes it but the audit trail has a gap (logged as warning).
 *
 * Idempotency: event_id is the PRIMARY KEY — duplicate emits are safe.
 */

const { Queue } = require('bullmq');
const supabase  = require('../supabase');

let _eventQueue = null;

function getEventQueue() {
  if (!_eventQueue) {
    const redisUrl  = process.env.REDIS_URL || 'redis://localhost:6379';
    const url       = new URL(redisUrl);
    _eventQueue = new Queue('financial-events', {
      connection: {
        host:               url.hostname,
        port:               parseInt(url.port) || 6379,
        maxRetriesPerRequest: null,
      },
    });
  }
  return _eventQueue;
}

/**
 * Emit a financial event.
 * Fire-and-forget safe: both steps catch their own errors.
 *
 * @param {object} event - built with buildEvent() from schema.js
 */
async function emit(event) {
  if (!event?.eventId || !event?.type) {
    console.error('[EventBus] Invalid event object — missing eventId or type');
    return;
  }

  // Step 1: Persist to DB (durable record)
  await supabase.from('event_log').insert({
    event_id:   event.eventId,
    type:       event.type,
    payload:    event.payload,
    created_at: event.timestamp,
  }).then(null, err => {
    // 23505 = duplicate event_id (already emitted) — safe to ignore
    if (err?.code !== '23505') {
      console.error('[EventBus] DB persist failed for event', event.type, ':', err.message);
    }
  });

  // Step 2: Enqueue for async processing
  await getEventQueue().add(event.type, event, {
    attempts:         3,
    backoff:          { type: 'exponential', delay: 2000 },
    removeOnComplete: 500,
    removeOnFail:     200,
  }).catch(err => {
    console.error('[EventBus] Queue enqueue failed for event', event.type, ':', err.message);
  });
}

module.exports = { emit, getEventQueue };
