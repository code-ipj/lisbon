import { describe, expect, it, vi } from 'vitest';
import { createBuffer } from '../../src/core/store/buffer';
import type { KvStorage } from '../../src/core/store/types';

function mem(): KvStorage {
  const data = new Map<string, unknown>();
  return {
    async get(k) {
      return data.get(k);
    },
    async set(k, v) {
      data.set(k, structuredClone(v));
    },
  };
}

describe('buffer', () => {
  it('starts empty and appends in order', async () => {
    const b = createBuffer(mem());
    expect(await b.size()).toBe(0);
    await b.push('closeSession', [5, 10]);
    await b.push('completeReminder', [1, true, 2]);
    const l = await b.list();
    expect(l.map((e) => e.op)).toEqual(['closeSession', 'completeReminder']);
  });

  it('assigns unique negative temp ids that survive a new instance', async () => {
    const st = mem();
    const b1 = createBuffer(st);
    const a = await b1.push('insertSession', [{}]);
    const c = await b1.push('insertReminder', [{}]);
    expect(a).toBe(-1);
    expect(c).toBe(-2);
    const b2 = createBuffer(st);
    expect(await b2.push('insertSession', [{}])).toBe(-3);
    expect(await b2.size()).toBe(3);
  });

  it('shift removes the first entry and records the id mapping', async () => {
    const st = mem();
    const b = createBuffer(st);
    await b.push('insertSession', [{}]);
    await b.push('closeSession', [-1, 9]);
    const first = (await b.peek())!;
    expect(await b.remove(first.seq, [-1, 77])).toBe(true);
    expect(await b.resolve(-1)).toBe(77);
    expect((await b.peek())?.op).toBe('closeSession');
    expect(await createBuffer(st).resolve(-1)).toBe(77);
  });

  it('remove is by identity, not position; a cap-dropped entry reports false but still maps', async () => {
    const b = createBuffer(mem(), 2);
    await b.push('insertSession', [{}]); // seq1 tmp -1
    const first = (await b.peek())!;
    await b.push('closeSession', [1, 1]);
    await b.push('closeSession', [2, 2]); // drops seq1
    expect((await b.list()).map((e) => e.seq)).not.toContain(first.seq);
    expect(await b.remove(first.seq, [-1, 55])).toBe(false);
    expect((await b.list()).length).toBe(2); // nothing else removed
    expect(await b.resolve(-1)).toBe(55);
  });

  it('route: send when empty, queue behind pending, resolve mapped ids, drop orphans', async () => {
    const onDrop = vi.fn();
    const b = createBuffer(mem(), 5000, onDrop);
    expect(await b.route('closeSession', [4, 1])).toEqual({ action: 'send', args: [4, 1] });
    expect(await b.route('closeSession', [-9, 1])).toEqual({ action: 'dropped' });
    expect(onDrop).toHaveBeenCalledTimes(1);
    const q = await b.route('insertSession', [{}]);
    expect(q.action).toBe('send');
    await b.push('insertSession', [{}]); // tmp -1 pending
    expect((await b.route('closeSession', [-1, 1])).action).toBe('queued');
    expect((await b.route('closeSession', [8, 1])).action).toBe('queued');
    const first = (await b.peek())!;
    await b.remove(first.seq, [-1, 42]);
    const r = await b.route('closeSession', [-1, 1]);
    expect(r).toMatchObject({ action: 'queued' }); // still behind the other pending close
    expect((await b.list()).at(-1)!.args).toEqual([42, 1]);
  });

  it('caps at cap, dropping the oldest and reporting them', async () => {
    const onDrop = vi.fn();
    const b = createBuffer(mem(), 3, onDrop);
    for (let i = 0; i < 5; i++) await b.push('closeSession', [i, i]);
    const l = await b.list();
    expect(l.map((e) => e.args[0])).toEqual([2, 3, 4]);
    expect(onDrop).toHaveBeenCalledTimes(2);
    expect(onDrop.mock.calls[0][0].args[0]).toBe(0);
  });

  it('default cap is 5000', async () => {
    const st = mem();
    const entries = Array.from({ length: 5000 }, (_, i) => ({ op: 'closeSession', args: [i + 1, 1] }));
    await st.set('lisbon.buffer', { entries, temp: 0, idMap: {} });
    const b = createBuffer(st);
    await b.push('closeSession', [9999, 1]);
    const l = await b.list();
    expect(l.length).toBe(5000);
    expect(l[0]!.args[0]).toBe(2);
    expect(l[4999]!.args[0]).toBe(9999);
  });

  it('byte cap drops the oldest entries and reports them', async () => {
    const onDrop = vi.fn();
    const b = createBuffer(mem(), 5000, onDrop, 2000);
    for (let i = 0; i < 10; i++) await b.push('closeSession', [i + 1, 'x'.repeat(300)]);
    const l = await b.list();
    expect(l.length).toBeLessThan(10);
    expect(l.at(-1)!.args[0]).toBe(10);
    expect(onDrop.mock.calls.length).toBe(10 - l.length);
    expect(JSON.stringify({ entries: l }).length).toBeLessThan(2000);
  });

  it('concurrent pushes do not lose entries', async () => {
    const b = createBuffer(mem());
    await Promise.all(Array.from({ length: 20 }, (_, i) => b.push('closeSession', [i, i])));
    expect(await b.size()).toBe(20);
  });

  it('tolerates corrupt stored data', async () => {
    const st = mem();
    await st.set('lisbon.buffer', 'garbage');
    const b = createBuffer(st);
    expect(await b.size()).toBe(0);
    expect(await b.push('insertSession', [{}])).toBe(-1);
  });
});

describe('buffer: database switches', () => {
  it('first id is recorded, the same id is a no-op, a new id forgets the old file', async () => {
    const st = mem();
    const onDrop = vi.fn();
    const b = createBuffer(st, 5000, onDrop);
    expect(await b.getDb()).toBeUndefined();
    expect(await b.noteDb('A')).toBe('first');
    expect(await b.noteDb('A')).toBe('same');
    const done = await b.push('insertSession', [{}]); // already inserted in A
    await b.remove((await b.peek())!.seq, [done!, 7]);
    await b.push('closeSession', [5, 1]); // real id from A
    await b.push('closeSession', [done!, 2]); // temp id inserted in A
    const pending = await b.push('insertSession', [{}]); // not sent yet: belongs in the new file
    await b.push('closeSession', [pending!, 3]);
    await b.push('completeReminder', [9, true, 1]);
    expect(await createBuffer(st).noteDb('B')).toBe('changed');
    const left = await b.list();
    expect(left.map((e) => [e.op, e.args[0]])).toEqual([['insertSession', {}], ['closeSession', pending]]);
    expect(await b.resolve(done!)).toBeUndefined();
    expect(await b.getDb()).toBe('B');
  });

  it('reports every dropped entry', async () => {
    const onDrop = vi.fn();
    const b = createBuffer(mem(), 5000, onDrop);
    await b.noteDb('A');
    await b.push('closeSession', [5, 1]);
    await b.noteDb('B');
    expect(onDrop).toHaveBeenCalledTimes(1);
  });
});
