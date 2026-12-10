/**
 * Whether the hub is reachable, for the connection banner, and telling the stores that hold hub data when it comes
 * back (`onReconnect`), since events sent while it was away are lost.
 *
 * The banner speaks only when the person would care: the connection really dropped (the socket closed, or the browser
 * says it has no network) and stayed down for a while (`GRACE`, or `OFFLINE_AFTER` with "always") while the page was
 * in view. A page hidden meanwhile (a phone locked, a tab or app switched away) says nothing: the browser may simply
 * have paused the socket, so coming back asks the socket to connect again at once and counts the grace from then. When
 * the grace runs out the hub is pinged first: if it answers, the line is fine and the socket is only reconnecting, so
 * the banner waits one more grace. "Back online" shows only after "Offline" did, for `BACK_ONLINE_FOR`, then fades.
 * A connection that keeps dropping (`FLAPS` drops that each outlasted the grace, within `FLAP_WINDOW`: offline, online,
 * offline) shows one "Connection unstable" banner instead of another "Offline", until it has stayed up for
 * `STABLE_AFTER`; blips shorter than the grace never count. Every banner can be dismissed, and stays closed for that outage.
 *
 * The person picks how much of this they see, per device: always, only when offline for a while (the default), never.
 */
import { computed, ref, type Ref } from 'vue';
import { z } from 'zod';
import type { Connection } from '../api/client.ts';
import { browserNetwork, pageVisibility, type NetworkLink, type PageLooking } from './page.ts';
import { persisted, type KeyValueStore } from './persisted.ts';

/** How long a drop must last, the page in view, before the banner says so with "Show connection status: always", in ms. */
export const OFFLINE_AFTER = 1_500;
/** How long a drop must last, the page in view, before the banner says so (the default setting), in ms. */
export const GRACE = 8_000;
/** How long "Back online" shows before it fades, in ms. */
export const BACK_ONLINE_FOR = 3_000;
/** Drops that outlasted the grace, within `FLAP_WINDOW`, that make the connection "unstable". */
export const FLAPS = 2;
/** The window drops are counted in, in ms. */
export const FLAP_WINDOW = 60_000;
/** How long an unstable connection must stay up before its banner goes, in ms. */
export const STABLE_AFTER = 15_000;
/** How long a ping to the hub may take, in ms. */
export const PING_TIMEOUT = 4_000;

/** What the banner shows (`online`: nothing). */
export type ConnectionState = 'online' | 'offline' | 'back' | 'unstable';

/** "Show connection status": every drop past a short blip, only when offline for a while, or never. */
export const ConnectionShow = z.enum(['always', 'away', 'never']);
export type ConnectionShow = z.infer<typeof ConnectionShow>;

/** The setting's choices, in words, for the settings page. */
export const CONNECTION_SHOW_CHOICES: readonly { readonly value: ConnectionShow; readonly label: string }[] = [
  { value: 'always', label: 'Always' },
  { value: 'away', label: 'Only when offline for a while' },
  { value: 'never', label: 'Never' },
];

export const CONNECTION_KEY = 'harness.connection';
const SavedConnection = z.object({ show: ConnectionShow.catch('away') });

/** What the connection store watches besides the hub client's socket; each has the browser's own by default. */
export interface ConnectionDeps {
  /** Whether the page is in view. */
  readonly looking?: PageLooking;
  /** The browser's `online` / `offline` events. */
  readonly network?: NetworkLink;
  /** A live check against the hub over HTTP: true when it answered. */
  readonly ping?: () => Promise<boolean>;
  /** Ask the socket to connect again now (the page is back, or the network is). */
  readonly reconnect?: () => void;
  /** Where the setting is kept (per device); unsaved without one. */
  readonly store?: KeyValueStore;
  /** The time now, in ms (default `Date.now`). */
  readonly clock?: () => number;
}

/** The hub connection's state. */
export class ConnectionStore {
  /** What the banner shows, before the setting and a dismiss are applied (see `shown`). */
  readonly state = ref<ConnectionState>('online');
  /** Whether the hub can't be reached right now, however briefly (a message sent now waits for it). */
  readonly down = ref(false);
  /** Whether the person closed the banner for this outage. */
  readonly dismissed = ref(false);
  /** "Show connection status". */
  readonly show: Ref<ConnectionShow>;
  /** What the banner shows now: nothing with "never", after a dismiss, or while online. */
  readonly shown = computed<ConnectionState>(() => (this.show.value === 'never' || this.dismissed.value ? 'online' : this.state.value));

  readonly #listeners = new Set<() => void>();
  readonly #stops: (() => void)[] = [];
  readonly #looking: PageLooking;
  readonly #network: NetworkLink;
  readonly #deps: ConnectionDeps;
  readonly #clock: () => number;
  #socketDown = false;
  #networkDown = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** When each drop that outlasted the grace with the page in view was shown (ms), newest last, within `FLAP_WINDOW`. */
  #drops: number[] = [];
  /** Whether this outage already waited one more grace because the hub answered a ping. */
  #postponed = false;

  constructor(connection: Connection, deps: ConnectionDeps = {}) {
    this.#deps = deps;
    this.#looking = deps.looking ?? pageVisibility;
    this.#network = deps.network ?? browserNetwork;
    this.#clock = deps.clock ?? Date.now;
    const saved = deps.store === undefined ? undefined : persisted(deps.store, CONNECTION_KEY, SavedConnection, { show: 'away' });
    const show = ref<ConnectionShow>(saved?.value.show ?? 'away');
    this.show = computed<ConnectionShow>({
      get: () => show.value,
      set: (value) => { show.value = value; if (saved !== undefined) { saved.value = { show: value }; } },
    });
    this.#stops.push(connection.subscribe((status) => { this.#socket(status === 'offline'); }));
    this.#stops.push(this.#looking.watch(() => { this.#onLooking(); }));
    this.#stops.push(this.#network.watch(() => { this.#onNetwork(); }));
    this.#networkDown = !this.#network.now();
    if (connection.status === 'offline') { this.#socketDown = true; }
    if (this.#socketDown || this.#networkDown) { this.#wentDown(); }
  }

  /** Call `listener` each time the connection comes back after a drop. Returns the function that stops. */
  onReconnect(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  /** Close the banner (its X, or a tap on it); it stays closed for this outage. */
  dismiss(): void {
    this.dismissed.value = true;
    if (this.state.value === 'back') { this.#settle(); }
  }

  /**
   * Stop watching and drop the timer. The app's store lives as long as the window (`createStores` makes it once and
   * nothing tears the stores down), so only tests and short-lived stores call this.
   */
  dispose(): void {
    for (const stop of this.#stops.splice(0)) { stop(); }
    clearTimeout(this.#timer);
  }

  /** How long a drop must last before the banner says so, by the setting. */
  get #grace(): number {
    return this.show.value === 'always' ? OFFLINE_AFTER : GRACE;
  }

  #socket(down: boolean): void {
    if (down === this.#socketDown) { return; }
    this.#socketDown = down;
    this.#changed();
  }

  #onNetwork(): void {
    const down = !this.#network.now();
    if (down === this.#networkDown) { return; }
    this.#networkDown = down;
    // the network is back: the socket need not wait out its backoff
    if (!down) { this.#deps.reconnect?.(); }
    this.#changed();
  }

  #changed(): void {
    const down = this.#socketDown || this.#networkDown;
    if (down === this.down.value) { return; }
    if (down) { this.#wentDown(); } else { this.#cameBack(); }
  }

  #wentDown(): void {
    this.down.value = true;
    this.#postponed = false;
    if (!this.#looking.now()) { return; }
    clearTimeout(this.#timer);
    // dropped again while "Back online" shows: that is no longer true
    if (this.state.value === 'back') { this.state.value = 'online'; }
    // already says it keeps dropping: that banner stays, nothing new
    if (this.state.value === 'unstable') { return; }
    this.#wait();
  }

  /** Start the grace: when it runs out with the hub still unreachable and the page still in view, say so. */
  #wait(): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => { void this.#graceOver(); }, this.#grace);
  }

  /** Whether the hub is still unreachable with the page in view and nothing shown yet. */
  #stillWaiting(): boolean {
    return this.down.value && this.#looking.now() && this.state.value === 'online';
  }

  async #graceOver(): Promise<void> {
    if (!this.#stillWaiting()) { return; }
    const ping = this.#deps.ping;
    if (ping !== undefined && !this.#networkDown && !this.#postponed) {
      this.#postponed = true;
      const answered = await ping().catch(() => false);
      // the line may have come back, or the page gone, while the hub was asked
      if (!this.#stillWaiting()) { return; }
      if (answered) {
        // the hub answers: the line is fine and the socket is only reconnecting, so give it one more grace
        this.#deps.reconnect?.();
        this.#wait();
        return;
      }
    }
    // a drop that outlasted the grace: the second within the window says the line keeps dropping, not "Offline" again
    const now = this.#clock();
    this.#drops = [...this.#drops.filter((at) => now - at < FLAP_WINDOW), now];
    this.state.value = this.#drops.length >= FLAPS ? 'unstable' : 'offline';
  }

  #cameBack(): void {
    this.down.value = false;
    clearTimeout(this.#timer);
    for (const listener of this.#listeners) { listener(); }
    switch (this.state.value) {
      case 'online': this.dismissed.value = false; return;
      case 'unstable':
        // the banner goes once the connection has stayed up a while
        this.#timer = setTimeout(() => { this.#drops = []; this.#settle(); }, STABLE_AFTER);
        return;
      case 'offline': case 'back':
        if (this.dismissed.value) { this.#settle(); return; }
        this.state.value = 'back';
        this.#timer = setTimeout(() => { this.#settle(); }, BACK_ONLINE_FOR);
        return;
    }
  }

  /** The outage is over: no banner, and the next one may show again. */
  #settle(): void {
    clearTimeout(this.#timer);
    this.state.value = 'online';
    this.dismissed.value = false;
  }

  #onLooking(): void {
    if (!this.down.value) { return; }
    if (!this.#looking.now()) {
      // hidden: a paused socket is no outage; nothing counts until the page is back
      if (this.state.value === 'online') { clearTimeout(this.#timer); }
      return;
    }
    // back in view with the hub unreachable: try now, and count the grace from now
    this.#deps.reconnect?.();
    if (this.state.value === 'online') { this.#postponed = false; this.#wait(); }
  }
}
