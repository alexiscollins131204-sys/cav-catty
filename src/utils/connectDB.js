const { Pool } = require('pg');

let pool = null;

function shouldUseSSL(connectionString) {
  const flag = (process.env.PG_SSL || '').toLowerCase();
  if (flag === 'true' || flag === '1') return true;
  if (flag === 'false' || flag === '0') return false;
  if (!connectionString) return false;

  return (
    connectionString.includes('sslmode=require') ||
    connectionString.includes('neon.tech') ||
    connectionString.includes('supabase.co') ||
    connectionString.includes('supabase.com') ||
    connectionString.includes('render.com') ||
    connectionString.includes('rlwy.net')
  );
}

function getPool() {
  if (pool) return pool;

  const connectionString = process.env.DATABASE_URL;
  const config = connectionString
    ? { connectionString }
    : {
        host: process.env.PGHOST || 'localhost',
        port: Number.parseInt(process.env.PGPORT || '5432', 10),
        database: process.env.PGDATABASE || 'cav_catty',
        user: process.env.PGUSER || 'postgres',
        password: process.env.PGPASSWORD || ''
      };

  if (shouldUseSSL(connectionString || process.env.PGHOST)) {
    config.ssl = { rejectUnauthorized: false };
  }

  pool = new Pool(config);
  pool.on('error', err => {
    console.error('[PostgreSQL Pool Error]:', err.message);
  });

  return pool;
}

let connected = false;
const dbHealth = {
  connected: false,
  lastOkAt: null,
  lastDbError: null
};

async function query(text, params = []) {
  try {
    const res = await getPool().query(text, params);
    dbHealth.connected = true;
    dbHealth.lastOkAt = new Date().toISOString();
    dbHealth.lastDbError = null;
    return res;
  } catch (err) {
    dbHealth.lastDbError = err.message;
    throw err;
  }
}

async function initSchema() {
  const sql = `
    CREATE TABLE IF NOT EXISTS daily_stats (
      user_id TEXT NOT NULL,
      guild_id TEXT NOT NULL,
      username TEXT NOT NULL DEFAULT 'Unknown',
      stat_date TEXT NOT NULL,
      message_count INTEGER NOT NULL DEFAULT 0,
      voice_duration INTEGER NOT NULL DEFAULT 0,
      voice_cam_duration INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, guild_id, stat_date)
    );
    CREATE INDEX IF NOT EXISTS idx_daily_stats_guild_date
      ON daily_stats (guild_id, stat_date);

    CREATE TABLE IF NOT EXISTS competition_stats (
      user_id TEXT NOT NULL,
      guild_id TEXT NOT NULL,
      cycle_id TEXT NOT NULL,
      username TEXT NOT NULL DEFAULT 'Unknown',
      message_count INTEGER NOT NULL DEFAULT 0,
      voice_duration INTEGER NOT NULL DEFAULT 0,
      voice_cam_duration INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, guild_id, cycle_id)
    );
    CREATE INDEX IF NOT EXISTS idx_comp_stats_guild_cycle
      ON competition_stats (guild_id, cycle_id);

    CREATE TABLE IF NOT EXISTS guild_state (
      guild_id TEXT PRIMARY KEY,
      active_month TEXT NOT NULL,
      active_cycle_id TEXT NOT NULL,
      last_announced_month TEXT,
      announce_channel_id TEXT NOT NULL DEFAULT '',
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS monthly_results (
      guild_id TEXT NOT NULL,
      cycle_id TEXT NOT NULL,
      month_key TEXT NOT NULL,
      announced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      top_voice JSONB NOT NULL DEFAULT '[]'::jsonb,
      top_chat JSONB NOT NULL DEFAULT '[]'::jsonb,
      top_final JSONB NOT NULL DEFAULT '[]'::jsonb,
      announcement_text TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (guild_id, cycle_id)
    );
    CREATE INDEX IF NOT EXISTS idx_monthly_results_guild_announced
      ON monthly_results (guild_id, announced_at DESC);
  `;

  await query(sql);
}

async function connectDB() {
  if (connected) return;
  try {
    await query('SELECT 1');
    await initSchema();
    connected = true;
    dbHealth.connected = true;
    dbHealth.lastOkAt = new Date().toISOString();
    dbHealth.lastDbError = null;
    console.log('✅ Đã kết nối PostgreSQL và khởi tạo bảng thành công!');
  } catch (err) {
    dbHealth.connected = false;
    dbHealth.lastDbError = err.message;
    console.error('❌ Lỗi kết nối PostgreSQL:', err.message);
    process.exit(1);
  }
}

async function closeDB() {
  if (pool) {
    await pool.end();
    pool = null;
    connected = false;
    dbHealth.connected = false;
  }
}

function getDbHealth() {
  return { ...dbHealth };
}

module.exports = {
  getPool,
  query,
  initSchema,
  connectDB,
  closeDB,
  getDbHealth,
  shouldUseSSL
};
