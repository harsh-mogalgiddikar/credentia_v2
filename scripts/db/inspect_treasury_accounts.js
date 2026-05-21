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
  const r = await client.query(
    "SELECT column_name, data_type FROM information_schema.columns WHERE table_name='treasury_accounts' ORDER BY ordinal_position"
  );
  console.log('=== COLUMNS ===');
  r.rows.forEach(x => console.log(x.column_name, '-', x.data_type));

  const c = await client.query(
    "SELECT conname, contype, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid='treasury_accounts'::regclass::oid"
  );
  console.log('=== CONSTRAINTS ===');
  c.rows.forEach(x => console.log(x.conname, x.contype, '-', x.def));

  const d = await client.query('SELECT * FROM treasury_accounts LIMIT 10');
  console.log('=== ROWS ===');
  d.rows.forEach(x => console.log(JSON.stringify(x)));

  await client.end();
  console.log('Done');
}).catch(e => {
  // table may not exist
  console.log('Error:', e.message);
  client.end().catch(() => {});
});
