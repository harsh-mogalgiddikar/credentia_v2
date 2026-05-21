require('dotenv').config({ path: 'c:/Users/Harsh/Desktop/Credencia-main/backend/backend/.env' });
const { Client } = require('c:/Users/Harsh/Desktop/Credencia-main/node_modules/pg');
const fs = require('fs');
const path = require('path');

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
  console.log('Connected to Supabase DB host: db.' + ref + '.supabase.co');

  const migrationFilePath = path.join(__dirname, '../../supabase/migrations/014_folks_finance_integration.sql');
  const sql = fs.readFileSync(migrationFilePath, 'utf8');

  console.log('Reading migration file 014_folks_finance_integration.sql...');

  // We will split by semicolon but be careful since there are multiple statements.
  // Actually, since client.query can execute multiple commands separated by semicolon in a single call,
  // we can run the entire SQL at once!
  try {
    await client.query(sql);
    console.log('  OK: Migration 014 executed successfully.');
  } catch (e) {
    console.error('  FAIL: Migration 014 failed to execute:', e.message);
  }

  // Check folks_positions structure
  const cols = await client.query(
    "SELECT column_name, data_type FROM information_schema.columns WHERE table_name='folks_positions'"
  );
  console.log('\n=== folks_positions columns ===');
  cols.rows.forEach(r => console.log(' ', r.column_name, '(', r.data_type, ')'));

  // Check treasury_accounts columns
  const treasuryCols = await client.query(
    "SELECT column_name, data_type FROM information_schema.columns WHERE table_name='treasury_accounts' AND column_name LIKE '%algo%'"
  );
  console.log('\n=== treasury_accounts new/relevant columns ===');
  treasuryCols.rows.forEach(r => console.log(' ', r.column_name, '(', r.data_type, ')'));

  await client.end();
  console.log('\nMigration 014 complete');
}).catch(e => {
  console.error('Connect failed:', e.message);
  client.end().catch(() => {});
});
