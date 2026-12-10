/** Whether the person can see the page, and hearing when that changes (the browser's page visibility). */

/**
 * Whether the person can see the page, and hearing when that changes. Presence follows this while a chat is open, a
 * chat catches up when the page is back in view, and the connection banner stays quiet while the page is hidden.
 */
export interface PageLooking {
  now(): boolean;
  /** Returns the stop. */
  watch(listener: () => void): () => void;
}

/** The browser's page visibility (always looking where there is no document). */
export const pageVisibility: PageLooking = {
  now: () => typeof document === 'undefined' || document.visibilityState === 'visible',
  watch: (listener) => {
    if (typeof document === 'undefined') { return () => undefined; }
    document.addEventListener('visibilitychange', listener);
    return () => { document.removeEventListener('visibilitychange', listener); };
  },
};

/** Whether the browser thinks it has a network, and hearing when that changes (`online` / `offline` events). */
export interface NetworkLink {
  now(): boolean;
  /** Returns the stop. */
  watch(listener: () => void): () => void;
}

/** The browser's own idea of the network (always up where there is no window). */
export const browserNetwork: NetworkLink = {
  now: () => typeof navigator === 'undefined' || navigator.onLine,
  watch: (listener) => {
    if (typeof window === 'undefined') { return () => undefined; }
    window.addEventListener('online', listener);
    window.addEventListener('offline', listener);
    return () => { window.removeEventListener('online', listener); window.removeEventListener('offline', listener); };
  },
};
