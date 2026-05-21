require('dotenv').config({ path: 'c:/Users/Harsh/Desktop/Credencia-main/.env' });
const { Client } = require('c:/Users/Harsh/Desktop/Credencia-main/node_modules/pg');
const fs         = require('fs');

const ref = process.env.SUPABASE_URL.replace('https://','').replace('.supabase.co','');
const client = new Client({
  host:     'db.' + ref + '.supabase.co',
  port:     5432,
  database: 'postgres',
  user:     'postgres',
  password: process.env.SUPABASE_DB_PASSWORD,
  ssl:      { rejectUnauthorized: false },
});

const MIGRATIONS = [
  'c:/Users/Harsh/Desktop/Credencia-main/supabase/migrations/012_pool_atomic_rpcs.sql',
  'c:/Users/Harsh/Desktop/Credencia-main/supabase/migrations/013_event_log_processing.sql',
];

client.connect().then(async () => {
  for (const migFile of MIGRATIONS) {
    const name = migFile.split('/').pop();
    const sql  = fs.readFileSync(migFile, 'utf8');
    try {
      await client.query(sql);
      console.log(`  OK: ${name}`);
    } catch (e) {
      // Already exists errors are OK (IF NOT EXISTS used throughout)
      if (e.message.includes('already exists') || e.message.includes('duplicate')) {
        console.log(`  SKIP (already exists): ${name}`);
      } else {
        console.error(`  FAIL: ${name}: ${e.message.split('\n')[0]}`);
      }
    }
  }
  await client.end();
  console.log('Done');
}).catch(e => console.error('Connect failed:', e.message));
