/**
 * The old hub's side of a rolling update (the handover drain): it stops taking work and lets everything it is doing
 * move to the new hub, in the opposite order of a stop. The launcher's front door already sends new connections to the
 * new hub; this moves what is still here:
 *
 *   1. readiness false at once, and every HTTP response closes its connection (the next request opens a new one,
 *      which the front door sends to the new hub);
 *   2. no new work: runs, model calls and scheduled job firings are held (other hubs on the data take them);
 *   3. browser windows: their sockets are closed with code 4001 and where they are going, once no model call is being
 *      written here (or after `streamWait`); the app reconnects at once, through the front door;
 *   4. systems: each link is closed (the system reconnects through the front door) once that system has nothing in
 *      flight on this hub; a system this hub runs as a process is stopped then, and the new hub starts its own copy;
 *   5. agent runs waiting for their fn calls are handed to the new hub at their next step boundary;
 *   6. what is left (a model call being written, a hub fn running here, a system's run) finishes here.
 *
 * Draining needs no installer: once started it carries on by itself until it is called off (`cancel`, when the update
 * goes back to this hub) or the launcher stops this hub. `finish` moves what can move and stops the rest at once.
 */
import type { Logger } from '@ayepi/log';
import type { ActorId, RunId, UpdateActivityItem } from '@fnloom/core';

/** The close code a browser socket gets when its hub moves (the app reconnects at once, through the front door). */
export const MOVING_CODE = 4001;
/** The close code a system link gets when its hub moves (the SDK reconnects by itself). */
export const LINK_MOVING_CODE = 4001;

/** What a refresh the new version needs from open windows. */
export type MovingRefresh = 'none' | 'soft' | 'required';

/** A system connected to this hub, as the drain sees it. */
export interface DrainLink {
  readonly system: string;
  readonly instance: string;
  close(code: number, reason: string): void;
}

/** What the drain works with (the hub's parts, so tests can give fakes). */
export interface DrainDeps {
  readonly log: Pick<Logger, 'info' | 'warn'>;
  readonly clock: () => number;
  /** The HTTP front: readiness, closing responses' connections, the browser sockets. */
  readonly front: { setDraining(on: boolean): void; closeBrowsers(code: number, reason: string): number; browserCount(): number };
  /** Taking work (runs, model calls, job firings). */
  readonly intake: { hold(): void; resume(): void };
  /** The systems connected here now. */
  readonly links: () => readonly DrainLink[];
  /** Runs running on this hub (its own host), with the system each runs in. */
  readonly running: () => Promise<ReadonlyArray<{ readonly id: RunId; readonly system: string; readonly fn: string; readonly startedAt?: number | undefined; readonly agent: boolean }>>;
  /** Model calls this hub is writing now. */
  readonly modelCalls: () => Promise<number>;
  /** Scheduled jobs running here now. */
  readonly jobs: () => number;
  /** Agent runs: hand one to another hub, and those waited on here. */
  readonly handover: { awaitingHere(): readonly RunId[]; handOver(run: RunId, to: string): Promise<boolean> } | undefined;
  /** Tell the hub with boot `to` it was handed a run (it waits on it from now). */
  readonly announce: (run: RunId, to: string) => Promise<void>;
  /** Systems this hub runs as processes: stop one once its link has moved (the new hub starts its own copy). */
  readonly supervised: { has(system: string, instance: string): Promise<boolean>; stop(system: string, instance: string): Promise<void>; release(system: string, instance: string): Promise<void> } | undefined;
  /** Stop a run that can't move (Stop everything). */
  readonly cancelRun: (run: RunId, by: ActorId) => Promise<unknown>;
  /** How often to look again (ms, default 1000). */
  readonly every?: number;
  /** How long windows wait for a model call being written here to end before they move anyway (ms, default 60 s). */
  readonly streamWait?: number;
}

/** How a drain was asked for. */
export interface DrainStart {
  /** The new hub's boot: agent runs are handed to it. Absent: none are handed (they move when this hub stops). */
  readonly to?: string | undefined;
  /** The version the windows are going to, and whether they must reload. */
  readonly version: string;
  readonly refresh: MovingRefresh;
  readonly update: string;
}

/** Where a drain is. */
export interface DrainStatus {
  readonly draining: boolean;
  readonly settled: boolean;
  readonly left: number;
  readonly since: number;
  readonly items: UpdateActivityItem[];
  /** What was moved so far. */
  readonly moved: { readonly windows: number; readonly systems: number; readonly runs: number };
}

/** The old hub's handover drain. */
export class HubDrain {
  readonly #d: DrainDeps;
  #on: (DrainStart & { readonly since: number }) | undefined;
  #timer: NodeJS.Timeout | undefined;
  #ticking: Promise<void> = Promise.resolve();
  #windowsMoved = false;
  readonly #moved = { windows: 0, systems: 0, runs: 0 };
  /** Systems whose link moved (their process is stopped once it has moved). */
  readonly #movedLinks = new Set<string>();

  constructor(deps: DrainDeps) {
    this.#d = deps;
  }

  /** Whether this hub is draining. */
  get draining(): boolean {
    return this.#on !== undefined;
  }

  /** The update this drain is for. */
  get update(): string | undefined {
    return this.#on?.update;
  }

  /** Start draining (again: the new boot and version are taken, nothing else changes). */
  start(input: DrainStart): void {
    const first = this.#on === undefined;
    this.#on = { ...input, since: this.#on?.since ?? this.#d.clock() };
    if (!first) return;
    this.#d.front.setDraining(true);
    this.#d.intake.hold();
    this.#d.log.info('hub.drain.started', { update: input.update, to: input.to ?? null, version: input.version });
    this.#timer = setInterval(() => { this.#schedule(); }, this.#d.every ?? 1_000);
    this.#timer.unref();
    this.#schedule();
  }

  /** Call the drain off (the update went back to this hub): ready again, taking work again. */
  cancel(): void {
    if (this.#on === undefined) return;
    clearInterval(this.#timer);
    this.#timer = undefined;
    this.#on = undefined;
    this.#d.front.setDraining(false);
    this.#d.intake.resume();
    this.#d.log.info('hub.drain.cancelled', {});
  }

  /** Stop looking (this hub is stopping). */
  stop(): void {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  /** One look now (and wait for it). */
  async tick(): Promise<void> {
    this.#schedule();
    await this.#ticking;
  }

  #schedule(): void {
    this.#ticking = this.#ticking.then(() => this.#look()).catch((error: unknown) => { this.#d.log.warn('hub.drain.failed', {}, error); });
  }

  async #look(): Promise<void> {
    const on = this.#on;
    if (on === undefined) return;
    const running = await this.#d.running();
    // agent runs waiting for their calls go to the new hub at this step boundary
    if (on.to !== undefined && this.#d.handover !== undefined) {
      for (const run of this.#d.handover.awaitingHere()) await this.#handOver(run, on.to);
    }
    // windows move once nothing is being written here for them to watch (or after a while anyway)
    const writing = await this.#d.modelCalls();
    if (!this.#windowsMoved && (writing === 0 || this.#d.clock() - on.since >= (this.#d.streamWait ?? 60_000))) this.#windowsMoved = true;
    if (this.#windowsMoved && this.#d.front.browserCount() > 0) {
      this.#moved.windows += this.#d.front.closeBrowsers(MOVING_CODE, JSON.stringify({ to: on.version, refresh: on.refresh }));
    }
    // a system's link moves once it runs nothing for this hub; its process (when this hub runs it) stops after that
    const busy = new Set(running.filter((run) => !run.agent).map((run) => run.system));
    for (const link of this.#d.links()) {
      if (busy.has(link.system)) continue;
      await this.#moveLink(link);
    }
  }

  async #moveLink(link: DrainLink): Promise<void> {
    const label = `${link.system}@${link.instance}`;
    const supervised = this.#d.supervised;
    if (supervised !== undefined && await supervised.has(link.system, link.instance)) {
      // this hub's own copy stops (its runs here are done); the new hub starts its own once it is released
      await supervised.stop(link.system, link.instance);
      await supervised.release(link.system, link.instance);
    } else {
      link.close(MOVING_CODE, 'moving');
    }
    if (!this.#movedLinks.has(label)) { this.#movedLinks.add(label); this.#moved.systems += 1; }
    this.#d.log.info('hub.drain.link-moved', { system: link.system, instance: link.instance });
  }

  async #handOver(run: RunId, to: string): Promise<boolean> {
    if (this.#d.handover === undefined) return false;
    const handed = await this.#d.handover.handOver(run, to);
    if (!handed) return false;
    this.#moved.runs += 1;
    await this.#d.announce(run, to).catch((error: unknown) => { this.#d.log.warn('hub.drain.announce.failed', { run }, error); });
    return true;
  }

  /** Hand one agent run over now (Move now); false when it isn't waiting here or no new hub is named. */
  async handOver(run: RunId, to?: string): Promise<boolean> {
    const target = to ?? this.#on?.to;
    if (target === undefined) return false;
    return this.#handOver(run, target);
  }

  /** Stop everything and finish now: move what can move, stop the runs that can't. */
  async finish(by: ActorId): Promise<{ moved: number; stopped: number }> {
    const on = this.#on;
    let moved = 0;
    let stopped = 0;
    if (on?.to !== undefined && this.#d.handover !== undefined) {
      for (const run of this.#d.handover.awaitingHere()) if (await this.#handOver(run, on.to)) moved += 1;
    }
    for (const run of await this.#d.running()) {
      await this.#d.cancelRun(run.id, by).then(() => { stopped += 1; }, (error: unknown) => { this.#d.log.warn('hub.drain.stop.failed', { run: run.id }, error); });
    }
    this.#windowsMoved = true;
    await this.tick();
    return { moved, stopped };
  }

  /** What is still here, and whether it has all gone. */
  async status(): Promise<DrainStatus> {
    const on = this.#on;
    const running = await this.#d.running();
    const awaiting = new Set(this.#d.handover?.awaitingHere() ?? []);
    const items: UpdateActivityItem[] = running.map((run) => ({
      kind: 'run', id: run.id, label: run.fn, ...(run.startedAt === undefined ? {} : { startedAt: run.startedAt }), stoppable: true, movable: awaiting.has(run.id),
    }));
    for (const run of awaiting) {
      if (!items.some((item) => item.id === run)) items.push({ kind: 'run', id: run, label: 'An agent waiting for its next step', stoppable: true, movable: true });
    }
    const writing = await this.#d.modelCalls();
    if (writing > 0) items.push({ kind: 'model-call', id: 'model-calls', label: `${String(writing)} answers being written`, stoppable: false, count: writing });
    const busy = new Set(running.map((run) => run.system));
    for (const link of this.#d.links()) {
      items.push({ kind: 'system', id: `${link.system}@${link.instance}`, label: link.system, stoppable: false, movable: !busy.has(link.system) });
    }
    const windows = this.#d.front.browserCount();
    if (windows > 0) items.push({ kind: 'socket', id: 'windows', label: `${String(windows)} open windows`, stoppable: false, count: windows });
    const jobs = this.#d.jobs();
    if (jobs > 0) items.push({ kind: 'job', id: 'jobs', label: `${String(jobs)} scheduled jobs`, stoppable: false, count: jobs });
    return { draining: on !== undefined, settled: items.length === 0, left: items.length, since: on?.since ?? this.#d.clock(), items, moved: { ...this.#moved } };
  }
}
