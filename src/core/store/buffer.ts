/**
 * Persistent offline write buffer.
 *
 * OWNERSHIP: only the background context (service worker / event page) may write this buffer.
 * UI pages (popup, dashboard, settings) use direct reads through the RPC store and must never
 * append: two contexts appending would race on the read-modify-write of the single storage key.
 */
import type { KvStorage } from './types';

export type BufferOp = 'insertSession' | 'closeSession' | 'insertReminder' | 'completeReminder';

export interface BufferEntry {
  /** Unique, monotonically increasing per buffer; entries are removed by this, never by position. */
  seq: number;
  op: BufferOp;
  args: unknown[];
  /** Negative temporary id handed to the caller (insert ops only). */
  tempId?: number;
}

export type DropHandler = (entry: BufferEntry, reason: string) => void;

interface State {
  entries: BufferEntry[];
  /** Last entry sequence number handed out. */
  seq: number;
  /** Last temp id handed out (0 = none yet); decremented per insert. */
  temp: number;
  /** Temp id -> real id for inserts already replayed (kept so late callers still resolve). */
  idMap: Record<string, number>;
  /** Id of the server database file the real ids here (idMap, queued closes) belong to. */
  db?: string;
}

export const BUFFER_KEY = 'lisbon.buffer';

const OPS = new Set<string>(['insertSession', 'closeSession', 'insertReminder', 'completeReminder']);

function sanitize(raw: unknown): State {
  const s: State = { entries: [], seq: 0, temp: 0, idMap: {} };
  if (typeof raw !== 'object' || raw === null) return s;
  const r = raw as Record<string, unknown>;
  if (Array.isArray(r.entries)) {
    for (const e of r.entries) {
      if (e && typeof e === 'object' && OPS.has((e as BufferEntry).op) && Array.isArray((e as BufferEntry).args)) {
        s.entries.push(e as BufferEntry);
      }
    }
  }
  if (typeof r.seq === 'number' && Number.isInteger(r.seq)) s.seq = r.seq;
  for (const e of s.entries) {
    if (typeof e.seq !== 'number') e.seq = ++s.seq;
    s.seq = Math.max(s.seq, e.seq);
  }
  if (typeof r.temp === 'number' && r.temp <= 0 && Number.isInteger(r.temp)) s.temp = r.temp;
  if (typeof r.idMap === 'object' && r.idMap !== null) {
    for (const [k, v] of Object.entries(r.idMap)) if (typeof v === 'number') s.idMap[k] = v;
  }
  if (typeof r.db === 'string' && r.db) s.db = r.db;
  return s;
}

/**
 * Persistent FIFO of pending writes. All operations are serialised so
 * read-modify-write cycles on the storage key never interleave.
 */
export function createBuffer(storage: KvStorage, cap = 5000, onDrop?: DropHandler, maxBytes = 4_000_000) {
  let lock: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = lock.then(fn, fn);
    lock = p.catch(() => undefined);
    return p;
  };
  const load = async () => sanitize(await storage.get(BUFFER_KEY));
  const save = (s: State) => storage.set(BUFFER_KEY, s);
  const report = (e: BufferEntry, reason: string) => {
    try {
      onDrop?.(e, reason);
    } catch {
      /* a failing logger must not break storage */
    }
  };

  function append(s: State, op: BufferOp, args: unknown[]): { tempId?: number; dropped: BufferEntry[] } {
    const entry: BufferEntry = { seq: ++s.seq, op, args };
    if (op === 'insertSession' || op === 'insertReminder') {
      s.temp -= 1;
      entry.tempId = s.temp;
    }
    s.entries.push(entry);
    const dropped: BufferEntry[] = [];
    while (s.entries.length > cap) dropped.push(s.entries.shift()!);
    // Byte cap (chrome.storage quota): drop oldest until the serialized state fits.
    let bytes = JSON.stringify(s).length;
    while (bytes > maxBytes && s.entries.length > 0) {
      const d = s.entries.shift()!;
      dropped.push(d);
      bytes -= JSON.stringify(d).length + 1;
    }
    return { tempId: entry.tempId, dropped };
  }

  return {
    list: () => serial(async () => (await load()).entries),
    size: () => serial(async () => (await load()).entries.length),
    peek: () => serial(async () => (await load()).entries[0]),
    /** Append a write unconditionally; returns the negative temp id for insert ops. */
    push: (op: BufferOp, args: unknown[]) =>
      serial(async () => {
        const s = await load();
        const { tempId, dropped } = append(s, op, args);
        await save(s);
        for (const d of dropped) report(d, 'buffer cap exceeded');
        return tempId;
      }),
    /**
     * ONE atomic routing decision for a live write (all inside the buffer lock):
     * - close/complete with a temp id: resolved through the id map; if its insert is still
     *   pending the write is queued; if the temp id is unknown the write is dropped (orphan).
     * - anything behind a non-empty buffer is queued to preserve order.
     * - otherwise the caller should send it live (`args` carry resolved real ids).
     */
    route: (op: BufferOp, args: unknown[]) =>
      serial(async (): Promise<
        { action: 'send'; args: unknown[] } | { action: 'queued'; tempId?: number } | { action: 'dropped' }
      > => {
        const s = await load();
        const a = [...args];
        const isInsert = op === 'insertSession' || op === 'insertReminder';
        let mustQueue = s.entries.length > 0;
        if (!isInsert && !(typeof a[0] === 'number' && Number.isSafeInteger(a[0]) && a[0] !== 0)) {
          report({ seq: 0, op, args: a }, 'invalid id (not a non-zero integer); not buffered');
          return { action: 'dropped' };
        }
        if (!isInsert && (a[0] as number) < 0) {
          const real = s.idMap[String(a[0])];
          if (real !== undefined) {
            a[0] = real;
          } else if (s.entries.some((e) => e.tempId === a[0])) {
            mustQueue = true;
          } else {
            report({ seq: 0, op, args: a }, 'references an unknown temporary id (its insert was dropped)');
            return { action: 'dropped' };
          }
        }
        if (!mustQueue) return { action: 'send', args: a };
        const { tempId, dropped } = append(s, op, a);
        await save(s);
        for (const d of dropped) report(d, 'buffer cap exceeded');
        return { action: 'queued', tempId };
      }),
    /**
     * Remove the entry with this seq (after the server answered), recording temp -> real.
     * Returns false if it was no longer present (dropped by the cap while in flight).
     */
    remove: (seq: number, mapping?: [number, number]) =>
      serial(async () => {
        const s = await load();
        const i = s.entries.findIndex((e) => e.seq === seq);
        if (i >= 0) s.entries.splice(i, 1);
        if (mapping) {
          s.idMap[String(mapping[0])] = mapping[1];
          const keys = Object.keys(s.idMap);
          for (let k = 0; k < keys.length - cap; k++) delete s.idMap[keys[k]!];
        }
        await save(s);
        return i >= 0;
      }),
    resolve: (tempId: number) => serial(async () => (await load()).idMap[String(tempId)]),
    /** The database id last seen from the server (undefined until the first answer that names one). */
    getDb: () => serial(async () => (await load()).db),
    /**
     * Records the database id the server just reported. On a change (the server switched files),
     * atomically forgets every real id from the old file: the temp -> real map, and queued
     * closes/completions whose id is real or a temp id already inserted there (the server closed
     * those rows at the switch). Queued inserts, and closes of their temp ids, stay: they belong
     * in the new file.
     */
    noteDb: (db: string) =>
      serial(async (): Promise<'same' | 'first' | 'changed'> => {
        const s = await load();
        if (s.db === db) return 'same';
        if (s.db === undefined) {
          s.db = db;
          await save(s);
          return 'first';
        }
        const stale = (e: BufferEntry) => {
          if (e.op !== 'closeSession' && e.op !== 'completeReminder') return false;
          const id = e.args[0];
          return typeof id !== 'number' || id > 0 || s.idMap[String(id)] !== undefined;
        };
        const dropped = s.entries.filter(stale);
        s.entries = s.entries.filter((e) => !stale(e));
        s.idMap = {};
        s.db = db;
        await save(s);
        for (const d of dropped) report(d, 'the server switched database files; this row was closed there');
        return 'changed';
      }),
  };
}

export type Buffer = ReturnType<typeof createBuffer>;
