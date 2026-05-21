
const fs   = require('fs');
const file  = 'c:/Users/Harsh/Desktop/Credencia-main/backend/backend/api/src/routes/loans.js';
const lines = fs.readFileSync(file, 'utf8').split('\n');

// Lines 0-197 clean (before corruption); lines 384+ clean (from admin approve onward)
const before = lines.slice(0, 197);
const after  = lines.slice(384);

const newBlock = `      return res.status(500).json({ error: 'Failed to fetch loans' });
    }

    res.json({ loans: data || [] });
  } catch (err) {
    console.error('[Loans] My loans error:', err);
    res.status(500).json({ error: 'Failed to fetch loans' });
  }
});

// ── POST /api/loans/repay/:id ─────────────────────────────────────────────────

/**
 * POST /api/loans/repay/:id
 * FIX 4: Build unsigned repayment txn with authoritative amount including late fees.
 * Amount is computed server-side at request time. Valid for 5 minutes.
 */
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

    // FIX 4: Accept both active AND overdue
    if (!['active', 'overdue'].includes(loan.status)) {
      return res.status(400).json({ error: \`Loan status is '\${loan.status}' — cannot build repayment\` });
    }

    const platformWallet = config.platformWallet;
    if (!platformWallet) {
      return res.status(503).json({ error: 'Platform wallet not configured' });
    }

    // FIX 4: Compute amount using calcOwed() — includes late fees if overdue
    const { calcOwed } = require('../services/repayment');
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
      note:            new TextEncoder().encode(\`repay:\${id}\`),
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
    console.error('[Loans] Repay build error:', err);
    res.status(500).json({ error: 'Failed to build repayment transaction' });
  }
});

// ── POST /api/loans/repay/:id/submit ─────────────────────────────────────────

/**
 * POST /api/loans/repay/:id/submit
 * FIX 4: Extract exact µALGO from signed txn. Validate against server-side
 * recalculated total (including real-time late fees). Reject if short.
 */
router.post('/repay/:id/submit', requireAuth, async (req, res) => {
  try {
    const address = req.session.address;
    const { id } = req.params;
    const { signedTxns } = req.body; // FIX 4: never trust client-supplied amount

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
      return res.status(400).json({ error: \`Loan status '\${loan.status}' cannot be repaid\` });
    }

    // FIX 4: Decode signed txn — extract exact µALGO the borrower signed
    const algod          = createAlgodClient();
    const allSignedBytes = signedTxns.map(b64 => new Uint8Array(Buffer.from(b64, 'base64')));
    const firstDecoded   = algosdk.decodeSignedTransaction(allSignedBytes[0]);
    const onChainAmount  = Number(firstDecoded.txn.amount);

    // FIX 4: Recalculate authoritative amount owed right now (real-time late fees)
    const { calcOwed, DUST_TOLERANCE } = require('../services/repayment');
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
    const confirmedRound = Number(result['confirmed-round']);

    // Delegate to RepaymentService with the ACTUAL on-chain amount
    const repayResult = await repaymentSvc.recordRepayment({
      loanId:        id,
      walletAddress: address,
      amountMicro:   onChainAmount, // FIX 4: exact on-chain value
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
      idempotencyKey: \`repay:\${id}:score\`,
    }, { attempts: 3, backoff: { type: 'exponential', delay: 2000 } });

    console.log(\`[Loans] Repayment recorded: loan=\${id} txId=\${txId} (round \${confirmedRound})\`);
    res.json({ ok: true, txId, confirmedRound, breakdown: repayResult.breakdown });
  } catch (err) {
    console.error('[Loans] Repay submit error:', err);
    const algoErr = err?.response?.body?.message || err.message;
    res.status(500).json({ error: \`Transaction failed: \${algoErr}\` });
  }
});

`;

const combined = before.join('\n') + '\n' + newBlock + after.join('\n');
fs.writeFileSync(file, combined, 'utf8');
console.log('Written. Lines:', combined.split('\n').length);
