-- Migration 014: Folks Finance Integration

-- 1. Create folks_positions table to track fALGO balances and deployed amounts
CREATE TABLE IF NOT EXISTS folks_positions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  wallet_address TEXT NOT NULL, -- The wallet address (oracle/platform wallet) holding the position
  f_token_balance BIGINT NOT NULL DEFAULT 0,   -- fALGO units held (in micro-units equivalent)
  algo_deployed BIGINT NOT NULL DEFAULT 0,      -- microALGO currently in Folks
  last_updated TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  tx_id TEXT,
  CONSTRAINT positive_balance CHECK (f_token_balance >= 0)
);

CREATE INDEX IF NOT EXISTS idx_folks_positions_wallet ON folks_positions(wallet_address);

-- 2. Alter treasury_accounts table to support xALGO consensus staking
ALTER TABLE treasury_accounts
  ADD COLUMN IF NOT EXISTS xalgo_balance BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS algo_value_at_stake BIGINT DEFAULT 0,          -- snapshot ALGO value when staked
  ADD COLUMN IF NOT EXISTS last_staked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS total_yield_earned BIGINT NOT NULL DEFAULT 0;

-- 3. Create staking_positions table to track oracle's staked fTokens in Folks deposit staking program
CREATE TABLE IF NOT EXISTS staking_positions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  oracle_wallet TEXT NOT NULL,
  staking_app_id BIGINT NOT NULL,
  f_token_staked BIGINT NOT NULL DEFAULT 0,
  total_rewards_claimed BIGINT NOT NULL DEFAULT 0,
  last_claim_at TIMESTAMPTZ,
  is_active BOOLEAN NOT NULL DEFAULT true
);

-- 4. Create staking_reward_events table to record claimed reward events
CREATE TABLE IF NOT EXISTS staking_reward_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reward_amount BIGINT NOT NULL,
  reward_asset_id BIGINT NOT NULL DEFAULT 0, -- 0 = ALGO
  tx_id TEXT NOT NULL,
  distributed_to_lenders BOOLEAN NOT NULL DEFAULT false
);

-- 5. Seed coa_accounts and treasury_accounts for folks_staking_rewards if needed
-- We have coa_accounts already, let's see if we should seed any new codes.
-- FOLKS_STAKING_REWARDS could be recorded in ledger_entries. Let's make sure code exists if needed.
INSERT INTO coa_accounts (code, label, type, description)
VALUES ('FOLKS_STAKING_REWARDS', 'Folks Staking Reward Yield', 'revenue', 'Yield earned from Folks Finance deposit staking')
ON CONFLICT (code) DO NOTHING;
