import { describe, expect, it } from 'vitest';
import { restoreTabId } from '../../src/background/restore';
import { createStartGuard } from '../../src/background/start-guard';

const matches = (a: string, b: string) => a.split('#')[0] === b.split('#')[0];
const T = 'https://a.com/x';
const base = { storedTabId: 7, targetUrl: T, matches };

describe('restoreTabId', () => {
  it('plain wake, tab alive: keeps the id', () => {
    expect(restoreTabId({ ...base, browserStart: false, lookup: { url: T } })).toBe(7);
  });
  it('plain wake, tab already closed: keeps the id so onRemoved(7) still ends the reminder', () => {
    const id = restoreTabId({ ...base, browserStart: false, lookup: 'gone' });
    expect(id).toBe(7);
    const observed = new Set<number>(id == null ? [] : [id]);
    const removedTab = 7;
    expect(id === removedTab && observed.has(removedTab)).toBe(true);
  });
  it('browser start, stale id now on a different URL: dropped', () => {
    expect(restoreTabId({ ...base, browserStart: true, lookup: { url: 'https://other.com' } })).toBeNull();
    expect(restoreTabId({ ...base, browserStart: true, lookup: 'gone' })).toBeNull();
  });
  it('browser start, id still on the target URL: kept', () => {
    expect(restoreTabId({ ...base, browserStart: true, lookup: { url: T + '#frag' } })).toBe(7);
  });
  it('no stored id stays null', () => {
    expect(restoreTabId({ ...base, storedTabId: null, browserStart: false, lookup: 'gone' })).toBeNull();
  });
});

describe('start guard + failing persist', () => {
  it('a throw inside the claim frees the slot (caller rolls back)', async () => {
    const g = createStartGuard();
    await expect(g.claim(async () => { throw new Error('persist'); })).rejects.toThrow();
    expect(g.isBusy()).toBe(false);
  });
});
