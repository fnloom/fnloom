/**
 * The admin's setting "New context from systems and resources": what a new item a system
 * declares, or one made from a resource, starts as: `active` (in use at once, as before; the default),
 * `pending_approval` (an admin approves it in Review first) or `hidden`. Memory is always active at once. It is the hub
 * option `newContextStatus`; an item that already exists keeps its status when its system or resource changes it.
 */
import { NEW_CONTEXT_STATUS_DEFAULT, NEW_CONTEXT_STATUS_OPTION, type ActorId, type ContextRecord, type ContextStatus, type NewContextStatus, type NewContextStatusView } from '@fnloom/core';
import type { HubStore } from '../store/index.ts';

/** The setting now, with who set it and when. */
export async function readNewContextStatus(store: HubStore): Promise<NewContextStatusView> {
  const row = await store.table('hubOptions').get(NEW_CONTEXT_STATUS_OPTION);
  return row?.key === NEW_CONTEXT_STATUS_OPTION ? { value: row.value, setBy: row.setBy, updatedAt: row.updatedAt } : { value: NEW_CONTEXT_STATUS_DEFAULT };
}

/** Set it. */
export async function writeNewContextStatus(store: HubStore, value: NewContextStatus, by: ActorId, at: number): Promise<NewContextStatusView> {
  await store.table('hubOptions').put({ key: NEW_CONTEXT_STATUS_OPTION, value, setBy: by, updatedAt: at });
  return { value, setBy: by, updatedAt: at };
}

/** Why a new item starts with a status other than active, for its `statusReason`. */
export function newStatusReason(status: ContextStatus): string | undefined {
  switch (status) {
    case 'pending_approval': return 'New context waits for an admin to approve it (Admin setting: new context from systems and resources).';
    case 'hidden': return 'New context starts hidden (Admin setting: new context from systems and resources).';
    case 'staged': return 'Staged by a plan: it is added when the plan is approved.';
    case 'active': case 'not_applicable': case 'pending_removal': case 'pending_plan': return undefined;
  }
}

/**
 * The status fields an item written by a system or from a resource gets: an existing item keeps its own (an item
 * pending removal that comes back is restored to what it was before), a new one starts as the setting says.
 */
export function statusOnWrite(existing: ContextRecord | undefined, fresh: NewContextStatus): Pick<ContextRecord, 'status' | 'statusReason' | 'statusHistory'> {
  if (existing === undefined) {
    const reason = newStatusReason(fresh);
    return { status: fresh, ...(reason === undefined ? {} : { statusReason: reason }) };
  }
  if (existing.status === 'pending_removal') {
    // back in its source: what it was before its removal was proposed (active when the history doesn't say)
    const before = [...(existing.statusHistory ?? [])].reverse().find((change) => change.status === 'pending_removal')?.from ?? 'active';
    return { status: before, ...(existing.statusHistory === undefined ? {} : { statusHistory: existing.statusHistory }) };
  }
  return {
    status: existing.status,
    ...(existing.statusReason === undefined ? {} : { statusReason: existing.statusReason }),
    ...(existing.statusHistory === undefined ? {} : { statusHistory: existing.statusHistory }),
  };
}
