/**
 * The word between two hubs on the same data during a rolling update, over the store's pub/sub (the channel live
 * events cross on) and its key/value store:
 *
 * - **A run handed over**: the old hub hands an agent run to the new one at its step boundary (`drain.ts`) and says so
 *   (`fnloom.handover` with the run and the new hub's boot); the new hub waits on it from then on. A word that is lost
 *   costs only time: the new hub also looks for its own runs nothing waits on (`ExecutionHandover.takeOver`).
 * - **A gone hub's runs, at once**: when another hub stops (the old one, drained) the new hub takes over whatever it
 *   left at once, instead of at its next sweep.
 * - **Systems the hub runs as processes**: a standby hub starts none. Once active, it starts each one the old hub has
 *   released (`handover:released:<system>@<instance>`: the old hub stopped its copy once that system had nothing in
 *   flight there), and all the others once no other hub runs, so one system never runs twice.
 */
import type { Logger } from '@ayepi/log';
import { InstanceName, RunId, SystemName } from '@fnloom/core';
import { z } from 'zod';
import type { ExecutionHandover } from '../execution/ports.ts';
import type { Supervisor } from '../link/index.ts';
import type { HubKeyValue, HubPubSub } from '../store/index.ts';

/** The kind of a handover message on the pub/sub channel. */
export const HANDOVER_KIND = 'fnloom.handover';
const Handed = z.object({ kind: z.literal(HANDOVER_KIND), from: z.string(), run: RunId, to: z.string() });

/** How many times a system's start is tried before it is left stopped. */
const START_TRIES = 5;

/** How long a released system's word lasts (the drain's hard limit and then some). */
const RELEASED_TTL = 3 * 3_600_000;

/** What the handover is made with. */
export interface HandoverOptions {
  readonly boot: string;
  readonly log: Pick<Logger, 'info' | 'warn'>;
  readonly pubsub: HubPubSub | undefined;
  readonly kv: Pick<HubKeyValue, 'get' | 'set' | 'delete'>;
  readonly execution: ExecutionHandover | undefined;
  /** The systems this hub runs as processes (the supervisor's `list`, `start` and `stop`). */
  readonly supervisor: {
    list(): Promise<ReadonlyArray<{ readonly name: SystemName; readonly instance: InstanceName; readonly autoStart?: boolean | undefined; readonly status?: string | undefined }>>;
    start: Supervisor['start'];
    stop: Supervisor['stop'];
  };
  /** The other hubs on the data now. */
  readonly others: () => Promise<readonly string[]>;
  /** How often an active hub looks for systems to start while another hub runs (ms, default 1000). */
  readonly every?: number;
}

/** One hub's end of the handover. */
export class Handover {
  readonly #o: HandoverOptions;
  #unsubscribe: (() => void) | undefined;
  #systemsTimer: NodeJS.Timeout | undefined;
  readonly #started = new Set<string>();
  /** Systems being started now (a round never starts one twice). */
  readonly #starting = new Set<string>();
  /** Systems whose start failed, and how many times (said once each; tried again each round, up to `START_TRIES`). */
  readonly #failed = new Map<string, number>();
  #othersBefore = 0;

  constructor(options: HandoverOptions) {
    this.#o = options;
  }

  /** Listen for runs handed to this hub. */
  start(): void {
    if (this.#unsubscribe !== undefined || this.#o.pubsub === undefined) return;
    this.#unsubscribe = this.#o.pubsub.subscribe((message) => {
      if (typeof message !== 'string' || !message.includes(HANDOVER_KIND)) return;
      let parsed: z.infer<typeof Handed>;
      try {
        const read = Handed.safeParse(JSON.parse(message));
        if (!read.success) return;
        parsed = read.data;
      } catch {
        return;
      }
      if (parsed.to !== this.#o.boot) return;
      void this.#o.execution?.adopt(parsed.run)
        .then((adopted) => { if (adopted) this.#o.log.info('run.handed-here', { run: parsed.run, from: parsed.from }); })
        .catch((error: unknown) => { this.#o.log.warn('run.adopt.failed', { run: parsed.run }, error); });
    });
  }

  stop(): void {
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    clearInterval(this.#systemsTimer);
    this.#systemsTimer = undefined;
  }

  /** Say a run was handed to the hub with boot `to`. */
  async announce(run: RunId, to: string): Promise<void> {
    await this.#o.pubsub?.publish(JSON.stringify({ kind: HANDOVER_KIND, from: this.#o.boot, run, to }));
  }

  /** The old hub stopped its copy of a system: the new hub may start its own. */
  async release(system: string, instance: string): Promise<void> {
    await this.#o.kv.set(releasedKey(system, instance), this.#o.boot, RELEASED_TTL);
  }

  /** Whether this hub runs a system as a process (one it installed). */
  async supervises(system: string, instance: string): Promise<boolean> {
    return (await this.#o.supervisor.list()).some((one) => one.name === system && one.instance === instance && one.status !== 'disabled');
  }

  /** Stop this hub's copy of a system (it moves to the new hub). */
  async stopSystem(system: string, instance: string): Promise<void> {
    await this.#o.supervisor.stop(SystemName.parse(system), 'upgrade', InstanceName.parse(instance));
  }

  /**
   * Start the systems this hub runs as processes: at once when no other hub runs (a plain start); beside another hub,
   * each one as the other releases it, and the rest once the other has gone.
   */
  async startSystems(): Promise<void> {
    if (await this.#startOnce()) return;
    if (this.#systemsTimer !== undefined) return;
    this.#systemsTimer = setInterval(() => {
      void this.#startOnce().then((all) => {
        if (all) { clearInterval(this.#systemsTimer); this.#systemsTimer = undefined; }
      }, (error: unknown) => { this.#o.log.warn('handover.systems.failed', {}, error); });
    }, this.#o.every ?? 1_000);
    this.#systemsTimer.unref();
  }

  /**
   * One round of starting; true once every system was started (no other hub runs). A system is marked started, and the
   * old hub's word that it released it taken off, only once it did start: one that fails keeps the word and is tried
   * again next round (up to `START_TRIES` times), so it is never lost between the two hubs. A start still under way
   * (a round runs every second, a start can take longer) is never begun twice.
   */
  async #startOnce(): Promise<boolean> {
    const alone = (await this.#o.others()).length === 0;
    let all = true;
    for (const one of await this.#o.supervisor.list()) {
      const label = `${one.name}@${one.instance}`;
      if (!one.autoStart || one.status === 'disabled' || this.#started.has(label)) continue;
      if (this.#starting.has(label)) { all = false; continue; }
      if (!alone && await this.#o.kv.get(releasedKey(one.name, one.instance)) === undefined) continue;
      this.#starting.add(label);
      try {
        await this.#o.supervisor.start(one.name, one.instance);
      } catch (error) {
        const tries = (this.#failed.get(label) ?? 0) + 1;
        this.#failed.set(label, tries);
        if (tries === 1) this.#o.log.warn('handover.system.start.failed', { system: one.name, instance: one.instance }, error);
        // given up on after a few tries: it stays stopped (as a failed start always did), and the rest go on
        if (tries >= START_TRIES) this.#started.add(label); else all = false;
        continue;
      } finally {
        this.#starting.delete(label);
      }
      this.#started.add(label);
      this.#failed.delete(label);
      await this.#o.kv.delete(releasedKey(one.name, one.instance));
      this.#o.log.info('handover.system.started', { system: one.name, instance: one.instance });
    }
    return alone && all;
  }

  /** Other hubs came or went: when one went, take over what it left at once. */
  peers(others: readonly string[]): void {
    const fewer = others.length < this.#othersBefore;
    this.#othersBefore = others.length;
    if (!fewer) return;
    void this.#o.execution?.takeOver().catch((error: unknown) => { this.#o.log.warn('run.take-over.failed', {}, error); });
  }
}

function releasedKey(system: string, instance: string): string {
  return `handover:released:${system}@${instance}`;
}
