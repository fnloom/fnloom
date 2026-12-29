/**
 * Visibility on the hub store: the `access` rows, the people and groups they name, and the per-person connections' own
 * sharing (a connection's `share`, not an `access` row; a kept file's too, on its resource record). A one-target question (`sharing`, `give`, `own`) reads that
 * target's row by its key. A person's scope reads only the rows that keep them out and the groups given to or kept from
 * them (none for an admin), and keeps them while the access generation stays the same: every write of a group, a
 * membership or an access row changes it, so a second hub process or a direct write is seen at the next request, and a
 * public row is never read for a scope.
 */
import { reject } from '@ayepi/core';
import {
  accessKey, contextPlacement, HUB_RESOURCE_ROOT, personGroupId, personOfGroup, WELL_KNOWN_GROUPS, type ContextGroupId, isUnsettled, scopeReads, qualify, type AccessInfo, type AccessRecord, type AccessTarget, type AccessView, type ActorId, type FnShare, type FnUsable, type ResourceRecord, type Sharing, type ShareRule, type SystemName, type UserConnection,
} from '@fnloom/core';
import type { EventBus } from '../bus.ts';
import type { Catalog } from '../catalog/index.ts';
import { allRows, PAGE } from '../store/rows.ts';
import { actingAsHub } from '../store/acting.ts';
import { ACCESS_GENERATION } from '../store/context-tree.ts';
import { accessRowsFor, letsInSharing, treeGroupsIn, type Viewer, type ViewerRules } from '../store/visibility.ts';
import type { HubStore } from '../store/index.ts';
import { FileOwners, filesSeen } from '../resources/ownership.ts';
import type { PeopleRules } from './people.ts';
import type { AccessScope, AccessService, ConnectionGate, ContextRef } from './index.ts';
import { ActorScope, letsIn } from './scope.ts';

/** What the access service reads. */
export interface AccessDeps {
  readonly store: HubStore;
  /**
   * One person or several (`access/people.ts`): naming anyone but the owner, or a group, needs its capability. Absent
   * (a test), no such rule.
   */
  readonly people?: Pick<PeopleRules, 'onlyOwn' | 'severalPeople'>;

  readonly bus: Pick<EventBus, 'publish'>;
  readonly clock: () => number;
  readonly catalog: Pick<Catalog, 'fn' | 'context'>;
  /** The owner of things nobody added by hand (systems, roots, declared context). */
  readonly hubActor: ActorId;
  /** How a person's per-person fns stand (the connections module). */
  readonly gate: (actor: ActorId, groups: ReadonlySet<ActorId>) => Promise<ConnectionGate>;
  /** The system serving a resource URI, when one does. */
  readonly systemOf: (uri: string) => string | undefined;
}

/** Visibility over the store. */
export class StoreAccessService implements AccessService {
  readonly #deps: AccessDeps;
  /** Each person's kept scope reads, by person and groups, while the access generation stays the same (`#kept`). */
  readonly #cache = new Map<string, Kept>();

  constructor(deps: AccessDeps) {
    this.#deps = deps;
  }

  async info(): Promise<AccessInfo> {
    // the who-can-see controls show only while several people can sign in
    if (this.#deps.people !== undefined) return { multiUser: await this.#deps.people.severalPeople() };
    return { multiUser: (await this.#deps.store.table('actors').count({ kind: 'user', disabled: false })) > 1 };
  }

  /**
   * A person's scope, worked out as the hub (`actingAsHub`) even when a person's read asks for it (every list does): the
   * rules, groups and tree it reads are the hub's own, and so is the bookkeeping it is kept by (the access generation in
   * the store's `_hub` rows), which a database that keeps rows apart by person never lets a person's read see.
   */
  scope(actor: ActorId): Promise<AccessScope> {
    return actingAsHub(() => this.#scope(actor));
  }

  async #scope(actor: ActorId): Promise<AccessScope> {
    const [person, groups] = await Promise.all([this.#deps.store.table('actors').get(actor), this.#groups(actor)]);
    const admin = person?.kind === 'user' && person.role === 'admin';
    const base: Viewer = { actor, groups: [...groups], admin };
    // an admin sees everything, so no row is read for them
    if (admin) return new ActorScope({ actor, admin, groups, rows: new Map(), gate: await this.#deps.gate(actor, groups), systemOf: this.#deps.systemOf, viewer: base });
    const { rows, sets } = await this.#kept(base);
    const viewer: Viewer = { ...base, rules: viewerRules(rows, base) };
    const contextGroups = this.#contextGroups(viewer, sets);
    const files = (uris: readonly string[]): Promise<ReadonlySet<string>> => filesSeen(this.#deps.store, viewer, uris);
    return new ActorScope({ actor, admin, groups, rows, gate: await this.#deps.gate(actor, groups), systemOf: this.#deps.systemOf, contextGroups, viewer, files });
  }

  /**
   * What a person's scope reads from the access rows and the group tree, kept while the access generation stays the
   * same (`ACCESS_GENERATION`: every write of a group, a membership or an access row changes it, in any hub process on
   * the database), so a person's many requests read one `_hub` row instead. A store without bookkeeping keeps nothing.
   */
  async #kept(viewer: Viewer): Promise<Kept> {
    const meta = this.#deps.store.meta;
    const generation = meta === undefined ? undefined : (await meta.get(ACCESS_GENERATION)) ?? '';
    const key = `${viewer.actor}\u0000${[...viewer.groups].sort().join(',')}`;
    const known = generation === undefined ? undefined : this.#cache.get(key);
    if (known !== undefined && known.generation === generation) {
      // most recently used last, so the oldest goes first when the cache is full
      this.#cache.delete(key);
      this.#cache.set(key, known);
      return known;
    }
    const rows = await this.#scopedRows(viewer);
    const [managed, blocked, viewedOwn] = await Promise.all([
      this.#treeGroups(viewer, 'managed'), this.#treeGroups(viewer, 'blocked'), this.#treeGroups(viewer, 'viewedOwnGroups'),
    ]);
    const kept: Kept = { generation: generation ?? '', rows, sets: { managed, blocked, viewedOwn } };
    if (generation !== undefined) {
      this.#cache.set(key, kept);
      if (this.#cache.size > SCOPE_CACHE) { const oldest = this.#cache.keys().next().value; if (oldest !== undefined) this.#cache.delete(oldest); }
    }
    return kept;
  }

  /**
   * Which context items' groups a person views (`context-owners`): their own items always; any other by its home
   * group's level, as the database works it out from the group tree (`store/visibility.ts`). Only the groups given to
   * them or kept from them are read, never the whole tree; the rest follow the well-known defaults.
   */
  #contextGroups(viewer: Viewer, sets: TreeSets): (record: ContextRef) => boolean {
    const hub = this.#deps.hubActor;
    const { managed, blocked, viewedOwn } = sets;
    const { actor, groups } = viewer;
    const systemsViewed = managed.has(WELL_KNOWN_GROUPS.systems) || !blocked.has(WELL_KNOWN_GROUPS.systems);
    const views = (group: ContextGroupId): boolean => {
      if (managed.has(group) || viewedOwn.has(group)) return true;
      if (blocked.has(group)) return false;
      if (personOfGroup(group) !== undefined) return group === personGroupId(actor) || managed.has(WELL_KNOWN_GROUPS.people);
      if (group.startsWith('systems/')) return systemsViewed;
      // a top-level well-known group or a group of the tree that keeps nobody out (`contextGroupVisible`)
      return true;
    };
    return (record) => {
      const { group, owner } = contextPlacement(record, hub);
      if (owner !== hub && (owner === actor || groups.includes(owner))) return true;
      return views(group);
    };
  }

  /** The ids of one of the tree's sets for a person (`treeGroupsIn`), a page at a time. */
  async #treeGroups(viewer: Viewer, which: 'managed' | 'blocked' | 'viewedOwnGroups'): Promise<Set<ContextGroupId>> {
    const out = new Set<ContextGroupId>();
    for (let offset = 0; ; offset += PAGE) {
      const page = await this.#deps.store.lists.find({ table: 'contextGroupTree', fields: {}, filters: [], sort: [], conditions: [{ sql: () => treeGroupsIn(viewer, which) }], offset, limit: PAGE, count: false });
      for (const link of page.items) out.add(link.group);
      if (page.items.length < PAGE) return out;
    }
  }

  async sharing(target: AccessTarget): Promise<Sharing> {
    if (target.kind === 'connection') {
      const connection = await this.#connection(target);
      return { owner: connection.owner, ...connection.share };
    }
    if (target.kind === 'file') return this.#fileSharing(await this.#file(target));
    const row = await this.#store().access.get(accessKey(target));
    return row?.sharing ?? { owner: await this.#ownerOf(target), visibility: 'public', with: [] };
  }

  async views(asker: ActorId, targets: readonly AccessTarget[]): Promise<AccessView[]> {
    const scope = await this.scope(asker);
    const views: AccessView[] = [];
    for (const target of targets) {
      if (target.kind === 'connection') {
        const connection = await this.#store().connections.get(target.connection);
        if (connection === undefined || !(scope.admin || letsIn({ owner: connection.owner, ...connection.share }, asker, await this.#groups(asker)))) continue;
        views.push({ target, sharing: { owner: connection.owner, ...connection.share }, editable: scope.admin || connection.owner === asker });
        continue;
      }
      if (target.kind === 'file') {
        const record = (await scope.seesUri(target.uri)) ? await this.#store().resources.get(target.uri) : undefined;
        if (record === undefined || !target.uri.startsWith(HUB_RESOURCE_ROOT)) continue;
        const sharing = await this.#fileSharing(record);
        views.push({ target, sharing, editable: scope.admin || sharing.owner === asker });
        continue;
      }
      if (!scope.sees(target)) continue;
      const sharing = await this.sharing(target);
      views.push({ target, sharing, editable: scope.admin || sharing.owner === asker });
    }
    return views;
  }

  async set(asker: ActorId, target: AccessTarget, rule: ShareRule): Promise<AccessView> {
    // who sees a context item is its group's (`context-owners`): one item seen by fewer people goes in a sub-group
    if (target.kind === 'context') { throw reject(422, 'USE_GROUPS', 'who sees a context item is set by its group: move it into a group (hub/ctx_move), or make a sub-group with narrower rules (hub/ctx_group_add)'); }
    const scope = await this.scope(asker);
    // a file someone may not see is missing, not refused
    if (target.kind === 'file' && !(await scope.seesUri(target.uri))) { throw noFile(target.uri); }
    const current = await this.sharing(target);
    if (!scope.admin && current.owner !== asker) { throw reject(403, 'NOT_OWNER', 'only its owner or an admin can change who sees this'); }
    await this.#exists(target);
    return this.#write(target, current.owner, rule, asker);
  }

  async give(system: SystemName, share: FnShare): Promise<AccessView> {
    const run = await this.#runOf(system, share.run);
    const target: AccessTarget = { kind: 'fn', fn: qualify(system, share.fn) };
    await this.#exists(target);
    const current = await this.#store().access.get(accessKey(target));
    if (current !== undefined && current.sharing.owner !== run.actor) { throw reject(403, 'NOT_OWNER', `${target.fn} belongs to someone else`); }
    return this.#write(target, run.actor, share.share, run.actor);
  }

  async own(target: AccessTarget, owner: ActorId, rule: ShareRule): Promise<AccessView> {
    const current = await this.#store().access.get(accessKey(target));
    const same = current?.sharing.owner === owner && current.sharing.visibility === rule.visibility && current.sharing.with.join() === rule.with.join();
    if (current !== undefined && same) return { target, sharing: current.sharing, editable: true };
    return this.#write(target, owner, rule, this.#deps.hubActor);
  }

  async usable(system: SystemName, query: FnUsable): Promise<string[]> {
    const run = await this.#runOf(system, query.run);
    const scope = await this.scope(run.actor);
    return query.fns.filter((fn) => scope.mayUse({ name: qualify(system, fn), system }));
  }

  /** A run of `system` that is still going; refused otherwise. */
  async #runOf(system: SystemName, id: FnShare['run']): Promise<{ readonly actor: ActorId }> {
    const run = await this.#deps.store.table('runs').get(id);
    if (run?.system !== system || !isUnsettled(run.status)) { throw reject(403, 'NOT_YOUR_RUN', `run ${id} is not a running fn of ${system}`); }
    return run;
  }

  /** Refuse a fn or context target that doesn't exist (a row for a name nobody uses would wait for one that might). */
  async #exists(target: AccessTarget): Promise<void> {
    const found = target.kind === 'fn' ? await this.#deps.catalog.fn(target.fn) : target.kind === 'context' ? await this.#deps.catalog.context(target.context) : true;
    if (found === undefined) { throw reject(404, 'NOT_FOUND', `nothing is named ${target.kind === 'fn' ? target.fn : target.kind === 'context' ? target.context : ''}`); }
  }

  async #write(target: AccessTarget, owner: ActorId, rule: ShareRule, by: ActorId): Promise<AccessView> {
    const shared: ShareRule = { visibility: rule.visibility, with: rule.visibility === 'shared' ? [...new Set(rule.with)] : [] };
    await this.#deps.people?.onlyOwn(shared.with, { sharing: true });
    if (target.kind === 'connection') {
      await this.#store().connections.update(target.connection, { share: shared, updatedAt: this.#deps.clock() });
    } else if (target.kind === 'file') {
      const { owner: whose } = await this.#fileSharing(await this.#file(target));
      await this.#store().resources.update(target.uri, { share: shared, ...(whose === this.#deps.hubActor ? {} : { owner: whose }) });
    } else {
      const record: AccessRecord = { key: accessKey(target), target, sharing: { owner, ...shared }, scoped: scopeReads({ target, sharing: { owner, ...shared } }), setBy: by, updatedAt: this.#deps.clock() };
      await this.#store().access.put(record);
    }
    // what each person may see changed: browsers fetch their composer's options again
    this.#deps.bus.publish('capabilities.changed', {});
    this.#deps.bus.publish('permission.changed', { by, change: { kind: 'sharing', target, owner, visibility: shared.visibility, with: shared.with } });
    return { target, sharing: { owner, ...shared }, editable: true };
  }

  #store() {
    return { access: this.#deps.store.table('access'), connections: this.#deps.store.table('connections'), resources: this.#deps.store.table('resources') };
  }

  /**
   * The rows a scope has to read, as they are now, by key: those that keep the person out (marked `scoped`, or unmarked
   * from before the column and kept by `scopeReads`), and every resource root (a public one can open a folder under a
   * closer one that is not). A row that lets them in is never read: as no row does, it lets them in.
   */
  async #scopedRows(viewer: Viewer): Promise<Map<string, AccessRecord>> {
    const out = new Map<string, AccessRecord>();
    for (let offset = 0; ; offset += PAGE) {
      const page = await this.#deps.store.lists.find({ table: 'access', fields: {}, filters: [], sort: [], conditions: [{ sql: (dialect) => accessRowsFor(dialect, viewer) }], offset, limit: PAGE, count: false });
      for (const row of page.items) if (scopeReads(row)) out.set(row.key, row);
      if (page.items.length < PAGE) return out;
    }
  }

  async #groups(actor: ActorId): Promise<ReadonlySet<ActorId>> {
    return new Set((await allRows(this.#deps.store.table('memberships'), { where: { user: actor } })).map((m) => m.group));
  }

  async #connection(target: Extract<AccessTarget, { kind: 'connection' }>): Promise<UserConnection> {
    const connection = await this.#store().connections.get(target.connection);
    if (connection === undefined) { throw reject(404, 'NOT_FOUND', `no connection ${target.connection}`); }
    return connection;
  }

  /** A file the hub keeps, or 404 (a system's resource too: its roots say who sees it). */
  async #file(target: Extract<AccessTarget, { kind: 'file' }>): Promise<ResourceRecord> {
    const record = target.uri.startsWith(HUB_RESOURCE_ROOT) ? await this.#store().resources.get(target.uri) : undefined;
    if (record === undefined) { throw noFile(target.uri); }
    return record;
  }

  /** A file's owner and visibility, from its record (worked out from where it came from for a row without them). */
  async #fileSharing(record: ResourceRecord): Promise<Sharing> {
    const { owner, share } = record.share === undefined ? await new FileOwners(this.#deps.store).of(record.source) : { owner: record.owner, share: record.share };
    return { owner: owner ?? this.#deps.hubActor, ...share };
  }

  /** Who added a thing that has no row: a fn's or a memory's author, else the hub. */
  async #ownerOf(target: Exclude<AccessTarget, { kind: 'connection' | 'file' }>): Promise<ActorId> {
    switch (target.kind) {
      case 'fn': return (await this.#deps.catalog.fn(target.fn))?.addedBy ?? this.#deps.hubActor;
      case 'context': {
        const record = await this.#deps.catalog.context(target.context);
        return record === undefined ? this.#deps.hubActor : contextPlacement(record, this.#deps.hubActor).owner;
      }
      case 'system': case 'root': return this.#deps.hubActor;
    }
  }
}

/** The answer for a file that isn't there, or that the asker may not see. */
function noFile(uri: string): Error {
  return reject(404, 'NOT_FOUND', `there is no resource ${uri}`);
}

/** How many people's scope reads one hub process keeps at most. */
const SCOPE_CACHE = 1_000;

/** The tree's sets a person's scope checks items against (`treeGroupsIn`). */
interface TreeSets {
  readonly managed: ReadonlySet<ContextGroupId>;
  readonly blocked: ReadonlySet<ContextGroupId>;
  readonly viewedOwn: ReadonlySet<ContextGroupId>;
}

/** What a scope reads for a person, at one access generation. */
interface Kept {
  readonly generation: string;
  readonly rows: ReadonlyMap<string, AccessRecord>;
  readonly sets: TreeSets;
}

/** The rules a person's scope gives SQL (`ViewerRules`), from the rows read for it: hidden systems, and every root's rule. */
function viewerRules(rows: ReadonlyMap<string, AccessRecord>, viewer: Viewer): ViewerRules {
  const hiddenSystems: string[] = [];
  const hiddenContext: string[] = [];
  const roots: Array<{ uri: string; allowed: boolean }> = [];
  for (const row of rows.values()) {
    const allowed = letsInSharing(row.sharing, viewer);
    if (row.target.kind === 'system' && !allowed) hiddenSystems.push(row.target.system);
    // an item's own row, from before its group decided who sees it: the per-item check still reads it, so SQL does too
    if (row.target.kind === 'context' && !allowed) hiddenContext.push(row.target.context);
    if (row.target.kind === 'root') roots.push({ uri: row.target.uri, allowed });
  }
  return { hiddenSystems, roots, ...(hiddenContext.length === 0 ? {} : { hiddenContext }) };
}
