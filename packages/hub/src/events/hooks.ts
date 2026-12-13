/**
 * The hook engine's consumer: one durable consumer, `hooks`, for every hook on the hub (the fns of the kind
 * `hooks/hook`). The hub matches each event to the hooks whose patterns name it and keeps only those whose
 * owner may see it now (`AudienceJudge` as each owner, so a person who loses access to a board stops hearing about its
 * tasks at once); the hooks system then judges `when`, windows, limits and loops, and starts the runs.
 *
 * - **Which hooks:** read from the catalog's saved fns of the kind (their `on.events`, `on.tests`, `on.types` and
 *   `paused`, the part of the payload the hub reads, `HookListen`), again whenever a `hooks/` fn comes, goes or
 *   changes. The consumer's filter is every pattern of every hook that isn't paused.
 * - **Delivery:** each batch goes to one connected instance of the hooks system over `hubEvents`, with
 *   `hooks` saying which hooks each event is for. While the system isn't connected the consumer pauses and keeps
 *   its cursor; it catches up when the system connects, up to the retention.
 * - **Stale:** a hook whose programs were checked against a payload type (`on.types[name]`) the catalog has since
 *   marked `changed` (with another hash) is named `stale` for that event: the system refuses its firings and tells
 *   its owner, instead of running programs that no longer fit.
 */
import { HOOK_KIND, type RunId, HOOKS_CONSUMER, HOOKS_SYSTEM, HookListen, matchesEventPattern, QualifiedName, SystemName, type ActorId, type EventRecord, type EventsHubSettings, type HookDelivery } from '@fnloom/core';
import type { NotificationInput } from '../chat/index.ts';
import type { AccessScope } from '../access/index.ts';
import type { LinkService } from '../link/index.ts';
import type { HubStore } from '../store/index.ts';
import { allRows } from '../store/rows.ts';
import { AudienceJudge } from './audience.ts';
import type { EventCatalog } from './catalog.ts';
import { ConsumerPaused, type ConsumerHandle, type EventConsumers } from './consumers.ts';
import type { RunCause } from './service.ts';

/** One hook as the hub delivers to it. */
export interface ListeningHook {
  readonly fn: QualifiedName;
  readonly owner: ActorId;
  readonly patterns: readonly string[];
  readonly tests: boolean;
  /** The payload type hash each event's programs were checked against. */
  readonly types: Readonly<Record<string, string>>;
}

/** What the hook listeners read. */
export interface HookListenersDeps {
  readonly store: () => HubStore;
  readonly links: () => Pick<LinkService, 'connections'>;
  readonly events: () => Pick<EventCatalog, 'get'>;
  readonly consumers: () => EventConsumers;
  /** A hook's owner (the fn's sharing owner). */
  readonly owner: (fn: QualifiedName) => Promise<ActorId | undefined>;
  /** What a person may see now. */
  readonly scope: (actor: ActorId) => Promise<AccessScope>;
  readonly log: { warn(key: string, fields?: Record<string, unknown>): void };
  /** Where the hooks are read from (tests); default the catalog's saved fns of the kind. */
  readonly read?: () => Promise<ListeningHook[]>;
  /** The admin's events settings now (Settings › Hub › Events): the kill switch, who may make hooks, the caps. */
  readonly settings: () => Promise<EventsHubSettings>;
  /** Tell a hook's owner something (an event it hears was turned off or on). */
  readonly notify?: (input: NotificationInput) => Promise<unknown>;
}

const KIND = QualifiedName.parse(HOOK_KIND);

/** A pause with no end (`paused` without `until`). */
function pausedForGood(paused: unknown): boolean {
  if (paused === undefined || paused === null) return false;
  return typeof paused !== 'object' || typeof (paused as { until?: unknown }).until !== 'number'; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- a payload field read by name
}
const SYSTEM = SystemName.parse(HOOKS_SYSTEM);

/** The hub's end of the hook engine: which hooks exist, and the one consumer that delivers events to them. */
export class HookListeners {
  readonly #deps: HookListenersDeps;
  #hooks: ListeningHook[] = [];
  #handle: ConsumerHandle | undefined;
  #filter = '';
  #refreshing: Promise<void> | undefined;

  constructor(deps: HookListenersDeps) {
    this.#deps = deps;
  }

  /** The hooks it delivers to now. */
  get hooks(): readonly ListeningHook[] {
    return this.#hooks;
  }

  /** Read the hooks again and match the consumer's filter to them (one read at a time; a second waits for it). */
  refresh(): Promise<void> {
    const next = (this.#refreshing ?? Promise.resolve()).then(() => this.#refresh());
    this.#refreshing = next.catch((error: unknown) => { this.#deps.log.warn('events.hooks.refresh-failed', { error: error instanceof Error ? error.message : String(error) }); });
    return next;
  }

  /** Fns changed: read again when any of them is the hooks system's. */
  catalogChanged(names: readonly string[]): void {
    if (names.some((name) => name.startsWith(`${HOOKS_SYSTEM}/`))) void this.refresh();
  }

  /** The hooks system connected: wake the consumer so it catches up. */
  connected(system: string, connected: boolean): void {
    if (system === HOOKS_SYSTEM && connected) { void this.refresh().then(() => { this.#handle?.poke(); }); }
  }

  async #refresh(): Promise<void> {
    this.#hooks = await (this.#deps.read ?? (() => this.#read()))();
    this.#consume();
  }

  /** Every saved fn of the kind that listens now, with its owner. */
  async #read(): Promise<ListeningHook[]> {
    const store = this.#deps.store();
    const links = await allRows(store.table('fnLinks'), { where: { to: KIND, link: 'kind' } });
    const hooks: ListeningHook[] = [];
    for (const link of links) {
      const fn = await store.table('fns').get(link.fn);
      if (fn?.origin !== 'runtime') continue;
      const listen = HookListen.safeParse(fn.decl.payload);
      // paused for good: nothing to deliver; paused until a time: delivered, and the system waits it out
      if (!listen.success || pausedForGood(listen.data.paused)) continue;
      const owner = await this.#deps.owner(fn.name);
      if (owner === undefined) continue;
      hooks.push({ fn: fn.name, owner, patterns: listen.data.on.events, tests: listen.data.on.tests === true, types: listen.data.on.types ?? {} });
    }
    // each person's active hooks past the admin's cap hear nothing
    const cap = (await this.#deps.settings()).perPerson.activeHooks;
    const seen = new Map<ActorId, number>();
    return hooks.filter((hook) => { const n = (seen.get(hook.owner) ?? 0) + 1; seen.set(hook.owner, n); return n <= cap; });
  }

  /** Register (or keep, or drop) the consumer so its filter is every hook's patterns. */
  #consume(): void {
    const patterns = [...new Set(this.#hooks.flatMap((hook) => hook.patterns))].sort();
    const filter = JSON.stringify(patterns);
    if (filter === this.#filter && this.#handle !== undefined) return;
    this.#filter = filter;
    if (patterns.length === 0) {
      // nothing listens: the consumer stops, keeping its cursor for when a hook comes
      const had = this.#handle;
      this.#handle = undefined;
      if (had !== undefined) void had.stop();
      return;
    }
    const tests = this.#hooks.some((hook) => hook.tests);
    this.#handle = this.#deps.consumers().register({
      id: HOOKS_CONSUMER, kind: 'hooks', filter: patterns, tests,
      visible: async (event, judge) => ((await this.deliveryOf(event, judge)) === undefined ? { visible: false } : { visible: true }),
      switched: (name, enabled) => this.switched(name, enabled),
      handle: async (events) => {
        const settings = await this.#deps.settings();
        // "Pause all hooks": nothing fires, and nothing waits to fire later (events still store)
        if (settings.pauseHooks) return;
        const connection = this.#deps.links().connections(SYSTEM).find((one) => one.role !== 'worker');
        if (connection === undefined) throw new ConsumerPaused(`${HOOKS_SYSTEM} is not connected`);
        const hooks: HookDelivery[] = [];
        const judge = new AudienceJudge(this.#deps.store());
        for (const view of events) {
          const record = await this.#deps.store().table('events').get(view.id);
          const delivery = record === undefined ? undefined : await this.deliveryOf(record, judge);
          if (delivery !== undefined) hooks.push(delivery);
        }
        const kept = new Set(hooks.map((one) => one.event));
        const sent = events.filter((view) => kept.has(view.id));
        if (sent.length === 0) return;
        await connection.peer.call('hubEvents', { consumer: HOOKS_CONSUMER, events: [...sent], hooks, settings: { maxDepth: settings.maxDepth, firingsPerDay: settings.perPerson.firingsPerDay } });
      },
    });
  }

  /**
   * Which hooks an event is for: those whose patterns match it (test events only for hooks that hear them)
   * and whose owner may see it now; and which of those its type changed under. Undefined when none.
   */
  async deliveryOf(event: EventRecord, judge: AudienceJudge): Promise<HookDelivery | undefined> {
    const names: QualifiedName[] = [];
    const stale: QualifiedName[] = [];
    let entry: Awaited<ReturnType<EventCatalog['get']>> | 'unread' = 'unread';
    const groups = new Map<ActorId, ActorId[]>();
    const scopes = new Map<ActorId, AccessScope>();
    const settings = await this.#deps.settings();
    if (settings.pauseHooks) return undefined;
    for (const hook of this.#hooks) {
      if (event.test === true && !hook.tests) continue;
      if (!hook.patterns.some((pattern) => matchesEventPattern(pattern, event.name, event.family))) continue;
      let memberOf = groups.get(hook.owner);
      if (memberOf === undefined) {
        memberOf = (await allRows(this.#deps.store().table('memberships'), { where: { user: hook.owner } })).map((row) => row.group);
        groups.set(hook.owner, memberOf);
      }
      let scope = scopes.get(hook.owner);
      if (scope === undefined) { scope = await this.#deps.scope(hook.owner); scopes.set(hook.owner, scope); }
      // who may make hooks (the admin's choice): the hooks of anyone else hear nothing
      const who = settings.hooks.who;
      const groupsOf = memberOf;
      if (!scope.admin && (who === 'admins' || (Array.isArray(who) && !who.some((group) => groupsOf.includes(group))))) continue;
      const visible = await judge.visible(event, { kind: 'person', scope, groups: memberOf });
      if (!visible.visible) continue;
      names.push(hook.fn);
      const checked = hook.types[event.name];
      if (checked === undefined) continue;
      if (entry === 'unread') entry = await this.#deps.events().get(event.name);
      if (entry !== undefined && entry.record.status === 'changed' && entry.record.typeHash !== checked) stale.push(hook.fn);
    }
    const [first, ...rest] = names;
    if (first === undefined) return undefined;
    return { event: event.id, hooks: [first, ...rest], ...(stale.length === 0 ? {} : { stale }) };
  }

  /** An admin turned an event off (or on again): each hook that listens to it, its owner is told once. */
  async switched(name: QualifiedName, enabled: boolean): Promise<void> {
    const family = (await this.#deps.events().get(name))?.record.decl.family;
    for (const hook of this.#hooks) {
      if (!hook.patterns.some((pattern) => matchesEventPattern(pattern, name, family))) continue;
      await this.#deps.notify?.({
        user: hook.owner, reason: 'system-message', tone: enabled ? 'info' : 'failed', link: { system: SYSTEM },
        title: enabled ? `${hook.fn} hears ${name} again` : `${hook.fn} no longer hears ${name}`,
        body: enabled ? 'An admin turned the event back on. What happened while it was off is not replayed.' : 'An admin turned the event off, so the hook doesn\'t react to it until it is turned back on.',
        key: `hooks:switched:${hook.fn}`,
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
 * The cause a run carries: its turn's (a hook's run started with one, `startRun`), or the turn above it (a
 * subagent's), so every run below a hook's run, and every event they cause, carries the chain.
 */
export async function runCauseOf(store: HubStore, run: RunId): Promise<RunCause | undefined> {
  const row = await store.table('runs').get(run);
  let turn = row === undefined ? undefined : await store.table('turns').get(row.turn);
  for (let up = 0; turn !== undefined && up < CAUSE_TURNS; up += 1) {
    if (turn.cause !== undefined) return { event: turn.cause.event, depth: turn.cause.depth, hook: turn.cause.hook };
    turn = turn.parentTurn === undefined ? undefined : await store.table('turns').get(turn.parentTurn);
  }
  return undefined;
}
