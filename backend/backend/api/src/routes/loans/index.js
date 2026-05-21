const express = require('express');
const borrowerRouter = require('./borrower');
const adminRouter = require('./admin');
const rateEngine = require('../../services/rateEngine');
const logger = require('../../logger');

const router = express.Router();

// Mount borrower and admin sub-routers directly onto the main loans router
router.use('/', borrowerRouter);
router.use('/admin', adminRouter);

// ── GET /api/loans/rates (public — no auth required) ─────────────────────────
router.get('/rates', async (req, res) => {
  try {
    const snapshot = await rateEngine.getRateSnapshot();
    res.json(snapshot);
  } catch (err) {
    logger.error(`Rate engine error: ${err.message}`, err);
    res.status(500).json({ error: 'Rate engine temporarily unavailable' });
  }
});

module.exports = router;
