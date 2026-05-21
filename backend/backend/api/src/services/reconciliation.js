'use strict';
/**
 * ReconciliationService — nightly ledger vs on-chain balance check.
 *
 * Logic:
 *   1. Sum all TREASURY debits - TREASURY credits in ledger_entries
 *   2. Query algod for the platform wallet's on-chain balance
 *   3. If |ledger - chain| > DUST_THRESHOLD → alert via audit log
 *
 * Important:
 *   - This service NEVER auto-corrects discrepancies — manual review only
 *   - Discrepancies under DUST_THRESHOLD are expected (tx fees reduce chain balance)
 *   - Run nightly via BullMQ repeatable job in job-worker
 */

const supabase            = require('../supabase');
const { createAlgodClient } = require('../algorand');
const audit               = require('./audit');
const config              = require('../config');

const DUST_THRESHOLD_MICRO = 10_000; // 0.01 ALGO — acceptable fee variance

async function runReconciliation() {
  console.log('[Reconciliation] Starting treasury reconciliation…');
  const algod = createAlgodClient();

  try {
    // ── Step 1: On-chain balance of platform wallet ──
    const platformAddress = config.platformWallet;
    if (!platformAddress) {
      console.warn('[Reconciliation] PLATFORM_WALLET not set — skipping chain check');
      return;
    }

    const accountInfo   = await algod.accountInformation(platformAddress).do();
    const onChainMicro  = Number(accountInfo.amount);

    // ── Step 2: Ledger TREASURY balance (debits - credits) ──
    const [{ data: debits }, { data: credits }] = await Promise.all([
      supabase.from('ledger_entries').select('amount_micro').eq('debit_account',  'TREASURY'),
      supabase.from('ledger_entries').select('amount_micro').eq('credit_account', 'TREASURY'),
    ]);

    const totalDebits   = (debits  || []).reduce((s, r) => s + (r.amount_micro || 0), 0);
    const totalCredits  = (credits || []).reduce((s, r) => s + (r.amount_micro || 0), 0);
    const ledgerBalance = totalDebits - totalCredits;

    const discrepancy   = Math.abs(onChainMicro - ledgerBalance);

    console.log(
      `[Reconciliation] On-chain: ${onChainMicro} µALGO | ` +
      `Ledger: ${ledgerBalance} µALGO | Diff: ${discrepancy} µALGO`
    );

    if (discrepancy > DUST_THRESHOLD_MICRO) {
      // ── ALERT: significant mismatch ──
      console.error(`[Reconciliation] ⚠️  Discrepancy of ${discrepancy} µALGO detected`);
      await audit.log({
        actor:      'system',
        action:     'reconciliation.mismatch',
        targetType: 'treasury',
        payload:    {
          onChainMicro,
          ledgerBalance,
          discrepancy,
          platformAddress,
          timestamp: new Date().toISOString(),
          severity: discrepancy > 1_000_000 ? 'CRITICAL' : 'WARNING',
        },
      });
    } else {
      console.log('[Reconciliation] ✓ Treasury balanced within dust tolerance');
      await audit.log({
        actor:   'system',
        action:  'reconciliation.ok',
        payload: { onChainMicro, ledgerBalance, discrepancy },
      });
    }

    return { onChainMicro, ledgerBalance, discrepancy, balanced: discrepancy <= DUST_THRESHOLD_MICRO };

  } catch (err) {
    console.error('[Reconciliation] Run failed:', err.message);
    await audit.log({
      actor:   'system',
      action:  'reconciliation.error',
      payload: { error: err.message, stack: err.stack },
    });
    // Do not rethrow — reconciliation failure should not crash the job worker
  }
}

module.exports = { runReconciliation, DUST_THRESHOLD_MICRO };
