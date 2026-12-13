/**
 * Record events: every stored type gets `<system>/<Type>.created`, `.updated` and `.removed`, written by the data
 * service **in the same transaction as the record** (an outbox): the log never says a record changed when the change
 * rolled back, and never misses one that committed.
 *
 * - **Declarations** (`recordEventDecls`) are made from the type itself and cataloged with the `record` origin. The
 *   payload names the record (`type`, `id`, `title`, `version`, its `owner`), who changed it (`by`, `bySystem`, `run`)
 *   and its value: `after` typed by the record's own gin type (created, updated), and `before` (updated: only the
 *   top-level fields that differ, named in `changed`; removed: the whole last value). A value too big for an event
 *   (`EVENT_PAYLOAD_MAX`) leaves `before` and `after` out; `changed` still says what moved.
 * - **Audience**: the record's rule, judged when read: whoever sees the type, and its owner for a person-owned one. A
 *   removed record's last owner is stamped with the event, so the rule still holds once the record is gone.
 * - **Defaults**: on, except for types synced from a service (their sync kits' events say it better, and a first
 *   full copy would be a storm) and types whose system marks them `events: false`.
 * - **Folding**: one call that changes more than `EVENT_BULK_FOLD` records of a type (a removal clearing the refs of
 *   many) writes one `hub/records.bulk_changed` with the counts instead, seen by whoever sees the type (admins only for
 *   a person-owned type).
 */
import { Buffer } from 'node:buffer';
import {
  EVENT_BULK_FOLD, EVENT_PAYLOAD_MAX, recordEventName, splitName,
  type EventDecl,
  type ActorId, type DataRecord, type GinTypeDef, type JsonObject, type QualifiedName, type RecordEventChange, type RecordStorage, type RunId, type StampedAudience, type SystemName, type TypeRecord,
} from '@fnloom/core';
import type { HubStore } from '../store/index.ts';
import { HUB_EVENTS_SYSTEM } from './catalog.ts';
import type { EventService } from './service.ts';

/** A stored type, as record events read it. */
export type StoredType = Pick<TypeRecord, 'name' | 'system' | 'description' | 'display' | 'def'> & { readonly records: RecordStorage };

/** The fields every synced record carries (`@fnloom/sdk` `syncedFields`): a type with them is synced from a service. */
const SYNCED_FIELDS = ['providerId', 'accountId', 'syncedAt', 'syncing'] as const;

/** The top-level props of an object type, as the wire has them. */
function propsOf(def: GinTypeDef): GinTypeDef['props'] {
  return def.name === 'obj' ? def.props : undefined;
}

/** Whether a stored type is synced from a service (it carries the sync engine's fields). */
export function isSyncedType(type: Pick<StoredType, 'def'>): boolean {
  const props = propsOf(type.def);
  return props !== undefined && SYNCED_FIELDS.every((field) => Object.hasOwn(props, field));
}

/** The type with every top-level field optional (an `updated` event's `before` holds only the fields that changed). */
function partialOf(def: GinTypeDef): GinTypeDef {
  const props = propsOf(def);
  if (props === undefined) return def;
  return {
    ...def,
    props: Object.fromEntries(Object.entries(props).map(([key, prop]) => [key, prop.type.name === 'optional' ? prop : { ...prop, type: { name: 'optional', generic: { T: prop.type } } }])),
  };
}

const text = { name: 'text' } as const;
const optional = (type: GinTypeDef): GinTypeDef => ({ name: 'optional', generic: { T: type } });
const field = (type: GinTypeDef, docs: string): { type: GinTypeDef; docs: string } => ({ type, docs });

/** A record event's payload type. */
function payloadOf(type: StoredType, change: RecordEventChange): GinTypeDef {
  return {
    name: 'obj',
    props: {
      type: field(text, 'The stored type\'s qualified name.'),
      id: field(text, `The record id (${type.name}).`),
      title: field(text, 'The record\'s title.'),
      version: field({ name: 'num', options: { whole: true, min: 1 } }, 'The record\'s version after the change.'),
      owner: field(optional(text), 'The person the record belongs to, for a person-owned type.'),
      by: field(text, 'Who made the change: an actor id (a person, a system or the hub).'),
      bySystem: field(optional(text), 'The system that made the change, when one did.'),
      run: field(optional(text), 'The run that made the change, when one did.'),
      changed: field({ name: 'list', generic: { V: text } }, change === 'updated' ? 'The top-level fields whose values differ.' : 'Empty, or every field for a value too big to carry.'),
      ...(change === 'created' ? {} : { before: field(optional(change === 'updated' ? partialOf(type.def) : type.def), change === 'updated' ? 'The changed fields\' values before.' : 'The record\'s last value.') }),
      ...(change === 'removed' ? {} : { after: field(optional(type.def), 'The record\'s value after the change.') }),
    },
  };
}

const WORDS: Readonly<Record<RecordEventChange, string>> = { created: 'created', updated: 'changed', removed: 'removed' };

/** A label safe in a title template (no placeholders). */
const plain = (label: string): string => label.replace(/[{}]/g, '');

/** The record events of one stored type. */
export function recordEventDecls(type: StoredType): EventDecl[] {
  const local = splitName(type.name).local;
  const off = type.records.events === false || isSyncedType(type);
  const label = plain(type.display.label);
  const untrustedTitle = type.display.title !== undefined && (type.records.untrusted ?? []).includes(type.display.title);
  return (['created', 'updated', 'removed'] as const).map((change): EventDecl => {
    const sample: JsonObject = { type: type.name, id: 'rec_1', title: label, version: 1, by: 'act_1', changed: [] };
    return {
      name: `${local}.${change}`,
      group: 'records',
      description: `A ${label} record (${type.name}) was ${WORDS[change]}, by anyone: a person, an agent, a system or a removal clearing a ref.${change === 'updated' ? ' `changed` names the fields that differ and `before` holds their old values.' : ''} One call changing more than ${String(EVENT_BULK_FOLD)} records of the type fires one hub/records.bulk_changed instead.`,
      title: `${label} "{{title}}" ${WORDS[change]}`,
      payload: payloadOf(type, change),
      subject: { record: type.name, field: 'id' },
      audience: { record: { type: type.name, field: 'id' } },
      search: { text: ['title'], embed: false },
      ...(untrustedTitle ? { untrusted: ['title'] } : {}),
      sample,
      ...(off ? { default: 'off' as const } : {}),
    };
  });
}

/** One record change of a call, as the data service saw it inside its transaction. */
export interface RecordChangeIn {
  readonly type: StoredType;
  readonly change: RecordEventChange;
  /** The record before (updated, removed). */
  readonly before?: DataRecord | undefined;
  /** The record after (created, updated; for removed, the record as removed: its last version). */
  readonly after: DataRecord;
}

/** Who made a call's changes. */
export interface RecordChangeBy {
  readonly actor: ActorId;
  readonly system?: SystemName | undefined;
  readonly run?: RunId | undefined;
}

/** A plain object, else empty (a record's value read by field). */
function objectOf(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Readonly<Record<string, unknown>> : {}; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- a JSON object, read by key
}

/** The top-level fields whose values differ between two values. */
export function changedFields(before: unknown, after: unknown): string[] {
  const a = objectOf(before);
  const b = objectOf(after);
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((key) => JSON.stringify(a[key]) !== JSON.stringify(b[key])).sort();
}

/** A record event's payload, with its value left out when it would be too big. */
export function recordPayload(change: RecordChangeIn, by: RecordChangeBy): JsonObject {
  const record = change.after;
  const changed = change.change === 'updated' ? changedFields(change.before?.value, record.value) : [];
  const base: JsonObject = {
    type: record.type, id: record.id, title: record.title, version: record.version, by: by.actor, changed,
    ...(record.owner === undefined ? {} : { owner: record.owner }),
    ...(by.system === undefined ? {} : { bySystem: by.system }),
    ...(by.run === undefined ? {} : { run: by.run }),
  };
  const values: JsonObject = {};
  if (change.change !== 'removed') values['after'] = record.value;
  if (change.change === 'removed') values['before'] = change.before?.value ?? record.value;
  if (change.change === 'updated') {
    const old = objectOf(change.before?.value);
    values['before'] = Object.fromEntries(changed.filter((key) => Object.hasOwn(old, key)).map((key) => [key, old[key] as JsonObject[string]])); // eslint-disable-line @typescript-eslint/consistent-type-assertions -- a stored value's field, JSON already
  }
  const full = { ...base, ...values };
  if (Buffer.byteLength(JSON.stringify(full)) <= EVENT_PAYLOAD_MAX) return full;
  // too big to carry: what changed, without the values (a removal names every field it had)
  return { ...base, changed: change.change === 'removed' ? Object.keys(objectOf(record.value)).sort() : changed };
}

/** What a call's record events need: the event service. */
export interface RecordEventsDeps {
  readonly service: () => Pick<EventService, 'emit'>;
}

/** Writes a call's record events inside its transaction, folding big calls. */
export class RecordEvents {
  readonly #deps: RecordEventsDeps;

  constructor(deps: RecordEventsDeps) {
    this.#deps = deps;
  }

  /**
   * Write the events of one call's changes with the transaction's store; returns what to run once it committed (tells
   * the bus and the consumers). A rollback drops the rows with the records, and the returned function is never called.
   */
  async write(tx: HubStore, changes: readonly RecordChangeIn[], by: RecordChangeBy): Promise<() => void> {
    const publishes: Array<() => void> = [];
    const afterCommit = (publish: () => void): void => { publishes.push(publish); };
    const byType = new Map<QualifiedName, RecordChangeIn[]>();
    for (const change of changes) byType.set(change.type.name, [...(byType.get(change.type.name) ?? []), change]);
    const service = this.#deps.service();
    for (const [name, list] of byType) {
      const type = list[0]?.type;
      if (type === undefined) continue;
      if (list.length > EVENT_BULK_FOLD) {
        const count = (change: RecordEventChange): number => list.filter((one) => one.change === change).length;
        // whoever sees the type (a record rule naming no record), or admins for a person-owned type
        const audience: StampedAudience[] = type.records.owner === 'person' ? [{ kind: 'admins' }] : [{ kind: 'record', type: name, id: '-' }];
        await service.emit({ system: HUB_EVENTS_SYSTEM, actor: by.actor, ...(by.run === undefined ? {} : { run: by.run }) }, {
          name: 'records.bulk_changed', audience,
          payload: { type: name, created: count('created'), updated: count('updated'), removed: count('removed'), by: by.actor, ...(by.run === undefined ? {} : { run: by.run }) },
        }, { store: tx, afterCommit });
        continue;
      }
      for (const change of list) {
        // a removed record is gone from the store by now: its last owner is stamped, so its rule still holds
        const audience: StampedAudience[] | undefined = change.change === 'removed'
          ? [{ kind: 'record', type: name, id: change.after.id, ...(change.after.owner === undefined ? {} : { owner: change.after.owner }) }]
          : undefined;
        await service.emit({ system: type.system, ...(by.run === undefined ? { actor: by.actor } : { run: by.run, actor: by.actor }) }, {
          name: recordEventName(name, change.change), payload: recordPayload(change, by), ...(audience === undefined ? {} : { audience }),
        }, { store: tx, afterCommit });
      }
    }
    return () => { for (const publish of publishes) publish(); };
  }
}
