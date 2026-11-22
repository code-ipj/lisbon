import type { Db } from './db-worker';

const STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    url TEXT NOT NULL,
    domain TEXT NOT NULL,
    title TEXT NOT NULL,
    start_ts INTEGER NOT NULL,
    end_ts INTEGER,
    client_id TEXT,
    request_id TEXT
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
    client_id TEXT,
    request_id TEXT
  )`,
];

async function ensureColumn(db: Db, table: 'sessions' | 'reminders', column: string): Promise<void> {
  const cols = await db.all<{ name: string }>(`PRAGMA table_info(${table})`);
  if (!cols.some((c) => c.name === column)) await db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
}

/** Creates tables if missing and upgrades older files. Safe to call on every startup. */
export async function migrate(db: Db): Promise<void> {
  for (const sql of STATEMENTS) await db.exec(sql);
  for (const t of ['sessions', 'reminders'] as const) {
    await ensureColumn(db, t, 'client_id');
    await ensureColumn(db, t, 'request_id');
    // Idempotent inserts: a retried insert with the same (client_id, request_id) maps to the existing row.
    await db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_${t}_request ON ${t} (client_id, request_id) WHERE request_id IS NOT NULL`,
    );
  }
}
