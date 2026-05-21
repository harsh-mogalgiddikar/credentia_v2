'use strict';
/**
 * AuditService — immutable event log for every sensitive action.
 *
 * Design principles:
 *   - Fire-and-forget: NEVER throws, NEVER blocks the main request
 *   - Written before response, not after (res.on('finish') has no guarantee)
 *   - Every admin action, KYC decision, loan state change = one audit entry
 *   - Payload is JSONB — full context snapshot for forensic review
 */

const supabase = require('../supabase');

/**
 * Write an audit log entry.
 * @param {object} opts
 * @param {string} opts.actor      - wallet_address of the acting user, or 'system'
 * @param {string} opts.action     - dot-namespaced action: 'loan.approve', 'kyc.reject', etc.
 * @param {string} [opts.targetType] - 'loan' | 'user' | 'treasury' | 'pool'
 * @param {string} [opts.targetId]   - UUID or wallet_address of the affected record
 * @param {object} [opts.payload]    - full context snapshot (body, params, result)
 * @param {string} [opts.ip]         - requester IP address
 */
async function log({ actor, action, targetType, targetId, payload, ip }) {
  try {
    await supabase.from('audit_log').insert({
      actor,
      action,
      target_type: targetType ?? null,
      target_id:   targetId   ?? null,
      payload:     payload    ?? null,
      ip_address:  ip         ?? null,
    });
  } catch (err) {
    // Audit must NEVER crash the system. Log to stderr only.
    console.error('[Audit] Failed to write log entry:', err.message);
  }
}

/**
 * Express middleware factory — auto-logs admin HTTP actions on success.
 * Wraps the route handler; logs only when status < 400.
 *
 * Usage:
 *   router.post('/admin/approve/:id', requireAdmin, auditMiddleware('loan.approve'), handler)
 */
function auditMiddleware(action) {
  return (req, res, next) => {
    const originalJson = res.json.bind(res);
    res.json = function (body) {
      if (res.statusCode < 400) {
        log({
          actor:      req.session?.address ?? 'unknown',
          action,
          targetType: req.params?.id ? 'loan' : undefined,
          targetId:   req.params?.id  ?? req.params?.address,
          payload:    {
            reqBody:  req.body,
            params:   req.params,
            status:   res.statusCode,
          },
          ip: req.ip,
        }).catch(() => {}); // truly fire-and-forget
      }
      return originalJson(body);
    };
    next();
  };
}

module.exports = { log, auditMiddleware };
