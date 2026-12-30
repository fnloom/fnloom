/**
 * The system side of the link: every `systemLinkSpec` endpoint the hub calls, typed by the spec. Each handler checks
 * what it receives against the contract's gin types, runs the implementation with the context it is owed, and
 * encodes what it returns. Connection, handshake and lifecycle live in the host; this class only answers the hub.
 */
import { implement, reject, server, type Server } from '@ayepi/core';
import {
  ArgsCheckAnswer, ClaimsAnswer, CONNECTION_NEEDED, ConnectionNeeded, CostEstimate, EXPORT_NOT_READY, isConnectionNeeded, SOURCE_INLINE_MAX, type SourceReadAnswer, type SourceWatchRequest, FlagsAnswer, systemLinkSpec, type ArgsCheckRequest, type ClaimsRequest, type KindEstimateAnswer, type KindEstimateRequest, type MentionRequestId,
  type ActorId, type ConfigValue, type DeliveryId, type HookBlock, type Json, type KindDescription, type MentionHover,
  type MentionOption as WireMentionOption, type ResourceRead, type ResourceUri, type RunId, type RunInfo, type Section, type SessionId,
  type InstanceConnect, type StopReason, type SystemEvent, type SystemLinkSpec, type TimeInfo, type UndoOutcome, type UserInfo, type ValidateAnswer, type ValidateRequest, type PreviewAnswer, type PreviewRequest,
} from '@fnloom/core';
import type { ActionCtx, AskerCtx, CallOptions, SystemCtx, UndoCtx } from '../ctx.ts';
import type { Handlers } from '../fn.ts';
import { CallSet, CHECK_KEY_PREFIX } from './calls.ts';
import { hookBlock, type KindCheckCtx, type MentionCtx } from '../declare.ts';
import { g, wireType, type GinType } from '../gin.ts';
import type { ConfigOf, ContractShape } from '../system.ts';
import type { ProvidedRead } from '../resources.ts';
import type { LocalContent } from './content.ts';
import type { StoreMover } from './store/move.ts';
import { NO_EVENTS } from './events.ts';
import type { StartGate } from './start-gate.ts';
import { HubLlm } from './llm.ts';
import type { ScopedLog } from './log.ts';
import { ProviderServer } from './providers.ts';
import { HubData } from './data.ts';
import { HubResources } from './resources.ts';
import { HubTypes } from './types.ts';
import { runReporting, servicesFor, type RunEnvironment, type Track } from './run.ts';
import type { RunRegistry } from './runs.ts';
import { adminNotices, fleets, fnSearch, hubMcpGrants, instanceConnects, proposals, resultUpdates } from './asks.ts';
import { hubReach, ownerRuns } from './owner-runs.ts';
import { LinkState, stateRecordType } from './state.ts';
import type { SystemTable } from './table.ts';
import type { SourceFile, SourceImpl, SourceWatchCtx } from '../sources.ts';
import { decode, decodeOrThrow, encodeOrThrow, messageOf, thrownError, withTimeout } from './wire.ts';

/** The system's config: every version the hub sent that is still kept, so a run keeps the value it started with. */
export class ConfigStore<Cfg> {
  readonly #type: GinType<Cfg>;
  readonly #keep: number;
  readonly #versions = new Map<number, { value: Cfg }>();
  #current: { version: number; value: Cfg } | undefined;

  constructor(type: GinType<Cfg>, keep: number) {
    this.#type = type;
    this.#keep = keep;
    // a contract whose config type accepts `{}` (one that declares no config) is usable before the hub sends any
    const empty = decode(type, {}, 'The config');
    if (empty.ok) { this.#set(0, empty.value); }
  }

  /** The current value, if a valid one is set. */
  get current(): { version: number; value: Cfg } | undefined { return this.#current; }

  /** The value of a version still kept. */
  at(version: number): { value: Cfg } | undefined {
    return this.#versions.get(version);
  }

  /** Take a value from the hub; returns the previous current one. Throws if it doesn't fit the config type. */
  apply(config: ConfigValue): { previous: { version: number; value: Cfg } | undefined } {
    const previous = this.#current;
    this.#set(config.version, decodeOrThrow(this.#type, config.value, 'The config'));
    return { previous };
  }

  /** A previous value the hub sent along, checked; `undefined` when it doesn't fit (the type changed). */
  check(value: Json): Cfg | undefined {
    const checked = decode(this.#type, value, 'The previous config');
    return checked.ok ? checked.value : undefined;
  }

  #set(version: number, value: Cfg): void {
    this.#versions.set(version, { value });
    this.#current = { version, value };
    for (const kept of this.#versions.keys()) {
      if (this.#versions.size <= this.#keep) { break; }
      if (kept !== version) { this.#versions.delete(kept); }
    }
  }
}

/** What the runtime asks of the host for the endpoints that change the process. */
export interface HostControls {
  /** The pairing was approved: say hello again. */
  paired(): void;
  restart(reason: string): void;
  stop(reason: StopReason, timeout: number): Promise<void>;
  /** The hub changed the config (it is already applied). */
  configured(previous: unknown): Promise<void>;
  /** Keep how people connect to this instance, and tell the hub now (when connected) and on every reconnect. */
  instanceConnect(connect: InstanceConnect): Promise<void>;
}

/** Everything the system side needs. */
export interface RuntimeParts<C extends ContractShape> {
  readonly table: SystemTable;
  readonly runs: RunRegistry;
  readonly env: RunEnvironment;
  readonly config: ConfigStore<ConfigOf<C>>;
  readonly content: LocalContent;
  readonly host: HostControls;
  /** Aborts when the system stops. */
  readonly signal: AbortSignal;
  /** Longest resource text sent inline. */
  readonly inlineText: number;
  /**
   * A preview answer as the hub takes it (`previewForHub`: an install card's contract left out for a hub that would hash
   * it differently). Not given: as it is.
   */
  readonly forHub?: (answer: PreviewAnswer) => PreviewAnswer;
  /**
   * For a system with a store: resolves once the store is open and migrated, and refuses (`STORE_NOT_READY`) when it
   * failed or the wait runs out. Every call that runs the system's code waits on it first.
   */
  readonly storeReady?: (signal?: AbortSignal) => Promise<void>;
  /**
   * For a system with a `started` lifecycle: holds the same calls (after the store) until `started` has finished, and
   * refuses them when it failed or the wait runs out (`start-gate.ts`).
   */
  readonly startGate?: StartGate;
  /** For a system with a store: what moves it (`store/move.ts`); the store endpoints are refused without one. */
  readonly storeMover?: StoreMover;
  /** For a system with a store: fold a local store's write-ahead log into its file before the data folder is copied. */
  readonly storeCheckpoint?: () => Promise<void>;
}

/** A `{{name}}` placeholder in static context content. */
const ARG_PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

/** The person a request is for, as the hub sends it. */
export interface AskerWire {
  session?: SessionId | undefined;
  actor: ActorId;
  user: UserInfo;
  time: TimeInfo;
}

/** Answers the hub's calls on the system link. */
export class SystemRuntime<C extends ContractShape> {
  readonly #parts: RuntimeParts<C>;
  readonly #log: ScopedLog;
  readonly #watches = new Map<string, () => void>();
  readonly #providers: ProviderServer;

  constructor(parts: RuntimeParts<C>) {
    this.#parts = parts;
    this.#log = parts.env.log;
    this.#providers = new ProviderServer({
      defs: parts.table.contract.defs.providers,
      impls: parts.table.impl.providers ?? {},
      ctx: () => this.systemCtx(),
      configVersion: () => parts.config.current?.version,
      ...(parts.table.runtimeProvider === undefined ? {} : {
        runtime: { local: parts.table.runtimeProvider, instance: () => parts.env.place.instance, models: () => parts.table.runtimeModels() },
      }),
    });
  }

  /** The system's context for hooks, mentions, actions, context, events and lifecycle events. */
  systemCtx(signal: AbortSignal = this.#parts.signal): SystemCtx<ConfigOf<C>> {
    const current = this.#parts.config.current;
    if (current === undefined) { throw reject(409, 'NEEDS_CONFIG', `${this.#parts.env.system} has no valid config yet.`); }
    return this.#ctxWith(current.value, signal);
  }

  /** The system's context with a given config (a config action's, before there is one: `undefined`). */
  #ctxWith<V>(config: V, signal: AbortSignal): Omit<SystemCtx<ConfigOf<C>>, 'config'> & { readonly config: V } {
    const env = this.#parts.env;
    const llm = new HubLlm({ hub: env.hub, content: env.content }, signal);
    return {
      ...env.place,
      system: env.system,
      config,
      llm,
      ai: () => llm.listed(),
      resources: new HubResources(env.hub, env.content, { signal }),
      types: new HubTypes(env.hub, signal),
      data: new HubData(env.hub, { signal }),
      store: env.store?.(),
      log: this.#log,
      signal,
      ...proposals({ system: env.system, hub: env.hub, signal }),
      ...fleets(env.hub, signal),
      ...fnSearch(env.hub, undefined, signal),
      ...adminNotices(env.hub, signal),
      ...hubMcpGrants(env.hub, signal),
      ...resultUpdates(env.hub, signal),
      ...instanceConnects((connect) => this.#parts.host.instanceConnect(connect)),
      runs: ownerRuns({ system: env.system, hub: env.hub, signal }, this.#log),
      ...hubReach({ system: env.system, hub: env.hub, signal }),
      ...(env.events?.emitter(undefined, signal) ?? NO_EVENTS),
    };
  }

  /** The `systemLinkSpec` server the link serves back to the hub. */
  server(): Server<SystemLinkSpec> {
    const { table, runs, host } = this.#parts;
    const impl = table.impl;
    // every call that runs the system's own code waits for its store, then for its `started` lifecycle to finish
    // (`held`); the checks and model calls the hub may make on the way to answering one of the system's own calls
    // (`answering`) go ahead while one is in flight, so a `started` that calls the hub never waits on itself. Control,
    // content, resources, config and the lifecycle endpoints are never held.
    const gate = this.#parts.startGate;
    const held = async (signal?: AbortSignal): Promise<void> => {
      await this.#parts.storeReady?.(signal);
      await gate?.wait(false, signal);
    };
    const answering = async (signal?: AbortSignal): Promise<void> => {
      await this.#parts.storeReady?.(signal);
      await gate?.wait(true, signal);
    };
    // a provider's model calls never waited for the store, so they wait only for the start
    const providing = async (signal?: AbortSignal): Promise<void> => { await gate?.wait(true, signal); };
    const providers = this.#providers;
    // a call from a newer hub with a top-level key this SDK doesn't know loses the key instead of being refused (link
    // protocol 2, `unknownKeys: 'strip'`); its schemas strip unknown keys deeper in
    return server(systemLinkSpec, [implement(systemLinkSpec).handlers({
      paired: () => { host.paired(); },
      run: async ({ data }) => { await held(); return runs.run(data); },
      control: ({ data }) => runs.control(data.run, data.action),
      undo: async ({ data, signal }) => { await held(signal); return this.#undo(data); },
      handler: ({ data }) => runs.answer(data.run, data.key, data.handler, data.args),
      child: ({ data }) => { runs.child(data.parent, data.key, data.run, data.update); },
      deadline: ({ data }) => { runs.deadline(data.run, data.at); },
      check: async ({ data, signal }) => { await answering(signal); return this.#check(data.kind, data.payload); },
      context: async ({ data, signal }) => { await held(signal); return { text: await this.contextText(data.name, data.args, data, signal) }; },
      roots: () => this.#resources().roots(),
      list: ({ data }) => this.#resources().list(data.uri, data.cursor),
      stat: async ({ data }) => {
        const stat = await this.#resources().stat(data.uri);
        return stat === undefined ? {} : { stat };
      },
      read: async ({ data }) => this.#inline(await this.#resources().read(data.uri, data.want)),
      sections: ({ data, signal }) => this.#sections(data.sectioner, data.uri, signal),
      watch: ({ data }) => { this.#watch(data.uris, data.on); },
      content: ({ data }) => {
        const chunk = this.#parts.content.chunk(data.ref, data.offset, data.length);
        if (chunk === undefined) { throw reject(404, 'NOT_FOUND', `Content ${data.ref.hash} is not held here.`); }
        return { chunk };
      },
      hook: async ({ data, signal }) => {
        await held(signal);
        const hook = impl.hooks?.[data.hook];
        if (hook === undefined) { throw reject(404, 'NOT_FOUND', `No hook ${data.hook}.`); }
        const blocks: HookBlock[] = (await hook(data.message, this.systemCtx(signal))).map(hookBlock);
        return blocks;
      },
      mentions: async ({ data, signal }) => {
        await held(signal);
        const { provider, def } = this.#mention(data.provider);
        const options = await provider.search(data.query, this.#mentionCtx(data, signal));
        return options.map((option): WireMentionOption => ({
          label: option.label,
          ...(option.hint === undefined ? {} : { hint: option.hint }),
          ...(option.icon === undefined ? {} : { icon: option.icon }),
          target: encodeOrThrow(def.target, option.target, `A ${data.provider} mention target`),
        }));
      },
      mentionHover: async ({ data, signal }) => {
        await held(signal);
        const { provider, def } = this.#mention(data.provider);
        const hover = await provider.hover(decodeOrThrow(def.target, data.target, 'The mention target'), this.#mentionCtx(data, signal));
        if (hover === undefined) { return {}; }
        const { value, ...rest } = hover;
        const wire: MentionHover = { ...rest, ...(value === undefined || def.of === undefined ? {} : { value: encodeOrThrow(def.of, value, `The ${def.of.name} value`) }) };
        return { hover: wire };
      },
      mentionText: async ({ data, signal }) => {
        await held(signal);
        const { provider, def } = this.#mention(data.provider);
        return { text: await provider.llm(decodeOrThrow(def.target, data.target, 'The mention target'), this.#mentionCtx(data, signal)) };
      },
      event: async ({ data }) => { await held(); await this.#event(data); },
      recordChanged: async ({ data }) => { await held(); await this.#parts.table.impl.onRecordChanged?.(data, this.systemCtx()); },
      // hub events it listens to: a failure (a handler that throws) has the hub send the batch again
      hubEvents: async ({ data }) => { await held(); await this.#parts.env.events?.deliver(data, this.systemCtx()); },
      eventsOn: ({ data }) => { this.#parts.env.events?.setOn(data.on); },
      // a query source: the hub's queries over its queryable types, checked and run here (`QueryImpl`)
      queryValidate: async ({ data, signal }) => {
        await held(signal);
        const query = this.#parts.table.impl.query;
        return { problems: query === undefined ? ['This system runs no queries.'] : await query.validate(data, this.systemCtx()) };
      },
      queryRun: async ({ data, signal }) => {
        await held(signal);
        const query = this.#parts.table.impl.query;
        if (query === undefined) { throw new Error('This system runs no queries.'); }
        return query.run(data, this.systemCtx());
      },
      action: async ({ data, signal }) => { await held(signal); return this.#action(data, signal); },
      // a config page's check: never held for the start (it is how an admin gets to a config that starts it)
      configAction: async ({ data, signal }) => { await this.#parts.storeReady?.(signal); return this.#configAction(data, signal); },
      form: ({ data }) => { runs.form(data.run, data.value); },
      restart: ({ data }) => { host.restart(data.reason); },
      stop: ({ data }) => host.stop(data.reason, data.timeout),
      configure: async ({ data }) => {
        const { previous } = this.#parts.config.apply(data);
        const before = data.previous === undefined ? previous?.value : this.#parts.config.check(data.previous) ?? previous?.value;
        await host.configured(before);
      },
      export: ({ data }) => this.#export(data.timeout),
      validate: async ({ data, signal }) => { await answering(signal); return this.#validate(data, signal); },
      preview: async ({ data, signal }) => { await answering(signal); return this.#preview(data, signal); },
      estimate: async ({ data, signal }) => { await answering(signal); return this.#estimate(data, signal); },
      flags: async ({ data, signal }) => { await answering(signal); return this.#flags(data, signal); },
      claims: async ({ data, signal }) => { await answering(signal); return this.#claims(data, signal); },
      checkArgs: async ({ data, signal }) => { await answering(signal); return this.#checkArgs(data, signal); },
      providerChat: async function* ({ data, signal }) { await providing(signal); yield* providers.chat(data, signal); },
      providerEmbed: async ({ data, signal }) => { await providing(signal); return providers.embed(data, signal); },
      providerDecide: async ({ data, signal }) => { await providing(signal); return providers.decide(data, signal); },
      providerModels: async ({ data, signal }) => { await providing(signal); return providers.models(data); },
      connectStart: async ({ data, signal }) => { await held(signal); return this.#connect().start(data, this.systemCtx(signal)); },
      connectFinish: async ({ data, signal }) => { await held(signal); return this.#connect().finish(data, this.systemCtx(signal)); },
      disconnect: ({ data, signal }) => this.#connect().disconnect(data, this.systemCtx(signal)),
      connectAccount: async ({ data, signal }) => {
        await held(signal);
        const connect = this.#parts.table.impl.connect;
        // a system with no account hook names the account by nothing more than its provider's word
        return connect?.account === undefined ? { label: data.token.account ?? data.token.provider } : connect.account(data, this.systemCtx(signal));
      },
      sourceList: async ({ data, signal }) => { await held(signal); return sourceCall(() => this.#source(data.kind).list(data, this.systemCtx(signal))); },
      sourceRead: async ({ data, signal }) => { await held(signal); return sourceCall(async () => this.#sourceBytes(await this.#source(data.kind).read(data, this.systemCtx(signal)))); },
      sourceChoices: async ({ data, signal }) => {
        await held(signal);
        const source = this.#source(data.kind);
        if (source.choices === undefined) { throw reject(404, 'NOT_FOUND', `${data.kind} offers no choices.`); }
        return sourceCall(async () => ({ options: await source.choices?.(data, this.systemCtx(signal)) ?? [] }));
      },
      sourceWatch: async ({ data, signal }) => { await held(signal); await sourceCall(() => this.#sourceWatch(data)); },
      storeProbe: async ({ data }) => ({ problems: await this.#mover().probe(data.to) }),
      storeMove: ({ data }) => this.#mover().copy(data.move, data.from, data.to),
      storeMoveEnd: async ({ data }) => ({ backups: await this.#mover().end(data.move, data.outcome, data.from, data.to) }),
      storeDiscard: ({ data }) => this.#mover().discard(data),
    })], { unknownKeys: 'strip' });
  }

  /** The store's mover, or the refusal a system without a store gives. */
  #mover(): StoreMover {
    const mover = this.#parts.storeMover;
    if (mover === undefined) { throw reject(404, 'NO_STORE', `${this.#parts.env.system} declares no store.`); }
    return mover;
  }

  /** Stop every resource watch. */
  unwatchAll(): void {
    for (const stop of this.#watches.values()) { stop(); }
    this.#watches.clear();
  }

  /** Send to the hub without waiting; failures are logged. */
  #background(log: ScopedLog): Track {
    const hub = this.#parts.env.hub;
    const signal = this.#parts.signal;
    return (send) => { hub.ready(signal).then(send).catch((error: unknown) => { log.warn('report.failed', { error: messageOf(error) }); }); };
  }

  // ─── Endpoints ──────────────────────────────────────────────────────────────

  /**
   * Get ready for the hub to copy the data folder: `lifecycle.exporting` within the timeout, then a store with the
   * system's write-ahead log folded into `store.db`, then where the folder is. A failure or a timeout refuses the export
   * (`EXPORT_NOT_READY`), since a copy made meanwhile might not be whole.
   */
  async #export(timeout: number): Promise<{ data: string }> {
    const env = this.#parts.env;
    const lifecycle = this.#parts.table.impl.lifecycle;
    if (lifecycle?.exporting !== undefined) {
      let finished: boolean;
      try {
        finished = await withTimeout(lifecycle.exporting({ ...this.systemCtx(), timeout }), timeout);
      } catch (error) {
        env.log.error('system.exporting-failed', {}, error);
        throw reject(500, EXPORT_NOT_READY, `${env.system} could not get its data ready: ${messageOf(error)}`);
      }
      if (!finished) {
        env.log.warn('system.exporting-slow', { timeout });
        throw reject(500, EXPORT_NOT_READY, `${env.system} did not get its data ready within ${timeout} ms.`);
      }
    }
    try {
      await this.#parts.storeCheckpoint?.();
    } catch (error) {
      env.log.error('store.checkpoint-failed', {}, error);
      throw reject(500, EXPORT_NOT_READY, `${env.system} could not get its store ready to copy: ${messageOf(error)}`);
    }
    return { data: env.place.dataDir };
  }

  async #undo(data: { run: RunInfo; fn: string; kind: string; fnPayload?: Json | undefined; payload: Json }): Promise<UndoOutcome> {
    const { table, env } = this.#parts;
    const ctx = this.#undoCtx(data.run);
    try {
      const target = table.target(data.fn, data.kind);
      if (typeof target === 'string') { return { status: 'failed', error: thrownError(new Error(target)) }; }
      switch (target.kind) {
        case 'native':
        case 'method': {
          const type = target.def.undo;
          if (target.impl.undo === undefined || type === undefined) { return { status: 'gone' }; }
          return await target.impl.undo(decodeOrThrow(type, data.payload, 'The undo payload'), ctx);
        }
        case 'kind': {
          if (target.impl.undo === undefined) { return { status: 'gone' }; }
          return await target.impl.undo(decodeOrThrow(target.def.payload, data.fnPayload, 'The fn payload'), data.payload, ctx);
        }
      }
    } catch (error) {
      env.log.warn('undo.failed', { fn: data.fn, error: messageOf(error) });
      return { status: 'failed', error: thrownError(error) };
    }
  }

  /**
   * What a run waiting for approval would do: the fn's (or its kind's) `preview`. A fn with no preview to give
   * refuses, since the hub only asks for fns that declared one.
   */
  /** A kind's cost hook: no estimate (the hub goes by history) when the kind has none. */
  async #estimate(data: KindEstimateRequest, signal: AbortSignal): Promise<KindEstimateAnswer> {
    const target = this.#parts.table.target('', data.kind);
    if (typeof target === 'string') { throw reject(404, 'NOT_FOUND', target); }
    if (target.kind !== 'kind' || target.impl.estimate === undefined) { return {}; }
    const estimate = await target.impl.estimate(decodeOrThrow(target.def.payload, data.payload, 'The payload'), {
      ...(data.args === undefined ? {} : { args: data.args }),
      ...(data.history === undefined ? {} : { history: data.history }),
    }, this.systemCtx(signal));
    return estimate === undefined ? {} : { estimate: CostEstimate.parse(estimate) };
  }

  async #preview(data: PreviewRequest, signal: AbortSignal): Promise<PreviewAnswer> {
    const answer = await this.#previewOf(data, signal);
    return this.#parts.forHub?.(answer) ?? answer;
  }

  /** A preview answer as the fn or kind gives it. */
  async #previewOf(data: PreviewRequest, signal: AbortSignal): Promise<PreviewAnswer> {
    const target = this.#parts.table.target(data.fn, data.kind ?? 'native');
    if (typeof target === 'string') { throw reject(404, 'NOT_FOUND', target); }
    const ctx = { ...this.systemCtx(signal), run: data.run, user: data.user, inChat: data.inChat === true, ...(data.connection === undefined ? {} : { connection: data.connection }) };
    switch (target.kind) {
      case 'native': {
        if (target.impl.preview === undefined) { return { refused: `${data.fn} has no preview.` }; }
        return await target.impl.preview(decodeOrThrow(target.def.args, data.args, 'The args'), ctx);
      }
      case 'kind': {
        if (target.impl.preview === undefined) { return { refused: `Fns of kind ${target.kindName} have no preview.` }; }
        return await target.impl.preview(decodeOrThrow(target.def.payload, data.payload, 'The payload'), data.args, ctx);
      }
      case 'method':
        return { refused: `Method ${data.fn} has no preview.` };
    }
  }

  /**
   * Which sensitive files a run would touch: the fn's `flags(args, ctx)`, each flag checked against core's schema. A fn
   * without the hook (it declared no `flags`, so the hub doesn't ask) touches none.
   */
  async #flags(data: PreviewRequest, signal: AbortSignal): Promise<FlagsAnswer> {
    const target = this.#parts.table.target(data.fn, data.kind ?? 'native');
    if (typeof target === 'string') { throw reject(404, 'NOT_FOUND', target); }
    if (target.kind !== 'native' || target.impl.flags === undefined) { return { flags: [] }; }
    const ctx = { ...this.systemCtx(signal), run: data.run, user: data.user, inChat: data.inChat === true };
    const flags = await target.impl.flags(decodeOrThrow(target.def.args, data.args, 'The args'), ctx);
    return FlagsAnswer.parse({ flags });
  }

  /**
   * What an agent's call would operate on: the fn's `claims(args, ctx)`, before the call is a run. A fn without the hook
   * (it declared no `dynamicClaims`, so the hub doesn't ask) claims nothing beyond its templates.
   */
  async #claims(data: ClaimsRequest, signal: AbortSignal): Promise<ClaimsAnswer> {
    const target = this.#parts.table.target(data.fn, 'native');
    if (typeof target === 'string') { throw reject(404, 'NOT_FOUND', target); }
    if (target.kind !== 'native' || target.impl.claims === undefined) { return { claims: [] }; }
    const ctx = { ...this.systemCtx(signal), user: data.user, caller: data.caller, session: data.session };
    const claims = await target.impl.claims(decodeOrThrow(target.def.args, data.args, 'The args'), ctx);
    return ClaimsAnswer.parse({ claims: [...claims] });
  }

  /**
   * A fn's args check before the policies (`fn({ check })`): its `check(args, ctx)`, with callers for only the deps the
   * check declares, whose calls are the queued run's children under keys of their own (`check:`), so they never
   * collide with the run's own calls. Aborts at the hub's deadline. A fn without a check finds nothing.
   */
  async #checkArgs(data: ArgsCheckRequest, signal: AbortSignal): Promise<ArgsCheckAnswer> {
    const target = this.#parts.table.target(data.fn, 'native');
    if (typeof target === 'string') { throw reject(404, 'NOT_FOUND', target); }
    if (target.kind !== 'native' || target.impl.check === undefined || target.def.check === undefined) { return { problems: [] }; }
    const env = this.#parts.env;
    const stop = AbortSignal.any([signal, AbortSignal.timeout(Math.max(0, data.deadline - Date.now()))]);
    const ctx = this.systemCtx(stop);
    const log = env.log.with({ run: data.run, fn: data.fn, check: true });
    const calls = new CallSet({ hub: env.hub, parent: data.run, resume: undefined, signal: stop, log, keyPrefix: CHECK_KEY_PREFIX });
    const deps = target.def.deps;
    const fns = Object.fromEntries(target.def.check.calls.flatMap((local) => {
      const dep = deps[local];
      return dep === undefined ? [] : [[local, (args: unknown, options?: CallOptions<Handlers>) => calls.call(dep, local, args, options)] as const];
    }));
    const problems = await target.impl.check(decodeOrThrow(target.def.args, data.args, 'The args'), {
      system: ctx.system, config: ctx.config, types: ctx.types, log, signal: ctx.signal, run: data.run, user: data.user, deadline: data.deadline, fns,
    });
    return ArgsCheckAnswer.parse({ problems: [...problems] });
  }

  /**
   * Run a fn's validation hook: its args (and for output, its result) checked against its types, its declared session
   * state as it is now, and the system context with the run. A fn without the hook asked for passes.
   */
  async #validate(data: ValidateRequest, signal: AbortSignal): Promise<ValidateAnswer> {
    const { table, env } = this.#parts;
    // a contract fn of any kind (an agent's answer is checked here too); a method or a native fn through its target
    const declared = table.fnDef(data.fn);
    const target = declared !== undefined && declared.kind !== 'native' ? { kind: 'declared' as const, def: declared } : table.target(data.fn, 'native');
    if (typeof target === 'string') { throw reject(404, 'NOT_FOUND', target); }
    if (target.kind === 'kind') { return { ok: true }; }
    const { def } = target;
    const hooks = def.validate;
    if (hooks === undefined) { return { ok: true }; }
    const argsType = target.kind === 'method' ? target.argsType : def.args;
    const args = decodeOrThrow(argsType, data.args, 'The args');
    const stateType = stateRecordType(def.state);
    const state = stateType === undefined ? {} : await new LinkState(env.hub, { run: data.run.id }, stateType, { retries: env.stateRetries, signal }).get();
    const ctx = { ...this.systemCtx(signal), run: data.run, attempt: data.phase === 'output' ? data.attempt : 1 };
    if (data.phase === 'input') { return await hooks.input?.(ctx, args, state) ?? { ok: true }; }
    const result = decodeOrThrow(def.returns, data.result, 'The result');
    return await hooks.output?.(ctx, args, result, state) ?? { ok: true };
  }

  #undoCtx(run: RunInfo): UndoCtx {
    const env = this.#parts.env;
    const signal = this.#parts.signal;
    const log = env.log.with({ run: run.id, fn: run.fn, undo: true });
    const services = servicesFor(env, run.id, signal, log, this.#background(log));
    return { ...services, config: this.#parts.config.current?.value, run, signal, store: env.store?.() };
  }

  async #check(kind: string, payload: Json): Promise<{ problems: string[]; description?: KindDescription }> {
    const def = this.#parts.table.contract.defs.kinds[kind];
    const impl = this.#parts.table.impl.kinds?.[kind];
    if (def === undefined || impl === undefined) { throw reject(404, 'NOT_FOUND', `No kind ${kind}.`); }
    const checked = decode(def.payload, payload, 'The payload');
    if (!checked.ok) { return { problems: [checked.error.message] }; }
    const ctx = this.#kindCheckCtx();
    const problems = await impl.check(checked.value, ctx);
    return problems.length > 0 ? { problems } : { problems, description: await impl.describe(checked.value, ctx) };
  }

  /** What a kind can look up while checking: named types known in this process, its own fns, and others' from the hub. */
  #kindCheckCtx(): KindCheckCtx {
    const table = this.#parts.table;
    const hub = this.#parts.env.hub;
    return {
      type: (name) => {
        const type = g.lookup(name);
        return Promise.resolve(type === undefined ? undefined : wireType(type));
      },
      fn: async (name) => {
        const system = `${table.contract.name}/`;
        if (!name.startsWith(system)) {
          // never wait for the welcome: the hub describes a kind's fns while it answers this system's hello, so waiting
          // would deadlock. Unwelcomed, the fn is not seen now; the hub describes again once the system is connected.
          const link = hub.now();
          return link === undefined ? undefined : (await link.call('fnShape', { name })).fn;
        }
        const def = table.fnDef(name.slice(system.length));
        return def === undefined ? undefined : { args: wireType(def.args), returns: wireType(def.returns), description: def.description, mode: def.effects?.mode ?? 'read' };
      },
    };
  }

  /**
   * A context's text for these args, for whoever is asking (the hub, or an MCP client getting a prompt). A command's
   * required args must be there. Static content has each declared arg's `{{name}}` filled in; dynamic content comes
   * from the implementation, which gets the args.
   */
  async contextText(name: string, args: Readonly<Record<string, string>>, asker: AskerWire, signal: AbortSignal): Promise<string> {
    const def = this.#parts.table.contract.defs.context[name];
    if (def === undefined) { throw reject(404, 'NOT_FOUND', `No context ${name}.`); }
    const declared = def.command?.args ?? {};
    for (const [arg, spec] of Object.entries(declared)) {
      if (spec.required && args[arg] === undefined) { throw reject(400, 'MISSING_ARG', `/${def.command?.name ?? name} needs ${arg}: ${spec.hint}`); }
    }
    if (def.content !== undefined) {
      return def.content.replace(ARG_PLACEHOLDER, (whole, arg: string) => (Object.hasOwn(declared, arg) ? args[arg] ?? '' : whole));
    }
    const impl = this.#parts.table.impl.context?.[name];
    if (impl === undefined) { throw reject(404, 'NOT_FOUND', `Context ${name} is not implemented.`); }
    const ctx = { ...this.systemCtx(signal), user: asker.user, time: asker.time, ...(asker.session === undefined ? {} : { session: asker.session }) };
    return impl({ ...args }, ctx);
  }

  /** A declared source kind's implementation, or 404. */
  #source(kind: string): SourceImpl {
    const impl: unknown = (this.#parts.table.impl as { readonly sources?: Readonly<Record<string, SourceImpl>> }).sources?.[kind]; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- `sources` is typed per contract; any contract's is a record of these
    if (impl === undefined || !Object.hasOwn(this.#parts.table.contract.defs.sources, kind)) { throw reject(404, 'NOT_FOUND', `${this.#parts.env.system} offers no ${kind} sources.`); }
    return impl as SourceImpl; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- read from the implementation's `sources` just above
  }

  /** A read's bytes on the wire: inline when small, else held here for the hub to fetch with `content`. */
  #sourceBytes(file: SourceFile): SourceReadAnswer {
    const mime = file.mime ?? 'application/octet-stream';
    if (file.bytes.length <= SOURCE_INLINE_MAX) { return { mime, bytes: { inline: Buffer.from(file.bytes).toString('base64') } }; }
    return { mime, bytes: { ref: this.#parts.content.put(file.bytes, mime) } };
  }

  /** Start or stop a source's watch (one per source); its changes and token asks go to the hub over the link. */
  async #sourceWatch(request: SourceWatchRequest): Promise<void> {
    const key = `source:${request.source.id}`;
    this.#watches.get(key)?.();
    this.#watches.delete(key);
    if (!request.on) { return; }
    const impl = this.#source(request.kind);
    if (impl.watch === undefined) { throw reject(404, 'NOT_FOUND', `${request.kind} sources can't be watched.`); }
    const env = this.#parts.env;
    const controller = new AbortController();
    const source = request.source.id;
    const ctx: SourceWatchCtx = {
      ...this.systemCtx(controller.signal),
      changed: () => {
        const hub = env.hub.now();
        if (hub === undefined) { env.log.warn('sources.change-dropped', { source }); return; }
        hub.call('sourceChanged', { source }).catch((error: unknown) => { env.log.warn('sources.report-failed', { error: messageOf(error) }); });
      },
      token: async () => {
        const hub = await env.hub.ready(controller.signal);
        try {
          return await hub.call('sourceToken', { source });
        } catch (error) {
          if (isConnectionNeeded(error)) { throw new ConnectionNeeded(messageOf(error)); }
          throw error;
        }
      },
    };
    const stop = await impl.watch(request, ctx);
    this.#watches.set(key, () => { controller.abort(); stop(); });
  }

  #connect(): NonNullable<SystemTable['impl']['connect']> {
    const connect = this.#parts.table.impl.connect;
    if (connect === undefined) { throw reject(404, 'NOT_FOUND', `${this.#parts.env.system} is not a per-person system.`); }
    return connect;
  }

  #resources(): NonNullable<SystemTable['impl']['resources']> {
    const resources = this.#parts.table.impl.resources;
    if (resources === undefined) { throw reject(404, 'NOT_FOUND', `${this.#parts.env.system} serves no resources.`); }
    return resources;
  }

  /**
   * Long text goes by ref, held here for the hub to fetch, so the frame stays small; bytes a provider handed over
   * themselves are held the same way and go by ref too.
   */
  #inline(provided: ProvidedRead): ResourceRead {
    const { bytes: given, ...rest } = provided;
    const read: ResourceRead = given === undefined ? rest : { ...rest, bytes: 'data' in given ? this.#parts.content.put(given.data, given.mime) : given };
    const text = read.text;
    if (text === undefined || !('inline' in text)) { return read; }
    const bytes = new TextEncoder().encode(text.inline);
    if (bytes.length <= this.#parts.inlineText) { return read; }
    return { ...read, text: { ref: this.#parts.content.put(bytes, 'text/plain; charset=utf-8') } };
  }

  async #sections(sectioner: string, uri: ResourceUri, signal: AbortSignal): Promise<Section[]> {
    const cut = this.#parts.table.impl.sectioners?.[sectioner];
    if (cut === undefined) { throw reject(404, 'NOT_FOUND', `No sectioner ${sectioner}.`); }
    const env = this.#parts.env;
    const resources = new HubResources(env.hub, env.content, { signal });
    const stat = await resources.stat(uri);
    if (stat === undefined) { throw reject(404, 'NOT_FOUND', `No resource ${uri}.`); }
    return cut(await resources.text(uri), stat);
  }

  #watch(uris: ResourceUri[], on: boolean): void {
    const key = JSON.stringify([...uris].sort());
    this.#watches.get(key)?.();
    this.#watches.delete(key);
    if (!on) { return; }
    const provider = this.#resources();
    if (provider.watch === undefined) { return; }
    const env = this.#parts.env;
    const stop = provider.watch(uris, (changes) => {
      const hub = env.hub.now();
      if (hub === undefined) {
        env.log.warn('resources.change-dropped', { count: changes.length });
        return;
      }
      hub.call('resourcesChanged', { changes }).catch((error: unknown) => { env.log.warn('resources.report-failed', { error: messageOf(error) }); });
    });
    this.#watches.set(key, stop);
  }

  #mention(name: string) {
    const def = this.#parts.table.contract.defs.mentions[name];
    const provider = this.#parts.table.impl.mentions?.[name];
    if (def === undefined || provider === undefined) { throw reject(404, 'NOT_FOUND', `No mention provider ${name}.`); }
    return { def, provider };
  }

  /** A mention's context; with the hub's `@` search request, `ctx.resources.search` searches as the person asking. */
  #mentionCtx(asker: AskerWire & { session: SessionId; request?: MentionRequestId | undefined }, signal: AbortSignal): MentionCtx {
    const ask: AskerCtx = { session: asker.session, user: asker.user, time: asker.time };
    const env = this.#parts.env;
    const resources = new HubResources(env.hub, env.content, { signal, ...(asker.request === undefined ? {} : { mention: asker.request }) });
    return { ...this.systemCtx(signal), resources, ...ask };
  }

  async #event(event: SystemEvent): Promise<void> {
    const events = this.#parts.table.impl.events;
    if (events === undefined) { return; }
    const ctx = this.systemCtx();
    switch (event.type) {
      case 'message': return events.message?.(event, ctx);
      case 'run': return events.run?.(event, ctx);
      case 'resources': return events.resources?.(event, ctx);
      case 'system': return events.system?.(event, ctx);
      case 'fns': return events.fns?.(event, ctx);
    }
  }

  /**
   * One of the actions the config component may send (`configComponent.actions`), from an admin's config page: the
   * system's context, with no session, delivery or session state (reading one throws), and `config` the valid one it
   * has, else reading it throws too (the action checks the candidate it is sent, not the saved config).
   */
  async #configAction(data: { action: string; input: Json; actor: ActorId }, signal: AbortSignal): Promise<{ result: Json }> {
    const { contract, impl: implemented } = this.#parts.table;
    if (!(contract.configComponent?.actions ?? []).includes(data.action)) {
      throw reject(403, 'NOT_A_CONFIG_ACTION', `${data.action} is not one of the actions ${contract.name}'s config page may send.`);
    }
    const def = contract.defs.actions[data.action];
    const impl = implemented.actions?.[data.action];
    if (def === undefined || impl === undefined) { throw reject(404, 'NOT_FOUND', `No action ${data.action}.`); }
    const env = this.#parts.env;
    const log = env.log.with({ action: data.action, config: true });
    const current = this.#parts.config.current;
    const base: object = this.#ctxWith(current?.value, signal);
    const ctx: object = { ...base, log, files: env.files({ content: env.content, signal }), fetch: env.fetch, ...withoutRun, run: undefined, actor: data.actor };
    const noChat = 'it was sent from a config page, not a chat';
    Object.defineProperties(ctx, {
      session: missing('ctx.session', noChat), user: missing('ctx.user', noChat), time: missing('ctx.time', noChat),
      delivery: missing('ctx.delivery', noChat), state: missing('ctx.state', noChat),
      ...(current === undefined ? { config: missing('ctx.config', `${env.system} has no valid config yet; check the value the action was sent`) } : {}),
    });
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- see the doc comment: an action's context with the chat's parts throwing
    const result = await impl(decodeOrThrow(def.input, data.input, 'The action input'), ctx as ActionCtx<Record<string, unknown>>);
    return { result: encodeOrThrow(def.returns, result, 'The action result') };
  }

  async #action(
    data: AskerWire & { session: SessionId; delivery: DeliveryId; action: string; input: Json; run?: RunId | undefined },
    signal: AbortSignal,
  ): Promise<{ result: Json }> {
    const def = this.#parts.table.contract.defs.actions[data.action];
    const impl = this.#parts.table.impl.actions?.[data.action];
    if (def === undefined || impl === undefined) { throw reject(404, 'NOT_FOUND', `No action ${data.action}.`); }
    const env = this.#parts.env;
    const log = env.log.with({ action: data.action, delivery: data.delivery });
    const ctx: ActionCtx<Record<string, unknown>> = {
      ...this.systemCtx(signal),
      log,
      session: data.session,
      user: data.user,
      time: data.time,
      files: env.files({ content: env.content, signal }),
      fetch: env.fetch,
      ...(data.run === undefined ? withoutRun : runReporting(env, data.run, signal, this.#background(log))),
      delivery: data.delivery,
      run: data.run,
      actor: data.actor,
      state: new LinkState<Record<string, unknown>>(env.hub, { delivery: data.delivery }, stateRecordType(def.state), { retries: env.stateRetries, signal }),
    };
    const result = await impl(decodeOrThrow(def.input, data.input, 'The action input'), ctx);
    return { result: encodeOrThrow(def.returns, result, 'The action result') };
  }
}

/** A context field a config action (`configComponent.actions`) has no value for: reading it throws, saying why. */
function missing(field: string, why: string): PropertyDescriptor {
  return { enumerable: true, get: () => { throw reject(409, 'NOT_IN_CONFIG_ACTION', `${field} is not there in a config action: ${why}`); } };
}

/** What an action sent from outside a run's renderer gets for the run-only services. */
const noVault = (): Promise<never> => Promise.reject(new Error('Reading the vault needs a run; this action was not sent from a run\'s renderer.'));
const withoutRun: Pick<ActionCtx<object>, 'attach' | 'link' | 'setting' | 'vault'> = {
  vault: { get: noVault, read: noVault, reveal: noVault },
  attach: () => { throw new Error('attach needs a run; this action was not sent from a run\'s renderer.'); },
  link: () => { throw new Error('link needs a run; this action was not sent from a run\'s renderer.'); },
  setting: () => Promise.reject(new Error('Reading a setting needs a run; this action was not sent from a run\'s renderer.')),
};

/** Run a source call, answering `CONNECTION_NEEDED` (401) when it threw `ConnectionNeeded`, so the hub pauses the source. */
async function sourceCall<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ConnectionNeeded) { throw reject(401, CONNECTION_NEEDED, error.message); }
    throw error;
  }
}
