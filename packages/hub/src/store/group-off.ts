/**
 * Context groups turned off (`ContextGroupRecord.off`): every item in such a group, or in a group under one, carries
 * `groupOff`, so everything that already leaves out items whose system's context is off (`contextOff`,
 * `modelSeesContext`: selection, injection, search, loading, the sweep) leaves them out too, without reading groups.
 *
 * The store keeps the flag, in the write's transaction, whatever wrote:
 * - a write of `contextGroups` (turned off or on, moved under another group, removed) keeps the list of groups turned
 *   off (the `_hub` key `context.groups.off`) and sets or clears the flag on the items of those groups and every group
 *   under them that has it wrong;
 * - a write of `context` (a new item, one moved to another group) sets or clears it on those items. With no group turned
 *   off (the usual case) that is one read of the list.
 *
 * Only items whose flag is wrong are written (by the `group` index), so a group written again for its name or its
 * sweep changes nothing.
 */
import type { ContextGroupId, QualifiedName } from '@fnloom/core';
import type { HubStore } from './index.ts';
import { rows } from './rows.ts';

/** The `_hub` key holding the ids of the groups turned off, as a JSON array. */
export const GROUPS_OFF = 'context.groups.off';

/** How many groups one read or write asks about. */
const CHUNK = 200;

/** The groups turned off, as the store keeps them. */
export async function groupsOff(store: Pick<HubStore, 'meta'>): Promise<ReadonlySet<ContextGroupId>> {
  const raw = await store.meta?.get(GROUPS_OFF);
  if (raw === undefined || raw === '') return new Set();
  try {
    const parsed: unknown = JSON.parse(raw);
    return new Set(Array.isArray(parsed) ? parsed.filter((one): one is string => typeof one === 'string') : []);
  } catch {
    return new Set();
  }
}

/** Which of these groups are off: turned off themselves, or under a group that is (by the tree's steps). */
async function offAmong(store: HubStore, groups: readonly ContextGroupId[], off: ReadonlySet<ContextGroupId>): Promise<Set<ContextGroupId>> {
  const out = new Set<ContextGroupId>(groups.filter((group) => off.has(group)));
  if (off.size === 0) return out;
  for (let at = 0; at < groups.length; at += CHUNK) {
    for await (const step of rows(store.table('contextGroupTree'), { where: { group: { in: groups.slice(at, at + CHUNK) } } })) {
      if (off.has(step.ancestor)) out.add(step.group);
    }
  }
  return out;
}

/** Set or clear the flag on the items of these groups that have it wrong. */
async function fixItems(store: HubStore, groups: readonly ContextGroupId[], off: ReadonlySet<ContextGroupId>): Promise<void> {
  const context = store.table('context');
  const turnOff = groups.filter((group) => off.has(group));
  const turnOn = groups.filter((group) => !off.has(group));
  for (let at = 0; at < turnOff.length; at += CHUNK) {
    const chunk = turnOff.slice(at, at + CHUNK);
    await context.updateWhere({ group: { in: chunk }, groupOff: { exists: false } }, { groupOff: true });
    await context.updateWhere({ group: { in: chunk }, groupOff: false }, { groupOff: true });
  }
  for (let at = 0; at < turnOn.length; at += CHUNK) {
    await context.updateWhere({ group: { in: turnOn.slice(at, at + CHUNK) }, groupOff: true }, { groupOff: undefined });
  }
}

/**
 * After groups were written or removed: keep the list of groups turned off, then the flag on the items of those groups
 * and of every group under them. Runs after the tree is brought up to date (`syncGroupTree`), in the same transaction.
 */
export async function syncGroupsOff(store: HubStore, ids: readonly ContextGroupId[] | 'all'): Promise<void> {
  const before = await groupsOff(store);
  const after = new Set(before);
  const written = ids === 'all' ? [...before] : ids;
  for (const id of written) {
    const group = await store.table('contextGroups').get(id);
    if (group?.off === true) after.add(id); else after.delete(id);
  }
  const changed = after.size !== before.size || [...after].some((id) => !before.has(id));
  if (changed) await store.meta?.set(GROUPS_OFF, JSON.stringify([...after].sort()));
  // nothing is off and nothing was: no item can have the flag wrong
  if (after.size === 0 && before.size === 0) return;
  const affected = new Set<ContextGroupId>(written);
  for (const id of [...before, ...after]) affected.add(id);
  const roots = [...affected];
  for (let at = 0; at < roots.length; at += CHUNK) {
    for await (const step of rows(store.table('contextGroupTree'), { where: { ancestor: { in: roots.slice(at, at + CHUNK) } } })) affected.add(step.group);
  }
  const groups = [...affected];
  await fixItems(store, groups, await offAmong(store, groups, after));
}

/** After items were written: set or clear the flag on them by their group. Nothing to do while no group is off. */
export async function syncItemsOff(store: HubStore, names: readonly string[] | 'all'): Promise<void> {
  if (names === 'all') return;
  const off = await groupsOff(store);
  if (off.size === 0) return;
  const context = store.table('context');
  const items = [];
  for (const name of names) {
    // a stored key is the item's name
    const item = await context.get(name as QualifiedName); // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the context table's stored key is its qualified name
    if (item !== undefined) items.push(item);
  }
  if (items.length === 0) return;
  const offGroups = await offAmong(store, [...new Set(items.flatMap((item) => (item.group === undefined ? [] : [item.group])))], off);
  for (const item of items) {
    const want = item.group !== undefined && offGroups.has(item.group);
    if (want && item.groupOff !== true) await context.updateWhere({ name: item.name }, { groupOff: true });
    else if (!want && item.groupOff === true) await context.updateWhere({ name: item.name }, { groupOff: undefined });
  }
}
