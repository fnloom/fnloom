/**
 * The hub's event fns (group `events`), read by agents, outside MCP clients and the triggers system. Each judges what
 * the asker may see now, as the events module's audience judge does for every other path:
 *
 * - **`events_catalog`**: the event types the asker may listen to (on or off, never `gone`; an admin-only type only for
 *   admins, a group-limited one for its groups' members; a system's only when they may see the system), narrowed by
 *   systems, names or patterns and words (found by words and by meaning: the types are in the index as `eventType`
 *   items), under a character budget (50,000 by default) by progressive disclosure, as `hub/records_types` does: full
 *   detail (fields with docs, title, sample, audience), then descriptions and field names, then descriptions, then
 *   names alone; `omitted` says what was left out and `more` gives calls that show it, each fitting the budget.
 * - **`events_search`**: the log by words and meaning (`EventIndex.search`), best first, or newest first without
 *   words; titles that hold outsiders' words come fenced.
 * - **`event_wait`**: the next event the asker may see that matches names and a payload filter, waited for up to a
 *   minute (ten on hubs with more than one person), answering the event or `timeout`, always with a cursor (the seq
 *   read up to) so a loop that passes it back misses nothing.
 * - **`event_emit_test`** (admins): a test event with the type's sample, heard only by listeners asking for tests.
 * - **`event_type`**: one type in full (its payload type and fields with docs, sample, title, audience in words,
 *   whether it is on, its status, whether the asker may listen), and with `recent` its latest events they may see.
 * - **`event_get`**: one stored event they may see. Untrusted payload fields (written by outsiders) are fenced
 *   (`fenceRecordValue`); `fence: false` is only for runs the triggers system started (its dry runs read text as written).
 */
import {
  audienceRules, EVENT_WAIT_SECONDS, EVENT_WAIT_SECONDS_PRO, EVENTS_CATALOG_BUDGET, fenceRecordValue, fenceUntrusted, Json, JsonObject, matchesEventPattern, QualifiedName, splitName, SystemName,
  titleFields, TRIGGERS_SYSTEM, ActorId, type EventAudienceRule, type EventRecord, type EventSearchHit, type EventTypeRecord, type GinTypeDef,
} from '@fnloom/core';
import { hub as hubContract, type FnRef } from '@fnloom/sdk';
import type { AccessScope } from '../access/index.ts';
import { AudienceJudge, type EventsServices, type EventViewer } from '../events/index.ts';
import { fnError, RunRefused } from '../execution/errors.ts';
import { InvalidArgs, type HubFnCtx, type HubFns } from '../execution/executors.ts';
import type { HubStore } from '../store/index.ts';
import { allRows } from '../store/rows.ts';

/** What the event fns read. */
export interface EventFnDeps {
  readonly events: () => Pick<EventsServices, 'catalog' | 'service'> & Partial<Pick<EventsServices, 'search' | 'nextEvent'>>;
  readonly store: () => HubStore;
  readonly access: (actor: ActorId) => Promise<AccessScope>;
  /** Whether the hub has more than one person (Pro and Enterprise: `people.manage`), so `event_wait` waits longer. */
  readonly manyPeople?: () => boolean;
}

/** The most `more` calls a catalog answer suggests, and the most types one names. */
const MORE_MAX = 5;
const MORE_TYPES = 6;
/** How many types a meaning search of the catalog looks at. */
const TYPE_HITS = 200;
/** The least similarity of meaning a type found by meaning alone needs to be listed. */
const TYPE_FIT = 0.45;

/** The asker of a run: their scope and groups, as the audience judge reads a person. */
async function viewerOf(deps: EventFnDeps, ctx: HubFnCtx): Promise<Extract<EventViewer, { kind: 'person' }>> {
  const actor = ctx.request.run.user.id;
  const groups = (await allRows(deps.store().table('memberships'), { where: { user: actor } })).map((row) => row.group);
  return { kind: 'person', scope: await deps.access(actor), groups };
}

/** Whether a person may make listeners on an event type. */
export function mayListen(type: Pick<EventTypeRecord, 'listeners' | 'system'>, viewer: Extract<EventViewer, { kind: 'person' }>): boolean {
  if (viewer.scope.admin) return true;
  if (!viewer.scope.seesSystem(type.system)) return false;
  if (type.listeners === 'everyone') return true;
  if (type.listeners === 'admins') return false;
  return type.listeners.some((group) => viewer.groups.includes(group));
}

/** A gin type in a few words (`optional list of text`). */
function typeWords(def: GinTypeDef): string {
  const generic = (def as { generic?: Record<string, GinTypeDef> }).generic; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- a wire type's generics, read by name
  const inner = generic?.['T'] ?? generic?.['V'];
  if (def.name === 'optional' && inner !== undefined) return `optional ${typeWords(inner)}`;
  if (def.name === 'list' && inner !== undefined) return `list of ${typeWords(inner)}`;
  const options = (def as { options?: { values?: unknown } }).options?.values; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- an enum's values, read by name
  if (def.name === 'enum' && typeof options === 'object' && options !== null) return `one of ${(Array.isArray(options) ? options.map(String) : Object.keys(options)).join(', ')}`;
  return def.name;
}

/** A payload type's top-level fields with their type in words and docs. */
function fieldsOf(def: GinTypeDef): Array<{ name: string; type: string; docs?: string }> {
  const props = (def as { props?: Record<string, { type: GinTypeDef; docs?: string }> }).props ?? {}; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- an obj type's props as the wire has them
  return Object.entries(props).map(([name, prop]) => ({ name, type: typeWords(prop.type), ...(prop.docs === undefined ? {} : { docs: prop.docs }) }));
}

/** One audience rule in words. */
function ruleWords(rule: EventAudienceRule): string {
  if (rule === 'members') return 'everyone who sees the system';
  if (rule === 'admins') return 'admins';
  if ('record' in rule) return `whoever may see the ${rule.record.type} record in \`${rule.record.field}\``;
  if ('chat' in rule) return `the people in the chat in \`${rule.chat}\``;
  if ('run' in rule) return `whoever may see the run in \`${rule.run}\``;
  if ('person' in rule) return `the person in \`${rule.person}\``;
  if ('people' in rule) return `the people and groups in \`${rule.people}\``;
  return `whoever may see the fn in \`${rule.fn}\``;
}

/** An event as the fns give it: its payload's untrusted fields fenced unless asked not to. */
function shown(record: EventRecord, untrusted: readonly string[], fence: boolean): Shown {
  const payload = record.payload === undefined ? undefined : fence ? fenceRecordValue(record.payload, untrusted, { type: record.name, id: record.id }) : record.payload;
  const optional = Object.entries({
    instance: record.instance, actor: record.actor, run: record.run, chat: record.chat, payload, cause: record.cause, causeTrigger: record.causeTrigger, test: record.test,
    subject: record.subjectKind === undefined || record.subjectId === undefined ? undefined : { kind: record.subjectKind, id: record.subjectId },
  }).filter(([, value]) => value !== undefined);
  return { id: record.id, name: record.name, at: new Date(record.at), title: record.title, system: record.system, depth: record.depth, ...Object.fromEntries(optional) };  
}

/** An event as the fns give it (`EventShown` in the hub's contract). */
type Shown = typeof hubContract.fns.event_get extends FnRef<QualifiedName, unknown, infer R> ? R : never;

/** Whether a type matches the words asked (every word of three letters or more in its name or description). */
function matchesWords(type: EventTypeRecord, query: string | undefined): number {
  if (query === undefined || query.trim() === '') return 1;
  const text = `${type.name} ${type.decl.description} ${type.decl.title}`.toLowerCase().replace(/[_.]/g, ' ');
  const words = query.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length >= 3);
  if (words.length === 0) return 1;
  // a word counts by its stem too ("finished" finds "finish"), so plain words find past-tense names
  return words.filter((word) => text.includes(word) || (word.length > 5 && text.includes(word.slice(0, -2)))).length;
}

/** Register the event fns. */
export function registerEventFns(fns: HubFns, deps: EventFnDeps): void {
  fns.register(hubContract.fns.events_catalog, async (args, ctx) => {
    const viewer = await viewerOf(deps, ctx);
    const all = await deps.events().catalog.list();
    // words and meaning: the catalog's types are in the index (`eventType`), found as fns are
    const found = new Map<string, { rank: number; fits: boolean }>();
    if (args.query !== undefined && args.query.trim() !== '') {
      const hits = await deps.events().search?.findTypes(args.query, TYPE_HITS).catch(() => []) ?? [];
      for (const hit of hits) found.set(hit.name, { rank: hit.rank, fits: hit.matched !== 'meaning' || (hit.similarity ?? 0) >= TYPE_FIT });
    }
    const scored = all
      .filter((type) => type.status !== 'gone' && mayListen(type, viewer))
      .filter((type) => args.systems === undefined || args.systems.includes(type.system))
      .filter((type) => args.events === undefined || args.events.some((pattern) => pattern === type.name || (pattern.includes('/') && matchesEventPattern(pattern, type.name, type.decl.family))))
      .map((type) => { const hit = found.get(type.name); const words = matchesWords(type, args.query); return { type, score: words + (hit?.fits === true ? 1 + hit.rank : 0) }; })
      .filter((one) => one.score > 0)
      .sort((a, b) => b.score - a.score || a.type.name.localeCompare(b.type.name));
    return catalogAnswer(scored.map((one) => one.type), args.budget ?? EVENTS_CATALOG_BUDGET, args.query);
  });

  fns.register(hubContract.fns.events_search, async (args, ctx) => {
    const search = deps.events().search;
    if (search === undefined) throw new RunRefused(fnError('fatal', 'Event search is not running on this hub.', 'unavailable'));
    const viewer = await viewerOf(deps, ctx);
    const actor = args.actor === undefined ? undefined : ActorId.safeParse(args.actor).data;
    if (args.actor !== undefined && actor === undefined) throw new InvalidArgs([{ path: 'actor', message: `${args.actor} is not an actor id (\`act_…\`).` }]);
    const systems = args.systems?.flatMap((name) => { const parsed = SystemName.safeParse(name); return parsed.success ? [parsed.data] : []; });
    const hits = await search.search({
      ...(args.query === undefined ? {} : { query: args.query }),
      ...(args.events === undefined ? {} : { events: args.events }),
      ...(systems === undefined ? {} : { systems }),
      ...(args.subject === undefined ? {} : { subject: args.subject }),
      ...(actor === undefined ? {} : { actor }),
      ...(args.from === undefined ? {} : { from: timeOf(args.from) }),
      ...(args.to === undefined ? {} : { to: timeOf(args.to) }),
      ...(args.match === undefined ? {} : { match: args.match }),
      limit: args.limit ?? 20,
    }, viewer);
    const untrusted = await untrustedTitles(deps, hits.map((hit) => hit.name));
    return { events: hits.map((hit) => foundOf(hit, untrusted.has(hit.name))) };
  });

  fns.register(hubContract.fns.event_wait, async (args, ctx) => {
    const events = deps.events();
    const viewer = await viewerOf(deps, ctx);
    const most = deps.manyPeople?.() === true ? EVENT_WAIT_SECONDS_PRO : EVENT_WAIT_SECONDS;
    const deadline = Date.now() + Math.min(args.seconds ?? EVENT_WAIT_SECONDS, most) * 1_000;
    let cursor = args.after ?? await events.service.head();
    const judge = new AudienceJudge(deps.store());
    const exact = args.events.every((name) => !name.includes('*')) ? args.events.flatMap((name) => { const parsed = QualifiedName.safeParse(name); return parsed.success ? [parsed.data] : []; }) : undefined;
    const untrusted = new Map<string, readonly string[]>();
    for (;;) {
      // the log after the cursor, in seq order: every row read moves the cursor, seen or not, matching or not
      const read = (await deps.store().table('events').find({
        where: { seq: { gt: cursor }, ...(exact === undefined ? {} : { name: { in: exact } }) }, order: [['seq', 'asc']], limit: 200,
      })).items;
      for (const record of read) {
        cursor = record.seq;
        if (record.test === true || !args.events.some((pattern) => pattern === record.name || matchesEventPattern(pattern, record.name, record.family))) continue;
        if (!matchesWhere(record, args.where)) continue;
        if (!(await judge.visible(record, viewer)).visible) continue;
        if (!untrusted.has(record.name)) untrusted.set(record.name, (await events.catalog.get(record.name))?.record.decl.untrusted ?? []);
        return { event: shown(record, untrusted.get(record.name) ?? [], true), cursor };
      }
      if (read.length === 200) continue;
      const left = deadline - Date.now();
      if (left <= 0 || ctx.signal.aborted) return { timeout: true, cursor };
      // woken by the next stored event here or on another hub on the data; a short wait at most, so nothing waits on a lost wake
      if (events.nextEvent === undefined) await new Promise((resolve) => setTimeout(resolve, Math.min(left, 1_000)));
      else await events.nextEvent(Math.min(left, 2_000), ctx.signal);
    }
  });

  fns.register(hubContract.fns.event_emit_test, async (args, ctx) => {
    const viewer = await viewerOf(deps, ctx);
    if (!viewer.scope.admin) throw new RunRefused(fnError('caller', 'Only admins emit test events.', 'admin-only'));
    const name = QualifiedName.safeParse(args.event);
    const entry = name.success ? await deps.events().catalog.get(name.data) : undefined;
    if (entry === undefined || entry.record.status === 'gone') throw new InvalidArgs([{ path: 'event', message: `There is no event ${args.event}: hub/events_catalog lists them.` }]);
    const payload = args.payload === undefined ? entry.record.decl.sample : JsonObject.safeParse(args.payload).data;
    if (payload === undefined) throw new InvalidArgs([{ path: 'payload', message: 'The payload is a JSON object of the type\'s fields (hub/event_type shows them).' }]);
    const done = await deps.events().service.emit({ system: entry.record.system, actor: viewer.scope.actor, test: true }, { name: entry.record.name, payload });
    return { stored: done.stored, ...(done.id === undefined ? {} : { id: done.id }), ...(done.why === undefined ? {} : { why: done.why }), ...(done.problem === undefined ? {} : { problem: done.problem }) };
  });

  fns.register(hubContract.fns.event_type, async (args, ctx) => {
    const name = QualifiedName.safeParse(args.event);
    const entry = name.success ? await deps.events().catalog.get(name.data) : undefined;
    const viewer = await viewerOf(deps, ctx);
    if (entry === undefined || !viewer.scope.seesSystem(splitName(entry.record.name).system)) {
      throw new InvalidArgs([{ path: 'event', message: `There is no event ${args.event} you may see: hub/events_catalog lists them.` }]);
    }
    const { record: type } = entry;
    const recent = args.recent === undefined || args.recent === 0 ? undefined : await recentOf(deps, type, viewer, args.recent);
    return {
      name: type.name, system: type.system, description: type.decl.description, title: type.decl.title,
      ...(type.decl.family === undefined ? {} : { family: type.decl.family }),
      ...(type.decl.group === undefined ? {} : { group: type.decl.group }),
      payload: Json.parse(type.decl.payload), typeHash: type.typeHash, fields: fieldsOf(type.decl.payload), sample: type.decl.sample,
      audience: audienceRules(type.decl.audience).map(ruleWords).join(', or '), sensitivity: type.decl.sensitivity ?? 'normal',
      untrusted: type.decl.untrusted ?? [], on: type.enabled, status: type.status, mayListen: mayListen(type, viewer),
      forOnePerson: audienceRules(type.decl.audience).every((rule) => typeof rule === 'object' && 'person' in rule),
      ...(recent === undefined ? {} : { recent }),
    };
  });

  fns.register(hubContract.fns.event_get, async (args, ctx) => {
    const viewer = await viewerOf(deps, ctx);
    const id = args.id.startsWith('evt_') ? args.id : `evt_${args.id}`;
    const record = await deps.events().service.get(id, viewer);  
    if (record === undefined) throw new InvalidArgs([{ path: 'id', message: `There is no event ${args.id} you may see.` }]);
    if (args.fence === false && !(await startedByTriggers(deps.store(), ctx))) {
      throw new RunRefused(fnError('caller', 'Untrusted text comes fenced: only the triggers system\'s own runs read it as written.', 'fenced'));
    }
    const type = await deps.events().catalog.get(record.name);
    return shown(record, type?.record.decl.untrusted ?? [], args.fence !== false);
  });
}

/** The latest events of a type the viewer may see, newest first. */
async function recentOf(deps: EventFnDeps, type: EventTypeRecord, viewer: EventViewer, count: number): Promise<Shown[]> {
  const judge = new AudienceJudge(deps.store());
  const page = await deps.store().table('events').find({ where: { name: type.name }, order: [['seq', 'desc']], limit: 200 });
  const out: Shown[] = [];
  for (const record of page.items) {
    if (record.test === true) continue;
    if (!(await judge.visible(record, viewer)).visible) continue;
    out.push(shown(record, type.decl.untrusted ?? [], true));
    if (out.length >= count) break;
  }
  return out;
}

/** Whether the run was called by a run of the triggers system (its kind's runs, its fns). */
async function startedByTriggers(store: HubStore, ctx: HubFnCtx): Promise<boolean> {
  const parent = ctx.request.run.parent === undefined ? undefined : await store.table('runs').get(ctx.request.run.parent);
  return parent?.system === TRIGGERS_SYSTEM;
}

/** A time an arg gives (a date, or ms). */
function timeOf(value: Date | number | string): number {
  return value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(value);
}

/** Whether an event's payload has every field a `where` names at its value (a summary-kept event has no payload). */
function matchesWhere(record: EventRecord, where: Readonly<Record<string, string | number | boolean>> | undefined): boolean {
  if (where === undefined) return true;
  const entries = Object.entries(where);
  if (entries.length === 0) return true;
  const payload = record.payload;
  return payload !== undefined && entries.every(([field, value]) => payload[field] === value);
}

/** The event names among some whose titles hold words outsiders wrote (their title names an untrusted field). */
async function untrustedTitles(deps: EventFnDeps, names: readonly QualifiedName[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (const name of new Set(names)) {
    const decl = (await deps.events().catalog.get(name))?.record.decl;
    const untrusted = new Set(decl?.untrusted ?? []);
    if (decl !== undefined && titleFields(decl.title).some((path) => untrusted.has(path.split('.')[0] ?? path))) out.add(name);
  }
  return out;
}

/** A search hit as the fn gives it, its title fenced when outsiders wrote part of it. */
function foundOf(hit: EventSearchHit, fence: boolean) {
  const optional = Object.entries({
    subject: hit.subject, actor: hit.actor, run: hit.run, chat: hit.chat, matched: hit.matched, similarity: hit.similarity,
  }).filter(([, value]) => value !== undefined);
  return {
    id: hit.id, name: hit.name, at: new Date(hit.at), system: hit.system,
    title: fence ? fenceUntrusted(hit.title, { what: `${hit.name} title`, id: hit.id }) : hit.title,
    ...Object.fromEntries(optional),
  };
}

/** The four levels of detail, most first. */
const LEVELS = ['full', 'fields', 'descriptions', 'names'] as const;
type Detail = (typeof LEVELS)[number];

/** One type at a level of detail. */
function lineOf(type: EventTypeRecord, detail: Detail) {
  const fields = fieldsOf(type.decl.payload);
  return {
    name: type.name, on: type.enabled,
    ...(detail === 'names' ? {} : { description: type.decl.description }),
    ...(detail === 'full' || detail === 'fields' ? { fields: fields.map((field) => field.name) } : {}),
    ...(detail === 'full' ? {
      title: type.decl.title, payload: fields, sample: type.decl.sample, audience: audienceRules(type.decl.audience).map(ruleWords).join(', or '),
      ...(type.decl.sensitivity === 'personal' ? { personal: true } : {}),
    } : {}),
    ...(type.decl.family === undefined ? {} : { family: type.decl.family }),
  };
}

/** A list's size as the answer carries it. */
function sizeOf(value: unknown): number {
  return JSON.stringify(value).length;
}

/**
 * The catalog's answer for the types that matched, best first, under a budget: the first level of detail whose list
 * fits; at names alone, as many as fit and the rest counted. What was left out is said (`omitted`), with calls that
 * show it (`more`): the types left out, a few dozen names at a time, then the listed ones in full, a few at a time,
 * each call fitting the budget.
 */
export function catalogAnswer(types: readonly EventTypeRecord[], budget: number, query?: string) {
  const full = types.map((type) => lineOf(type, 'full'));
  const fullSize = sizeOf(full);
  let level = 4;
  let kept: Array<ReturnType<typeof lineOf>> = [];
  for (const [index, detail] of LEVELS.entries()) {
    const lines = detail === 'full' ? full : types.map((type) => lineOf(type, detail));
    if (sizeOf(lines) <= budget) { level = index + 1; kept = lines; break; }
    if (detail === 'names') {
      let size = 2;
      for (const line of lines) {
        size += sizeOf(line) + 1;
        if (size > budget) break;
        kept.push(line);
      }
    }
  }
  const detail = LEVELS[level - 1] ?? 'names';
  const left = types.slice(kept.length);
  const listed = types.slice(0, kept.length);
  const omitted = level === 1 && left.length === 0 ? undefined : { types: left.length, details: level === 1 ? 0 : listed.length, chars: Math.max(0, fullSize - sizeOf(kept)) };
  const more: Array<{ args: { events: string[] }; gives: string }> = [];
  if (left.length > 0) {
    const names = left.slice(0, MORE_TYPES * 4).map((type) => type.name);
    more.push({ args: { events: names }, gives: `${String(names.length)} of the ${String(left.length)} types left out${query === undefined ? '' : ' (best first)'}` });
  }
  if (level > 1) {
    // the listed types in full, a few per call, each call fitting the budget
    let batch: EventTypeRecord[] = [];
    let size = 2;
    const flush = (): void => {
      if (batch.length > 0 && more.length < MORE_MAX) more.push({ args: { events: batch.map((type) => type.name) }, gives: `${batch.map((type) => type.name).join(', ')} in full` });
      batch = [];
      size = 2;
    };
    for (const type of listed) {
      if (more.length >= MORE_MAX) break;
      const one = sizeOf(lineOf(type, 'full')) + 1;
      if (batch.length >= MORE_TYPES || (batch.length > 0 && size + one > budget)) flush();
      batch.push(type);
      size += one;
    }
    flush();
  }
  const hint = types.length === 0
    ? 'Nothing matched: try other words, or no filters at all.'
    : omitted === undefined
      ? 'Load the one that fits with hub/event_type before writing a trigger on it or searching for its events.'
      : 'Not everything fit: make one of the `more` calls, or narrow with `systems`, `events` or `query`. Load one in full with hub/event_type.';
  return {
    detail, level, types: kept, left: left.length, budget,
    ...(omitted === undefined ? {} : { omitted }), ...(more.length === 0 ? {} : { more: more.slice(0, MORE_MAX) }), hint,
  };
}
