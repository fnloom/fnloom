/**
 * Removing a context group completely (an admin's `deleteContextGroup`, from the Context page): unlike `removeGroup`,
 * which keeps the items by moving them, nothing in it is kept. Its sub-groups go with it, each group's context sources
 * are removed the way removing one removes it (`ContextSources.remove`: what they imported, their ledger and syncs; their
 * audit notes stay), and every other item goes the absolute way (`AbsoluteRemoval`: edges, history, index entries and
 * embeddings), with the hub resource it was made from (its sections and their index entries) when no item left keeps it.
 *
 * The hub's own groups can't be removed, except the group of a system that is removed or no longer installed
 * (`systems/<system>`), whose items would otherwise sit there for good. A dry run counts what would go, so the page can
 * say it before the admin confirms. The removal is audited (`permission.changed`, action `deleted`) and logged.
 */
import { reject } from '@ayepi/core';
import type { Logger } from '@ayepi/log';
import {
  defaultGroup, HUB_RESOURCE_ROOT, SystemName, type ContextGroupDeleteArgs, type ContextGroupDeleted, type ContextGroupId, type ContextSourceId, type QualifiedName, type ResourceUri,
} from '@fnloom/core';
import type { Asking } from '../resources/index.ts';
import type { AbsoluteRemoval } from '../sources/removal.ts';
import { itemsFrom } from '../sources/removal.ts';
import type { HubStore } from '../store/index.ts';
import { allRows } from '../store/rows.ts';
import type { ContextOwnership } from './service.ts';

/** What removing a group completely uses. */
export interface GroupDeletionDeps {
  readonly store: HubStore;
  readonly log: Logger;
  readonly owners: () => Pick<ContextOwnership, 'asker' | 'groupChanged' | 'hubActor'>;
  /** Removes one context source with what it imported. */
  readonly sources: () => { remove(id: ContextSourceId, who: Asking): Promise<unknown> };
  readonly removal: () => Pick<AbsoluteRemoval, 'remove'>;
}

/** What one group holds, gathered before anything goes. */
interface Holding {
  readonly groups: ContextGroupId[];
  readonly items: QualifiedName[];
  readonly sources: ContextSourceId[];
  /** Hub resources items were made from, outside any source, that nothing outside the groups keeps. */
  readonly resources: ResourceUri[];
  /** Files the sources imported (each a stored resource). */
  readonly imported: number;
}

/** Removes context groups completely. */
export class GroupDeletion {
  readonly #deps: GroupDeletionDeps;

  constructor(deps: GroupDeletionDeps) {
    this.#deps = deps;
  }

  /** Whether a group is a system's group whose system is removed or not installed (offered for clean-up). */
  async orphaned(id: ContextGroupId): Promise<boolean> {
    if (!id.startsWith('systems/') || id === 'systems/hub') return false;
    const name = SystemName.safeParse(id.slice('systems/'.length));
    if (!name.success) return false;
    const system = await this.#deps.store.table('systems').get(name.data);
    return system === undefined || system.status === 'removed';
  }

  /** Remove a group, its sub-groups and everything in them, or (`dryRun`) say what that would remove. */
  async delete(args: ContextGroupDeleteArgs, who: Asking): Promise<ContextGroupDeleted> {
    const { store, log } = this.#deps;
    if (who.admin !== true) throw reject(403, 'ADMIN_ONLY', 'only an admin can remove a group with everything in it; a manager can remove it and move what it holds');
    if (who.run !== undefined) throw reject(403, 'BY_HAND', 'a group is removed with everything in it by a person, on the Context page');
    const asker = await this.#deps.owners().asker(who);
    if (asker.group(args.id) === undefined) throw reject(404, 'NO_GROUP', `there is no context group ${args.id}`);
    if (defaultGroup(args.id, this.#deps.owners().hubActor) !== undefined && !(await this.orphaned(args.id))) {
      throw reject(422, 'WELL_KNOWN', 'the hub\'s own groups can\'t be removed; only the group of a system that is no longer installed can');
    }
    const holding = await this.#holding(args.id);
    const counts = { groups: holding.groups.length, items: holding.items.length, sources: holding.sources.length, resources: holding.resources.length + holding.imported };
    if (args.dryRun === true) return { removed: false, ...counts };
    const why = `the group ${args.id} was removed with everything in it`;
    for (const source of holding.sources) await this.#deps.sources().remove(source, who);
    // what the sources didn't take (their items went with them): the rest of the items, and the resources only they kept
    const left: QualifiedName[] = [];
    for (const name of holding.items) if ((await store.table('context').get(name)) !== undefined) left.push(name);
    const removed = await this.#deps.removal().remove({ items: left, resources: holding.resources, by: who.actor, why });
    // sub-groups first, so none is left pointing at a removed parent
    for (const id of [...holding.groups].reverse()) await store.table('contextGroups').remove(id);
    log.info('context.group.deleted', { id: args.id, ...counts, removedItems: removed.items, by: who.actor });
    this.#deps.owners().groupChanged(who.actor, args.id, 'deleted');
    return { removed: true, ...counts };
  }

  /** The group and its sub-groups (parents first), their items, sources and the resources only they keep. */
  async #holding(id: ContextGroupId): Promise<Holding> {
    const { store } = this.#deps;
    const groups: ContextGroupId[] = [id];
    for (let at = 0; at < groups.length && groups.length < 10_000; at += 1) {
      const parent = groups[at];
      if (parent === undefined) break;
      for (const child of await allRows(store.table('contextGroups'), { where: { parent } })) if (!groups.includes(child.id)) groups.push(child.id);
    }
    const items: QualifiedName[] = [];
    const origins = new Set<ResourceUri>();
    for (const group of groups) {
      for (const item of await allRows(store.table('context'), { where: { group } })) {
        items.push(item.name);
        // a document's resource (not a source's: the source removes its own)
        if (item.origin?.type === 'resource' && item.origin.source === undefined && item.origin.uri.startsWith(HUB_RESOURCE_ROOT)) origins.add(item.origin.uri);
      }
    }
    const sources = [];
    for (const group of groups) sources.push(...await allRows(store.table('contextSources'), { where: { group } }));
    let imported = 0;
    for (const source of sources) imported += await store.table('sourceFiles').count({ source: source.id, import: 'imported' });
    // a resource another group's item was also made from stays
    const named = new Set<string>(items);
    const resources: ResourceUri[] = [];
    for (const uri of origins) if ((await itemsFrom(store, uri)).every((item) => named.has(item.name))) resources.push(uri);
    return { groups, items, sources: sources.map((source) => source.id), resources, imported };
  }
}
