/**
 * The database system's saved queries become the hub's ("the hub is the only query author"): every saved
 * `database/query` fn (a query saved before the hub wrote them, or a generated table fn) gets a hub copy, a
 * `hub/records_query` fn whose `source` is that database instance (`database/main`), named as the hub names a source's
 * saved queries (`database/main.orders_by_status` → `hub/database_main.orders_by_status`), with the same owner,
 * sharing, args and examples. The old fn stays as it is, so it still runs by its old name (widgets and chats that
 * named it keep working), and the hub's query fns take the old name too (`legacyQueryName`).
 *
 * A data step (`store/data-steps.ts`): idempotent (a copy already there is left alone), and a query that changes rows
 * but wasn't generated stays the database's only (the hub's saved queries only read; its generated writes are rebuilt
 * from their op).
 */
import { ActorId, FnDecl, Json, QualifiedName, ResultTable, SystemName, qualify, splitName, type FnRecord, type ShareRule } from '@fnloom/core';
import { ginAs, wireType } from '@fnloom/sdk';
import { GeneratedWrite, QueryPayload } from '@fnloom/sdk/query';
import type { Logger } from '@ayepi/log';
import type { z } from 'zod';
import type { AccessService } from '../../access/index.ts';
import type { Catalog } from '../../catalog/index.ts';
import { writesOf } from './generated.ts';

const HUB = SystemName.parse('hub');
const DATABASE = SystemName.parse('database');
/** The database system's saved query kind. */
const DATABASE_QUERY_KIND = QualifiedName.parse('database/query');
/** The hub's saved query kind. */
const HUB_QUERY_KIND = QualifiedName.parse('hub/records_query');
/** Who owns a copy whose old fn had no owner on record. */
const HUB_ACTOR = ActorId.parse('act_hub');

/** What the move uses. */
export interface MoveDeps {
  readonly catalog: Pick<Catalog, 'fns' | 'fn' | 'declare'>;
  readonly access: Pick<AccessService, 'sharing' | 'own'>;
  readonly log: Logger;
}

/** The database instance a saved database query reads, as a hub source (`main` → `database/main`). */
function sourceOf(payload: QueryPayload): { key: string; instance: string } {
  const source = payload.source;
  const instance = source.startsWith('database/') ? source.slice('database/'.length) : source;
  return { key: `database/${instance}`, instance };
}

/**
 * The hub's name for a database system's saved query (`database/main.orders_by_status` →
 * `hub/database_main.orders_by_status`), or undefined for a name that isn't one.
 */
export function legacyQueryName(name: string): QualifiedName | undefined {
  const parsed = QualifiedName.safeParse(name.trim());
  if (!parsed.success) { return undefined; }
  const { system, local } = splitName(parsed.data);
  const dot = local.indexOf('.');
  if (system !== DATABASE || dot <= 0) { return undefined; }
  return qualify(HUB, `database_${local.slice(0, dot)}.${local.slice(dot + 1)}`);
}

/** Whether a saved query changes rows: a generated write, or a query whose kind is a write. */
function writes(payload: QueryPayload): { generated: boolean; writes: boolean } {
  if (payload.generated !== undefined) { return { generated: true, writes: writesOf(payload.generated.op.kind) }; }
  const kind = typeof payload.query === 'object' && payload.query !== null && !Array.isArray(payload.query) ? payload.query['kind'] : undefined;
  return { generated: false, writes: kind === 'insert' || kind === 'update' || kind === 'delete' };
}

/** Copy every saved database query to the hub; how many were copied. */
export async function moveDatabaseQueries(deps: MoveDeps): Promise<number> {
  let moved = 0;
  // saved fns are the catalog's rows (a system's runtime fns are in no manifest)
  for (const old of await deps.catalog.fns({ system: DATABASE })) {
    if (old.decl.kind !== DATABASE_QUERY_KIND) { continue; }
    const name = legacyQueryName(old.name);
    const payload = QueryPayload.safeParse(old.decl.payload);
    if (name === undefined || !payload.success) { continue; }
    const how = writes(payload.data);
    // the hub's saved queries only read: a write written by hand stays the database's
    if (how.writes && !how.generated) { continue; }
    if (await deps.catalog.fn(name) !== undefined) { continue; }
    if (await moveOne(deps, old, name, { ...payload.data, source: sourceOf(payload.data).key }, how.writes)) { moved += 1; }
  }
  if (moved > 0) { deps.log.info('data.query.moved', { moved }); }
  return moved;
}

/** Copy one saved database query to the hub, with its owner and sharing. */
export async function moveOne(deps: MoveDeps, old: FnRecord, name: QualifiedName, payload: QueryPayload, write: boolean): Promise<boolean> {
  const sharing = await deps.access.sharing({ kind: 'fn', fn: old.name }).catch(() => undefined);
  const owner = sharing?.owner ?? HUB_ACTOR;
  const decl = FnDecl.parse({
    name: splitName(name).local, description: old.decl.description,
    instructions: `${old.decl.instructions ?? old.decl.description} (Moved to the hub from ${old.name}, which still runs by that name.)`,
    kind: HUB_QUERY_KIND, payload: Json.parse(payload),
    // its args as the database described them (the hub describes it again once the database is connected)
    args: old.decl.args,
    returns: wireType(write ? ginAs(GeneratedWrite) : ginAs(ResultTable)),
    deps: [], handlers: {}, progress: { type: 'none' }, operations: { cancel: true, pause: false, undo: false, background: false },
    display: 'card', limits: {}, visibility: old.decl.visibility,
    tags: [...new Set([...old.decl.tags.filter((tag) => tag !== 'database'), 'data', 'query'])],
    ...(old.decl.examples === undefined ? {} : { examples: old.decl.examples }),
  } satisfies z.input<typeof FnDecl>);
  const report = await deps.catalog.declare(HUB, decl, owner);
  const refused = report.refused[0];
  if (refused !== undefined) {
    deps.log.warn('data.query.move.refused', { fn: old.name, problems: refused.problems });
    return false;
  }
  const rule: ShareRule = sharing === undefined ? { visibility: 'private', with: [] } : { visibility: sharing.visibility, with: sharing.with };
  await deps.access.own({ kind: 'fn', fn: name }, owner, rule);
  return true;
}
