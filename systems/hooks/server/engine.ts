/**
 * The hook engine. The hub's one consumer for hooks (`hooks`) hands it each event with the hooks it is for
 * (only those whose owner may see it now, and which of them it is stale for); the engine decides, durably, what each
 * hook does with it, then starts the firings as their owners.
 *
 * - **Matching** (`heard`, before the batch is answered, so a firing is never lost): a paused hook hears nothing; a
 *   stale one refuses (its owner is told once); a hook never hears its own `hooks/*` events; then the loop guards
 *   (the chain's depth past the admin's cap, an event its own runs caused unless `selfFire`, the same hook and key
 *   already fired in this chain), `skipBacklog`, the `when` program, a cooldown, a `once` key, and the window: `each`
 *   and `once` write a firing at once, `debounce` and `batch` gather events per key until the window is due. Every
 *   decision is a firing row keyed `<hook>:<event id>`, so an event delivered twice is decided once.
 * - **Starting** (`dispatch`, on every poke and poll): firings start in the order they matched, one at a time per key
 *   (two changes to one task are reacted to in order), at most `parallel` per hook; over the hook's rate, its
 *   person's daily firings or its daily spend, a firing is `throttled` or `refused`. Each starts with `ctx.runs.start`
 *   as the hook's owner, keyed by the firing's id (the same key is the same run) and carrying the event as its
 *   cause, so events the run causes are stamped with the chain.
 * - **The run** (`runFiring`, the kind's run): the check (a read fn, a child run), the args program, the target as a
 *   child run, followed through a wait for approval, its cost and its end.
 * - **Settling** (`settled`, the hub's `run` event): the firing is recorded (`hooks/Firing`, the owner's), told by
 *   `notify`, counted for `previous`, and the breaker: five failures in a row, or three hours in a row at the rate cap,
 *   pause the hook and tell its owner.
 */
import { ApiError, DISCONNECTED_STATUS } from '@ayepi/core';
import { type Json, QualifiedName, splitName, type EventView, type HubEventsBatch, type RunStatus, type SystemEvent } from '@fnloom/core';
import type { KindFn, SystemImpl } from '@fnloom/sdk';
import { kindRunLookups, type ProgramLookups } from '@fnloom/sdk/program';
import { fenceRecordValue, formatCost } from '@fnloom/core';
import { limitsOf, hooks, type Limits, type HooksContract } from '../shared/index.ts';
import { FiringShape, HookPayload, HookRunArgs, type FiringStatus } from '../shared/types.ts';
import type { HooksSettings } from './env.ts';
import { argsProgram, checkArgsProgram, CompiledProgram, ProgramFailed, whenProgram, WHEN_TIMEOUT } from './programs.ts';
import { EngineStore, GOING, type ChainLink, type FiringRow, type HooksDb } from './store.ts';

type Impl = SystemImpl<HooksContract['defs'], HooksDb>;
/** The system context the engine acts in (lifecycle, events). */
export type HooksCtx = Parameters<NonNullable<NonNullable<Impl['lifecycle']>['started']>>[0];
/** A hook fn's run context. */
export type HookRunCtx = Parameters<Impl['kinds']['hook']['run']>[2];
/** A hook fn as `kindFns` lists it. */
export type HookFn = KindFn<typeof hooks.kinds.hook>;
type RunOutcome = Awaited<ReturnType<Impl['kinds']['hook']['run']>>;

/** Where the time comes from: the wall clock, or a test's. */
export interface Clock {
  now(): number;
}
export const systemClock: Clock = { now: () => Date.now() };

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** How many firings are told one line about each, at most. */
const SUMMARY = 160;

/** The hour key of a time (`2026-12-12T09`). */
const hourOf = (at: number): string => new Date(at).toISOString().slice(0, 13);

/** A settled run's status as a firing's. */
function firingStatusOf(status: RunStatus): FiringStatus | undefined {
  switch (status) {
    case 'done': return 'ran';
    case 'failed': case 'invalid-input': return 'failed';
    case 'cancelled': case 'undone': return 'cancelled';
    case 'awaiting-approval': case 'queued': case 'running': case 'waiting': case 'paused': return undefined;
  }
}

/** Whether a hub error refuses (it won't start, whatever is retried), and why; `undefined` for an unreachable hub. */
function refusalOf(error: unknown): string | undefined {
  if (error instanceof ApiError && error.status !== DISCONNECTED_STATUS && error.status >= 400 && error.status < 500) return error.message;
  return undefined;
}

/** A line of at most `SUMMARY` characters. */
function line(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > SUMMARY ? `${flat.slice(0, SUMMARY - 1)}…` : flat;
}

/** Hook fns' payloads, read by the zod shapes, once per listed fn. */
const payloads = new WeakMap<HookFn, HookPayload>();
export function payloadOf(fn: HookFn): HookPayload {
  let payload = payloads.get(fn);
  if (payload === undefined) { payload = HookPayload.parse(fn.payload); payloads.set(fn, payload); }
  return payload;
}

/** Whether a hook is paused now (by a person, until a time or for good). */
export function pausedNow(payload: HookPayload, now: number): boolean {
  return payload.paused !== undefined && (payload.paused.until === undefined || payload.paused.until > now);
}

/** A firing's record value. */
export function recordOf(row: FiringRow): FiringShape {
  const first = row.events[0];
  return FiringShape.parse({
    hook: row.hook, version: row.version, event: first?.id ?? '', key: row.key, at: row.created, status: row.status, manual: row.manual,
    ...(row.events.length > 1 ? { events: row.events.map((view) => view.id) } : {}),
    ...(row.startedAt === undefined ? {} : { startedAt: row.startedAt }),
    ...(row.endedAt === undefined ? {} : { endedAt: row.endedAt }),
    ...(row.run === undefined ? {} : { run: row.run }),
    ...(row.args === undefined ? {} : { args: row.args }),
    ...(row.summary === undefined ? {} : { summary: line(row.summary) }),
    ...(row.cost === undefined ? {} : { cost: row.cost }),
  });
}

/** What the engine is built from. */
export interface EngineDeps {
  readonly settings: HooksSettings;
  readonly clock?: Clock;
}

/** A running firing's way to stop its target, in this process. */
interface Handle {
  cancel(why: string): Promise<void>;
}

/** The engine: its store, the hooks it knows, its timer, and the firings running here. */
export class Engine {
  readonly #settings: HooksSettings;
  readonly #clock: Clock;
  #store: EngineStore | undefined;
  #ctx: HooksCtx | undefined;
  #limits: Limits = limitsOf({});
  readonly #fns = new Map<string, HookFn>();
  readonly #compiled = new Map<string, { when?: CompiledProgram | undefined; key?: CompiledProgram | undefined }>();
  readonly #handles = new Map<string, Handle>();
  readonly #chains = new Map<string, Promise<void>>();
  #timer: NodeJS.Timeout | undefined;
  #dispatching: Promise<void> | undefined;
  #again = false;
  #syncedAt: number | undefined;
  #prunedAt = 0;
  /** The admin's events settings, as the hub's last batch said them (Settings › Hub › Events). */
  #hub: { maxDepth: number; firingsPerDay: number } | undefined;

  constructor(deps: EngineDeps) {
    this.#settings = deps.settings;
    this.#clock = deps.clock ?? systemClock;
  }

  get limits(): Limits {
    return this.#limits;
  }

  get store(): EngineStore {
    if (this.#store === undefined) throw new Error('The hook engine has not started.');
    return this.#store;
  }

  /** The hooks the engine knows (removed ones left out), by name. */
  hooks(): HookFn[] {
    return [...this.#fns.values()].filter((fn) => !fn.removed).sort((a, b) => a.fn.localeCompare(b.fn));
  }

  known(fn: string): HookFn | undefined {
    return this.#fns.get(fn);
  }

  configure(ctx: HooksCtx): void {
    this.#ctx = ctx;
    this.#limits = limitsOf(ctx.config);
  }

  // ─── life ───────────────────────────────────────────────────────────────────

  /** Take up the store, read every hook, and poll for due windows and waiting firings. Every (re)connect calls it. */
  async start(ctx: HooksCtx): Promise<void> {
    this.configure(ctx);
    if (this.#store?.db !== ctx.store) this.#store = new EngineStore(ctx.store);
    await this.reconcile(ctx);
    this.#timer ??= setInterval(() => { void this.tick(); }, this.#settings.HOOKS_POLL);
    this.#timer.unref();
    this.poke();
  }

  async stop(): Promise<void> {
    if (this.#timer !== undefined) clearInterval(this.#timer);
    this.#timer = undefined;
    await this.#dispatching;
    this.#store = undefined;
  }

  /** Every hook fn read again; firings that were going when the system stopped are settled from what is known. */
  async reconcile(ctx: HooksCtx): Promise<void> {
    this.configure(ctx);
    const listed = await this.#list(ctx);
    this.#fns.clear();
    for (const fn of listed) this.#fns.set(fn.fn, fn);
    this.#syncedAt = this.#clock.now();
    const now = this.#clock.now();
    for (const row of await this.store.going()) {
      if (!this.#handles.has(row.id) && now - (row.startedAt ?? row.created) > this.#settings.HOOKS_LOST_AFTER) {
        await this.#settle(row.id, 'failed', 'It was lost when the hooks system restarted.');
      }
    }
    for (const row of await this.store.untold()) await this.#after(row.id);
  }

  /** Fns came, went or changed: the hooks among them are read again; their owners hear of new and removed ones. */
  async fnsChanged(event: Extract<SystemEvent, { type: 'fns' }>, ctx: HooksCtx): Promise<void> {
    this.configure(ctx);
    if (this.#store === undefined) return;
    const since = this.#syncedAt === undefined ? undefined : this.#syncedAt - 60_000;
    this.#syncedAt = this.#clock.now();
    const listed = await this.#list(ctx, since);
    for (const name of event.removed) {
      const had = this.#fns.get(name);
      if (had === undefined) continue;
      this.#fns.delete(name);
      await this.store.forget(name);
      await this.#emit('hook.removed', { hook: name, owner: had.owner });
    }
    for (const fn of listed) {
      const had = this.#fns.get(fn.fn);
      if (fn.removed) {
        if (had !== undefined) { this.#fns.delete(fn.fn); await this.store.forget(fn.fn); await this.#emit('hook.removed', { hook: fn.fn, owner: fn.owner }); }
        continue;
      }
      this.#fns.set(fn.fn, fn);
      if (had !== undefined && had.version === fn.version) continue;
      const payload = payloadOf(fn);
      // a new version was checked against today's types: it isn't stale any more
      if (had !== undefined) await this.store.updateState(fn.fn, (state) => ({ ...state, stale: undefined, ...(pausedNow(payload, this.#clock.now()) ? {} : { broken: undefined, failures: 0, throttled: [] }) }));
      await this.#emit(had === undefined ? 'hook.created' : 'hook.changed', { hook: fn.fn, owner: fn.owner, events: [...payload.on.events], target: payload.do.fn, version: fn.version });
    }
    this.poke();
  }

  async #list(ctx: HooksCtx, changedSince?: number): Promise<HookFn[]> {
    const out: HookFn[] = [];
    let cursor: string | undefined;
    do {
      const page = await ctx.runs.kindFns(hooks.kinds.hook, { ...(changedSince === undefined ? {} : { changedSince }), ...(cursor === undefined ? {} : { cursor }) });
      out.push(...page.items);
      cursor = page.cursor;
    } while (cursor !== undefined);
    return out;
  }

  /** Program lookups outside a run: named types from the hub; the programs call no fns. */
  #lookups(): ProgramLookups {
    const ctx = this.#ctx;
    return { types: (names) => ctx === undefined ? Promise.resolve({ types: [] }) : ctx.types.definitions(names), fn: () => Promise.resolve(undefined) };
  }

  /** A hook version's `when` and window key programs, compiled once. */
  #programs(fn: HookFn): { when?: CompiledProgram | undefined; key?: CompiledProgram | undefined } {
    const id = `${fn.fn}@${String(fn.version)}`;
    let compiled = this.#compiled.get(id);
    if (compiled === undefined) {
      const payload = payloadOf(fn);
      compiled = {
        ...(payload.on.when === undefined ? {} : { when: whenProgram(payload.on.when, payload.on.payload) }),  
        ...(payload.window?.key === undefined ? {} : { key: new CompiledProgram(payload.window.key, { returns: { name: 'text' }, payload: payload.on.payload, label: 'window.key' }) }),  
      };
      this.#compiled.set(id, compiled);
    }
    return compiled;
  }

  // ─── hearing ────────────────────────────────────────────────────────────────

  /**
   * A batch from the hub's `hooks` consumer: each event decided for each hook it is for, in order, before the
   * batch is answered (the hub sends it again if this throws). Starting the firings happens after, on the poke.
   */
  async heard(batch: HubEventsBatch, ctx: HooksCtx): Promise<void> {
    this.configure(ctx);
    if (this.#store === undefined) throw new Error('The hook engine is not started yet.');
    if (batch.settings !== undefined) this.#hub = batch.settings;
    for (const view of batch.events) {
      const delivery = batch.hooks?.find((one) => one.event === view.id);
      if (delivery === undefined) continue;
      for (const name of delivery.hooks) {
        let fn = this.#fns.get(name);
        if (fn === undefined) { await this.reconcile(ctx); fn = this.#fns.get(name); }
        if (fn === undefined || fn.removed) continue;
        const stale = delivery.stale?.includes(name) === true;
        const known = fn;
        await this.#chain(name, () => this.#match(known, view, stale));
      }
    }
    this.poke();
  }

  /** What one hook does with one event (see the file's doc). */
  async #match(fn: HookFn, view: EventView, stale: boolean): Promise<void> {
    const store = this.store;
    const payload = payloadOf(fn);
    const now = this.#clock.now();
    if (view.test === true && payload.on.tests !== true) return;
    if (pausedNow(payload, now)) return;
    const state = await store.state(fn.fn);
    if (state.broken !== undefined) return;
    const id = `${fn.fn}:${view.id}`;
    if (await store.firing(id) !== undefined) return;
    // its own events: a hook never reacts to what is said of itself
    if (view.system === 'hooks' && typeof view.payload?.['hook'] === 'string' && view.payload['hook'] === fn.fn) return;
    const base = { id, hook: fn.fn, owner: fn.owner, version: fn.version, events: [view], created: now, manual: false, told: false };
    const decided = async (status: FiringStatus, summary: string, key = view.subjectKey ?? view.id, chain: ChainLink[] = []): Promise<void> => {
      if (!(await store.addFiring({ ...base, key, chain, status, summary, told: status === 'skipped' || status === 'batched' }))) return;
      if (status === 'skipped') { await store.updateState(fn.fn, (s) => ({ ...s, skipped: s.skipped + 1 })); return; }
      if (status !== 'batched') await this.#after(id);
    };
    if (stale) {
      const why = `${view.name}'s payload changed in a way its programs no longer fit: save it again to check it against the new type.`;
      const told = state.stale?.told === true;
      await store.updateState(fn.fn, (s) => ({ ...s, stale: { why, told: true } }));
      if (!told) await this.#tellOwner(fn, { title: `${fn.title} needs a look`, body: why, tone: 'failed' });
      await decided('refused', `Stale: ${why}`);
      return;
    }
    const maxDepth = Math.min(this.#limits.maxDepth, this.#hub?.maxDepth ?? this.#limits.maxDepth);
    if (view.depth > maxDepth) {
      await decided('loop-stopped', `It is ${String(view.depth)} reactions deep, past the most (${String(maxDepth)}).`);
      return;
    }
    let key: string;
    try {
      const program = this.#programs(fn).key;
      key = program === undefined ? view.subjectKey ?? view.id : textOf(await program.run({ event: view }, this.#lookups(), { timeout: WHEN_TIMEOUT }));
    } catch (error) {
      await decided('failed', error instanceof Error ? error.message : String(error));
      return;
    }
    const chain = await this.#chainOf(view);
    if (chain.some((link) => link.hook === fn.fn && link.key === key)) {
      await decided('loop-stopped', 'It already fired on this in the same chain of reactions.', key, chain);
      return;
    }
    if (payload.selfFire !== true && chain.some((link) => link.hook === fn.fn)) {
      await decided('loop-stopped', 'Its own run caused this event.', key, chain);
      return;
    }
    if (payload.skipBacklog === true && now - view.at > this.#limits.backlog) {
      await decided('skipped', 'It arrived too late to be worth reacting to.', key, chain);
      return;
    }
    const when = this.#programs(fn).when;
    if (when !== undefined) {
      try {
        const ok = await when.run({ event: view }, this.#lookups(), { timeout: WHEN_TIMEOUT });
        if (ok !== true) { await decided('skipped', 'Its condition was false.', key, chain); return; }
      } catch (error) {
        if (!(error instanceof ProgramFailed)) throw error;
        await decided('failed', error.message, key, chain);
        return;
      }
    }
    const window = payload.window;
    const keyed = await store.key(fn.fn, key);
    if (window?.cooldown !== undefined && window.cooldown > 0 && keyed !== undefined && now - keyed.lastAt < window.cooldown) {
      await decided('skipped', 'Its cooldown for this had not passed.', key, chain);
      return;
    }
    const mode = window?.mode ?? 'each';
    if (mode === 'once' && keyed?.fired === true) {
      await decided('skipped', 'It fires once for this, and it did.', key, chain);
      return;
    }
    const link: ChainLink = { hook: fn.fn, key };
    if (mode === 'debounce' || mode === 'batch') {
      const had = await store.window(fn.fn, key);
      const ms = window?.ms ?? 60_000;
      const events = mode === 'debounce' ? [view] : [...(had?.events ?? []), view];
      const merged = [...(had?.chain ?? []), ...chain].filter((one, i, all) => all.findIndex((other) => other.hook === one.hook && other.key === one.key) === i);
      const due = mode === 'debounce' ? now + ms : events.length >= (window?.max ?? 100) ? now : had?.due ?? now + ms;
      await store.putWindow({ hook: fn.fn, owner: fn.owner, version: fn.version, key, mode, start: had?.start ?? now, due, events, chain: merged });
      // the event is taken: a re-delivery finds its row
      await decided('batched', mode === 'debounce' ? 'Gathered: it fires once things are quiet.' : 'Gathered into a batch.', key, chain);
      if (due <= now) await this.#flush(fn.fn, key);
      return;
    }
    if (!(await store.addFiring({ ...base, key, chain: [...chain, link], status: 'matched' }))) return;
    if (mode === 'once' || (window?.cooldown ?? 0) > 0) await store.putKey(fn.fn, key, { lastAt: now, fired: true });
  }

  /**
   * The hooks and keys that fired earlier in an event's cause chain. The event a hook's run caused names that
   * hook (`causeHook`): its firing's chain is the chain. With no hook named, every firing on the cause counts.
   */
  async #chainOf(view: EventView): Promise<ChainLink[]> {
    if (view.cause === undefined) return [];
    if (view.causeHook !== undefined) {
      const firing = await this.store.firing(`${view.causeHook}:${view.cause}`);
      if (firing !== undefined) return firing.chain;
      // a batch, or a manual firing: any of that hook's firings on it
      const any = (await this.store.firingsOfEvent(view.cause)).filter((row) => row.hook === view.causeHook);
      return any.flatMap((row) => row.chain).concat([{ hook: view.causeHook, key: '*' }]);
    }
    return (await this.store.firingsOfEvent(view.cause)).filter((row) => row.status !== 'skipped').flatMap((row) => row.chain);
  }

  /** A due window becomes one firing: a debounce's last event, or a batch's events. */
  async #flush(hook: string, key: string): Promise<void> {
    const store = this.store;
    const window = await store.window(hook, key);
    if (window === undefined) return;
    const fn = this.#fns.get(hook);
    await store.removeWindow(hook, key);
    const first = window.events[0];
    const last = window.events.at(-1);
    if (fn === undefined || first === undefined || last === undefined) return;
    const id = window.mode === 'batch' ? `${hook}:batch:${first.id}` : `${hook}:debounce:${last.id}`;
    await store.addFiring({
      id, hook: window.hook, owner: window.owner, version: fn.version, key, status: 'matched', events: window.mode === 'batch' ? window.events : [last],
      chain: [...window.chain, { hook: window.hook, key }], created: this.#clock.now(), manual: false, told: false,
    });
    const payload = payloadOf(fn);
    if (payload.window?.mode === 'once' || (payload.window?.cooldown ?? 0) > 0) await store.putKey(hook, key, { lastAt: this.#clock.now(), fired: true });
  }

  // ─── starting ───────────────────────────────────────────────────────────────

  /** Look for work soon. */
  poke(): void {
    if (this.#dispatching !== undefined) { this.#again = true; return; }
    this.#dispatching = this.dispatch().finally(() => {
      this.#dispatching = undefined;
      if (this.#again) { this.#again = false; this.poke(); }
    });
  }

  /** Due windows flushed, waits for approval past their time given up, then the firings that may start, started. */
  async tick(): Promise<void> {
    if (this.#store === undefined) return;
    try {
      const now = this.#clock.now();
      for (const window of await this.store.dueWindows(now)) await this.#chain(window.hook, () => this.#flush(window.hook, window.key));
      for (const row of await this.store.going()) {
        if (row.status === 'waiting' && row.until !== undefined && row.until <= now) await this.#handles.get(row.id)?.cancel('It waited for approval past its time.');
      }
      // old firings go at most hourly
      if (now - this.#prunedAt >= HOUR) { this.#prunedAt = now; await this.prune(); }
    } catch (error) {
      this.#ctx?.log.warn('hooks.tick.failed', { error: error instanceof Error ? error.message : String(error) });
    }
    this.poke();
  }

  /** Start what may start now, in order. */
  async dispatch(): Promise<void> {
    if (this.#store === undefined || this.#ctx === undefined) return;
    const store = this.#store;
    const blocked = new Set<string>();
    try {
      for (const row of await store.matched()) {
        const lane = `${row.hook}\u0000${row.key}`;
        if (blocked.has(lane) || this.#handles.has(row.id)) { blocked.add(lane); continue; }
        const fn = this.#fns.get(row.hook);
        if (fn === undefined) { await this.#settle(row.id, 'cancelled', 'Its hook was removed.'); continue; }
        const payload = payloadOf(fn);
        if (pausedNow(payload, this.#clock.now())) { await this.#settle(row.id, 'cancelled', 'Its hook was paused.'); continue; }
        const going = await store.going(row.hook);
        if (going.some((other) => other.key === row.key) || going.length >= (payload.limits.parallel ?? this.#limits.parallel)) { blocked.add(lane); continue; }
        const limit = await this.#limitProblem(fn, payload, row);
        if (limit !== undefined) {
          await this.#settle(row.id, limit.status, limit.why);
          if (limit.status === 'throttled') await this.#throttled(fn);
          continue;
        }
        const started = await this.#start(fn, payload, row);
        if (started === 'retry') return;
      }
    } catch (error) {
      this.#ctx.log.warn('hooks.dispatch.failed', { error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** Why a firing can't start under the limits now: its hook's rate, its person's day, or its hook's spend. */
  async #limitProblem(fn: HookFn, payload: HookPayload, row: FiringRow): Promise<{ status: 'throttled' | 'refused'; why: string } | undefined> {
    const store = this.store;
    const now = this.#clock.now();
    const perHour = Math.min(payload.limits.perHour ?? this.#limits.perHour, this.#limits.perHour);
    const perDay = Math.min(payload.limits.perDay ?? this.#limits.perDay, this.#limits.perDay);
    if (await store.startedSince(fn.fn, now - HOUR) >= perHour) return { status: 'throttled', why: `It fired ${String(perHour)} times in the last hour, its most.` };
    if (await store.startedSince(fn.fn, now - DAY) >= perDay) return { status: 'throttled', why: `It fired ${String(perDay)} times in the last day, its most.` };
    const perPersonDay = Math.min(this.#limits.perPersonDay, this.#hub?.firingsPerDay ?? this.#limits.perPersonDay);
    if (await store.ownerStartedSince(row.owner, now - DAY) >= perPersonDay) return { status: 'throttled', why: `Its owner's hooks fired ${String(perPersonDay)} times in the last day, the most one person's may.` };
    const spendCap = Math.min(payload.limits.spendPerDay ?? this.#limits.spendPerDay, this.#limits.spendPerDay);
    const { spent, going } = await store.spentSince(fn.fn, now - DAY);
    const each = this.#maxSpend(payload) ?? 0;
    if (spent + going * each + each > spendCap || spent >= spendCap) return { status: 'refused', why: `Its firings spent ${formatCost(spent)} in the last day; one more could pass its ${formatCost(spendCap)} a day.` };
    return undefined;
  }

  /** The most one firing may spend: its own, else the admin's for agents and chats. */
  #maxSpend(payload: HookPayload): number | undefined {
    if (payload.limits.maxSpend !== undefined) return Math.min(payload.limits.maxSpend, payload.limits.spendPerDay ?? Number.POSITIVE_INFINITY);
    return isModelTarget(payload.do.fn) ? this.#limits.agentMaxSpend : undefined;
  }

  /** Start one firing as its hook's owner. `retry` when the hub couldn't be reached (it stays matched). */
  async #start(fn: HookFn, payload: HookPayload, row: FiringRow): Promise<'started' | 'retry' | 'refused'> {
    const ctx = this.#ctx;
    if (ctx === undefined) return 'retry';
    const now = this.#clock.now();
    const last = row.events.at(-1);
    if (last === undefined) { await this.#settle(row.id, 'cancelled', 'It had no event.'); return 'refused'; }
    await this.store.updateFiring(row.id, (r) => ({ ...r, status: 'running', startedAt: now }));
    const maxSpend = this.#maxSpend(payload);
    try {
      const started = await ctx.runs.start(fn, {
        args: row.events.length > 1 ? { events: row.events.map((view) => view.id) } : { event: last.id },
        key: row.id, priority: 'background', cause: last.id,
        ...(maxSpend === undefined || maxSpend <= 0 ? {} : { maxSpend }),
      });
      await this.store.updateFiring(row.id, (r) => ({ ...r, run: r.run ?? started.run }));
      const ended = firingStatusOf(started.status);
      if (ended !== undefined && !this.#handles.has(row.id) && (await this.store.firing(row.id))?.status === 'running') {
        await this.#settle(row.id, ended, started.status === 'invalid-input' ? 'The hub refused the args it was started with, so it never ran.' : `Its run ended at once (${started.status}).`);
      }
      return 'started';
    } catch (error) {
      const refused = refusalOf(error);
      if (refused === undefined) {
        await this.store.updateFiring(row.id, (r) => ({ ...r, status: 'matched', startedAt: undefined }));
        ctx.log.warn('hooks.start.unreachable', { hook: fn.fn, firing: row.id, error: error instanceof Error ? error.message : String(error) });
        return 'retry';
      }
      await this.#settle(row.id, 'refused', `The hub refused to start it: ${refused}`);
      return 'refused';
    }
  }

  /** A throttled firing: past `HOOKS_BREAK_THROTTLED_HOURS` hours in a row at the cap, the hook pauses itself. */
  async #throttled(fn: HookFn): Promise<void> {
    const hour = hourOf(this.#clock.now());
    const state = await this.store.updateState(fn.fn, (s) => ({ ...s, throttled: [...new Set([...s.throttled, hour])].slice(-24) }));
    const need = this.#settings.HOOKS_BREAK_THROTTLED_HOURS;
    const now = this.#clock.now();
    const inARow = Array.from({ length: need }, (_, i) => hourOf(now - i * HOUR)).every((one) => state.throttled.includes(one));
    if (inARow) await this.#break(fn, `It hit its rate cap ${String(need)} hours in a row.`);
  }

  /** The breaker: the hook pauses itself, its owner is told, and it says so. */
  async #break(fn: HookFn, why: string): Promise<void> {
    const state = await this.store.state(fn.fn);
    if (state.broken !== undefined) return;
    await this.store.updateState(fn.fn, (s) => ({ ...s, broken: { at: this.#clock.now(), why } }));
    await this.#tellOwner(fn, { title: `${fn.title} paused itself`, body: `${why} Resume it when it is fixed.`, tone: 'failed' });
    await this.#emit('hook.paused', { hook: fn.fn, owner: fn.owner, why });
  }

  // ─── the kind's run ─────────────────────────────────────────────────────────

  /**
   * A run of a hook fn: the engine's firing (its row says which events), or a person's run by name on an event id
   * (a manual firing). The check, the args program over the event, the target as a child run (followed through a wait
   * for approval), and the firing recorded. Only its owner runs it: a hook runs as the person who made it.
   */
  async runFiring(payload: HookPayload, rawArgs: Json, ctx: HookRunCtx): Promise<RunOutcome> {
    const fn = ctx.run.fn;
    const known = this.#fns.get(fn);
    if (known !== undefined && ctx.run.user.id !== known.owner) {
      return ctx.fail('caller', `${fn} runs only as its owner, who made it. To have it react for you, make a hook of your own.`);
    }
    const args = HookRunArgs.parse(rawArgs);
    const store = this.store;
    const ids = args.events ?? (args.event === undefined ? [] : [args.event]);
    const first = ids[0];
    if (first === undefined) return ctx.fail('caller', `Run ${fn} with the event it reacts to: { "event": "evt_…" }.`);
    const now = this.#clock.now();
    let id = ids.length > 1 ? `${fn}:batch:${first}` : `${fn}:${first}`;
    let row = await store.firing(id) ?? await store.firing(`${fn}:debounce:${first}`);
    // the engine's firing of this run (it was just started); anything else is a run by name on the event
    if (row !== undefined && !(row.status === 'matched' || (row.status === 'running' && (row.run === undefined || row.run === ctx.run.id)))) row = undefined;
    if (row !== undefined) id = row.id;
    if (row === undefined) {
      // a run by name: the events read from the hub, as written
      const events: EventView[] = [];
      for (const one of ids) {
        const got = await ctx.call(QualifiedName.parse('hub/event_get'), { id: one, fence: false }, { key: `event:${one}` }).settled;
        if (got.status !== 'done') return ctx.fail('caller', `There is no event ${one} its owner may see.`);
        events.push(eventOf(got.result));
      }
      id = `${fn}:run:${ctx.run.id}`;
      row = await store.putFiring({ id, hook: QualifiedName.parse(fn), owner: ctx.run.user.id, version: known?.version ?? 1, key: events[0]?.subjectKey ?? first, status: 'running', events, chain: [], run: ctx.run.id, created: now, startedAt: now, manual: true, told: false });
    } else {
      row = await store.updateFiring(id, (r) => ({ ...r, status: 'running', run: ctx.run.id, startedAt: r.startedAt ?? now })) ?? row;
    }
    const firingId = id;
    const events = row.events;
    const event = events.at(-1);
    if (event === undefined) return ctx.fail('caller', 'The firing has no event.');
    const lookups = kindRunLookups(ctx);
    const finish = async (status: FiringStatus, summary: string, extra: Partial<FiringRow> = {}): Promise<void> => {
      await store.updateFiring(firingId, (r) => ({ ...r, ...extra, status, summary: line(summary), endedAt: this.#clock.now() }));
    };
    const untrusted = payload.on.untrusted ?? [];
    const fence = (view: EventView): EventView => untrusted.length === 0 || view.payload === undefined ? view : { ...view, payload: fenceRecordValue(view.payload, untrusted, { type: view.name, id: view.id }) as EventView['payload'] }; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- an object payload stays an object when fenced
    const state = await store.state(fn);
    const input = { event, events, hook: { fn: QualifiedName.parse(fn), owner: ctx.run.user.id, firings: state.ran }, previous: state.previous, fence };

    // the check: a read fn, run as a child, whose result decides
    const check = payload.on.check;
    if (check !== undefined) {
      try {
        const checkFn = await lookups.fn(check.fn);
        if (checkFn === undefined) throw new ProgramFailed(`${check.fn} is no longer a fn its owner can run.`);
        const checkArgs = await checkArgsProgram(check.args, payload.on.payload, checkFn.args).run({ event }, lookups, {}, ctx.signal);  
        const result = await ctx.call(check.fn, checkArgs, { key: 'check' }).settled;
        if (result.status !== 'done') {
          await finish('failed', `Its check ${check.fn} ${result.status === 'failed' ? `failed: ${result.error.message}` : 'was cancelled'}`);
          return ctx.fail('caller', `Its check ${check.fn} did not answer.`);
        }
        if (!passes(check.pass, result.result)) {
          await finish('checked-out', `Its check (${check.fn}) said no.`);
          return ctx.done(null);
        }
      } catch (error) {
        if (!(error instanceof ProgramFailed)) throw error;
        await finish('failed', error.message);
        return ctx.fail('caller', error.message);
      }
    }

    // the args, from the program over the event, checked again against the target as it is now
    let targetArgs: Json;
    try {
      const target = await lookups.fn(payload.do.fn);
      if (target === undefined) throw new ProgramFailed(`${payload.do.fn} is no longer a fn its owner can run.`);
      targetArgs = await argsProgram(payload.do.args, payload.on.payload, target).run(input, lookups, {}, ctx.signal);  
    } catch (error) {
      if (!(error instanceof ProgramFailed)) throw error;
      await finish('failed', error.message);
      return ctx.fail('caller', error.message);
    }
    await store.updateFiring(firingId, (r) => ({ ...r, args: targetArgs }));

    const call = ctx.call(payload.do.fn, targetArgs, { key: 'target' });
    let ended: string | undefined;
    this.#handles.set(firingId, { cancel: async (why) => { ended = why; await call.cancel(); } });
    let doneText: string | undefined;
    const unwatch = call.watch((update) => {
      if (update.type === 'cost') { void store.updateFiring(firingId, (r) => ({ ...r, cost: update.total })); return; }
      if (update.type !== 'status') return;
      if (update.status === 'done' && update.text !== undefined) doneText = update.text.one;
      if (update.status === 'awaiting-approval') void this.#awaiting(firingId);
      if (update.status === 'running') void store.updateFiring(firingId, (r) => (r.status === 'waiting' ? { ...r, status: 'running', until: undefined } : r));
    });
    const settled = await call.settled;
    unwatch();
    this.#handles.delete(firingId);
    switch (settled.status) {
      case 'done': {
        await finish('ran', doneText ?? `Ran ${payload.do.fn}.`);
        await store.updateState(fn, (s) => ({ ...s, ran: s.ran + 1, previous: { at: event.at, status: 'ran', result: settled.result } }));
        return ctx.done(settled.result);
      }
      case 'failed': {
        await finish('failed', `${payload.do.fn} failed: ${settled.error.message}`);
        await store.updateState(fn, (s) => ({ ...s, previous: { at: event.at, status: 'failed' } }));
        return ctx.fail(settled.error.class, settled.error.message, settled.error.code === undefined ? {} : { code: settled.error.code });
      }
      case 'cancelled': {
        await finish(ended === undefined ? 'cancelled' : 'refused', ended ?? 'It was cancelled.');
        return ctx.cancelled();
      }
    }
  }

  /** A firing's target waits for approval: refused at once when the admin says so, else it waits until the wait's end. */
  async #awaiting(id: string): Promise<void> {
    if (this.#limits.approvals === 'refuse') {
      await this.#handles.get(id)?.cancel('It needed approval, and hooks\' runs that need approval are refused here: a policy that allows it lets it run.');
      return;
    }
    await this.store.updateFiring(id, (r) => ({ ...r, status: 'waiting', until: this.#clock.now() + this.#limits.approvalWait }));
  }

  // ─── settling and telling ───────────────────────────────────────────────────

  /** A run settled (the hub's `run` event): its firing is recorded, told, counted for the breaker, and the next starts. */
  async settled(event: Extract<SystemEvent, { type: 'run' }>, ctx: HooksCtx): Promise<void> {
    if (event.update.type !== 'status' || this.#store === undefined) return;
    const status = firingStatusOf(event.update.status);
    if (status === undefined) return;
    const row = await this.#store.firingByRun(event.run);
    if (row === undefined) return;
    this.configure(ctx);
    if (row.status === 'running' || row.status === 'waiting') {
      // its run ended without this process recording it (a restart): what the hub says
      await this.store.updateFiring(row.id, (r) => ({ ...r, status, summary: line(event.update.type === 'status' ? event.update.text?.one ?? `It ${status}.` : `It ${status}.`), endedAt: this.#clock.now() }));
    }
    await this.#after(row.id, event.notified === true);
    this.poke();
  }

  /** A firing that ended without a run of this process: set, then recorded and told. */
  async #settle(id: string, status: FiringStatus, why: string): Promise<void> {
    await this.store.updateFiring(id, (r) => ({ ...r, status, summary: line(why), endedAt: this.#clock.now() }));
    await this.#after(id);
  }

  /** After a firing settled: its record, the breaker, its event, and telling its owner by the rules, once. */
  async #after(id: string, notifiedByRun = false): Promise<void> {
    const store = this.store;
    const row = await store.firing(id);
    if (row === undefined || row.told) return;
    const fn = this.#fns.get(row.hook);
    await this.#saveRecord(row);
    if (fn !== undefined) {
      if (row.status === 'failed') {
        const state = await store.updateState(fn.fn, (s) => ({ ...s, failures: s.failures + 1 }));
        if (state.failures >= this.#settings.HOOKS_BREAK_FAILURES) await this.#break(fn, `It failed ${String(state.failures)} times in a row.`);
      } else if (row.status === 'ran') {
        await store.updateState(fn.fn, (s) => ({ ...s, failures: 0 }));
      }
    }
    const cause = row.events.at(-1)?.id;
    if (row.status === 'ran' || row.status === 'failed' || row.status === 'cancelled' || row.status === 'checked-out') {
      await this.#emit('firing.finished', { firing: row.id, hook: row.hook, owner: row.owner, event: cause ?? '', status: row.status, ...(row.run === undefined ? {} : { run: row.run }), ...(row.cost === undefined ? {} : { cost: row.cost }) }, cause);
    } else if (row.status === 'throttled' || row.status === 'loop-stopped' || row.status === 'refused') {
      await this.#emit('firing.refused', { firing: row.id, hook: row.hook, owner: row.owner, event: cause ?? '', status: row.status, why: row.summary ?? row.status }, cause);
    }
    const notify = fn === undefined ? 'never' : payloadOf(fn).notify;
    const bad = row.status === 'failed' || row.status === 'refused' || row.status === 'loop-stopped';
    const tell = fn !== undefined && !notifiedByRun && !row.manual && (notify === 'always' ? row.status !== 'checked-out' && row.status !== 'throttled' : notify === 'failed' && bad);
    if (tell) {
      await this.#tellOwner(fn, {
        title: `${fn.title}: ${STATUS_WORDS[row.status]}`, body: row.summary ?? STATUS_WORDS[row.status], tone: bad ? 'failed' : row.status === 'ran' ? 'ok' : 'info',
        ...(row.run === undefined ? { link: { page: hooks.page.item, path: [splitName(fn.fn).local], query: { firing: row.id } } } : { link: { run: row.run } }),
      });
    }
    await store.updateFiring(id, (r) => ({ ...r, told: true }));
  }

  /** One notice to a hook's owner, keyed per hook (a newer one replaces an unread one). */
  async #tellOwner(fn: HookFn, notice: { title: string; body: string; tone: 'ok' | 'failed' | 'info'; link?: Parameters<HooksCtx['runs']['notify']>[1]['link'] }): Promise<void> {
    const ctx = this.#ctx;
    if (ctx === undefined) return;
    try {
      await ctx.runs.notify(fn, {
        title: line(notice.title).slice(0, 120), body: notice.body, tone: notice.tone,
        link: notice.link ?? { page: hooks.page.item, path: [splitName(fn.fn).local] },
        also: { label: 'Firings', link: { page: hooks.page.item, path: [splitName(fn.fn).local], query: { tab: 'firings' } } },
        key: `hook:${fn.fn}`,
      });  
    } catch (error) {
      ctx.log.warn('hooks.notify.failed', { hook: fn.fn, error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** One of the system's own events, caused by the event a firing reacted to (so its chain's depth goes on). */
  async #emit(name: 'hook.created' | 'hook.changed' | 'hook.removed' | 'hook.paused' | 'hook.resumed' | 'firing.finished' | 'firing.refused', payload: Record<string, unknown>, cause?: string): Promise<void> {
    const ctx = this.#ctx;
    if (ctx === undefined) return;
    try {
      await ctx.emit(name, payload as never, cause === undefined || !cause.startsWith('evt_') ? {} : { cause: cause }); // eslint-disable-line @typescript-eslint/consistent-type-assertions -- each name's payload as its declaration has it
    } catch (error) {
      ctx.log.warn('hooks.emit.failed', { event: name, error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** A firing's record, saved as the system naming its owner (a new one), or over the one it has. Skipped ones aren't kept. */
  async #saveRecord(row: FiringRow): Promise<void> {
    const ctx = this.#ctx;
    if (ctx === undefined || row.status === 'skipped' || row.status === 'batched') return;
    try {
      const saved = await ctx.data.save(hooks.types.Firing, recordOf(row), row.record === undefined ? { owner: row.owner } : { id: row.record });
      await this.store.updateFiring(row.id, (r) => ({ ...r, record: saved.id }));
    } catch (error) {
      ctx.log.warn('hooks.record.failed', { id: row.id, error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** Run a hook once on a real event, as a manual firing (`hooks/test` with `dryRun: false`): its run. */
  async manual(fn: HookFn, event: string): Promise<string> {
    const ctx = this.#ctx;
    if (ctx === undefined) throw new Error('The hook engine has not started.');
    const started = await ctx.runs.start(fn, { args: { event }, key: `${fn.fn}:test:${String(this.#clock.now())}`, priority: 'background', cause: event });  
    return started.run;
  }

  /** A person resumed a hook: its breaker resets, and it says so. */
  async resumed(fn: string, by: string): Promise<void> {
    const had = await this.store.state(fn);
    await this.store.updateState(fn, (s) => ({ ...s, broken: undefined, failures: 0, throttled: [] }));
    const known = this.#fns.get(fn);
    if (known !== undefined && had.broken !== undefined) await this.#emit('hook.resumed', { hook: fn, owner: known.owner, by });
  }

  /** Old firing records and rows pruned: past `keep.days` (failed and refused: `keep.failedDays`), skipped past `keep.skipped`. */
  async prune(): Promise<void> {
    const ctx = this.#ctx;
    if (ctx === undefined || this.#store === undefined) return;
    const now = this.#clock.now();
    const { days, failedDays, skipped } = this.#limits.keep;
    const old = await this.store.settledBefore(now - Math.min(days, failedDays) * DAY);
    const gone: string[] = [];
    for (const row of old) {
      const keepDays = row.status === 'failed' || row.status === 'refused' ? failedDays : days;
      if (row.created >= now - keepDays * DAY) continue;
      if (row.record !== undefined) {
        try { await ctx.data.remove(hooks.types.Firing, row.record); } catch { /* the record may be gone already */ }
      }
      gone.push(row.id);
    }
    for (const fn of this.#fns.values()) for (const row of await this.store.skippedPast(fn.fn, skipped)) gone.push(row.id);
    await this.store.removeFirings(gone);
  }

  /** Run work for one hook after the work already chained for it. */
  #chain(key: string, work: () => Promise<void>): Promise<void> {
    const before = this.#chains.get(key) ?? Promise.resolve();
    const next = before.then(work, work);
    const kept = next.catch(() => undefined);
    this.#chains.set(key, kept);
    void kept.then(() => { if (this.#chains.get(key) === kept) this.#chains.delete(key); });
    return next;
  }

  /** Wait for the work chained so far (tests). */
  async idle(): Promise<void> {
    await Promise.all([...this.#chains.values()]);
    while (this.#dispatching !== undefined) await this.#dispatching;
  }

  /** The firings still going in this process. */
  get running(): number {
    return this.#handles.size;
  }
}

/** Each status in a few words, for notices. */
export const STATUS_WORDS: Readonly<Record<FiringStatus, string>> = {
  matched: 'waiting to run', running: 'running', waiting: 'waiting for approval', ran: 'ran', failed: 'failed', cancelled: 'cancelled',
  skipped: 'skipped', 'checked-out': 'checked and not needed', throttled: 'over its limit', 'loop-stopped': 'stopped a loop', refused: 'did not run', batched: 'gathered',
};

/** Whether the target hands text to a model: an agent, a chat, a subagent (their firings get a spend cap by default). */
export function isModelTarget(fn: string): boolean {
  return /^(hub\/(chat_send|subagent|agent|chat)|claude\/send|tasks\/worker)$/.test(fn) || /(^|\/)(agent|ask)[a-z_]*$/.test(fn);
}

/** Whether a check's result passes. */
export function passes(pass: 'truthy' | 'rows' | 'empty', result: Json): boolean {
  const rows = Array.isArray(result) ? result.length : typeof result === 'object' && result !== null && Array.isArray((result as { rows?: unknown }).rows) ? ((result as { rows: unknown[] }).rows).length : undefined; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- a table's rows read by name
  if (pass === 'rows') return (rows ?? 0) > 0;
  if (pass === 'empty') return (rows ?? 0) === 0;
  return result !== null && result !== false && result !== 0 && result !== '' && !(Array.isArray(result) && result.length === 0);
}

/** A JSON value as text: text as it is, numbers and bools as they read, anything else as its JSON. */
function textOf(value: Json | undefined): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return value === undefined || value === null ? '' : JSON.stringify(value);
}

/** An event as `hub/event_get` gave it, as the engine keeps it. */
export function eventOf(result: Json): EventView {
  const value = (typeof result === 'object' && result !== null && !Array.isArray(result) ? result : {}) as Record<string, Json>; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the fn's result object
  const text = (key: string): string | undefined => typeof value[key] === 'string' ? value[key] : undefined;
  return {
    id: (text('id') ?? ''), seq: 1, name: QualifiedName.parse(text('name')), system: (text('system') ?? '') as EventView['system'], // eslint-disable-line @typescript-eslint/consistent-type-assertions -- ids as the hub gave them
    at: typeof value['at'] === 'number' ? value['at'] : Date.parse(textOf(value['at'])) || 0, title: text('title') ?? '',
    depth: typeof value['depth'] === 'number' ? value['depth'] : 0, sensitivity: 'normal',
    ...(typeof value['payload'] === 'object' && value['payload'] !== null && !Array.isArray(value['payload']) ? { payload: value['payload'] } : {}),
    ...(text('run') === undefined ? {} : { run: text('run') }),  
    ...(text('actor') === undefined ? {} : { actor: text('actor') }),  
    ...(typeof value['subject'] === 'object' && value['subject'] !== null && !Array.isArray(value['subject']) ? { subject: { kind: textOf(value['subject']['kind']), id: textOf(value['subject']['id']) }, subjectKey: `${textOf(value['subject']['kind'])}:${textOf(value['subject']['id'])}` } : {}),
  };
}

export { GOING };
