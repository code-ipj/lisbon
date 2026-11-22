// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })) as unknown as typeof window.matchMedia;
});
import { act } from 'preact/test-utils';
import { render } from 'preact';
import { App as Settings, type SettingsApi } from '../../src/ui/settings/App';
import { App as Dashboard } from '../../src/ui/dashboard/App';
import { App as Popup, type PopupApi } from '../../src/ui/popup/App';
import { ConnectionBanner } from '../../src/ui/ConnectionBanner';
import { createReader } from '../../src/ui/data';
import { permissionPattern } from '../../src/ui/settings/state';
import { StoreUnavailableError, type ConnectionStatus } from '../../src/core/store/types';

const host = document.createElement('div');
document.body.append(host);
afterEach(() => { render(null, host); localStorage.clear(); vi.restoreAllMocks(); });

const flush = async () => { await act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); }); };
const q = <T extends Element>(sel: string) => host.querySelector<T>(sel)!;
const click = async (el: Element) => { await act(async () => { (el as HTMLElement).click(); }); await flush(); };
const btn = (label: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === label)!;
const typeInto = async (el: HTMLInputElement, v: string) => { await act(async () => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); }); };
const submit = async (form: HTMLFormElement) => { await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); }); await flush(); };

const TOKEN = 'secret-token-value';
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

type Route = (url: string, init?: RequestInit) => Response | Promise<Response>;
function fakeFetch(route: Route) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => route(String(input), init));
}
const healthy: Route = (url) => {
  if (url.endsWith('/health')) return json(200, { ok: true, version: '0.2.0', dbPath: '/data/old.db' });
  return json(404, {});
};

function mkApi(over: Partial<SettingsApi> = {}, saved = { url: 'http://127.0.0.1:27183', token: '' }): SettingsApi {
  return {
    load: async () => saved,
    save: vi.fn(async () => {}),
    requestOrigin: vi.fn(async () => true),
    fetch: fakeFetch(healthy) as unknown as typeof fetch,
    openDashboard: () => {},
    ...over,
  };
}

async function mount(api: SettingsApi) {
  await act(async () => { render(<Settings api={api} />, host); });
  await flush();
}

describe('settings page', () => {
  it('token field is a password input and is never logged', async () => {
    const log = vi.spyOn(console, 'log');
    const warn = vi.spyOn(console, 'warn');
    const err = vi.spyOn(console, 'error');
    await mount(mkApi({}, { url: 'http://127.0.0.1:27183', token: TOKEN }));
    expect(q<HTMLInputElement>('#token').type).toBe('password');
    expect(q<HTMLInputElement>('#token').value).toBe(TOKEN);
    for (const s of [log, warn, err]) for (const call of s.mock.calls) expect(JSON.stringify(call)).not.toContain(TOKEN);
  });

  it('save stores url and token (normalised), with no permission prompt for the default origin', async () => {
    const api = mkApi();
    await mount(api);
    await typeInto(q('#url'), 'http://127.0.0.1:27183/');
    await typeInto(q('#token'), `  ${TOKEN} `);
    await submit(q('form'));
    expect(api.save).toHaveBeenCalledWith({ url: 'http://127.0.0.1:27183', token: TOKEN });
    expect(api.requestOrigin).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Connected to Lisbon server 0.2.0');
  });

  it('save validates: remote host and empty token are refused without saving', async () => {
    const api = mkApi();
    await mount(api);
    await typeInto(q('#url'), 'http://example.com:27183');
    await submit(q('form'));
    expect(api.save).not.toHaveBeenCalled();
    expect(q('#e-url').textContent).toContain('127.0.0.1 or localhost');
    expect(q('#e-token').textContent).toContain('lisbon-server token');
  });

  it('a custom port asks the browser for that origin before saving; denial means not saved', async () => {
    const requestOrigin = vi.fn(async () => false);
    const api = mkApi({ requestOrigin });
    await mount(api);
    await typeInto(q('#url'), 'http://127.0.0.1:28000');
    await typeInto(q('#token'), TOKEN);
    await submit(q('form'));
    expect(requestOrigin).toHaveBeenCalledWith('http://127.0.0.1:28000/*');
    expect(api.save).not.toHaveBeenCalled();
    expect(q('#conn-notice').textContent).toContain('Settings not saved');

    requestOrigin.mockResolvedValue(true);
    await submit(q('form'));
    expect(api.save).toHaveBeenCalledWith({ url: 'http://127.0.0.1:28000', token: TOKEN });
  });

  it('a custom port still saves when the permissions API is missing (feature-detected)', async () => {
    const api = mkApi({ requestOrigin: null });
    await mount(api);
    await typeInto(q('#url'), 'http://localhost:28000');
    await typeInto(q('#token'), TOKEN);
    await submit(q('form'));
    expect(api.save).toHaveBeenCalled();
  });

  it('permission patterns: ports for Chrome, port-less for Firefox, none for the default', () => {
    expect(permissionPattern('http://127.0.0.1:27183')).toBeNull();
    expect(permissionPattern('http://localhost:27183')).toBe('http://localhost:27183/*');
    expect(permissionPattern('http://127.0.0.1:28000', false)).toBe('http://127.0.0.1/*');
  });

  it('test connection: success shows version and current database path', async () => {
    const f = fakeFetch(healthy);
    await mount(mkApi({ fetch: f as unknown as typeof fetch }));
    await typeInto(q('#token'), TOKEN);
    await click(btn('Test connection'));
    const [url, init] = f.mock.calls[0];
    expect(String(url)).toBe('http://127.0.0.1:27183/health');
    expect((init!.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    expect(q('#conn-notice').textContent).toContain('Connected to Lisbon server 0.2.0');
    expect(q('#conn-notice').textContent).toContain('Current database: /data/old.db');
    expect(q('[data-testid=current-path]').textContent).toBe('/data/old.db');
    expect(q<HTMLInputElement>('#dbpath').value).toBe('/data/old.db');
  });

  it('test connection: unauthorized and unreachable have distinct texts', async () => {
    let mode: 'auth' | 'down' = 'auth';
    const f = fakeFetch(() => { if (mode === 'down') throw new TypeError('Failed to fetch'); return new Response(null, { status: 401 }); });
    await mount(mkApi({ fetch: f as unknown as typeof fetch }));
    await typeInto(q('#token'), 'wrong');
    await click(btn('Test connection'));
    const auth = q('#conn-notice').textContent!;
    expect(auth).toContain('The server rejected this token');
    expect(auth).toContain('lisbon-server token');
    mode = 'down';
    await click(btn('Test connection'));
    const down = q('#conn-notice').textContent!;
    expect(down).toContain('Cannot reach a Lisbon server at http://127.0.0.1:27183');
    expect(down).toContain('lisbon-server serve');
    expect(down).not.toEqual(auth);
  });

  it('loading saved settings with a token tests the connection automatically', async () => {
    await mount(mkApi({}, { url: 'http://127.0.0.1:27183', token: TOKEN }));
    expect(q('[data-testid=current-path]').textContent).toBe('/data/old.db');
  });

  it('database path: change asks for confirmation (old file untouched), then POSTs /config', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const f = fakeFetch((url, init) => {
      calls.push({ url, init });
      if (url.endsWith('/config')) return json(200, { ok: true, dbPath: '/data/new.db' });
      return healthy(url, init);
    });
    await mount(mkApi({ fetch: f as unknown as typeof fetch }, { url: 'http://127.0.0.1:27183', token: TOKEN }));
    await typeInto(q('#dbpath'), '/data/new.db');
    await submit(q<HTMLFormElement>('#dbpath').form!);
    expect(calls.some((c) => c.url.endsWith('/config'))).toBe(false); // nothing before confirming
    const dialog = q('[role=alertdialog]');
    expect(dialog.textContent).toContain('/data/new.db');
    expect(dialog.textContent).toContain('/data/old.db is left untouched');
    expect(dialog.textContent).toContain('nothing is moved, copied or deleted');
    expect(document.activeElement).toBe(btn('Switch database'));

    await click(btn('Switch database'));
    const post = calls.find((c) => c.url.endsWith('/config'))!;
    expect(post.url).toBe('http://127.0.0.1:27183/config');
    expect(post.init?.method).toBe('POST');
    expect(JSON.parse(String(post.init?.body))).toEqual({ dbPath: '/data/new.db' });
    expect(host.querySelector('[role=alertdialog]')).toBeNull();
    expect(q('#path-notice').textContent).toContain('Database switched');
    expect(q('[data-testid=current-path]').textContent).toBe('/data/new.db');
  });

  it('database path: cancel sends nothing', async () => {
    const f = fakeFetch(healthy);
    await mount(mkApi({ fetch: f as unknown as typeof fetch }, { url: 'http://127.0.0.1:27183', token: TOKEN }));
    await typeInto(q('#dbpath'), '/data/new.db');
    await submit(q<HTMLInputElement>('#dbpath').form!);
    await click(btn('Cancel'));
    expect(host.querySelector('[role=alertdialog]')).toBeNull();
    expect(f.mock.calls.some(([u]) => String(u).endsWith('/config'))).toBe(false);
  });

  it('database path: a 400 shows the server error text', async () => {
    const f = fakeFetch((url, init) => {
      if (url.endsWith('/config')) return json(400, { ok: false, error: 'Parent directory does not exist: /nope' });
      return healthy(url, init);
    });
    await mount(mkApi({ fetch: f as unknown as typeof fetch }, { url: 'http://127.0.0.1:27183', token: TOKEN }));
    await typeInto(q('#dbpath'), '/nope/x.db');
    await submit(q<HTMLInputElement>('#dbpath').form!);
    await click(btn('Switch database'));
    const n = q('#path-notice').textContent!;
    expect(n).toContain('The server refused this path');
    expect(n).toContain('Parent directory does not exist: /nope');
    expect(q('[data-testid=current-path]').textContent).toBe('/data/old.db');
  });
});

describe('connection banner', () => {
  const cases: [ConnectionStatus, string][] = [
    ['unreachable', 'Cannot reach the Lisbon server'],
    ['unauthorized', 'The Lisbon server rejected the token'],
    ['unconfigured', 'Lisbon is not connected to its server yet'],
  ];

  it.each(cases)('%s: title, exact token command and a settings link', async (status, title) => {
    const open = vi.fn();
    await act(async () => { render(<ConnectionBanner status={status} onOpenSettings={open} />, host); });
    const b = q(`[data-status=${status}]`);
    expect(b.textContent).toContain(title);
    expect([...b.querySelectorAll('code')].map((c) => c.textContent)).toContain('lisbon-server token');
    await click(btn('Open settings'));
    expect(open).toHaveBeenCalled();
  });

  it('renders nothing when ok or unknown', async () => {
    await act(async () => { render(<div><ConnectionBanner status="ok" onOpenSettings={() => {}} /><ConnectionBanner status={null} onOpenSettings={() => {}} /></div>, host); });
    expect(host.querySelector('.banner')).toBeNull();
  });

  it.each(cases)('dashboard shows the %s banner when reads fail with that status', async (status, title) => {
    const open = vi.fn();
    await act(async () => {
      render(<Dashboard load={async () => { throw new StoreUnavailableError(status); }} charts={false} openSettings={open} />, host);
    });
    await flush();
    expect(q(`.banner[data-status=${status}]`).textContent).toContain(title);
    expect(host.textContent).not.toContain('Could not load data');
    await click(q('.banner button'));
    expect(open).toHaveBeenCalled();
  });

  it.each(cases)('popup shows the %s banner from the background status', async (status, title) => {
    const openSettings = vi.fn();
    const api: PopupApi = {
      currentTab: async () => null, status: async () => null, start: async () => ({ ok: true }), cancel: async () => {},
      openDashboard: () => {}, connection: async () => status, openSettings,
    };
    await act(async () => { render(<Popup api={api} />, host); });
    await flush();
    expect(q(`.banner[data-status=${status}]`).textContent).toContain(title);
    expect([...host.querySelectorAll('.banner code')].map((c) => c.textContent)).toContain('lisbon-server token');
    await click(q('.banner button'));
    expect(openSettings).toHaveBeenCalled();
  });

  it('popup shows no banner when the background says ok', async () => {
    const api: PopupApi = {
      currentTab: async () => null, status: async () => null, start: async () => ({ ok: true }), cancel: async () => {},
      openDashboard: () => {}, connection: async () => 'ok',
    };
    await act(async () => { render(<Popup api={api} />, host); });
    await flush();
    expect(host.querySelector('.banner')).toBeNull();
  });
});

describe('UI read client', () => {
  it('reads over POST /rpc with the bearer token and maps failures to connection statuses', async () => {
    const f = fakeFetch(() => json(200, { ok: true, result: [] }));
    const r = createReader({ getSettings: async () => ({ url: 'http://127.0.0.1:27183', token: TOKEN }), fetch: f as unknown as typeof fetch });
    expect(await r.sessionsInRange(1, 2)).toEqual([]);
    const [url, init] = f.mock.calls[0];
    expect(String(url)).toBe('http://127.0.0.1:27183/rpc');
    expect(JSON.parse(String(init!.body))).toEqual({ method: 'sessionsInRange', args: [1, 2] });

    const status = async (fetchImpl: Route, token = TOKEN) => {
      const rr = createReader({ getSettings: async () => ({ url: 'http://127.0.0.1:27183', token }), fetch: fakeFetch(fetchImpl) as unknown as typeof fetch });
      return rr.listReminders().then(() => 'ok', (e) => (e instanceof StoreUnavailableError ? e.status : 'other'));
    };
    expect(await status(() => new Response(null, { status: 401 }))).toBe('unauthorized');
    expect(await status(() => { throw new TypeError('down'); })).toBe('unreachable');
    expect(await status(() => json(200, { ok: true, result: [] }), '')).toBe('unconfigured');
  });

  it('never talks to a non-local host', async () => {
    const f = fakeFetch(() => json(200, { ok: true, result: [] }));
    const r = createReader({ getSettings: async () => ({ url: 'http://example.com', token: TOKEN }), fetch: f as unknown as typeof fetch });
    await expect(r.listReminders()).rejects.toMatchObject({ status: 'unconfigured' });
    expect(f).not.toHaveBeenCalled();
  });
});
