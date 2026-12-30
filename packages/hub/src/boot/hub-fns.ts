/**
 * The hub's own fns that span modules: finding and loading fns and context for a session's agent (index search,
 * the catalog, the session), searching resources, and asking a person (a handler call they answer in the chat).
 * `registerHubFns` implements them on execution's `HubFns` against the hub contract's refs, so args and results are
 * typed and checked by the contract's gin types. Services are read when a fn runs, never while registering. Every one
 * keeps to what the run's person may see and use (their `AccessScope`): search hits, loads and results alike.
 */
import { allowedPresets, mayMakeHooks, HOOK_KIND, hookPresetOf, itemVersionId, mintId, RULE_ONLY_NAMES, type Policy, mapConcurrent, clipMarked, ContextCrawlArgs, modelSeesContext, effectCovered, effectsLine, CtxSearchArgs, ctxSearchQuery, FnDecl, FnExamplesQuery, FnRouting, FnSearchArgs, fnsSearchQuery, modelSearchPage, QualifiedName, qualify, splitName, SystemName, type FnRefusal, type ContextCrawlResult, type ContextRecord, type CrawledContext, type FnSearchPage, type FnSearchQuery, type ModelSearchPage, type LoadContextResult, type LoadFnsResult, type SearchItemKind, type ActorId, type FnExample, Json, type IndexedKind, type RegistryEffect, type Participant, type Run, type Session, type SessionId, type UndoOutcome } from '@fnloom/core';
import { AllowedRuns, canonicalJson, hub, LlmPayloadType, parseValue, RemovedFn, SAVE_FN_TAKEN, SavedFn, sha256, wireType } from '@fnloom/sdk';
import type { AccessService } from '../access/index.ts';
import type { FnFactsService, FnsServices } from '../fns/index.ts';
import { latestUserText, missingNote } from '../fns/decided.ts';
import { resolveFnNames } from '../fns/fn-names.ts';
import { HUB_SYSTEM } from '../catalog/availability.ts';
import { fnError, RunRefused } from '../execution/errors.ts';
import { InvalidArgs } from '../execution/executors.ts';
import type { Catalog } from '../catalog/index.ts';
import type { SessionService } from '../chat/index.ts';
import type { Search } from '../index/index.ts';
import type { HubStore } from '../store/index.ts';
import type { AccessScope } from '../access/index.ts';
import { keepSeen } from '../access/hits.ts';
import { seesContextNamed } from '../access/scope.ts';
import { runningChat } from '../chat/setting-policy.ts';
import { allowsFn, allowsSystem, searchSystems } from '../chat/support.ts';
import type { HubFnCtx, HubFns, HubUndoCtx } from '../execution/executors.ts';
import type { HandlerRelay } from '../execution/handlers.ts';
import { parseSectionIndexKey } from '../index/indexer.ts';
import { broughtFns, withImports } from '../contextor/brought.ts';
import type { FnScope } from '../contextor/fns.ts';
import type { FnView, FnViewSource } from '../contextor/index.ts';
import { crawledContextCards, droppedFnsCard, loadedContextCards, loadedFnsCards, TOOLS_FULL } from '../contextor/render.ts';
import { ContextCrawler } from '../contextor/crawl.ts';
import type { Decider } from '../models/index.ts';
import type { ContextInsight } from '../context-insight/index.ts';
import { fnRefusal, readsAsMissing, refusalOf, unavailableBlock } from '../contextor/views.ts';
import { itemVersionCount, latestItemVersion } from '../catalog/versions.ts';
import { allRows } from '../store/rows.ts';
import { instructionsFor } from '../execution/limit-settings.ts';
import { readEventsSettings } from '../events/admin.ts';
import { fnModeHides } from '../fns/gate.ts';
import type { CalledFnResolver } from '../execution/tools.ts';

/** How many results a search returns when the agent doesn't say. */
const DEFAULT_LIMIT = 10;
/** The characters of a section shown as its preview. */
const PREVIEW = 280;

/** An example as the catalog keeps it: the parts it has (gin reads an absent optional field as undefined). */
function keptExample(example: { readonly args: Json; readonly result?: Json | undefined; readonly note?: string | undefined }): FnExample {
  return { args: example.args, ...(example.result === undefined ? {} : { result: example.result }), ...(example.note === undefined ? {} : { note: example.note }) };
}

/** A fn declaration's hash as the catalog would read it, so a version put back matches the one it copies. */
function declHash(decl: Json): Promise<string> {
  return sha256(canonicalJson(Json.parse(FnDecl.parse(decl))));
}

/** What the hub fns read, each looked up when a fn runs. */
export interface HubFnDeps {
  readonly store: () => HubStore;
  readonly catalog: () => Pick<Catalog, 'fn' | 'fns' | 'availability' | 'context' | 'type' | 'declare' | 'kind' | 'remove'> & Partial<Pick<Catalog, 'modelNames'>>;
  readonly search: () => Search;
  /** Where a session's loaded fns and context are kept. */
  readonly sessions: () => Pick<SessionService, 'load'>;
  /** The relay a question to a person goes through. */
  readonly handlers: () => Pick<HandlerRelay, 'askPerson'>;
  /** What a person may see and use now. */
  readonly access: (actor: ActorId) => Promise<AccessScope>;
  /** Who owns and sees each fn (a saved fn is its person's). */
  readonly sharing: () => Pick<AccessService, 'sharing' | 'own'>;
  /** Fns search and examples (build 5). */
  readonly fns: () => Pick<FnsServices, 'search' | 'examples'>;
  /** Fn cards as the prompt shows them, for what a load answers the model. */
  readonly views: () => Pick<FnViewSource, 'view'>;
  /** What fns declare they change in the hub (build 6), so a change a run's fn did not declare is refused. */
  readonly facts: () => Pick<FnFactsService, 'registry'> & Partial<Pick<FnFactsService, 'modes'>>;
  /** Plan item 7: the hub's decisions (the `decide` role's model), for `hub/ctx_crawl`. */
  readonly decider: () => Pick<Decider, 'model' | 'ask'>;
  /** Context traces and usage counts (`context-insight/`): a chat's crawls and context searches are saved as traces, and what they find and load is counted. */
  readonly insight?: () => Pick<ContextInsight, 'tracer' | 'usage'>;
  /** The scope of the hub MCP a run's caller is, so `fns_search` keeps to it (none: no MCP). */
  readonly mcpScope?: (caller: ActorId) => Promise<Pick<FnScope, 'fns' | 'context'> | undefined>;
  /** With a `load` search decision, the most kept hits of each kind `hub/fns_search` loads (`FNLOOM_SEARCH_LOAD_MAX`; 5 when not given). */
  readonly searchLoadMax?: number;
}

/** The error code of a hook the admin's events settings don't allow its person to make (who may, which presets). */
export const HOOK_NOT_ALLOWED = 'hook-not-allowed';

/**
 * Refuse a hook (a fn of `hooks/hook`) its person may not save: the admin chose who may make hooks
 * (`hooks.who`) and which reaction presets people who aren't admins may use (`hooks.kinds`, absent: all but
 * "call any fn"). The preset is read from the target fn (`do.fn`) and its kind. Admins may use every preset.
 */
export async function checkHookRules(deps: Pick<HubFnDeps, 'store' | 'access' | 'catalog'>, person: ActorId, payload: unknown): Promise<void> {
  const scope = await deps.access(person);
  const settings = (await readEventsSettings(deps.store())).value;
  const groups = (await allRows(deps.store().table('memberships'), { where: { user: person } })).map((row) => row.group);
  if (!mayMakeHooks(settings, scope.admin, groups)) throw new RunRefused(fnError('caller', 'An admin chose who may make hooks, and this person isn\'t one of them.', HOOK_NOT_ALLOWED));
  const target = typeof payload === 'object' && payload !== null && 'do' in payload && typeof payload.do === 'object' && payload.do !== null && 'fn' in payload.do && typeof payload.do.fn === 'string' ? payload.do.fn : undefined;
  if (target === undefined) return;
  const name = QualifiedName.safeParse(target);
  const kind = name.success ? (await deps.catalog().fn(name.data))?.decl.kind : undefined;
  const preset = hookPresetOf(target, kind);
  const allowed = allowedPresets(settings, scope.admin);
  if (!allowed.includes(preset)) {
    throw new RunRefused(fnError('caller', `An admin chose which reactions hooks may have, and ${target} (${preset === 'fn' ? 'calling any fn' : preset}) isn't one of them: use ${allowed.join(', ') || 'none'}.`, HOOK_NOT_ALLOWED));
  }
}

/** The error code of a registry change the calling run's fn did not declare (`FnEffects.registry`). */
export const UNDECLARED_CHANGE = 'undeclared-change';

/**
 * Refuse a change to the hub's registry that the fn of the run asking for it did not declare: its own effects or, worked
 * out deeply, those of what it uses (`FnFacts.registry`). Declaring `hub/fns_save` as a dep declares its effects.
 */
async function checkDeclared(deps: HubFnDeps, caller: Pick<Run, 'fn'>, change: RegistryEffect): Promise<void> {
  const declared = (await deps.facts().registry([caller.fn])).get(caller.fn) ?? [];
  if (effectCovered(declared, change)) return;
  const said = effectsLine(declared) ?? 'nothing';
  throw new RunRefused(fnError('caller', `${caller.fn} does not declare that it ${change.action}s ${change.thing}${change.kind === undefined ? '' : ` (${change.kind})`}; it declares: ${said} Add it to the fn's effects (registry).`, UNDECLARED_CHANGE));
}

/** The session a run belongs to and what its person may see. */
interface Asker {
  readonly session: Session;
  readonly access: AccessScope;
  /** How many fns the calling agent shows its model, when an agent called (`toolCapOf`): loads keep within it. */
  readonly cap?: ToolCap | undefined;
}

/**
 * How many fns an agent shows its model at most (its `maxTools`), and the fns it shows whatever the chat loads: its
 * own tools, and what its latest step showed besides the chat's loaded fns (the fns its injected context brings, the
 * message's). The plain contextor offers the model at most `maxTools` fns, so a chat's loaded fns have the room left.
 */
export interface ToolCap {
  readonly max: number;
  readonly fixed: ReadonlySet<string>;
}

/**
 * The tool cap of the agent whose run called a hub fn (the run's parent), or undefined when no agent did (code, the
 * hub MCP, a parent that isn't an agent fn).
 */
async function toolCapOf(deps: Pick<HubFnDeps, 'store' | 'catalog'>, run: Pick<Run, 'parent'>, session: Pick<Session, 'tools'>): Promise<ToolCap | undefined> {
  if (run.parent === undefined) return undefined;
  const parent = await deps.store().table('runs').get(run.parent);
  const agent = parent === undefined ? undefined : await deps.catalog().fn(parent.fn);
  if (parent === undefined || agent === undefined) return undefined;
  let payload;
  try {
    payload = parseValue(LlmPayloadType, agent.decl.payload);
  } catch {
    // not an agent: a fn calling the hub's from code
    return undefined;
  }
  const latest = (await deps.store().table('llmInteractions').find({ where: { run: parent.id }, order: [['queuedAt', 'desc']], limit: 1 })).items[0];
  const loaded = new Set<string>(session.tools);
  const shown = (latest?.selection?.fns ?? []).map((fn) => fn.name).filter((name) => !loaded.has(name));
  return { max: payload.maxTools, fixed: new Set<string>([...payload.tools, ...shown]) };
}

/** The session a run belongs to, refused when it has none (these fns only make sense in a chat), its person's scope, and its agent's tool cap. */
async function askerOf(deps: HubFnDeps, ctx: HubFnCtx): Promise<Asker> {
  const id: SessionId | undefined = ctx.request.run.session;
  const [session, access] = await Promise.all([
    id === undefined ? undefined : deps.store().table('sessions').get(id),
    deps.access(ctx.request.run.user.id),
  ]);
  if (session === undefined) { throw new Error('this fn only works inside a chat session'); }
  // the chat as its turns run it: the systems its owner's admin locked are the admin's
  const running = await runningChat(deps.store(), session);
  return { session: running, access, cap: await toolCapOf(deps, ctx.request.run, running) };
}

/** What adding fns to a session's tools within its agent's cap comes to. */
export interface FittedTools {
  /** The session's tools after: those it kept, oldest first, then the ones added. */
  readonly tools: QualifiedName[];
  /** The fns added (or moved to the newest end, when it had them already). */
  readonly added: QualifiedName[];
  /** The fns there was no room for, past the cap even with every older loaded fn taken out. */
  readonly full: QualifiedName[];
  /** The loaded fns taken out to make room, those loaded longest ago first. */
  readonly dropped: QualifiedName[];
}

/**
 * Add fns to a session's tools so every one of them reaches the model: an agent shows `maxTools` fns at most (its
 * fixed ones first), so the session's loaded fns have the room left, and a fn loaded past it would be listed as loaded
 * yet never offered (the model calling it would get "Tool not found"). The ones added go to the newest end; the fns
 * loaded longest ago make room for them (`dropped`), and what still doesn't fit is not added (`full`). Without a cap
 * (no agent called) every fn is added.
 */
export function fitTools(current: readonly QualifiedName[], adding: readonly QualifiedName[], cap: ToolCap | undefined): FittedTools {
  const wanted = [...new Set(adding)];
  if (cap === undefined) return { tools: [...new Set([...current, ...wanted])], added: wanted, full: [], dropped: [] };
  const room = Math.max(0, cap.max - cap.fixed.size);
  const counts = (name: string): boolean => !cap.fixed.has(name);
  const added: QualifiedName[] = [];
  const full: QualifiedName[] = [];
  let taken = 0;
  for (const name of wanted) {
    if (!counts(name)) { added.push(name); continue; }
    if (taken < room) { added.push(name); taken++; } else { full.push(name); }
  }
  const addedSet = new Set<string>(added);
  const kept = current.filter((name) => !addedSet.has(name) && !full.includes(name));
  const over = kept.filter(counts).length + taken - room;
  // nothing added takes nothing out
  const dropped = over > 0 && taken > 0 ? kept.filter(counts).slice(0, over) : [];
  const droppedSet = new Set<string>(dropped);
  return { tools: [...kept.filter((name) => !droppedSet.has(name)), ...added], added, full, dropped };
}

/** The fns of some names the asker may load (`fnRefusal`: usable here and meant for the model), and the rest refused with what blocks them. */
async function loadable(deps: Pick<HubFnDeps, 'catalog'>, { session, access }: Asker, given: readonly QualifiedName[]): Promise<{ loaded: QualifiedName[]; refused: FnRefusal[] }> {
  const loaded: QualifiedName[] = [];
  const refused: FnRefusal[] = [];
  // the same check as hub/load and the static run: usable here and meant for the model
  for (const name of given) {
    const blocked = fnRefusal(await deps.catalog().fn(name), session, access);
    if (blocked === undefined) { loaded.push(name); } else { refused.push(refusalOf(name, blocked)); }
  }
  return { loaded, refused };
}

/**
 * Load fns the asker may load into its session's tools, within its agent's cap (`fitTools`), or a fn said to be loaded
 * never reaches the model: the ones loaded longest ago make room, and what still doesn't fit is `full`.
 */
async function loadFns(deps: Pick<HubFnDeps, 'sessions'>, { session, cap }: Asker, loaded: readonly QualifiedName[]): Promise<FittedTools> {
  const fitted = fitTools(session.tools, loaded, cap);
  await deps.sessions().load(session.id, { tools: fitted.tools });
  return fitted;
}

/**
 * Dynamic tool calling: a fn a chat's agent called by name though its step didn't send it, checked and loaded exactly as
 * `hub/fns_load` would load it for that agent (`loadable`, then `loadFns` within the agent's cap), and held to the
 * chat's fn mode as the turn's tools are (`fnModeHides`). `loaded`: it joined the chat's tools; `full`: it may run, but
 * the agent's tools have no room for it, so it runs this step only; `refused`: what blocks it, `tell` when the model is
 * told so (a fn it can't see, one a subagent's list leaves out or one never meant for the model reads as missing, as a
 * load's brought fns do; an agent the hub runs itself says what to call instead).
 */
export function calledFnResolver(deps: HubFnDeps): CalledFnResolver {
  return async ({ agent, person, fn }) => {
    const id = agent.session;
    const [row, access] = await Promise.all([id === undefined ? undefined : deps.store().table('sessions').get(id), deps.access(person)]);
    // hub/fns_load loads into a chat only
    if (row === undefined) return { status: 'refused', reason: 'no such fn', tell: false };
    // the chat as its turns run it: the systems its owner's admin locked are the admin's
    const session = await runningChat(deps.store(), row);
    const asker: Asker = { session, access, cap: await toolCapOf(deps, { parent: agent.id }, session) };
    const record = await deps.catalog().fn(fn);
    const { loaded, refused } = await loadable(deps, asker, [fn]);
    const [blocked] = refused;
    if (blocked !== undefined || record === undefined) {
      const block = blocked ?? { fn, code: 'no-such-fn' as const, reason: 'no such fn' };
      const { fn: _name, ...rest } = block;
      const tell = !readsAsMissing(block) || (block.code === 'not-for-model' && record?.decl.kind === hub.kinds.llm.name);
      return { status: 'refused', reason: block.reason, tell, blocked: rest };
    }
    const ceiling = session.fnMode === 'read' || session.fnMode === 'write' || session.fnMode === 'delete';
    const mode = ceiling ? (await deps.facts().modes?.([fn]))?.get(fn) : undefined;
    const hidden = fnModeHides(session, record, mode);
    if (hidden !== undefined) return { status: 'refused', reason: hidden, tell: true };
    const fitted = await loadFns(deps, asker, loaded);
    return fitted.full.includes(fn) ? { status: 'full' } : { status: 'loaded', dropped: fitted.dropped };
  };
}

/** A fn a load had no room for, as its refusal says it. */
function fullRefusal(name: QualifiedName, cap: ToolCap | undefined): FnRefusal {
  const max = cap === undefined ? '' : ` (${String(cap.max)} fns at most)`;
  return { fn: name, code: TOOLS_FULL, reason: `your tools are full${max}: drop fns you are done with (hub/fns_drop), then load it again` };
}

/** Index hits of one kind for a session's systems, only those its person may see. */
async function hits(deps: HubFnDeps, { session, access }: Asker, kind: IndexedKind, query: string, limit: number | undefined) {
  return deps.search().search({
    text: query, kinds: [kind], limit: limit ?? DEFAULT_LIMIT, systems: searchSystems(session),
    keep: keepSeen(access, { context: (name) => deps.catalog().context(name), type: (name) => deps.catalog().type(name) }, session.id),
  });
}

/** The cards of some fns, as the prompt shows them (a fn gone meanwhile has none). */
async function viewsOf(deps: Pick<HubFnDeps, 'views'>, names: readonly QualifiedName[]): Promise<FnView[]> {
  return (await Promise.all(names.map((name) => deps.views().view(name)))).flatMap((view) => (view === undefined ? [] : [view]));
}

/** Names the agent gave, split into well-formed qualified names and the rest. */
function names(given: readonly string[]): { valid: QualifiedName[]; invalid: string[] } {
  const valid: QualifiedName[] = [];
  const invalid: string[] = [];
  for (const name of given) {
    const parsed = QualifiedName.safeParse(name);
    if (parsed.success) { valid.push(parsed.data); } else { invalid.push(name); }
  }
  return { valid, invalid };
}

/** The error code of a crawl refused because no decision model can be used now. */
export const NO_DECISION_MODEL = 'no-decision-model';

/** What a crawl's decide calls are recorded as (`ModelSite.purpose`), on the crawl's run. */
export const CONTEXT_CRAWL_PURPOSE = 'ctx_crawl';

/** Whether the asker may load a context item by name now: switched on, of a system the session uses, and visible to them. */
async function mayLoad(deps: Pick<HubFnDeps, 'catalog'>, { session, access }: Asker, record: ContextRecord): Promise<boolean> {
  return modelSeesContext(record) && allowsSystem(session, record.system) && seesContextNamed(access, (name) => deps.catalog().context(name), record.name, session.id);
}

/**
 * The context names an agent gave that it may load (`name: description`, as a listed line or a choice reads, means
 * the name), and the rest refused with the closest names it knows.
 */
async function askedContext(deps: HubFnDeps, asker: Asker, ctx: HubFnCtx, given: readonly string[]): Promise<{ asked: QualifiedName[]; refused: LoadContextResult['refused'] }> {
  // every line looked up at once (a refused one searches for the closest names), then sorted in the order given
  const looked = await mapConcurrent(given, async (line) => {
    const name = QualifiedName.safeParse(line.split(/:\s/, 1)[0]?.trim() ?? line);
    const record = name.success ? await deps.catalog().context(name.data) : undefined;
    if (record !== undefined && await mayLoad(deps, asker, record)) return { asked: record.name };
    return { refused: { context: line, reason: name.success ? 'no context you can load has that name' : 'not a qualified name (system/name)', closest: await closestContext(deps, asker, ctx, line) } };
  });
  return { asked: looked.flatMap((one) => ('asked' in one ? [one.asked] : [])), refused: looked.flatMap((one) => ('refused' in one ? [one.refused] : [])) };
}

/**
 * Load context into the asker's session as `hub/ctx_load` does: each name with what it imports (a switched-off or
 * unseen item left out), and the fns they bring into its tools; a brought fn that can't be added is reported with what
 * blocks it, one that reads as missing (unseen, not for the model) left out.
 */
async function loadIntoSession(deps: HubFnDeps, asker: Asker, names: readonly QualifiedName[]): Promise<{ loaded: QualifiedName[]; records: ContextRecord[]; brought: QualifiedName[]; fnsRefused: FnRefusal[]; dropped: QualifiedName[] }> {
  const { session, access } = asker;
  const lookup = (name: QualifiedName) => deps.catalog().context(name);
  const loaded: QualifiedName[] = [];
  const records: ContextRecord[] = [];
  for (const name of await withImports(deps.catalog(), names)) {
    const parsed = QualifiedName.safeParse(name);
    const record = parsed.success ? await lookup(parsed.data) : undefined;
    if (parsed.success && record !== undefined && modelSeesContext(record) && allowsSystem(session, splitName(parsed.data).system) && await seesContextNamed(access, lookup, parsed.data, session.id)) {
      loaded.push(parsed.data);
      records.push(record);
    }
  }
  const brought: QualifiedName[] = [];
  const fnsRefused: FnRefusal[] = [];
  for (const name of broughtFns(records)) {
    const blocked = fnRefusal(await deps.catalog().fn(name), session, access);
    if (blocked === undefined) { brought.push(name); } else if (!readsAsMissing(blocked)) { fnsRefused.push(refusalOf(name, blocked)); }
  }
  let added = brought;
  let dropped: QualifiedName[] = [];
  if (loaded.length > 0) {
    // read again: a fns_load in the same step may have changed the tools meanwhile
    const now = (await deps.store().table('sessions').get(session.id)) ?? session;
    // the brought fns take room as loaded ones do (`fitTools`): those that don't fit are refused as tools-full
    const fitted = fitTools(now.tools, brought, asker.cap);
    added = fitted.added;
    dropped = fitted.dropped;
    fnsRefused.push(...fitted.full.map((name) => fullRefusal(name, asker.cap)));
    await deps.sessions().load(session.id, {
      context: [...new Set([...now.context, ...loaded])], ...(brought.length === 0 ? {} : { tools: fitted.tools }),
    });
  }
  return { loaded, records, brought: added, fnsRefused, dropped };
}

/** How many kept hits of each kind a `load` search decision loads when the hub's setting isn't given (tests). */
const DEFAULT_SEARCH_LOAD_MAX = 5;

/** What `hub/fns_search` tells the model it loaded. */
export const SEARCH_LOADED_NOTE = 'Loaded for you because the hub\'s search decision kept them: the fns can be called from your next step, and the context is in your prompt from your next step (with the fns it brings). Don\'t load them again.';

/**
 * The page of a search whose decision's action is `load` (`SearchFiltered.action`, not failed), with the best kept
 * hits of that kind loaded into the asker's session, up to `max` of each, as `hub/fns_load` and `hub/ctx_load` load
 * them: a fn the session may use joins its tools; a context item loads with its imports and the fns it brings. What
 * the session has loaded already is left as it is. The page says what was loaded (`loaded`), so the model doesn't load
 * it again.
 */
export async function loadKept(deps: HubFnDeps, asker: Asker, page: FnSearchPage, max: number): Promise<FnSearchPage> {
  const kinds = new Set((page.filtered ?? []).filter((f) => f.action === 'load' && f.failed === undefined).map((f) => f.item));
  if (kinds.size === 0 || max === 0) return page;
  const { access } = asker;
  // read again: a load in the same step may have changed the session meanwhile
  const row = await deps.store().table('sessions').get(asker.session.id);
  const session = row === undefined ? asker.session : await runningChat(deps.store(), row);
  const fns: QualifiedName[] = [];
  const dropped: QualifiedName[] = [];
  if (kinds.has('fn')) {
    for (const hit of page.items) {
      if (fns.length >= max) break;
      if (hit.item !== 'fn' || session.tools.includes(hit.name) || fns.includes(hit.name)) continue;
      if (fnRefusal(await deps.catalog().fn(hit.name), session, access) === undefined) fns.push(hit.name);
    }
    if (fns.length > 0) {
      const fitted = fitTools(session.tools, fns, asker.cap);
      fns.splice(0, fns.length, ...fitted.added);
      dropped.push(...fitted.dropped);
      await deps.sessions().load(session.id, { tools: fitted.tools });
    }
  }
  const names = kinds.has('context')
    ? [...new Set(page.items.filter((hit) => hit.item === 'context' && inPromptAs(hit.name, session) === undefined).map((hit) => hit.name))].slice(0, max)
    : [];
  const context = names.length === 0 ? undefined : await loadIntoSession(deps, { session, access, cap: asker.cap }, names);
  dropped.push(...(context?.dropped ?? []));
  const loaded = { fns: [...fns, ...(context?.brought ?? []).filter((name) => !fns.includes(name))], context: context?.loaded ?? [] };
  if (loaded.fns.length + loaded.context.length === 0) return page;
  const gone = [...new Set(dropped)].filter((name) => !loaded.fns.includes(name));
  const note = gone.length === 0 ? SEARCH_LOADED_NOTE : `${SEARCH_LOADED_NOTE} To make room, these were taken out of your tools (loaded longest ago): load one again before you call it: ${gone.join(', ')}.`;
  return { ...page, loaded: { ...loaded, note } };
}

/** Whether a context item is in a session's prompt already: in its agent's injected section, or loaded in the chat. */
export function inPromptAs(name: QualifiedName, session: Pick<Session, 'context' | 'fixed'>): 'injected' | 'loaded' | undefined {
  if (session.fixed?.injected.includes(name) === true) return 'injected';
  return session.context.includes(name) ? 'loaded' : undefined;
}

/**
 * A search page with each context hit that is in the session's prompt already marked so (`inPrompt`), what the page
 * itself loaded included, so the model doesn't load it again.
 */
export function markInPrompt(page: FnSearchPage, session: Pick<Session, 'context' | 'fixed'>): FnSearchPage {
  const now = { context: [...session.context, ...(page.loaded?.context ?? [])], fixed: session.fixed };
  return {
    ...page,
    items: page.items.map((hit) => {
      const where = hit.item === 'context' ? inPromptAs(hit.name, now) : undefined;
      return where === undefined ? hit : { ...hit, inPrompt: where };
    }),
  };
}

/** Register the hub fns. */
export function registerHubFns(fns: HubFns, deps: HubFnDeps): void {

  fns.register(hub.fns.fns_load, async (args, ctx): Promise<LoadFnsResult> => {
    const asker = await askerOf(deps, ctx);
    const { valid, invalid } = names(args.fns);
    const refused: FnRefusal[] = invalid.map((fn) => ({ fn, code: 'not-a-name', reason: 'not the name of a fn' }));
    const { loaded, refused: blocked } = await loadable(deps, asker, valid);
    refused.push(...blocked);
    if (loaded.length === 0) return { loaded, refused, cards: loadedFnsCards([], refused) };
    // within the agent's cap, or a fn said to be loaded never reaches the model: the ones loaded longest ago make room
    const fitted = await loadFns(deps, asker, loaded);
    refused.push(...fitted.full.map((name) => fullRefusal(name, asker.cap)));
    return {
      loaded: fitted.added, refused, ...(fitted.dropped.length === 0 ? {} : { dropped: fitted.dropped }),
      cards: loadedFnsCards(await viewsOf(deps, fitted.added), refused, fitted.dropped),
    };
  });

  fns.register(hub.fns.fns_drop, async (args, ctx) => {
    const { session } = await askerOf(deps, ctx);
    const drop = new Set<string>(args.fns);
    const dropped = session.tools.filter((fn) => drop.has(fn));
    if (dropped.length > 0) { await deps.sessions().load(session.id, { tools: session.tools.filter((fn) => !drop.has(fn)) }); }
    return { dropped };
  });

  fns.register(hub.fns.ctx_drop, async (args, ctx) => {
    const { session } = await askerOf(deps, ctx);
    const drop = new Set<string>(args.context.map((line) => line.split(/:\s/, 1)[0]?.trim() ?? line));
    const dropped = session.context.filter((name) => drop.has(name));
    if (dropped.length > 0) { await deps.sessions().load(session.id, { context: session.context.filter((name) => !drop.has(name)) }); }
    return { dropped };
  });

  fns.register(hub.fns.ctx_load, async (args, ctx): Promise<LoadContextResult> => {
    const asker = await askerOf(deps, ctx);
    const { asked, refused } = await askedContext(deps, asker, ctx, args.context);
    const { loaded, records, brought, fnsRefused, dropped } = await loadIntoSession(deps, asker, asked);
    void deps.insight?.().usage.bump('loaded', loaded);
    return { loaded, fns: brought, fnsRefused, refused, cards: loadedContextCards(records, { added: brought, blocked: fnsRefused }, refused, dropped) };
  });

  fns.register(hub.fns.ctx_crawl, async (args, ctx): Promise<ContextCrawlResult> => {
    const asker = await askerOf(deps, ctx);
    const plan = ContextCrawlArgs.parse(args);
    // the catalog keeps it unavailable while the decide role has no model; one that can't be used now fails here
    const model = await deps.decider().model();
    if ('problem' in model) throw new RunRefused(fnError('caller', model.problem, NO_DECISION_MODEL));
    const { asked, refused } = await askedContext(deps, asker, ctx, plan.context);
    // the crawl's trace, saved with its run, so the chat's answer can show the crawl
    const run = ctx.request.run;
    const traced = deps.insight?.().tracer.realCrawl(run.user.id, { run: run.id, session: run.session, turn: run.turn, text: plan.guidance });
    if (traced !== undefined) {
      traced.trace.crawl = {
        starts: [...asked], stop: { reason: 'complete' }, maxDepth: plan.maxDepth, maxDecisions: plan.maxDecisions, maxTokens: plan.maxTokens, threshold: model.threshold, model: model.model,
        depth: 0, decisions: 0, tokens: 0, ms: 0, cost: 0,
      };
    }
    const outcome = await new ContextCrawler({ catalog: deps.catalog(), decider: deps.decider(), usable: (record) => mayLoad(deps, asker, record) }).crawl({
      start: asked, guidance: plan.guidance, maxDepth: plan.maxDepth, maxDecisions: plan.maxDecisions, maxTokens: plan.maxTokens,
      model, site: { purpose: CONTEXT_CRAWL_PURPOSE, run: ctx.request.run.id, attribution: { op: 'crawl', actor: ctx.request.run.user.id } }, signal: ctx.signal, onStep: traced?.onStep,
    });
    if (traced?.trace.crawl !== undefined) {
      traced.trace.crawl = { ...traced.trace.crawl, stop: outcome.stop, depth: outcome.depth, decisions: outcome.decisions, tokens: outcome.tokens, cost: traced.trace.cost };
      await deps.insight?.().tracer.save(traced.finish());
    }
    void deps.insight?.().usage.bump('crawled', outcome.taken.map((item) => item.name));
    // what it took loads as hub/ctx_load loads it, unless only its metadata was asked for
    const load = plan.metadataOnly ? undefined : await loadIntoSession(deps, asker, outcome.taken.map((item) => item.name));
    if (load !== undefined) void deps.insight?.().usage.bump('loaded', load.loaded);
    const brought = load?.brought ?? [];
    const fnsRefused = load?.fnsRefused ?? [];
    const crawled = outcome.taken.map(({ record, ...item }): CrawledContext => (plan.metadataOnly || record.decl.content === undefined ? item : { ...item, content: record.decl.content }));
    return {
      loaded: load?.loaded ?? [], fns: brought, fnsRefused, refused, crawled, skipped: [...outcome.skipped], stop: outcome.stop,
      depth: outcome.depth, decisions: outcome.decisions, tokens: outcome.tokens, calls: [...outcome.calls], metadataOnly: plan.metadataOnly,
      cards: [crawledContextCards({
        taken: outcome.taken, skipped: outcome.skipped, stop: outcome.stop, decisions: outcome.decisions, tokens: outcome.tokens,
        loaded: load !== undefined, brought: { added: brought, blocked: fnsRefused }, refused,
      }), droppedFnsCard(load?.dropped ?? [])].filter((part) => part !== '').join('\n'),
    };
  });

  fns.register(hub.fns.search_resources, async (args, ctx) => {
    const roots = args.roots;
    const found = await hits(deps, await askerOf(deps, ctx), 'section', args.query, args.limit);
    return found
      .map((hit) => ({ hit, at: parseSectionIndexKey(hit.key) }))
      .filter(({ at }) => roots === undefined || roots.some((root) => at.uri.startsWith(root)))
      .map(({ hit, at }) => ({
        uri: at.uri, ...('section' in at ? { section: at.section } : {}),
        title: hit.text.split('\n', 1)[0]?.slice(0, 120) ?? at.uri, preview: clipMarked(hit.text, PREVIEW, { atWord: true, rest: 'read the section with hub/resource_read' }), rank: hit.rank,
      }));
  });

  /**
   * The one search for the model, fns or context: in a session only its systems' items, through a hub MCP only what it
   * exposes. The admin's search decision for the item kind the query asks for judges its hits (fns for
   * `hub/fns_search`, context for `hub/ctx_search`), and one whose action is `load` loads the best kept hits.
   */
  const searchForModel = async (query: FnSearchQuery, ctx: HubFnCtx): Promise<ModelSearchPage> => {
    const actor = ctx.request.run.user.id;
    const id = ctx.request.run.session;
    const [session, scope, access] = await Promise.all([
      id === undefined ? undefined : deps.store().table('sessions').get(id).then((row) => (row === undefined ? undefined : runningChat(deps.store(), row))),
      deps.mcpScope === undefined ? undefined : deps.mcpScope(ctx.request.run.caller),
      deps.access(actor),
    ]);
    // in a session only its systems' items (a subagent's: only the fns its lists allow); through a hub MCP only what it exposes
    const keep = (item: SearchItemKind, name: QualifiedName): boolean => (session === undefined || (allowsSystem(session, splitName(name).system) && (item !== 'fn' || allowsFn(session, name))))
      && (scope === undefined || (item === 'fn' ? scope.fns.has(name) : scope.context.has(name)));
    // the model sees what it can't use too, each hit marked with what blocks it, unless it asks for usable ones only;
    // never a fn not for the model; the admin's search decisions judge hits against the turn's latest user message
    const latest = await latestUserText(deps.store(), id);
    const page = await deps.fns().search.search({ ...query, available: query.available ?? false }, {
      actor, access, keep, forModel: true, run: ctx.request.run.id, ...(latest === undefined ? {} : { latest }),
    });
    // a context search is saved as a trace (what it kept, what the decision dropped) and its hits counted as found
    if (query.items?.length === 1 && query.items[0] === 'context' && (query.text ?? '').trim() !== '' && deps.insight !== undefined) {
      const insight = deps.insight();
      const run = ctx.request.run;
      await insight.tracer.realSearch(actor, { run: run.id, session: run.session, turn: run.turn, text: query.text ?? '' }, page).catch(() => undefined);
      void insight.usage.bump('searched', page.items.filter((hit) => hit.item === 'context').map((hit) => hit.name));
    }
    // a search decision whose action is `load` has the best kept hits loaded into the chat
    // each context hit already in front of the model says so: injected into its instructions, or loaded in the chat
    // each hit without its per-index scores (`ModelSearchPage`): rank, similarity and matched say what the model needs
    return modelSearchPage(session === undefined ? page : markInPrompt(await loadKept(deps, { session, access, cap: await toolCapOf(deps, ctx.request.run, session) }, page, deps.searchLoadMax ?? DEFAULT_SEARCH_LOAD_MAX), session));
  };

  // fns only: context is `hub/ctx_search`'s
  // names in any spelling the model has for them (`hub__make_llm`, `hub/make_llm`, only `make_llm`) are read back as
  // fns; those that mean none are said so with the rest the search missed
  fns.register(hub.fns.fns_search, async (args, ctx) => {
    const asked = FnSearchArgs.parse(args);
    if (asked.names === undefined) return searchForModel(fnsSearchQuery(asked), ctx);
    const store = deps.store();
    const systems = [HUB_SYSTEM, ...(await allRows(store.table('systems'))).map((row) => row.name)];
    const registry = (await deps.catalog().modelNames?.())?.index ?? RULE_ONLY_NAMES;
    const read = await resolveFnNames({ store, systems, registry }, asked.names);
    const page: ModelSearchPage = read.names.length === 0 ? { items: [] } : await searchForModel(fnsSearchQuery(asked, read.names), ctx);
    const missing = [...read.unknown, ...(page.missing?.names ?? [])];
    return missing.length === 0 ? page : { ...page, missing: { names: missing, note: missingNote(missing, ['fn']) } };
  });

  // context only (guides, memories, pieces of files), by origin, a memory's scope and tags
  // the plan agent's chat searches only the context its research may (`Session.plan.sources`): these groups and those
  // under them, or none
  fns.register(hub.fns.ctx_search, async (args, ctx) => {
    const query = ctxSearchQuery(CtxSearchArgs.parse(args));
    const id = ctx.request.run.session;
    const sources = id === undefined ? undefined : (await deps.store().table('sessions').get(id))?.plan?.sources;
    if (sources !== undefined && 'context' in sources && sources.context === 'none') {
      throw new RunRefused(fnError('caller', 'Context search is off for this research: read with your read fns and stage what you find.', 'plan-research-sources'));
    }
    if (sources === undefined || !('groups' in sources)) return searchForModel(query, ctx);
    const within = (group: string): boolean => sources.groups.some((allowed) => group === allowed || group.startsWith(`${allowed}/`));
    const asked = (query.groups ?? []).filter(within);
    return searchForModel({ ...query, groups: asked.length > 0 ? asked : [...sources.groups] }, ctx);
  });

  fns.register(hub.fns.fns_examples, async (args, ctx) => {
    const actor = ctx.request.run.user.id;
    return deps.fns().examples.page(FnExamplesQuery.parse(args), { actor, access: await deps.access(actor) });
  });

  fns.register(hub.fns.fns_get, async (args, ctx) => {
    const name = QualifiedName.safeParse(args.fn);
    const access = await deps.access(ctx.request.run.user.id);
    const fn = name.success ? await deps.catalog().fn(name.data) : undefined;
    if (fn === undefined || !access.seesFn(fn)) throw new InvalidArgs(`no such fn: ${args.fn}`);
    const versions = await itemVersionCount(deps.store(), fn.system, 'fns', fn.name);
    const owner = fn.origin === 'runtime' ? (await deps.sharing().sharing({ kind: 'fn', fn: fn.name })).owner : undefined;
    // what blocks it, as fns_search's hits say it: the availability's own words, else an account to connect
    const blocked = unavailableBlock(fn, access);
    return {
      fn: fn.name, kind: fn.decl.kind, description: fn.decl.description,
      ...(fn.decl.instructions === undefined ? {} : { instructions: instructionsFor(fn.name, fn.decl.instructions) ?? fn.decl.instructions }),
      ...(fn.decl.payload === undefined ? {} : { payload: fn.decl.payload }),
      version: Math.max(1, versions), ...(owner === undefined ? {} : { owner }),
      ...(fn.decl.routing === undefined ? {} : { routing: fn.decl.routing }),
      args: fn.decl.args, returns: fn.decl.returns, ...(fn.decl.live === undefined ? {} : { live: fn.decl.live }),
      available: blocked === undefined, ...(blocked === undefined ? {} : { blocked }),
    };
  });

  fns.register(hub.fns.fns_save, async (args, ctx) => {
    const kind = QualifiedName.safeParse(args.kind);
    if (!kind.success) throw new InvalidArgs([{ path: 'kind', message: 'a kind is a qualified name, like input/form' }]);
    const system = SystemName.parse(splitName(kind.data).system);
    // only the kind's own system saves fns of it: the hub fn's caller is a run of that system
    const parent = ctx.request.run.parent === undefined ? undefined : await deps.store().table('runs').get(ctx.request.run.parent);
    if (parent?.system !== system) throw new RunRefused(fnError('caller', `only ${system} may save fns of ${kind.data}`, 'not-your-kind'));
    const name = qualify(system, args.name);
    const [existing, kindRecord] = await Promise.all([deps.catalog().fn(name), deps.catalog().kind(kind.data)]);
    if (existing !== undefined && args.replace !== true) throw new RunRefused(fnError('caller', `${name} is taken: pick another name, or save over it with replace`, SAVE_FN_TAKEN));
    if (existing?.origin === 'contract') throw new RunRefused(fnError('caller', `${name} is one of ${system}'s own fns and can't be saved over`, SAVE_FN_TAKEN));
    // saving over a fn changes it for everyone it is shared with: only its owner or an admin may (as removing it)
    const user = ctx.request.run.user;
    const owner = existing === undefined ? undefined : (await deps.sharing().sharing({ kind: 'fn', fn: name })).owner;
    if (owner !== undefined && owner !== user.id && user.role !== 'admin') throw new RunRefused(fnError('caller', `${name} is not ${user.name}'s: only its owner or an admin may save over it`, 'not-yours'));
    await checkDeclared(deps, parent, { thing: 'fns', action: existing === undefined ? 'create' : 'update', kind: kind.data });
    const person = user.id;
    if (kind.data === HOOK_KIND) await checkHookRules(deps, person, args.payload);
    const decl: FnDecl = {
      name: args.name, description: args.description, ...(args.instructions === undefined ? {} : { instructions: args.instructions }), kind: kind.data, payload: args.payload,
      // its kind works out the signature from the payload
      args: { name: 'any' }, returns: { name: 'any' }, deps: [], handlers: {}, progress: { type: 'none' },
      operations: { cancel: true, pause: false, undo: false, background: false }, display: 'card', limits: {}, visibility: 'both', tags: args.tags ?? [],
      ...(args.examples === undefined ? {} : { examples: args.examples.map(keptExample) }),
      ...(args.routing === undefined ? {} : { routing: FnRouting.parse(args.routing) }),
      // a saved fn asks as its kind says every fn of it asks (a saved write query shows its preview)
      ...(kindRecord?.decl.approval === undefined ? {} : { approval: kindRecord.decl.approval }),
    };
    const report = await deps.catalog().declare(system, decl, person);
    const refused = report.refused[0];
    if (refused !== undefined) throw new InvalidArgs(refused.problems.join('; ') || `${name} was refused`);
    const share = args.share ?? (existing === undefined ? { visibility: 'private' as const, with: [] } : undefined);
    if (share !== undefined) await deps.sharing().own({ kind: 'fn', fn: name }, owner ?? person, share);
    // every save is a version of the fn (`itemVersions`, written with it), numbered from 1
    const version = Math.max(1, await itemVersionCount(deps.store(), system, 'fns', name));
    ctx.undoWith({ fn: name, version, created: existing === undefined });
    return { fn: name, version, created: existing === undefined };
  });
  // undoing a save puts back the version before it, or removes the fn it made; a fn saved again or removed since (its
  // newest version no longer the one this save made) is left as it is. A save undone, then the one before it, steps
  // back one version each: a version put back has the same declaration, so the next undo finds its own save newest.
  fns.registerUndo(hub.fns.fns_save, SavedFn, (payload, ctx) => undoSave(deps, payload, ctx));

  // a system removes a saved fn of its own kind, for its owner or an admin; undoing the run saves its last version again
  fns.register(hub.fns.fns_remove, async (args, ctx) => {
    const name = QualifiedName.safeParse(args.fn);
    const fn = name.success ? await deps.catalog().fn(name.data) : undefined;
    const person = ctx.request.run.user;
    if (fn === undefined || !(await deps.access(person.id)).seesFn(fn)) throw new InvalidArgs([{ path: 'fn', message: `no such fn: ${args.fn}` }]);
    const kind = fn.decl.kind === 'native' ? undefined : (await deps.catalog().kind(fn.decl.kind));
    // only the kind's own system removes fns of it: the hub fn's caller is a run of that system
    const parent = ctx.request.run.parent === undefined ? undefined : await deps.store().table('runs').get(ctx.request.run.parent);
    if (kind === undefined || parent?.system !== kind.system) throw new RunRefused(fnError('caller', `only the system that owns ${fn.name}'s kind may remove it`, 'not-your-kind'));
    if (fn.origin === 'contract') throw new RunRefused(fnError('caller', `${fn.name} is one of ${fn.system}'s own fns and can't be removed`, 'not-saved'));
    const { owner } = await deps.sharing().sharing({ kind: 'fn', fn: fn.name });
    if (owner !== person.id && person.role !== 'admin') throw new RunRefused(fnError('caller', `${fn.name} is not ${person.name}'s: only its owner or an admin may remove it`, 'not-yours'));
    await checkDeclared(deps, parent, { thing: 'fns', action: 'remove', kind: kind.name });
    const version = Math.max(1, await itemVersionCount(deps.store(), fn.system, 'fns', fn.name));
    const report = await deps.catalog().remove(fn.system, fn.name, person.id);
    const refused = report.refused[0];
    if (refused !== undefined) throw new RunRefused(fnError('caller', refused.problems.join('; '), 'refused'));
    ctx.undoWith({ fn: fn.name, version });
    return { fn: fn.name, version };
  });
  fns.registerUndo(hub.fns.fns_remove, RemovedFn, (payload, ctx) => undoRemove(deps, payload, ctx));

  // a system records, for the owner of a saved fn of its kind, that the fn's runs go ahead without asking: a yielding
  // allow policy of theirs matched by `via`, which any other policy that matches wins over; undone back to how it was
  fns.register(hub.fns.fns_allow_runs, async (args, ctx) => {
    const name = QualifiedName.safeParse(args.fn);
    const fn = name.success ? await deps.catalog().fn(name.data) : undefined;
    const person = ctx.request.run.user;
    if (fn === undefined || !(await deps.access(person.id)).seesFn(fn)) throw new InvalidArgs([{ path: 'fn', message: `no such fn: ${args.fn}` }]);
    const kind = fn.decl.kind === 'native' ? undefined : (await deps.catalog().kind(fn.decl.kind));
    // only the kind's own system decides this, for the fn's owner only: a run goes ahead as its owner
    const parent = ctx.request.run.parent === undefined ? undefined : await deps.store().table('runs').get(ctx.request.run.parent);
    if (kind === undefined || parent?.system !== kind.system) throw new RunRefused(fnError('caller', `only the system that owns ${fn.name}'s kind may let its runs go ahead`, 'not-your-kind'));
    if (fn.origin === 'contract') throw new RunRefused(fnError('caller', `${fn.name} is one of ${fn.system}'s own fns, with no owner to decide for`, 'not-saved'));
    const { owner } = await deps.sharing().sharing({ kind: 'fn', fn: fn.name });
    if (owner !== person.id) throw new RunRefused(fnError('caller', `${fn.name} is not ${person.name}'s: only its owner decides whether its runs ask`, 'not-yours'));
    const was = await setRunsAllowed(deps.store(), fn.name, person.id, args.allow, ctx.request.run.time.now);
    ctx.undoWith({ fn: fn.name, allowed: was });
    return { fn: fn.name, allowed: args.allow };
  });
  fns.registerUndo(hub.fns.fns_allow_runs, AllowedRuns, async (payload, ctx) => {
    const name = QualifiedName.parse(payload.fn);
    await setRunsAllowed(deps.store(), name, ctx.info.user.id, payload.allowed, ctx.info.time.now);
    return { status: 'undone', summary: payload.allowed ? `Runs of ${name} go ahead without asking again` : `Runs of ${name} ask again` };
  });

  // its runs are made by the hub for a system's own model calls (`RunService.systemWork`); it is never run itself
  fns.register(hub.fns.system_calls, () => Promise.reject(new RunRefused(fnError('caller', 'hub/system_calls is not called: the hub makes its runs itself', 'not-callable'))));

  const ask = hub.fns.ask_user;
  fns.register(ask, async (args, ctx) => {
    const run = await deps.store().table('runs').get(ctx.request.run.id);
    if (run === undefined) { throw new Error(`no run ${ctx.request.run.id}`); }
    const user = await askedPerson(deps.store(), run, ctx.request.run.user.id, args.user);
    const answer = await deps.handlers().askPerson({
      run, user, handler: 'ask_user', args: { question: args.question },
      decl: { description: args.question, args: wireType(ask.args), returns: wireType(ask.returns) },
    }, ctx.signal);
    if (!answer.ok) { throw new Error(answer.error.message); }
    return parseValue(ask.returns, answer.value);
  });
}

/** What undoing a save or a removal reads. */
export interface UndoDeps {
  readonly store: () => HubStore;
  readonly catalog: () => Pick<Catalog, 'fn' | 'declare' | 'remove'>;
}

/**
 * Undo a run of a fn save (`hub/fns_save`, `hub/llm_save`): put back the version before it, or remove the fn it made;
 * a fn saved again or removed since (its newest version no longer the one this save made) is left as it is.
 */
export async function undoSave(deps: UndoDeps, payload: { fn: string; version: number; created: boolean }, ctx: HubUndoCtx): Promise<UndoOutcome> {
  const name = QualifiedName.parse(payload.fn);
  const system = SystemName.parse(splitName(name).system);
  const versions = deps.store().table('itemVersions');
  const [saved, last] = await Promise.all([versions.get(itemVersionId(system, 'fns', name, payload.version)), latestItemVersion(deps.store(), system, 'fns', name)]);
  if (saved === undefined || last === undefined || last.change === 'removed') return { status: 'gone' };
  if (last.number !== saved.number && await declHash(last.decl) !== await declHash(saved.decl)) return { status: 'gone' };
  if (payload.created) {
    const report = await deps.catalog().remove(system, name, ctx.info.user.id);
    const refused = report.refused[0];
    if (refused !== undefined) return { status: 'failed', error: fnError('caller', `${name} could not be removed: ${refused.problems.join('; ')}`, 'refused') };
    return { status: 'undone', summary: `Removed ${name}, which the save made` };
  }
  const before = await versions.get(itemVersionId(system, 'fns', name, payload.version - 1));
  if (before === undefined || before.change === 'removed') return { status: 'gone' };
  const report = await deps.catalog().declare(system, FnDecl.parse(before.decl), ctx.info.user.id);
  const refused = report.refused[0];
  if (refused !== undefined) return { status: 'failed', error: fnError('caller', `${name} could not be put back: ${refused.problems.join('; ')}`, 'refused') };
  return { status: 'undone', summary: `Put back ${name} as it was (version ${String(payload.version - 1)})` };
}

/** Undo a run of a fn removal (`hub/fns_remove`, `hub/llm_remove`): save the fn's last version again, unless it is back already. */
export async function undoRemove(deps: UndoDeps, payload: { fn: string; version: number }, ctx: HubUndoCtx): Promise<UndoOutcome> {
  const name = QualifiedName.parse(payload.fn);
  const { system } = splitName(name);
  const last = await latestItemVersion(deps.store(), SystemName.parse(system), 'fns', name);
  // restored already, or saved again since: nothing of this removal is left to take back
  if (last?.change !== 'removed') return { status: 'gone' };
  if (await deps.catalog().fn(name) !== undefined) return { status: 'gone' };
  const report = await deps.catalog().declare(SystemName.parse(system), FnDecl.parse(last.decl), ctx.info.user.id);
  const refused = report.refused[0];
  if (refused !== undefined) return { status: 'failed', error: fnError('caller', `${name} could not be restored: ${refused.problems.join('; ')}`, 'refused') };
  return { status: 'undone', summary: `Restored ${name} (version ${String(payload.version)})` };
}

/** The error code of `hub/ask_user` naming someone it may not ask. */
export const NOT_ASKABLE = 'not-askable';

/**
 * Who `hub/ask_user` asks: the run's person when `given` is left out or names them, else another person in the run's
 * chat (an enabled user who is one of its participants), named by id, email or name (case does not matter). Anyone
 * else is refused: outside a chat only the run's person can be asked, and a run never reaches people outside its chat,
 * since only the chat's people see the question there.
 */
export async function askedPerson(store: HubStore, run: Run, person: ActorId, given: string | undefined): Promise<ActorId> {
  const wanted = given?.trim().toLowerCase();
  if (wanted === undefined || wanted === '' || wanted === person.toLowerCase()) { return person; }
  const refuse = (message: string): never => { throw new RunRefused(fnError('caller', message, NOT_ASKABLE)); };
  const session = run.session === undefined ? undefined : await store.table('sessions').get(run.session);
  const actors = store.table('actors');
  const users = async (roles: ReadonlyArray<Participant['role']>) => session === undefined ? [] : (await Promise.all(session.participants.filter((p) => roles.includes(p.role)).map((p) => actors.get(p.actor))))
    .flatMap((actor) => (actor?.kind === 'user' && !actor.disabled ? [actor] : []));
  // someone the chat is shared with only to read can't answer in it, so is never asked
  const people = await users(['owner', 'member']);
  const self = (await actors.get(person));
  if (self?.kind === 'user' && (self.email.toLowerCase() === wanted || self.name.toLowerCase() === wanted)) { return person; }
  if (session === undefined) { return refuse(`Outside a chat only ${self?.name ?? 'the run\'s person'} can be asked: leave user out.`); }
  const named = (actor: { id: string; email: string; name: string }) => actor.id.toLowerCase() === wanted || actor.email.toLowerCase() === wanted || actor.name.toLowerCase() === wanted;
  const reader = (await users(['viewer'])).find(named);
  if (reader !== undefined) { return refuse(`${reader.name} only reads this chat, so they can't be asked here. Ask someone who can send in it, or leave user out.`); }
  const byId = people.find((actor) => actor.id.toLowerCase() === wanted || actor.email.toLowerCase() === wanted);
  if (byId !== undefined) { return byId.id; }
  const byName = people.filter((actor) => actor.name.toLowerCase() === wanted);
  if (byName.length > 1) { return refuse(`More than one person in this chat is called ${given ?? ''}: name them by email (${byName.map((actor) => actor.email).join(', ')}).`); }
  if (byName[0] !== undefined) { return byName[0].id; }
  const others = people.filter((actor) => actor.id !== person).map((actor) => `${actor.name} (${actor.email})`);
  return refuse(`${given ?? ''} is not a person in this chat, and only the chat's people can be asked. ${others.length === 0 ? 'No one else is in it: leave user out to ask the person you are working for.' : `The others in it: ${others.join(', ')}.`}`);
}

/** Whether a policy is the owner's own "its runs go ahead" allow for a fn (`hub/fns_allow_runs`). */
function runsAllowedPolicy(policy: Policy, fn: QualifiedName, owner: ActorId): boolean {
  return policy.yields === true && policy.target.via === fn && policy.target.fn === undefined && 'actor' in policy.subject && policy.subject.actor === owner;
}

/**
 * Record whether the runs of `fn` go ahead without asking its owner: one yielding allow policy of theirs, matched by
 * the fn whose run made the call (`via`), added or removed. Gives whether it was allowed before.
 */
export async function setRunsAllowed(store: HubStore, fn: QualifiedName, owner: ActorId, allow: boolean, now: number): Promise<boolean> {
  const table = store.table('policies');
  const mine = (await allRows(table)).filter((policy) => runsAllowedPolicy(policy, fn, owner));
  const was = mine.length > 0;
  if (allow && !was) {
    await table.insert({
      id: mintId('policy'), description: `Runs of ${fn} go ahead without asking (its owner's choice)`, subject: { actor: owner }, target: { via: fn },
      decision: { effect: 'allow' }, priority: 0, createdBy: owner, createdAt: now, yields: true,
    });
  }
  if (!allow) { for (const policy of mine) await table.remove(policy.id); }
  return was;
}

/** The context items whose names or descriptions come closest to a name the model got wrong, from the hub's search. */
async function closestContext(deps: HubFnDeps, asker: Asker, ctx: HubFnCtx, given: string): Promise<QualifiedName[]> {
  const text = given.replace(/[/._:-]+/g, ' ').trim();
  if (text === '') return [];
  const page = await deps.fns().search.search({ text, items: ['context'], limit: 3 }, {
    actor: ctx.request.run.user.id, access: asker.access, keep: (_item, name) => allowsSystem(asker.session, splitName(name).system),
  });
  return page.items.map((hit) => hit.name);
}
