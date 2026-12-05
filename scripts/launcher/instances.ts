/**
 * The hub processes the launcher runs (`fnloom start`), behind its front door. Usually one, the active hub. During a
 * rolling update a second runs beside it on the same data: started in standby (it serves, takes no work), checked
 * against the readiness gate, then the front door switches to it, it becomes active and the old one drains; once the
 * old one has settled it is stopped. If the new one goes bad while the old one still runs, the front door switches
 * back. A short stop (phase 1) is the same slot with one hub at a time, the front door holding connections meanwhile.
 *
 * Each hub listens on a private port on this computer (`FNLOOM_LISTEN_PORT`) with its own control address; the front
 * door owns the public port. Instances are named `i1`, `i2`, …
 */
import { createServer } from 'node:net';
import type { RuntimeLaunch } from '../../packages/hub/src/updates/stage.ts';
import type { HubInstances, HubSlot } from './control.ts';

/** What a hub process is. */
export type InstanceRole = 'active' | 'standby' | 'draining';

/** One hub process the launcher runs. */
export interface HubInstance {
  readonly id: string;
  readonly version: string;
  readonly launch: RuntimeLaunch | undefined;
  readonly port: number;
  readonly control: string;
  readonly startedAt: number;
  readonly pid?: number | undefined;
  role: InstanceRole;
}

/** A started process: whether it still runs, its pid, and how to stop it. */
export interface HubProcess {
  readonly pid: number | undefined;
  running(): boolean;
  stop(): Promise<void>;
}

/** What the hubs are made with (the stack gives real processes and the front door; tests give fakes). */
export interface LauncherHubsOptions {
  /** This package's own version (a runtime of `undefined`). */
  readonly ownVersion: string;
  /** Start a hub process: on `port`, with `control` as its control address, in standby or not. */
  readonly spawn: (input: { readonly launch: RuntimeLaunch | undefined; readonly version: string; readonly port: number; readonly control: string; readonly standby: boolean }) => HubProcess;
  /** A new control address. */
  readonly controlAddress: () => string;
  /** The front door: where new connections go, and holding them. */
  readonly door: { switch(port: number): number | undefined; hold(version: string): void; release(): void };
  /** A free port on this computer (default: one the system gives). */
  readonly freePort?: () => Promise<number>;
  /** Fetch (tests: a fake). */
  readonly fetch?: typeof fetch;
  readonly clock?: () => number;
  /** Told when the active hub runs another runtime than before (the workers follow it). */
  readonly swapped?: (launch: RuntimeLaunch | undefined) => void;
  readonly log: (event: string, fields?: Record<string, unknown>) => void;
}

/** A free port on this computer. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => { resolve(port); });
    });
  });
}

/** The readiness gate's answer. */
export interface GateAnswer {
  readonly ready: boolean;
  readonly items?: unknown;
  readonly reason?: string;
}

/** The hub processes behind the front door: the slot the launcher's control works with. */
export class LauncherHubs implements HubSlot, HubInstances {
  readonly #o: LauncherHubsOptions;
  readonly #instances = new Map<string, HubInstance & { process: HubProcess }>();
  #active: string | undefined;
  /** The instance new connections went to before the last switch (to switch back to). */
  #previous: string | undefined;
  #next = 1;

  constructor(options: LauncherHubsOptions) {
    this.#o = options;
  }

  // ─── The slot (one hub at a time: the short stop) ─────────────────────────

  get current(): HubSlot['current'] {
    const active = this.#activeInstance();
    return active === undefined ? { version: this.#o.ownVersion, launch: undefined } : { version: active.version, launch: active.launch };
  }

  get controlPath(): string {
    return this.#activeInstance()?.control ?? '';
  }

  /** Stop the active hub (a short stop: new connections wait at the front door meanwhile). */
  async stop(): Promise<void> {
    const active = this.#activeInstance();
    if (active === undefined) return;
    this.#o.door.hold(active.version);
    await this.#stopInstance(active.id);
  }

  /** Start a hub as the active one; new connections go to it (released once it is ready, see `ready`). */
  async start(launch: RuntimeLaunch | undefined, version: string): Promise<void> {
    const before = this.current;
    const started = await this.#spawn(launch, version, false);
    started.role = 'active';
    this.#active = started.id;
    this.#o.door.switch(started.port);
    if (before.version !== version || before.launch?.args.join('\0') !== launch?.args.join('\0')) this.#o.swapped?.(launch);
  }

  /** Wait until the active hub answers `/readyz` (then the front door lets held connections through). */
  async ready(timeout: number): Promise<boolean> {
    const active = this.#activeInstance();
    if (active === undefined) return false;
    const ok = await this.#poll(active, '/readyz', timeout);
    if (ok) this.#o.door.release();
    return ok;
  }

  // ─── Instances (the rolling handover) ─────────────────────────────────────

  /** The instances (this slot runs several). */
  get instances(): HubInstances {
    return this;
  }

  /** Hold new connections at the front door (a short stop the installer makes itself). */
  hold(version: string): void {
    this.#o.door.hold(version);
  }

  /** Let held connections through. */
  release(): void {
    this.#o.door.release();
  }

  /** Every hub process, the active one first. */
  list(): HubInstance[] {
    return [...this.#instances.values()]
      .filter((one) => one.process.running())
      .sort((a, b) => (a.id === this.#active ? -1 : b.id === this.#active ? 1 : a.startedAt - b.startedAt))
      .map(({ process, ...one }) => ({ ...one, pid: process.pid }));
  }

  /** One instance by id (`active`: the active one). */
  get(id: string): HubInstance | undefined {
    const found = this.#instances.get(id === 'active' ? this.#active ?? '' : id);
    return found?.process.running() === true ? found : undefined;
  }

  /** The instance new connections went to before the last switch, while it still runs. */
  get previous(): HubInstance | undefined {
    return this.#previous === undefined ? undefined : this.get(this.#previous);
  }

  /** Start a runtime beside the active hub, in standby, and wait until it answers `/healthz` (up, not yet ready). */
  async standby(launch: RuntimeLaunch | undefined, version: string, timeout: number): Promise<{ ok: true; instance: HubInstance } | { ok: false; reason: string }> {
    const started = await this.#spawn(launch, version, true);
    if (await this.#poll(started, '/healthz', timeout)) return { ok: true, instance: started };
    await this.#stopInstance(started.id);
    return { ok: false, reason: `fnloom ${version} didn't start within ${String(Math.round(timeout / 1000))} seconds, or it stopped` };
  }

  /** The readiness gate of an instance (`/readyz?handover=1`). */
  async gate(id: string): Promise<GateAnswer> {
    const instance = this.get(id);
    if (instance === undefined) return { ready: false, reason: 'it is not running' };
    try {
      const response = await (this.#o.fetch ?? fetch)(`http://127.0.0.1:${String(instance.port)}/readyz?handover=1`, { signal: AbortSignal.timeout(5_000) });
      const body: unknown = await response.json().catch(() => ({}));
      const items = typeof body === 'object' && body !== null && 'items' in body ? body.items : undefined;
      return { ready: response.ok, ...(items === undefined ? {} : { items }) };
    } catch (error) {
      return { ready: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }

  /** Whether an instance answers `/healthz`. */
  async healthy(id: string): Promise<boolean> {
    const instance = this.get(id);
    if (instance === undefined) return false;
    try {
      return (await (this.#o.fetch ?? fetch)(`http://127.0.0.1:${String(instance.port)}/healthz`, { signal: AbortSignal.timeout(5_000) })).ok;
    } catch {
      return false;
    }
  }

  /** Send new connections to an instance: it becomes the active one, the one before drains. */
  switch(id: string): { readonly from: string | undefined } {
    const to = this.get(id);
    if (to === undefined) throw new Error(`there is no running hub ${id}`);
    const from = this.#activeInstance();
    if (from?.id === to.id) return { from: undefined };
    if (from !== undefined) from.role = 'draining';
    to.role = 'active';
    this.#previous = from?.id;
    this.#active = to.id;
    this.#o.door.switch(to.port);
    this.#o.log('launcher.switched', { from: from?.id ?? null, to: to.id, version: to.version });
    if (from?.version !== to.version || from.launch?.args.join('\0') !== to.launch?.args.join('\0')) this.#o.swapped?.(to.launch);
    return { from: from?.id };
  }

  /** Send new connections back to the instance before the last switch (it is active again; the other is standby). */
  back(): { readonly to: string; readonly from: string } | undefined {
    const previous = this.previous;
    if (previous === undefined) return undefined;
    // the new one may have died: that is the usual reason to go back
    const current = this.#active === undefined ? undefined : this.#instances.get(this.#active);
    if (current !== undefined) current.role = 'standby';
    previous.role = 'active';
    this.#active = previous.id;
    this.#previous = undefined;
    this.#o.door.switch(previous.port);
    this.#o.log('launcher.switched-back', { from: current?.id ?? null, to: previous.id });
    this.#o.swapped?.(previous.launch);
    return { to: previous.id, from: current?.id ?? '' };
  }

  /**
   * Take a hub process that already runs as the active one (a launcher that started again finds the hub its handover
   * left running, `resumeHandover`): new connections go to it.
   */
  adopt(running: { readonly version: string; readonly launch: RuntimeLaunch | undefined; readonly port: number; readonly control: string }, process: HubProcess): HubInstance {
    const id = `i${String(this.#next)}`;
    this.#next += 1;
    const instance = { ...running, id, startedAt: (this.#o.clock ?? Date.now)(), role: 'active' as const, process, pid: process.pid };
    this.#instances.set(id, instance);
    this.#active = id;
    this.#o.door.switch(running.port);
    this.#o.log('launcher.instance.adopted', { id, version: running.version, port: running.port, pid: process.pid ?? null });
    return instance;
  }

  /** Stop one instance (never the active one while another runs). */
  async stopOne(id: string): Promise<void> {
    const instance = this.get(id);
    if (instance === undefined) return;
    if (instance.id === this.#active && this.list().length > 1) throw new Error('the hub new connections go to can\'t be stopped while another runs: switch first');
    await this.#stopInstance(instance.id);
  }

  /** Stop every hub process. */
  async stopAll(): Promise<void> {
    for (const id of [...this.#instances.keys()]) await this.#stopInstance(id);
  }

  #activeInstance(): (HubInstance & { process: HubProcess }) | undefined {
    const found = this.#active === undefined ? undefined : this.#instances.get(this.#active);
    return found?.process.running() === true ? found : undefined;
  }

  async #spawn(launch: RuntimeLaunch | undefined, version: string, standby: boolean): Promise<HubInstance & { process: HubProcess }> {
    const port = await (this.#o.freePort ?? freePort)();
    const control = this.#o.controlAddress();
    const id = `i${String(this.#next)}`;
    this.#next += 1;
    const process = this.#o.spawn({ launch, version, port, control, standby });
    const instance = { id, version, launch, port, control, startedAt: (this.#o.clock ?? Date.now)(), role: standby ? 'standby' as const : 'active' as const, process, pid: process.pid };
    this.#instances.set(id, instance);
    this.#o.log('launcher.instance.started', { id, version, port, standby });
    return instance;
  }

  async #stopInstance(id: string): Promise<void> {
    const instance = this.#instances.get(id);
    if (instance === undefined) return;
    await instance.process.stop();
    this.#instances.delete(id);
    if (this.#previous === id) this.#previous = undefined;
    this.#o.log('launcher.instance.stopped', { id, version: instance.version });
  }

  /** Poll a path on an instance until it answers 200, it stops, or the time runs out. */
  async #poll(instance: HubInstance & { process: HubProcess }, path: string, timeout: number): Promise<boolean> {
    const until = (this.#o.clock ?? Date.now)() + timeout;
    while ((this.#o.clock ?? Date.now)() < until) {
      if (!instance.process.running()) return false;
      try {
        if ((await (this.#o.fetch ?? fetch)(`http://127.0.0.1:${String(instance.port)}${path}`, { signal: AbortSignal.timeout(5_000) })).ok) return true;
      } catch { /* not listening yet */ }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    return false;
  }
}

/** A hub process a handover left behind, as `handover.json` keeps it. */
export interface LeftProcess {
  readonly version: string;
  readonly port: number;
  readonly control: string;
  readonly pid?: number | undefined;
}

/**
 * Finish or undo a handover a launcher that stopped was in the middle of (`handover.json`), before this launcher starts
 * a hub of its own. Before the switch it is undone: the new hub is stopped and the old one, still running, is taken back
 * as the active hub. After the switch it is finished: the old hub is stopped (its runs come back on the new one, as a
 * gone hub's) and the new one is taken as the active hub. True when a running hub was taken; false: start one as usual.
 */
export async function resumeHandover(
  hubs: Pick<LauncherHubs, 'adopt'>,
  saved: { readonly step: 'standby' | 'switched'; readonly processes: { readonly from?: LeftProcess | undefined; readonly to: LeftProcess } },
  options: { readonly launch: RuntimeLaunch | undefined; readonly alive: (pid: number) => boolean; readonly kill: (pid: number) => Promise<void>; readonly log: (event: string, fields?: Record<string, unknown>) => void },
): Promise<boolean> {
  const { from, to } = saved.processes;
  const [stop, keep] = saved.step === 'switched' ? [from, to] : [to, from];
  if (stop?.pid !== undefined && options.alive(stop.pid)) await options.kill(stop.pid);
  options.log('launcher.handover.resumed', { step: saved.step, stopped: stop?.version ?? null, kept: keep?.version ?? null });
  if (keep?.pid === undefined || !options.alive(keep.pid)) return false;
  const pid = keep.pid;
  hubs.adopt({ version: keep.version, launch: options.launch, port: keep.port, control: keep.control }, { pid, running: () => options.alive(pid), stop: () => options.kill(pid) });
  return true;
}
