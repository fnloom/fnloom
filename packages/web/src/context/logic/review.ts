/**
 * Context as questions on the context pages, the pure parts: the list's status and asker
 * filters read from and written into its query; each status's badge tone; who may do what to which items (an admin
 * everything, a manager of its group everything, its owner hide and restore their own) and the bulk actions a selection allows; the markers a row
 * shows (a possible duplicate, a contradiction, metadata out of date, a split); the Review kinds and the admin's setting
 * for new context in words; and the item page's facts (its question's dates, its metadata, its history newest first).
 */
import {
  CONTEXT_STATUS_ACTIONS, type ContextAskedBy, type ContextListItem, type ContextRecord, type ContextReviewEntry, type ContextReviewKind, type ContextReviewPage, type ContextStatus, type ContextStatusAction,
  type ContextStatusChange, type Filter, type MetadataField, type NewContextStatus,
} from '@fnloom/core';
import type { IconName, Tone } from '../../ui/index.ts';
import type { SearchQuery } from '../../ui/search.ts';

// ─── The list's filters ────────────────────────────────────────────────────────

/**
 * The statuses the list's status filter offers, in its order (`pending_plan` belongs to plans, not this list; `staged`
 * is offered: the hub lists staged items only when the filter asks for them by name).
 */
export const FILTER_STATUSES = ['active', 'hidden', 'not_applicable', 'pending_approval', 'pending_removal', 'staged'] as const satisfies readonly ContextStatus[];
export type FilterStatus = (typeof FILTER_STATUSES)[number];

/** Each status's badge tone. */
export const STATUS_TONES = {
  active: 'ok', hidden: 'neutral', not_applicable: 'neutral', pending_approval: 'warn', pending_removal: 'danger', pending_plan: 'accent', staged: 'accent',
} as const satisfies Record<ContextStatus, Tone>;

/** Who asked the question an item answers, in words. */
export const ASKED_WORDS = { person: 'A person', system: 'A system', research: 'Research' } as const satisfies Record<ContextAskedBy, string>;

/** The value a query's one `is` filter on `field` holds, or undefined when it has none (or another kind of filter). */
export function fieldIs(query: SearchQuery, field: string): string | undefined {
  const found = (query.filters ?? []).filter((filter) => filter.field === field);
  const [only] = found;
  return found.length === 1 && only !== undefined && only.op === 'is' && typeof only.value === 'string' ? only.value : undefined;
}

/** The query with every filter on `field` replaced by `field is value` (or removed, for undefined). */
export function withFieldIs(query: SearchQuery, field: string, value: string | undefined): SearchQuery {
  const rest = (query.filters ?? []).filter((filter) => filter.field !== field);
  const filters: Filter[] = value === undefined ? rest : [...rest, { field, op: 'is', value }];
  const { filters: _old, ...others } = query;
  return filters.length === 0 ? others : { ...others, filters };
}

/** The counts the hub gave per value, as a map (a value it didn't list has none). */
export function countsOf(options: readonly { readonly value: string | number | boolean; readonly count: number }[]): ReadonlyMap<string, number> {
  return new Map(options.map((option) => [String(option.value), option.count]));
}

/** Whether a query sorts by when items were last modified (the row then shows that time instead of when it was updated). */
export function sortsByModified(query: SearchQuery): boolean {
  return query.sort?.[0]?.field === 'lastModified';
}

// ─── Who may do what ───────────────────────────────────────────────────────────

/** Who is acting: whether they are an admin, and their actor id (a memory's author hides and restores their own). */
export interface Acting {
  readonly admin: boolean;
  readonly me: string | undefined;
  /** Whether the person manages a context group (`hub/ctx_groups`' levels); absent: no group but by being an admin. */
  readonly manages?: ((group: string) => boolean) | undefined;
}

/** Each status action in words, the statuses it starts from (as the hub's `hub/ctx_status` has them), and its look. */
export const ACTION_WORDS = {
  approve: { label: 'Approve', icon: 'check', from: ['pending_approval'], danger: false, done: 'Approved' },
  hide: { label: 'Hide', icon: 'eye-off', from: ['active', 'not_applicable', 'pending_approval', 'pending_removal', 'pending_plan', 'staged'], danger: false, done: 'Hidden' },
  restore: { label: 'Restore', icon: 'undo', from: ['hidden', 'not_applicable', 'pending_removal'], danger: false, done: 'Restored' },
  confirm_removal: { label: 'Confirm removal', icon: 'trash', from: ['pending_removal'], danger: true, done: 'Removed' },
} as const satisfies Record<ContextStatusAction, { readonly label: string; readonly icon: IconName; readonly from: readonly ContextStatus[]; readonly danger: boolean; readonly done: string }>;

/** Whether an item is the acting person's own: they own it, or (before owners) it is their memory. */
export function ownMemory(record: Pick<ContextRecord, 'origin'> & Partial<Pick<ContextRecord, 'owner'>>, who: Acting): boolean {
  if (who.me === undefined) { return false; }
  if (record.owner !== undefined) { return record.owner === who.me; }
  return record.origin?.type === 'memory' && record.origin.author === who.me;
}

/** Whether the person manages the group an item lives in. */
function managesItem(record: Partial<Pick<ContextRecord, 'group'>>, who: Acting): boolean {
  return who.admin || (record.group !== undefined && who.manages?.(record.group) === true);
}

/** Whether the person may select an item for bulk actions: an admin any, anyone else only their own memories. */
export function selectable(record: Pick<ContextRecord, 'origin'> & Partial<Pick<ContextRecord, 'owner' | 'group'>>, who: Acting): boolean {
  return managesItem(record, who) || ownMemory(record, who);
}

/** Whether the person may do `action` to an item now: its status allows it, and they are an admin or it is their memory being hidden or restored. */
export function mayAct(record: Pick<ContextRecord, 'origin' | 'status'> & Partial<Pick<ContextRecord, 'owner' | 'group'>>, action: ContextStatusAction, who: Acting): boolean {
  const from: readonly ContextStatus[] = ACTION_WORDS[action].from;
  if (!from.includes(record.status)) { return false; }
  return managesItem(record, who) || (ownMemory(record, who) && (action === 'hide' || action === 'restore'));
}

/** One bulk action a selection allows: the action, its words, and the selected items it applies to. */
export interface BulkAction {
  readonly action: ContextStatusAction;
  readonly label: string;
  readonly icon: IconName;
  readonly danger: boolean;
  readonly names: readonly ContextRecord['name'][];
}

/** The actions a selection allows, each with the items it applies to (an action none of them allow is left out). */
export function bulkActions(records: ReadonlyArray<Pick<ContextRecord, 'name' | 'origin' | 'status'> & Partial<Pick<ContextRecord, 'owner' | 'group'>>>, who: Acting): BulkAction[] {
  return CONTEXT_STATUS_ACTIONS.flatMap((action): BulkAction[] => {
    const names = records.filter((record) => mayAct(record, action, who)).map((record) => record.name);
    const words = ACTION_WORDS[action];
    return names.length === 0 ? [] : [{ action, label: words.label, icon: words.icon, danger: words.danger, names }];
  });
}

/** What a status change did, in a toast's words ("Approved 3", "Hidden 1 · 2 left as they were"). */
export function actionDoneText(action: ContextStatusAction, changed: number, skipped: number): string {
  const done = `${ACTION_WORDS[action].done} ${changed.toLocaleString()}`;
  return skipped === 0 ? done : `${done} · ${skipped.toLocaleString()} left as ${skipped === 1 ? 'it was' : 'they were'}`;
}

// ─── A row's markers ───────────────────────────────────────────────────────────

/** A marker on a row: what sets it apart for an admin managing context. */
export interface ContextMarker {
  readonly key: 'duplicate' | 'contradiction' | 'stale' | 'split';
  readonly label: string;
  /** The longer words, shown on hover and when tapped. */
  readonly title: string;
  readonly tone: Tone;
  readonly icon: IconName;
}

/** A similarity as a percentage ("92% alike"); empty when there is none. */
export function similarityText(similarity: number | undefined): string {
  return similarity === undefined ? '' : `${Math.round(Math.min(1, Math.max(0, similarity)) * 100)}% alike`;
}

/** The markers an item's row shows: a possible duplicate, a contradiction, metadata out of date, and a split. */
export function markersOf(record: Pick<ContextListItem, 'duplicate' | 'contradiction' | 'metadataStale' | 'split'>): ContextMarker[] {
  const markers: ContextMarker[] = [];
  if (record.duplicate !== undefined) {
    const alike = similarityText(record.duplicate.similarity);
    markers.push({ key: 'duplicate', label: 'Possible duplicate', tone: 'warn', icon: 'copy', title: `May say the same as ${record.duplicate.of}${alike === '' ? '' : ` (${alike})`}: ${record.duplicate.reason}` });
  }
  if (record.contradiction !== undefined) {
    markers.push({ key: 'contradiction', label: 'Contradiction', tone: 'danger', icon: 'warning', title: `Its answer may disagree with ${record.contradiction.of}: ${record.contradiction.reason}` });
  }
  if (record.metadataStale === true) {
    markers.push({ key: 'stale', label: 'Metadata out of date', tone: 'neutral', icon: 'clock', title: 'Its text changed since its question was written; it is filled in again in the background.' });
  }
  if (record.split?.from !== undefined) {
    markers.push({ key: 'split', label: 'Split out', tone: 'accent', icon: 'tree', title: `Made from ${record.split.from}, which answered several questions.` });
  } else if (record.split?.into !== undefined && record.split.into.length > 0) {
    const count = record.split.into.length;
    markers.push({ key: 'split', label: `Split into ${count}`, tone: 'accent', icon: 'tree', title: `It answered several questions, so it was split into ${count} items, one per question.` });
  }
  return markers;
}

/** A status badge's words on hover and tap: its reason, else what the status means. */
export function statusTitle(record: Pick<ContextRecord, 'status' | 'statusReason'>): string {
  return record.statusReason ?? STATUS_ABOUT[record.status];
}

/** What each status means, for an admin. */
export const STATUS_ABOUT = {
  active: 'In use: searched, suggested and loaded.',
  hidden: 'Switched off: left out of every selection and search.',
  not_applicable: 'Ruled out by a plan’s answer; a model sees it only when it has an answer and asks for it.',
  pending_approval: 'New from a system or a resource; not searched or loaded until an admin approves it.',
  pending_removal: 'Its source dropped it; it keeps working until an admin confirms the removal.',
  pending_plan: 'An open question in a plan, with no answer yet.',
  staged: 'Found by a plan’s research and cited; not searched or loaded until the person approves the plan.',
} as const satisfies Record<ContextStatus, string>;

// ─── Review ────────────────────────────────────────────────────────────────────

/** Each Review kind in words: its heading and what an admin does with it. */
export const REVIEW_WORDS = {
  duplicate: { label: 'Duplicates', about: 'Items that may answer the same question as a newer one. Merge them, keep both, or hide the older.' },
  contradiction: { label: 'Contradictions', about: 'Items whose answers to the same question may disagree. Hide the one that is wrong, or edit it.' },
  pending_approval: { label: 'Waiting for approval', about: 'New context from systems and resources. It is not searched or loaded until it is approved.' },
  pending_removal: { label: 'Waiting for removal', about: 'Items their source dropped. They keep working until the removal is confirmed.' },
} as const satisfies Record<ContextReviewKind, { readonly label: string; readonly about: string }>;

/**
 * Review's entries with each contradiction once: the hub flags a contradiction on both items, so the pair comes as two
 * entries (A against B, B against A); the first of them is kept.
 */
export function uniqueEntries(entries: readonly ContextReviewEntry[]): ContextReviewEntry[] {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    if (entry.kind !== 'contradiction' || entry.other === undefined) { return true; }
    const pair = [entry.item.name, entry.other.name].sort().join('|');
    if (seen.has(pair)) { return false; }
    seen.add(pair);
    return true;
  });
}

/** How many things Review holds for the tab bar: every entry the hub counted, each contradiction pair once. */
export function reviewTotal(page: ContextReviewPage | undefined): number {
  if (page === undefined) { return 0; }
  const { duplicate, contradiction, pending_approval: approval, pending_removal: removal } = page.counts;
  return duplicate + contradiction + approval + removal - (page.items.length - uniqueEntries(page.items).length);
}

/** The setting's choices in words. */
export const NEW_STATUS_WORDS = {
  active: { label: 'Active', about: 'New context from systems and resources is in use at once.' },
  pending_approval: { label: 'Pending approval', about: 'An admin approves each new item in Review before it is used.' },
  hidden: { label: 'Hidden', about: 'New items start switched off; an admin restores the ones to use.' },
} as const satisfies Record<NewContextStatus, { readonly label: string; readonly about: string }>;

// ─── The item page ─────────────────────────────────────────────────────────────

/** Each metadata field in words. */
export const FIELD_WORDS = { question: 'Question', when: 'When', askedBy: 'Asked by', validUntil: 'Valid until' } as const satisfies Record<MetadataField, string>;

/** Whether a "valid until" date has passed (the answer should be looked at again). */
export function pastDue(validUntil: number | undefined, now: number): boolean {
  return validUntil !== undefined && validUntil <= now;
}

/** A date in words for the item page ("28 Nov 2026"). */
export function dayText(at: number): string {
  return new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

/** An item's status history, newest first. */
export function historyNewestFirst(history: readonly ContextStatusChange[]): ContextStatusChange[] {
  return [...history].sort((a, b) => b.at - a.at);
}

/** One status change in words ("Waiting for approval → Active"). */
export function changeText(change: Pick<ContextStatusChange, 'status' | 'from'>, words: Readonly<Record<ContextStatus, string>>): string {
  return change.from === undefined ? words[change.status] : `${words[change.from]} → ${words[change.status]}`;
}
