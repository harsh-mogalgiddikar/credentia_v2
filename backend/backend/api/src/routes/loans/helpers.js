const algosdk = require('algosdk');
const supabase = require('../../supabase');
const { createAlgodClient } = require('../../algorand');
const config = require('../../config');
const logger = require('../../logger');

const VALID_TRANSITIONS = {
  pending:   ['approved', 'rejected'],
  approved:  ['active', 'rejected'],
  active:    ['repaid', 'overdue'],
  overdue:   ['repaid', 'defaulted'],
  repaid:    [],
  defaulted: [],
  rejected:  [],
};

function assertValidTransition(fromStatus, toStatus) {
  const allowed = VALID_TRANSITIONS[fromStatus] ?? [];
  if (!allowed.includes(toStatus)) {
    throw new Error(`Invalid loan transition: ${fromStatus} → ${toStatus}`);
  }
}

function txnToBase64(txn) {
  return Buffer.from(algosdk.encodeUnsignedTransaction(txn)).toString('base64');
}

function calcRepaymentMicroAlgo(principalMicro, interestBps, tenureDays) {
  const interestFraction = (interestBps / 10000) * (tenureDays / 365);
  const interestMicro = Math.ceil(principalMicro * interestFraction);
  return principalMicro + interestMicro;
}

module.exports = {
  algosdk,
  supabase,
  createAlgodClient,
  config,
  logger,
  VALID_TRANSITIONS,
  assertValidTransition,
  txnToBase64,
  calcRepaymentMicroAlgo,
};
