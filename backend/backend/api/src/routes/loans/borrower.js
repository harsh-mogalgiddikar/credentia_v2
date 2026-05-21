const express = require('express');
const { requireAuth } = require('../../middleware/auth');
const { getOracleQueue } = require('../../queues');
const risk = require('../../services/riskEngine');
const rateEngine = require('../../services/rateEngine');
const eventBus = require('../../services/eventBus');
const { EVENT_TYPES, buildEvent } = require('../../events/schema');
const repaymentSvc = require('../../services/repayment');
const { calcOwed, DUST_TOLERANCE } = repaymentSvc; // Fix inline requires
const poolSvc = require('../../services/pool');

const {
  algosdk,
  supabase,
  createAlgodClient,
  config,
  logger,
  txnToBase64,
} = require('./helpers');

const router = express.Router();

// ── POST /api/loans/apply ─────────────────────────────────────────────────────
router.post('/apply', requireAuth, async (req, res) => {
  try {
    const address = req.session.address;
    const { amountAlgo, tenureDays, purpose } = req.body;

    if (!amountAlgo || !tenureDays) {
      return res.status(400).json({ error: 'Amount and tenure are required' });
    }

    // ── Input validation ──
    const VALID_TENURES = [7, 15, 30, 60, 90];
    const parsedAmount = parseFloat(amountAlgo);
    const parsedTenure = parseInt(tenureDays, 10);

    if (isNaN(parsedAmount) || parsedAmount < 0.5 || parsedAmount > 50) {
      return res.status(400).json({ error: 'Loan amount must be between 0.5 and 50 ALGO' });
    }
    if (!VALID_TENURES.includes(parsedTenure)) {
      return res.status(400).json({ error: `Tenure must be one of: ${VALID_TENURES.join(', ')} days` });
    }
    if (purpose && typeof purpose === 'string' && purpose.length > 500) {
      return res.status(400).json({ error: 'Purpose must be 500 characters or fewer' });
    }

    // Check KYC status
    const { data: user } = await supabase
      .from('users')
      .select('kyc_status, role')
      .eq('wallet_address', address)
      .single();

    if (!user || user.kyc_status !== 'verified') {
      return res.status(403).json({ error: 'KYC verification required before applying' });
    }

    if (user.role !== 'borrower' && user.role !== 'both') {
      return res.status(403).json({ error: 'Only borrowers can apply for loans' });
    }

    // Check no existing active loan
    const { data: existingLoan } = await supabase
      .from('loan_applications')
      .select('id')
      .eq('wallet_address', address)
      .in('status', ['pending', 'approved', 'active'])
      .limit(1)
      .single();

    if (existingLoan) {
      return res.status(409).json({ error: 'You already have an active or pending loan' });
    }

    // Convert ALGO to microALGO
    const amountMicroAlgo = Math.floor(parsedAmount * 1_000_000);

    // RiskEngine eligibility gate
    const eligibility = await risk.checkEligibility(address, amountMicroAlgo);
    if (!eligibility.eligible) {
      return res.status(422).json({ error: eligibility.reason, score: eligibility.score ?? null });
    }

    // Dynamic rate based on live utilization (replaces static table)
    // Falls back to static table if rate engine fails (e.g. DB timeout)
    let interestBps;
    try {
      const dynamicBps = await rateEngine.getDynamicRateBps(parsedTenure);
      interestBps = risk.adjustInterestForTier(dynamicBps, eligibility.tier);
      logger.info(`Dynamic rate: ${dynamicBps}bps → ${interestBps}bps (tier=${eligibility.tier})`);
    } catch (rateErr) {
      logger.warn(`Rate engine failed, falling back to static rates: ${rateErr.message}`);
      const rateTable = { 7: 800, 15: 900, 30: 1000, 60: 1100, 90: 1200 };
      const baseBps   = rateTable[parsedTenure] || 1000;
      interestBps = risk.adjustInterestForTier(baseBps, eligibility.tier);
    }

    // Create loan application
    const { data, error } = await supabase
      .from('loan_applications')
      .insert({
        wallet_address: address,
        amount_algo: amountMicroAlgo,
        tenure_days: parsedTenure,
        interest_bps: interestBps,
        purpose: purpose || null,
        status: 'pending',
      })
      .select()
      .single();

    if (error) {
      logger.error(`Apply DB insert error: ${JSON.stringify(error)}`);
      return res.status(500).json({ error: 'Failed to create loan application' });
    }

    // Emit LOAN_APPLIED event (non-blocking)
    eventBus.emit(buildEvent(EVENT_TYPES.LOAN_APPLIED, {
      loanId:       data.id,
      walletAddress: address,
      amountMicro:  amountMicroAlgo,
      tenureDays:   parsedTenure,
      interestBps,
      tier:         eligibility.tier,
    })).catch(() => {});

    res.json({ ok: true, loan: data });
  } catch (err) {
    logger.error(`Apply error: ${err.message}`, err);
    res.status(500).json({ error: 'Loan application failed' });
  }
});

// ── GET /api/loans/my ─────────────────────────────────────────────────────────
router.get('/my', requireAuth, async (req, res) => {
  try {
    const address = req.session.address;

    const { data, error } = await supabase
      .from('loan_applications')
      .select('*')
      .eq('wallet_address', address)
      .order('created_at', { ascending: false });

    if (error) {
      return res.status(500).json({ error: 'Failed to fetch loans' });
    }

    res.json({ loans: data || [] });
  } catch (err) {
    logger.error(`My loans error: ${err.message}`, err);
    res.status(500).json({ error: 'Failed to fetch loans' });
  }
});

// ── POST /api/loans/repay/:id ─────────────────────────────────────────────────
router.post('/repay/:id', requireAuth, async (req, res) => {
  try {
    const address = req.session.address;
    const { id } = req.params;

    const { data: loan, error: loanErr } = await supabase
      .from('loan_applications')
      .select('*')
      .eq('id', id)
      .eq('wallet_address', address)
      .single();

    if (loanErr || !loan) {
      return res.status(404).json({ error: 'Loan not found' });
    }

    if (!['active', 'overdue'].includes(loan.status)) {
      return res.status(400).json({ error: `Loan status is '${loan.status}' — cannot build repayment` });
    }

    const platformWallet = config.platformWallet;
    if (!platformWallet) {
      return res.status(503).json({ error: 'Platform wallet not configured' });
    }

    // Compute amount using calcOwed() — includes late fees if overdue
    const overdueDays = loan.overdue_since
      ? Math.ceil((Date.now() - new Date(loan.overdue_since).getTime()) / 86_400_000)
      : 0;
    const breakdown          = calcOwed(loan.amount_algo, loan.interest_bps, loan.tenure_days, overdueDays);
    const repaymentMicroAlgo = breakdown.total;

    const algod = createAlgodClient();
    const suggestedParams = await algod.getTransactionParams().do();

    const payTxn = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
      sender:          address,
      receiver:        platformWallet,
      amount:          repaymentMicroAlgo,
      note:            new TextEncoder().encode(`repay:${id}`),
      suggestedParams,
    });

    res.json({
      unsignedTxns:      [txnToBase64(payTxn)],
      repaymentMicroAlgo,
      repaymentAlgo:     repaymentMicroAlgo / 1_000_000,
      loanId:            id,
      receiver:          platformWallet,
      breakdown,
      amountValidUntil:  new Date(Date.now() + 5 * 60 * 1000).toISOString(),
      isOverdue:         overdueDays > 0,
      overdueDays,
    });
  } catch (err) {
    logger.error(`Repay build error: ${err.message}`, err);
    res.status(500).json({ error: 'Failed to build repayment transaction' });
  }
});

// ── POST /api/loans/repay/:id/submit ─────────────────────────────────────────
router.post('/repay/:id/submit', requireAuth, async (req, res) => {
  try {
    const address = req.session.address;
    const { id } = req.params;
    const { signedTxns } = req.body;

    if (!signedTxns || !Array.isArray(signedTxns) || signedTxns.length === 0) {
      return res.status(400).json({ error: 'signedTxns array required' });
    }

    // Fetch full loan state at submit time — may have changed since /repay/:id
    const { data: loan, error: loanErr } = await supabase
      .from('loan_applications')
      .select('id, wallet_address, status, amount_algo, interest_bps, tenure_days, overdue_since')
      .eq('id', id)
      .eq('wallet_address', address)
      .single();

    if (loanErr || !loan) {
      return res.status(404).json({ error: 'Loan not found' });
    }
    if (!['active', 'overdue'].includes(loan.status)) {
      return res.status(400).json({ error: `Loan status '${loan.status}' cannot be repaid` });
    }

    // Decode signed txn — extract exact µALGO the borrower signed
    const algod          = createAlgodClient();
    const allSignedBytes = signedTxns.map(b64 => new Uint8Array(Buffer.from(b64, 'base64')));
    const firstDecoded   = algosdk.decodeSignedTransaction(allSignedBytes[0]);
    const onChainAmount  = Number(firstDecoded.txn.payment?.amount ?? firstDecoded.txn.amount ?? 0);

    // Recalculate authoritative amount owed right now (real-time late fees)
    const overdueDays = loan.overdue_since
      ? Math.ceil((Date.now() - new Date(loan.overdue_since).getTime()) / 86_400_000)
      : 0;
    const breakdown = calcOwed(loan.amount_algo, loan.interest_bps, loan.tenure_days, overdueDays);
    const totalOwed = breakdown.total;
    const shortfall = totalOwed - onChainAmount;

    // Reject if signed amount is more than dust below what is owed
    if (shortfall > DUST_TOLERANCE) {
      return res.status(422).json({
        error:    'Repayment amount insufficient — late fees may have accrued',
        onChainAmount,
        totalOwed,
        shortfall,
        breakdown,
        hint:     'Rebuild the transaction: POST /api/loans/repay/:id',
      });
    }

    // Submit to Algorand
    await algod.sendRawTransaction(allSignedBytes).do();
    const txId           = firstDecoded.txn.txID();
    const result         = await algosdk.waitForConfirmation(algod, txId, 12);
    const confirmedRound = Number(result.confirmedRound ?? result['confirmed-round'] ?? 0);

    // Delegate to RepaymentService with the ACTUAL on-chain amount
    const repayResult = await repaymentSvc.recordRepayment({
      loanId:        id,
      walletAddress: address,
      amountMicro:   onChainAmount,
      txId,
      confirmedRound,
    });

    if (repayResult.duplicate) {
      return res.json({ ok: true, txId, confirmedRound, message: 'Already recorded' });
    }

    const queue = getOracleQueue();
    await queue.add('SCORE_UPDATE', {
      address,
      action:         'increase',
      delta:          50,
      idempotencyKey: `repay:${id}:score`,
    }, { attempts: 3, backoff: { type: 'exponential', delay: 2000 } });

    logger.info(`Repayment recorded: loan=${id} txId=${txId} (round ${confirmedRound})`);
    res.json({ ok: true, txId, confirmedRound, breakdown: repayResult.breakdown });
  } catch (err) {
    logger.error(`Repay submit error: ${err.message}`, err);
    const algoErr = err?.response?.body?.message || err.message;
    res.status(500).json({ error: `Transaction failed: ${algoErr}` });
  }
});

// ── GET /api/loans/pool/position/:poolId ───────────────────────────────────────
router.get('/pool/position/:poolId', requireAuth, async (req, res) => {
  try {
    const { poolId } = req.params;
    const address    = req.session.address;
    const position   = await poolSvc.getPosition(poolId, address);
    res.json(position);
  } catch (err) {
    logger.error(`Pool position error: ${err.message}`, err);
    res.status(500).json({ error: 'Failed to fetch pool position' });
  }
});

module.exports = router;
