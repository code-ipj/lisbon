import { describe, expect, it } from 'vitest';
import { initialForm, isTrackableUrl, normalizeLink, parseMinutes, planStart } from '../../src/ui/popup/state';

describe('parseMinutes', () => {
  it('accepts positive numbers up to 24h', () => {
    expect(parseMinutes('7')).toBe(7);
    expect(parseMinutes(' 7.5 ')).toBe(7.5);
    expect(parseMinutes('1440')).toBe(1440);
  });
  it.each(['', '0', '-3', 'abc', '1e3', '1441', 'NaN', 'Infinity', '5 min'])('rejects %j', (s) => {
    expect(parseMinutes(s)).toBeNull();
  });
});

describe('urls', () => {
  it('only http(s) is trackable', () => {
    expect(isTrackableUrl('https://youtube.com/watch')).toBe(true);
    expect(isTrackableUrl('chrome://extensions')).toBe(false);
    expect(isTrackableUrl('about:blank')).toBe(false);
    expect(isTrackableUrl('chrome-extension://abc/popup.html')).toBe(false);
    expect(isTrackableUrl(undefined)).toBe(false);
  });
  it('normalizeLink adds https and rejects junk', () => {
    expect(normalizeLink('reddit.com/r/x')).toBe('https://reddit.com/r/x');
    expect(normalizeLink('http://a.com')).toBe('http://a.com/');
    expect(normalizeLink('chrome://settings')).toBeNull();
    expect(normalizeLink('javascript:alert(1)')).toBeNull();
    expect(normalizeLink('  ')).toBeNull();
  });
});

describe('planStart', () => {
  const tab = { id: 7, url: 'https://youtube.com/watch?v=1', title: 'x' };
  it('current tab with preset away', () => {
    expect(planStart(initialForm, tab)).toEqual({
      ok: true,
      request: { type: 'reminder:start', targetUrl: tab.url, goalMs: 25 * 60_000, awayMs: 10 * 60_000, tabId: 7 },
    });
  });
  it('30 minute preset and custom away', () => {
    expect(planStart({ ...initialForm, away: '30' }, tab)).toMatchObject({ ok: true, request: { awayMs: 30 * 60_000 } });
    expect(planStart({ ...initialForm, away: 'custom', awayCustom: '4.5' }, tab)).toMatchObject({ ok: true, request: { awayMs: 270_000 } });
  });
  it('link target has no tabId', () => {
    const p = planStart({ ...initialForm, target: 'link', link: 'reddit.com' }, null);
    expect(p).toMatchObject({ ok: true, request: { targetUrl: 'https://reddit.com/' } });
    expect((p as { request: object }).request).not.toHaveProperty('tabId');
  });
  it('reports every invalid field', () => {
    const p = planStart({ target: 'tab', link: '', goalMinutes: '0', away: 'custom', awayCustom: '' }, { id: 1, url: 'chrome://newtab' });
    expect(p).toMatchObject({ ok: false });
    expect(Object.keys((p as { errors: object }).errors).sort()).toEqual(['away', 'goal', 'target']);
  });
  it('current tab target with no tab is an error, not a throw', () => {
    expect(planStart(initialForm, null)).toMatchObject({ ok: false });
  });
});
