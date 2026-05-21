require('dotenv').config({ path: 'c:/Users/Harsh/Desktop/Credencia-main/.env' });
const { Client } = require('c:/Users/Harsh/Desktop/Credencia-main/node_modules/pg');
const ref = process.env.SUPABASE_URL.replace('https://','').replace('.supabase.co','');
const client = new Client({
  host: 'db.' + ref + '.supabase.co', port: 5432, database: 'postgres', user: 'postgres',
  password: process.env.SUPABASE_DB_PASSWORD, ssl: { rejectUnauthorized: false }
});

client.connect().then(async () => {
  console.log('=== TABLE EXISTENCE CHECK ===');
  const tables = ['ledger_entries', 'repayments', 'audit_log', 'wallet_registry', 'risk_metrics', 'pools', 'pool_shares', 'pool_transactions', 'event_log'];
  for (const t of tables) {
    try {
      const r = await client.query('SELECT count(*) FROM ' + t);
      console.log('OK  ' + t + ' (rows=' + r.rows[0].count + ')');
    } catch(e) { console.log('ERR ' + t + ': ' + e.message.split('\n')[0]); }
  }

  console.log('\n=== INDEXES ===');
  const idx = await client.query("SELECT tablename, indexname FROM pg_indexes WHERE tablename IN ('ledger_entries','loan_applications','pool_shares') ORDER BY tablename, indexname");
  idx.rows.forEach(r => console.log(r.tablename + '  →  ' + r.indexname));

  console.log('\n=== loan_applications COLUMNS ===');
  const col = await client.query("SELECT column_name, data_type, column_default, is_nullable FROM information_schema.columns WHERE table_name='loan_applications' ORDER BY ordinal_position");
  col.rows.forEach(r => console.log(r.column_name.padEnd(22) + r.data_type.padEnd(20) + ' default=' + (r.column_default || 'NULL') + ' nullable=' + r.is_nullable));

  console.log('\n=== ledger_entries UNIQUE CONSTRAINTS ===');
  const lcon = await client.query("SELECT conname, contype FROM pg_constraint WHERE conrelid='ledger_entries'::regclass::oid ORDER BY conname");
  lcon.rows.forEach(r => console.log(r.conname + ' type=' + r.contype));

  console.log('\n=== repayments UNIQUE CONSTRAINTS ===');
  const rcon = await client.query("SELECT conname, contype FROM pg_constraint WHERE conrelid='repayments'::regclass::oid ORDER BY conname");
  rcon.rows.forEach(r => console.log(r.conname + ' type=' + r.contype));

  await client.end();
}).catch(e => console.error('CONNECT ERR:', e.message));
