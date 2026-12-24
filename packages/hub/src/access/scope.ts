/**
 * One person's view of visibility: the stored rows, the groups they are in and their per-person connections, checked
 * without further reads. Only a file the hub keeps is asked of the database (`seesUri`): files are many, and each says
 * who sees it on its own record.
 */
import { ADMIN_TAG, HUB_RESOURCE_ROOT, accessKey, seesOrigin, splitName, SystemName, type QualifiedName, type SessionId, type AccessRecord, type AccessTarget, type ActorId, type Sharing, type ShareRule, type Json } from '@fnloom/core';
import type { AccessScope, ConnectionGate, ContextRef, FnConnection, FnRef, TypeRef } from './index.ts';
import type { Viewer } from '../store/visibility.ts';

/** Whether a sharing lets a person (in these groups) in. A rule with no owner (a type's audience) is private to nobody. */
export function letsIn(sharing: Partial<Pick<Sharing, 'owner'>> & ShareRule, actor: ActorId, groups: ReadonlySet<ActorId>): boolean {
  switch (sharing.visibility) {
    case 'public': return true;
    case 'private': return sharing.owner === actor;
    case 'shared': return sharing.owner === actor || sharing.with.some((who) => who === actor || groups.has(who));
  }
}

/** Whether `uri` is `root` or lies under it. */
export function underRoot(uri: string, root: string): boolean {
  if (uri === root) return true;
  return uri.startsWith(root.endsWith('/') ? root : `${root}/`);
}

/** What a scope is made from. */
export interface ScopeParts {
  readonly actor: ActorId;
  readonly admin: boolean;
  readonly groups: ReadonlySet<ActorId>;
  /** The stored rows a scope has to read (`scopeReads`), by key; a row left out lets everyone in, as no row does. */
  readonly rows: ReadonlyMap<string, AccessRecord>;
  readonly gate: ConnectionGate;
  /** The system serving a URI, when one does (its visibility counts too). */
  readonly systemOf: (uri: string) => string | undefined;
  /**
   * Whether the person views a context item's group (`context-owners`): its owner always does. Absent: every group is
   * viewed (a scope made without groups, in tests).
   */
  readonly contextGroups?: (record: ContextRef) => boolean;
  /** The same rules for the database (`AccessScope.viewer`). */
  readonly viewer?: Viewer | undefined;
  /** Which of these files the hub keeps the person sees (`filesSeen`). Absent (a scope made without the store): none. */
  readonly files?: (uris: readonly string[]) => Promise<ReadonlySet<string>>;
}

/** A person's scope over the rows as they were when it was made. */
export class ActorScope implements AccessScope {
  readonly actor: ActorId;
  readonly admin: boolean;
  readonly viewer: Viewer | undefined;
  readonly #parts: ScopeParts;
  /** The root rows, longest URI first, so the closest root above a resource is found first. */
  readonly #roots: readonly AccessRecord[];

  constructor(parts: ScopeParts) {
    this.actor = parts.actor;
    this.admin = parts.admin;
    this.viewer = parts.viewer;
    this.#parts = parts;
    this.#roots = [...parts.rows.values()]
      .filter((row) => row.target.kind === 'root')
      .sort((a, b) => rootUri(b).length - rootUri(a).length);
  }

  sees(target: AccessTarget): boolean {
    if (this.admin) return true;
    const row = this.#parts.rows.get(accessKey(target));
    return row === undefined || letsIn(row.sharing, this.actor, this.#parts.groups);
  }

  seesSystem(system: string): boolean {
    const name = systemName(system);
    return name === undefined || this.sees({ kind: 'system', system: name });
  }

  seesFn(record: FnRef): boolean {
    // admin fns run only for an admin, so nobody else is shown them (searches, prompts, lists)
    if (!this.admin && record.decl?.tags.includes(ADMIN_TAG) === true) return false;
    if (!this.seesSystem(record.system) || !this.sees({ kind: 'fn', fn: record.name })) return false;
    return this.connection(record)?.state !== 'off';
  }

  mayUse(record: FnRef): boolean {
    if (!this.seesFn(record)) return false;
    const connection = this.connection(record);
    return connection === undefined || connection.state === 'ready';
  }

  seesType(record: TypeRef): boolean {
    if (!this.seesSystem(record.system)) return false;
    return this.admin || record.audience === undefined || letsIn(record.audience, this.actor, this.#parts.groups);
  }

  seesContext(record: ContextRef): boolean {
    if (!this.seesSystem(record.system) || !this.sees({ kind: 'context', context: record.name })) return false;
    if (!this.admin && this.#parts.contextGroups?.(record) === false) return false;
    return record.origin?.type !== 'resource' || this.seesRoot(record.origin.uri);
  }

  async seesUri(uri: string): Promise<boolean> {
    return (await this.seesUris([uri])).has(uri);
  }

  async seesUris(uris: readonly string[]): Promise<ReadonlySet<string>> {
    if (this.admin) return new Set(uris);
    const kept = uris.filter((uri) => uri.startsWith(HUB_RESOURCE_ROOT));
    const files = kept.length === 0 ? new Set<string>() : await this.#parts.files?.(kept) ?? new Set<string>();
    return new Set(uris.filter((uri) => (uri.startsWith(HUB_RESOURCE_ROOT) ? files.has(uri) : this.seesRoot(uri))));
  }

  seesRoot(uri: string): boolean {
    if (this.admin) return true;
    const system = this.#parts.systemOf(uri);
    if (system !== undefined && !this.seesSystem(system)) return false;
    const root = this.#roots.find((row) => underRoot(uri, rootUri(row)));
    return root === undefined || letsIn(root.sharing, this.actor, this.#parts.groups);
  }

  connection(record: FnRef, args?: Json): FnConnection | undefined {
    return this.#parts.gate.fn(record, args);
  }
}

/** A root row's URI ('' for any other row, which never matches as a root). */
function rootUri(row: AccessRecord): string {
  return row.target.kind === 'root' ? row.target.uri : '';
}

/** A system name as the targets take it, or undefined for a string that isn't one. */
function systemName(system: string): SystemName | undefined {
  const parsed = SystemName.safeParse(system);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Whether a person may see a context item: its access (a resource-made item follows its resource too) and, for a
 * memory, its scope (`seesOrigin`; a session-scoped memory needs the session it is asked from).
 */
export function seesContextAs(access: AccessScope, record: ContextRef, session?: SessionId): boolean {
  return seesOrigin(record.origin, { actor: access.actor, session }) && access.seesContext(record);
}

/**
 * Whether a person may see a context item by name: by its record when the catalog has one (`seesContextAs`), else by
 * its name and system alone.
 */
export async function seesContextNamed(access: AccessScope, lookup: (name: QualifiedName) => Promise<ContextRef | undefined>, name: QualifiedName, session?: SessionId): Promise<boolean> {
  const record = await lookup(name);
  return seesContextAs(access, record ?? { name, system: splitName(name).system, origin: undefined }, session);
}

/** Looks up a type's record by name (the catalog's `type`). */
export type TypeLookup = (name: QualifiedName) => Promise<TypeRef | undefined>;

/** Whether a person may see a type by name: by its record (`seesType`), or by its system when the hub doesn't know it. */
export async function seesTypeNamed(access: AccessScope, lookup: TypeLookup, name: QualifiedName): Promise<boolean> {
  return access.seesType((await lookup(name)) ?? { system: splitName(name).system });
}
