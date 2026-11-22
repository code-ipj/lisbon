import { describe, expect, it } from 'vitest';
import { activationDecision, focusChangeDecision, reconcileDecision } from '../../src/background/focus';

const NONE = -1;

describe('activationDecision (tab switched in window W)', () => {
  it('tracks when the browser says the tab window is focused, whatever the cache believed', () => {
    expect(activationDecision(5, { id: 5, focused: true }, NONE)).toEqual({ track: true, focusedWindowId: 5 });
  });
  it('does not track activation in a window the browser reports as unfocused (background window)', () => {
    expect(activationDecision(5, { id: 5, focused: false }, NONE)).toEqual({ track: false });
  });
  it('does not track when the window lookup failed (window gone)', () => {
    expect(activationDecision(5, null, NONE)).toEqual({ track: false });
  });
});

describe('focusChangeDecision (windows.onFocusChanged)', () => {
  it('a real window id means focused', () => {
    expect(focusChangeDecision(7, null, NONE)).toEqual({ focusedWindowId: 7, windowFocused: true });
  });
  it('NONE while the browser still reports a focused window is spurious: stay focused on it', () => {
    expect(focusChangeDecision(NONE, { id: 7, focused: true }, NONE)).toEqual({ focusedWindowId: 7, windowFocused: true });
  });
  it('NONE with no focused window is a real blur', () => {
    expect(focusChangeDecision(NONE, { id: 7, focused: false }, NONE)).toEqual({ focusedWindowId: NONE, windowFocused: false });
    expect(focusChangeDecision(NONE, null, NONE)).toEqual({ focusedWindowId: NONE, windowFocused: false });
  });
});

describe('reconcileDecision (periodic self-heal against the browser)', () => {
  it('cache says blurred but the browser says a window is focused: refocus it', () => {
    expect(reconcileDecision({ windowFocused: false, focusedWindowId: NONE }, { id: 3, focused: true }, NONE)).toEqual({ action: 'refocus', windowId: 3 });
  });
  it('cache says focused on another window: refocus the real one', () => {
    expect(reconcileDecision({ windowFocused: true, focusedWindowId: 2 }, { id: 3, focused: true }, NONE)).toEqual({ action: 'refocus', windowId: 3 });
  });
  it('cache says focused but no window is: blur', () => {
    expect(reconcileDecision({ windowFocused: true, focusedWindowId: 3 }, { id: 3, focused: false }, NONE)).toEqual({ action: 'blur' });
    expect(reconcileDecision({ windowFocused: true, focusedWindowId: 3 }, null, NONE)).toEqual({ action: 'blur' });
  });
  it('agreement: nothing to do', () => {
    expect(reconcileDecision({ windowFocused: true, focusedWindowId: 3 }, { id: 3, focused: true }, NONE)).toEqual({ action: 'none' });
    expect(reconcileDecision({ windowFocused: false, focusedWindowId: NONE }, { id: 3, focused: false }, NONE)).toEqual({ action: 'none' });
  });
});
