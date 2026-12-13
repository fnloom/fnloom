/**
 * The event pages' logic, kept apart from the views so it is tested alone: an event name in words, a payload as rows
 * of a table (untrusted fields marked), the live tail's buffer (newest first, capped, filtered as the history is), the
 * filters as the log's query, where an event's subject leads, and the catalog's words (who may listen, its audience,
 * its counts).
 */
import { z } from 'zod';
import { matchesEventPattern, payloadFieldsOf, SystemName, TRIGGERS_SYSTEM, type EventDecl, type EventLogItem, type EventLogQuery, type EventSubjectRef, type EventTypeRecord, type GinTypeDef, type Json, type QualifiedName } from '@fnloom/core';

/** The triggers system, whose builder (`new`) and "My events" (`events`) pages other pages link to when it is live. */
export const TRIGGERS = SystemName.parse(TRIGGERS_SYSTEM);

/** A stored type's record events: `notes/Note` → `notes/Note.created`, `.updated`, `.removed`. */
export function recordEventNames(type: string): string[] {
  return ['created', 'updated', 'removed'].map((change) => `${type}.${change}`);
}

/** An event name as people read it: `tasks/task.state_changed` → "task state changed". */
export function eventWords(name: string): string {
  const at = name.indexOf('/');
  return (at < 0 ? name : name.slice(at + 1)).replace(/[._]/g, ' ');
}

/** One row of a payload table. */
export interface PayloadRow {
  readonly field: string;
  readonly value: string;
  /** Text outsiders wrote (a mail subject): shown as data, never as instructions. */
  readonly untrusted: boolean;
  readonly docs: string;
  /** A value that is itself a list or an object: shown as JSON. */
  readonly nested: boolean;
}

/** A value as one line or a block of JSON. */
function shown(value: Json | undefined): { readonly value: string; readonly nested: boolean } {
  if (value === undefined || value === null) { return { value: '', nested: false }; }
  if (typeof value === 'object') { return { value: JSON.stringify(value, null, 2), nested: true }; }
  return { value: String(value), nested: false };
}

/** A payload as table rows: the type's fields in their order (with docs), then any others it has. */
export function payloadRows(payload: Readonly<Record<string, Json>> | undefined, untrusted: readonly string[], type?: GinTypeDef): PayloadRow[] {
  if (payload === undefined) { return []; }
  const fields = type === undefined ? [] : payloadFieldsOf(type);
  const known = new Set(fields.map((field) => field.name));
  const rows = fields.filter((field) => field.name in payload).map((field): PayloadRow => ({ field: field.name, docs: field.docs, untrusted: untrusted.includes(field.name), ...shown(payload[field.name]) }));
  const rest = Object.keys(payload).filter((field) => !known.has(field)).map((field): PayloadRow => ({ field, docs: '', untrusted: untrusted.includes(field), ...shown(payload[field]) }));
  return [...rows, ...rest];
}

/** What the person filters the log by. */
export interface EventFilters {
  /** An event name or pattern (`tasks/*`, `*\/mail.received`). */
  readonly event: string;
  readonly system: string;
  /** Who caused it (admins: anyone's id). */
  readonly actor: string;
  /** Words in titles. */
  readonly text: string;
  /** The subject, when the page is about one thing. */
  readonly subject?: EventSubjectRef | undefined;
}

export const NO_FILTERS: EventFilters = { event: '', system: '', actor: '', text: '' };

/** The filters as the log's query (empty ones left out). */
export function logQuery(filters: EventFilters, before?: number): EventLogQuery {
  const event = filters.event.trim();
  const system = filters.system.trim();
  const actor = filters.actor.trim();
  const text = filters.text.trim();
  return {
    ...(event === '' ? {} : { events: [event] }),
    ...(system === '' ? {} : { systems: [system as never] }), // eslint-disable-line @typescript-eslint/consistent-type-assertions -- a system's name as typed; the hub checks it
    ...(actor === '' ? {} : { actor: actor as never }), // eslint-disable-line @typescript-eslint/consistent-type-assertions -- an actor id as typed; the hub checks it
    ...(text === '' ? {} : { text }),
    ...(filters.subject === undefined ? {} : { subject: filters.subject }),
    ...(before === undefined ? {} : { before }),
    limit: 50,
  };
}

/** Whether a tail item passes the filters the history has (the hub sent only what the person may see). */
export function passes(item: EventLogItem, filters: EventFilters): boolean {
  const event = filters.event.trim();
  if (event !== '' && !(event.includes('*') ? matchesEventPattern(event, item.name, item.family) : item.name === event)) { return false; }
  if (filters.system.trim() !== '' && item.system !== filters.system.trim()) { return false; }
  if (filters.actor.trim() !== '' && item.actor !== filters.actor.trim()) { return false; }
  if (filters.text.trim() !== '' && !item.title.toLowerCase().includes(filters.text.trim().toLowerCase())) { return false; }
  if (filters.subject !== undefined && (item.subject?.kind !== filters.subject.kind || item.subject.id !== filters.subject.id)) { return false; }
  return true;
}

/** How many tail items are kept on the page. */
export const TAIL_KEEP = 50;

/** The tail with one more item: newest first, without a repeat, at most `TAIL_KEEP`. */
export function withTailItem(tail: readonly EventLogItem[], item: EventLogItem): EventLogItem[] {
  if (tail.some((one) => one.id === item.id)) { return [...tail]; }
  return [item, ...tail].slice(0, TAIL_KEEP);
}

/** Where an event's subject leads: a record of a stored type (`notes/Note`), a run, a chat, a fn; or nowhere. */
export type SubjectTarget =
  | { readonly kind: 'record'; readonly type: QualifiedName; readonly id: string }
  | { readonly kind: 'run' | 'chat' | 'fn'; readonly id: string }
  | { readonly kind: 'none' };

/** Where a subject leads. */
export function subjectTarget(subject: EventSubjectRef | undefined): SubjectTarget {
  if (subject === undefined) { return { kind: 'none' }; }
  if (/^[a-z][a-z0-9-]*\/[A-Z][A-Za-z0-9]*$/.test(subject.kind)) { return { kind: 'record', type: subject.kind as QualifiedName, id: subject.id }; } // eslint-disable-line @typescript-eslint/consistent-type-assertions -- checked by the pattern
  if (subject.kind === 'run' && subject.id.startsWith('run_')) { return { kind: 'run', id: subject.id }; }
  if ((subject.kind === 'chat' || subject.kind === 'session') && subject.id.startsWith('ses_')) { return { kind: 'chat', id: subject.id }; }
  if (subject.kind === 'fn' && subject.id.includes('/')) { return { kind: 'fn', id: subject.id }; }
  return { kind: 'none' };
}

/** Who may listen to a type, in words. */
export function listenersWords(type: Pick<EventTypeRecord, 'listeners'>, groupName: (id: string) => string = (id) => id): string {
  if (type.listeners === 'everyone') { return 'Everyone who may see it'; }
  if (type.listeners === 'admins') { return 'Admins only'; }
  return `Admins and ${type.listeners.map(groupName).join(', ')}`;
}

/** Who may see one event of a type, in words, from its declared audience. */
export function audienceWords(decl: Pick<EventDecl, 'audience'>): string {
  const rules = Array.isArray(decl.audience) ? decl.audience : [decl.audience];
  return rules.map((rule) => {
    if (rule === 'members') { return 'everyone who sees the system'; }
    if (rule === 'admins') { return 'admins'; }
    if ('record' in rule) { return `whoever may see the ${rule.record.type} record`; }
    if ('chat' in rule) { return 'the chat’s people'; }
    if ('run' in rule) { return 'whoever may see the run'; }
    if ('person' in rule) { return 'the person it is about'; }
    if ('people' in rule) { return 'the people and groups it names'; }
    return 'whoever may see the fn';
  }).join(', or ');
}

/** The catalog's filter chips. */
export const CatalogFilterChoice = z.enum(['all', 'on', 'off', 'dropped', 'personal', 'heard']);
export type CatalogFilter = z.infer<typeof CatalogFilterChoice>;

/** Whether a catalog row passes a filter chip and the words typed. */
export function catalogShows(row: Pick<EventTypeRecord, 'name' | 'enabled' | 'decl'> & { readonly dropped: number; readonly heardBy: readonly string[] }, filter: CatalogFilter, words: string): boolean {
  const text = words.trim().toLowerCase();
  if (text !== '' && !`${row.name} ${row.decl.description}`.toLowerCase().includes(text)) { return false; }
  switch (filter) {
    case 'on': return row.enabled;
    case 'off': return !row.enabled;
    case 'dropped': return row.dropped > 0;
    case 'personal': return row.decl.sensitivity === 'personal';
    case 'heard': return row.heardBy.length > 0;
    default: return true;
  }
}

/** Catalog rows grouped by system, in the order given. */
export function bySystem<T extends { readonly system: string }>(rows: readonly T[]): Array<{ readonly system: string; readonly rows: T[] }> {
  const groups = new Map<string, T[]>();
  for (const row of rows) { groups.set(row.system, [...(groups.get(row.system) ?? []), row]); }
  return [...groups].map(([system, items]) => ({ system, rows: items }));
}

/** A consumer's id in words: `system:tasks` → "tasks (system)", `triggers` → "Triggers". */
export function consumerWords(id: string): string {
  if (id === 'triggers') { return 'Triggers'; }
  const at = id.indexOf(':');
  return at < 0 ? id : `${id.slice(at + 1)} (${id.slice(0, at)})`;
}
