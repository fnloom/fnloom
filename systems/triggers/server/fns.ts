/**
 * The triggers system's chat fns, over the engine and the hub:
 *
 * - **make_trigger** has the authoring agent (`authoring.ts`) find the event in the catalog, load its type, and write
 *   `when` and the target's args from the words, tried on the event's sample; then saves it as save_trigger does
 *   (`save: false` gives the draft and its dry runs only).
 * - **save_trigger** checks a whole definition: each event pattern resolved through the catalog (`hub/events_catalog`,
 *   `hub/event_type`) to names the person may listen to, the payload type the programs are checked against kept with it
 *   (`on.payload`, `on.types`, `on.untrusted`), then the kind's own check, then `hub/fns_save`; a new version over an
 *   old one with `trigger`.
 * - **list**, **history**, **test** read; **pause**, **resume** and **allow_runs** save a new version (resume also resets
 *   the breaker); **remove** removes it with `hub/fns_remove` (its firings stay); **notify** tells its own person.
 *
 * "Let its runs go ahead without asking" is the person's own choice on the save card, and is refused when the target
 * deletes, when any event is about more than the person (unless they are an admin), or when an agent or chat target has
 * no spend cap: those are the cases where outside input could make it do harm.
 */
import { canonicalJsonText, fnOfModelNameByRule, Json, QualifiedName, splitName, type GinTypeDef, type InputProblem, type KindFnShape, type PreviewAnswer, type PreviewPart } from '@fnloom/core';
import { CallFailed, g, SAVE_FN_TAKEN, wireType, type Infer, type KindCheckCtx, type StoredFn, type SystemImpl } from '@fnloom/sdk';
import { kindRunLookups, type ProgramLookups } from '@fnloom/sdk/program';
import { AuthoringError } from '@fnloom/sdk/server';
import { ALLOW_RUNS_LABEL, triggers, type MakeArgs, type TriggersContract } from '../shared/index.ts';
import { TriggerPayload, TriggerView, type TestOutcome } from '../shared/types.ts';
import { authorTrigger, type AuthoredTrigger } from './authoring.ts';
import { isModelTarget, pausedNow, recordOf, type Clock, type Engine } from './engine.ts';
import { triggerProblems } from './kind.ts';
import { argsProgram, checkArgsProgram, literalArgs, whenProgram, WHEN_TIMEOUT } from './programs.ts';
import type { TriggersDb } from './store.ts';

type Impl = SystemImpl<TriggersContract['defs'], TriggersDb>;
type Fns = Impl['fns'];
type CtxOf<K extends keyof Fns> = Parameters<Fns[K]['run']>[1];
type View = TriggerView;
type StoredFnValue = Infer<typeof StoredFn>;

const KIND = triggers.kinds.trigger.name;
const NAME_CHARS = 48;
const NAME_TRIES = 20;
/** The target a trigger notifies with when none is given. */
export const NOTIFY_FN = triggers.fns.notify.name;

/** What the chat fns are built from. */
export interface TriggersFnsDeps {
  readonly engine: Engine;
  readonly clock: Clock;
}

/** Something a fn refused, in words. */
export class Refused extends Error {
  override readonly name = 'Refused';
}

/** Args that were wrong in a way their types can't say, by path. */
export class Invalid extends Error {
  override readonly name = 'Invalid';
  readonly problems: InputProblem[];
  constructor(problems: InputProblem[]) {
    super(problems.map((problem) => `${problem.path}: ${problem.message}`).join(' '));
    this.problems = problems;
  }
}

/** A run's hub reads: `hub/fns_get` and named types. */
interface Reads {
  readonly fns: { readonly getFn: (args: { fn: QualifiedName }) => PromiseLike<StoredFnValue> };
  readonly types: CtxOf<'save_trigger'>['types'];
}

/** A run that resolves events (`hub/event_type`, and `hub/events_catalog` for patterns). */
interface ReadsEvents extends Reads {
  readonly fns: Reads['fns'] & {
    readonly eventType: CtxOf<'save_trigger'>['fns']['eventType'];
    readonly catalog: CtxOf<'save_trigger'>['fns']['catalog'];
  };
}

/** A fn name as the model wrote it (qualified, or its tool spelling), or undefined. */
export function nameOf(raw: string): QualifiedName | undefined {
  const parsed = QualifiedName.safeParse(raw.includes('/') ? raw : fnOfModelNameByRule(raw) ?? raw);
  return parsed.success ? parsed.data : undefined;
}

/** A trigger's local name from words: lower case, `_` between words, at most `NAME_CHARS`. */
export function slugOf(words: string): string {
  const slug = words.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, NAME_CHARS).replace(/_+$/, '');
  return slug === '' ? 'trigger' : /^[a-z]/.test(slug) ? slug : `trigger_${slug}`;
}

/** A value as JSON, its absent optional fields left out, as the hub keeps it. */
export function jsonOf(value: unknown): Json {
  return Json.parse(JSON.parse(JSON.stringify(value ?? null)));
}

function isObject(value: unknown): value is { [key: string]: Json } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A fn's shape as the kind's check reads it, from `hub/fns_get` as the run's person; undefined when they can't see it. */
async function shapeOf(ctx: Pick<Reads, 'fns'>, name: QualifiedName): Promise<KindFnShape | undefined> {
  try {
    const stored = await ctx.fns.getFn({ fn: name });
    return stored.args === undefined || stored.returns === undefined ? undefined : { args: stored.args, returns: stored.returns, description: stored.description, mode: 'read' };
  } catch (error) {
    if (error instanceof CallFailed) return undefined;
    throw error;
  }
}

/** The kind's check context in a run: types and fns as the run's person sees them. */
function checkCtxOf(ctx: Reads): KindCheckCtx {
  return {
    type: async (name) => (await ctx.types.definitions([name])).types.find((type) => type.name === name)?.def,
    fn: (name) => shapeOf(ctx, name),
  };
}

/** Program lookups for a run: named types from the hub; the programs call no fns. */
function lookupsOf(ctx: Pick<Reads, 'types'>): ProgramLookups {
  return { types: (names) => ctx.types.definitions(names), fn: () => Promise.resolve(undefined) };
}

/** What a trigger's events resolve to: names, the shared payload type, hashes, untrusted fields and samples. */
export interface ResolvedEvents {
  readonly names: QualifiedName[];
  readonly payload?: GinTypeDef | undefined;
  readonly types: Record<string, string>;
  readonly untrusted: string[];
  readonly samples: Array<{ name: QualifiedName; payload: Json }>;
  /** Every event is about one person (theirs alone). */
  readonly forOnePerson: boolean;
}

/** Each pattern's events, as the person may listen to them, with their types; refused at `on.events` when one isn't. */
export async function resolveEvents(ctx: ReadsEvents, patterns: readonly string[]): Promise<ResolvedEvents> {
  const names: QualifiedName[] = [];
  for (const pattern of patterns) {
    if (!pattern.includes('*')) {
      const name = QualifiedName.safeParse(pattern);
      if (!name.success) throw new Invalid([{ path: 'on.events', message: `${pattern} is not an event name: hub/events_catalog lists them.` }]);
      names.push(name.data);
      continue;
    }
    const found = await ctx.fns.catalog({ events: [pattern] });
    if (found.types.length === 0) throw new Invalid([{ path: 'on.events', message: `${pattern} names no event you may listen to: hub/events_catalog lists them.` }]);
    for (const type of found.types) names.push(QualifiedName.parse(type.name));
  }
  const unique = [...new Set(names)];
  const payloads: string[] = [];
  const types: Record<string, string> = {};
  const untrusted = new Set<string>();
  const samples: ResolvedEvents['samples'] = [];
  let payload: GinTypeDef | undefined;
  let forOnePerson = true;
  for (const name of unique) {
    let type: Awaited<ReturnType<ReadsEvents['fns']['eventType']>>;
    try {
      type = await ctx.fns.eventType({ event: name });
    } catch (error) {
      if (!(error instanceof CallFailed)) throw error;
      throw new Invalid([{ path: 'on.events', message: `${name}: ${error.message}` }]);
    }
    if (!type.mayListen) throw new Invalid([{ path: 'on.events', message: `${name} is an event you may not listen to (an admin chose who may).` }]);
    if (type.status === 'gone') throw new Invalid([{ path: 'on.events', message: `${name} is no longer declared.` }]);
    types[name] = type.typeHash;
    for (const field of type.untrusted) untrusted.add(field);
    samples.push({ name, payload: jsonOf(type.sample) });
    payloads.push(canonicalJsonText(type.payload));
    payload ??= type.payload as unknown as GinTypeDef; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- a gin type as the hub gave it
    forOnePerson &&= type.forOnePerson;
  }
  const shared = payloads.every((one) => one === payloads[0]);
  return { names: unique, ...(shared && payload !== undefined ? { payload } : {}), types, untrusted: [...untrusted], samples, forOnePerson };
}

/** A definition as save_trigger was given it, read by the zod shapes (fixed args as a literal program). */
export function definitionOf(raw: Json, target?: { args: GinTypeDef }): TriggerPayload {
  const value = isObject(raw) ? { ...raw } : {};
  const action = isObject(value['do']) ? { ...value['do'] } : undefined;
  if (action !== undefined && action['args'] === undefined && action['fixed'] !== undefined && target !== undefined) {
    action['args'] = jsonOf(literalArgs(target.args as never, action['fixed'])); // eslint-disable-line @typescript-eslint/consistent-type-assertions -- a gin type as the hub gave it
    delete action['fixed'];
    value['do'] = action;
  }
  const parsed = TriggerPayload.safeParse(value);
  if (!parsed.success) throw new Invalid(parsed.error.issues.map((issue) => ({ path: issue.path.join('.') || 'definition', message: issue.message })));
  return parsed.data;
}

/** A definition with its events resolved and kept with it (`on.payload`, `on.types`, `on.untrusted`), checked as the kind will. */
export async function prepared(ctx: ReadsEvents, payload: TriggerPayload): Promise<{ payload: TriggerPayload; events: ResolvedEvents }> {
  const events = await resolveEvents(ctx, payload.on.events);
  const { payload: _old, types: _types, untrusted: _untrusted, ...on } = payload.on;
  const next = TriggerPayload.parse({
    ...payload,
    on: { ...on, ...(events.payload === undefined ? {} : { payload: events.payload }), types: events.types, ...(events.untrusted.length === 0 ? {} : { untrusted: events.untrusted }) },
  });
  const problems = await triggerProblems(next, checkCtxOf(ctx));
  if (problems.length > 0) throw new Invalid(problems.map((message) => ({ path: message.split(':')[0] ?? 'definition', message })));
  return { payload: next, events };
}

/** A trigger of the person's, as the hub keeps it; refused in words when there is none, or it is someone else's. */
async function ownTrigger(ctx: Pick<Reads, 'fns'>, raw: string, user: { id: string; name: string; role: string }, options: { admin?: boolean } = {}): Promise<{ name: QualifiedName; stored: StoredFnValue; payload: TriggerPayload }> {
  const name = nameOf(raw);
  const missing = `${raw} is not a trigger of the person's: ${triggers.fns.list.name} names theirs.`;
  if (name === undefined) throw new Invalid([{ path: 'trigger', message: missing }]);
  let stored: StoredFnValue;
  try {
    stored = await ctx.fns.getFn({ fn: name });
  } catch (error) {
    if (!(error instanceof CallFailed)) throw error;
    throw new Invalid([{ path: 'trigger', message: missing }]);
  }
  if (stored.kind !== KIND) throw new Invalid([{ path: 'trigger', message: `${name} is not a trigger (it is a fn of ${stored.kind}).` }]);
  if (stored.owner !== undefined && stored.owner !== user.id && !(options.admin === true && user.role === 'admin')) {
    throw new Refused(`${name} is not ${user.name}'s: a trigger runs as the person who made it, so only they change it.`);
  }
  const payload = TriggerPayload.safeParse(stored.payload);
  if (!payload.success) throw new Refused(`${name}'s payload doesn't read as a trigger: ${payload.error.issues.map((issue) => issue.message).join(' ')}`);
  return { name, stored, payload: payload.data };
}

/** The one-line description a trigger fn is saved with. */
function descriptionOf(payload: TriggerPayload): string {
  return `When ${payload.on.events.join(' or ')} happens${payload.on.whenAsked === undefined ? '' : ` and ${payload.on.whenAsked}`}, runs ${payload.do.fn}${payload.do.argsAsked === undefined ? '' : ` (${payload.do.argsAsked})`}.`;
}

/** Save a trigger fn as the run's person: a new one (under a free name) or a new version over one. */
async function save(ctx: { fns: { saveFn: CtxOf<'save_trigger'>['fns']['saveFn'] } }, payload: TriggerPayload, options: { local: string; replace: boolean; named: boolean }): Promise<{ fn: QualifiedName; version: number }> {
  const base = { kind: KIND, description: descriptionOf(payload), payload: jsonOf(payload), tags: ['triggers'] };
  for (let attempt = 1; attempt <= NAME_TRIES; attempt += 1) {
    const local = attempt === 1 ? options.local : `${options.local}_${String(attempt)}`;
    try {
      const saved = await ctx.fns.saveFn({ ...base, name: local, ...(options.replace ? { replace: true } : {}) });
      return { fn: QualifiedName.parse(saved.fn), version: saved.version };
    } catch (error) {
      if (!(error instanceof CallFailed)) throw error;
      const code = error.error.class === 'cancelled' ? undefined : error.error.code;
      if (code === SAVE_FN_TAKEN && !options.replace && !options.named) continue;
      if (code === SAVE_FN_TAKEN && options.named) throw new Invalid([{ path: 'name', message: `triggers/${local} is taken: give another name, or change that one with ${triggers.fns.save_trigger.name} and \`trigger\`.` }]);
      throw new Refused(`The hub didn't keep the trigger: ${error.message}`);
    }
  }
  throw new Refused(`Every name like triggers/${options.local} is taken: give the trigger a name.`);
}

/** A trigger as the chat's results and the pages show it. */
export function viewOf(name: QualifiedName, payload: TriggerPayload, input: { title?: string; now: number; stale?: string | undefined; broken?: string | undefined; last?: View['last'] }): View {
  const paused = pausedNow(payload, input.now) ? payload.paused : undefined;
  return TriggerView.parse({
    trigger: name, title: input.title ?? splitName(name).local.replace(/_/g, ' '), events: payload.on.events,
    when: payload.on.whenAsked ?? (payload.on.when === undefined ? 'on every one' : 'when its condition holds'),
    target: payload.do.fn, notify: payload.notify, mode: payload.window?.mode ?? 'each',
    ...(paused !== undefined ? { paused: { ...(paused.why === undefined ? {} : { why: paused.why }), ...(paused.until === undefined ? {} : { until: paused.until }) } } : input.broken === undefined ? {} : { paused: { why: input.broken } }),
    ...(input.stale === undefined ? {} : { stale: input.stale }),
    ...(payload.runsAllowed === undefined ? {} : { runsAllowed: true }),
    ...((payload.on.untrusted ?? []).length > 0 ? { outsideInput: true } : {}),
    ...(input.last === undefined ? {} : { last: input.last }),
  });
}

/** The words for when the person is told. */
const NOTIFY_WORDS = { always: 'after every firing', failed: 'only when a firing fails', never: 'never (every firing is still on its page)' } as const;

/** The choice the save card offers: an optional tick, so Approve alone leaves runs asking as before. */
export const ALLOW_RUNS_ASK = { type: wireType(g.optional(g.bool())), into: 'allowRuns', label: ALLOW_RUNS_LABEL } as const;

/** The save card: what it reacts to, what it runs as whom, when the person hears, and the offer to let runs go ahead. */
function savePreview(text: { title: string; what: string; target: string; notify: 'always' | 'failed' | 'never' }, user: { name: string }, approvals: 'wait' | 'refuse', allowRunsGiven: boolean): PreviewAnswer {
  if (allowRunsGiven) return { refused: 'allowRuns is the person\'s own choice, made on the approval card: leave it out.' };
  const parts: PreviewPart[] = [
    { type: 'text', text: `${text.what}\n\nIt runs **${text.target}** by itself, as **${user.name}**, in the background.` },
    {
      type: 'text',
      text: [
        `You are told ${NOTIFY_WORDS[text.notify]}.`,
        approvals === 'refuse'
          ? 'Nobody watches its runs: one that needs your approval is refused (an admin set it so), and you are told.'
          : `Nobody watches its runs: one that needs your approval waits for you. Tick "${ALLOW_RUNS_LABEL}" to let them go ahead instead; you can change that on its page.`,
      ].join(' '),
    },
  ];
  return { preview: { title: text.title, parts, irreversible: false }, ...(approvals === 'refuse' ? {} : { ask: ALLOW_RUNS_ASK }) };
}

/** Why a trigger's runs can't be let go ahead without asking, or nothing (`§ Approvals`). */
function allowRunsProblem(payload: TriggerPayload, events: ResolvedEvents, user: { role: string }, approvals: 'wait' | 'refuse', targetMode?: string): string | undefined {
  if (approvals === 'refuse') return 'An admin set runs that need approval to be refused, so they can\'t be let go ahead without asking.';
  if (targetMode === 'delete') return `${payload.do.fn} deletes things: its runs always ask.`;
  if (!events.forOnePerson && user.role !== 'admin') return 'It reacts to events other people can see too: its runs always ask, unless an admin makes it.';
  if (isModelTarget(payload.do.fn) && payload.limits.maxSpend === undefined) return 'It asks a model: give it a spend cap (limits.maxSpend) before letting its runs go ahead.';
  return undefined;
}

/** A fn's body, its refusals and wrong args turned into the run's outcome. */
async function guarded<C extends { fail: (cls: 'caller', message: string) => R; invalid: (problems: readonly InputProblem[]) => R }, R>(ctx: C, body: () => Promise<R>): Promise<R> {
  try {
    return await body();
  } catch (error) {
    if (error instanceof Invalid) return ctx.invalid(error.problems);
    if (error instanceof Refused) return ctx.fail('caller', error.message);
    throw error;
  }
}

/** How many triggers the person has, refused in words at the most. */
function roomFor(engine: Engine, user: { id: string }): void {
  const theirs = engine.triggers().filter((fn) => fn.owner === user.id).length;
  if (theirs >= engine.limits.perPerson) throw new Refused(`The person has ${String(theirs)} triggers, the most one person may have (${String(engine.limits.perPerson)}): remove one first (${triggers.fns.remove.name}).`);
}

/**
 * A dry run of a trigger on events: `when`, the check's args and the target's args, each with its problems. Calls
 * nothing: the check fn is a read but runs only when it fires (its result is the firing's).
 */
export async function dryRun(payload: TriggerPayload, events: ReadonlyArray<{ view: Parameters<ReturnType<typeof whenProgram>['run']>[0]['event'] }>, lookups: ProgramLookups, target: { args: GinTypeDef; returns: GinTypeDef } | undefined, check: { args: GinTypeDef } | undefined, trigger: { fn: QualifiedName; owner: string }): Promise<TestOutcome[]> {
  const out: TestOutcome[] = [];
  for (const { view } of events) {
    const problems: string[] = [];
    let when: boolean | undefined = true;
    if (payload.on.when !== undefined) {
      try { when = (await whenProgram(payload.on.when, payload.on.payload).run({ event: view }, lookups, { timeout: WHEN_TIMEOUT })) === true; } catch (error) {  
        when = undefined; problems.push(error instanceof Error ? error.message : String(error));
      }
    }
    let checkArgs: Json | undefined;
    if (payload.on.check !== undefined && check !== undefined) {
      try { checkArgs = await checkArgsProgram(payload.on.check.args, payload.on.payload, check.args as never).run({ event: view }, lookups); } catch (error) { // eslint-disable-line @typescript-eslint/consistent-type-assertions -- a stored gin program and its type
        problems.push(error instanceof Error ? error.message : String(error));
      }
    }
    let args: Json | undefined;
    if (target !== undefined) {
      try { args = await argsProgram(payload.do.args, payload.on.payload, target).run({ event: view, events: [view], trigger: { ...trigger, firings: 0 } }, lookups); } catch (error) {  
        problems.push(error instanceof Error ? error.message : String(error));
      }
    } else {
      problems.push(`${payload.do.fn} is not a fn its owner can run.`);
    }
    out.push({
      event: view.id, problems,
      ...(when === undefined ? {} : { when }),
      ...(payload.on.check === undefined ? {} : { check: { ...(checkArgs === undefined ? {} : { args: checkArgs }) } }),
      ...(args === undefined ? {} : { args }),
    });
  }
  return out;
}

/**
 * A dry run of a definition not saved yet (the builder's live preview): read and checked as save_trigger would, its
 * problems as one outcome when it doesn't read; else tried on the samples of its events (or `payload`), or on an event
 * by id. Calls nothing.
 */
async function draftTest(ctx: CtxOf<'test'>, raw: Json, args: { event?: string | undefined; payload?: unknown }, now: number): Promise<TestOutcome[]> {
  const doFn = isObject(raw) && isObject(raw['do']) && typeof raw['do']['fn'] === 'string' ? nameOf(raw['do']['fn']) : undefined;
  let ready: Awaited<ReturnType<typeof prepared>>;
  let target: { args: GinTypeDef; returns: GinTypeDef } | undefined;
  try {
    target = doFn === undefined ? undefined : await shapeOf(ctx, doFn);
    ready = await prepared(ctx, definitionOf(raw, target));
  } catch (error) {
    if (error instanceof Invalid) return [{ event: 'definition', problems: error.problems.map((problem) => `${problem.path}: ${problem.message}`) }];
    if (error instanceof Refused || error instanceof CallFailed) return [{ event: 'definition', problems: [error.message] }];
    throw error;
  }
  const views: Array<{ view: ReturnType<typeof sampleView> }> = [];
  const which = args.event ?? 'sample';
  if (which === 'sample' || args.payload !== undefined) {
    for (const sample of ready.events.samples.slice(0, 5)) views.push({ view: sampleView(sample.name, args.payload === undefined ? sample.payload : jsonOf(args.payload), now) });
  } else if (which === 'recent') {
    for (const name of ready.events.names.slice(0, 5)) {
      const type = await ctx.fns.eventType({ event: name, recent: 5 });
      for (const recent of type.recent ?? []) {
        const got = await ctx.fns.eventGet({ id: recent.id, fence: false });
        views.push({ view: { ...sampleView(QualifiedName.parse(got.name), jsonOf(got.payload ?? {}), got.at instanceof Date ? got.at.getTime() : Number(got.at)), id: got.id, title: got.title, depth: got.depth } });
      }
    }
  } else {
    const got = await ctx.fns.eventGet({ id: which, fence: false });
    views.push({ view: { ...sampleView(QualifiedName.parse(got.name), jsonOf(got.payload ?? {}), got.at instanceof Date ? got.at.getTime() : Number(got.at)), id: got.id, title: got.title, depth: got.depth } });
  }
  const checkShape = ready.payload.on.check === undefined ? undefined : await shapeOf(ctx, ready.payload.on.check.fn);
  return dryRun(ready.payload, views, lookupsOf(ctx), target, checkShape, { fn: QualifiedName.parse(`${triggers.name}/draft`), owner: ctx.run.user.id });
}

/** An event view made from a sample payload, as a dry run reads it. */
export function sampleView(name: QualifiedName, payload: Json, at: number): Parameters<ReturnType<typeof whenProgram>['run']>[0]['event'] {
  return { id: 'evt_sample', seq: 1, name, system: splitName(name).system as never, at, title: `A sample of ${name}`, depth: 0, sensitivity: 'normal', payload: isObject(payload) ? payload : {} }; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- a sample's made-up ids
}

/** Build the chat fns. */
export function triggersFns(deps: TriggersFnsDeps): Fns {
  const { engine, clock } = deps;

  /** Save a checked trigger, with the person's choice to let its runs go ahead. */
  const keep = async (ctx: CtxOf<'save_trigger'> | CtxOf<'make_trigger'>, payload: TriggerPayload, events: ResolvedEvents, input: { local: string; replace: boolean; named: boolean; allow: boolean }): Promise<View> => {
    const user = ctx.run.user;
    if (input.allow) {
      if (ctx.approved === undefined && ctx.run.caller !== user.id) throw new Invalid([{ path: 'allowRuns', message: 'allowRuns is the person\'s own choice, made on the approval card: leave it out.' }]);
      const problem = allowRunsProblem(payload, events, user, engine.limits.approvals);
      if (problem !== undefined) throw new Refused(problem);
    }
    const now = clock.now();
    const final = input.allow ? TriggerPayload.parse({ ...payload, runsAllowed: { at: now, by: user.id } }) : payload;
    const saved = await save(ctx, final, input);
    if (input.allow) {
      try { await ctx.fns.allowRuns({ fn: saved.fn, allow: true }); } catch (error) {
        if (!(error instanceof CallFailed)) throw error;
        throw new Refused(`The hub didn't record that ${saved.fn}'s runs go ahead: ${error.message}`);
      }
    }
    ctx.log.info('triggers.saved', { fn: saved.fn, target: final.do.fn, events: final.on.events.length, runsAllowed: input.allow });
    return viewOf(saved.fn, final, { now });
  };

  /** A pause, resume or allow-runs change saved over the old version. */
  const change = async (ctx: CtxOf<'pause'> | CtxOf<'resume'> | CtxOf<'allow_runs'>, own: Awaited<ReturnType<typeof ownTrigger>>, next: TriggerPayload): Promise<{ view: View; version: number }> => {
    await save(ctx, next, { local: splitName(own.name).local, replace: true, named: true });
    const state = await engine.store.state(own.name);
    return { view: viewOf(own.name, next, { now: clock.now(), stale: state.stale?.why, broken: state.broken?.why }), version: own.stored.version };
  };

  /** How the last firing of each trigger went, from the engine's rows. */
  const lastOf = async (name: QualifiedName): Promise<View['last'] | undefined> => {
    const page = await engine.store.db.selectFrom('trigger_firings').select('value').where('trigger', '=', name).where('status', 'not in', ['skipped', 'batched']).orderBy('created', 'desc').limit(1).execute();
    const row = page[0];
    if (row === undefined) return undefined;
    const record = recordOf((await engine.store.firing(String((row.value as { id?: string }).id))) ?? (row.value as never)); // eslint-disable-line @typescript-eslint/consistent-type-assertions -- a stored row
    return { at: record.at, status: record.status, ...(record.run === undefined ? {} : { run: record.run }), ...(record.summary === undefined ? {} : { summary: record.summary }) };
  };

  return {
    make_trigger: {
      run: (args, ctx) => guarded(ctx, async () => {
        const user = ctx.run.user;
        const saving = args.save !== false;
        if (saving) roomFor(engine, user);
        const allow = args.allowRuns === true;
        const targetName = args.fn === undefined ? NOTIFY_FN : nameOf(args.fn);
        if (targetName === undefined) throw new Invalid([{ path: 'fn', message: `${args.fn ?? ''} is not a fn's name: give it as your tools and search hits spell it.` }]);
        let target: StoredFnValue;
        try { target = await ctx.fns.getFn({ fn: targetName }); } catch (error) {
          if (!(error instanceof CallFailed)) throw error;
          throw new Invalid([{ path: 'fn', message: `${targetName} is not a fn the person can run (${error.message}): find it with hub/fns_search first.` }]);
        }
        if (target.args === undefined || target.returns === undefined) throw new Refused(`The hub gave no signature for ${targetName}, so its args can't be written.`);
        let authored: AuthoredTrigger | undefined;
        try {
          authored = await authorTrigger(ctx, { request: args.request, target: targetName, signature: { args: target.args, returns: target.returns }, lookups: lookupsOf(ctx) });
        } catch (error) {
          if (!(error instanceof AuthoringError)) throw error;
          const last = error.problems.length === 0 ? '' : ` Its last problems: ${error.problems.join(' ')}`;
          throw new Invalid([{ path: 'request', message: `No trigger could be written from these words: ${error.message}${last} Say more exactly which event, when, and what the fn gets.` }]);
        }
        if (authored === undefined) throw new Refused('No trigger was written from these words: say which event it reacts to, when, and what the fn gets.');
        const definition = TriggerPayload.parse({
          on: { events: authored.events, ...(authored.when === undefined ? {} : { when: authored.when, whenAsked: authored.whenAsked ?? args.request }) },
          do: { fn: targetName, args: authored.args, argsAsked: args.request },
          ...(args.notify === undefined ? {} : { notify: args.notify }),
          ...(isModelTarget(targetName) ? { limits: { maxSpend: engine.limits.agentMaxSpend } } : {}),
        });
        const ready = await prepared(ctx, definition);
        const tests = await dryRun(ready.payload, ready.events.samples.map((sample) => ({ view: sampleView(sample.name, sample.payload, clock.now()) })), lookupsOf(ctx), { args: target.args, returns: target.returns }, undefined, { fn: QualifiedName.parse(`${triggers.name}/draft`), owner: user.id });
        if (!saving) return ctx.done({ definition: jsonOf(ready.payload), tests });
        const view = await keep(ctx, ready.payload, ready.events, { local: slugOf(args.name ?? authored.name ?? args.request), replace: false, named: args.name !== undefined, allow });
        return ctx.done({ trigger: view, definition: jsonOf(ready.payload), tests }, { undo: { trigger: view.trigger } });
      }),
      undo: (payload) => Promise.resolve({ status: 'undone', summary: `${payload.trigger} is taken back with the save that made it, so it won't fire` }),
      preview: (args, ctx) => Promise.resolve(args.save === false ? { preview: { title: 'Write a trigger (a draft only)', parts: [{ type: 'text', text: args.request }], irreversible: false } } : savePreview({ title: `A trigger: ${args.request.slice(0, 80)}`, what: `It reacts when: ${args.request}`, target: args.fn ?? NOTIFY_FN, notify: args.notify ?? 'failed' }, ctx.user, engine.limits.approvals, args.allowRuns !== undefined)),
    },

    save_trigger: {
      run: (args, ctx) => guarded(ctx, async () => {
        const user = ctx.run.user;
        const own = args.trigger === undefined ? undefined : await ownTrigger(ctx, args.trigger, user);
        if (own === undefined) roomFor(engine, user);
        const raw = jsonOf(args.definition);
        const doFn = isObject(raw) && isObject(raw['do']) && typeof raw['do']['fn'] === 'string' ? nameOf(raw['do']['fn']) : undefined;
        const target = doFn === undefined ? undefined : await shapeOf(ctx, doFn);
        const ready = await prepared(ctx, definitionOf(raw, target));
        const view = await keep(ctx, ready.payload, ready.events, {
          local: own === undefined ? slugOf(args.name ?? splitName(ready.payload.do.fn).local) : splitName(own.name).local,
          replace: own !== undefined, named: own !== undefined || args.name !== undefined, allow: args.allowRuns === true,
        });
        return ctx.done(view, { undo: { trigger: view.trigger } });
      }),
      undo: (payload) => Promise.resolve({ status: 'undone', summary: `${payload.trigger} goes back with the save that made it` }),
      preview: (args, ctx) => {
        const raw = jsonOf(args.definition);
        const parsed = TriggerPayload.safeParse(raw);
        const events = parsed.success ? parsed.data.on.events.join(', ') : 'its events';
        const target = parsed.success ? parsed.data.do.fn : 'its fn';
        return Promise.resolve(savePreview({ title: `A trigger on ${events}`, what: `It reacts to **${events}**${parsed.success && parsed.data.on.whenAsked !== undefined ? `, only when ${parsed.data.on.whenAsked}` : ''}.`, target, notify: parsed.success ? parsed.data.notify : 'failed' }, ctx.user, engine.limits.approvals, args.allowRuns !== undefined));
      },
    },

    list: {
      run: async (args, ctx) => {
        const user = ctx.run.user;
        const now = clock.now();
        const items: View[] = [];
        for (const fn of engine.triggers().filter((one) => one.owner === user.id)) {
          const payload = TriggerPayload.parse(fn.payload);
          if (args.search !== undefined && !`${fn.fn} ${fn.title}`.toLowerCase().includes(args.search.toLowerCase())) continue;
          if (args.event !== undefined && !payload.on.events.includes(args.event)) continue;
          const state = await engine.store.state(fn.fn);
          const paused = pausedNow(payload, now) || state.broken !== undefined;
          if (args.paused !== undefined && args.paused !== paused) continue;
          items.push(viewOf(fn.fn, payload, { title: fn.title, now, stale: state.stale?.why, broken: state.broken?.why, last: await lastOf(fn.fn) }));
        }
        return ctx.done({ items });
      },
    },

    pause: {
      run: (args, ctx) => guarded(ctx, async () => {
        const own = await ownTrigger(ctx, args.trigger, ctx.run.user, { admin: true });
        const next = TriggerPayload.parse({ ...own.payload, paused: { at: clock.now(), by: ctx.run.user.id, ...(args.until === undefined ? {} : { until: args.until instanceof Date ? args.until.getTime() : Number(args.until) }), ...(args.why === undefined ? {} : { why: args.why }) } });
        const { view, version } = await change(ctx, own, next);
        return ctx.done(view, { undo: { trigger: own.name, version } });
      }),
      undo: (payload) => Promise.resolve({ status: 'undone', summary: `${payload.trigger} goes back to version ${String(payload.version)}` }),
    },

    resume: {
      run: (args, ctx) => guarded(ctx, async () => {
        const own = await ownTrigger(ctx, args.trigger, ctx.run.user, { admin: true });
        const { paused: _paused, ...rest } = own.payload;
        const next = TriggerPayload.parse(rest);
        await engine.resumed(own.name, ctx.run.user.id);
        const { view, version } = own.payload.paused === undefined
          ? { view: viewOf(own.name, own.payload, { now: clock.now() }), version: own.stored.version }
          : await change(ctx, own, next);
        return ctx.done(view, { undo: { trigger: own.name, version } });
      }),
      undo: (payload) => Promise.resolve({ status: 'undone', summary: `${payload.trigger} goes back to version ${String(payload.version)}` }),
    },

    allow_runs: {
      run: (args, ctx) => guarded(ctx, async () => {
        const own = await ownTrigger(ctx, args.trigger, ctx.run.user);
        if (ctx.run.caller !== ctx.run.user.id) throw new Refused(`Whether ${own.name}'s runs ask is the person's own choice, made on its page.`);
        if (args.allow) {
          const events = await resolveEvents(ctx, own.payload.on.events);
          const problem = allowRunsProblem(own.payload, events, ctx.run.user, engine.limits.approvals);
          if (problem !== undefined) throw new Refused(problem);
        }
        const { runsAllowed: _was, ...rest } = own.payload;
        const next = TriggerPayload.parse(args.allow ? { ...rest, runsAllowed: own.payload.runsAllowed ?? { at: clock.now(), by: ctx.run.user.id } } : rest);
        const { view, version } = await change(ctx, own, next);
        try { await ctx.fns.allowRuns({ fn: own.name, allow: args.allow }); } catch (error) {
          if (!(error instanceof CallFailed)) throw error;
          throw new Refused(`The hub didn't record whether ${own.name}'s runs ask: ${error.message}`);
        }
        return ctx.done(view, { undo: { trigger: own.name, version } });
      }),
      undo: (payload) => Promise.resolve({ status: 'undone', summary: `${payload.trigger} goes back to version ${String(payload.version)}, asking as it did before` }),
    },

    test: {
      run: (args, ctx) => guarded(ctx, async () => {
        if (args.definition !== undefined) return ctx.done({ outcomes: await draftTest(ctx, jsonOf(args.definition), args, clock.now()) });
        if (args.trigger === undefined) throw new Invalid([{ path: 'trigger', message: 'Name the trigger to test, or give its `definition`.' }]);
        const own = await ownTrigger(ctx, args.trigger, ctx.run.user);
        const payload = own.payload;
        const now = clock.now();
        const views: Array<{ view: ReturnType<typeof sampleView> }> = [];
        const which = args.event ?? 'sample';
        if (which === 'sample' || args.payload !== undefined) {
          for (const pattern of payload.on.events.filter((one) => !one.includes('*')).slice(0, 5)) {
            const name = QualifiedName.parse(pattern);
            const sample = args.payload === undefined ? jsonOf((await ctx.fns.eventType({ event: name })).sample) : jsonOf(args.payload);
            views.push({ view: sampleView(name, sample, now) });
          }
        } else if (which === 'recent') {
          for (const pattern of payload.on.events.filter((one) => !one.includes('*')).slice(0, 5)) {
            const type = await ctx.fns.eventType({ event: QualifiedName.parse(pattern), recent: 5 });
            for (const recent of type.recent ?? []) {
              const raw = await ctx.fns.eventGet({ id: recent.id, fence: false });
              views.push({ view: { ...sampleView(QualifiedName.parse(raw.name), jsonOf(raw.payload ?? {}), raw.at instanceof Date ? raw.at.getTime() : Number(raw.at)), id: raw.id, title: raw.title, depth: raw.depth } });  
            }
          }
          if (views.length === 0) throw new Refused('There are no recent events of its types the person may see: test it on the sample.');
        } else {
          const raw = await ctx.fns.eventGet({ id: which, fence: false });
          views.push({ view: { ...sampleView(QualifiedName.parse(raw.name), jsonOf(raw.payload ?? {}), raw.at instanceof Date ? raw.at.getTime() : Number(raw.at)), id: raw.id, title: raw.title, depth: raw.depth } });  
        }
        const lookups = lookupsOf(ctx);
        const targetShape = await shapeOf(ctx, payload.do.fn);
        const checkShape = payload.on.check === undefined ? undefined : await shapeOf(ctx, payload.on.check.fn);
        const outcomes = await dryRun(payload, views, lookups, targetShape, checkShape, { fn: own.name, owner: ctx.run.user.id });
        if (args.dryRun === false) {
          const fn = engine.known(own.name);
          const first = views[0]?.view;
          if (fn === undefined || first === undefined || first.id === 'evt_sample') throw new Refused('A real run needs a real event: test with `event: "recent"` or an event id.');
          const started = await engine.manual(fn, first.id);
          const outcome = outcomes[0];
          if (outcome !== undefined) outcomes[0] = { ...outcome, run: started };
        }
        return ctx.done({ outcomes });
      }),
    },

    history: {
      run: async (args, ctx) => {
        const filters = [
          ...(args.trigger === undefined ? [] : [{ field: 'trigger', op: 'is' as const, value: args.trigger }]),
          ...(args.status === undefined ? [] : [{ field: 'status', op: 'is' as const, value: args.status }]),
          ...(args.from === undefined ? [] : [{ field: 'at', op: '>=' as const, value: args.from instanceof Date ? args.from.getTime() : Number(args.from) }]),
          ...(args.to === undefined ? [] : [{ field: 'at', op: '<' as const, value: args.to instanceof Date ? args.to.getTime() : Number(args.to) }]),
        ];
        const page = await ctx.data.find(triggers.types.Firing, { query: { filters: filters as never, sort: [{ field: 'at', dir: 'desc' }], limit: 50 } }); // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the filters as the data query takes them
        return ctx.done({ items: page.items.map((record) => record.value), ...(page.cursor === undefined ? {} : { cursor: page.cursor }) });  
      },
    },

    remove: {
      run: (args, ctx) => guarded(ctx, async () => {
        const own = await ownTrigger(ctx, args.trigger, ctx.run.user);
        try {
          const removed = await ctx.fns.removeFn({ fn: own.name });
          if (own.payload.runsAllowed !== undefined) await ctx.fns.allowRuns({ fn: own.name, allow: false }).then(() => undefined, () => undefined);
          return ctx.done({ removed: own.name }, { undo: { trigger: own.name, version: removed.version } });
        } catch (error) {
          if (!(error instanceof CallFailed)) throw error;
          throw new Refused(`The hub didn't remove ${own.name}: ${error.message}`);
        }
      }),
      undo: (payload) => Promise.resolve({ status: 'undone', summary: `${payload.trigger} is back at version ${String(payload.version)}` }),
    },

    notify: {
      run: async (args, ctx) => {
        await ctx.notify({ title: args.title, body: args.body ?? '', tone: 'info' });
        return ctx.done({ sent: true });
      },
    },
  } satisfies Fns;
}

export { kindRunLookups };
export type { MakeArgs };
