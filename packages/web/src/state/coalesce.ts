/**
 * One read for a burst of "it changed" events. A hub restart, a network blip or a system reconnecting tells every
 * browser that what it offers changed several times in a row (the catalog, the system's status, its capabilities);
 * reading it all again once, shortly after the first, gives the same answer as reading it after each.
 */

/** How long after the first of a burst the read waits for the rest (ms). */
export const COALESCE_MS = 250;

/** A call that runs once for a burst. */
export interface Coalesced {
  /** Ask for the run: the first ask starts the wait, asks during it join it. */
  (): void;
  /** Forget an ask still waiting. */
  cancel(): void;
}

/** `run`, once, `wait` ms after the first of each burst of asks. */
export function coalesced(run: () => void, wait = COALESCE_MS): Coalesced {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ask = (): void => {
    if (timer !== undefined) { return; }
    timer = setTimeout(() => { timer = undefined; run(); }, wait);
  };
  return Object.assign(ask, { cancel: (): void => { clearTimeout(timer); timer = undefined; } });
}
