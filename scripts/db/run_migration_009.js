require('dotenv').config({ path: 'c:/Users/Harsh/Desktop/Credencia-main/.env' });
const { Client } = require('c:/Users/Harsh/Desktop/Credencia-main/node_modules/pg');
const ref = process.env.SUPABASE_URL.replace('https://','').replace('.supabase.co','');

const MIGRATIONS = [
  {
    label: '009a — loan_applications risk columns',
    sql: `ALTER TABLE loan_applications ADD COLUMN IF NOT EXISTS overdue_since TIMESTAMPTZ; ALTER TABLE loan_applications ADD COLUMN IF NOT EXISTS defaulted_at TIMESTAMPTZ; ALTER TABLE loan_applications ADD COLUMN IF NOT EXISTS grace_days INT NOT NULL DEFAULT 7;`,
  },
  {
    label: '009b — users risk columns',
    sql: `ALTER TABLE users ADD COLUMN IF NOT EXISTS is_blacklisted BOOLEAN NOT NULL DEFAULT FALSE; ALTER TABLE users ADD COLUMN IF NOT EXISTS max_loan_micro BIGINT NOT NULL DEFAULT 5000000; ALTER TABLE users ADD COLUMN IF NOT EXISTS risk_tier TEXT NOT NULL DEFAULT 'standard';`,
  },
  {
    label: '009c — risk_metrics table',
    sql: `CREATE TABLE IF NOT EXISTS risk_metrics (wallet_address TEXT PRIMARY KEY REFERENCES users(wallet_address), credit_score INT NOT NULL DEFAULT 700, total_loans INT NOT NULL DEFAULT 0, active_loans INT NOT NULL DEFAULT 0, repaid_loans INT NOT NULL DEFAULT 0, defaulted_loans INT NOT NULL DEFAULT 0, total_borrowed BIGINT NOT NULL DEFAULT 0, total_repaid BIGINT NOT NULL DEFAULT 0, updated_at TIMESTAMPTZ DEFAULT NOW());`,
  },
  {
    label: '009d — indexes (one active loan guard + overdue + risk score)',
    sql: `CREATE UNIQUE INDEX IF NOT EXISTS idx_one_active_loan ON loan_applications(wallet_address) WHERE status IN ('pending','approved','active','overdue'); CREATE INDEX IF NOT EXISTS idx_loans_overdue ON loan_applications(due_date) WHERE status IN ('active','overdue'); CREATE INDEX IF NOT EXISTS idx_users_blacklisted ON users(is_blacklisted) WHERE is_blacklisted = TRUE; CREATE INDEX IF NOT EXISTS idx_risk_score ON risk_metrics(credit_score);`,
  },
];

async function run() {
  const client = new Client({
    host:     'db.' + ref + '.supabase.co',
    port:     5432,
    database: 'postgres',
    user:     'postgres',
    password: process.env.SUPABASE_DB_PASSWORD,
    ssl:      { rejectUnauthorized: false },
  });
  await client.connect();
  console.log('Connected — running Phase 3 migrations...');
  for (const m of MIGRATIONS) {
    try {
      await client.query(m.sql);
      console.log('  OK:', m.label);
    } catch (e) {
      if (e.message.includes('already exists')) {
        console.log('  ~~ skip (already exists):', m.label);
      } else {
        console.error('  ERR:', m.label, '->', e.message);
      }
    }
  }
  console.log('Done!');
  await client.end();
}
run().catch(e => { console.error(e.message); process.exit(1); });
