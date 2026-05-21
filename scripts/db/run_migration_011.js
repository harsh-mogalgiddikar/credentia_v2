require('dotenv').config({ path: 'c:/Users/Harsh/Desktop/Credencia-main/.env' });
const { Client } = require('c:/Users/Harsh/Desktop/Credencia-main/node_modules/pg');
const ref = process.env.SUPABASE_URL.replace('https://','').replace('.supabase.co','');

const MIGRATIONS = [
  {
    label: '011a — event_log table',
    sql: `CREATE TABLE IF NOT EXISTS event_log (
      event_id   TEXT PRIMARY KEY,
      type       TEXT NOT NULL,
      payload    JSONB,
      processed  BOOLEAN DEFAULT FALSE,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );`,
  },
  {
    label: '011b — event_log indexes',
    sql: `CREATE INDEX IF NOT EXISTS idx_event_type ON event_log(type);
     CREATE INDEX IF NOT EXISTS idx_event_time ON event_log(created_at DESC);
     CREATE INDEX IF NOT EXISTS idx_event_unprocessed ON event_log(processed, created_at) WHERE processed = FALSE;`,
  },
  {
    label: '011c — users kyc_tier column (for auto-underwriter)',
    sql: `ALTER TABLE users ADD COLUMN IF NOT EXISTS kyc_tier INT NOT NULL DEFAULT 0;`,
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
  console.log('Connected — running Phase 5 migrations...');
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
