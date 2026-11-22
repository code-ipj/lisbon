import { describe, expect, it } from 'vitest';
import { connect } from '@tursodatabase/database';
import { openDb } from '../../src/core/db/db-worker';

describe('openDb', () => {
  it('creates a table, inserts a row, and all() returns it', async () => {
    const db = await openDb({ path: ':memory:', connect });
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)');
    await db.exec('INSERT INTO t (name) VALUES (?)', ['alice']);
    const rows = await db.all<{ id: number; name: string }>('SELECT id, name FROM t WHERE name = ?', ['alice']);
    expect(rows).toEqual([{ id: 1, name: 'alice' }]);
    await db.close();
  });
});
