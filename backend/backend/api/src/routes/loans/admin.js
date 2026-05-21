const express = require('express');
const { requireAdmin } = require('../../middleware/auth');
const { getOracleQueue } = require('../../queues');
const audit = require('../../services/audit');
const treasury = require('../../services/treasury');
const wallet = require('../../services/wallet');
const risk = require('../../services/riskEngine');
const poolSvc = require('../../services/pool');
const eventBus = require('../../services/eventBus');
const { EVENT_TYPES, buildEvent } = require('../../events/schema');

const {
  supabase,
  logger,
  assertValidTransition,
} = require('./helpers');

const router = express.Router();

// ── POST /api/loans/admin/approve/:id ────────────────────────────────────────
router.post('/approve/:id', requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;

    const { data: loan, error } = await supabase
      .from('loan_applications')
      .select('*')
      .eq('id', id)
      .single();

    if (error || !loan) {
      return res.status(404).json({ error: 'Loan not found' });
    }

    // State machine enforcement
    try {
      assertValidTransition(loan.status, 'approved');
    } catch (transitionErr) {
      return res.status(400).json({ error: transitionErr.message });
    }

    // Treasury guard — block if insufficient capital
    const allocation = await treasury.canAllocate(loan.amount_algo);
    if (!allocation.allowed) {
      logger.warn(`Treasury guard blocked approval of loan ${id}: ${allocation.reason}`);
      await audit.log({
        actor:      req.session?.address,
        action:     'loan.approve_blocked',
        targetType: 'loan',
        targetId:   id,
        payload:    { reason: allocation.reason, treasuryState: allocation.state },
        ip:         req.ip,
      }).catch(() => {});
      return res.status(422).json({
        error:         `Cannot approve: ${allocation.reason}`,
        treasuryState: allocation.state,
      });
    }

    // Capital source routing — treasury vs pool
    let capitalSource = 'treasury';
    let poolId        = null;
    let treasuryPortion = loan.amount_algo;
    let poolPortion     = 0;

    if (!allocation.allowed || loan.amount_algo > poolSvc.TREASURY_MAX_LOAN_MICRO) {
      // Try community pool allocation
      const { data: activePools } = await supabase
        .from('pools')
        .select('id, total_assets_micro, max_utilization_bps')
        .eq('status', 'active')
        .limit(1);

      const targetPool = activePools?.[0];
      if (targetPool) {
        capitalSource   = 'pool';
        poolId          = targetPool.id;
        treasuryPortion = 0;
        poolPortion     = loan.amount_algo;
        logger.info(`Routing loan ${id} to pool ${poolId} (treasury full or amount exceeds limit)`);
      } else if (!allocation.allowed) {
        // No pool available and treasury can't cover — block
        return res.status(422).json({
          error:         `Cannot approve: ${allocation.reason}`,
          treasuryState: allocation.state,
        });
      }
    }

    // Update status to approved with capital source tagging
    const { error: updateErr } = await supabase
      .from('loan_applications')
      .update({
        status:           'approved',
        capital_source:   capitalSource,
        pool_id:          poolId,
        treasury_portion: treasuryPortion,
        pool_portion:     poolPortion,
      })
      .eq('id', id);

    if (updateErr) {
      logger.error(`Admin approve DB update failed: ${JSON.stringify(updateErr)}`);
      return res.status(500).json({ error: 'Failed to update loan status — approval aborted' });
    }

    // If pool loan, decrement pool liquid_cash immediately
    if (capitalSource === 'pool' && poolId) {
      await poolSvc.deployCapital(poolId, loan.amount_algo)
        .catch(err => logger.error(`Pool capital deployment failed for loan ${id}: ${err.message}`));
    }

    const queue = getOracleQueue();

    // Enqueue oracle disbursement job
    await queue.add('LOAN_DISBURSEMENT', {
      loanId: loan.id,
      walletAddress: loan.wallet_address,
      amountMicroAlgo: loan.amount_algo,
      tenureDays: loan.tenure_days,
      interestBps: loan.interest_bps,
      idempotencyKey: `loan:${loan.id}:disburse:${Date.now()}`,
    }, {
      attempts: 3,
      backoff: { type: 'exponential', delay: 2000 },
    });

    // Enqueue SCORE_UPDATE — loan approval gives a small positive signal
    await queue.add('SCORE_UPDATE', {
      address: loan.wallet_address,
      action: 'increase',
      delta: 10,
      idempotencyKey: `loan:${loan.id}:score:approve:${Date.now()}`,
    }, {
      attempts: 3,
      backoff: { type: 'exponential', delay: 2000 },
    });

    // Emit LOAN_APPROVED event (non-blocking)
    eventBus.emit(buildEvent(EVENT_TYPES.LOAN_APPROVED, {
      loanId:        id,
      walletAddress: loan.wallet_address,
      amountMicro:   loan.amount_algo,
      capitalSource,
      poolId,
    })).catch(() => {});

    // Audit log
    audit.log({
      actor:      req.session?.address,
      action:     'loan.approve',
      targetType: 'loan',
      targetId:   id,
      payload:    { loanId: id, walletAddress: loan.wallet_address, amount: loan.amount_algo },
      ip:         req.ip,
    }).catch(() => {});

    res.json({ ok: true, message: 'Loan approved, disbursement + score update enqueued' });
  } catch (err) {
    logger.error(`Admin approve error: ${err.message}`, err);
    res.status(500).json({ error: 'Loan approval failed' });
  }
});

// ── GET /api/loans/admin/pending ──────────────────────────────────────────────
router.get('/pending', requireAdmin, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('loan_applications')
      .select('*')
      .eq('status', 'pending')
      .order('created_at', { ascending: true });

    if (error) {
      logger.error(`Admin pending error: ${JSON.stringify(error)}`);
      return res.status(500).json({ error: 'Failed to fetch pending loans' });
    }

    res.json({ loans: data || [] });
  } catch (err) {
    logger.error(`Admin pending error: ${err.message}`, err);
    res.status(500).json({ error: 'Failed to fetch pending loans' });
  }
});

// ── GET /api/loans/admin/all ──────────────────────────────────────────────────
router.get('/all', requireAdmin, async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit || '50', 10), 200);
    const offset = parseInt(req.query.offset || '0', 10);
    const status = req.query.status;

    let query = supabase
      .from('loan_applications')
      .select('*', { count: 'exact' })
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1);

    if (status) {
      query = query.eq('status', status);
    }

    const { data, error, count } = await query;

    if (error) {
      return res.status(500).json({ error: 'Failed to fetch loans' });
    }

    res.json({ loans: data || [], total: count, limit, offset });
  } catch (err) {
    logger.error(`Admin all error: ${err.message}`, err);
    res.status(500).json({ error: 'Failed to fetch loans' });
  }
});

// ── POST /api/loans/admin/reject/:id ─────────────────────────────────────────
router.post('/reject/:id', requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { reason } = req.body;

    const { data: loan, error } = await supabase
      .from('loan_applications')
      .select('id, status, wallet_address, amount_algo')
      .eq('id', id)
      .single();

    if (error || !loan) return res.status(404).json({ error: 'Loan not found' });

    // State machine enforcement
    try {
      assertValidTransition(loan.status, 'rejected');
    } catch (transitionErr) {
      return res.status(400).json({ error: transitionErr.message });
    }

    const { error: updateErr } = await supabase
      .from('loan_applications')
      .update({ status: 'rejected' })
      .eq('id', id);

    if (updateErr) return res.status(500).json({ error: 'Failed to reject loan' });

    // Emit LOAN_REJECTED event (non-blocking)
    eventBus.emit(buildEvent(EVENT_TYPES.LOAN_REJECTED, {
      loanId:        id,
      walletAddress: loan.wallet_address,
      amountMicro:   loan.amount_algo,
    })).catch(() => {});

    // Audit log
    audit.log({
      actor:      req.session?.address,
      action:     'loan.reject',
      targetType: 'loan',
      targetId:   id,
      payload:    { loanId: id, walletAddress: loan.wallet_address, reason: reason ?? null },
      ip:         req.ip,
    }).catch(() => {});

    res.json({ ok: true, message: 'Loan rejected' });
  } catch (err) {
    logger.error(`Admin reject error: ${err.message}`, err);
    res.status(500).json({ error: 'Loan rejection failed' });
  }
});

// ── GET /api/loans/admin/users-overview ──────────────────────────────────────
router.get('/users-overview', requireAdmin, async (req, res) => {
  try {
    // Fetch all users
    const { data: users, error: usersErr } = await supabase
      .from('users')
      .select('wallet_address, role, kyc_status, kyc_tier, business_name, created_at')
      .order('created_at', { ascending: false });

    if (usersErr) {
      return res.status(500).json({ error: 'Failed to fetch users' });
    }

    // Fetch all loans (all statuses) ordered newest first
    const { data: loans, error: loansErr } = await supabase
      .from('loan_applications')
      .select('id, wallet_address, amount_algo, tenure_days, interest_bps, status, created_at, purpose')
      .order('created_at', { ascending: false });

    if (loansErr) {
      return res.status(500).json({ error: 'Failed to fetch loans' });
    }

    const now = Date.now();

    // Group all loans by wallet
    const loansByWallet = {};
    for (const loan of (loans || [])) {
      if (!loansByWallet[loan.wallet_address]) {
        loansByWallet[loan.wallet_address] = [];
      }
      loansByWallet[loan.wallet_address].push(loan);
    }

    // Build overview rows
    const overview = (users || []).map(user => {
      const userLoans = loansByWallet[user.wallet_address] || [];

      // Find the most relevant loan: active > approved > pending > others
      const priority = ['active', 'approved', 'pending', 'repaid', 'defaulted', 'rejected'];
      const activeLoan = userLoans.sort((a, b) =>
        priority.indexOf(a.status) - priority.indexOf(b.status)
      )[0] || null;

      let daysRemaining = null;
      let dueDate = null;
      let isOverdue = false;

      if (activeLoan && (activeLoan.status === 'active' || activeLoan.status === 'approved')) {
        const created = new Date(activeLoan.created_at).getTime();
        const dueDateMs = created + activeLoan.tenure_days * 24 * 60 * 60 * 1000;
        dueDate = new Date(dueDateMs).toISOString();
        const msRemaining = dueDateMs - now;
        daysRemaining = Math.ceil(msRemaining / (24 * 60 * 60 * 1000));
        isOverdue = daysRemaining < 0;
      }

      return {
        wallet_address: user.wallet_address,
        business_name: user.business_name,
        role: user.role,
        kyc_status: user.kyc_status,
        kyc_tier: user.kyc_tier,
        user_since: user.created_at,
        total_loans: userLoans.length,
        active_loan: activeLoan,
        days_remaining: daysRemaining,
        due_date: dueDate,
        is_overdue: isOverdue,
      };
    });

    res.json({ users: overview, total: overview.length });
  } catch (err) {
    logger.error(`Admin users-overview error: ${err.message}`, err);
    res.status(500).json({ error: 'Failed to fetch users overview' });
  }
});

// ── GET /api/loans/admin/treasury ─────────────────────────────────────────────
router.get('/treasury', requireAdmin, async (req, res) => {
  try {
    const [state, utilizationBps] = await Promise.all([
      treasury.getCapitalState(),
      treasury.getUtilizationBps(),
    ]);

    // On-chain oracle balance (best-effort — doesn't fail the route)
    let onChainBalance = null;
    try {
      const oracleAddress = wallet.WALLETS.oracle || process.env.PLATFORM_WALLET;
      if (oracleAddress) {
        onChainBalance = await wallet.getBalance(oracleAddress);
      }
    } catch (balErr) {
      logger.warn(`Could not fetch oracle on-chain balance: ${balErr.message}`);
    }

    res.json({
      ...state,
      utilizationBps,
      utilizationPct:  Number((utilizationBps / 100).toFixed(2)),
      onChainBalance,
      cap:             treasury.UTILIZATION_CAP * 100,
      timestamp:       new Date().toISOString(),
    });
  } catch (err) {
    logger.error(`Treasury snapshot error: ${err.message}`, err);
    res.status(500).json({ error: 'Failed to fetch treasury state' });
  }
});

// ── GET /api/loans/admin/risk-report ─────────────────────────────────────────
router.get('/risk-report', requireAdmin, async (req, res) => {
  try {
    const [state, defaultsRes, activeRes, totalRes] = await Promise.all([
      treasury.getCapitalState(),
      supabase.from('loan_applications').select('id').eq('status', 'defaulted'),
      supabase.from('loan_applications').select('id').in('status', ['active', 'overdue']),
      supabase.from('loan_applications').select('id'),
    ]);

    const totalCount   = totalRes.data?.length ?? 0;
    const defaultCount = defaultsRes.data?.length ?? 0;
    const defaultRate  = totalCount > 0 ? (defaultCount / totalCount) * 100 : 0;

    res.json({
      capitalState:    state,
      activeLoanCount: activeRes.data?.length ?? 0,
      defaultCount,
      defaultRate:     `${defaultRate.toFixed(2)}%`,
      riskTiers:       risk.RISK_TIERS,
      timestamp:       new Date().toISOString(),
    });
  } catch (err) {
    logger.error(`Risk report error: ${err.message}`, err);
    res.status(500).json({ error: 'Failed to generate risk report' });
  }
});

// ── GET /api/loans/admin/pool-stats/:poolId ────────────────────────────────────
router.get('/pool-stats/:poolId', requireAdmin, async (req, res) => {
  try {
    const { poolId } = req.params;
    const stats = await poolSvc.getPoolStats(poolId);
    res.json(stats);
  } catch (err) {
    logger.error(`Pool stats error: ${err.message}`, err);
    res.status(500).json({ error: err.message || 'Failed to fetch pool stats' });
  }
});

module.exports = router;
