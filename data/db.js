// ---------------------------------------------------------------------------
// Neon (Postgres) backing layer — OPTIONAL and fully backwards-compatible.
//
// Enabled ONLY when the DATABASE_URL environment variable is set (your Neon
// connection string). When it is NOT set, every function here is a safe no-op
// and the app behaves exactly as before (disk-file persistence only).
//
// Two JSON documents are stored in one tiny key/value table:
//   'store'        -> the full live data store (same shape as .data/store.json)
//   'vault-export' -> the last uploaded vault snapshot
//                     (same shape as .data/vault-export.json)
//
// This makes Neon the permanent source of truth that survives every Render
// redeploy (Render's free-tier disk is ephemeral and is wiped on redeploy).
// ---------------------------------------------------------------------------
const CONN = process.env.DATABASE_URL || '';
const ENABLED = !!CONN;

let pool = null;
let readyPromise = null;
let PgPool = null;

function getPool() {
  if (!ENABLED) return null;
  // Lazy-require so a deployment that somehow skipped `npm install` (no pg
  // module) degrades gracefully to disk-only persistence instead of crashing.
  if (!PgPool) {
    try { PgPool = require('pg').Pool; }
    catch (e) { console.error('[neon] pg module not installed — Neon disabled:', e.message); return null; }
  }
  if (!pool) {
    // Neon requires TLS. Local Postgres (development/testing) does not — so
    // SSL is enabled automatically unless the host is localhost or the
    // connection string explicitly says sslmode=disable.
    const needsSsl = !/localhost|127\.0\.0\.1/i.test(CONN) && !/sslmode=disable/i.test(CONN);
    pool = new PgPool({
      connectionString: CONN,
      ssl: needsSsl ? { rejectUnauthorized: false } : false,
      max: 2,                       // tiny pool — writes are debounced already
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000
    });
    pool.on('error', (e) => console.error('[neon] pool error:', e.message));
  }
  return pool;
}

// Creates the kv table once per process. Safe to call on every boot.
async function ensureTable() {
  const p = getPool();
  if (!p) return false;
  if (!readyPromise) {
    readyPromise = p.query(`
      CREATE TABLE IF NOT EXISTS kv_store (
        key         TEXT PRIMARY KEY,
        value       JSONB NOT NULL,
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `).then(() => true).catch((e) => {
      console.error('[neon] init failed (is DATABASE_URL correct?):', e.message);
      readyPromise = null; // allow retry on next call
      return false;
    });
  }
  return readyPromise;
}

// Load one JSON document by key. Returns null when missing/unreachable.
async function loadKey(key) {
  if (!(await ensureTable())) return null;
  try {
    const r = await getPool().query('SELECT value FROM kv_store WHERE key = $1', [key]);
    return r.rows.length ? r.rows[0].value : null;
  } catch (e) {
    console.error('[neon] load failed:', e.message);
    return null;
  }
}

// Upsert one JSON document by key.
async function saveKey(key, value) {
  if (!(await ensureTable())) return false;
  try {
    await getPool().query(
      `INSERT INTO kv_store (key, value, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [key, JSON.stringify(value)]
    );
    return true;
  } catch (e) {
    console.error('[neon] save failed:', e.message);
    return false;
  }
}

// Lightweight connectivity check used by the admin status endpoint.
async function ping() {
  if (!ENABLED) return { enabled: false, connected: false };
  if (!(await ensureTable())) return { enabled: true, connected: false };
  try {
    await getPool().query('SELECT 1');
    return { enabled: true, connected: true };
  } catch (e) {
    return { enabled: true, connected: false, error: e.message };
  }
}

module.exports = { enabled: ENABLED, loadKey, saveKey, ping };
