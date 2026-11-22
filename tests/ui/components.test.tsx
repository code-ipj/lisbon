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
afterEach(() => render(null, host));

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
