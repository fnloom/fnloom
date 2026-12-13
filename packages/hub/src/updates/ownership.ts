/**
 * Which hub process owns what, when more than one hub runs on the same data (an update starting the new version beside
 * the old, a developer starting a second copy, replicas in a cluster).
 *
 * - **This hub** (`HubHost`): every hub process has a boot id, and says it is running in the shared key/value store
 *   (`hub:alive:<boot>`, renewed every third of `FNLOOM_HUB_LEASE`, removed when it stops). A hub that stops saying so
 *   for a whole lease is gone; on the same machine a hub whose process has exited is gone at once, so a restart after a
 *   crash recovers its runs straight away, as a single hub always has.
 * - **Run hosts**: every run carries the boot of the hub running it (`Run.host`). Restart recovery (re-arming agent
 *   runs, sending runs again) only touches runs whose host is this hub, or a hub that is gone, or none (runs from before
 *   hosts); a run is taken over from a gone hub by one hub only (`claim`, a `setIfNotExists` keyed by the run and its
 *   old host).
 *
 * Everything goes through the store's own ports (the `@ayepi/work` key/value store), so it works on SQLite (every
 * process on one file) and on Postgres (every replica on one database) alike.
 */
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type { Logger } from '@ayepi/log';
import { z } from 'zod';
import type { HubKeyValue } from '../store/index.ts';

/** What a hub says about itself while it runs. */
export const HubAlive = z.object({ boot: z.string(), version: z.string(), pid: z.number().int(), machine: z.string(), port: z.number().int().optional(), seenAt: z.number() });
export type HubAlive = z.infer<typeof HubAlive>;

/**
 * This machine's name, asked of the system once: `os.hostname()` is a system call made on every beat (every few
 * seconds) and every peer check, and on a loaded Windows machine it was seen to take seconds, holding the loop.
 */
let machineName: string | undefined;
function machine(): string {
  machineName ??= hostname();
  return machineName;
}

/** Whether a process on this machine is still running. */
function processRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it runs, as someone else
    return error instanceof Error && 'code' in error && error.code === 'EPERM';
  }
}

/** What a hub host is made with. */
export interface HubHostOptions {
  readonly kv: Pick<HubKeyValue, 'get' | 'set' | 'delete' | 'setIfNotExists'>;
  readonly version: string;
  /** How long a hub counts as running after it last said so (ms). */
  readonly lease: number;
  readonly clock: () => number;
  readonly log: Logger;
  /** This process's boot id (default: a new one). */
  readonly boot?: string;
  /** Started beside another hub (`FNLOOM_HANDOVER=standby`): it adopts no runs from before hosts until `activate()`. */
  readonly standby?: boolean;
  /** How often it looks for other hubs on the same data (ms, default 2000). */
  readonly peersEvery?: number;
}

/** A run as ownership reads it. */
export interface HostedRun {
  readonly id: string;
  readonly host?: string | undefined;
}

/** The key holding the boots of the hubs that said they run on this data (each hub adds itself on every beat). */
const BOOTS_KEY = 'hub:boots';
const Boots = z.array(z.string());

/** This hub process among the hubs on the same data. */
export class HubHost {
  readonly boot: string;
  readonly #options: HubHostOptions;
  #timer: NodeJS.Timeout | undefined;
  #peersTimer: NodeJS.Timeout | undefined;
  #port: number | undefined;
  #standby: boolean;
  /** The other hubs alive when last looked, and when. */
  #peers: { readonly boots: readonly string[]; readonly at: number } | undefined;
  readonly #peerListeners = new Set<(others: readonly string[]) => void>();

  constructor(options: HubHostOptions) {
    this.#options = options;
    this.boot = options.boot ?? `hub_${randomUUID()}`;
    this.#standby = options.standby === true;
  }

  /** The lease, in ms. */
  get lease(): number {
    return this.#options.lease;
  }

  /** Whether this hub stands by beside another (adopts no runs from before hosts) until `activate()`. */
  get standby(): boolean {
    return this.#standby;
  }

  /** Say this hub is running, and keep saying it; look for other hubs every `peersEvery`. */
  async start(port?: number): Promise<void> {
    if (port !== undefined) this.#port = port;
    await this.#beat();
    await this.#lookForPeers();
    if (this.#timer !== undefined) return;
    this.#timer = setInterval(() => {
      this.#beat().catch((error: unknown) => { this.#options.log.warn('hub.alive.failed', {}, error); });
    }, Math.max(1_000, Math.floor(this.#options.lease / 3)));
    this.#timer.unref();
    this.#peersTimer = setInterval(() => {
      this.#lookForPeers().catch((error: unknown) => { this.#options.log.warn('hub.peers.failed', {}, error); });
    }, this.#options.peersEvery ?? 2_000);
    this.#peersTimer.unref();
  }

  /** Stop saying so, and say this hub is gone (its runs may be taken over at once). */
  async stop(): Promise<void> {
    clearInterval(this.#timer);
    clearInterval(this.#peersTimer);
    this.#timer = undefined;
    this.#peersTimer = undefined;
    await this.#options.kv.delete(this.#key(this.boot)).catch(() => undefined);
    await this.#editBoots((boots) => boots.filter((boot) => boot !== this.boot)).catch(() => undefined);
  }

  /** Take over as the active hub: from now on it adopts runs from before hosts (when no other hub runs). */
  activate(): void {
    this.#standby = false;
  }

  /** Whether the hub with this boot is running: this one, or one that said so within its lease and whose process lives. */
  async alive(boot: string): Promise<boolean> {
    if (boot === this.boot) return true;
    const text = await this.#options.kv.get(this.#key(boot));
    if (text === undefined) return false;
    const parsed = HubAlive.safeParse(JSON.parse(text));
    if (!parsed.success) return false;
    // on this machine, a hub whose process has exited is gone now, not at the end of its lease
    if (parsed.data.machine === machine() && parsed.data.pid !== process.pid && !processRunning(parsed.data.pid)) return false;
    return true;
  }

  /** The other hubs running on this data now (read again when the last look is older than `peersEvery`). */
  async others(): Promise<readonly string[]> {
    const every = this.#options.peersEvery ?? 2_000;
    if (this.#peers === undefined || this.#options.clock() - this.#peers.at >= every) await this.#lookForPeers();
    return this.#peers?.boots ?? [];
  }

  /** Be told when other hubs come or go (with the ones running now); returns the unsubscribe. */
  onPeers(listener: (others: readonly string[]) => void): () => void {
    this.#peerListeners.add(listener);
    return () => { this.#peerListeners.delete(listener); };
  }

  /**
   * Whether this hub may recover a run: its own; one whose hub is gone (one hub takes it); or one from before hosts.
   * A run from before hosts was made by a hub that never says it is alive (an older version), so it is only adopted by
   * an active (not standby) hub while no other hub runs on the data: the launcher starts a new hub beside an old one in
   * standby and activates it only once the old one has drained and stopped.
   */
  async claim(run: HostedRun): Promise<boolean> {
    if (run.host === this.boot) return true;
    if (run.host === undefined) {
      if (!await this.#mayAdoptLegacy()) return false;
    } else if (await this.alive(run.host)) {
      return false;
    }
    const won = await this.#options.kv.setIfNotExists(`hub:take:${run.id}:${run.host ?? '-'}`, this.boot, this.#options.lease * 2);
    if (won) this.#options.log.info('run.taken-over', { run: run.id, from: run.host ?? null });
    return won;
  }

  /** Whether the run is this hub's to watch: its own, a gone hub's, or one from before hosts it may adopt; without taking it. */
  async mine(run: HostedRun): Promise<boolean> {
    if (run.host === this.boot) return true;
    if (run.host === undefined) return this.#mayAdoptLegacy();
    return !await this.alive(run.host);
  }

  /** Take a queued run to run it here; false when another hub just took it (both dequeued it). */
  async take(run: string): Promise<boolean> {
    return this.#options.kv.setIfNotExists(`run:take:${run}`, this.boot, this.#options.lease);
  }

  /** Let go of a run taken with `take`. */
  async taken(run: string): Promise<void> {
    const key = `run:take:${run}`;
    if (await this.#options.kv.get(key) === this.boot) await this.#options.kv.delete(key);
  }

  async #mayAdoptLegacy(): Promise<boolean> {
    return !this.#standby && (await this.others()).length === 0;
  }

  async #lookForPeers(): Promise<void> {
    const listed = await this.#readBoots();
    const alive: string[] = [];
    for (const boot of listed) if (boot !== this.boot && await this.alive(boot)) alive.push(boot);
    const before = this.#peers?.boots ?? [];
    this.#peers = { boots: alive, at: this.#options.clock() };
    // forget hubs that are gone, so the list stays short
    if (alive.length + 1 < listed.length) await this.#editBoots((boots) => boots.filter((boot) => boot === this.boot || alive.includes(boot)));
    if (before.join(',') !== alive.join(',')) {
      this.#options.log.info('hub.peers', { others: alive.length });
      for (const listener of [...this.#peerListeners]) listener(alive);
    }
  }

  async #readBoots(): Promise<string[]> {
    const text = await this.#options.kv.get(BOOTS_KEY);
    if (text === undefined) return [];
    const parsed = Boots.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : [];
  }

  /** Change the list of boots (read, change, write: a write another hub loses is put back by its next beat). */
  async #editBoots(change: (boots: string[]) => string[]): Promise<void> {
    await this.#options.kv.set(BOOTS_KEY, JSON.stringify(change(await this.#readBoots())));
  }

  async #beat(): Promise<void> {
    const alive: HubAlive = {
      boot: this.boot, version: this.#options.version, pid: process.pid, machine: machine(), seenAt: this.#options.clock(),
      ...(this.#port === undefined ? {} : { port: this.#port }),
    };
    await this.#options.kv.set(this.#key(this.boot), JSON.stringify(alive), this.#options.lease);
    const boots = await this.#readBoots();
    if (!boots.includes(this.boot)) await this.#editBoots((now) => [...now.filter((boot) => boot !== this.boot), this.boot]);
  }

  #key(boot: string): string {
    return `hub:alive:${boot}`;
  }
}

/** A named lease this hub holds: `held` until it is released, or lost (another hub took it after this one went quiet). */
export interface HeldLease {
  readonly name: string;
  held(): boolean;
  release(): Promise<void>;
}

/**
 * Named leases: "exactly one hub, continuously" for the few things that need it (a sweep only one hub should run at a
 * time). A lease is a key/value row (`lease:<name>`) holding the owner's boot, with a TTL, renewed every third of it;
 * it lapses by itself if its hub dies, and is released at once when its hub stops or holds.
 */
export class NamedLeases {
  readonly #kv: Pick<HubKeyValue, 'get' | 'set' | 'delete' | 'setIfNotExists'>;
  readonly #boot: string;
  readonly #ttl: number;
  readonly #held = new Map<string, { timer: NodeJS.Timeout; held: boolean }>();

  constructor(kv: Pick<HubKeyValue, 'get' | 'set' | 'delete' | 'setIfNotExists'>, boot: string, ttl: number) {
    this.#kv = kv;
    this.#boot = boot;
    this.#ttl = ttl;
  }

  /** Take the lease if it is free (or already this hub's); true when this hub holds it now. */
  async acquire(name: string): Promise<boolean> {
    const key = this.#key(name);
    if (await this.#kv.setIfNotExists(key, this.#boot, this.#ttl)) return true;
    if (await this.#kv.get(key) !== this.#boot) return false;
    await this.#kv.set(key, this.#boot, this.#ttl);
    return true;
  }

  /** Take the lease and keep it renewed until released; undefined when another hub holds it. */
  async keep(name: string): Promise<HeldLease | undefined> {
    const current = this.#held.get(name);
    if (current?.held === true) return this.#handle(name);
    if (!await this.acquire(name)) return undefined;
    const state = { held: true, timer: setInterval(() => {
      this.acquire(name).then((still) => { if (!still) { state.held = false; clearInterval(state.timer); } }, () => undefined);
    }, Math.max(500, Math.floor(this.#ttl / 3))) };
    state.timer.unref();
    this.#held.set(name, state);
    return this.#handle(name);
  }

  /** Let go of a lease this hub holds (another hub can take it at once). */
  async release(name: string): Promise<void> {
    const state = this.#held.get(name);
    if (state !== undefined) { clearInterval(state.timer); state.held = false; this.#held.delete(name); }
    const key = this.#key(name);
    if (await this.#kv.get(key) === this.#boot) await this.#kv.delete(key);
  }

  /** Let go of every lease this hub holds. */
  async releaseAll(): Promise<void> {
    for (const name of [...this.#held.keys()]) await this.release(name);
  }

  #handle(name: string): HeldLease {
    return { name, held: () => this.#held.get(name)?.held === true, release: () => this.release(name) };
  }

  #key(name: string): string {
    return `lease:${name}`;
  }
}
