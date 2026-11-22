/**
 * Background wiring: browser events -> tracker/reminders -> database.
 *
 * SINGLE-OWNER INVARIANT: this file never opens the database directly on Chrome. All SQL goes
 * through createDbAccess() (offscreen doc on Chrome, in-page owner on Firefox), so exactly one
 * context holds the Turso file. See db-access.ts.
 *
 * The Chrome service worker and the Firefox event page can both be torn down at any time, so
 * every wake runs start() once, which (1) closes sessions left open by the previous life at the
 * last persisted heartbeat, (2) restores the active reminder, (3) re-seeds from browser state.
 * Every event handler awaits start() before acting, and listeners are registered synchronously.
 */
import { createTracker, type IdleState, type TabInfo } from '../core/tracker/tracker';
import { startReminder, type ActiveReminder, type ReminderAction } from '../core/reminders/reminders';
import { closeSession, completeReminder, insertReminder, insertSession, listReminders, openSessionsAll } from '../core/db/queries';
import { isDbMessage } from '../core/db/messages';
import type { Db } from '../core/db/db-worker';
import { createDbAccess, type DbAccess } from './db-access';
import { isBgRequest, type BgRequest, type BgResponse } from './api';
import { createStartGuard } from './start-guard';
import { restoreTabId, type TabLookup } from './restore';
import { activationDecision, focusChangeDecision, reconcileDecision, type WinState } from './focus';

const HEARTBEAT_ALARM = 'lisbon-heartbeat';
const REMINDER_ALARM = 'lisbon-reminder';
const HEARTBEAT_MS = 30_000;
const KEEPALIVE_MS = 20_000; // extension API calls reset the idle-termination timer
const IDLE_DETECTION_S = 60;
const STORE_HB = 'lastHeartbeat';
const STORE_REMINDER = 'activeReminder';
const SESSION_MARK = 'browserSession';

interface StoredReminder {
  id: number;
  targetUrl: string;
  goalMs: number;
  awayMs: number;
  createdTs: number;
  targetTabId: number | null;
  focusedMs: number;
}

const log = (...a: unknown[]) => console.error('[lisbon]', ...a);

let access!: DbAccess;
let db!: Db;
let tracker!: ReturnType<typeof createTracker>;
let reminder: ActiveReminder | null = null;
let reminderId = 0;
let reminderTabId: number | null = null;
const startGuard = createStartGuard();
let startError: string | null = null;
// Tab ids seen in THIS browser session; ids persisted from an earlier session may be reused by other tabs.
const observedTabIds = new Set<number>();

// Mirror of browser state, used to decide whether the reminder target is focused.
let current: TabInfo | null = null;
let windowFocused = true;
let focusedWindowId: number = chrome.windows?.WINDOW_ID_NONE ?? -1;
let idle = false;

const stripHash = (u: string) => u.split('#')[0];
const matchesTarget = (url: string, target: string) => stripHash(url) === stripHash(target);

function toInfo(t: chrome.tabs.Tab): TabInfo {
  return { tabId: t.id ?? -1, url: t.url ?? '', title: t.title ?? '', incognito: !!t.incognito };
}

const isTargetFocused = () =>
  !!reminder && !!current && windowFocused && !idle && !current.incognito && matchesTarget(current.url, reminder.targetUrl);

// ---- reminder plumbing -------------------------------------------------------------------

async function persistReminder(now: number): Promise<void> {
  if (!reminder) return void (await chrome.storage.local.remove(STORE_REMINDER));
  const s: StoredReminder = {
    id: reminderId, targetUrl: reminder.targetUrl, goalMs: reminder.goalMs, awayMs: reminder.awayMs,
    createdTs: reminder.createdTs, targetTabId: reminderTabId, focusedMs: reminder.focusedMs(now),
  };
  await chrome.storage.local.set({ [STORE_REMINDER]: s });
}

async function notify(message: string): Promise<void> {
  try {
    await chrome.notifications.create({ type: 'basic', iconUrl: chrome.runtime.getURL('icons/icon-128.png'), title: 'Lisbon', message });
  } catch (e) {
    log('notification failed', e);
  }
}

/** Returns true when the reminder finished. */
async function applyActions(actions: ReminderAction[]): Promise<boolean> {
  let finished = false;
  for (const a of actions) {
    if (a.type === 'notify') await notify(a.message);
    else {
      finished = true;
      const id = reminderId;
      reminder = null;
      reminderTabId = null;
      startGuard.release();
      try {
        await completeReminder(db, id, a.achieved, a.focusedMs, a.endedTs);
      } catch (e) {
        log('completeReminder failed', e);
      }
      await persistReminder(a.endedTs);
    }
  }
  return finished;
}

/** onAlarm FIRST (so a goal reached exactly now is credited as achieved), then the focus change. */
async function reminderFocusSync(now: number): Promise<void> {
  if (!reminder) return;
  if (await applyActions(reminder.onAlarm(now))) return;
  if (!reminder) return;
  const isTarget = isTargetFocused();
  if (isTarget && current && reminderTabId == null) reminderTabId = current.tabId;
  reminder.onFocusChange(isTarget, now);
  await persistReminder(now);
}

async function reminderTargetClosed(now: number): Promise<void> {
  if (!reminder) return;
  if (await applyActions(reminder.onAlarm(now))) return; // goal reached exactly at close
  if (!reminder) return;
  await applyActions(reminder.closeTarget(now));
}

// ---- startup / recovery ------------------------------------------------------------------

async function start(): Promise<void> {
  access = await createDbAccess();
  db = access.db;
  tracker = createTracker({
    now: Date.now,
    onError: (e) => log('tracker store error', e),
    store: {
      openSession: (s) => insertSession(db, { ...s, endTs: null }),
      closeSession: (id, endTs) => closeSession(db, id, endTs),
    },
  });

  // Crash/restart recovery: close whatever the previous life left open, at its last heartbeat.
  try {
    const hb = ((await chrome.storage.local.get(STORE_HB))[STORE_HB] as number | undefined) ?? 0;
    await tracker.recover(hb, await openSessionsAll(db));
  } catch (e) {
    log('recovery failed', e);
  }

  chrome.idle.setDetectionInterval(IDLE_DETECTION_S);
  try {
    idle = (await chrome.idle.queryState(IDLE_DETECTION_S)) !== 'active';
  } catch {
    idle = false;
  }
  await seedFromBrowser();

  // storage.session survives service-worker sleep but not a browser restart or extension reload.
  let browserStart = true;
  try {
    browserStart = !(await chrome.storage.session.get(SESSION_MARK))[SESSION_MARK];
    await chrome.storage.session.set({ [SESSION_MARK]: true });
  } catch {
    /* no session storage: treat as browser start (the safe, URL-checked path) */
  }

  // Restore an in-progress reminder (config + focus time so far).
  try {
    const s = (await chrome.storage.local.get(STORE_REMINDER))[STORE_REMINDER] as StoredReminder | undefined;
    if (s) {
      reminderId = s.id;
      let lookup: TabLookup = 'gone';
      if (s.targetTabId != null) {
        try {
          lookup = { url: (await chrome.tabs.get(s.targetTabId)).url };
        } catch {
          lookup = 'gone';
        }
      }
      reminderTabId = restoreTabId({
        storedTabId: s.targetTabId, browserStart, lookup, targetUrl: s.targetUrl, matches: matchesTarget,
      });
      if (reminderTabId != null) observedTabIds.add(reminderTabId);
      startGuard.claim(async () => {}).catch(() => {});
      reminder = startReminder({
        targetUrl: s.targetUrl, goalMs: s.goalMs, awayMs: s.awayMs, now: Date.now(),
        focused: !!current && windowFocused && !idle && !current.incognito && matchesTarget(current.url, s.targetUrl),
        accumulatedMs: s.focusedMs,
      });
    }
  } catch (e) {
    log('reminder restore failed', e);
  }

  // Reminder rows left open with no live reminder (crash between insert and persist, failed
  // completion) are closed as not achieved.
  try {
    for (const r of await listReminders(db)) {
      if (r.endedTs == null && r.id != null && !(reminder && r.id === reminderId)) {
        await completeReminder(db, r.id, false, r.focusedMs, Date.now());
      }
    }
  } catch (e) {
    log('orphan reminder cleanup failed', e);
  }

  await ensureAlarms();
  await heartbeat();
  setInterval(() => void heartbeat().catch((e) => log('heartbeat failed', e)), KEEPALIVE_MS);
  setInterval(() => void reconcile().catch((e) => log('reconcile failed', e)), KEEPALIVE_MS);
}

async function seedFromBrowser(): Promise<void> {
  try {
    const win = await chrome.windows.getLastFocused();
    windowFocused = !!win.focused;
    focusedWindowId = win.focused && win.id != null ? win.id : chrome.windows.WINDOW_ID_NONE;
    const [tab] = await chrome.tabs.query({ active: true, windowId: win.id });
    if (tab) {
      current = toInfo(tab);
      observedTabIds.add(current.tabId);
      // State first, so a blurred/idle start never opens a fake few-ms session.
      await tracker.seed(current, { focused: windowFocused, idle });
    }
  } catch (e) {
    log('seed failed', e);
  }
}

async function ensureAlarms(): Promise<void> {
  // Only create when missing, so frequent wakes never reset (starve) the period.
  if (!(await chrome.alarms.get(HEARTBEAT_ALARM))) chrome.alarms.create(HEARTBEAT_ALARM, { periodInMinutes: HEARTBEAT_MS / 60_000 });
  if (!(await chrome.alarms.get(REMINDER_ALARM))) chrome.alarms.create(REMINDER_ALARM, { periodInMinutes: 1 });
}

async function heartbeat(): Promise<void> {
  const now = Date.now();
  await chrome.storage.local.set({ [STORE_HB]: now });
  await tracker.heartbeat(now);
  if (reminder) await persistReminder(now);
}

const NONE = (): number => chrome.windows?.WINDOW_ID_NONE ?? -1;

async function lastFocusedWindow(): Promise<WinState | null> {
  try {
    const w = await chrome.windows.getLastFocused();
    return { id: w.id, focused: !!w.focused };
  } catch {
    return null;
  }
}

/** Idle state is event-driven; re-ask the browser so a missed 'active' event cannot stick forever. */
async function healIdle(): Promise<void> {
  try {
    const state = await chrome.idle.queryState(IDLE_DETECTION_S);
    if ((state !== 'active') !== idle) {
      idle = state !== 'active';
      await tracker.onIdleChange(state);
    }
  } catch {
    /* keep the cached value */
  }
}

/** Self-heal: compare cached focus/idle state with the browser's and fix any drift (missed events). */
async function reconcile(): Promise<void> {
  await started;
  if (startError) return;
  const d = reconcileDecision({ windowFocused, focusedWindowId }, await lastFocusedWindow(), NONE());
  if (d.action === 'refocus') {
    focusedWindowId = d.windowId;
    const [tab] = await chrome.tabs.query({ active: true, windowId: d.windowId });
    if (tab) {
      await healIdle();
      await activate(tab);
    }
  } else if (d.action === 'blur') {
    windowFocused = false;
    focusedWindowId = NONE();
    await tracker.onWindowBlur();
    await reminderFocusSync(Date.now());
  } else {
    await healIdle();
    await reminderFocusSync(Date.now());
  }
}

async function reminderTick(): Promise<void> {
  if (!reminder) return;
  const now = Date.now();
  await applyActions(reminder.onAlarm(now));
  if (reminder) await persistReminder(now);
}

// ---- event handlers (all gated on start()) -----------------------------------------------

const started: Promise<void> = start().catch((e) => {
  startError = String(e instanceof Error ? e.message : e);
  log('startup failed', e);
});
const guarded = <A extends unknown[]>(fn: (...a: A) => Promise<void>) => (...args: A) => {
  void started.then(() => (startError ? undefined : fn(...args))).catch((e) => log('event handler failed', e));
};

async function activate(tab: chrome.tabs.Tab): Promise<void> {
  current = toInfo(tab);
  observedTabIds.add(current.tabId);
  windowFocused = true;
  await tracker.onTabActivated(current);
  await reminderFocusSync(Date.now());
}

chrome.tabs.onActivated.addListener(
  guarded(async ({ tabId, windowId }) => {
    // Ask the browser, not the cache: onFocusChanged can be spurious or missing, and a stale
    // cached window id used to drop every tab switch silently.
    let win: WinState | null = null;
    try {
      const w = await chrome.windows.get(windowId);
      win = { id: w.id, focused: !!w.focused };
    } catch {
      /* window vanished */
    }
    const d = activationDecision(windowId, win, NONE());
    if (!d.track) return; // activation in a background window is not attention
    focusedWindowId = d.focusedWindowId;
    await healIdle();
    await activate(await chrome.tabs.get(tabId));
  }),
);

chrome.tabs.onUpdated.addListener(
  guarded(async (_tabId, change, tab) => {
    if (!change.url && change.title === undefined) return;
    const info = toInfo(tab);
    if (current && info.tabId === current.tabId) current = info;
    await tracker.onUrlChanged(info);
    await reminderFocusSync(Date.now());
  }),
);

chrome.tabs.onRemoved.addListener(
  guarded(async (tabId) => {
    const now = Date.now();
    if (reminder && reminderTabId === tabId && observedTabIds.has(tabId)) await reminderTargetClosed(now);
    observedTabIds.delete(tabId);
    if (current && current.tabId === tabId) {
      current = null;
      // The next tab's onActivated (if any) restores attention; until then nothing is focused.
      await tracker.onWindowBlur();
    }
  }),
);

chrome.windows.onFocusChanged.addListener(
  guarded(async (windowId) => {
    const d = focusChangeDecision(windowId, windowId === NONE() ? await lastFocusedWindow() : null, NONE());
    focusedWindowId = d.focusedWindowId;
    if (!d.windowFocused) {
      windowFocused = false;
      await tracker.onWindowBlur();
      await reminderFocusSync(Date.now());
      return;
    }
    const [tab] = await chrome.tabs.query({ active: true, windowId: d.focusedWindowId });
    if (tab) await activate(tab); // refocus: attribute time to that window's active tab
  }),
);

chrome.idle.onStateChanged.addListener(
  guarded(async (state: IdleState) => {
    idle = state !== 'active';
    await tracker.onIdleChange(state);
    await reminderFocusSync(Date.now());
  }),
);

chrome.alarms.onAlarm.addListener(
  guarded(async (alarm) => {
    if (alarm.name === HEARTBEAT_ALARM) {
      await heartbeat();
      await reconcile();
    }
    else if (alarm.name === REMINDER_ALARM) await reminderTick();
  }),
);

// ---- runtime messages --------------------------------------------------------------------

async function handleBg(req: BgRequest): Promise<BgResponse> {
  if (startError) return { ok: false, error: `Lisbon could not start: ${startError}` };
  const now = Date.now();
  switch (req.type) {
    case 'reminder:start': {
      const claimed = await startGuard.claim(async () => {
        const r = startReminder({
          targetUrl: req.targetUrl, goalMs: req.goalMs, awayMs: req.awayMs, now,
          focused: !!current && windowFocused && !idle && !current.incognito && matchesTarget(current.url, req.targetUrl),
        });
        const id = await insertReminder(db, {
          targetUrl: req.targetUrl, goalMs: req.goalMs, awayMs: req.awayMs, createdTs: now,
          endedTs: null, focusedMs: 0, achieved: null,
        });
        const tabId = req.tabId ?? (current && matchesTarget(current.url, req.targetUrl) ? current.tabId : null);
        const prev = { id: reminderId, tab: reminderTabId };
        reminderId = id;
        reminder = r;
        reminderTabId = tabId;
        try {
          await persistReminder(now);
        } catch (e) {
          // Roll back so a failed start never leaves a running reminder with a freed slot.
          reminder = null;
          reminderId = prev.id;
          reminderTabId = prev.tab;
          try { await completeReminder(db, id, false, 0, now); } catch { /* closed as orphan on next start */ }
          throw e;
        }
        if (tabId != null) observedTabIds.add(tabId);
      });
      if (!claimed.ok) return { ok: false, error: 'A reminder is already active' };
      return { ok: true };
    }
    case 'reminder:cancel':
      await reminderTargetClosed(now);
      return { ok: true };
    case 'reminder:status':
      return {
        ok: true,
        reminder: reminder
          ? { id: reminderId, targetUrl: reminder.targetUrl, goalMs: reminder.goalMs, awayMs: reminder.awayMs, createdTs: reminder.createdTs, focusedMs: reminder.focusedMs(now) }
          : null,
      };
  }
}

chrome.runtime.onMessage.addListener((msg: unknown, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  if (isBgRequest(msg)) {
    started
      .then(() => handleBg(msg))
      .catch((e): BgResponse => ({ ok: false, error: String(e instanceof Error ? e.message : e) }))
      .then(sendResponse);
    return true;
  }
  // Firefox: this page owns the DB, so it answers db messages from popup/dashboard.
  if (isDbMessage(msg) && __TARGET__ === 'firefox') {
    started.then(() => access.handle!(msg.req)).then(sendResponse);
    return true;
  }
  return false;
});

declare const __TARGET__: 'chrome' | 'firefox' | 'test';
