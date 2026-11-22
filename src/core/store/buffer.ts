import type { KvStorage } from './types';

export type BufferOp = 'insertSession' | 'closeSession' | 'insertReminder' | 'completeReminder';

export interface BufferEntry {
  op: BufferOp;
  args: unknown[];
  /** Negative temporary id handed to the caller (insert ops only). */
  tempId?: number;
}

export type DropHandler = (entry: BufferEntry, reason: string) => void;

interface State {
  entries: BufferEntry[];
  /** Last temp id handed out (0 = none yet); decremented per insert. */
  temp: number;
  /** Temp id -> real id for inserts already replayed (kept so late callers still resolve). */
  idMap: Record<string, number>;
}

export const BUFFER_KEY = 'lisbon.buffer';

const OPS = new Set<string>(['insertSession', 'closeSession', 'insertReminder', 'completeReminder']);

function sanitize(raw: unknown): State {
  const s: State = { entries: [], temp: 0, idMap: {} };
  if (typeof raw !== 'object' || raw === null) return s;
  const r = raw as Record<string, unknown>;
  if (Array.isArray(r.entries)) {
    for (const e of r.entries) {
      if (e && typeof e === 'object' && OPS.has((e as BufferEntry).op) && Array.isArray((e as BufferEntry).args)) {
        s.entries.push(e as BufferEntry);
      }
    }
  }
  if (typeof r.temp === 'number' && r.temp <= 0 && Number.isInteger(r.temp)) s.temp = r.temp;
  if (typeof r.idMap === 'object' && r.idMap !== null) {
    for (const [k, v] of Object.entries(r.idMap)) if (typeof v === 'number') s.idMap[k] = v;
  }
  return s;
}

/**
 * Persistent FIFO of pending writes. All operations are serialised so
 * read-modify-write cycles on the storage key never interleave.
 */
export function createBuffer(storage: KvStorage, cap = 5000, onDrop?: DropHandler) {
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

  return {
    list: () => serial(async () => (await load()).entries),
    size: () => serial(async () => (await load()).entries.length),
    peek: () => serial(async () => (await load()).entries[0]),
    /** Append a write; returns the negative temp id for insert ops. */
    push: (op: BufferOp, args: unknown[]) =>
      serial(async () => {
        const s = await load();
        const entry: BufferEntry = { op, args };
        if (op === 'insertSession' || op === 'insertReminder') {
          s.temp -= 1;
          entry.tempId = s.temp;
        }
        s.entries.push(entry);
        const dropped: BufferEntry[] = [];
        while (s.entries.length > cap) dropped.push(s.entries.shift()!);
        await save(s);
        for (const d of dropped) report(d, 'buffer cap exceeded');
        return entry.tempId;
      }),
    /** Remove the first entry (after the server answered), optionally recording temp -> real. */
    shift: (mapping?: [number, number]) =>
      serial(async () => {
        const s = await load();
        s.entries.shift();
        if (mapping) {
          s.idMap[String(mapping[0])] = mapping[1];
          const keys = Object.keys(s.idMap);
          for (let i = 0; i < keys.length - cap; i++) delete s.idMap[keys[i]!];
        }
        await save(s);
      }),
    resolve: (tempId: number) => serial(async () => (await load()).idMap[String(tempId)]),
    /** True if a not-yet-replayed insert owns this temp id. */
    hasPendingInsert: (tempId: number) =>
      serial(async () => (await load()).entries.some((e) => e.tempId === tempId)),
  };
}

export type Buffer = ReturnType<typeof createBuffer>;
