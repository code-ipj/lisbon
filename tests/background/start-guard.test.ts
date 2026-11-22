import { describe, expect, it } from 'vitest';
import { createStartGuard } from '../../src/background/start-guard';

describe('start guard', () => {
  it('two concurrent starts: only one runs (one insert)', async () => {
    const g = createStartGuard();
    let inserts = 0;
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const insert = async () => { inserts++; await gate; return 1; };
    const a = g.claim(insert);
    const b = g.claim(insert);
    open();
    expect(await b).toEqual({ ok: false });
    expect(await a).toEqual({ ok: true, value: 1 });
    expect(inserts).toBe(1);
    expect(await g.claim(insert)).toEqual({ ok: false }); // still active
    g.release();
    expect((await g.claim(insert)).ok).toBe(true);
  });
  it('a failed start frees the slot', async () => {
    const g = createStartGuard();
    await expect(g.claim(async () => { throw new Error('db'); })).rejects.toThrow('db');
    expect((await g.claim(async () => 1)).ok).toBe(true);
  });
});
