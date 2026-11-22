import type { Session } from '../types';

export interface TrackerStore {
  openSession(s: Omit<Session, 'id' | 'endTs'>): Promise<number>;
  closeSession(id: number, endTs: number): Promise<void>;
}

export interface TrackerDeps {
  store: TrackerStore;
  now: () => number;
  /** Max silence between events/heartbeats before the session is considered interrupted (sleep). */
  maxGapMs?: number;
  /** Called when a store call fails; failures never block later events. */
  onError?: (err: unknown) => void;
}

export interface TabInfo {
  tabId: number;
  url: string;
  title: string;
  incognito: boolean;
}

export type IdleState = 'active' | 'idle' | 'locked';

const DEFAULT_MAX_GAP_MS = 90_000;

/** Hostname without leading "www."; null for anything that is not http(s). */
export function domainOf(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  return u.hostname.replace(/^www\./, '') || null;
}

interface Open {
  id: Promise<number>;
  url: string;
  startTs: number;
  lastTs: number;
}

export function createTracker(deps: TrackerDeps) {
  const maxGap = deps.maxGapMs ?? DEFAULT_MAX_GAP_MS;
  let tab: TabInfo | null = null;
  let focused = true;
  let idle = false;
  let open: Open | null = null;
  let hw = Number.NEGATIVE_INFINITY; // high-water mark: the clock never goes backward
  let queue: Promise<void> = Promise.resolve();

  // Serialise all store calls (open and close) in call order. A failure is reported
  // and isolated: `queue` itself never rejects, so later events still run.
  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn);
    queue = run.then(
      () => undefined,
      (e) => {
        try {
          deps.onError?.(e);
        } catch {
          /* ignore */
        }
      },
    );
    run.catch(() => {}); // callers that never await it must not trigger unhandled rejections
    return run;
  };

  function close(endTs: number): void {
    if (!open) return;
    const o = open;
    open = null;
    const end = Math.max(endTs, o.startTs, o.lastTs); // never negative, never overlaps
    void enqueue(async () => deps.store.closeSession(await o.id, end));
  }

  function wanted(): TabInfo | null {
    if (!tab || tab.incognito || !focused || idle) return null;
    return domainOf(tab.url) ? tab : null;
  }

  function tick(now: number): void {
    if (!open) return;
    if (now - open.lastTs > maxGap) close(open.lastTs); // slept/suspended: stop at last sign of life
    else open.lastTs = Math.max(open.lastTs, now);
  }

  function sync(now: number): void {
    const w = wanted();
    if (open && (!w || w.url !== open.url)) close(now);
    if (w && !open) {
      const startTs = now;
      const p = enqueue(() =>
        deps.store.openSession({ url: w.url, domain: domainOf(w.url)!, title: w.title, startTs }),
      );
      open = { id: p, url: w.url, startTs, lastTs: now };
    }
  }

  const step = async (rawNow: number, mutate: () => void): Promise<void> => {
    const now = (hw = Math.max(hw, rawNow));
    tick(now);
    mutate();
    sync(now);
    await queue;
  };

  return {
    onTabActivated: (t: TabInfo) =>
      step(deps.now(), () => {
        tab = t;
        focused = true;
      }),
    /** Startup state: records the current tab and focus/idle WITHOUT opening a session first. */
    seed: (t: TabInfo, state: { focused: boolean; idle: boolean }) =>
      step(deps.now(), () => {
        tab = t;
        focused = state.focused;
        idle = state.idle;
      }),
    onUrlChanged: (t: TabInfo) =>
      step(deps.now(), () => {
        if (tab && t.tabId === tab.tabId) tab = t; // ignore navigations of background tabs
      }),
    onIdleChange: (state: IdleState) =>
      step(deps.now(), () => {
        idle = state !== 'active';
      }),
    onWindowBlur: () =>
      step(deps.now(), () => {
        focused = false;
      }),
    heartbeat: (now: number) => step(now, () => {}),
    /**
     * Ends the open session now and starts a new one for the same tab (if it is still tracked).
     * Used when the store switched database files: the old row's id no longer means anything.
     */
    split: () =>
      step(deps.now(), () => {
        if (open) close(hw);
      }),
    /** Close sessions left open by a crash/kill at the last known heartbeat. */
    async recover(lastHeartbeat: number, openSessions: { id: number; startTs: number }[]): Promise<void> {
      for (const s of openSessions) {
        const end = Math.max(lastHeartbeat, s.startTs);
        await enqueue(() => deps.store.closeSession(s.id, end)).catch(() => {});
      }
    },
  };
}
