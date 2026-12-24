/**
 * Absolute removal: what a context source does when a file it imported is excluded (by anyone), goes away at the
 * source, or the source is removed. Nothing is hidden or kept for revert:
 * - its context items are deleted with their edges (made, learned and authored, both ways), their index entries and
 *   their history (`contextChanges`), so revert can't bring the text back;
 * - open proposals naming any of them lapse (expired, with a note);
 * - its hub resource goes with its sections and their index entries, its forms, and its stored bytes once nothing else
 *   keeps them (the content store holds each content once, shared by everything with the same bytes).
 * The caller keeps the one-line audit note.
 */
import type { Logger } from '@ayepi/log';
import { sql, type SqlBool } from 'kysely';
import { HUB_RESOURCE_ROOT, type ActorId, type ContextRecord, type Filter, type QualifiedName, type ResourceUri } from '@fnloom/core';
import type { ContentStore } from '../api/index.ts';
import type { ContextGraph } from '../contextor/index.ts';
import type { Indexer } from '../index/index.ts';
import { sectionIndexKey } from '../index/indexer.ts';
import type { StoreSql } from '../store/driver.ts';
import type { HubStore, ListColumn } from '../store/index.ts';
import { allRows, rows } from '../store/rows.ts';
import { HUB_SYSTEM } from '../catalog/availability.ts';
import { removePlanRows } from '../questions/plan-rows.ts';

/** The resource fields the read for kept bytes filters on. */
const KEPT_COLUMNS: Readonly<Record<string, ListColumn>> = { system: { column: 'system' }, hash: { column: 'raw', path: '$.hash' } };
/** How many rows one of this module's reads takes. */
const KEPT_PAGE = 500;
/** The ledger fields the read for bytes a source file still keeps filters on. */
const LEDGER_COLUMNS: Readonly<Record<string, ListColumn>> = { source: { column: 'source' }, path: { column: 'path' } };
/** A ledger row's key, as the files going away are named. */
const fileKey = (file: { readonly source: string; readonly path: string }): string => `${file.source}\u0000${file.path}`;
/** The context fields the read for a resource's items filters on. */
const ORIGIN_COLUMNS: Readonly<Record<string, ListColumn>> = {
  system: { column: 'system' }, originType: { column: 'origin', path: '$.type' }, originUri: { column: 'origin', path: '$.uri' },
};

/** What removal uses. */
export interface RemovalDeps {
  readonly store: HubStore;
  readonly graph: () => Pick<ContextGraph, 'links' | 'backlinks' | 'remove' | 'replaceResourceLinks'>;
  readonly indexer: () => Pick<Indexer, 'remove'>;
  readonly content: Pick<ContentStore, 'remove'>;
  readonly clock: () => number;
  readonly log: Logger;
  /** Told about each item removed (browsers refresh). */
  readonly onContext?: (name: QualifiedName) => void;
  readonly onResource?: (uri: ResourceUri) => void;
}

/** What one removal took away. */
export interface Removed {
  readonly items: number;
  readonly proposals: number;
  readonly resources: number;
  readonly bytes: number;
}

/** Absolute removal of items and resources. */
export class AbsoluteRemoval {
  readonly #deps: RemovalDeps;

  constructor(deps: RemovalDeps) {
    this.#deps = deps;
  }

  /**
   * Remove items and the resources they were made from, for good. `contents`: other stored bytes that go too once no
   * hub resource keeps them (a file's earlier versions, kept for rollback).
   */
  async remove(input: {
    readonly items: readonly QualifiedName[]; readonly resources: readonly ResourceUri[]; readonly contents?: readonly string[]; readonly by: ActorId; readonly why: string;
    /** The source files (ledger rows) going away with this: what they keep doesn't keep bytes. */
    readonly files?: ReadonlyArray<{ readonly source: string; readonly path: string }>;
  }): Promise<Removed> {
    const items = await this.#items(input.items);
    const proposals = await this.#lapse(new Set(input.items), input.why);
    const { resources, bytes } = await this.#resources(input.resources, input.contents ?? [], new Set((input.files ?? []).map(fileKey)));
    this.#deps.log.info('sources.removed', { items, proposals, resources, bytes, by: input.by });
    return { items, proposals, resources, bytes };
  }

  /** Delete the items: edges, index entries, history and rows. */
  async #items(names: readonly QualifiedName[]): Promise<number> {
    const { store, graph, indexer } = this.#deps;
    let removed = 0;
    for (const name of names) {
      await graph().replaceResourceLinks(name, []);
      for (const edge of await graph().links(name)) await graph().remove(edge);
      for (const edge of await graph().backlinks({ kind: 'context', name })) await graph().remove(edge);
      await store.table('contextChanges').removeWhere({ name });
      await removePlanRows(store, name);
      if (await store.table('context').remove(name)) removed += 1;
    }
    if (names.length > 0) await indexer().remove('context', names);
    for (const name of names) this.#deps.onContext?.(name);
    return removed;
  }

  /** Open proposals that name a removed item lapse. */
  async #lapse(names: ReadonlySet<string>, why: string): Promise<number> {
    if (names.size === 0) return 0;
    const table = this.#deps.store.table('contextProposals');
    let lapsed = 0;
    // the open ones only: they expire, so they stay few
    for await (const proposal of rows(table, { where: { status: 'open' } })) {
      if (!proposal.items.some((item) => names.has(item))) continue;
      await table.put({ ...proposal, status: 'expired', decidedAt: this.#deps.clock(), note: `An item it names was removed: ${why}`.slice(0, 500) });
      lapsed += 1;
    }
    return lapsed;
  }

  /** Delete the resources, their sections, index entries and forms, and their bytes once nothing else keeps them. */
  async #resources(uris: readonly ResourceUri[], contents: readonly string[], leaving: ReadonlySet<string>): Promise<{ resources: number; bytes: number }> {
    const { store, graph, indexer } = this.#deps;
    const hashes = new Set<string>(contents);
    let resources = 0;
    for (const uri of uris) {
      if (!uri.startsWith(HUB_RESOURCE_ROOT)) continue;
      const record = await store.table('resources').get(uri);
      if (record === undefined) continue;
      // links other items drew to it go with it
      for (const edge of await graph().backlinks({ kind: 'resource', uri })) await graph().remove(edge);
      const sections = await allRows(store.table('sections'), { where: { uri } });
      await store.tx(async (tx) => {
        for (const section of sections) await tx.table('sections').remove(section);
        await tx.table('fileUses').removeWhere({ uri });
        await tx.table('resources').remove(uri);
      });
      if (sections.length > 0) await indexer().remove('section', sections.map((section) => sectionIndexKey(uri, section.key)));
      if (record.raw !== undefined) hashes.add(record.raw.hash);
      resources += 1;
      this.#deps.onResource?.(uri);
    }
    return { resources, bytes: await this.#bytes(hashes, leaving) };
  }

  /**
   * Delete forms and bytes of hashes nothing keeps any more: no hub resource, and no other source file, as its uploaded
   * content or one of its earlier versions (any source's rollback history). `leaving`: the files going away now.
   */
  async #bytes(hashes: ReadonlySet<string>, leaving: ReadonlySet<string> = new Set()): Promise<number> {
    if (hashes.size === 0) return 0;
    const { store, content } = this.#deps;
    // the database finds the hub resources still keeping one of these hashes, a page at a time
    const kept = new Set<string>();
    const filters: Filter[] = [{ field: 'system', op: 'is', value: HUB_SYSTEM }, { field: 'hash', op: 'in', values: [...hashes] }];
    for (let offset = 0; ; offset += KEPT_PAGE) {
      const { items } = await store.lists.find({ table: 'resources', fields: KEPT_COLUMNS, filters, sort: [], offset, limit: KEPT_PAGE, count: false });
      for (const record of items) if (record.raw !== undefined) kept.add(record.raw.hash);
      if (items.length < KEPT_PAGE) break;
    }
    // source files whose uploaded content or kept versions name one of them, found by the database (the versions' hashes
    // are read inside their JSON); only those rows come back
    const wanted = [...hashes].filter((hash) => !kept.has(hash));
    if (wanted.length > 0) {
      const list = sql.join(wanted.map((hash) => sql`${hash}`));
      // a value read inside JSON compares with the hashes as the dialect writes a JSON value's cell (Postgres: jsonb,
      // where a bare text param would be read as JSON and refused)
      const keeps = { sql: (dialect: StoreSql) => {
        const cells = sql.join(wanted.map((hash) => sql`${dialect.cell(hash, true)}`));
        return sql<SqlBool>`(${sql.ref('hash')} in (${list}) or ${dialect.anyElement(sql.ref('versions'), '$', (version) => sql<SqlBool>`${dialect.jsonValue(version, '$.content.hash')} in (${cells})`)})`;
      } };
      for (let offset = 0; ; offset += KEPT_PAGE) {
        const { items } = await store.lists.find({ table: 'sourceFiles', fields: LEDGER_COLUMNS, filters: [], conditions: [keeps], sort: [], offset, limit: KEPT_PAGE, count: false });
        for (const row of items) {
          if (leaving.has(fileKey(row))) continue;
          if (row.hash !== undefined) kept.add(row.hash);
          if (row.content !== undefined) kept.add(row.content.hash);
          for (const version of row.versions) kept.add(version.content.hash);
        }
        if (items.length < KEPT_PAGE) break;
      }
    }
    let removed = 0;
    for (const hash of hashes) {
      if (kept.has(hash)) continue;
      for (const form of await allRows(store.table('forms'), { where: { hash } })) {
        await store.table('forms').remove(form);
        if (form.content.hash !== hash) await content.remove?.(form.content.hash);
      }
      if (await content.remove?.(hash) === true) removed += 1;
    }
    return removed;
  }
}

/** The items made from a resource (a source's file), read from the rows that name it as their origin. */
export async function itemsFrom(store: HubStore, uri: ResourceUri): Promise<ContextRecord[]> {
  const out: ContextRecord[] = [];
  // the origin is matched in the database, so the hub's other items and memories are never read
  const filters: Filter[] = [{ field: 'system', op: 'is', value: HUB_SYSTEM }, { field: 'originType', op: 'is', value: 'resource' }, { field: 'originUri', op: 'is', value: uri }];
  for (let offset = 0; ; offset += KEPT_PAGE) {
    const { items } = await store.lists.find({ table: 'context', fields: ORIGIN_COLUMNS, filters, sort: [], offset, limit: KEPT_PAGE, count: false });
    out.push(...items);
    if (items.length < KEPT_PAGE) return out;
  }
}
