/**
 * Hub events: facts a system or the hub declares it emits, each with a gin payload type, kept in the hub's ordered log
 * and handed to whoever may listen. This file is the contract every side shares:
 *
 * - **Declarations** (`EventDecl`, manifest `emits`): a local name (`task.state_changed`), a description for agents and
 *   people, a title template over payload fields (`{{name}}`), the gin payload type (an `obj`), who may see one
 *   (`EventAudienceDecl`, judged when it is read or delivered, never at emit), its sensitivity, which fields outsiders
 *   wrote (`untrusted`), what is searched and embedded, a sample checked against the payload, a default on or off, and
 *   the rate the system expects. Kits give a set of events one `family`, so `*\/mail.received` is one shape.
 * - **Names** (`EventName`): `<system>/<local>`. Declared local names are lower snake case in dotted parts
 *   (`<noun>.<past_verb>`); the hub's own record events use the stored type's name (`tasks/Task.created`), so the two
 *   never collide. Both pass the fn local-name rule, so they read back from model names as fns do.
 * - **The log** (`EventRecord`, `EventView`): each stored event has a hub-wide `seq`, its source (system, instance, run,
 *   actor, chat, from the context that emitted it and never from the caller), its stamped audience, the rendered title
 *   and the payload (absent once an admin keeps only summaries).
 * - **The catalog and its switches** (`EventTypeRecord`), durable consumers (`EventConsumerRecord`) and hourly counts
 *   (`EventCountRecord`, kept 400 days after the events themselves are gone).
 * - **The link** (`EmitEventsRequest`, `HubEventsBatch`, `EventsOnNotice`): a system emits in batches; the hub pushes
 *   what it listens to and tells it which of its events are on. A hub that has events says so in its welcome
 *   (`Welcome.features` holds `EVENTS_FEATURE`); without it a system's emits are quiet no-ops.
 */
import { z } from 'zod';
import { GinTypeDef } from './gin.ts';
import { FN_LOCAL_NAME_PATTERN } from './model-names.ts';
import { ActorId, ConnectionId, IDS, InstanceName, JsonObject, LocalName, QualifiedName, RunId, SessionId, SystemName, Timestamp, splitName, type IdOf } from './primitives.ts';

// ─── Limits and constants ─────────────────────────────────────────────────────

/** The feature a hub names in its welcome (`Welcome.features`) when it keeps events. */
export const EVENTS_FEATURE = 'events';
/**
 * The feature a hub names in its welcome when it knows a stored type's declared refs and indexes (`RecordStorage.refs`,
 * `RecordStorage.indexes`) and a queryable type (`TypeDecl.query`). A hub without it (0.12 and before) drops them from a
 * manifest, and hashes a contract that has them differently (an install card's check), so a system sends them only to
 * a hub that names it (the SDK's `manifestForHub`, `previewForHub`).
 */
export const REFS_FEATURE = 'refs';
/**
 * The feature a hub names in its welcome when its link answers the data system's batch endpoints (`recordsGet`,
 * `recordsSave`, `recordsRemove`). The SDK's `ctx.data.getMany`, `saveMany` and `removeMany` use them on such a hub,
 * and one call per record on any other.
 */
export const DATA_BATCH_FEATURE = 'dataBatch';
/** The features this code's hub has. */
export const HUB_FEATURES = [EVENTS_FEATURE, REFS_FEATURE, DATA_BATCH_FEATURE] as const;

/** The largest payload, encoded as JSON (bytes). Carry ids and short summaries, never bodies or secrets. */
export const EVENT_PAYLOAD_MAX = 65_536;
/** The most events one `emitEvents` or `hubEvents` call carries. */
export const EVENT_BATCH_MAX = 50;
/** The most bytes one `hubEvents` batch carries. */
export const EVENT_DELIVERY_BYTES_MAX = 262_144;
/** The longest rendered title (characters). */
export const EVENT_TITLE_MAX = 300;
/** Emits per minute of one event a system may make when it declares no rate. */
export const EVENT_DEFAULT_RATE = 600;
/** Emits per minute across every system and event of a hub. */
export const EVENT_HUB_RATE = 20_000;
/** Days an event is kept unless an admin says otherwise. */
export const EVENT_RETENTION_DAYS = 30;
/** The most days an admin may keep an event type. */
export const EVENT_RETENTION_MAX_DAYS = 400;
/** Days the hourly counts are kept. */
export const EVENT_COUNTS_DAYS = 400;
/** How long an emitter's `dedupe` key holds (ms). */
export const EVENT_DEDUPE_WINDOW = 86_400_000;
/** How long a consumer waits for a seq below its cursor it hasn't seen (Postgres commit order) before giving up on it (ms). */
export const EVENT_GAP_GIVE_UP = 120_000;
/** Events a consumer reads a page at a time. */
export const EVENT_PAGE = 200;
/** Failures on one event after which a consumer parks it as poisoned and moves on. */
export const EVENT_POISON_AFTER = 10;
/** A consumer this many events behind, or this old (ms), is `behind`. */
export const EVENT_BEHIND_EVENTS = 10_000;
export const EVENT_BEHIND_AGE = 3_600_000;
/** How deep a cause chain goes before hooks stop firing on it (an admin sets 1 to `EVENT_MAX_DEPTH_CAP`). */
export const EVENT_MAX_DEPTH = 4;
export const EVENT_MAX_DEPTH_CAP = 10;
/** One save or remove call changing more records of a type than this emits one bulk event instead of one each. */
export const EVENT_BULK_FOLD = 50;

// ─── Names ────────────────────────────────────────────────────────────────────

/** One lower snake case part of a declared event's local name. */
const SNAKE = '[a-z][a-z0-9]*(?:_[a-z0-9]+)*';
/** A declared event's local name: lower snake case parts joined by dots (`task.state_changed`, `rate_limited`). */
export const DECLARED_EVENT_PATTERN = new RegExp(`^${SNAKE}(?:\\.${SNAKE})*$`);
/** The changes a stored type's record events name (`tasks/Task.created`). */
export const RECORD_CHANGES = ['created', 'updated', 'removed'] as const;
export type RecordEventChange = (typeof RECORD_CHANGES)[number];
/** A record event's local name: the stored type's own name, then the change. */
export const RECORD_EVENT_PATTERN = /^[A-Z][A-Za-z0-9]*\.(?:created|updated|removed)$/;

/** What is wrong with an event's local name, in the hub's words; undefined when nothing is. */
export function eventLocalNameProblem(local: string, options: { readonly record?: boolean } = {}): string | undefined {
  if (options.record === true && RECORD_EVENT_PATTERN.test(local)) return undefined;
  if (!DECLARED_EVENT_PATTERN.test(local)) {
    return /^[A-Z]/.test(local)
      ? `${local}: names starting with a capital are the hub's record events (\`<Type>.created\`); declare events in lower snake case (\`task.state_changed\`)`
      : `${local} is not an event name: lower snake case parts joined by dots, \`<noun>.<past_verb>\` (\`task.state_changed\`)`;
  }
  if (!FN_LOCAL_NAME_PATTERN.test(local)) return `${local} doesn't read back from a model name: no \`__\`, and no part starting or ending with \`_\``;
  return undefined;
}

/** A declared event's local name (`task.state_changed`). */
export const EventLocalName = z.string().superRefine((local, ctx) => {
  const problem = eventLocalNameProblem(local);
  if (problem !== undefined) ctx.addIssue({ code: 'custom', message: problem });
});
export type EventLocalName = z.infer<typeof EventLocalName>;

/** An event's full name: `<system>/<local>`, a declared one or a record event. */
export const EventName = QualifiedName.superRefine((name, ctx) => {
  const problem = eventLocalNameProblem(splitName(name).local, { record: true });
  if (problem !== undefined) ctx.addIssue({ code: 'custom', message: problem });
});
export type EventName = QualifiedName;

/**
 * What a listener names: one event (`tasks/task.done`), a family across systems (`*\/mail.received`: every event of
 * that family, or of that local name), or every event of one system (`tasks/*`).
 */
export const EventPattern = z.string().regex(/^(?:\*|[a-z][a-z0-9-]*)\/(?:\*|[A-Za-z][A-Za-z0-9_.]*)$/, 'an event pattern is <system>/<event>, */<event> or <system>/*').refine((pattern) => pattern !== '*/*', 'name a system or an event: */* would hear everything');
export type EventPattern = z.infer<typeof EventPattern>;

/** Whether an event (its name and family) matches a pattern. */
export function matchesEventPattern(pattern: string, name: QualifiedName, family?: string): boolean {
  const at = pattern.indexOf('/');
  const system = pattern.slice(0, at);
  const local = pattern.slice(at + 1);
  const event = splitName(name);
  if (system !== '*' && system !== event.system) return false;
  return local === '*' || local === event.local || (system === '*' && local === family);
}

/** The name of a stored type's record event (`tasks/Task.created`). */
export function recordEventName(type: QualifiedName, change: RecordEventChange): QualifiedName {
  return `${type}.${change}`;
}

// ─── Declarations ─────────────────────────────────────────────────────────────

/** A top-level payload field a declaration points at (an audience, the subject, a search field). */
const FieldName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/);

/**
 * One rule of who may see an event, judged when it is read or delivered with the hub's current rules:
 * - `{ record: { type, field } }`: whoever may see that record now (the type's visibility, its owner for person types).
 * - `{ chat: field }`: the chat's participants now.
 * - `{ run: field }`: the run's rule (theirs, a group's, or in a chat they read).
 * - `{ person: field }`: that person, plus admins.
 * - `{ people: field }`: those actors and the members of those groups, plus admins.
 * - `{ fn: field }`: whoever may see that fn now (its sharing rule).
 * - `members`: everyone who sees the emitting system. `admins`: admins.
 */
export const EventAudienceRule = z.union([
  z.object({ record: z.object({ type: QualifiedName, field: FieldName }) }).strict(),
  z.object({ chat: FieldName }).strict(),
  z.object({ run: FieldName }).strict(),
  z.object({ person: FieldName }).strict(),
  z.object({ people: FieldName }).strict(),
  z.object({ fn: FieldName }).strict(),
  z.literal('members'),
  z.literal('admins'),
]);
export type EventAudienceRule = z.infer<typeof EventAudienceRule>;

/** Who may see an event: one rule, or several of which any lets a person in (`[{ chat: 'chat' }, { person: 'user' }]`). */
export const EventAudienceDecl = z.union([EventAudienceRule, z.array(EventAudienceRule).min(2).max(4)]);
export type EventAudienceDecl = z.infer<typeof EventAudienceDecl>;

/** The kinds of thing an event can be about besides a record. */
export const EVENT_SUBJECT_KINDS = ['run', 'chat', 'fn', 'system', 'resource', 'person', 'connection', 'event'] as const;
/** What an event is about: a record of a type, or another kind of thing, named by a payload field. */
export const EventSubject = z.union([
  z.object({ record: QualifiedName, field: FieldName }).strict(),
  z.object({ kind: z.enum(EVENT_SUBJECT_KINDS), field: FieldName }).strict(),
]);
export type EventSubject = z.infer<typeof EventSubject>;

/**
 * `normal`, or `personal` (someone's mail, calendar or files): never embedded by a cloud embedder unless the admin
 * allows it, never forwarded without opt-in, its payload hidden from admins in the log until they open it.
 */
export const EVENT_SENSITIVITIES = ['normal', 'personal'] as const;
export const EventSensitivity = z.enum(EVENT_SENSITIVITIES);
export type EventSensitivity = z.infer<typeof EventSensitivity>;

/** Text fields searched with the title, and whether the event asks for vectors (the admin can turn that off). */
export const EventSearch = z.object({ text: z.array(FieldName), embed: z.boolean() });
export type EventSearch = z.infer<typeof EventSearch>;

/** The emits per minute the system expects at most; the hub applies the lower of this and the admin's cap. */
export const EventRate = z.object({ perMinute: z.number().int().min(1).max(EVENT_HUB_RATE) });
export type EventRate = z.infer<typeof EventRate>;

/** Another payload, with what it shows (as fn examples). */
export const EventExample = z.object({ payload: JsonObject, note: z.string().optional() });
export type EventExample = z.infer<typeof EventExample>;

/** One event a system (or the hub) declares it emits, as it travels in the manifest (`Manifest.emits`). */
export const EventDecl = z.object({
  /** The local name (`task.state_changed`). */
  name: EventLocalName,
  /** What happened, when it fires and when it does not: written like a fn description, and indexed like one. */
  description: z.string().min(1),
  /** One line over payload fields (`{{field}}`, one level of dotted paths), rendered by the hub. */
  title: z.string().min(1).max(EVENT_TITLE_MAX),
  /** The payload's gin type: an `obj` whose fields carry docs. */
  payload: GinTypeDef,
  /** A group for the catalog and agent discovery, like fn groups. */
  group: LocalName.optional(),
  subject: EventSubject.optional(),
  audience: EventAudienceDecl,
  /** Absent: `normal`. */
  sensitivity: EventSensitivity.optional(),
  /**
   * Top-level fields outsiders wrote (a mail subject, a file name): fenced whenever a model reads them; a list or object
   * has each text in it fenced (a mail's `attachments`: their names).
   */
  untrusted: z.array(FieldName).optional(),
  /** Absent: no text fields beyond the title, and no vectors. */
  search: EventSearch.optional(),
  /** One payload in its wire form, checked against `payload`. */
  sample: JsonObject,
  examples: z.array(EventExample).optional(),
  /** Whether it is on when the system first goes live; absent: on. */
  default: z.enum(['on', 'off']).optional(),
  rate: EventRate.optional(),
  /** Also writes an audit entry (kept with the `audit.systems` capability). */
  audit: z.literal(true).optional(),
  /** Set by kits: every event of a family has the identical payload type. */
  family: EventLocalName.optional(),
  /** Only admins may listen to it; an admin can only tighten this. */
  listenable: z.literal('admins').optional(),
  /** The version it appeared in, and a replacement name once deprecated. */
  since: z.string().optional(),
  deprecated: z.string().optional(),
});
export type EventDecl = z.infer<typeof EventDecl>;

/** A record event's declaration, as the hub makes it from a stored type: the type's own name and the change (`Task.created`). */
export const RecordEventDecl = EventDecl.extend({ name: z.string().regex(RECORD_EVENT_PATTERN, 'a record event is <Type>.created, .updated or .removed') });

/** An object type's props as the wire has them. */
const ObjProps = z.record(z.string(), z.object({ type: GinTypeDef }).loose());

/** The top-level fields of an object type definition (none for any other shape). */
export function payloadFields(def: GinTypeDef): string[] {
  if (def.name !== 'obj') return [];
  const props = ObjProps.safeParse(def.props ?? {});
  return props.success ? Object.keys(props.data) : [];
}

/** How a payload field reads, for forms and tables: its kind, whether it may be missing, and an enum's values. */
export interface PayloadField {
  readonly name: string;
  readonly docs: string;
  /** May be missing (`optional<T>`). */
  readonly optional: boolean;
  /** `other`: a list, object or anything a field rule can't compare. */
  readonly kind: 'text' | 'num' | 'bool' | 'enum' | 'timestamp' | 'other';
  /** An enum's values. */
  readonly values?: readonly (string | number)[];
  /** The field's own type definition (inside `optional`). */
  readonly type: GinTypeDef;
}

const OptionalDef = z.object({ name: z.literal('optional'), generic: z.object({ T: GinTypeDef }) }).loose();
const EnumDef = z.object({ name: z.literal('enum'), options: z.object({ values: z.array(z.union([z.string(), z.number()])) }).loose() }).loose();

/** The kind of a field's type, for a field rule or a table. */
function fieldKind(def: GinTypeDef): PayloadField['kind'] {
  if (def.name === 'text' || def.name === 'num' || def.name === 'bool' || def.name === 'timestamp') return def.name;
  return EnumDef.safeParse(def).success ? 'enum' : 'other';
}

/** The top-level fields of a payload type with their docs and kinds (none for any other shape than an object). */
export function payloadFieldsOf(def: GinTypeDef): PayloadField[] {
  if (def.name !== 'obj') return [];
  const props = ObjProps.safeParse(def.props ?? {});
  if (!props.success) return [];
  return Object.entries(props.data).map(([name, prop]): PayloadField => {
    const optional = OptionalDef.safeParse(prop.type);
    const type = optional.success ? optional.data.generic.T : prop.type;
    const values = EnumDef.safeParse(type);
    const docs = typeof prop['docs'] === 'string' ? prop['docs'] : '';
    return { name, docs, optional: optional.success, kind: fieldKind(type), type, ...(values.success ? { values: values.data.options.values } : {}) };
  });
}

/** The `{{path}}` placeholders of a title, as written. */
export function titleFields(title: string): string[] {
  return [...title.matchAll(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?)\s*\}\}/g)].map((match) => match[1] ?? '');
}

/** Field names an event payload never carries: events are facts, ids and short summaries, never secrets. */
const SECRET_FIELDS = /^(?:password|passphrase|secret|clientSecret|client_secret|apiKey|api_key|accessToken|access_token|refreshToken|refresh_token|credentials?|privateKey|private_key)$/;
/** Named types that hold vault values or secrets. */
const SECRET_TYPES = /(?:^|\/)(?:Vault[A-Za-z]*|Secret[A-Za-z]*|Credentials?)$/;

/** Every named type a definition refers to, at any depth. */
function namedTypes(def: unknown, out: Set<string> = new Set()): Set<string> {
  if (Array.isArray(def)) { for (const item of def) namedTypes(item, out); return out; }
  if (typeof def !== 'object' || def === null) return out;
  const name: unknown = 'name' in def ? def.name : undefined;
  if (typeof name === 'string' && name.includes('/')) out.add(name);
  for (const value of Object.values(def)) namedTypes(value, out);
  return out;
}

/** The audience rules of a declaration, one or several. */
export function audienceRules(audience: EventAudienceDecl): EventAudienceRule[] {
  return Array.isArray(audience) ? [...audience] : [audience];
}

/** The payload field an audience rule reads, when it reads one. */
export function audienceField(rule: EventAudienceRule): string | undefined {
  if (typeof rule === 'string') return undefined;
  if ('record' in rule) return rule.record.field;
  if ('chat' in rule) return rule.chat;
  if ('run' in rule) return rule.run;
  if ('person' in rule) return rule.person;
  if ('people' in rule) return rule.people;
  return rule.fn;
}

/**
 * What is wrong with a declaration that its own shape can't say: a payload that isn't an object; a title, audience,
 * subject, search or untrusted field the payload doesn't have; a secret field or a vault type in the payload. Checking
 * the sample against the payload needs the type itself (the SDK's `event()` does it as the contract is built, the hub
 * when it catalogs one).
 */
export function eventDeclProblems(decl: EventDecl): string[] {
  const problems: string[] = [];
  if (decl.payload.name !== 'obj') return [`${decl.name}: the payload must be an object type (g.obj), not ${decl.payload.name}`];
  const fields = new Set(payloadFields(decl.payload));
  const need = (what: string, field: string): void => { if (!fields.has(field)) problems.push(`${decl.name}: ${what} names ${field}, which the payload doesn't have`); };
  for (const path of titleFields(decl.title)) need('the title', path.split('.')[0] ?? path);
  for (const rule of audienceRules(decl.audience)) { const field = audienceField(rule); if (field !== undefined) need('the audience', field); }
  if (decl.subject !== undefined) need('the subject', decl.subject.field);
  for (const field of decl.untrusted ?? []) need('untrusted', field);
  for (const field of decl.search?.text ?? []) need('search.text', field);
  for (const field of fields) {
    if (SECRET_FIELDS.test(field)) problems.push(`${decl.name}: the payload field ${field} would carry a secret; events carry ids and short summaries, never secrets`);
  }
  for (const name of namedTypes(decl.payload)) {
    if (SECRET_TYPES.test(name)) problems.push(`${decl.name}: the payload refers to ${name}, a vault or secret type; events never carry secrets`);
  }
  if (decl.family !== undefined && decl.family !== decl.name) problems.push(`${decl.name}: a family event keeps its family's name (${decl.family})`);
  return problems;
}

/** JSON with object keys sorted, so equal types always read the same (the hash and the family check compare it). */
export function canonicalJsonText(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJsonText).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, item]) => `${JSON.stringify(key)}:${canonicalJsonText(item)}`).join(',')}}`;
  }
  return value === undefined ? 'null' : JSON.stringify(value);
}

/**
 * Declarations of one family whose payload types differ: a family is one listenable shape (`*\/mail.received`), so every
 * event in it must have the identical payload type. Each problem names the family and the events that disagree.
 */
export function familyProblems(decls: ReadonlyArray<{ readonly name: string; readonly decl: Pick<EventDecl, 'family' | 'payload'> }>): string[] {
  const byFamily = new Map<string, Array<{ name: string; type: string }>>();
  for (const { name, decl } of decls) {
    if (decl.family === undefined) continue;
    byFamily.set(decl.family, [...(byFamily.get(decl.family) ?? []), { name, type: canonicalJsonText(decl.payload) }]);
  }
  const problems: string[] = [];
  for (const [family, members] of byFamily) {
    const first = members[0];
    const differ = members.filter((member) => member.type !== first?.type).map((member) => member.name);
    if (first !== undefined && differ.length > 0) problems.push(`family ${family}: ${differ.join(', ')} ${differ.length === 1 ? 'has' : 'have'} a different payload type than ${first.name}; every event of a family has the same one`);
  }
  return problems;
}

/** A payload value at a field path (one level of dots), for titles and audiences. */
export function payloadValue(payload: Readonly<Record<string, unknown>>, path: string): unknown {
  const [head = '', rest] = path.split('.', 2);
  const value = payload[head];
  if (rest === undefined) return value;
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>)[rest] : undefined; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- a plain JSON object, read by key
}

/** A payload value as title text: strings, numbers and booleans as they read, anything else as its JSON. */
function valueText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  // a function or symbol has no JSON: nothing
  return value === undefined || typeof value === 'function' || typeof value === 'symbol' ? '' : JSON.stringify(value);
}

/** Render a title template over a payload: each `{{path}}` its value (lists joined with commas, absent as nothing). */
export function renderEventTitle(template: string, payload: Readonly<Record<string, unknown>>): string {
  const text = template.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?)\s*\}\}/g, (_all, path: string) => {
    const value = payloadValue(payload, path);
    if (value === undefined || value === null) return '';
    if (Array.isArray(value)) return value.map(valueText).join(', ');
    return valueText(value);
  }).replace(/\s+/g, ' ').trim();
  return text.length > EVENT_TITLE_MAX ? `${text.slice(0, EVENT_TITLE_MAX - 1)}…` : text;
}

// ─── The log ──────────────────────────────────────────────────────────────────

export const EventId = IDS.event;
export type EventId = IdOf<'event'>;

/** One audience rule with its values read from the payload when the event was stored. */
export const StampedAudience = z.discriminatedUnion('kind', [
  /** `owner` is the record's owner when it was stored, so a removed record's last rule still applies. */
  z.object({ kind: z.literal('record'), type: QualifiedName, id: z.string(), owner: ActorId.optional() }),
  z.object({ kind: z.literal('chat'), chat: z.string() }),
  z.object({ kind: z.literal('run'), run: z.string() }),
  z.object({ kind: z.literal('person'), person: z.string() }),
  z.object({ kind: z.literal('people'), people: z.array(z.string()) }),
  z.object({ kind: z.literal('fn'), fn: z.string() }),
  z.object({ kind: z.literal('members') }),
  z.object({ kind: z.literal('admins') }),
]);
export type StampedAudience = z.infer<typeof StampedAudience>;

/** Read an audience's values from a payload. A rule whose field is missing or empty lets only admins in. */
export function stampAudience(audience: EventAudienceDecl, payload: Readonly<Record<string, unknown>>): StampedAudience[] {
  const text = (field: string): string | undefined => { const value = payload[field]; return typeof value === 'string' && value !== '' ? value : undefined; };
  return audienceRules(audience).map((rule): StampedAudience => {
    if (rule === 'members' || rule === 'admins') return { kind: rule };
    if ('record' in rule) { const id = text(rule.record.field); return id === undefined ? { kind: 'admins' } : { kind: 'record', type: rule.record.type, id }; }
    if ('chat' in rule) { const chat = text(rule.chat); return chat === undefined ? { kind: 'admins' } : { kind: 'chat', chat }; }
    if ('run' in rule) { const run = text(rule.run); return run === undefined ? { kind: 'admins' } : { kind: 'run', run }; }
    if ('person' in rule) { const person = text(rule.person); return person === undefined ? { kind: 'admins' } : { kind: 'person', person }; }
    if ('fn' in rule) { const fn = text(rule.fn); return fn === undefined ? { kind: 'admins' } : { kind: 'fn', fn }; }
    const value = payload[rule.people];
    const people = Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item !== '') : (typeof value === 'string' && value !== '' ? [value] : []);
    return people.length === 0 ? { kind: 'admins' } : { kind: 'people', people };
  });
}

/** What an event is about, as stored (`EventSubject` read from the payload). */
export const EventSubjectRef = z.object({ kind: z.string(), id: z.string() });
export type EventSubjectRef = z.infer<typeof EventSubjectRef>;

/** One stored event: a row of the log (`events`). */
export const EventRecord = z.object({
  id: EventId,
  /** Hub-wide order: every hub on the same data shares it. */
  seq: z.number().int().min(1),
  name: QualifiedName,
  system: SystemName,
  instance: InstanceName.optional(),
  at: Timestamp,
  /** Who caused it: the run's person, else the system's own actor. */
  actor: ActorId.optional(),
  run: RunId.optional(),
  chat: SessionId.optional(),
  subjectKind: z.string().optional(),
  subjectId: z.string().optional(),
  /** The key reactions keep in order: the emitter's `subjectKey`, else `<subjectKind>:<subjectId>` when it has a subject. */
  subjectKey: z.string().optional(),
  /** The person the audience names first (a person rule, a record's owner), for a person's own events. */
  audOwner: z.string().optional(),
  aud: z.array(StampedAudience),
  /** The payload in its wire form; absent when the type keeps only summaries. */
  payload: JsonObject.optional(),
  /** The hash of the payload type it was checked against. */
  typeHash: z.string(),
  title: z.string(),
  /** The event whose reaction caused this one, and how deep that chain is (0: nothing caused it). */
  cause: EventId.optional(),
  depth: z.number().int().min(0),
  /** The hook whose run caused it (its run, or a run below it, carried the hook's cause). */
  causeHook: QualifiedName.optional(),
  dedupe: z.string().optional(),
  sensitivity: EventSensitivity,
  /** The payload's size, encoded (bytes). */
  size: z.number().int().min(0),
  /** A test event (`hub/event_emit_test`): only listeners that ask for test events hear it. */
  test: z.literal(true).optional(),
  family: z.string().optional(),
});
export type EventRecord = z.infer<typeof EventRecord>;

/** An event as a listener gets it. `for` is the person a system hears a person's event for. */
export const EventView = z.object({
  id: EventId,
  seq: z.number().int().min(1),
  name: QualifiedName,
  system: SystemName,
  instance: InstanceName.optional(),
  at: Timestamp,
  actor: ActorId.optional(),
  run: RunId.optional(),
  chat: SessionId.optional(),
  subject: EventSubjectRef.optional(),
  subjectKey: z.string().optional(),
  title: z.string(),
  payload: JsonObject.optional(),
  cause: EventId.optional(),
  depth: z.number().int().min(0),
  causeHook: QualifiedName.optional(),
  sensitivity: EventSensitivity,
  test: z.literal(true).optional(),
  family: z.string().optional(),
  for: ActorId.optional(),
});
export type EventView = z.infer<typeof EventView>;

/** A stored event as listeners get it. */
export function eventView(record: EventRecord, extra: { readonly for?: ActorId | undefined; readonly payload?: boolean } = {}): EventView {
  return {
    id: record.id, seq: record.seq, name: record.name, system: record.system, at: record.at, title: record.title, depth: record.depth, sensitivity: record.sensitivity,
    ...(record.instance === undefined ? {} : { instance: record.instance }),
    ...(record.actor === undefined ? {} : { actor: record.actor }),
    ...(record.run === undefined ? {} : { run: record.run }),
    ...(record.chat === undefined ? {} : { chat: record.chat }),
    ...(record.subjectKind === undefined || record.subjectId === undefined ? {} : { subject: { kind: record.subjectKind, id: record.subjectId } }),
    ...(record.subjectKey === undefined ? {} : { subjectKey: record.subjectKey }),
    ...(record.payload === undefined || extra.payload === false ? {} : { payload: record.payload }),
    ...(record.cause === undefined ? {} : { cause: record.cause }),
    ...(record.causeHook === undefined ? {} : { causeHook: record.causeHook }),
    ...(record.test === true ? { test: true as const } : {}),
    ...(record.family === undefined ? {} : { family: record.family }),
    ...(extra.for === undefined ? {} : { for: extra.for }),
  };
}

// ─── The catalog, its switches, consumers and counts ──────────────────────────

/** Where a catalog entry comes from: a system's declaration, a stored type's record events, or the hub's own. */
export const EVENT_ORIGINS = ['declared', 'record', 'native'] as const;
export const EventOrigin = z.enum(EVENT_ORIGINS);
export type EventOrigin = z.infer<typeof EventOrigin>;

/** Who may listen to an event type: everyone who may see it, admins, or the members of some groups (and admins). */
export const EventListeners = z.union([z.enum(['everyone', 'admins']), z.array(ActorId).min(1)]);
export type EventListeners = z.infer<typeof EventListeners>;

/** An admin's settings for one event type. */
export const EventSettings = z.object({
  enabled: z.boolean(),
  listeners: EventListeners,
  /** Days its events are kept (absent: `EVENT_RETENTION_DAYS`). */
  retentionDays: z.number().int().min(1).max(EVENT_RETENTION_MAX_DAYS).optional(),
  /** `summary` keeps the title and subject without the payload. */
  keep: z.enum(['full', 'summary']),
  /** Whether its events are embedded (only when the declaration asks too). */
  embed: z.boolean(),
  /** The admin's cap on emits per minute, below the declared rate. */
  rateCap: z.number().int().min(0).max(EVENT_HUB_RATE).optional(),
});
export type EventSettings = z.infer<typeof EventSettings>;

/** One entry of the catalog (`eventTypes`): the declaration as the hub has it, and the admin's settings. */
export const EventTypeRecord = EventSettings.extend({
  name: QualifiedName,
  system: SystemName,
  origin: EventOrigin,
  /** The declaration (a record event's names its stored type: `Task.created`). */
  decl: z.union([EventDecl, RecordEventDecl]),
  /** The hash of the payload type (`decl.payload`), compared when a system's update changes it. */
  typeHash: z.string(),
  /** `gone`: no longer declared (its events stay readable); `changed`: its payload changed in a way that breaks listeners. */
  status: z.enum(['declared', 'changed', 'gone']),
  updatedBy: ActorId.optional(),
  updatedAt: Timestamp,
});
export type EventTypeRecord = z.infer<typeof EventTypeRecord>;

/** A seq below a consumer's cursor it hasn't seen yet, and when it first noticed. */
export const EventGap = z.object({ seq: z.number().int().min(1), seen: Timestamp });
export type EventGap = z.infer<typeof EventGap>;

/** An event a consumer gave up on after `EVENT_POISON_AFTER` failures. */
export const PoisonedEvent = z.object({ seq: z.number().int().min(1), id: EventId, error: z.string(), at: Timestamp });
export type PoisonedEvent = z.infer<typeof PoisonedEvent>;

/** The kinds of durable consumer. */
export const EVENT_CONSUMER_KINDS = ['system', 'hooks', 'forward', 'hub'] as const;
export const EventConsumerKind = z.enum(EVENT_CONSUMER_KINDS);
export type EventConsumerKind = z.infer<typeof EventConsumerKind>;

/** A durable consumer's cursor and state (`eventConsumers`). Its id is `<kind>:<name>` (`system:tasks`, `hooks`). */
export const EventConsumerRecord = z.object({
  id: z.string().min(1),
  kind: EventConsumerKind,
  /** The patterns it hears; empty hears nothing. */
  filter: z.array(EventPattern),
  /** The last seq it took; it reads after this. */
  cursor: z.number().int().min(0),
  gaps: z.array(EventGap),
  poisoned: z.array(PoisonedEvent),
  /** Failures in a row on the event at its cursor. */
  failures: z.number().int().min(0),
  lastError: z.string().optional(),
  status: z.enum(['running', 'paused', 'behind']),
  /** Personal events of other people an admin let a system hear (by event name). */
  personal: z.array(QualifiedName).optional(),
  /** Event types it hears that an admin turned off (it hears nothing of them until they are on again). */
  off: z.array(QualifiedName).optional(),
  /** Whether it hears test events. */
  tests: z.boolean().optional(),
  /** How many events behind it was last time it looked, and how old the oldest unread one was (ms). */
  lag: z.number().int().min(0).optional(),
  age: z.number().int().min(0).optional(),
  updatedAt: Timestamp,
});
export type EventConsumerRecord = z.infer<typeof EventConsumerRecord>;

/** Why an emit was dropped. */
export const EVENT_DROP_REASONS = ['off', 'rate', 'invalid', 'size', 'undeclared', 'duplicate'] as const;
export const EventDropReason = z.enum(EVENT_DROP_REASONS);
export type EventDropReason = z.infer<typeof EventDropReason>;

/** One hour of one event type's counts on one hub (`eventCounts`), kept `EVENT_COUNTS_DAYS`. Hubs sum their rows. */
export const EventCountRecord = z.object({
  name: QualifiedName,
  /** The hour, `YYYY-MM-DDTHH` (UTC). */
  hour: z.string(),
  /** The hub process that counted. */
  boot: z.string(),
  /** The hour's start (ms), for the sweep. */
  at: Timestamp,
  count: z.number().int().min(0),
  dropped: z.number().int().min(0),
  droppedBy: z.partialRecord(EventDropReason, z.number().int().min(0)),
});
export type EventCountRecord = z.infer<typeof EventCountRecord>;

/** An emitter's dedupe key, held `EVENT_DEDUPE_WINDOW` (`eventDedupes`). */
export const EventDedupeRecord = z.object({ name: QualifiedName, dedupe: z.string(), event: EventId, at: Timestamp });
export type EventDedupeRecord = z.infer<typeof EventDedupeRecord>;

/** The hour key of a time (`2026-12-12T09`). */
export function eventHour(at: number): string {
  return new Date(at).toISOString().slice(0, 13);
}

// ─── The link ─────────────────────────────────────────────────────────────────

/** A cause a run carries: the event a hook fired on, the hook, and the chain's depth so far. */
export const EventCause = z.object({ event: EventId, hook: QualifiedName.optional(), depth: z.number().int().min(0) });
export type EventCause = z.infer<typeof EventCause>;

/** One emit, as a system sends it. */
export const EmitEvent = z.object({
  /** The local name of one of the system's declared events. */
  name: EventLocalName,
  /** The payload in its wire form (the SDK has checked it). */
  payload: JsonObject,
  /** The run it happens in: the hub stamps its person, chat and cause. Refused unless the run is this instance's. */
  run: RunId.optional(),
  /** What this event follows from, when the system knows (a hook's event it is reacting to). */
  cause: EventId.optional(),
  /** Overrides the subject key the reactions keep in order (default: the subject). */
  subjectKey: z.string().min(1).max(200).optional(),
  /** A second emit with the same name and key within a day is dropped (a sync loop seeing an item again). */
  dedupe: z.string().min(1).max(200).optional(),
});
export type EmitEvent = z.infer<typeof EmitEvent>;

export const EmitEventsRequest = z.object({ events: z.array(EmitEvent).min(1).max(EVENT_BATCH_MAX) });
export type EmitEventsRequest = z.infer<typeof EmitEventsRequest>;

/** What became of one emit: stored (with its id), or dropped and why. Never refused for being off. */
export const EmitResult = z.object({
  stored: z.boolean(),
  id: EventId.optional(),
  why: z.union([EventDropReason, z.literal('not-yours')]).optional(),
  problem: z.string().optional(),
});
export type EmitResult = z.infer<typeof EmitResult>;

export const EmitEventsAnswer = z.object({ results: z.array(EmitResult) });
export type EmitEventsAnswer = z.infer<typeof EmitEventsAnswer>;

/**
 * For the hook engine's consumer (`hooks`): which hooks one event is for, each judged as its owner (only
 * hooks whose owner may see the event now are named), and which of those the event's type changed under (the
 * catalog marked it `changed` and its hash is not the one the hook's programs were checked against: stale).
 */
export const HookDelivery = z.object({ event: EventId, hooks: z.array(QualifiedName).min(1), stale: z.array(QualifiedName).optional() });
export type HookDelivery = z.infer<typeof HookDelivery>;

/** Events the hub pushes to a system that listens (`hubEvents`); answering OK takes them. */
export const HubEventsBatch = z.object({
  consumer: z.string(),
  events: z.array(EventView).min(1).max(EVENT_BATCH_MAX),
  /** The hook engine's consumer only: the hooks each event is for. */
  hooks: z.array(HookDelivery).optional(),
  /** The hook engine's consumer only: the admin's events settings it must keep to (Settings › Hub › Events). */
  settings: z.object({ maxDepth: z.number().int().min(1), firingsPerDay: z.number().int().min(0) }).optional(),
});
export type HubEventsBatch = z.infer<typeof HubEventsBatch>;

/** Which of a system's declared events are on now (`eventsOn`), sent after its manifest is taken and on every change. */
export const EventsOnNotice = z.object({ on: z.array(EventLocalName) });
export type EventsOnNotice = z.infer<typeof EventsOnNotice>;

/** The window modes a hook gathers events in (the hooks system's payload builds on these). */
export const EVENT_WINDOW_MODES = ['each', 'debounce', 'batch', 'once'] as const;
export const EventWindowMode = z.enum(EVENT_WINDOW_MODES);
export type EventWindowMode = z.infer<typeof EventWindowMode>;

// ─── Hooks ─────────────────────────────────────────────────────────────────

/** The first-party system that reacts to events (`systems/hooks`). */
export const HOOKS_SYSTEM = 'hooks';
/** The kind its hooks are saved fns of. */
export const HOOK_KIND = 'hooks/hook';
/** The id of the one durable consumer the hub keeps for every hook (kind `hooks`). */
export const HOOKS_CONSUMER = 'hooks';
/** The most event patterns one hook listens to. */
export const HOOK_EVENTS_MAX = 20;

/**
 * The parts of a hook's payload the hub reads to deliver events to it; the rest is the hooks system's own.
 * `on.types` holds, per event name, the payload type hash (the catalog's `typeHash`) its programs were checked
 * against, so the hub can say when a type changed under it.
 */
export const HookListen = z.object({
  on: z.object({
    events: z.array(EventPattern).min(1).max(HOOK_EVENTS_MAX),
    /** Whether it hears test events (`hub/event_emit_test`). */
    tests: z.boolean().optional(),
    types: z.record(z.string(), z.string()).optional(),
  }).loose(),
  paused: z.unknown().optional(),
}).loose();
export type HookListen = z.infer<typeof HookListen>;

// ─── The hub option and the admin API ─────────────────────────────────────────

/** The hub option holding the events settings (`hubOptions`, Settings › Hub › Events). */
export const EVENTS_OPTION = 'events';

/** Who may make listeners (hooks): everyone, admins, or the members of some groups (and admins). */
export const EventListenerMakers = z.union([z.enum(['everyone', 'admins']), z.array(ActorId).min(1)]);
export type EventListenerMakers = z.infer<typeof EventListenerMakers>;

/**
 * The hub's events settings: who may make hooks and with which reaction presets (absent: all but "call any fn"),
 * each person's daily caps, how deep a cause chain may go before hooks stop firing, whether personal events may be
 * embedded by a cloud embedder, and the kill switch that pauses every hook (events still store).
 */
export const EventsHubSettings = z.object({
  hooks: z.object({
    who: EventListenerMakers,
    /** The reaction presets people who aren't admins may use (the hook builder's); absent: all but `fn`. */
    kinds: z.array(z.string().min(1).max(40)).max(40).optional(),
  }),
  perPerson: z.object({
    firingsPerDay: z.number().int().min(0).max(100_000),
    activeHooks: z.number().int().min(0).max(10_000),
    /** Spend through hooks a day (USD); absent: the person's own budgets decide. */
    spendPerDay: z.number().min(0).max(100_000).optional(),
  }),
  maxDepth: z.number().int().min(1).max(EVENT_MAX_DEPTH_CAP),
  /** Embed `personal` events with a cloud embedder too (default: only a local one embeds them). */
  embedPersonalInCloud: z.boolean(),
  /** "Pause all hooks": the hook engine fires nothing while on; events still store. */
  pauseHooks: z.boolean(),
  /**
   * Inbound webhooks (`webhooks.ts`): who may make endpoints of their own besides admins. Absent: admins only. An
   * endpoint whose owner may no longer make one stops answering until they may again.
   */
  webhooks: z.object({ who: EventListenerMakers }).optional(),
});
export type EventsHubSettings = z.infer<typeof EventsHubSettings>;

/**
 * The reaction presets of the hook builder (`EventsHubSettings.hooks.kinds`), each a kind of target fn:
 *
 * - `notify`: `hooks/notify` (a notice to the hook's owner);
 * - `task`: `tasks/create`;
 * - `chat`: `hub/chat_send` (into a chat);
 * - `schedule`: `schedule/add` ("remind me a day before");
 * - `program`: a code program (`code/program`, the "little code programs");
 * - `api`: an api fn (`api/request`, webhooks out);
 * - `agent`: an agent (a model answers: `hub/agent`, `claude/send`, `tasks/worker`, a fn named `agent…` or `ask…`);
 * - `fn`: any other fn the person may run ("call any fn").
 */
export const HOOK_PRESETS = ['notify', 'task', 'chat', 'schedule', 'program', 'api', 'agent', 'fn'] as const;
export const HookPreset = z.enum(HOOK_PRESETS);
export type HookPreset = z.infer<typeof HookPreset>;

/** The presets people who aren't admins may use when the admin hasn't chosen: all but "call any fn". */
export const HOOK_PRESETS_DEFAULT: readonly HookPreset[] = HOOK_PRESETS.filter((preset) => preset !== 'fn');

/** The fixed target of each preset that has one. */
export const HOOK_PRESET_FNS: Readonly<Partial<Record<HookPreset, string>>> = {
  notify: 'hooks/notify', task: 'tasks/create', chat: 'hub/chat_send', schedule: 'schedule/add',
};
/** The kind of fn each preset that picks among fns of one kind runs. */
export const HOOK_PRESET_KINDS: Readonly<Partial<Record<HookPreset, string>>> = { program: 'code/program', api: 'api/request' };

/** Whether a fn answers with a model (an agent, a chat, Claude): such targets need a spend cap per firing. */
export function isAgentFn(fn: string): boolean {
  return /^(hub\/(chat_send|subagent|agent|chat)|claude\/send|tasks\/worker)$/.test(fn) || /(^|\/)(agent|ask)[a-z_]*$/.test(fn);
}

/** Which preset a hook's target is: by its fixed fn, its kind, or an agent; anything else is "call any fn". */
export function hookPresetOf(target: string, kind?: string): HookPreset {
  for (const preset of HOOK_PRESETS) if (HOOK_PRESET_FNS[preset] === target) return preset;
  for (const preset of HOOK_PRESETS) if (kind !== undefined && HOOK_PRESET_KINDS[preset] === kind) return preset;
  return isAgentFn(target) ? 'agent' : 'fn';
}

/** The presets a person may use: every one for admins, else the admin's choice (absent: all but `fn`). */
export function allowedPresets(settings: Pick<EventsHubSettings, 'hooks'>, admin: boolean): HookPreset[] {
  if (admin) return [...HOOK_PRESETS];
  const chosen = settings.hooks.kinds;
  if (chosen === undefined) return [...HOOK_PRESETS_DEFAULT];
  return HOOK_PRESETS.filter((preset) => chosen.includes(preset));
}

/** Whether a person may make hooks at all: everyone, admins, or the members of the chosen groups (and admins). */
export function mayMakeHooks(settings: Pick<EventsHubSettings, 'hooks'>, admin: boolean, groups: readonly string[]): boolean {
  const who = settings.hooks.who;
  if (admin || who === 'everyone') return true;
  return who !== 'admins' && who.some((group) => groups.includes(group));
}

/** What the hook builder may offer the person asking (`hookRules`): whether they may make hooks, and with which presets. */
export const HookRules = z.object({
  mayMake: z.boolean(),
  presets: z.array(HookPreset),
  /** Admins may use every preset whatever the setting says. */
  admin: z.boolean(),
  /** How deep a cause chain may go (the admin's `maxDepth`), shown beside the limits. */
  maxDepth: z.number().int().min(1),
  /** "Pause all hooks" is on: nothing fires (events still store). */
  paused: z.boolean(),
});
export type HookRules = z.infer<typeof HookRules>;

/** The events settings a hub starts with. */
export const EVENTS_HUB_DEFAULT: EventsHubSettings = {
  hooks: { who: 'everyone' }, perPerson: { firingsPerDay: 500, activeHooks: 50 }, maxDepth: EVENT_MAX_DEPTH, embedPersonalInCloud: false, pauseHooks: false,
};

/** The events settings with who set them last. */
export const EventsHubSettingsView = z.object({ value: EventsHubSettings, setBy: ActorId.optional(), updatedAt: Timestamp.optional() });
export type EventsHubSettingsView = z.infer<typeof EventsHubSettingsView>;

/** What the catalog page asks: one system's types, one origin, or words in names and descriptions. */
export const EventCatalogQuery = z.object({
  system: SystemName.optional(),
  origin: EventOrigin.optional(),
  text: z.string().max(200).optional(),
  /** Counts over the last this many days (default 1). */
  days: z.number().int().min(1).max(EVENT_COUNTS_DAYS).optional(),
});
export type EventCatalogQuery = z.infer<typeof EventCatalogQuery>;

/** One catalog row: the type with its settings, its counts over the asked days, and the consumers that hear it. */
export const EventTypeRow = EventTypeRecord.extend({
  count: z.number().int().min(0),
  dropped: z.number().int().min(0),
  /** The durable consumers whose patterns match it (`system:tasks`, `hooks`). */
  heardBy: z.array(z.string()),
});
export type EventTypeRow = z.infer<typeof EventTypeRow>;

/** A change to one type's settings (only the fields given change). */
export const SetEventSettings = z.object({ name: QualifiedName, settings: EventSettings.partial() });
export type SetEventSettings = z.infer<typeof SetEventSettings>;

/** Every type of a system on or off (of one origin: its record events, its declared ones), or only those off by default. */
export const SetSystemEvents = z.object({ system: SystemName, enabled: z.boolean(), origin: EventOrigin.optional(), offByDefault: z.boolean().optional() });
export type SetSystemEvents = z.infer<typeof SetSystemEvents>;

/**
 * A page of the log, newest first (`before`: the seq to read below, from the last page's `next`), filtered by names
 * or patterns, systems, subject, who caused it, a time range and words in titles. Only what the asker may see.
 */
export const EventLogQuery = z.object({
  before: z.number().int().min(1).optional(),
  /** Names or patterns (`tasks/task.done`, `*\/mail.received`, `tasks/*`). */
  events: z.array(z.string().min(1).max(200)).max(50).optional(),
  systems: z.array(SystemName).max(50).optional(),
  subject: EventSubjectRef.optional(),
  actor: ActorId.optional(),
  run: RunId.optional(),
  from: Timestamp.optional(),
  to: Timestamp.optional(),
  /** Words the title holds (a plain match; search by meaning is the search page's). */
  text: z.string().max(200).optional(),
  tests: z.boolean().optional(),
  limit: z.number().int().min(1).max(EVENT_PAGE).optional(),
});
export type EventLogQuery = z.infer<typeof EventLogQuery>;

/** One event as a list or the tail shows it: no payload, and `withheld` when its payload opens only on purpose. */
export const EventLogItem = EventView.omit({ payload: true, for: true }).extend({
  /** An admin looking at someone's personal event: its payload opens only with "Show details" (audited). */
  withheld: z.literal(true).optional(),
});
export type EventLogItem = z.infer<typeof EventLogItem>;

export const EventLogPage = z.object({ items: z.array(EventLogItem), next: z.number().int().min(1).optional() });
export type EventLogPage = z.infer<typeof EventLogPage>;

/** One event by id; `details` opens a personal payload an admin would otherwise not see (and is audited). */
export const EventGet = z.object({ id: EventId, details: z.boolean().optional() });
export type EventGet = z.infer<typeof EventGet>;

/** One event in full: its payload (unless withheld), the event that caused it and the ones it caused. */
export const EventDetail = z.object({
  event: EventView,
  withheld: z.literal(true).optional(),
  /** Its payload's untrusted fields (outsiders wrote them). */
  untrusted: z.array(z.string()),
  cause: EventLogItem.optional(),
  caused: z.array(EventLogItem),
});
export type EventDetail = z.infer<typeof EventDetail>;

// ─── Search ───────────────────────────────────────────────────────────────────

/**
 * A stored event's key in the hub's index: `event#<audience owner>#<id>`, the owner being the person the audience
 * names first (`audOwner`) and `-` when it names none. A key prefix then keeps a search to one person's own events
 * cheaply, as records are keyed `<type>#<owner>#<id>`; other audiences are judged after, joined to the log.
 */
export function eventIndexKey(record: Pick<EventRecord, 'id' | 'audOwner'>): string {
  return `event#${record.audOwner ?? '-'}#${record.id}`;
}

/** The id at the end of an event's index key, when it is one. */
export function eventIdOfKey(key: string): EventId | undefined {
  const parsed = EventId.safeParse(key.slice(key.lastIndexOf('#') + 1));
  return parsed.success ? parsed.data : undefined;
}

/** How many hits an event search gives at most. */
export const EVENT_SEARCH_MAX = 100;

/**
 * A search of the log by words and meaning (`hub/events_search`, the web's `eventSearch`): best first when there are
 * words, else newest first; narrowed by names or patterns, systems, subject ("Events about this": a record's type and
 * id), who caused it and a time range. Only what the asker may see.
 */
export const EventSearchQuery = z.object({
  /** Words, or what you mean: matched against each event's title and search fields by words and meaning. */
  query: z.string().max(500).optional(),
  /** Names or patterns (`tasks/task.state_changed`, `*\/mail.received`, `tasks/*`). */
  events: z.array(z.string().min(1).max(200)).max(50).optional(),
  systems: z.array(SystemName).max(50).optional(),
  subject: EventSubjectRef.optional(),
  actor: ActorId.optional(),
  from: Timestamp.optional(),
  to: Timestamp.optional(),
  /** Words alone, meaning alone, or both (the default). */
  match: z.enum(['words', 'meaning', 'both']).optional(),
  limit: z.number().int().min(1).max(EVENT_SEARCH_MAX).optional(),
});
export type EventSearchQuery = z.infer<typeof EventSearchQuery>;

/** One event a search found: as a list shows it, with which index found it and how close its meaning is. */
export const EventSearchHit = EventLogItem.extend({
  /** Which index found it: words, meaning or both (`SearchMatchedBy`, not imported here: records/content imports this module's neighbours). */
  matched: z.enum(['words', 'meaning', 'both']).optional(),
  /** Cosine similarity of meaning (0 to 1), when its vector was compared. */
  similarity: z.number().min(-1).max(1).optional(),
});
export type EventSearchHit = z.infer<typeof EventSearchHit>;

export const EventSearchPage = z.object({ items: z.array(EventSearchHit) });
export type EventSearchPage = z.infer<typeof EventSearchPage>;

/** The catalog fn's default character budget (`hub/events_catalog`), and the least it takes. */
export const EVENTS_CATALOG_BUDGET = 50_000;
export const EVENTS_CATALOG_BUDGET_MIN = 1_000;

/** The longest `hub/event_wait` waits, in seconds: a minute, ten with more than one person (Pro and Enterprise). */
export const EVENT_WAIT_SECONDS = 60;
export const EVENT_WAIT_SECONDS_PRO = 600;


/** Counts per event over a time range (hourly rows summed across hubs), or per hour of one event. */
export const EventCountsQuery = z.object({
  names: z.array(QualifiedName).max(500).optional(),
  system: SystemName.optional(),
  from: Timestamp,
  to: Timestamp,
  /** Per hour (one name), for a sparkline. */
  hourly: z.boolean().optional(),
});
export type EventCountsQuery = z.infer<typeof EventCountsQuery>;

export const EventCounts = z.object({
  counts: z.array(z.object({ name: QualifiedName, count: z.number().int().min(0), dropped: z.number().int().min(0) })),
  hours: z.array(z.object({ hour: z.string(), count: z.number().int().min(0), dropped: z.number().int().min(0) })).optional(),
});
export type EventCounts = z.infer<typeof EventCounts>;

/** An admin's tick for the personal events of other people a listening system may hear (`EventConsumerRecord.personal`). */
export const SetConsumerPersonal = z.object({ consumer: z.string().min(1), personal: z.array(QualifiedName).max(500) });
export type SetConsumerPersonal = z.infer<typeof SetConsumerPersonal>;

/** Who a live tail subscription is for: the signed-in person. */
export const EventTailParams = z.object({ user: ActorId });
export type EventTailParams = z.infer<typeof EventTailParams>;

// ─── Connections ──────────────────────────────────────────────────────────────

/**
 * A system tells the hub a person's connection failed even after a refresh (`connectionProblem`, `ctx.connectionProblem`):
 * a 401, a revoked grant. The hub marks it as needing to be connected again and fires `hub/connection.needs_reconnect`
 * once, until the person connects it again. Every connect system reports this one way instead of declaring its own event.
 */
export const ConnectionProblem = z.object({
  connection: ConnectionId,
  /** What went wrong, in a few words the person reads ("Google said the sign-in was revoked"). */
  problem: z.string().min(1).max(300),
});
export type ConnectionProblem = z.infer<typeof ConnectionProblem>;
