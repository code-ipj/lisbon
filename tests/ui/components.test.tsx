// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

// uPlot reads matchMedia at import time; jsdom has none.
vi.hoisted(() => {
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })) as unknown as typeof window.matchMedia;
});
import { act } from 'preact/test-utils';
import { render } from 'preact';
import { App as Dashboard, type Loader } from '../../src/ui/dashboard/App';
import { App as Popup, type PopupApi } from '../../src/ui/popup/App';
import type { Session } from '../../src/core/types';

const host = document.createElement('div');
document.body.append(host);
afterEach(() => { render(null, host); localStorage.clear(); });

const flush = async () => { await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
const NOW = new Date(2026, 10, 18, 18).getTime();
const at = (h: number, m = 0) => new Date(2026, 10, 18, h, m).getTime();
const sess = (domain: string, a: number, b: number): Session => ({ url: `https://${domain}/`, domain, title: domain, startTs: a, endTs: b });
const q = <T extends Element>(sel: string) => host.querySelector<T>(sel)!;
const rowsText = () => [...host.querySelectorAll('tbody th')].map((e) => e.textContent);
const click = async (el: Element) => { await act(async () => { (el as HTMLElement).click(); }); };
const typeInto = async (el: HTMLInputElement, v: string) => { await act(async () => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); }); };

describe('dashboard component', () => {
  const data = {
    sessions: [sess('youtube.com', at(9), at(10)), sess('reddit.com', at(10), at(10, 20)), sess('github.com', at(12), at(12, 10))],
    reminders: [
      { id: 2, targetUrl: 'https://a.com/', goalMs: 600_000, awayMs: 600_000, createdTs: at(14), endedTs: at(15), focusedMs: 600_000, achieved: true },
      { id: 1, targetUrl: 'https://b.com/', goalMs: 600_000, awayMs: 600_000, createdTs: at(8), endedTs: at(9), focusedMs: 60_000, achieved: false },
    ],
  };

  it('renders rows, filters, sorts, and switches period (re-querying with the new range)', async () => {
    const load = vi.fn<Loader>(async () => data);
    await act(async () => { render(<Dashboard load={load} now={() => NOW} charts={false} />, host); });
    await flush();
    expect(rowsText()).toEqual(['youtube.com', 'reddit.com', 'github.com']);
    expect(load).toHaveBeenCalledTimes(1);

    await typeInto(q<HTMLInputElement>('#filter'), 'git');
    expect(rowsText()).toEqual(['github.com']);
    await typeInto(q<HTMLInputElement>('#filter'), 'zzz');
    expect(host.textContent).toContain('No activity matches this filter.');
    await typeInto(q<HTMLInputElement>('#filter'), '');

    const domainTh = [...host.querySelectorAll('thead th')][0];
    await click(domainTh.querySelector('button')!);
    expect(rowsText()).toEqual(['github.com', 'reddit.com', 'youtube.com']);
    expect(domainTh.getAttribute('aria-sort')).toBe('ascending');
    await click(domainTh.querySelector('button')!);
    expect(rowsText()).toEqual(['youtube.com', 'reddit.com', 'github.com']);

    const weekly = [...host.querySelectorAll('.seg button')].find((b) => b.textContent === 'Weekly')!;
    await click(weekly);
    await flush();
    expect(weekly.getAttribute('aria-pressed')).toBe('true');
    expect(load).toHaveBeenCalledTimes(2);
    const range = load.mock.calls[1][0];
    expect(range.to - range.from).toBe(7 * 86_400_000);
  });

  it('shows achieved and not-achieved reminders with text, not colour alone', async () => {
    await act(async () => { render(<Dashboard load={async () => data} now={() => NOW} charts={false} />, host); });
    await flush();
    const items = [...host.querySelectorAll('.reminders li')];
    expect(items.map((l) => l.getAttribute('data-status'))).toEqual(['achieved', 'missed']);
    expect(items[0].textContent).toContain('Achieved');
    expect(items[1].textContent).toContain('Not achieved');
  });

  it('empty state does not throw', async () => {
    await act(async () => { render(<Dashboard load={async () => ({ sessions: [], reminders: [] })} now={() => NOW} />, host); });
    await flush();
    expect(host.textContent).toContain('No activity recorded for this period yet.');
    expect(host.textContent).toContain('No reminders yet');
  });

  it('load failure shows an alert instead of throwing', async () => {
    await act(async () => { render(<Dashboard load={async () => { throw new Error('db down'); }} now={() => NOW} />, host); });
    await flush();
    expect(q('[role=alert]').textContent).toContain('db down');
  });
});

const linkSess = (url: string, a: number, b: number | null, title = 'T'): Session => ({ url, domain: new URL(url).hostname, title, startTs: a, endTs: b });
const modeBtn = (label: string) => [...host.querySelectorAll('[aria-label="View"] button')].find((b) => b.textContent === label)!;
const linkRowsText = () => [...host.querySelectorAll('tbody tr')].map((tr) => tr.textContent);

describe('dashboard: by-link view', () => {
  const data = {
    sessions: [
      linkSess('https://a.com/x', at(9), at(10), 'Page X'),
      linkSess('https://a.com/x#part', at(11), at(11, 30), 'Page X (later)'),
      linkSess('https://a.com/y', at(12), at(12, 10), 'Page Y'),
      linkSess('chrome-extension://abc/dashboard.html', at(13), at(13, 1), 'Own page'),
    ],
    reminders: [],
  };
  const mount = async (load: Loader = async () => data, now = () => NOW) => {
    await act(async () => { render(<Dashboard load={load} now={now} charts={false} />, host); });
    await flush();
  };

  it('is an accessible two-button toggle, By domain by default', async () => {
    await mount();
    const group = q('[aria-label="View"]');
    expect(group.getAttribute('role')).toBe('group');
    expect(modeBtn('By domain').getAttribute('aria-pressed')).toBe('true');
    expect(modeBtn('By link').getAttribute('aria-pressed')).toBe('false');
    expect(modeBtn('By link').tagName).toBe('BUTTON'); // focusable, Enter/Space operable
    expect(host.textContent).toContain('Time per domain');
  });

  it('lists each link once (fragment merged) with title, short URL, time, visits, last visited', async () => {
    await mount();
    await click(modeBtn('By link'));
    expect(modeBtn('By link').getAttribute('aria-pressed')).toBe('true');
    expect(host.textContent).toContain('Time per link');
    const rows = [...host.querySelectorAll('tbody tr')];
    expect(rows).toHaveLength(3);
    const first = rows[0];
    expect(first.querySelector('th')!.textContent).toContain('Page X (later)');
    expect(first.textContent).toContain('a.com/x');
    expect(first.textContent).toContain('1h 30m');
    expect(first.querySelectorAll('td')[1].textContent).toBe('2'); // visits
    expect(first.querySelectorAll('td')[2].textContent).not.toBe('');
    expect([...host.querySelectorAll('thead th')].map((t) => t.textContent!.replace(/[▲▼]/g, '').trim())).toEqual(['Page', 'Time', 'Visits', 'Last visited']);
  });

  it('http(s) URLs are links that open safely in a new tab with the full URL as tooltip; other schemes are plain text', async () => {
    await mount();
    await click(modeBtn('By link'));
    const a = host.querySelector<HTMLAnchorElement>('tbody tr a')!;
    expect(a.getAttribute('href')).toBe('https://a.com/x');
    expect(a.getAttribute('rel')).toBe('noreferrer');
    expect(a.getAttribute('target')).toBe('_blank');
    expect(a.getAttribute('title')).toBe('https://a.com/x');
    const links = [...host.querySelectorAll('tbody a')].map((x) => x.getAttribute('href'));
    expect(links).toEqual(['https://a.com/x', 'https://a.com/y']);
    expect(host.textContent).toContain('Own page'); // still listed
  });

  it('filter and sort apply to the link view; switching back restores the domain table', async () => {
    await mount();
    await click(modeBtn('By link'));
    await typeInto(q<HTMLInputElement>('#filter'), 'page y');
    expect(linkRowsText()).toHaveLength(1);
    await typeInto(q<HTMLInputElement>('#filter'), '');
    const titleTh = [...host.querySelectorAll('thead th')][0];
    await click(titleTh.querySelector('button')!);
    expect(titleTh.getAttribute('aria-sort')).toBe('ascending');
    expect(host.querySelector('tbody tr th')!.textContent).toContain('Own page');
    await click(modeBtn('By domain'));
    expect(rowsText()).toEqual(['a.com', 'abc']);
  });

  it('remembers the chosen view for next time', async () => {
    await mount();
    await click(modeBtn('By link'));
    await act(async () => { render(null, host); });
    await mount();
    expect(modeBtn('By link').getAttribute('aria-pressed')).toBe('true');
  });

  it('zero-length visits are listed with <1s', async () => {
    const d = { sessions: [linkSess('https://z.com/', at(9), at(9), 'Z')], reminders: [] };
    await mount(async () => d);
    expect(host.querySelector('tbody tr')!.textContent).toContain('<1s');
    await click(modeBtn('By link'));
    expect(host.querySelector('tbody tr')!.textContent).toContain('<1s');
  });
});

describe('dashboard: auto-refresh', () => {
  const setVisibility = (v: 'visible' | 'hidden') => {
    Object.defineProperty(document, 'visibilityState', { value: v, configurable: true });
  };
  afterEach(() => { vi.useRealTimers(); setVisibility('visible'); });
  const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

  it('reloads every 5 s while visible and shows a session that appeared after mount, keeping filter and sort', async () => {
    vi.useFakeTimers();
    let n = 0;
    const load = vi.fn<Loader>(async () => ({
      sessions: [linkSess('https://a.com/', at(9), at(10), 'A'), ...(n++ > 0 ? [linkSess('https://new.com/', at(11), at(11), 'N')] : [])],
      reminders: [],
    }));
    await act(async () => { render(<Dashboard load={load} now={() => NOW} charts={false} />, host); });
    await advance(0);
    expect(rowsText()).toEqual(['a.com']);
    await click([...host.querySelectorAll('thead th button')][0]); // sort by domain asc
    await typeInto(q<HTMLInputElement>('#filter'), '.com');
    await advance(5000);
    expect(load).toHaveBeenCalledTimes(2);
    expect(rowsText()).toEqual(['a.com', 'new.com']);
    expect(q<HTMLInputElement>('#filter').value).toBe('.com');
    expect([...host.querySelectorAll('thead th')][0].getAttribute('aria-sort')).toBe('ascending');
    expect(host.textContent).not.toContain('Loading');
  });

  it('does not poll while the page is hidden; becoming visible (or focus) refreshes at once', async () => {
    vi.useFakeTimers();
    const load = vi.fn<Loader>(async () => ({ sessions: [], reminders: [] }));
    await act(async () => { render(<Dashboard load={load} now={() => NOW} charts={false} />, host); });
    await advance(0);
    expect(load).toHaveBeenCalledTimes(1);
    setVisibility('hidden');
    await advance(20_000);
    expect(load).toHaveBeenCalledTimes(1);
    setVisibility('visible');
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    await advance(0);
    expect(load).toHaveBeenCalledTimes(2);
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await advance(0);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('an open session grows with the clock between reloads (measured to now)', async () => {
    vi.useFakeTimers();
    let t = at(10);
    const load = vi.fn<Loader>(async () => ({ sessions: [linkSess('https://a.com/', at(10), null, 'A')], reminders: [] }));
    await act(async () => { render(<Dashboard load={load} now={() => t} charts={false} />, host); });
    await advance(0);
    expect(q('tbody tr').textContent).toContain('<1s');
    t = at(10, 5);
    await advance(5000);
    expect(q('tbody tr').textContent).toContain('5m');
  });

  it('a slow reload never stacks: no new request while one is in flight', async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const load = vi.fn<Loader>(() => new Promise((r) => { release = () => r({ sessions: [], reminders: [] }); }));
    await act(async () => { render(<Dashboard load={load} now={() => NOW} charts={false} />, host); });
    await advance(15_000);
    expect(load).toHaveBeenCalledTimes(1);
    release();
    await advance(0);
    await advance(5000);
    expect(load).toHaveBeenCalledTimes(2);
  });
});

describe('popup component', () => {
  const mk = (over: Partial<PopupApi> = {}): PopupApi => ({
    currentTab: async () => ({ id: 3, url: 'https://youtube.com/watch', title: 'Video' }),
    status: async () => null,
    start: vi.fn(async () => ({ ok: true })),
    cancel: async () => {},
    openDashboard: () => {},
    ...over,
  });

  it('starts a reminder for the current tab with the 30 minute preset', async () => {
    const api = mk();
    await act(async () => { render(<Popup api={api} />, host); });
    await flush();
    await click(host.querySelector('input[name=away][type=radio]:not(:checked)')!); // first unchecked = 30
    await typeInto(q<HTMLInputElement>('#goal'), '45');
    await act(async () => { q<HTMLFormElement>('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    expect(api.start).toHaveBeenCalledWith({ type: 'reminder:start', targetUrl: 'https://youtube.com/watch', goalMs: 45 * 60_000, awayMs: 30 * 60_000, tabId: 3 });
  });

  it('custom away value is validated and then sent', async () => {
    const api = mk();
    await act(async () => { render(<Popup api={api} />, host); });
    await flush();
    const radios = [...host.querySelectorAll<HTMLInputElement>('input[name=away]')];
    await click(radios[2]);
    const submit = () => act(async () => { q<HTMLFormElement>('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    await submit();
    expect(api.start).not.toHaveBeenCalled();
    expect(q('#e-away').textContent).toContain('minutes');
    await typeInto(q<HTMLInputElement>('#away-custom'), '7');
    await submit();
    expect(api.start).toHaveBeenCalledWith(expect.objectContaining({ awayMs: 7 * 60_000 }));
  });

  it('chrome-internal tab: current-tab option disabled, marked untracked, link input shown', async () => {
    const api = mk({ currentTab: async () => ({ id: 1, url: 'chrome://extensions' }) });
    await act(async () => { render(<Popup api={api} />, host); });
    await flush();
    expect(q<HTMLInputElement>('input[name=target]').disabled).toBe(true);
    expect(host.textContent).toContain('Not tracked');
    expect(host.querySelector('#link')).not.toBeNull();
  });

  it('shows a running reminder with cancel, and survives a missing tab', async () => {
    const cancel = vi.fn(async () => {});
    const api = mk({
      currentTab: async () => null,
      status: async () => ({ id: 1, targetUrl: 'https://a.com/', goalMs: 600_000, awayMs: 600_000, createdTs: 0, focusedMs: 60_000 }),
      cancel,
    });
    await act(async () => { render(<Popup api={api} />, host); });
    await flush();
    expect(host.textContent).toContain('Reminder running');
    await click([...host.querySelectorAll('button')].find((b) => b.textContent === 'Cancel reminder')!);
    expect(cancel).toHaveBeenCalled();
    expect(host.textContent).toContain('New attention reminder');
  });

  it('shows a background error', async () => {
    const api = mk({ start: async () => ({ ok: false, error: 'A reminder is already active' }) });
    await act(async () => { render(<Popup api={api} />, host); });
    await flush();
    await act(async () => { q<HTMLFormElement>('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    expect(host.textContent).toContain('already active');
  });
});
