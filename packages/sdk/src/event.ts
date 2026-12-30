/**
 * Declaring the events a system emits (`event()`, the contract's `events` section) and the ones it listens to
 * (`listens`, with `on` handlers in its implementation).
 *
 * ```ts
 * export const TaskStateChanged = g.obj({
 *   task: g.field(g.text(), { docs: 'The task record id (tasks/Task).' }),
 *   name: g.field(g.text(), { docs: 'The task name when it changed.' }),
 *   to: g.field(g.enum(TASK_STATES), { docs: 'The state after.' }),
 * });
 *
 * system('tasks', { description: '…', grants: { hub: ['events'] } }).with({
 *   events: {
 *     'task.state_changed': event({
 *       description: 'A task moved from one state to another. Fires once per change, whoever made it.',
 *       title: 'Task "{{name}}" is now {{to}}',
 *       payload: TaskStateChanged,
 *       audience: { record: { type: 'tasks/Task', field: 'task' } },
 *       sample: { task: 'rec_1', name: 'Write the release notes', to: 'done' },
 *     }),
 *   },
 *   listens: ['hub/run.settled'],
 * });
 * ```
 *
 * `event()` checks what it can as the contract is built: the payload is an object, the sample and examples fit it, and
 * every field the title, audience, subject, search and untrusted lists name is one of its fields, none of them a
 * secret. The contract checks names and families when the events join it. Code emits with `ctx.emit` (a quiet no-op
 * on a hub without events) and hears what it listens to in `on` handlers, at least once: `event.id` is the key.
 */
import {
  EventDecl, eventDeclProblems, EventLocalName, familyProblems, qualify, type EventAudienceDecl, type EventRate, type EventSensitivity, type EventSubject, type EventView, type QualifiedName,
} from '@fnloom/core';
import { encodeValue, parseValue, wireType, type GinType } from './gin.ts';
import { entriesOf } from './util.ts';

/** What `event()` takes: the declaration, its payload typed by its gin type. */
export interface EventInput<P> {
  /** What happened, when it fires and when it does not: written for agents and people, like a fn's description. */
  readonly description: string;
  /** One line over payload fields (`Task "{{name}}" is now {{to}}`), one level of dots, no code; rendered by the hub. */
  readonly title: string;
  /** The payload's gin type: a `g.obj` whose fields carry `docs`. Ids and short summaries, never bodies or secrets. */
  readonly payload: GinType<P>;
  /** A group for the catalog, like a fn's. */
  readonly group?: string;
  /** What it is about: a record of a type, or a run, chat, fn, … named by a payload field. */
  readonly subject?: EventSubject;
  /** Who may see one, judged when it is read or delivered (`EventAudienceDecl`). */
  readonly audience: EventAudienceDecl;
  /** `personal` for someone's mail, calendar or files; default `normal`. */
  readonly sensitivity?: EventSensitivity;
  /** Top-level text fields outsiders wrote (a mail subject, a file name), fenced whenever a model reads them. */
  readonly untrusted?: ReadonlyArray<keyof NoInfer<P> & string>;
  /** Text fields searched with the title, and whether to ask for vectors. */
  readonly search?: { readonly text: ReadonlyArray<keyof NoInfer<P> & string>; readonly embed: boolean };
  /**
   * One payload, checked against the type now: used to test hooks, preview the builder and document it. It never
   * widens the payload's type (`P` is the payload's alone), so an enum stays its values.
   */
  readonly sample: NoInfer<P>;
  readonly examples?: ReadonlyArray<{ readonly payload: NoInfer<P>; readonly note?: string }>;
  /** Whether it is on when the system first goes live (default on). */
  readonly default?: 'on' | 'off';
  /** The emits per minute it expects at most (default 600). */
  readonly rate?: EventRate;
  /** Also write an audit entry (kept with the `audit.systems` capability). */
  readonly audit?: boolean;
  /** Only admins may listen to it. */
  readonly listenable?: 'admins';
  readonly since?: string;
  readonly deprecated?: string;
}

/** A declared event, before it is named by its key in `events`. */
export interface EventDef<P> extends EventInput<P> {
  /** Set by kits (`kitEvents`): the family it belongs to, whose every event has the same payload type. */
  readonly family?: string;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- any payload: a contract's events section holds events of every payload type
export type AnyEventDef = EventDef<any>;

/** An event's ref (`contract.events['task.state_changed']`): what `ctx.emit` takes, typed by its payload. */
export interface EventRef<N extends QualifiedName = QualifiedName, P = unknown> {
  readonly ref: 'event';
  readonly name: N;
  readonly payload: GinType<P>;
  readonly family?: string | undefined;
}

/** Any event's ref, whatever its system and payload: the bound every contract's own refs take. */
export type AnyEventRef = EventRef;

/** The payload type of an event ref (or of a declaration, a kit's event among them). */
export type EventPayloadOf<R> = R extends { readonly payload: GinType<infer P> } ? P : never;

/** The local name in a qualified one (`tasks/task.done` → `task.done`); `never` for a name of no one system. */
type LocalOf<N> = N extends `${string}/${infer L}` ? (string extends L ? never : L) : never;

/** The local names of a contract's own events (`E`, the union of their refs): what `ctx.emit` takes as a string. */
export type EventKey<E> = E extends EventRef<infer N> ? LocalOf<N> : never;

/**
 * What `ctx.emit` takes for `R`: the payload of that one event of `E` (its ref, or its local name), exactly as its gin
 * type has it (required fields required, enums as literal unions).
 */
export type EmitPayload<E, R> = R extends string
  ? EventPayloadOf<Extract<E, { readonly name: QualifiedName<string, R> }>>
  : EventPayloadOf<R>;

/**
 * A kit's event (`kitEvents`): its declaration with its family, typed, so listening to `*\/<family>` (by giving it in
 * `listens`) hears the family's payload type.
 */
export type KitEventDef<F extends string, P> = EventDef<P> & { readonly family: F };

/** Any kit event, whatever its family and payload. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- any payload: a listens entry of any family
export type AnyKitEventDef = KitEventDef<string, any>;

/** What `event()` would check, with a name to say it by. */
function checked<P>(what: string, def: EventDef<P>): EventDef<P> {
  const payload = wireType(def.payload);
  if (payload.name !== 'obj') throw new Error(`${what}: the payload must be an object type (g.obj), not ${payload.name}`);
  const fit = (value: P, part: string): void => {
    try {
      encodeValue(def.payload, value);
    } catch (error) {
      throw new Error(`${what}: ${part} does not fit the payload type: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  };
  fit(def.sample, 'the sample');
  (def.examples ?? []).forEach((example, index) => { fit(example.payload, `example ${String(index + 1)}`); });
  const problems = eventDeclProblems(eventDecl('x', def)).map((problem) => problem.replace(/^x: /, ''));
  if (problems.length > 0) throw new Error(`${what}: ${problems.join('; ')}`);
  return def;
}

/** The most characters of free text (an error, what a server said) an event payload field carries. */
export const EVENT_TEXT_MAX = 500;
/** The most characters of a short text an event carries: what someone asked for, a command, a response's start. */
export const EVENT_SHORT_TEXT_MAX = 300;

/**
 * Text cut for an event payload field: at most `max` characters (default `EVENT_TEXT_MAX`), its last one `…` when it
 * was cut. `oneLine` first folds every run of whitespace (newlines too) into one space and trims the ends: for a
 * server's words or a progress line, not for text whose lines matter (a comment, a multi-line command).
 *
 * ```ts
 * await ctx.emit('program.failed', { fn, run: ctx.run.id, message: eventText(error.message) });
 * await ctx.emit('tool.failed', { tool, error: eventText(answer, { oneLine: true }) });
 * ```
 */
export function eventText(text: string, options: { readonly max?: number; readonly oneLine?: boolean } = {}): string {
  const max = Math.max(1, options.max ?? EVENT_TEXT_MAX);
  const line = options.oneLine === true ? text.replace(/\s+/g, ' ').trim() : text;
  return line.length <= max ? line : `${line.slice(0, max - 1)}…`;
}

/** Declare an event a system emits. Its name is its key in the contract's `events`. */
export function event<P>(def: EventInput<P>): EventDef<P> {
  return checked(`event "${def.title}"`, def);
}

/**
 * A kit's shared event set: each event gets its key as its family, so systems that spread the set into their
 * `events` emit one shape a listener names across all of them (`*\/mail.received`).
 */
export function kitEvents<const E extends Record<string, AnyEventDef>>(events: E): KitEvents<E> {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- each entry as given with its family set
  return Object.fromEntries(entriesOf(events).map(([name, def]) => [name, { ...def, family: name }])) as unknown as KitEvents<E>;
}

/** A kit's events as `kitEvents` gives them: each its own family, by its key. */
export type KitEvents<E extends Record<string, AnyEventDef>> = { readonly [K in keyof E & string]: E[K] extends EventDef<infer P> ? KitEventDef<K, P> : never };

/** An event declaration on the wire (`Manifest.emits`). */
export function eventDecl(name: string, def: AnyEventDef): EventDecl {
  return EventDecl.parse({
    name,
    description: def.description,
    title: def.title,
    payload: wireType(def.payload),
    ...(def.group === undefined ? {} : { group: def.group }),
    ...(def.subject === undefined ? {} : { subject: def.subject }),
    audience: def.audience,
    ...(def.sensitivity === undefined ? {} : { sensitivity: def.sensitivity }),
    ...(def.untrusted === undefined || def.untrusted.length === 0 ? {} : { untrusted: [...def.untrusted] }),
    ...(def.search === undefined ? {} : { search: { text: [...def.search.text], embed: def.search.embed } }),
    sample: encodeValue(def.payload, def.sample),
    ...(def.examples === undefined || def.examples.length === 0 ? {} : {
      examples: def.examples.map((example) => ({ payload: encodeValue(def.payload, example.payload), ...(example.note === undefined ? {} : { note: example.note }) })),
    }),
    ...(def.default === undefined ? {} : { default: def.default }),
    ...(def.rate === undefined ? {} : { rate: def.rate }),
    ...(def.audit === true ? { audit: true } : {}),
    ...(def.family === undefined ? {} : { family: def.family }),
    ...(def.listenable === undefined ? {} : { listenable: def.listenable }),
    ...(def.since === undefined ? {} : { since: def.since }),
    ...(def.deprecated === undefined ? {} : { deprecated: def.deprecated }),
  });
}

/** A contract's events, checked: each name is an event name, and every family has one payload type. */
export function checkedEvents(system: string, events: Readonly<Record<string, AnyEventDef>>): EventDecl[] {
  const problems: string[] = [];
  const decls: EventDecl[] = [];
  for (const [name, def] of entriesOf(events)) {
    const local = EventLocalName.safeParse(name);
    if (!local.success) { problems.push(local.error.issues.map((issue) => issue.message).join('; ')); continue; }
    const decl = eventDecl(name, def);
    problems.push(...eventDeclProblems(decl));
    decls.push(decl);
  }
  problems.push(...familyProblems(decls.map((decl) => ({ name: qualify(system, decl.name), decl }))));
  if (problems.length > 0) throw new Error(`system ${system}: ${problems.join('; ')}`);
  return decls;
}

/** The ref of a declared event. */
export function eventRef<P>(system: string, local: string, def: EventDef<P>): EventRef<QualifiedName, P> {
  return { ref: 'event', name: qualify(system, local), payload: def.payload, family: def.family };
}

/**
 * An event's payload as one event's type has it (dates as `Date`), for an `on` handler whose pattern hears events of
 * different types (`tasks/*`), where `event.payload` is `unknown`: name the one it is (`event.name`) and read it.
 * Throws when it doesn't fit, or the event was kept as a summary (no payload).
 */
export function payloadOf<P>(ref: { readonly payload: GinType<P> }, event: { readonly name: string; readonly payload?: unknown }): P {
  if (event.payload === undefined) throw new Error(`${event.name} was kept as a summary: it has no payload`);
  return parseValue(ref.payload, event.payload);
}

// ─── Listening, typed ─────────────────────────────────────────────────────────

/**
 * What a contract's `listens` holds: a pattern (`hub/run.settled`, `tasks/*`, `*\/mail.received`), another system's
 * event ref (`tasks.events['task.done']`, heard as `tasks/task.done`), or a kit's event (`syncEvents['sync.failed']`,
 * heard as its family across systems, `*\/sync.failed`). A ref or a kit event types its `on` handler's payload.
 */
export type ListenEntry = string | AnyEventRef | AnyKitEventDef;

/** The pattern a `listens` entry stands for: a string as it is, a ref's name, a kit event's family across systems. */
export type ListenPattern<L> = L extends string ? L : L extends { readonly ref: 'event'; readonly name: infer N extends string } ? N : L extends { readonly family: infer F extends string } ? `*/${F}` : never;

/** A `listens` entry's pattern at run time (as `ListenPattern` types it). */
export function listenPattern(entry: ListenEntry): string {
  if (typeof entry === 'string') return entry;
  if ('ref' in entry) return entry.name;
  return `*/${entry.family}`;
}

/**
 * A hub event as an `on` handler hears it: the event (`EventView`) with its payload typed `P`, read with the type the
 * listen names (dates as `Date`). The payload is `undefined` when the event was kept as a summary, or when it doesn't
 * fit that type (an emitter whose type changed: logged). Where the pattern hears events of different types, `P` is
 * `unknown`: read it with `payloadOf(ref, event)` once `event.name` says which it is.
 */
export interface ListenEvent<P = unknown> extends Omit<EventView, 'payload'> {
  readonly payload?: P | undefined;
}

/** The gin type an `on` handler's payload is read with, at run time, for one pattern (mirrors `ListenPayload`). */
export function listenType(entries: readonly ListenEntry[], system: string, declared: Readonly<Record<string, AnyEventDef>>, pattern: string): GinType | undefined {
  for (const entry of entries) {
    if (typeof entry !== 'string' && listenPattern(entry) === pattern) return entry.payload;
  }
  const at = pattern.indexOf('/');
  const owner = pattern.slice(0, at);
  const local = pattern.slice(at + 1);
  if (owner === system && local !== '*' && Object.hasOwn(declared, local)) return declared[local]?.payload;
  if (owner === '*') return Object.values(declared).find((def) => def.family === local)?.payload;
  return undefined;
}
