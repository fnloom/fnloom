/**
 * The hub's event fns, read by the agents that write triggers and by the triggers system (`hub/events_catalog`,
 * `hub/event_type`, `hub/event_get`). Each judges what the asker may see now, as the events module's audience judge
 * does for every other path:
 *
 * - **`events_catalog`**: the event types the asker may listen to (on or off, never `gone`; an admin-only type only for
 *   admins, a group-limited one for its groups' members; a system's only when they may see the system), narrowed by
 *   systems, names or patterns and words, under a character budget: descriptions and payload fields while they fit,
 *   then descriptions, then names, saying how many were left out.
 * - **`event_type`**: one type in full (its payload type and fields with docs, sample, title, audience in words,
 *   whether it is on, its status, whether the asker may listen), and with `recent` its latest events they may see.
 * - **`event_get`**: one stored event they may see. Untrusted payload fields (written by outsiders) are fenced
 *   (`fenceRecordValue`); `fence: false` is only for runs the triggers system started (its dry runs read text as written).
 */
import {
  audienceRules, fenceRecordValue, Json, matchesEventPattern, QualifiedName, splitName, TRIGGERS_SYSTEM, type ActorId, type EventAudienceRule, type EventRecord,
  type EventTypeRecord, type GinTypeDef,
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
  readonly events: () => Pick<EventsServices, 'catalog' | 'service'>;
  readonly store: () => HubStore;
  readonly access: (actor: ActorId) => Promise<AccessScope>;
}

/** The most characters the catalog answers with. */
const CATALOG_BUDGET = 12_000;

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
  return { id: record.id, name: record.name, at: new Date(record.at), title: record.title, system: record.system, depth: record.depth, ...Object.fromEntries(optional) } as Shown; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the present fields of the contract's shape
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
    const scored = all
      .filter((type) => type.status !== 'gone' && mayListen(type, viewer))
      .filter((type) => args.systems === undefined || args.systems.includes(type.system))
      .filter((type) => args.events === undefined || args.events.some((pattern) => pattern === type.name || (pattern.includes('/') && matchesEventPattern(pattern, type.name, type.decl.family))))
      .map((type) => ({ type, score: matchesWords(type, args.query) }))
      .filter((one) => one.score > 0)
      .sort((a, b) => b.score - a.score || a.type.name.localeCompare(b.type.name));
    const line = (type: EventTypeRecord, detail: 'fields' | 'descriptions' | 'names') => ({
      name: type.name, on: type.enabled,
      ...(detail === 'names' ? {} : { description: type.decl.description }),
      ...(detail === 'fields' ? { fields: fieldsOf(type.decl.payload).map((field) => field.name) } : {}),
      ...(type.decl.family === undefined ? {} : { family: type.decl.family }),
    });
    for (const detail of ['fields', 'descriptions', 'names'] as const) {
      const types = scored.map(({ type }) => line(type, detail));
      if (JSON.stringify(types).length <= CATALOG_BUDGET || detail === 'names') {
        const kept: typeof types = [];
        let size = 0;
        for (const type of types) {
          size += JSON.stringify(type).length;
          if (size > CATALOG_BUDGET) break;
          kept.push(type);
        }
        const left = types.length - kept.length;
        const hint = scored.length === 0
          ? 'Nothing matched: try other words, or no filters at all.'
          : left > 0 || detail !== 'fields'
            ? 'Narrow with `systems`, `events` or `query` to see more of each; load one in full with hub/event_type.'
            : 'Load the one that fits with hub/event_type before writing a trigger on it.';
        return { detail, types: kept, left, hint };
      }
    }
    return { detail: 'names' as const, types: [], left: scored.length };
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
    const record = await deps.events().service.get(id as EventRecord['id'], viewer); // eslint-disable-line @typescript-eslint/consistent-type-assertions -- an event id as asked; the store finds it or not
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
