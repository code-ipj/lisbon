import type { Db } from './db';

const STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    url TEXT NOT NULL,
    domain TEXT NOT NULL,
    title TEXT NOT NULL,
    start_ts INTEGER NOT NULL,
    end_ts INTEGER,
    client_id TEXT,
    request_id TEXT,
    imported INTEGER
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
    request_id TEXT,
    imported INTEGER
  )`,
];

async function ensureColumn(db: Db, table: 'sessions' | 'reminders', column: string, type: 'TEXT' | 'INTEGER' = 'TEXT'): Promise<void> {
  const cols = await db.all<{ name: string }>(`PRAGMA table_info(${table})`);
  if (!cols.some((c) => c.name === column)) await db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}

/**
 * Natural keys of rows imported from the legacy in-browser database (`imported = 1`).
 * Partial indexes: they only constrain imported rows, so live inserts are never affected.
 */
export const IMPORT_KEYS = {
  sessions: '(client_id, start_ts, url)',
  reminders: '(client_id, created_ts, target_url)',
} as const;

/** Creates tables if missing and upgrades older files. Safe to call on every startup. */
export async function migrate(db: Db): Promise<void> {
  for (const sql of STATEMENTS) await db.exec(sql);
  for (const t of ['sessions', 'reminders'] as const) {
    await ensureColumn(db, t, 'client_id');
    await ensureColumn(db, t, 'request_id');
    await ensureColumn(db, t, 'imported', 'INTEGER');
    // Idempotent inserts: a retried insert with the same (client_id, request_id) maps to the existing row.
    await db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_${t}_request ON ${t} (client_id, request_id) WHERE request_id IS NOT NULL`,
    );
    // Idempotent legacy import: one imported row per natural key and client.
    await db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_${t}_import ON ${t} ${IMPORT_KEYS[t]} WHERE imported = 1`);
  }
}
