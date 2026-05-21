/**
 * Auth Routes — Nonce-challenge wallet authentication.
 *
 * Flow:
 *   1. POST /api/auth/nonce     → issue one-time nonce for wallet address
 *   2. POST /api/auth/verify    → verify Ed25519 signature → set session cookie
 *   3. POST /api/auth/logout    → destroy session
 *   4. GET  /api/auth/me        → return current session address
 */

const express = require('express');
const crypto = require('crypto');
const algosdk = require('algosdk');
const nacl = require('tweetnacl');
const { getRedis } = require('../redis');
const logger = require('../logger');

const router = express.Router();

const NONCE_TTL_SECONDS = 300; // 5 minutes
const NONCE_PREFIX = 'nonce:';
const SIGN_MESSAGE_PREFIX = 'CreditFlow login:\n';

/**
 * Build the MX-prefixed byte array that Pera actually signs (ARC-60).
 * Pera prepends [0x4d, 0x58] ('MX') before Ed25519 signing to prevent
 * transaction malleability. The backend MUST verify against these exact bytes.
 */
function buildMxSignBytes(nonce) {
  const MX = Buffer.from([0x4d, 0x58]); // 'MX'
  const msg = Buffer.from(`${SIGN_MESSAGE_PREFIX}${nonce}`, 'utf8');
  return Buffer.concat([MX, msg]);
}

/**
 * POST /api/auth/nonce
 * Issue a one-time nonce tied to a wallet address.
 */
router.post('/nonce', async (req, res) => {
  try {
    const { address } = req.body;

    if (!address || !algosdk.isValidAddress(address)) {
      return res.status(400).json({ error: 'Invalid Algorand address' });
    }

    const nonce = crypto.randomUUID();
    const redis = getRedis();
    await redis.set(`${NONCE_PREFIX}${address}`, nonce, 'EX', NONCE_TTL_SECONDS);

    res.json({ nonce });
  } catch (err) {
    logger.error(`Nonce error: ${err.message}`, err);
    res.status(500).json({ error: 'Failed to generate nonce' });
  }
});

/**
 * POST /api/auth/verify
 * Verify the Ed25519 signature of the nonce → create session.
 */
router.post('/verify', async (req, res) => {
  try {
    const { address, nonce, signature, mxMessage } = req.body;

    if (!address || !nonce || !signature) {
      return res.status(400).json({ error: 'Missing address, nonce, or signature' });
    }

    if (!algosdk.isValidAddress(address)) {
      return res.status(400).json({ error: 'Invalid Algorand address' });
    }

    // Replay prevention: atomic get+delete of the nonce
    const redis = getRedis();
    const storedNonce = await redis.call('GETDEL', `${NONCE_PREFIX}${address}`);
    if (!storedNonce || storedNonce !== nonce) {
      return res.status(401).json({ error: 'Invalid or expired nonce' });
    }

    // Decode signature from base64
    const sig = Buffer.from(signature, 'base64');
    const publicKey = algosdk.decodeAddress(address).publicKey;

    let messageToVerify;
    if (mxMessage) {
      messageToVerify = Buffer.from(mxMessage, 'base64');
    } else {
      messageToVerify = buildMxSignBytes(nonce);
    }

    let valid = false;

    // Attempt 1: MX-prefixed (ARC-60 / Pera mobile)
    try {
      valid = nacl.sign.detached.verify(
        new Uint8Array(messageToVerify),
        new Uint8Array(sig),
        new Uint8Array(publicKey)
      );
    } catch (err) {
      logger.debug(`MX-prefix verify threw: ${err.message}`);
      valid = false;
    }

    // Attempt 2: Raw message without MX (legacy / Defly / other wallets)
    if (!valid) {
      const rawMsg = Buffer.from(`${SIGN_MESSAGE_PREFIX}${nonce}`, 'utf8');
      try {
        valid = nacl.sign.detached.verify(
          new Uint8Array(rawMsg),
          new Uint8Array(sig),
          new Uint8Array(publicKey)
        );
      } catch (err) {
        logger.debug(`Raw verify threw: ${err.message}`);
        valid = false;
      }
    }

    if (!valid) {
      logger.warn(`Verification failed for address: ${address}`);
      return res.status(401).json({ error: 'Signature verification failed' });
    }

    logger.info(`Verified signature successfully. Setting session for: ${address}`);
    req.session.address = address;

    req.session.save((saveErr) => {
      if (saveErr) {
        logger.error(`session.save() failed: ${saveErr.message}`);
        return res.status(500).json({ error: 'Session save failed' });
      }
      res.json({ ok: true, address });
    });
  } catch (err) {
    logger.error(`Verify error: ${err.message}`, err);
    res.status(500).json({ error: 'Verification failed' });
  }
});

/**
 * POST /api/auth/logout
 * Destroy the session.
 */
router.post('/logout', (req, res) => {
  req.session.destroy((err) => {
    if (err) {
      return res.status(500).json({ error: 'Logout failed' });
    }
    res.clearCookie('connect.sid');
    res.json({ ok: true });
  });
});

/**
 * GET /api/auth/me
 * Return the current session wallet address and admin status.
 */
router.get('/me', (req, res) => {
  if (!req.session || !req.session.address) {
    return res.json({ authenticated: false });
  }
  const adminAddresses = (process.env.ADMIN_ADDRESSES || '').split(',').map(a => a.trim()).filter(Boolean);
  const isAdmin = adminAddresses.includes(req.session.address);
  res.json({ authenticated: true, address: req.session.address, isAdmin });
});

module.exports = router;
