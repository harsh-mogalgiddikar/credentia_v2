-- Migration: 012_pool_atomic_rpcs.sql
-- FIX 2: Atomic pool deposit/withdrawal via Postgres functions (SELECT FOR UPDATE row lock)
-- FIX 3: Add liquid_cash_micro column — tracks real available cash separately from NAV

-- ── FIX 3: Add liquid_cash_micro column ───────────────────────────────────────
-- Represents ACTUAL cash sitting in the pool, not including deployed loans.
-- NAV = (liquid_cash_micro + outstanding_loans_micro) / total_shares
-- Only liquid_cash_micro can be withdrawn.
ALTER TABLE pools
  ADD COLUMN IF NOT EXISTS liquid_cash_micro BIGINT NOT NULL DEFAULT 0;

-- Back-fill: for fresh pools liquid_cash = total_assets (no deployed loans yet)
UPDATE pools SET liquid_cash_micro = total_assets_micro WHERE liquid_cash_micro = 0;

-- ── FIX 2+3: Atomic deposit function ──────────────────────────────────────────
-- Uses FOR UPDATE row lock so no two concurrent deposits can race on NAV.
CREATE OR REPLACE FUNCTION process_pool_deposit(
  p_pool_id       UUID,
  p_wallet        TEXT,
  p_amount_micro  BIGINT,
  p_tx_id         TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
AS $$
DECLARE
  v_pool          pools%ROWTYPE;
  v_nav           NUMERIC(20,8);
  v_shares_to_mint NUMERIC(30,8);
  v_new_liquid    BIGINT;
  v_new_assets    BIGINT;
  v_new_shares    NUMERIC(30,8);
  v_new_nav       NUMERIC(20,8);
  v_existing_shares NUMERIC(30,8);
  v_existing_nav    NUMERIC(20,8);
  v_total_shares   NUMERIC(30,8);
  v_avg_nav        NUMERIC(20,8);
BEGIN
  -- Lock the pool row for the duration of this transaction
  SELECT * INTO v_pool FROM pools WHERE id = p_pool_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Pool % not found', p_pool_id;
  END IF;

  -- Calculate current NAV inside the lock
  IF v_pool.total_shares = 0 OR v_pool.total_assets_micro = 0 THEN
    v_nav := 1.0;
  ELSE
    v_nav := v_pool.total_assets_micro::NUMERIC / v_pool.total_shares;
  END IF;

  v_shares_to_mint := p_amount_micro::NUMERIC / v_nav;

  -- FIX 3: Update both total_assets AND liquid_cash
  v_new_liquid  := v_pool.liquid_cash_micro + p_amount_micro;
  v_new_assets  := v_pool.total_assets_micro + p_amount_micro;
  v_new_shares  := v_pool.total_shares + v_shares_to_mint;
  v_new_nav     := CASE WHEN v_new_shares > 0 THEN v_new_assets::NUMERIC / v_new_shares ELSE 1.0 END;

  UPDATE pools SET
    total_assets_micro = v_new_assets,
    liquid_cash_micro  = v_new_liquid,
    total_shares       = v_new_shares,
    nav_per_share      = v_new_nav,
    updated_at         = NOW()
  WHERE id = p_pool_id;

  -- Upsert LP share position (weighted average entry NAV)
  SELECT shares, nav_at_entry INTO v_existing_shares, v_existing_nav
    FROM pool_shares
    WHERE pool_id = p_pool_id AND wallet_address = p_wallet;

  IF FOUND THEN
    v_total_shares := v_existing_shares + v_shares_to_mint;
    v_avg_nav      := (v_existing_shares * v_existing_nav + v_shares_to_mint * v_nav) / v_total_shares;
    UPDATE pool_shares SET
      shares       = v_total_shares,
      nav_at_entry = v_avg_nav,
      updated_at   = NOW()
    WHERE pool_id = p_pool_id AND wallet_address = p_wallet;
  ELSE
    INSERT INTO pool_shares (pool_id, wallet_address, shares, nav_at_entry)
    VALUES (p_pool_id, p_wallet, v_shares_to_mint, v_nav);
  END IF;

  -- Log transaction (ignore duplicate tx_id)
  INSERT INTO pool_transactions (pool_id, wallet_address, type, amount_micro, shares_delta, nav_at_time, tx_id)
  VALUES (p_pool_id, p_wallet, 'deposit', p_amount_micro, v_shares_to_mint, v_nav, p_tx_id)
  ON CONFLICT (tx_id) DO NOTHING;

  RETURN jsonb_build_object(
    'sharesToMint', v_shares_to_mint,
    'nav',          v_nav,
    'newNAV',       v_new_nav,
    'liquidCash',   v_new_liquid,
    'totalAssets',  v_new_assets
  );
END;
$$;

-- ── FIX 2+3: Atomic withdrawal function ──────────────────────────────────────
CREATE OR REPLACE FUNCTION process_pool_withdrawal(
  p_pool_id       UUID,
  p_wallet        TEXT,
  p_amount_micro  BIGINT,
  p_tx_id         TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
AS $$
DECLARE
  v_pool          pools%ROWTYPE;
  v_nav           NUMERIC(20,8);
  v_shares_to_burn NUMERIC(30,8);
  v_new_liquid    BIGINT;
  v_new_assets    BIGINT;
  v_new_shares    NUMERIC(30,8);
  v_new_nav       NUMERIC(20,8);
  v_lp_shares     NUMERIC(30,8);
  v_remaining     NUMERIC(30,8);
BEGIN
  -- Lock pool row
  SELECT * INTO v_pool FROM pools WHERE id = p_pool_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Pool % not found', p_pool_id;
  END IF;

  -- FIX 3: Withdrawal limited to liquid_cash only — cannot withdraw deployed capital
  IF p_amount_micro > v_pool.liquid_cash_micro THEN
    RAISE EXCEPTION 'Insufficient liquid cash: % available, % requested',
      v_pool.liquid_cash_micro, p_amount_micro;
  END IF;

  -- Calculate NAV inside the lock
  IF v_pool.total_shares = 0 OR v_pool.total_assets_micro = 0 THEN
    v_nav := 1.0;
  ELSE
    v_nav := v_pool.total_assets_micro::NUMERIC / v_pool.total_shares;
  END IF;

  v_shares_to_burn := p_amount_micro::NUMERIC / v_nav;

  -- Check LP has enough shares
  SELECT shares INTO v_lp_shares FROM pool_shares
    WHERE pool_id = p_pool_id AND wallet_address = p_wallet FOR UPDATE;

  IF NOT FOUND OR v_lp_shares < v_shares_to_burn THEN
    RAISE EXCEPTION 'Insufficient shares: % held, % required', COALESCE(v_lp_shares, 0), v_shares_to_burn;
  END IF;

  -- FIX 3: Decrease both liquid_cash AND total_assets
  v_new_liquid := v_pool.liquid_cash_micro - p_amount_micro;
  v_new_assets := v_pool.total_assets_micro - p_amount_micro;
  v_new_shares := GREATEST(0, v_pool.total_shares - v_shares_to_burn);
  v_new_nav    := CASE WHEN v_new_shares > 0 THEN v_new_assets::NUMERIC / v_new_shares ELSE 1.0 END;

  UPDATE pools SET
    total_assets_micro = v_new_assets,
    liquid_cash_micro  = v_new_liquid,
    total_shares       = v_new_shares,
    nav_per_share      = v_new_nav,
    updated_at         = NOW()
  WHERE id = p_pool_id;

  -- Burn LP shares
  v_remaining := GREATEST(0, v_lp_shares - v_shares_to_burn);
  UPDATE pool_shares SET shares = v_remaining, updated_at = NOW()
    WHERE pool_id = p_pool_id AND wallet_address = p_wallet;

  -- Log transaction
  INSERT INTO pool_transactions (pool_id, wallet_address, type, amount_micro, shares_delta, nav_at_time, tx_id)
  VALUES (p_pool_id, p_wallet, 'withdrawal', p_amount_micro, -v_shares_to_burn, v_nav, p_tx_id)
  ON CONFLICT (tx_id) DO NOTHING;

  RETURN jsonb_build_object(
    'sharesToBurn', v_shares_to_burn,
    'nav',          v_nav,
    'newNAV',       v_new_nav,
    'liquidCash',   v_new_liquid,
    'totalAssets',  v_new_assets
  );
END;
$$;

-- ── FIX 3: Atomic yield distribution function ─────────────────────────────────
-- ONLY increases liquid_cash_micro when interest is actually received as cash.
-- NAV rises because total_assets rises, but liquid_cash also rises.
-- This ensures NAV always reflects economically real value.
CREATE OR REPLACE FUNCTION distribute_pool_yield(
  p_pool_id       UUID,
  p_interest_micro BIGINT,
  p_lp_yield_bps  INT,
  p_protocol_fee_bps INT
)
RETURNS JSONB
LANGUAGE plpgsql
AS $$
DECLARE
  v_pool        pools%ROWTYPE;
  v_lp_yield    BIGINT;
  v_protocol_fee BIGINT;
  v_insurance   BIGINT;
  v_new_liquid  BIGINT;
  v_new_assets  BIGINT;
  v_new_nav     NUMERIC(20,8);
BEGIN
  SELECT * INTO v_pool FROM pools WHERE id = p_pool_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Pool % not found', p_pool_id;
  END IF;

  v_lp_yield     := floor(p_interest_micro::NUMERIC * p_lp_yield_bps / 10000)::BIGINT;
  v_protocol_fee := floor(p_interest_micro::NUMERIC * p_protocol_fee_bps / 10000)::BIGINT;
  v_insurance    := p_interest_micro - v_lp_yield - v_protocol_fee;

  -- FIX 3: LP yield increases BOTH total_assets (NAV) AND liquid_cash (real cash arrived)
  -- Protocol fee and insurance cut are NOT retained in pool — they exit to protocol wallet
  v_new_liquid := v_pool.liquid_cash_micro + v_lp_yield;
  v_new_assets := v_pool.total_assets_micro + v_lp_yield;
  v_new_nav    := CASE WHEN v_pool.total_shares > 0
                    THEN v_new_assets::NUMERIC / v_pool.total_shares
                    ELSE 1.0 END;

  UPDATE pools SET
    total_assets_micro = v_new_assets,
    liquid_cash_micro  = v_new_liquid,
    nav_per_share      = v_new_nav,
    updated_at         = NOW()
  WHERE id = p_pool_id;

  RETURN jsonb_build_object(
    'lpYield',      v_lp_yield,
    'protocolFee',  v_protocol_fee,
    'insurance',    v_insurance,
    'newNAV',       v_new_nav,
    'liquidCash',   v_new_liquid
  );
END;
$$;

-- ── FIX 3: Loan deployment tracking (decrements liquid_cash when loan funded) ──
-- Called when a pool loan is approved and disbursed.
-- liquid_cash decreases; total_assets stays same (deployed = still an asset).
CREATE OR REPLACE FUNCTION pool_deploy_capital(
  p_pool_id      UUID,
  p_amount_micro BIGINT
)
RETURNS VOID
LANGUAGE plpgsql
AS $$
DECLARE
  v_liquid BIGINT;
BEGIN
  SELECT liquid_cash_micro INTO v_liquid FROM pools WHERE id = p_pool_id FOR UPDATE;
  IF v_liquid < p_amount_micro THEN
    RAISE EXCEPTION 'Pool % insufficient liquid cash for deployment: % < %',
      p_pool_id, v_liquid, p_amount_micro;
  END IF;
  UPDATE pools SET
    liquid_cash_micro = liquid_cash_micro - p_amount_micro,
    updated_at        = NOW()
  WHERE id = p_pool_id;
END;
$$;

-- Called when a pool loan is repaid — returns capital to liquid_cash
CREATE OR REPLACE FUNCTION pool_return_capital(
  p_pool_id      UUID,
  p_principal_micro BIGINT
)
RETURNS VOID
LANGUAGE plpgsql
AS $$
BEGIN
  UPDATE pools SET
    liquid_cash_micro = liquid_cash_micro + p_principal_micro,
    updated_at        = NOW()
  WHERE id = p_pool_id;
END;
$$;

-- ── Invariant check view ───────────────────────────────────────────────────────
-- Monitors: liquid_cash + deployed = total_assets (invariant)
CREATE OR REPLACE VIEW pool_solvency_check AS
SELECT
  p.id,
  p.name,
  p.total_assets_micro,
  p.liquid_cash_micro,
  COALESCE(l.deployed, 0)                                    AS deployed_micro,
  p.liquid_cash_micro + COALESCE(l.deployed, 0)             AS computed_assets,
  p.total_assets_micro - (p.liquid_cash_micro + COALESCE(l.deployed, 0)) AS drift_micro,
  CASE WHEN ABS(p.total_assets_micro - (p.liquid_cash_micro + COALESCE(l.deployed, 0))) < 1000
       THEN 'OK' ELSE 'DRIFT_DETECTED' END                  AS solvency_status
FROM pools p
LEFT JOIN (
  SELECT pool_id, SUM(amount_algo) AS deployed
  FROM loan_applications
  WHERE status IN ('active','approved','overdue')
    AND capital_source = 'pool'
  GROUP BY pool_id
) l ON l.pool_id = p.id;
