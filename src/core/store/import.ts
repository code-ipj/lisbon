/**
 * One-time import of the legacy Chrome in-browser database (Lisbon 0.1.x kept its history in a
 * Turso database inside the extension's OPFS) into the shared local server.
 *
 * The legacy files are plain SQLite-format files, so they are read with the small pure-TS reader in
 * legacy-sqlite.ts: no database engine is shipped. Only closed sessions and ended reminders are
 * imported; rows still open in the legacy file (the browser was quit mid-session and the old
 * crash recovery never ran) have no trustworthy end and are skipped and counted.
 *
 * Runs in the settings page (UI context). It never writes the offline buffer and never generates a
 * clientId: the caller passes the background-owned id of this browser.
 */
import { validateServerUrl } from './settings';
import { openLegacyDb, type Row } from './legacy-sqlite';
import { MAX_IMPORT_ROWS, type ImportReminder, type ImportResult, type ImportRows, type ImportSession } from './types';

/** Files Lisbon 0.1 kept at the OPFS root. */
export const LEGACY_DB_FILE = 'lisbon.db';
export const LEGACY_FILES = [LEGACY_DB_FILE, `${LEGACY_DB_FILE}-wal`] as const;

/** Subset of FileSystemDirectoryHandle used here (OPFS root in production, a fake in tests). */
export interface LegacyDir {
  getFileHandle(name: string): Promise<{ getFile(): Promise<Blob> }>;
  removeEntry(name: string): Promise<void>;
}

export const opfsRoot = async (): Promise<LegacyDir> =>
  (await navigator.storage.getDirectory()) as unknown as LegacyDir;

async function readFile(dir: LegacyDir, name: string): Promise<Uint8Array | undefined> {
  let h;
  try {
    h = await dir.getFileHandle(name);
  } catch {
    return undefined; // NotFoundError / TypeMismatchError: not there
  }
  return new Uint8Array(await (await h.getFile()).arrayBuffer());
}

/** Cheap check (no file contents read): the legacy database file exists and is not empty. */
export async function legacyDbPresent(dir: LegacyDir): Promise<boolean> {
  try {
    const f = await (await dir.getFileHandle(LEGACY_DB_FILE)).getFile();
    return f.size > 0;
  } catch {
    return false;
  }
}

const MAX_STR = 4096;
const clip = (v: unknown): string | null => (typeof v === 'string' ? (v.length > MAX_STR ? v.slice(0, MAX_STR) : v) : null);
const nonNeg = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

export interface LegacyExport {
  rows: ImportRows;
  /** Rows without an end in the legacy file (never imported). */
  open: number;
  /** Rows the server would reject (corrupt values); never imported. */
  invalid: number;
}

function toSession(r: Row): ImportSession | 'open' | 'invalid' {
  const startTs = nonNeg(r.start_ts);
  if (r.end_ts === null && startTs !== null) return 'open';
  const endTs = nonNeg(r.end_ts);
  const url = clip(r.url);
  const domain = clip(r.domain);
  const title = clip(r.title ?? '');
  if (startTs === null || endTs === null || endTs < startTs || url === null || domain === null || title === null) return 'invalid';
  return { url, domain, title, startTs, endTs };
}

function toReminder(r: Row): ImportReminder | 'open' | 'invalid' {
  const createdTs = nonNeg(r.created_ts);
  if (r.ended_ts === null && createdTs !== null) return 'open';
  const endedTs = nonNeg(r.ended_ts);
  const goalMs = nonNeg(r.goal_ms);
  const awayMs = nonNeg(r.away_ms);
  const focusedMs = nonNeg(r.focused_ms ?? 0);
  const targetUrl = clip(r.target_url);
  const a = r.achieved;
  if (
    createdTs === null || endedTs === null || endedTs < createdTs || !goalMs || !awayMs || focusedMs === null ||
    targetUrl === null || (a !== null && typeof a !== 'number')
  ) return 'invalid';
  return { targetUrl, goalMs, awayMs, createdTs, endedTs, focusedMs, achieved: a === null ? null : a !== 0 };
}

/** Converts the legacy file images to import rows (pure; exported for tests). */
export function exportLegacy(db: Uint8Array, wal?: Uint8Array): LegacyExport {
  const legacy = openLegacyDb(db, wal);
  const out: LegacyExport = { rows: { sessions: [], reminders: [] }, open: 0, invalid: 0 };
  for (const r of legacy.rows('sessions')) {
    const s = toSession(r);
    if (s === 'open') out.open++;
    else if (s === 'invalid') out.invalid++;
    else out.rows.sessions.push(s);
  }
  for (const r of legacy.rows('reminders')) {
    const x = toReminder(r);
    if (x === 'open') out.open++;
    else if (x === 'invalid') out.invalid++;
    else out.rows.reminders.push(x);
  }
  return out;
}

/** Reads the legacy database (and its WAL) from the directory. Throws if it is missing or unreadable. */
export async function readLegacy(dir: LegacyDir): Promise<LegacyExport> {
  const db = await readFile(dir, LEGACY_FILES[0]);
  if (!db || db.length === 0) throw new Error('No old Lisbon database was found in this browser.');
  return exportLegacy(db, await readFile(dir, LEGACY_FILES[1]));
}

/** Request sizing: well under the server's 1 MiB body limit and MAX_IMPORT_ROWS per array. */
export const CHUNK_MAX_ROWS = 1000;
export const CHUNK_MAX_BYTES = 512 * 1024;

/** Splits rows into requests of at most `maxRows` rows and about `maxBytes` of JSON (a single row is never split). */
export function chunkRows(rows: ImportRows, maxRows = CHUNK_MAX_ROWS, maxBytes = CHUNK_MAX_BYTES): ImportRows[] {
  const limit = Math.min(maxRows, MAX_IMPORT_ROWS);
  const chunks: ImportRows[] = [];
  let cur: ImportRows = { sessions: [], reminders: [] };
  let n = 0;
  let bytes = 0;
  const push = (kind: 'sessions' | 'reminders', row: ImportSession | ImportReminder) => {
    const size = JSON.stringify(row).length * 3 + 1; // worst case UTF-8 expansion
    if (n > 0 && (n + 1 > limit || bytes + size > maxBytes)) {
      chunks.push(cur);
      cur = { sessions: [], reminders: [] };
      n = 0;
      bytes = 0;
    }
    (cur[kind] as (ImportSession | ImportReminder)[]).push(row);
    n++;
    bytes += size;
  };
  rows.sessions.forEach((r) => push('sessions', r));
  rows.reminders.forEach((r) => push('reminders', r));
  if (n > 0) chunks.push(cur);
  return chunks;
}

export class ImportError extends Error {
  constructor(message: string, readonly kind: 'unconfigured' | 'unreachable' | 'unauthorized' | 'rejected' | 'server') {
    super(message);
    this.name = 'ImportError';
  }
}

export interface ImportProgress {
  done: number;
  total: number;
  inserted: number;
  skipped: number;
}

/**
 * Posts the rows to `importRows` in chunks, in order, tagged with this browser's clientId.
 * Safe to re-run: the server skips rows it already has. Stops at the first failing chunk.
 */
export async function postImport(opts: {
  conn: { url: string; token: string };
  clientId: string;
  rows: ImportRows;
  fetch?: typeof fetch;
  onProgress?: (p: ImportProgress) => void;
}): Promise<ImportResult> {
  let base: string;
  try {
    base = validateServerUrl(opts.conn.url);
  } catch {
    throw new ImportError('The server URL is not valid.', 'unconfigured');
  }
  if (!opts.conn.token) throw new ImportError('Enter the server token first.', 'unconfigured');
  if (!opts.clientId) throw new ImportError('This browser has no Lisbon id yet.', 'unconfigured');
  const f = opts.fetch ?? globalThis.fetch;
  const chunks = chunkRows(opts.rows);
  const total = opts.rows.sessions.length + opts.rows.reminders.length;
  const p: ImportProgress = { done: 0, total, inserted: 0, skipped: 0 };
  opts.onProgress?.({ ...p });
  for (const chunk of chunks) {
    let res: Response;
    try {
      res = await f(`${base}/rpc`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${opts.conn.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ method: 'importRows', args: [chunk, opts.clientId] }),
        signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(60_000) : undefined,
      });
    } catch {
      throw new ImportError('Cannot reach the Lisbon server.', 'unreachable');
    }
    if (res.status === 401 || res.status === 403) throw new ImportError('The server rejected the token.', 'unauthorized');
    let body: { ok?: unknown; result?: Partial<ImportResult>; error?: unknown } | undefined;
    try {
      body = (await res.json()) as typeof body;
    } catch {
      body = undefined;
    }
    if (res.status === 400) {
      const why = typeof body?.error === 'string' ? body.error : 'invalid request';
      throw new ImportError(
        why === 'unknown method'
          ? 'The Lisbon server is too old to import. Update the server and try again.'
          : `The server refused part of the old data (${why}).`,
        'rejected',
      );
    }
    if (!res.ok || body?.ok !== true || typeof body.result?.inserted !== 'number' || typeof body.result?.skipped !== 'number') {
      throw new ImportError(`The server answered with HTTP ${res.status}.`, 'server');
    }
    p.inserted += body.result.inserted;
    p.skipped += body.result.skipped;
    p.done += chunk.sessions.length + chunk.reminders.length;
    opts.onProgress?.({ ...p });
  }
  return { inserted: p.inserted, skipped: p.skipped };
}

/** Deletes the legacy files. Missing files are fine; anything else is reported. */
export async function deleteLegacy(dir: LegacyDir): Promise<void> {
  for (const name of LEGACY_FILES) {
    try {
      await dir.removeEntry(name);
    } catch (e) {
      if ((e as { name?: string })?.name !== 'NotFoundError') throw e;
    }
  }
}
