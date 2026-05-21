require('dotenv').config({ path: 'c:/Users/Harsh/Desktop/Credencia-main/.env' });
const { Client } = require('c:/Users/Harsh/Desktop/Credencia-main/node_modules/pg');
const ref = process.env.SUPABASE_URL.replace('https://','').replace('.supabase.co','');

const MIGRATIONS = [
  {
    label: '010a — pools table',
    sql: `CREATE TABLE IF NOT EXISTS pools (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name TEXT NOT NULL,
      wallet_address TEXT NOT NULL UNIQUE,
      total_shares NUMERIC(30,8) NOT NULL DEFAULT 0,
      nav_per_share NUMERIC(20,8) NOT NULL DEFAULT 1.0,
      total_assets_micro BIGINT NOT NULL DEFAULT 0,
      max_utilization_bps INT NOT NULL DEFAULT 7500,
      lp_yield_bps INT NOT NULL DEFAULT 8000,
      protocol_fee_bps INT NOT NULL DEFAULT 1500,
      insurance_bps INT NOT NULL DEFAULT 500,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','closed')),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );`,
  },
  {
    label: '010b — pool_shares table',
    sql: `CREATE TABLE IF NOT EXISTS pool_shares (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      pool_id UUID NOT NULL REFERENCES pools(id) ON DELETE RESTRICT,
      wallet_address TEXT NOT NULL,
      shares NUMERIC(30,8) NOT NULL DEFAULT 0,
      nav_at_entry NUMERIC(20,8) NOT NULL DEFAULT 1.0,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(pool_id, wallet_address)
    );`,
  },
  {
    label: '010c — pool_transactions table',
    sql: `CREATE TABLE IF NOT EXISTS pool_transactions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      pool_id UUID NOT NULL REFERENCES pools(id),
      wallet_address TEXT NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('deposit','withdrawal','yield_credit')),
      amount_micro BIGINT NOT NULL CHECK (amount_micro > 0),
      shares_delta NUMERIC(30,8),
      nav_at_time NUMERIC(20,8),
      tx_id TEXT UNIQUE,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );`,
  },
  {
    label: '010d — loan_applications pool columns',
    sql: `ALTER TABLE loan_applications
      ADD COLUMN IF NOT EXISTS pool_id UUID REFERENCES pools(id),
      ADD COLUMN IF NOT EXISTS treasury_portion BIGINT NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS pool_portion BIGINT NOT NULL DEFAULT 0;`,
  },
  {
    label: '010e — pool indexes',
    sql: `CREATE INDEX IF NOT EXISTS idx_pool_status ON pools(status);
     CREATE INDEX IF NOT EXISTS idx_pool_shares_wallet ON pool_shares(wallet_address);
     CREATE INDEX IF NOT EXISTS idx_pool_shares_pool ON pool_shares(pool_id);
     CREATE INDEX IF NOT EXISTS idx_pool_tx_pool ON pool_transactions(pool_id);
     CREATE INDEX IF NOT EXISTS idx_pool_tx_wallet ON pool_transactions(wallet_address);
     CREATE INDEX IF NOT EXISTS idx_loans_pool_id ON loan_applications(pool_id) WHERE pool_id IS NOT NULL;`,
  },
];

async function run() {
  const client = new Client({
    host: 'db.' + ref + '.supabase.co',
    port: 5432, database: 'postgres', user: 'postgres',
    password: process.env.SUPABASE_DB_PASSWORD,
    ssl: { rejectUnauthorized: false },
  });
  await client.connect();
  console.log('Connected — running Phase 4 migrations...');
  for (const m of MIGRATIONS) {
    try {
      await client.query(m.sql);
      console.log('  OK:', m.label);
    } catch (e) {
      if (e.message.includes('already exists')) {
        console.log('  ~~ skip:', m.label);
      } else {
        console.error('  ERR:', m.label, '->', e.message);
      }
    }
  }
  console.log('Done!');
  await client.end();
}
run().catch(e => { console.error(e.message); process.exit(1); });
