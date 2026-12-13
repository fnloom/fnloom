/**
 * Declaring a system: `system(name, info)` starts a contract and `.with(...)` adds to it, any number of times; each
 * call can use the refs declared before it. The implementation's type (`SystemImpl`) is computed from the contract,
 * so everything declared must be implemented and nothing undeclared can be.
 */
import { ApiGroupDecl, CapabilityName, ConfigComponentDecl, SourceKindDecl, type SourceKind, ConfigPath, ConnectDecl, ContributionDecl, StoreDecl, SystemGrants, SystemName, SystemPageDecl, qualify, systemPageProblems, type SystemPageInput, type ConnectAccountRequest, type ConnectionAccount, type ConnectFinish, type ConnectResult, type ConnectStart, type Duration, type RunConnection, type QualifiedName, type SystemEvent, EventPattern, type StopReason, type RecordChange, VaultNeed, type VaultNeedInput, type QueryRows, type QueryRunRequest, type QueryValidateRequest, type HubEventsBatch } from '@fnloom/core';
import type { AnyOwn, Own, SystemCtx } from './ctx.ts';
import type {
  ActionDef, ActionImpl, AnyContextDef, AnyTypeDef, AttachmentDef, ContextDef, ContextImpl, HookDef, HookImpl,
  KindDef, KindImpl, MentionDef, MentionImpl, MethodImpl, SectionerDef, SectionerImpl, SettingDef, TypeDef,
} from './declare.ts';
import { kindFn, type AnyFnDef, type FnDef, type FnTypes, type TypesOf } from './fn.ts';
import type { FnImpl } from './impl.ts';
import { g, type GinType, type Infer } from './gin.ts';
import { checkedEvents, eventRef, listenPattern, type AnyEventDef, type EventDef, type EventPayloadOf, type EventRef, type ListenEntry, type ListenEvent, type ListenPattern } from './event.ts';
import {
  withRefText, type ActionRef, type AttachmentRef, type ContextRef, type FnRefOf, type HookRef, type KindRef, type MentionRef, type Methods, type MethodRefs, type PageRef, type ProviderRef, type SectionerRef,
  type SettingRef, type TypeRef,
} from './refs.ts';
import { entriesOf, mapValues, type Simplify } from './util.ts';
import type { ResourceProvider } from './resources.ts';
import type { ProviderDef, ProviderImpl } from './providers.ts';
import type { SourceImpl } from './sources.ts';
import type { StoreDb, SystemStore } from './store.ts';

/** Everything a contract can hold, by section. */
export interface ContractShape {
  /** What the system needs before it can be used; see `ConfigOf`. */
  config: GinType<object>;
  types: Record<string, AnyTypeDef>;
  settings: Record<string, SettingDef<unknown>>;
  attachments: Record<string, AttachmentDef<unknown>>;
  kinds: Record<string, KindDef<unknown>>;
  fns: Record<string, AnyFnDef>;
  context: Record<string, AnyContextDef>;
  hooks: Record<string, HookDef>;
  mentions: Record<string, MentionDef<unknown, unknown>>;
  sectioners: Record<string, SectionerDef>;
  actions: Record<string, ActionDef<unknown, unknown, object>>;
  /**
   * The hub events it emits (`event()`), by local name (`task.state_changed`): code emits them with `ctx.emit`, and the
   * hub keeps them in its log for whoever may listen. Kits' shared sets spread in (`...syncEvents`).
   */
  events: Record<string, AnyEventDef>;
  /**
   * The hub events its implementation listens to: names (`tasks/task.done`), families (`*\/mail.received`) or a
   * system's every event (`tasks/*`); or, to type the handler's payload, another system's event ref
   * (`tasks.events['task.done']`) or a kit's event (`syncEvents['sync.failed']`, its family across systems). Each
   * needs an `on` handler, keyed by its pattern; the hub delivers them at least once.
   */
  listens: readonly ListenEntry[];
  /** Model providers it brings (`provider()`), served by its implementation. */
  providers: Record<string, ProviderDef>;
  /**
   * A per-person system's `connect` declaration (manifest `connect`): each person connects their own account and its
   * fns act as them. `undefined` for a system everyone shares. The implementation then serves `connect`.
   */
  connect: ConnectDecl | undefined;
  /**
   * Kinds of context source it offers (manifest `sources`), by kind (`google-drive`, `github`). The implementation then
   * serves each one's listing and reads (`sources`, a `SourceImpl` per kind).
   */
  sources: { readonly [K in SourceKind]?: SourceKindDecl };
  /**
   * The system's own SQL store (`store()`), or `undefined` for a system that keeps nothing of its own. Its code sees it
   * as `ctx.store`, typed by the table interface given to `implement<Db>`.
   */
  store: StoreDecl | undefined;
  /** The system's name (`schedule`), so what is computed from the contract alone (the refs its ctxs take) is named. */
  system: string;
  /** Its declared pages, by segment (`system(name, { pages })`), so links to them are refs (`contract.page.item`). */
  pages: Record<string, SystemPageDecl>;
}

/** The sections of a contract that add named declarations (all but `config`, `connect`, `sources`, `store`, `system` and `pages`). */
export type ContractSection = Exclude<keyof ContractShape, 'config' | 'connect' | 'sources' | 'store' | 'system' | 'pages' | 'listens'>;

/** The contract sections, in the order the manifest lists them. */
export const CONTRACT_SECTIONS = ['types', 'settings', 'attachments', 'kinds', 'fns', 'context', 'hooks', 'mentions', 'sectioners', 'actions', 'providers', 'events'] as const satisfies readonly ContractSection[];

/** A contract with nothing in it yet: system `N`, with the pages whose segments are `S`. Its config is the empty object. */
export interface EmptyContract<N extends string = string, S extends string = never> {
  config: GinType<{}>;
  types: {}; settings: {}; attachments: {}; kinds: {}; fns: {}; context: {}; hooks: {}; mentions: {}; sectioners: {}; actions: {}; providers: {}; events: {};
  listens: readonly [];
  connect: undefined;
  sources: {};
  store: undefined;
  system: N;
  pages: { [K in S]: SystemPageDecl };
}

/**
 * A contract with more sections merged in: `config`, `connect` and `store` are replaced, `system` and `pages` are kept
 * (they are declared once, by `system()`), every other section adds to what was declared.
 */
export type Merge<C extends ContractShape, P extends Partial<ContractShape>> = {
  [K in keyof ContractShape]: K extends 'config'
    ? (P extends { config: infer X extends GinType<object> } ? X : C['config'])
    : K extends 'connect'
      ? (P extends { connect: infer X extends ConnectDecl } ? X : C['connect'])
      : K extends 'store'
        ? (P extends { store: infer X extends StoreDecl } ? X : C['store'])
        : K extends 'sources'
          ? (P extends { sources: infer X extends ContractShape['sources'] } ? ([keyof C['sources']] extends [never] ? X : { readonly [Q in keyof C['sources'] | keyof X]: SourceKindDecl }) : C['sources'])
        : K extends 'listens'
          ? (P extends { listens: infer X extends readonly ListenEntry[] } ? readonly [...C['listens'], ...X] : C['listens'])
        : K extends 'system' | 'pages'
          ? C[K]
          : Simplify<C[K] & (K extends keyof P ? NonNullable<P[K]> : {})>;
};

type Q<N extends string, K> = QualifiedName<N, K & string>;

/** The typed refs of everything in a contract. */
export interface SystemRefs<N extends string, C extends ContractShape> {
  readonly name: N;
  readonly types: { readonly [K in keyof C['types']]: C['types'][K] extends TypeDef<infer T, infer M> ? TypeRef<Q<N, K>, T, M> : never };
  readonly settings: { readonly [K in keyof C['settings']]: C['settings'][K] extends SettingDef<infer T> ? SettingRef<Q<N, K>, T> : never };
  readonly attachments: { readonly [K in keyof C['attachments']]: C['attachments'][K] extends AttachmentDef<infer T> ? AttachmentRef<Q<N, K>, T> : never };
  readonly kinds: { readonly [K in keyof C['kinds']]: C['kinds'][K] extends KindDef<infer P> ? KindRef<Q<N, K>, P> : never };
  /** Fn refs; an agent's (a `hub/llm` fn's) is an `AgentRef`, so it can be an injection's target. */
  readonly fns: { readonly [K in keyof C['fns']]: C['fns'][K] extends FnDef<infer T> ? FnRefOf<Q<N, K>, T> : never };
  readonly context: { readonly [K in keyof C['context']]: C['context'][K] extends ContextDef<infer A, boolean> ? ContextRef<Q<N, K>, A> : never };
  readonly hooks: { readonly [K in keyof C['hooks']]: HookRef<Q<N, K>> };
  readonly mentions: { readonly [K in keyof C['mentions']]: C['mentions'][K] extends MentionDef<infer T, unknown> ? MentionRef<Q<N, K>, T> : never };
  readonly sectioners: { readonly [K in keyof C['sectioners']]: SectionerRef<Q<N, K>> };
  readonly actions: { readonly [K in keyof C['actions']]: C['actions'][K] extends ActionDef<infer I, infer R, object> ? ActionRef<Q<N, K>, I, R> : never };
  readonly providers: { readonly [K in keyof C['providers']]: ProviderRef<Q<N, K>> };
  /** Event refs (`contract.events['task.state_changed']`), what `ctx.emit` takes, typed by their payloads. */
  readonly events: { readonly [K in keyof C['events']]: C['events'][K] extends EventDef<infer P> ? EventRef<Q<N, K>, P> : never };
  /** Page refs, by segment (`schedule.page.item`): what a notice links to, never a segment string. */
  readonly page: { readonly [K in keyof C['pages']]: PageRef<Q<N, K>> };
}

/**
 * What a contract's implementation calls its own (`Own`): the refs of its kinds and of its pages, so `ctx.runs` and
 * notices take those and nothing of another system's, and its store over its own tables (`Db`) when it declares a
 * store. Without one it is the plain context's store type (`undefined` at run time), so such a context still fits
 * where a plain `SystemCtx` is taken and the other way round.
 */
export type OwnOf<C extends ContractShape, Db extends StoreDb = StoreDb> = Own<
  { [K in keyof C['kinds']]: C['kinds'][K] extends KindDef<infer P> ? KindRef<Q<C['system'], K>, P> : never }[keyof C['kinds']],
  { [K in keyof C['pages']]: PageRef<Q<C['system'], K>> }[keyof C['pages']],
  C['store'] extends StoreDecl ? SystemStore<Db> : SystemStore<StoreDb> | undefined,
  OwnEvents<C>
>;

/** The refs of a contract's own events, as a union: what its contexts' `emit` takes. */
export type OwnEvents<C extends ContractShape> = { [K in keyof C['events']]: C['events'][K] extends EventDef<infer P> ? EventRef<Q<C['system'], K>, P> : never }[keyof C['events']];

/** The patterns a contract listens to: its `on` handlers' keys. */
export type ListenPatterns<C extends ContractShape> = ListenPattern<C['listens'][number]>;

/**
 * The payload an `on` handler for pattern `Pat` hears: the type of the event a `listens` ref or kit event names; for
 * a string, the type of the contract's own event it names, or of its own kit family (`*\/sync.failed`); otherwise
 * (another system's events by name, a wildcard over events of different types) `unknown`, read with `payloadOf`.
 */
export type ListenPayload<C extends ContractShape, Pat extends string> =
  [TypedListens<Extract<C['listens'][number], { readonly payload: unknown }>, Pat>] extends [never]
    ? OwnListenPayload<C, Pat>
    : EventPayloadOf<TypedListens<Extract<C['listens'][number], { readonly payload: unknown }>, Pat>>;

/** The `listens` refs and kit events (`L`) whose pattern is `Pat`. */
type TypedListens<L, Pat extends string> = L extends unknown ? ([ListenPattern<L>] extends [Pat] ? ([Pat] extends [ListenPattern<L>] ? L : never) : never) : never;

/** `ListenPayload` for a string pattern: the contract's own event it names, or its own kit family; else `unknown`. */
type OwnListenPayload<C extends ContractShape, Pat extends string> =
  Pat extends `${C['system']}/${infer L}`
    ? (L extends keyof C['events'] ? EventPayloadOf<C['events'][L]> : unknown)
    : Pat extends `*/${infer F}`
      ? ([FamilyDefs<C, F>] extends [never] ? unknown : EventPayloadOf<FamilyDefs<C, F>>)
      : unknown;

/** The contract's own events of family `F` (each of the same payload type). */
type FamilyDefs<C extends ContractShape, F extends string> = { [K in keyof C['events']]: C['events'][K] extends { readonly family: F } ? C['events'][K] : never }[keyof C['events']];

/**
 * A system's contract, in `shared/`: its name and everything it offers, with no implementation. Safe to import from
 * anywhere, the browser included.
 *
 * ```ts
 * export const fs = system('fs', { description: 'Files and a shell.' })
 *   .with({ types: { Entry }, fns: { read: fn({...}), grep: fn({...}) } })
 *   .with(({ fns }) => ({ context: { guide: context({ description: '…', content: '…', fns: [fns.read, fns.grep] }) } }));
 * ```
 */
export interface SystemContract<N extends string, C extends ContractShape> extends SystemRefs<N, C> {
  readonly description: string;
  /** What the chat model is told about it in its `<systems>` list (`SystemInfo.about`); absent, its description. */
  readonly about: string | undefined;
  /** Registries it hosts, by local name. */
  readonly registries: Readonly<Record<string, RegistryDef>>;
  /** Entries it adds to registries, its own or another system's. */
  readonly contributes: readonly ContributionDecl[];
  /** The dot paths of its config's secret text fields. */
  readonly configSecrets: readonly ConfigPath[];
  /** The vault entries its server code reads (`ctx.vault`); `grants.vault` must name them. */
  readonly vault: readonly VaultNeed[];
  /** What it may do through the hub (and, hosted, on its machine); `undefined` gets the base only. */
  readonly grants: SystemGrants | undefined;
  /** Its own config component (a client export), drawn instead of or beside the gin form. */
  readonly configComponent: ConfigComponentDecl | undefined;
  /** Whole pages it adds to the web app (`/s/<system>/<segment>`), each drawn by a component in `client({ pages })`. */
  readonly pages: readonly SystemPageDecl[];
  /** Its API groups, each described once; a fn names its group with `fn({ group })`. */
  readonly groups: readonly ApiGroupDecl[];
  /** A capability the hub must have on to install or turn it on (an edition's); `undefined`: every hub. */
  readonly capability: CapabilityName | undefined;
  /** The declarations themselves. */
  readonly defs: C;
  /** Add declarations: any sections, given directly or built from the refs so far. */
  with<const P extends Partial<ContractShape>>(part: P | ((self: SystemRefs<N, C>) => P)): SystemContract<N, Merge<C, P>>;
  /**
   * Type an implementation against this contract, with the store's tables as `Db` (`notes.implement<NotesDb>({ ... })`),
   * so `ctx.store` is Kysely over them. It returns the implementation as given; `SystemImpl<C, Db>` is the same type.
   */
  readonly implement: Implement<C>;
}

/**
 * A contract's `implement`. Any contract (`AnyContract`) has one of unknown type, so every contract still fits where
 * any contract is taken: an implementation is typed by its own contract only.
 */
export type Implement<C extends ContractShape> = ContractShape extends C ? unknown : <Db extends StoreDb = StoreDb>(impl: SystemImpl<C, Db>) => SystemImpl<C, Db>;

export type AnyContract = SystemContract<string, ContractShape>;

/** A system's config type: what it needs before it can be used. The value is in every context as `ctx.config`. */
export type ConfigOf<C extends ContractShape> = Infer<C['config']>;

// ─── Building contracts ───────────────────────────────────────────────────────

type AnyRefs = { -readonly [K in ContractSection]: Record<string, unknown> };

const EMPTY_SECTIONS = (): { [K in ContractSection]: {} } => ({
  types: {}, settings: {}, attachments: {}, kinds: {}, fns: {}, context: {}, hooks: {}, mentions: {}, sectioners: {}, actions: {}, providers: {}, events: {},
});

/** A registry a system hosts: what it is for and the data each entry is drawn with (a `ResultTable` for query visuals). */
export interface RegistryDef {
  readonly description: string;
  readonly data: GinType;
}

/** What `system()` takes besides its name; `S` is its pages' segments. */
export interface SystemInfo<S extends string = string> {
  description: string;
  /**
   * What a chat model that has never seen this app is told about the system in its system prompt's `<systems>` list,
   * in place of the one-line `description`: what it is for, what sort of fns it has, whether it defines fn kinds and
   * what authoring one gives the person, and when to reach for it (and when not). A few plain sentences; the hub
   * shows it as written. Absent, the list shows `description`.
   */
  about?: string;
  /**
   * Registries this system hosts, by local name. Any system, this one included, adds entries from its client bundle
   * (`client({ visuals })`) and lists them in `contributes`.
   */
  registries?: Record<string, RegistryDef>;
  /** Entries this system adds to registries (`{ registry: 'hub/visuals', name: 'map', label: 'Map' }`). */
  contributes?: ContributionDecl[];
  /**
   * The dot paths of its config's secret text fields (`connection.password`). The hub seals them when the config is
   * saved and only `configure` carries the plain value. Each must be a text field of the config type.
   */
  configSecrets?: ConfigPath[];
  /**
   * The vault entries its server code reads with `ctx.vault` (an API key an admin sets, an account id): the hub makes the
   * missing ones, waiting for a value, when it connects, and its review lists them. `grants.vault` must name each.
   */
  vault?: VaultNeedInput[];
  /**
   * What the system may do through the hub beyond the base: the hub capabilities it calls (`ai`, `embed`, `fns`,
   * …), model roles and spend, secrets, the fns it calls, and (when fs hosts it) the hosts and paths it reaches. The
   * hub enforces them over the link, logs every refusal, and shows them on the review page. Absent, the base only.
   */
  grants?: SystemGrants;
  /**
   * Its own config component: the name of a Vue component its client exports (`client({ components })`), drawn
   * `replace` (instead of the gin form) or `beside` it on the review, system and pairing pages. The hub still checks
   * the value with the config's gin type before saving.
   */
  configComponent?: ConfigComponentDecl;
  /**
   * Whole pages it adds to the web app, each at `/s/<system>/<segment>`: `{ segment: 'sessions', title: 'Claude', icon:
   * 'code', nav: 'main', access: 'everyone', component: 'SessionsPage' }`. The component is drawn from the client build
   * (`client({ pages: { SessionsPage } })`), which must have every one named. The nav shows a `main` page while the
   * system is live; a `hidden` one is reached by link (a detail page). Segments are unique.
   */
  pages?: Array<SystemPageInput & { segment: S }>;
  /**
   * Its API groups: a name, a title and what the group's fns are for (`{ name: 'files', title: 'Files', description:
   * 'Read, write and search files.' }`). The hub keeps an index item for the system (`<system>/api`, the groups as
   * choices) and one per group listing its fns, so a model walks the API like a context folder. A fn names its group
   * with `fn({ group })`; a fn with none is in the general group. Every group a fn names must be declared here.
   */
  groups?: ApiGroupDecl[];
  /**
   * A capability the hub must have on to install or turn this system on (an edition's: `context.sources` for Pro,
   * `context.sources-company` for Enterprise). Without it the hub refuses the system and shows it as locked.
   */
  capability?: string;
}

/** The parts of a contract that are not declaration sections. */
type ContractExtras = Pick<SystemContract<string, ContractShape>, 'description' | 'about' | 'registries' | 'contributes' | 'configSecrets' | 'vault' | 'grants' | 'configComponent' | 'pages' | 'groups' | 'capability'>;

/** A contract's source kinds with more added; a kind declared twice is refused. */
function mergedSources(system: string, had: ContractShape['sources'], added: Partial<Record<SourceKind, SourceKindDecl>> | undefined): ContractShape['sources'] {
  if (added === undefined) return had;
  const out: Partial<Record<SourceKind, SourceKindDecl>> = { ...had };
  for (const [kind, decl] of Object.entries(added)) {
    const key = kind as SourceKind; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- a key of a Partial<Record<SourceKind, …>>
    if (out[key] !== undefined) { throw new Error(`system ${system}: source kind ${kind} is declared twice`); }
    out[key] = SourceKindDecl.parse(decl);
  }
  return out;
}

/** The ref of a named type: a gin extension registered in `g` under its qualified name, carrying display and methods. */
function typeRef(system: string, local: string, def: AnyTypeDef): TypeRef<QualifiedName, unknown, Methods> {
  const name = qualify(system, local);
  const base = g.extend(def.shape, { name, docs: def.description });
  const methods: MethodRefs<QualifiedName, unknown, Methods> = mapValues(def.methods, (method, key) => withRefText({
    ref: 'fn' as const,
    name: `${name}.${key}` as const,
    args: g.and([g.obj({ self: base }), method.args]),
    returns: method.returns,
    handlers: method.handlers,
  }));
  const ref = Object.assign(base, { ref: 'type' as const, name, display: def.display, description: def.description, methods });
  g.register(ref);
  return ref;
}

function kindRef(system: string, local: string, def: KindDef<unknown>): KindRef<QualifiedName, unknown> {
  const ref: KindRef<QualifiedName, unknown> = {
    ref: 'kind',
    name: qualify(system, local),
    payload: def.payload,
    fn: (input) => kindFn(ref, input),
  };
  return ref;
}

/** The hub's agent kind: its fns' refs are `AgentRef`s. */
const AGENT_KIND = 'hub/llm';

/** The refs of a contract's pages, by segment. */
function pageRefs(system: string, pages: Record<string, SystemPageDecl>): Record<string, PageRef<QualifiedName>> {
  return mapValues(pages, (page) => ({ ref: 'page' as const, name: qualify(system, page.segment), system, segment: page.segment }));
}

/** Make the refs for one part of a contract. */
function refsOf(system: string, part: Partial<ContractShape>): AnyRefs {
  const out = EMPTY_SECTIONS();
  const q = (local: string) => qualify(system, local);
  return {
    types: part.types === undefined ? out.types : mapValues(part.types, (def, key) => typeRef(system, key, def)),
    settings: part.settings === undefined ? out.settings : mapValues(part.settings, (def, key) => ({ ref: 'setting', name: q(key), type: def.type })),
    attachments: part.attachments === undefined ? out.attachments : mapValues(part.attachments, (def, key) => ({ ref: 'attachment', name: q(key), data: def.data })),
    kinds: part.kinds === undefined ? out.kinds : mapValues(part.kinds, (def, key) => kindRef(system, key, def)),
    fns: part.fns === undefined ? out.fns : mapValues(part.fns, (def, key) => withRefText({
      ref: 'fn' as const, name: q(key), args: def.args, returns: def.returns, handlers: def.handlers,
      // an agent's ref carries its kind, so only agents fit where an agent is asked for (`AgentRef`)
      ...(def.kind !== 'native' && def.kind.name === AGENT_KIND ? { kind: AGENT_KIND } : {}),
    })),
    context: part.context === undefined ? out.context : mapValues(part.context, (_def, key) => withRefText({ ref: 'context' as const, name: q(key) })),
    hooks: part.hooks === undefined ? out.hooks : mapValues(part.hooks, (_def, key) => ({ ref: 'hook', name: q(key) })),
    mentions: part.mentions === undefined ? out.mentions : mapValues(part.mentions, (def, key) => ({ ref: 'mention', name: q(key), target: def.target })),
    sectioners: part.sectioners === undefined ? out.sectioners : mapValues(part.sectioners, (_def, key) => ({ ref: 'sectioner', name: q(key) })),
    actions: part.actions === undefined ? out.actions : mapValues(part.actions, (def, key) => ({ ref: 'action', name: q(key), input: def.input, returns: def.returns })),
    providers: part.providers === undefined ? out.providers : mapValues(part.providers, (_def, key) => ({ ref: 'provider', name: q(key) })),
    events: part.events === undefined ? out.events : mapValues(part.events, (def, key) => eventRef(system, key, def)),
  };
}

/**
 * Embedders are model providers now. A contract part or an implementation that still holds the old `embedders` section
 * is refused, since the hub would never call it; the message says what to write instead.
 */
export function refuseOldEmbedders(where: string, part: object): void {
  if (!('embedders' in part)) { return; }
  throw new Error(
    `${where}: \`embedders\` is no longer a section, so the hub would never call these. An embedder is a model provider now: `
    + 'declare it under `providers` with provider({ description, models: [{ id, capabilities: [\'embedding\'], dimensions, maxInput, contextWindow, pricing, caching }] }) '
    + 'and implement it as a function giving an aeye Provider whose `embed` answers (AUTHORING.md, "Model providers").',
  );
}

/** Problems with one part of a contract: names declared twice, in this part or before it. */
function clashes(defs: ContractShape, part: Partial<ContractShape>): string[] {
  const problems: string[] = [];
  for (const section of CONTRACT_SECTIONS) {
    const added = part[section];
    if (added === undefined) { continue; }
    for (const [key] of entriesOf(added)) {
      if (key in defs[section]) { problems.push(`${section}.${key} is declared twice`); }
    }
  }
  return problems;
}

function assemble<N extends string, C extends ContractShape>(name: N, extras: ContractExtras, defs: C, refs: AnyRefs): SystemContract<N, C> {
  const contract = {
    name,
    ...extras,
    defs,
    ...refs,
    page: pageRefs(name, defs.pages),
    with<const P extends Partial<ContractShape>>(part: P | ((self: SystemRefs<N, C>) => P)): SystemContract<N, Merge<C, P>> {
      const added = typeof part === 'function' ? part(self) : part;
      refuseOldEmbedders(`system ${name}`, added);
      const problems = clashes(defs, added);
      if (problems.length > 0) { throw new Error(`system ${name}: ${problems.join('; ')}`); }
      // event names and families are checked as they join (a family across the whole contract has one payload type)
      if (added.events !== undefined) { checkedEvents(name, { ...defs.events, ...added.events }); }
      const more = refsOf(name, added);
      if (added.connect !== undefined && defs.connect !== undefined) { throw new Error(`system ${name}: connect is declared twice`); }
      const connect = added.connect === undefined ? defs.connect : ConnectDecl.parse(added.connect);
      if (added.store !== undefined && defs.store !== undefined) { throw new Error(`system ${name}: store is declared twice`); }
      const store = added.store === undefined ? defs.store : StoreDecl.parse(added.store);
      const sources = mergedSources(name, defs.sources, added.sources);
      const listens = [...defs.listens, ...checkedListens(name, added.listens)];
      const merged = { config: added.config ?? defs.config, connect, sources, store, system: defs.system, pages: defs.pages, listens } as Record<string, unknown>; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- filled per section just below
      const mergedRefs: AnyRefs = EMPTY_SECTIONS();
      for (const section of CONTRACT_SECTIONS) {
        merged[section] = { ...defs[section], ...added[section] };
        mergedRefs[section] = { ...refs[section], ...more[section] };
      }
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- `merged` holds every section of C with P's added: exactly Merge<C, P>
      return assemble(name, extras, merged as Merge<C, P>, mergedRefs);
    },
    implement<Db extends StoreDb>(impl: SystemImpl<C, Db>): SystemImpl<C, Db> {
      return impl;
    },
  };
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the refs were built from `defs` section by section, which is what SystemRefs<N, C> maps
  const self = contract as unknown as SystemContract<N, C>;
  madeContracts().add(self);
  return self;
}

const CONTRACTS_KEY = Symbol.for('harness.contracts');

/** Every contract `system()` made, in this process, shared by every copy of the SDK loaded in it. */
function madeContracts(): WeakSet<object> {
  const kept: unknown = Reflect.get(globalThis, CONTRACTS_KEY);
  if (kept instanceof WeakSet) { return kept; }
  const made = new WeakSet<object>();
  Reflect.set(globalThis, CONTRACTS_KEY, made);
  return made;
}

/** Whether a value is a contract `system()` made (a module's exports, read by a build). */
export function isSystemContract(value: unknown): value is AnyContract {
  return typeof value === 'object' && value !== null && madeContracts().has(value);
}

/** Patterns a contract listens to, checked: each a name, a family (`*\/x.y`) or a system's every event (`x/*`). */
function checkedListens(system: string, listens: readonly ListenEntry[] | undefined): ListenEntry[] {
  const out: ListenEntry[] = [];
  for (const entry of listens ?? []) {
    const pattern = listenPattern(entry);
    const parsed = EventPattern.safeParse(pattern);
    if (!parsed.success) { throw new Error(`system ${system}: listens ${pattern}: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`); }
    out.push(typeof entry === 'string' ? parsed.data : entry);
  }
  return out;
}

/** A contract's pages, checked: segments are unique. */
function checkedPages(system: string, pages: SystemPageDecl[]): SystemPageDecl[] {
  const problems = systemPageProblems(pages);
  if (problems.length > 0) { throw new Error(`system ${system}: ${problems.join('; ')}.`); }
  return pages;
}

/**
 * Start a contract. The name must be unique among the hub's systems: lowercase letters, digits and dashes. Its pages'
 * segments are kept in the contract's type, so `contract.page.<segment>` is a typed ref.
 */
export function system<const N extends string, const S extends string = never>(name: N, info: SystemInfo<S>): SystemContract<N, EmptyContract<N, S>> {
  SystemName.parse(name);
  const extras: ContractExtras = {
    description: info.description,
    about: info.about,
    registries: { ...info.registries },
    contributes: (info.contributes ?? []).map((c) => ContributionDecl.parse(c)),
    configSecrets: (info.configSecrets ?? []).map((p) => ConfigPath.parse(p)),
    vault: (info.vault ?? []).map((need) => VaultNeed.parse(need)),
    grants: info.grants === undefined ? undefined : SystemGrants.parse(info.grants),
    configComponent: info.configComponent === undefined ? undefined : ConfigComponentDecl.parse(info.configComponent),
    pages: checkedPages(name, (info.pages ?? []).map((page) => SystemPageDecl.parse(page))),
    groups: (info.groups ?? []).map((group) => ApiGroupDecl.parse(group)),
    capability: info.capability === undefined ? undefined : CapabilityName.parse(info.capability),
  };
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the pages were checked just above; keyed by their segments, they are exactly S's
  const pages = Object.fromEntries(extras.pages.map((page) => [page.segment, page])) as EmptyContract<N, S>['pages'];
  const defs: EmptyContract<N, S> = { config: g.obj({}), connect: undefined, sources: {}, store: undefined, system: name, pages, listens: [], ...EMPTY_SECTIONS() };
  return assemble(name, extras, defs, EMPTY_SECTIONS());
}

// ─── Implementing a system ────────────────────────────────────────────────────

type NativeFnKeys<F> = { [K in keyof F]: F[K] extends FnDef<infer T> ? (T['kind'] extends 'native' ? K : never) : never }[keyof F];
type TypesWithMethods<X> = { [K in keyof X]: X[K] extends TypeDef<unknown, infer M> ? ([keyof M] extends [never] ? never : K) : never }[keyof X];
type DynamicContextKeys<X> = { [K in keyof X]: X[K] extends ContextDef<unknown, true> ? K : never }[keyof X];

/** A section of the implementation: required when the contract declares something there, forbidden when it doesn't. */
type Needs<K extends string, T> = [keyof T] extends [never] ? { readonly [P in K]?: never } : { readonly [P in K]: T };

/**
 * A hub event the system listens to (`listens`), delivered at least once: `event.id` is the key to make it idempotent
 * (the SDK skips an id it handled in this process already). Throwing has the hub send it again later. `event.for` is
 * the person a person's event is for; act as them (`ctx.runs.start`), never as a super-user.
 */
export type ListenHandler<Cfg, O extends AnyOwn = Own, P = unknown> = (event: ListenEvent<P>, ctx: SystemCtx<Cfg, O>) => Promise<void>;

/**
 * A batch from a hub consumer the hub keeps for the system beside its own `listens` (the trigger engine's
 * `triggers`): the whole batch with what the hub says of each event. Throw to have it sent again (at least once).
 */
export type ConsumerHandler<Cfg, O extends AnyOwn = Own> = (batch: HubEventsBatch, ctx: SystemCtx<Cfg, O>) => Promise<void>;

/** Hub events a system handles, by event type. Subscriptions follow the handlers given. */
export type EventHandlers<Cfg, O extends AnyOwn = Own> = {
  readonly [E in SystemEvent['type']]?: (event: Extract<SystemEvent, { type: E }>, ctx: SystemCtx<Cfg, O>) => Promise<void>;
};

/**
 * A change to a record of one of the system's own stored types made outside it (the Data page, `hub/records_save`,
 * another system): `change` says which record, how (created, updated, removed), its version and its value before and
 * after. The hub sends these only to a system that has this handler, and never for changes the system made itself.
 * Delivery is at most once and not retried: a system that must never miss one also reconciles from its records when it
 * starts (`lifecycle.started`, reading `ctx.data.find` by `updatedAt`).
 */
export type RecordChangedHandler<Cfg, O extends AnyOwn = Own> = (change: RecordChange, ctx: SystemCtx<Cfg, O>) => Promise<void>;

/**
 * A query source (`@fnloom/core`'s `query-source.ts`): the system's queryable types (`TypeDecl.query`) are checked
 * and run here, over queries the hub wrote and checked against the declared types; the system never writes a query
 * itself. `validate` says what it can't run (none: it can); `run` runs one read only, within `request.timeout` ms,
 * as `request.as` (apply the source's own audience), answering at most `request.maxRows` rows. Having it makes the
 * hello say the `query` feature, so an older hub (or system) never sends either call.
 */
export interface QueryImpl<Cfg, O extends AnyOwn = Own> {
  validate(request: QueryValidateRequest, ctx: SystemCtx<Cfg, O>): Promise<string[]>;
  run(request: QueryRunRequest, ctx: SystemCtx<Cfg, O>): Promise<QueryRows>;
}

/** Moments in a system's life. All optional; each gets the system's context with its current config. */
export interface Lifecycle<Cfg, O extends AnyOwn = Own> {
  /** The first time it connects after being paired or installed (with a valid config). */
  installed?(ctx: SystemCtx<Cfg, O>): Promise<void>;
  /** Every time it connects with a valid config and its contract is imported. */
  started?(ctx: SystemCtx<Cfg, O>): Promise<void>;
  /**
   * Someone changed the config. `previous` is the value it replaced, or undefined when there was none (the first
   * config it gets while already running). Runs already going keep the value they started with.
   */
  configured?(ctx: SystemCtx<Cfg, O> & { readonly previous: Cfg | undefined }): Promise<void>;
  /** Before it stops. The hub waits up to `timeout`. */
  stopping?(ctx: SystemCtx<Cfg, O> & { readonly reason: StopReason; readonly timeout: Duration }): Promise<void>;
  /** The first start of a new version; `from` is the version it replaced. */
  upgraded?(ctx: SystemCtx<Cfg, O> & { readonly from: string }): Promise<void>;
  /** An admin removed it; clean up anything it keeps outside the hub. */
  uninstalled?(ctx: SystemCtx<Cfg, O>): Promise<void>;
  /**
   * The hub is about to copy `ctx.dataDir` for a data export: flush what is buffered and checkpoint an open database
   * so the copy is whole. The hub waits up to `timeout`; runs keep going.
   */
  exporting?(ctx: SystemCtx<Cfg, O> & { readonly timeout: Duration }): Promise<void>;
}

/**
 * A system's implementation, computed from its contract. It must implement exactly what the contract declares: every
 * native fn, every method of its types, every kind, every dynamic context, hook, mention provider,
 * sectioner, action and model provider. `Db` is its store's tables, for a contract that declares a store (`ctx.store`).
 */
export type SystemImpl<C extends ContractShape, Db extends StoreDb = StoreDb> =
  Needs<'fns', { readonly [K in NativeFnKeys<C['fns']>]: FnImpl<TypesOf<C['fns'][K]>, ConfigOf<C>, OwnOf<C, Db>> }> &
  Needs<'kinds', { readonly [K in keyof C['kinds']]: C['kinds'][K] extends KindDef<infer P> ? KindImpl<P, ConfigOf<C>, OwnOf<C, Db>> : never }> &
  Needs<'context', { readonly [K in DynamicContextKeys<C['context']>]: C['context'][K] extends ContextDef<infer A, true> ? ContextImpl<A, ConfigOf<C>, OwnOf<C, Db>> : never }> &
  Needs<'hooks', { readonly [K in keyof C['hooks']]: HookImpl<ConfigOf<C>, OwnOf<C, Db>> }> &
  Needs<'mentions', { readonly [K in keyof C['mentions']]: C['mentions'][K] extends MentionDef<infer T, infer V> ? MentionImpl<T, V, ConfigOf<C>, OwnOf<C, Db>> : never }> &
  Needs<'types', { readonly [K in TypesWithMethods<C['types']>]: C['types'][K] extends TypeDef<infer V, infer M extends Methods> ? { readonly [J in keyof M]: MethodImpl<V, TypesOf<M[J]>, ConfigOf<C>, OwnOf<C, Db>> } : never }> &
  Needs<'sectioners', { readonly [K in keyof C['sectioners']]: SectionerImpl }> &
  Needs<'actions', { readonly [K in keyof C['actions']]: C['actions'][K] extends ActionDef<infer I, infer R, infer St> ? ActionImpl<I, R, St, ConfigOf<C>, OwnOf<C, Db>> : never }> &
  Needs<'providers', { readonly [K in keyof C['providers']]: ProviderImpl<ConfigOf<C>, OwnOf<C, Db>> }> &
  (C['connect'] extends ConnectDecl ? (C['connect']['how'] extends { flow: 'provider' } ? { readonly connect?: ProviderConnectImpl<ConfigOf<C>, OwnOf<C, Db>> } : { readonly connect: ConnectImpl<ConfigOf<C>, OwnOf<C, Db>> }) : { readonly connect?: never }) &
  Needs<'sources', { readonly [K in keyof C['sources']]: SourceImpl<ConfigOf<C>, OwnOf<C, Db>> }> &
  {
    /** Resources this system serves. */
    readonly resources?: ResourceProvider;
    /** Hub events to receive. */
    readonly events?: EventHandlers<ConfigOf<C>, OwnOf<C, Db>>;
    /**
     * A handler for each pattern the contract `listens` to (`ListenHandler`), keyed by the pattern; its event's
     * payload is typed by what the pattern names (`ListenPayload`).
     */
    readonly on?: { readonly [K in ListenPatterns<C>]?: ListenHandler<ConfigOf<C>, OwnOf<C, Db>, ListenPayload<C, K>> };
    /** Batches from a hub consumer kept for the system besides its own (`ConsumerHandler`), by the consumer's id (`triggers`). */
    readonly consumers?: { readonly [id: string]: ConsumerHandler<ConfigOf<C>, OwnOf<C, Db>> };
    /** Changes to its own stored types' records made outside it (`RecordChangedHandler`); its manifest says it takes them. */
    readonly onRecordChanged?: RecordChangedHandler<ConfigOf<C>, OwnOf<C, Db>>;
    /** Checks and runs the hub's queries over its queryable types (`QueryImpl`); its hello then says `query`. */
    readonly query?: QueryImpl<ConfigOf<C>, OwnOf<C, Db>>;
    readonly lifecycle?: Lifecycle<ConfigOf<C>, OwnOf<C, Db>>;
  };

/**
 * A per-person system's connect flow, as the hub's connect page drives it. `start` gives the URL to send the person
 * to (OAuth; `state` must come back unchanged on the hub's redirect); `finish` turns what came back (the redirect's
 * query, or the form) into the account and credentials, or a problem in words; `disconnect` revokes the credentials
 * where the provider can (best effort).
 */
export interface ConnectImpl<Cfg, O extends AnyOwn = Own> {
  start(request: ConnectStart, ctx: SystemCtx<Cfg, O>): Promise<{ url: string }> | { url: string };
  finish(request: ConnectFinish, ctx: SystemCtx<Cfg, O>): Promise<ConnectResult>;
  disconnect(connection: Pick<RunConnection, 'id' | 'owner' | 'credentials'>, ctx: SystemCtx<Cfg, O>): Promise<void>;
  /**
   * A system that signs in through the hub (`flow: 'provider'`): the account as its page shows it, with the values
   * its settings pickers offer, read with the fresh token the hub just got (`request.token`). Optional.
   */
  account?(request: ConnectAccountRequest, ctx: SystemCtx<Cfg, O>): Promise<ConnectionAccount>;
}

/** A provider-flow system's connect part: only `account` (the hub signs people in and keeps the tokens). */
export type ProviderConnectImpl<Cfg, O extends AnyOwn = Own> = Required<Pick<ConnectImpl<Cfg, O>, 'account'>>;

/** Re-export for authors who write `FnTypes` by hand. */
export type { FnTypes };

/**
 * A contract's config type, typed by its value. `ConfigOf<C>` is gin's `Infer` of `C['config']`, which TypeScript
 * can't evaluate for a generic `C`; it is that type's value by definition.
 */
export function configTypeOf<C extends ContractShape>(defs: C): GinType<ConfigOf<C>> {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- Infer<C['config']> is exactly the value type of C['config']
  return defs.config as GinType<ConfigOf<C>>;
}
