import type { Db } from './db-worker';

const STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    url TEXT NOT NULL,
    domain TEXT NOT NULL,
    title TEXT NOT NULL,
    start_ts INTEGER NOT NULL,
    end_ts INTEGER,
    client_id TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_start ON sessions (start_ts)`,
  `CREATE TABLE IF NOT EXISTS reminders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    target_url TEXT NOT NULL,
    goal_ms INTEGER NOT NULL,
    away_ms INTEGER NOT NULL,
    created_ts INTEGER NOT NULL,
    ended_ts INTEGER,
    focused_ms INTEGER NOT NULL DEFAULT 0,
    achieved INTEGER,
    client_id TEXT
  )`,
];

async function ensureClientIdColumn(db: Db, table: 'sessions' | 'reminders'): Promise<void> {
  const cols = await db.all<{ name: string }>(`PRAGMA table_info(${table})`);
  if (!cols.some((c) => c.name === 'client_id')) await db.exec(`ALTER TABLE ${table} ADD COLUMN client_id TEXT`);
}

/** Creates tables if missing and upgrades older files. Safe to call on every startup. */
export async function migrate(db: Db): Promise<void> {
  for (const sql of STATEMENTS) await db.exec(sql);
  await ensureClientIdColumn(db, 'sessions');
  await ensureClientIdColumn(db, 'reminders');
}
