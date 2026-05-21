require('dotenv').config({ path: 'c:/Users/Harsh/Desktop/Credencia-main/.env' });
const { Client } = require('c:/Users/Harsh/Desktop/Credencia-main/node_modules/pg');

const ref = process.env.SUPABASE_URL.replace('https://','').replace('.supabase.co','');
const client = new Client({
  host:     'db.' + ref + '.supabase.co',
  port:     5432,
  database: 'postgres',
  user:     'postgres',
  password: process.env.SUPABASE_DB_PASSWORD,
  ssl:      { rejectUnauthorized: false },
});

client.connect().then(async () => {
  const steps = [
    // Step 1: event_log columns (already applied, will no-op via IF NOT EXISTS)
    {
      name: 'event_log.processed columns',
      sql: `
        ALTER TABLE event_log
          ADD COLUMN IF NOT EXISTS processed    BOOLEAN   DEFAULT FALSE,
          ADD COLUMN IF NOT EXISTS processed_at TIMESTAMPTZ,
          ADD COLUMN IF NOT EXISTS error        TEXT;
      `,
    },
    {
      name: 'event_log unprocessed index',
      sql: `
        CREATE INDEX IF NOT EXISTS idx_event_log_unprocessed
          ON event_log(created_at)
          WHERE processed = FALSE;
      `,
    },
    // Step 2: treasury_ledger_state view
    {
      name: 'treasury_ledger_state view',
      sql: `
        CREATE OR REPLACE VIEW treasury_ledger_state AS
        SELECT
          COALESCE(
            (SELECT SUM(amount_micro) FROM ledger_entries WHERE debit_account  = 'LOANS_RECEIVABLE'), 0
          ) -
          COALESCE(
            (SELECT SUM(amount_micro) FROM ledger_entries WHERE credit_account = 'LOANS_RECEIVABLE'), 0
          ) AS outstanding_loans_micro,
          COALESCE(
            (SELECT SUM(amount_micro) FROM ledger_entries WHERE debit_account  = 'TREASURY'), 0
          ) -
          COALESCE(
            (SELECT SUM(amount_micro) FROM ledger_entries WHERE credit_account = 'TREASURY'), 0
          ) AS ledger_treasury_balance,
          COALESCE(
            (SELECT SUM(amount_micro) FROM ledger_entries WHERE entry_type = 'TX_FEE_EXPENSE'), 0
          ) AS total_fees_paid,
          NOW() AS snapshot_at;
      `,
    },
    // Step 3: Seed TX_FEE_EXPENSE into coa_accounts using correct column names
    {
      name: 'coa_accounts TX_FEE_EXPENSE seed',
      sql: `
        INSERT INTO coa_accounts (code, label, type, description)
        VALUES ('TX_FEE_EXPENSE', 'Algorand Network Fee Expense', 'expense',
                'Network fees paid to Algorand for oracle transactions')
        ON CONFLICT (code) DO NOTHING;
      `,
    },
    // Step 4: Seed treasury_accounts
    {
      name: 'treasury_accounts TX_FEE_EXPENSE seed',
      sql: `
        INSERT INTO treasury_accounts (account_code, balance_micro)
        VALUES ('TX_FEE_EXPENSE', 0)
        ON CONFLICT (account_code) DO NOTHING;
      `,
    },
  ];

  for (const step of steps) {
    try {
      await client.query(step.sql);
      console.log(`  OK: ${step.name}`);
    } catch (e) {
      if (e.message.includes('already exists') || e.message.includes('duplicate')) {
        console.log(`  SKIP: ${step.name}`);
      } else {
        console.error(`  FAIL: ${step.name}: ${e.message.split('\n')[0]}`);
      }
    }
  }

  // Verify final state
  const check = await client.query(
    "SELECT account_code, balance_micro FROM treasury_accounts ORDER BY account_code"
  );
  console.log('\n=== treasury_accounts final state ===');
  check.rows.forEach(r => console.log(' ', r.account_code, r.balance_micro));

  const eventCols = await client.query(
    "SELECT column_name FROM information_schema.columns WHERE table_name='event_log' AND column_name IN ('processed','processed_at','error')"
  );
  console.log('\n=== event_log new columns ===');
  eventCols.rows.forEach(r => console.log(' ', r.column_name));

  await client.end();
  console.log('\nMigration 013 complete');
}).catch(e => {
  console.error('Connect failed:', e.message);
  client.end().catch(() => {});
});
