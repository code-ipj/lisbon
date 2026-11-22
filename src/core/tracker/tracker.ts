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
}

export interface TabInfo {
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
  let queue: Promise<void> = Promise.resolve();

  // Serialise store calls so close never races ahead of its open.
  const enqueue = (fn: () => Promise<void>): Promise<void> => {
    queue = queue.then(fn);
    return queue;
  };

  function close(endTs: number): void {
    if (!open) return;
    const o = open;
    open = null;
    const end = Math.max(endTs, o.startTs); // never negative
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
      const p = deps.store.openSession({ url: w.url, domain: domainOf(w.url)!, title: w.title, startTs });
      open = { id: p, url: w.url, startTs, lastTs: now };
      void enqueue(async () => void (await p));
    }
  }

  const step = async (now: number, mutate: () => void): Promise<void> => {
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
    onUrlChanged: (t: TabInfo) =>
      step(deps.now(), () => {
        tab = t;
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
    /** Close sessions left open by a crash/kill at the last known heartbeat. */
    async recover(lastHeartbeat: number, openSessions: { id: number; startTs: number }[]): Promise<void> {
      for (const s of openSessions) {
        const end = Math.max(lastHeartbeat, s.startTs);
        await enqueue(() => deps.store.closeSession(s.id, end));
      }
    },
  };
}
