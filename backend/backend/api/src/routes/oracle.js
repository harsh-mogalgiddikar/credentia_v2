'use strict';
/**
 * Oracle Routes — Credencia CreditFlow
 *
 * GET /api/oracle/price — Returns cached ALGO/USD price from Redis.
 *   Populated by the job-worker PRICE_INDEX_SYNC cron (every 5 minutes)
 *   which fetches from the Folks Finance OracleAdapter contract.
 *
 * Integration 4: Decentralized Oracle Price Feeds
 */

const express = require('express');
const { getRedis } = require('../redis');

const router = express.Router();

// ── GET /api/oracle/price ─────────────────────────────────────────────────────

/**
 * Public endpoint — returns the latest ALGO/USD price from Folks Finance oracle.
 * Data is cached in Redis by the job-worker (PRICE_INDEX_SYNC cron every 5 min).
 * Returns { price, updatedAt, source, stale } or { error } if no price is cached.
 */
router.get('/price', async (req, res) => {
  try {
    const redis  = getRedis();
    const cached = await redis.get('oracle:algo_usd_price');

    if (!cached) {
      return res.status(503).json({
        error: 'Price feed not yet available — oracle cron has not synced yet',
        stale: true,
      });
    }

    const data = JSON.parse(cached);

    // Check freshness: warn if > 10 minutes old
    const ageMs = Date.now() - new Date(data.updatedAt).getTime();
    const stale = ageMs > 10 * 60 * 1000; // > 10 minutes

    res.json({
      price:     data.price,
      updatedAt: data.updatedAt,
      source:    data.source,
      stale,
      ageSeconds: Math.floor(ageMs / 1000),
    });

  } catch (err) {
    console.error('[Oracle] Price endpoint error:', err);
    res.status(500).json({ error: 'Failed to fetch price data' });
  }
});

module.exports = router;
