/**
 * The plan rows an item has beside its own row: its people-only notes (`contextNotes`) and its roles in plans
 * (`planLinks`). Whatever removes an item for good removes them with it, so no plan points at an item that is gone and
 * no notes outlive their item. Depends on the store alone, so every removal path can use it.
 */
import type { QualifiedName } from '@fnloom/core';
import type { HubStore } from '../store/index.ts';

/** Remove an item's notes and plan links (call it where the item's row is removed, in the same transaction). */
export async function removePlanRows(store: HubStore, name: QualifiedName): Promise<void> {
  await store.table('contextNotes').remove(name);
  await store.table('planLinks').removeWhere({ item: name });
}
