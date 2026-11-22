/**
 * Minimal read-only reader for the SQLite file format, used once to import the legacy in-browser
 * database (Lisbon 0.1 kept it in OPFS as plain `lisbon.db` + `lisbon.db-wal`, byte-for-byte the
 * SQLite format). Reading it this way avoids shipping a database engine in the extension.
 *
 * Supports: any page size, reserved bytes, UTF-8 text, table B-trees (interior + leaf), overflow
 * pages, and a WAL (frames up to the last valid commit, salts and checksums verified).
 * Not supported (never produced by the legacy extension): UTF-16 databases, WITHOUT ROWID tables.
 */

export type SqlValue = null | number | string | Uint8Array;
export type Row = Record<string, SqlValue>;

export class LegacyFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LegacyFormatError';
  }
}

const MAGIC = 'SQLite format 3\0';
const WAL_MAGIC_LE = 0x377f0682;
const WAL_MAGIC_BE = 0x377f0683;

function u16(b: Uint8Array, o: number): number {
  return (b[o]! << 8) | b[o + 1]!;
}
function u32(b: Uint8Array, o: number): number {
  return ((b[o]! << 24) >>> 0) + (b[o + 1]! << 16) + (b[o + 2]! << 8) + b[o + 3]!;
}

/** BigInt -> Number, refusing values a Number cannot hold exactly. */
function safeNumber(v: bigint): number {
  if (v > BigInt(Number.MAX_SAFE_INTEGER) || v < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new LegacyFormatError('integer too large to read exactly');
  }
  return Number(v);
}

/**
 * SQLite varint: 1..9 bytes, big-endian 7-bit groups, the 9th byte contributes 8 bits.
 * Computed exactly (BigInt) and interpreted as a signed 64-bit value, like SQLite.
 */
function varint(b: Uint8Array, o: number): [value: number, size: number] {
  let v = 0n;
  for (let i = 0; i < 8; i++) {
    const c = b[o + i];
    if (c === undefined) throw new LegacyFormatError('truncated varint');
    v = (v << 7n) | BigInt(c & 0x7f);
    if (c < 0x80) return [safeNumber(v), i + 1];
  }
  const c = b[o + 8];
  if (c === undefined) throw new LegacyFormatError('truncated varint');
  return [safeNumber(BigInt.asIntN(64, (v << 8n) | BigInt(c))), 9];
}

/** WAL checksum over `data` (length multiple of 8), seeded with s0/s1. */
function walChecksum(data: Uint8Array, bigEndian: boolean, s0: number, s1: number): [number, number] {
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  for (let i = 0; i < data.length; i += 8) {
    s0 = (s0 + dv.getUint32(i, !bigEndian) + s1) >>> 0;
    s1 = (s1 + dv.getUint32(i + 4, !bigEndian) + s0) >>> 0;
  }
  return [s0, s1];
}

/**
 * Page number -> page bytes from the last committed WAL transaction. Frames from an older WAL
 * generation (other salts), uncommitted frames and a torn tail (bad checksum) are ignored, as SQLite
 * does. A missing or shorter-than-header WAL means "no WAL". A WAL with a full header that is not
 * valid (magic, page size, header checksum) throws: silently ignoring it could drop committed rows
 * that exist only in the WAL, and the user is then offered to delete the files.
 */
function readWal(wal: Uint8Array | undefined, pageSize: number): Map<number, Uint8Array> {
  const pages = new Map<number, Uint8Array>();
  if (!wal || wal.length < 32) return pages;
  const magic = u32(wal, 0);
  if (magic !== WAL_MAGIC_LE && magic !== WAL_MAGIC_BE) throw new LegacyFormatError('the WAL file is not valid (bad magic)');
  const be = magic === WAL_MAGIC_BE;
  let walPageSize = u32(wal, 8);
  if (walPageSize === 1) walPageSize = 65536;
  if (walPageSize !== pageSize) throw new LegacyFormatError('the WAL file does not match the database (page size)');
  const salt1 = u32(wal, 16);
  const salt2 = u32(wal, 20);
  let [s0, s1] = walChecksum(wal.subarray(0, 24), be, 0, 0);
  if (s0 !== u32(wal, 24) || s1 !== u32(wal, 28)) throw new LegacyFormatError('the WAL file is not valid (header checksum)');

  let pending = new Map<number, Uint8Array>();
  const frameSize = 24 + pageSize;
  for (let off = 32; off + frameSize <= wal.length; off += frameSize) {
    if (u32(wal, off + 8) !== salt1 || u32(wal, off + 12) !== salt2) break;
    [s0, s1] = walChecksum(wal.subarray(off, off + 8), be, s0, s1);
    const page = wal.subarray(off + 24, off + frameSize);
    [s0, s1] = walChecksum(page, be, s0, s1);
    if (s0 !== u32(wal, off + 16) || s1 !== u32(wal, off + 20)) break;
    pending.set(u32(wal, off), page);
    if (u32(wal, off + 4) !== 0) {
      // Commit frame: everything up to here is durable.
      for (const [n, p] of pending) pages.set(n, p);
      pending = new Map();
    }
  }
  return pages;
}

export interface LegacyDb {
  /** All rows of a rowid table, columns named from its CREATE TABLE; INTEGER PRIMARY KEY gets the rowid. */
  rows(table: string): Row[];
  /** Names of the user tables. */
  tables(): string[];
}

/** Column names of a CREATE TABLE statement, plus the INTEGER PRIMARY KEY (rowid alias) column if any. */
export function parseColumns(sql: string): { names: string[]; rowidAlias: string | null } {
  const open = sql.indexOf('(');
  const close = sql.lastIndexOf(')');
  if (open < 0 || close < open) throw new LegacyFormatError('unreadable table definition');
  const body = sql.slice(open + 1, close);
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let cur = '';
  for (const ch of body) {
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'" || ch === '`' || ch === '[') quote = ch === '[' ? ']' : ch;
    else if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === ',' && depth === 0) {
      parts.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  parts.push(cur);
  const names: string[] = [];
  let rowidAlias: string | null = null;
  for (const raw of parts) {
    const def = raw.trim();
    if (!def || /^(constraint|primary|unique|check|foreign)\b/i.test(def)) continue;
    const m = /^("([^"]+)"|`([^`]+)`|\[([^\]]+)\]|(\S+))\s*(.*)$/s.exec(def);
    if (!m) continue;
    const name = m[2] ?? m[3] ?? m[4] ?? m[5]!;
    names.push(name);
    if (/^integer\s+primary\s+key\b/i.test(m[6] ?? '')) rowidAlias = name;
  }
  return { names, rowidAlias };
}

/** Opens the database image (and optional WAL image) for reading. Throws LegacyFormatError on a non-SQLite file. */
export function openLegacyDb(file: Uint8Array, wal?: Uint8Array): LegacyDb {
  if (file.length < 100 || new TextDecoder('latin1').decode(file.subarray(0, 16)) !== MAGIC) {
    throw new LegacyFormatError('not a SQLite/Turso database');
  }
  let pageSize = u16(file, 16);
  if (pageSize === 1) pageSize = 65536;
  if (pageSize < 512 || (pageSize & (pageSize - 1)) !== 0) throw new LegacyFormatError('bad page size');
  const usable = pageSize - file[20]!;
  const walPages = readWal(wal, pageSize);
  const enc = walPages.get(1) ?? file;
  if (u32(enc, 56) > 1) throw new LegacyFormatError('only UTF-8 databases are supported');
  const utf8 = new TextDecoder('utf-8');
  // No cell can hold more bytes than the database and WAL images together.
  const maxPayload = file.length + walPages.size * pageSize;

  function page(n: number): Uint8Array {
    const w = walPages.get(n);
    if (w) return w;
    const start = (n - 1) * pageSize;
    if (n < 1 || start + pageSize > file.length) throw new LegacyFormatError(`page ${n} out of range`);
    return file.subarray(start, start + pageSize);
  }

  function payload(p: Uint8Array, off: number, total: number): Uint8Array {
    if (total < 0 || total > maxPayload) throw new LegacyFormatError('cell larger than the database');
    const maxLocal = usable - 35;
    if (total <= maxLocal) return p.subarray(off, off + total);
    const minLocal = Math.floor(((usable - 12) * 32) / 255) - 23;
    const k = minLocal + ((total - minLocal) % (usable - 4));
    const local = k <= maxLocal ? k : minLocal;
    const out = new Uint8Array(total);
    out.set(p.subarray(off, off + local), 0);
    let filled = local;
    let next = u32(p, off + local);
    let guard = 0;
    while (filled < total) {
      if (next === 0 || ++guard > 1_000_000) throw new LegacyFormatError('broken overflow chain');
      const ov = page(next);
      const take = Math.min(usable - 4, total - filled);
      out.set(ov.subarray(4, 4 + take), filled);
      filled += take;
      next = u32(ov, 0);
    }
    return out;
  }

  function record(buf: Uint8Array): SqlValue[] {
    const [hdrLen, n0] = varint(buf, 0);
    let h = n0;
    let d = hdrLen;
    const vals: SqlValue[] = [];
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    while (h < hdrLen) {
      const [t, n] = varint(buf, h);
      h += n;
      if (t === 0) vals.push(null);
      else if (t >= 1 && t <= 6) {
        const len = [0, 1, 2, 3, 4, 6, 8][t]!;
        if (d + len > buf.length) throw new LegacyFormatError('truncated record');
        let v = 0n;
        for (let i = 0; i < len; i++) v = (v << 8n) | BigInt(buf[d + i]!);
        vals.push(safeNumber(BigInt.asIntN(8 * len, v))); // two's complement sign
        d += len;
      } else if (t === 7) {
        vals.push(dv.getFloat64(d));
        d += 8;
      } else if (t === 8) vals.push(0);
      else if (t === 9) vals.push(1);
      else if (t >= 12) {
        const len = t % 2 === 0 ? (t - 12) / 2 : (t - 13) / 2;
        const bytes = buf.subarray(d, d + len);
        vals.push(t % 2 === 0 ? bytes.slice() : utf8.decode(bytes));
        d += len;
      } else throw new LegacyFormatError('reserved serial type');
    }
    return vals;
  }

  /** In-order walk of a table B-tree. */
  function walk(root: number, visit: (rowid: number, values: SqlValue[]) => void): void {
    const stack = [root];
    const seen = new Set<number>();
    while (stack.length) {
      const n = stack.pop()!;
      if (seen.has(n)) throw new LegacyFormatError('cyclic b-tree');
      seen.add(n);
      const p = page(n);
      const hdr = n === 1 ? 100 : 0;
      const type = p[hdr];
      const cells = u16(p, hdr + 3);
      if (type === 0x0d) {
        for (let i = 0; i < cells; i++) {
          let off = u16(p, hdr + 8 + 2 * i);
          const [size, a] = varint(p, off);
          off += a;
          const [rowid, b] = varint(p, off);
          off += b;
          visit(rowid, record(payload(p, off, size)));
        }
      } else if (type === 0x05) {
        const children: number[] = [];
        for (let i = 0; i < cells; i++) children.push(u32(p, u16(p, hdr + 12 + 2 * i)));
        children.push(u32(p, hdr + 8));
        for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
      } else throw new LegacyFormatError(`unexpected page type ${type} in table b-tree`);
    }
  }

  const schema: { type: string; name: string; root: number; sql: string }[] = [];
  walk(1, (_r, v) => {
    schema.push({ type: String(v[0]), name: String(v[1]), root: Number(v[3]), sql: String(v[4] ?? '') });
  });

  return {
    tables: () => schema.filter((s) => s.type === 'table' && !s.name.startsWith('sqlite_')).map((s) => s.name),
    rows(table) {
      const def = schema.find((s) => s.type === 'table' && s.name === table);
      if (!def) return [];
      const { names, rowidAlias } = parseColumns(def.sql);
      const out: Row[] = [];
      walk(def.root, (rowid, vals) => {
        const row: Row = {};
        // Columns added later by ALTER TABLE are missing from older records: they read as NULL.
        names.forEach((name, i) => (row[name] = vals[i] ?? null));
        if (rowidAlias) row[rowidAlias] = rowid;
        out.push(row);
      });
      return out;
    },
  };
}
