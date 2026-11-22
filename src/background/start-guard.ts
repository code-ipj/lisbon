/** Serialises "start a reminder": a second call while one is pending or active is refused. */
export function createStartGuard() {
  let busy = false;
  return {
    /** Runs fn unless busy; `release` it later via the returned flag semantics: busy stays true on success. */
    async claim<T>(fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> {
      if (busy) return { ok: false };
      busy = true;
      try {
        return { ok: true, value: await fn() };
      } catch (e) {
        busy = false; // failed start frees the slot
        throw e;
      }
    },
    /** Call when the active reminder ends. */
    release() {
      busy = false;
    },
    isBusy: () => busy,
  };
}
