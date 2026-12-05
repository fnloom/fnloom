/**
 * When the hub this window talks to moves (a rolling update: the new version took over and the old one is handing its
 * work over), the old hub closes the window's socket with code 4001 and says where it is going:
 * `{"to":"<version>","refresh":"none|soft|required"}`. The window's socket reconnects at once, through the launcher's
 * front door, to the new hub, keeping its place (the page, the open chat, what is being typed: drafts are kept per
 * chat already).
 *
 * - `none` and `soft`: nothing else happens (a soft refresh only means a newer look is there for the next load).
 * - `required`: this window's app is too old for the new hub, so it reloads, as soon as no one has typed or clicked in
 *   it for 10 seconds, and at most 2 minutes later.
 */

/** The close code of a socket whose hub moved. */
export const MOVING_CODE = 4001;

/** Where the hub went, and what the window must do about it. */
export interface Moving {
  readonly to: string;
  readonly refresh: 'none' | 'soft' | 'required';
}

/** The moving word in a close, or undefined for any other close. */
export function parseMoving(code: number, reason: string): Moving | undefined {
  if (code !== MOVING_CODE) return undefined;
  try {
    const parsed: unknown = JSON.parse(reason);
    if (typeof parsed !== 'object' || parsed === null) return { to: '', refresh: 'none' };
    const to = 'to' in parsed && typeof parsed.to === 'string' ? parsed.to : '';
    const refresh = 'refresh' in parsed && (parsed.refresh === 'soft' || parsed.refresh === 'required') ? parsed.refresh : 'none';
    return { to, refresh };
  } catch {
    return { to: '', refresh: 'none' };
  }
}

/** A browser WebSocket class that also says when its hub moved. */
export function movingWebSocket(Base: typeof WebSocket, onMoving: (moving: Moving) => void): typeof WebSocket {
  return class extends Base {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      this.addEventListener('close', (event) => {
        const moving = parseMoving(event.code, event.reason);
        if (moving !== undefined) onMoving(moving);
      });
    }
  };
}

/** How long a window must have been left alone before it reloads itself (ms). */
export const IDLE_FOR = 10_000;
/** The longest a window that must reload waits for that (ms). */
export const RELOAD_WITHIN = 120_000;

/** What a moving window works with (a browser window; in tests, fakes). */
export interface MovingWindowDeps {
  /** Reconnect the socket now (it would on its own after its backoff). */
  reconnect(): void;
  reload(): void;
  /** When someone last typed or clicked in the window (ms since the epoch). */
  lastInput(): number;
  readonly clock: () => number;
  /** Run `fn` every `ms`; returns how to stop. */
  every(fn: () => void, ms: number): () => void;
}

/** A window whose hub may move. */
export class MovingWindow {
  readonly #d: MovingWindowDeps;
  #reloading: (() => void) | undefined;

  constructor(deps: MovingWindowDeps) {
    this.#d = deps;
  }

  /** Whether it is waiting to reload. */
  get reloading(): boolean {
    return this.#reloading !== undefined;
  }

  /** The hub moved. */
  moved(moving: Moving): void {
    this.#d.reconnect();
    if (moving.refresh !== 'required' || this.#reloading !== undefined) return;
    const by = this.#d.clock() + RELOAD_WITHIN;
    const check = (): void => {
      const now = this.#d.clock();
      if (now - this.#d.lastInput() < IDLE_FOR && now < by) return;
      this.#reloading?.();
      this.#d.reload();
    };
    this.#reloading = this.#d.every(check, 1_000);
    check();
  }
}

/** A moving window in a browser: input is watched, reloading is the page's. */
export function browserMovingWindow(win: Window, reconnect: () => void): MovingWindow {
  let last = 0;
  const seen = (): void => { last = Date.now(); };
  for (const event of ['keydown', 'pointerdown', 'input'] as const) win.addEventListener(event, seen, { passive: true, capture: true });
  return new MovingWindow({
    reconnect, reload: () => { win.location.reload(); }, lastInput: () => last, clock: Date.now,
    every: (fn, ms) => { const timer = win.setInterval(fn, ms); return () => { win.clearInterval(timer); }; },
  });
}
