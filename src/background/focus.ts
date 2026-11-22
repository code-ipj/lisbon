/**
 * Pure decisions about "which window has the user's attention", made from the browser's own
 * answer (chrome.windows.get / getLastFocused) instead of a cache that events keep up to date.
 *
 * Why: windows.onFocusChanged is unreliable (spurious WINDOW_ID_NONE right before a tab switch,
 * missing events on some Linux window managers). Trusting a cached "focused window id" made every
 * later tabs.onActivated look like a background-window activation, so tab switches were dropped
 * silently until the next focus event.
 */
export interface WinState {
  id?: number;
  focused: boolean;
}

export type ActivationDecision = { track: true; focusedWindowId: number } | { track: false };

/** tabs.onActivated in `tabWindowId`: attention only if the browser says that window is focused now. */
export function activationDecision(tabWindowId: number, win: WinState | null, _none: number): ActivationDecision {
  if (win && win.focused && (win.id == null || win.id === tabWindowId)) return { track: true, focusedWindowId: tabWindowId };
  return { track: false };
}

/** windows.onFocusChanged(eventWindowId): a NONE that the browser contradicts is spurious. */
export function focusChangeDecision(
  eventWindowId: number,
  lastFocused: WinState | null,
  none: number,
): { focusedWindowId: number; windowFocused: boolean } {
  if (eventWindowId !== none) return { focusedWindowId: eventWindowId, windowFocused: true };
  if (lastFocused && lastFocused.focused && lastFocused.id != null) {
    return { focusedWindowId: lastFocused.id, windowFocused: true };
  }
  return { focusedWindowId: none, windowFocused: false };
}

export type ReconcileDecision = { action: 'none' } | { action: 'blur' } | { action: 'refocus'; windowId: number };

/** Compare the cached focus state with the browser's and say how to heal a difference. */
export function reconcileDecision(
  cache: { windowFocused: boolean; focusedWindowId: number },
  lastFocused: WinState | null,
  _none: number,
): ReconcileDecision {
  const realId = lastFocused && lastFocused.focused && lastFocused.id != null ? lastFocused.id : null;
  if (realId != null) {
    return cache.windowFocused && cache.focusedWindowId === realId ? { action: 'none' } : { action: 'refocus', windowId: realId };
  }
  return cache.windowFocused ? { action: 'blur' } : { action: 'none' };
}
