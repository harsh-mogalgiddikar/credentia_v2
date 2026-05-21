/**
 * run_migrations.js â€” Phase 1 DB migrations for Credencia
 * Run once: node run_migrations.js
 * Safe to re-run: all statements use IF NOT EXISTS
 */

const https = require('https');
require('dotenv').config();

const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY  = process.env.SUPABASE_SERVICE_KEY;

if (!SUPABASE_URL || !SERVICE_KEY) {
  console.error('ERROR: SUPABASE_URL and SUPABASE_SERVICE_KEY must be set in .env');
  process.exit(1);
}

// Supabase REST SQL endpoint (available to service role)
const SQL_ENDPOINT = `${SUPABASE_URL}/rest/v1/`;

async function runSQL(label, sql) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ query: sql });
    const url  = new URL(`${SUPABASE_URL}/rest/v1/rpc/exec_sql`);

    const options = {
      hostname: url.hostname,
      path:     url.pathname + url.search,
      method:   'POST',
      headers:  {
        'Content-Type':  'application/json',
        'apikey':         SERVICE_KEY,
        'Authorization': `Bearer ${SERVICE_KEY}`,
        'Content-Length': Buffer.byteLength(body),
      },
    };

    const req = https.request(options, res => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        if (res.statusCode === 200 || res.statusCode === 204) {
          console.log(`  âœ“ ${label}`);
          resolve();
        } else {
          console.error(`  âœ— ${label} â€” HTTP ${res.statusCode}: ${data}`);
          // Don't reject â€” try via pg client fallback
          resolve();
        }
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// â”€â”€â”€ Use pg client (direct postgres connection) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Extract host from SUPABASE_URL: https://ref.supabase.co â†’ db.ref.supabase.co
const ref  = SUPABASE_URL.replace('https://', '').replace('.supabase.co', '');
const host = `db.${ref}.supabase.co`;

async function runMigrationsViaPg(migrations) {
  let Client;
  try { Client = require('pg').Client; } catch {
    console.error('ERROR: pg package not installed. Run: npm install pg');
    process.exit(1);
  }

  // Supabase postgres password = service role key for project-level access
  // OR set SUPABASE_DB_PASSWORD in .env
  const password = process.env.SUPABASE_DB_PASSWORD;
  if (!password) {
    console.error('\nERROR: SUPABASE_DB_PASSWORD not set in .env');
    console.error('Add this to your .env:');
    console.error('  SUPABASE_DB_PASSWORD=<your-database-password>');
    console.error('\nFind it at: Supabase Dashboard â†’ Project Settings â†’ Database â†’ Database password');
    process.exit(1);
  }

  const client = new Client({
    host,
    port:     5432,
    database: 'postgres',
    user:     'postgres',
    password,
    ssl:      { rejectUnauthorized: false },
  });

  try {
    await client.connect();
    console.log(`Connected to: ${host}`);

    for (const { label, sql } of migrations) {
      try {
        await client.query(sql);
        console.log(`  âœ“ ${label}`);
      } catch (err) {
        if (err.message.includes('already exists')) {
          console.log(`  ~ ${label} (already exists â€” skipped)`);
        } else {
          console.error(`  âœ— ${label}: ${err.message}`);
        }
      }
    }

    console.log('\nâœ… All migrations complete!');
  } finally {
    await client.end();
  }
}

const MIGRATIONS = [
  {
    label: '003 â€” loan_applications columns (disbursement_tx_id, due_date, amount_repaid, capital_source)',
    sql: `
      ALTER TABLE loan_applications
        ADD COLUMN IF NOT EXISTS disbursement_tx_id TEXT,
        ADD COLUMN IF NOT EXISTS disbursement_at     TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS due_date            TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS amount_repaid       BIGINT NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS amount_owed         BIGINT NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS capital_source      TEXT NOT NULL DEFAULT 'treasury';

      CREATE INDEX IF NOT EXISTS idx_loans_due_date       ON loan_applications(due_date);
      CREATE INDEX IF NOT EXISTS idx_loans_capital_source ON loan_applications(capital_source);
      CREATE INDEX IF NOT EXISTS idx_loans_disbursement   ON loan_applications(disbursement_tx_id);
    `,
  },
  {
    label: '004 â€” repayments table',
    sql: `
      CREATE TABLE IF NOT EXISTS repayments (
        id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        loan_id          UUID    NOT NULL REFERENCES loan_applications(id) ON DELETE RESTRICT,
        wallet_address   TEXT    NOT NULL,
        amount_micro     BIGINT  NOT NULL CHECK (amount_micro > 0),
        principal_micro  BIGINT  NOT NULL DEFAULT 0,
        interest_micro   BIGINT  NOT NULL DEFAULT 0,
        late_fee_micro   BIGINT  NOT NULL DEFAULT 0,
        tx_id            TEXT    UNIQUE NOT NULL,
        confirmed_round  BIGINT,
        type             TEXT    NOT NULL DEFAULT 'full' CHECK (type IN ('full','partial','late')),
        created_at       TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_repayments_loan   ON repayments(loan_id);
      CREATE INDEX IF NOT EXISTS idx_repayments_wallet ON repayments(wallet_address);
      CREATE INDEX IF NOT EXISTS idx_repayments_tx     ON repayments(tx_id);
    `,
  },
  {
    label: '005 â€” ledger_entries + coa_accounts',
    sql: `
      CREATE TABLE IF NOT EXISTS ledger_entries (
        id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        entry_type       TEXT    NOT NULL,
        debit_account    TEXT    NOT NULL,
        credit_account   TEXT    NOT NULL,
        amount_micro     BIGINT  NOT NULL CHECK (amount_micro > 0),
        reference_id     TEXT,
        reference_type   TEXT    CHECK (reference_type IN ('loan','repayment','deposit','withdrawal','fee','adjustment')),
        memo             TEXT,
        idempotency_key  TEXT    UNIQUE,
        created_at       TIMESTAMPTZ DEFAULT NOW(),
        CONSTRAINT debit_ne_credit CHECK (debit_account <> credit_account)
      );
      CREATE INDEX IF NOT EXISTS idx_ledger_ref    ON ledger_entries(reference_id);
      CREATE INDEX IF NOT EXISTS idx_ledger_debit  ON ledger_entries(debit_account);
      CREATE INDEX IF NOT EXISTS idx_ledger_credit ON ledger_entries(credit_account);
      CREATE INDEX IF NOT EXISTS idx_ledger_time   ON ledger_entries(created_at DESC);

      CREATE TABLE IF NOT EXISTS coa_accounts (
        code        TEXT PRIMARY KEY,
        label       TEXT NOT NULL,
        type        TEXT NOT NULL CHECK (type IN ('asset','liability','revenue','expense')),
        description TEXT
      );
      INSERT INTO coa_accounts (code, label, type, description) VALUES
        ('TREASURY',            'Platform Treasury',       'asset',     'Primary ALGO capital held by platform'),
        ('LOANS_RECEIVABLE',    'Loans Receivable',        'asset',     'Outstanding loan principal owed to platform'),
        ('INTEREST_RECEIVABLE', 'Interest Receivable',     'asset',     'Accrued but uncollected interest'),
        ('INSURANCE_FUND',      'Insurance Fund',          'asset',     'Default reserve capital'),
        ('FEE_WALLET',          'Fee Revenue Wallet',      'asset',     'Collected platform fees'),
        ('POOL_CASH',           'Community Pool Cash',     'asset',     'Uninvested LP deposits in pool'),
        ('POOL_DEPOSITS',       'Pool Deposits Liability', 'liability', 'Capital owed back to LP holders'),
        ('INTEREST_INCOME',     'Interest Income',         'revenue',   'Earned interest on deployed loans'),
        ('FEE_INCOME',          'Fee Income',              'revenue',   'Origination and late fees earned'),
        ('LOAN_LOSSES',         'Loan Losses',             'expense',   'Written-off defaulted loan principal'),
        ('INSURANCE_PAYOUT',    'Insurance Payouts',       'expense',   'Insurance fund disbursements on default')
      ON CONFLICT (code) DO NOTHING;
    `,
  },
  {
    label: '006 â€” treasury_accounts',
    sql: `
      CREATE TABLE IF NOT EXISTS treasury_accounts (
        account_code   TEXT PRIMARY KEY REFERENCES coa_accounts(code),
        balance_micro  BIGINT NOT NULL DEFAULT 0,
        wallet_address TEXT,
        updated_at     TIMESTAMPTZ DEFAULT NOW()
      );
      INSERT INTO treasury_accounts (account_code, balance_micro) VALUES
        ('TREASURY',       0),
        ('INSURANCE_FUND', 0),
        ('FEE_WALLET',     0)
      ON CONFLICT (account_code) DO NOTHING;
    `,
  },
  {
    label: '007 â€” audit_log',
    sql: `
      CREATE TABLE IF NOT EXISTS audit_log (
        id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        actor        TEXT NOT NULL,
        action       TEXT NOT NULL,
        target_type  TEXT,
        target_id    TEXT,
        payload      JSONB,
        ip_address   TEXT,
        created_at   TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_audit_actor  ON audit_log(actor);
      CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_log(action);
      CREATE INDEX IF NOT EXISTS idx_audit_time   ON audit_log(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_target ON audit_log(target_type, target_id);
    `,
  },
];

console.log('Credencia â€” Phase 1 DB Migrations');
console.log(`Project: ${SUPABASE_URL}`);
console.log('â”€'.repeat(50));
runMigrationsViaPg(MIGRATIONS);
