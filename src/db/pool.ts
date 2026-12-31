import { Pool } from 'pg';
import { config } from '../utils';

const connectionString = config.DATABASE_URL.includes('?')
  ? config.DATABASE_URL.split('?')[0]
  : config.DATABASE_URL;

// Keep the pool modest: parallel N+1 queries + nodemon/hot-reload leftovers
// easily exhaust small Postgres max_connections ("slots reserved for SUPERUSER").
const envMax = Number(process.env.DB_POOL_MAX);
const poolMax =
  Number.isFinite(envMax) && envMax > 0 ? Math.min(Math.floor(envMax), 20) : 10;

const pool = new Pool({
  connectionString: connectionString,
  ssl: { rejectUnauthorized: false },
  connectionTimeoutMillis: 30000,
  idleTimeoutMillis: 10_000,
  max: poolMax,
  allowExitOnIdle: true,
  query_timeout: 60000,
  statement_timeout: 60000,
});

// Handle pool errors
pool.on('error', (err) => {
  console.error('Unexpected error on idle client', err);
});

// A checked-out client can lose its connection (DB restart / network drop).
// Without a listener, pg emits an unhandled 'error' and crashes the whole server.
pool.on('connect', (client) => {
  client.on('error', (err) => {
    console.error('Database client connection error', err.message);
  });
});

// Test connection on startup
pool
  .query('SELECT NOW()')
  .then(() => {
    console.log('✅ Database connection established');
  })
  .catch((err) => {
    console.error('❌ Database connection failed:', err.message);
    console.error('Database URL (masked):', config.DATABASE_URL?.replace(/:[^:@]+@/, ':****@'));
  });

export default pool;
