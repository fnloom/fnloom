/**
 * The emit-side rate cap: per system and event, the lower of the declared `rate.perMinute` (default 600) and the
 * admin's cap, and a hub-wide 20,000 a minute across every system. Over a cap an emit is dropped, never queued (a
 * queue behind a broken emitter takes the hub down), and counted, so admins see it.
 *
 * Windows are fixed minutes kept in memory on each hub. With several hubs on the same data each enforces the cap on
 * the emits it takes itself; a counter shared through the store (`AyepiPorts.rate`) is the seam for holding them to
 * one cap together, for when the multi-replica module turns that on.
 */
import { EVENT_DEFAULT_RATE, EVENT_HUB_RATE } from '@fnloom/core';

/** One fixed window's count. */
interface Window {
  start: number;
  count: number;
}

const MINUTE = 60_000;

/** Fixed per-minute windows per key, and the hub-wide one. */
export class EventRateGate {
  readonly #clock: () => number;
  readonly #hubCap: number;
  readonly #windows = new Map<string, Window>();
  readonly #hub: Window = { start: 0, count: 0 };

  constructor(clock: () => number, hubCap: number = EVENT_HUB_RATE) {
    this.#clock = clock;
    this.#hubCap = hubCap;
  }

  /** The cap for an event: the declared rate (default 600), lowered by the admin's cap when set. */
  static capOf(declared: number | undefined, admin: number | undefined): number {
    const rate = declared ?? EVENT_DEFAULT_RATE;
    return admin === undefined ? rate : Math.min(rate, admin);
  }

  /** Take one emit of `key` under `cap` a minute; false when it (or the hub) is over. */
  take(key: string, cap: number): boolean {
    const now = this.#clock();
    const start = now - (now % MINUTE);
    if (this.#hub.start !== start) { this.#hub.start = start; this.#hub.count = 0; }
    let window = this.#windows.get(key);
    if (window === undefined || window.start !== start) {
      window = { start, count: 0 };
      this.#windows.set(key, window);
      // windows of minutes gone are forgotten as new ones start
      if (this.#windows.size > 10_000) { for (const [name, one] of this.#windows) { if (one.start !== start) this.#windows.delete(name); } }
    }
    if (window.count >= cap || this.#hub.count >= this.#hubCap) return false;
    window.count += 1;
    this.#hub.count += 1;
    return true;
  }
}
