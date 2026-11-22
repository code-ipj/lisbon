export interface Session {
  id?: number;
  url: string;
  domain: string;
  title: string;
  startTs: number;
  endTs: number | null;
  /** Which browser client wrote this row (shared storage). */
  clientId?: string;
  /** Client-generated idempotency key for inserts (unique per clientId). */
  requestId?: string;
}

export interface Reminder {
  id?: number;
  targetUrl: string;
  goalMs: number;
  awayMs: number;
  createdTs: number;
  endedTs: number | null;
  focusedMs: number;
  achieved: boolean | null;
  clientId?: string;
  /** Client-generated idempotency key for inserts (unique per clientId). */
  requestId?: string;
}
