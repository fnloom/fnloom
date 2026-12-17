/**
 * What context as questions has to do for one item, worked out from the item alone: whether the background job fills
 * its metadata (`needsMetadata`), whether it checks it for duplicates and contradictions (`needsCheck`), and which
 * Review kinds it is in (`reviewKinds`). The store keeps each as a column of the item's row on every write
 * (`store/derived.ts`), so the job and the Review queue find their items with an indexed query instead of reading
 * every item of the context table (which, on SQLite, holds the event loop while it reads).
 *
 * This module depends on core alone (and the hash), so the store can use it.
 */
import { liveStatus, switchedOff, type ContextRecord, type ContextReviewKind } from '@fnloom/core';
import { HUB_SYSTEM } from '../catalog/availability.ts';
import { sha256Hex } from '../link/keys.ts';

/** Why an original is hidden after a split (and how the hub knows it hid it, so it can show it again). */
export const SPLIT_REASON = 'Split into one item per question; its split items carry its text.';

/** The hash of what the metadata model reads of an item: its title, description and content. A change fills it again. */
export function metadataHash(record: Pick<ContextRecord, 'decl'>): string {
  return sha256Hex(`${record.decl.title ?? ''}\n${record.decl.description}\n${record.decl.content ?? ''}`);
}

/** Whether an item is a hub item: memory, context made from a resource, or an item the hub split out of another. */
export function hubItem(record: Pick<ContextRecord, 'system' | 'split'>): boolean {
  return record.system === HUB_SYSTEM || record.split?.from !== undefined;
}

/**
 * Whether the job fills an item's metadata: a hub item (or one split before) with text, in use or waiting for approval
 * (or hidden by its own split), with no metadata or metadata of other text. Never an open plan question, a staged item
 * (its plan's agent wrote its question and when, and approval puts it in use), an item a person hid or ruled out, or
 * one switched off with its system.
 */
export function needsMetadata(record: ContextRecord): boolean {
  if (switchedOff(record) || (record.decl.content ?? '').trim() === '') return false;
  const usable = liveStatus(record.status) || record.status === 'pending_approval' || (record.status === 'hidden' && record.statusReason === SPLIT_REASON);
  if (!usable || !(hubItem(record) || record.split?.into !== undefined)) return false;
  // an injected item split before injected items stayed whole is filled again, which makes it whole and puts it back
  // in the prompts
  if (record.decl.inject !== undefined && record.split?.into !== undefined) return true;
  return record.metadata?.contentHash !== metadataHash(record);
}

/**
 * Whether the job checks an item for duplicates and contradictions: in use or waiting for approval, not switched off,
 * and not checked against its current text. A split original (hidden; its split items are checked) never is, nor a
 * staged item (the plan's uniqueness check, `uniqueness.ts`, replaces it until approval puts the item in use).
 */
export function needsCheck(record: ContextRecord): boolean {
  if (switchedOff(record) || !(liveStatus(record.status) || record.status === 'pending_approval')) return false;
  return record.checked?.contentHash !== metadataHash(record);
}

/**
 * The Review kinds a record is in (an item can be in several: a duplicate waiting for approval). Never an open plan
 * question or a staged item: those belong to their plan (approving the plan puts a staged item in use, or in Review
 * when its group's managers decide).
 */
export function reviewKinds(record: ContextRecord): ContextReviewKind[] {
  if (record.status === 'pending_plan' || record.status === 'staged') return [];
  const kinds: ContextReviewKind[] = [];
  // a flag on an item that is out of use (hidden, merged away) is not for Review
  const flagged = liveStatus(record.status) || record.status === 'pending_approval';
  if (record.duplicate !== undefined && flagged) kinds.push('duplicate');
  if (record.contradiction !== undefined && flagged) kinds.push('contradiction');
  if (record.status === 'pending_approval') kinds.push('pending_approval');
  if (record.status === 'pending_removal') kinds.push('pending_removal');
  return kinds;
}

/** The columns the store keeps from these, for one item. */
export function contextWork(record: ContextRecord): Pick<ContextRecord, 'wantsMetadata' | 'wantsCheck' | 'inReview'> {
  return { wantsMetadata: needsMetadata(record), wantsCheck: needsCheck(record), inReview: reviewKinds(record).length > 0 };
}

/**
 * Whether an item is context a plan staged that was never approved: origin `plan`, and never in use or waiting for a
 * manager. Such an item is put in use only by approving its plan, never by restoring it (a withdrawn or hidden staged
 * item stays out of use).
 */
export function stagedByPlan(record: Pick<ContextRecord, 'origin' | 'status' | 'statusHistory'>): boolean {
  if (record.origin?.type !== 'plan') return false;
  if (record.status === 'staged') return true;
  return !(record.statusHistory ?? []).some((change) => change.status === 'active' || change.status === 'pending_approval');
}
