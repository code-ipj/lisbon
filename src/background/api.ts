import type { ConnectionStatus } from '../core/store/types';

/** Messages the popup/dashboard send to the background (reminder control, connection status). */
export const BG_MESSAGE_TARGET = 'lisbon-bg';

export type BgRequest =
  | { target: typeof BG_MESSAGE_TARGET; type: 'reminder:start'; targetUrl: string; goalMs: number; awayMs: number; tabId?: number }
  | { target: typeof BG_MESSAGE_TARGET; type: 'reminder:cancel' }
  | { target: typeof BG_MESSAGE_TARGET; type: 'reminder:status' }
  /** Shared-store connection state and whether buffered writes are waiting. */
  | { target: typeof BG_MESSAGE_TARGET; type: 'status' };

export interface ReminderStatus {
  id: number;
  targetUrl: string;
  goalMs: number;
  awayMs: number;
  createdTs: number;
  focusedMs: number;
}

export type BgResponse =
  | { ok: true; reminder?: ReminderStatus | null; status?: ConnectionStatus; pending?: boolean }
  | { ok: false; error: string };

export function isBgRequest(m: unknown): m is BgRequest {
  return !!m && typeof m === 'object' && (m as BgRequest).target === BG_MESSAGE_TARGET;
}
