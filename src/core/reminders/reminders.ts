/** Pure reminder logic: no DB, no chrome APIs. Persistence/wiring lives elsewhere. */

export const AWAY_PRESETS_MIN = [10, 30];

export type ReminderAction =
  | { type: 'notify'; message: string }
  | { type: 'complete'; achieved: boolean; focusedMs: number; endedTs: number };

export interface StartReminderOptions {
  targetUrl: string;
  goalMs: number;
  awayMs: number;
  /** Start timestamp; defaults to Date.now(). */
  now?: number;
  /** Whether the target is focused at start; defaults to true. */
  focused?: boolean;
  /** Max observed gap credited as focus; larger gaps (sleep, clock jumps) are unobserved. Default 90000. */
  maxGapMs?: number;
  /** Focus time already credited (restoring a reminder after a background restart). Default 0. */
  accumulatedMs?: number;
}

export interface ActiveReminder {
  readonly targetUrl: string;
  readonly goalMs: number;
  readonly awayMs: number;
  readonly createdTs: number;
  onFocusChange(isTarget: boolean, now: number): void;
  onAlarm(now: number): ReminderAction[];
  closeTarget(now: number): ReminderAction[];
  /** Focused time so far (not persisted state, for UI). */
  focusedMs(now: number): number;
  isDone(): boolean;
}

function assertPositive(name: string, v: number): void {
  if (!Number.isFinite(v) || v <= 0) throw new RangeError(`${name} must be a positive finite number`);
}

export function startReminder(opts: StartReminderOptions): ActiveReminder {
  const { targetUrl, goalMs, awayMs } = opts;
  assertPositive('goalMs', goalMs);
  assertPositive('awayMs', awayMs);

  const createdTs = opts.now ?? Date.now();
  let focused = opts.focused ?? true;
  const restored = opts.accumulatedMs ?? 0;
  if (!Number.isFinite(restored) || restored < 0) throw new RangeError('accumulatedMs must be a non-negative finite number');
  let accumulated = restored;
  let last = createdTs; // monotonic: never moves backwards
  let nextAwayNotify = focused ? Infinity : createdTs + awayMs;
  const maxGapMs = opts.maxGapMs ?? 90_000;
  let done = false;

  // Advance the monotonic clock, crediting focus time; returns effective now.
  function advance(now: number): number {
    const t = Math.max(now, last);
    if (focused && t - last <= maxGapMs) accumulated += t - last;
    last = t;
    return t;
  }

  function complete(t: number, achieved: boolean): ReminderAction {
    done = true;
    return { type: 'complete', achieved, focusedMs: accumulated, endedTs: t };
  }

  return {
    targetUrl,
    goalMs,
    awayMs,
    createdTs,
    onFocusChange(isTarget, now) {
      if (done) return;
      const t = advance(now);
      if (isTarget === focused) return;
      focused = isTarget;
      nextAwayNotify = focused ? Infinity : t + awayMs;
    },
    onAlarm(now) {
      if (done) return [];
      const t = advance(now);
      if (accumulated >= goalMs) {
        return [{ type: 'notify', message: `Goal reached: you focused on ${targetUrl} for the full time.` }, complete(t, true)];
      }
      if (!focused && t >= nextAwayNotify) {
        nextAwayNotify = t + awayMs;
        return [{ type: 'notify', message: `You have been away from ${targetUrl}. Time to get back.` }];
      }
      return [];
    },
    closeTarget(now) {
      if (done) return [];
      const t = advance(now);
      return [complete(t, accumulated >= goalMs)];
    },
    focusedMs(now) {
      const d = Math.max(0, now - last);
      return accumulated + (focused && d <= maxGapMs ? d : 0);
    },
    isDone: () => done,
  };
}
