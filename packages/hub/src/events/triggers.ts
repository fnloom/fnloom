/**
 * The trigger engine's consumer: one durable consumer, `triggers`, for every trigger on the hub (the fns of the kind
 * `triggers/trigger`). The hub matches each event to the triggers whose patterns name it and keeps only those whose
 * owner may see it now (`AudienceJudge` as each owner, so a person who loses access to a board stops hearing about its
 * tasks at once); the triggers system then judges `when`, windows, limits and loops, and starts the runs.
 *
 * - **Which triggers:** read from the catalog's saved fns of the kind (their `on.events`, `on.tests`, `on.types` and
 *   `paused`, the part of the payload the hub reads, `TriggerListen`), again whenever a `triggers/` fn comes, goes or
 *   changes. The consumer's filter is every pattern of every trigger that isn't paused.
 * - **Delivery:** each batch goes to one connected instance of the triggers system over `hubEvents`, with
 *   `triggers` saying which triggers each event is for. While the system isn't connected the consumer pauses and keeps
 *   its cursor; it catches up when the system connects, up to the retention.
 * - **Stale:** a trigger whose programs were checked against a payload type (`on.types[name]`) the catalog has since
 *   marked `changed` (with another hash) is named `stale` for that event: the system refuses its firings and tells
 *   its owner, instead of running programs that no longer fit.
 */
import { TRIGGER_KIND, type RunId, TRIGGERS_CONSUMER, TRIGGERS_SYSTEM, TriggerListen, matchesEventPattern, QualifiedName, SystemName, type ActorId, type EventRecord, type EventsHubSettings, type TriggerDelivery } from '@fnloom/core';
import type { NotificationInput } from '../chat/index.ts';
import type { AccessScope } from '../access/index.ts';
import type { LinkService } from '../link/index.ts';
import type { HubStore } from '../store/index.ts';
import { allRows } from '../store/rows.ts';
import { AudienceJudge } from './audience.ts';
import type { EventCatalog } from './catalog.ts';
import { ConsumerPaused, type ConsumerHandle, type EventConsumers } from './consumers.ts';
import type { RunCause } from './service.ts';

/** One trigger as the hub delivers to it. */
export interface ListeningTrigger {
  readonly fn: QualifiedName;
  readonly owner: ActorId;
  readonly patterns: readonly string[];
  readonly tests: boolean;
  /** The payload type hash each event's programs were checked against. */
  readonly types: Readonly<Record<string, string>>;
}

/** What the trigger listeners read. */
export interface TriggerListenersDeps {
  readonly store: () => HubStore;
  readonly links: () => Pick<LinkService, 'connections'>;
  readonly events: () => Pick<EventCatalog, 'get'>;
  readonly consumers: () => EventConsumers;
  /** A trigger's owner (the fn's sharing owner). */
  readonly owner: (fn: QualifiedName) => Promise<ActorId | undefined>;
  /** What a person may see now. */
  readonly scope: (actor: ActorId) => Promise<AccessScope>;
  readonly log: { warn(key: string, fields?: Record<string, unknown>): void };
  /** Where the triggers are read from (tests); default the catalog's saved fns of the kind. */
  readonly read?: () => Promise<ListeningTrigger[]>;
  /** The admin's events settings now (Settings › Hub › Events): the kill switch, who may make triggers, the caps. */
  readonly settings: () => Promise<EventsHubSettings>;
  /** Tell a trigger's owner something (an event it hears was turned off or on). */
  readonly notify?: (input: NotificationInput) => Promise<unknown>;
}

const KIND = QualifiedName.parse(TRIGGER_KIND);

/** A pause with no end (`paused` without `until`). */
function pausedForGood(paused: unknown): boolean {
  if (paused === undefined || paused === null) return false;
  return typeof paused !== 'object' || typeof (paused as { until?: unknown }).until !== 'number'; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- a payload field read by name
}
const SYSTEM = SystemName.parse(TRIGGERS_SYSTEM);

/** The hub's end of the trigger engine: which triggers exist, and the one consumer that delivers events to them. */
export class TriggerListeners {
  readonly #deps: TriggerListenersDeps;
  #triggers: ListeningTrigger[] = [];
  #handle: ConsumerHandle | undefined;
  #filter = '';
  #refreshing: Promise<void> | undefined;

  constructor(deps: TriggerListenersDeps) {
    this.#deps = deps;
  }

  /** The triggers it delivers to now. */
  get triggers(): readonly ListeningTrigger[] {
    return this.#triggers;
  }

  /** Read the triggers again and match the consumer's filter to them (one read at a time; a second waits for it). */
  refresh(): Promise<void> {
    const next = (this.#refreshing ?? Promise.resolve()).then(() => this.#refresh());
    this.#refreshing = next.catch((error: unknown) => { this.#deps.log.warn('events.triggers.refresh-failed', { error: error instanceof Error ? error.message : String(error) }); });
    return next;
  }

  /** Fns changed: read again when any of them is the triggers system's. */
  catalogChanged(names: readonly string[]): void {
    if (names.some((name) => name.startsWith(`${TRIGGERS_SYSTEM}/`))) void this.refresh();
  }

  /** The triggers system connected: wake the consumer so it catches up. */
  connected(system: string, connected: boolean): void {
    if (system === TRIGGERS_SYSTEM && connected) { void this.refresh().then(() => { this.#handle?.poke(); }); }
  }

  async #refresh(): Promise<void> {
    this.#triggers = await (this.#deps.read ?? (() => this.#read()))();
    this.#consume();
  }

  /** Every saved fn of the kind that listens now, with its owner. */
  async #read(): Promise<ListeningTrigger[]> {
    const store = this.#deps.store();
    const links = await allRows(store.table('fnLinks'), { where: { to: KIND, link: 'kind' } });
    const triggers: ListeningTrigger[] = [];
    for (const link of links) {
      const fn = await store.table('fns').get(link.fn);
      if (fn?.origin !== 'runtime') continue;
      const listen = TriggerListen.safeParse(fn.decl.payload);
      // paused for good: nothing to deliver; paused until a time: delivered, and the system waits it out
      if (!listen.success || pausedForGood(listen.data.paused)) continue;
      const owner = await this.#deps.owner(fn.name);
      if (owner === undefined) continue;
      triggers.push({ fn: fn.name, owner, patterns: listen.data.on.events, tests: listen.data.on.tests === true, types: listen.data.on.types ?? {} });
    }
    // each person's active triggers past the admin's cap hear nothing
    const cap = (await this.#deps.settings()).perPerson.activeTriggers;
    const seen = new Map<ActorId, number>();
    return triggers.filter((trigger) => { const n = (seen.get(trigger.owner) ?? 0) + 1; seen.set(trigger.owner, n); return n <= cap; });
  }

  /** Register (or keep, or drop) the consumer so its filter is every trigger's patterns. */
  #consume(): void {
    const patterns = [...new Set(this.#triggers.flatMap((trigger) => trigger.patterns))].sort();
    const filter = JSON.stringify(patterns);
    if (filter === this.#filter && this.#handle !== undefined) return;
    this.#filter = filter;
    if (patterns.length === 0) {
      // nothing listens: the consumer stops, keeping its cursor for when a trigger comes
      const had = this.#handle;
      this.#handle = undefined;
      if (had !== undefined) void had.stop();
      return;
    }
    const tests = this.#triggers.some((trigger) => trigger.tests);
    this.#handle = this.#deps.consumers().register({
      id: TRIGGERS_CONSUMER, kind: 'triggers', filter: patterns, tests,
      visible: async (event, judge) => ((await this.deliveryOf(event, judge)) === undefined ? { visible: false } : { visible: true }),
      switched: (name, enabled) => this.switched(name, enabled),
      handle: async (events) => {
        const settings = await this.#deps.settings();
        // "Pause all triggers": nothing fires, and nothing waits to fire later (events still store)
        if (settings.pauseTriggers) return;
        const connection = this.#deps.links().connections(SYSTEM).find((one) => one.role !== 'worker');
        if (connection === undefined) throw new ConsumerPaused(`${TRIGGERS_SYSTEM} is not connected`);
        const triggers: TriggerDelivery[] = [];
        const judge = new AudienceJudge(this.#deps.store());
        for (const view of events) {
          const record = await this.#deps.store().table('events').get(view.id);
          const delivery = record === undefined ? undefined : await this.deliveryOf(record, judge);
          if (delivery !== undefined) triggers.push(delivery);
        }
        const kept = new Set(triggers.map((one) => one.event));
        const sent = events.filter((view) => kept.has(view.id));
        if (sent.length === 0) return;
        await connection.peer.call('hubEvents', { consumer: TRIGGERS_CONSUMER, events: [...sent], triggers, settings: { maxDepth: settings.maxDepth, firingsPerDay: settings.perPerson.firingsPerDay } });
      },
    });
  }

  /**
   * Which triggers an event is for: those whose patterns match it (test events only for triggers that hear them)
   * and whose owner may see it now; and which of those its type changed under. Undefined when none.
   */
  async deliveryOf(event: EventRecord, judge: AudienceJudge): Promise<TriggerDelivery | undefined> {
    const names: QualifiedName[] = [];
    const stale: QualifiedName[] = [];
    let entry: Awaited<ReturnType<EventCatalog['get']>> | 'unread' = 'unread';
    const groups = new Map<ActorId, ActorId[]>();
    const scopes = new Map<ActorId, AccessScope>();
    const settings = await this.#deps.settings();
    if (settings.pauseTriggers) return undefined;
    for (const trigger of this.#triggers) {
      if (event.test === true && !trigger.tests) continue;
      if (!trigger.patterns.some((pattern) => matchesEventPattern(pattern, event.name, event.family))) continue;
      let memberOf = groups.get(trigger.owner);
      if (memberOf === undefined) {
        memberOf = (await allRows(this.#deps.store().table('memberships'), { where: { user: trigger.owner } })).map((row) => row.group);
        groups.set(trigger.owner, memberOf);
      }
      let scope = scopes.get(trigger.owner);
      if (scope === undefined) { scope = await this.#deps.scope(trigger.owner); scopes.set(trigger.owner, scope); }
      // who may make triggers (the admin's choice): the triggers of anyone else hear nothing
      const who = settings.triggers.who;
      const groupsOf = memberOf;
      if (!scope.admin && (who === 'admins' || (Array.isArray(who) && !who.some((group) => groupsOf.includes(group))))) continue;
      const visible = await judge.visible(event, { kind: 'person', scope, groups: memberOf });
      if (!visible.visible) continue;
      names.push(trigger.fn);
      const checked = trigger.types[event.name];
      if (checked === undefined) continue;
      if (entry === 'unread') entry = await this.#deps.events().get(event.name);
      if (entry !== undefined && entry.record.status === 'changed' && entry.record.typeHash !== checked) stale.push(trigger.fn);
    }
    const [first, ...rest] = names;
    if (first === undefined) return undefined;
    return { event: event.id, triggers: [first, ...rest], ...(stale.length === 0 ? {} : { stale }) };
  }

  /** An admin turned an event off (or on again): each trigger that listens to it, its owner is told once. */
  async switched(name: QualifiedName, enabled: boolean): Promise<void> {
    const family = (await this.#deps.events().get(name))?.record.decl.family;
    for (const trigger of this.#triggers) {
      if (!trigger.patterns.some((pattern) => matchesEventPattern(pattern, name, family))) continue;
      await this.#deps.notify?.({
        user: trigger.owner, reason: 'system-message', tone: enabled ? 'info' : 'failed', link: { system: SYSTEM },
        title: enabled ? `${trigger.fn} hears ${name} again` : `${trigger.fn} no longer hears ${name}`,
        body: enabled ? 'An admin turned the event back on. What happened while it was off is not replayed.' : 'An admin turned the event off, so the trigger doesn\'t react to it until it is turned back on.',
        key: `triggers:switched:${trigger.fn}`,
      });
    }
  }

  async stop(): Promise<void> {
    const had = this.#handle;
    this.#handle = undefined;
    this.#filter = '';
    await had?.stop();
  }
}

/** How many turns up a subagent chain a run's cause is looked for. */
const CAUSE_TURNS = 8;

/**
 * The cause a run carries: its turn's (a trigger's run started with one, `startRun`), or the turn above it (a
 * subagent's), so every run below a trigger's run, and every event they cause, carries the chain.
 */
export async function runCauseOf(store: HubStore, run: RunId): Promise<RunCause | undefined> {
  const row = await store.table('runs').get(run);
  let turn = row === undefined ? undefined : await store.table('turns').get(row.turn);
  for (let up = 0; turn !== undefined && up < CAUSE_TURNS; up += 1) {
    if (turn.cause !== undefined) return { event: turn.cause.event, depth: turn.cause.depth, trigger: turn.cause.trigger };
    turn = turn.parentTurn === undefined ? undefined : await store.table('turns').get(turn.parentTurn);
  }
  return undefined;
}
