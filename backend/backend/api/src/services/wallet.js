'use strict';
/**
 * WalletService — single signing authority and wallet abstraction layer.
 *
 * Design:
 *   - All wallet addresses resolved at startup from env (no DB injection)
 *   - Oracle account loaded once and cached (never re-parsed per request)
 *   - oraclePay() enforces a per-transaction ALGO cap
 *   - Separate logical wallets: oracle (hot signer), treasury (cold capital),
 *     fee (revenue), insurance (reserve)
 *
 * Phase 2A: Uses oracle wallet for signing only.
 * Phase 3+: Treasury wallet address used only for receiving repayments.
 *
 * Security:
 *   - oracleAccount.sk is NEVER logged, serialized, or stored in DB
 *   - ORACLE_MAX_SINGLE_TXN limits blast radius of a compromised key
 *   - FEE_WALLET/INSURANCE_WALLET default to PLATFORM_WALLET if not set
 */

const path    = require('path');
const algosdk = require('algosdk');
const { createAlgodClient } = require('../algorand');
const audit   = require('./audit');
// FIX 8: Import txFeePaid to record Algorand network fees in ledger
const { txFeePaid } = require('./ledger');

// ── Wallet registry (from environment) ───────────────────────────────────────
// All wallet addresses are env-configured, never read from DB at runtime
const WALLETS = {
  oracle:    process.env.ORACLE_ADDRESS    || '',   // Derived from ORACLE_MNEMONIC on first use
  treasury:  process.env.TREASURY_WALLET   || process.env.PLATFORM_WALLET || '',
  fee:       process.env.FEE_WALLET        || process.env.PLATFORM_WALLET || '',
  insurance: process.env.INSURANCE_WALLET  || process.env.PLATFORM_WALLET || '',
};

// ── Oracle account (loaded once, cached) ─────────────────────────────────────
let _oracleAccount = null;

function getOracleAccount() {
  if (!_oracleAccount) {
    const mnemonic = process.env.ORACLE_MNEMONIC;
    if (!mnemonic) throw new Error('[Wallet] ORACLE_MNEMONIC not set');
    _oracleAccount = algosdk.mnemonicToSecretKey(mnemonic);
    // Populate oracle address into WALLETS after decoding
    WALLETS.oracle = _oracleAccount.addr.toString();
    console.log(`[Wallet] Oracle account loaded: ${WALLETS.oracle}`);
  }
  return _oracleAccount;
}

// Export as oracleAccount for backward compat with oracle.js
const oracleAccount = {
  get addr()  { return getOracleAccount().addr; },
  get sk()    { return getOracleAccount().sk;   },
};

// ── Balance check ─────────────────────────────────────────────────────────────
async function getBalance(address) {
  if (!address) throw new Error('[Wallet] Address required for balance check');
  const algod   = createAlgodClient();
  const account = await algod.accountInformation(address).do();
  return Number(account.amount);
}

// ── Oracle pay — the ONLY function that signs Algorand transactions ───────────
/**
 * Sign and submit a payment from the oracle wallet.
 *
 * @param {object} opts
 * @param {string}  opts.to           - Receiver address
 * @param {number}  opts.amountMicro  - Amount in microALGO
 * @param {string}  [opts.memo]       - Note attached to the transaction
 * @param {string}  [opts.loanId]     - Associated loan ID (for audit)
 * @returns {{ txId: string, confirmedRound: number }}
 */
async function oraclePay({ to, amountMicro, memo, loanId }) {
  if (!to || !amountMicro || amountMicro <= 0) {
    throw new Error(`[Wallet] Invalid oraclePay args: to=${to} amount=${amountMicro}`);
  }

  // Per-transaction cap: prevent massive accidental/malicious payments
  const MAX = parseInt(process.env.ORACLE_MAX_SINGLE_TXN || '50000000', 10); // 50 ALGO default
  if (amountMicro > MAX) {
    throw new Error(
      `[Wallet] Disbursement ${amountMicro} µALGO exceeds single-txn cap ${MAX} — manual review required`
    );
  }

  const oracle = getOracleAccount();
  const algod  = createAlgodClient();
  const params = await algod.getTransactionParams().do();

  const txn = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender:          oracle.addr.toString(),
    receiver:        to,
    amount:          amountMicro,
    note:            memo ? new TextEncoder().encode(memo) : undefined,
    suggestedParams: params,
  });

  const signed = txn.signTxn(oracle.sk);
  await algod.sendRawTransaction(signed).do();

  const txId    = txn.txID();
  const result  = await algosdk.waitForConfirmation(algod, txId, 12);

  console.log(`[Wallet] Payment sent: ${amountMicro} µALGO → ${to} (txId=${txId})`);

  // Audit every payment
  audit.log({
    actor:      'oracle',
    action:     'wallet.oracle_pay',
    targetType: loanId ? 'loan' : 'transfer',
    targetId:   loanId ?? null,
    payload:    { to, amountMicro, txId, memo: memo ?? null },
  }).catch(() => {});

  // FIX 8: Record Algorand network fee in ledger to prevent reconciliation drift.
  // params.fee is the actual fee charged by the network for this transaction.
  const feeMicro = Number(params.fee) || 1000; // fallback 1000 µALGO (Algorand min fee)
  txFeePaid(txId, feeMicro, loanId ? `loan disbursement ${loanId}` : 'oracle payment')
    .catch(() => {}); // already catches internally — belt + suspenders

  return { txId, confirmedRound: Number(result['confirmed-round']) };
}

// ── Oracle balance health check ───────────────────────────────────────────────
async function checkOracleBalance() {
  const address   = WALLETS.oracle || getOracleAccount().addr.toString();
  const balance   = await getBalance(address);
  const threshold = parseInt(process.env.ORACLE_TOPUP_THRESHOLD || '100000000', 10); // 100 ALGO

  if (balance < threshold) {
    console.warn(`[Wallet] ⚠️  Oracle balance ${balance} µALGO below threshold ${threshold} µALGO`);
    await audit.log({
      actor:   'system',
      action:  'wallet.oracle_low_balance',
      payload: { balance, threshold, address },
    });
  } else {
    console.log(`[Wallet] Oracle balance OK: ${balance} µALGO`);
  }

  return balance;
}

module.exports = { getBalance, oraclePay, checkOracleBalance, WALLETS, oracleAccount };
