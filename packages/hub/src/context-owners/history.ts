/**
 * Every change of a context item (`contextChanges`), with the item as it was after each of its last
 * `CONTEXT_VERSIONS_KEPT` changes (a version): who made it (a person, a run, a proposal), what it did, and why. The
 * first change the history sees of an item that was there before writes a `baseline` row first (the item as it was),
 * so that change can be reverted too. Older rows keep their audit line and drop their version.
 */
import {
  CONTEXT_VERSIONS_KEPT, contextHomeGroup, mintId, type ActorId, type ContextChangeAction, type ContextChangeId, type ContextChangeRecord, type ContextHistoryPage,
  type ContextHistoryQuery, type ContextProposalId, type ContextRecord, type ContextSnapshot, type IdRandom, type QualifiedName, type RunId,
} from '@fnloom/core';
import type { HubStore } from '../store/index.ts';
import { allRows } from '../store/rows.ts';

/** How many changes a history page holds when the query doesn't say. */
const PAGE = 50;

/** Who made a change, and why. */
export interface ChangeMeta {
  readonly by: ActorId;
  readonly run?: RunId | undefined;
  readonly proposal?: ContextProposalId | undefined;
  readonly reason?: string | undefined;
}

/** Told of an item as it was written (undefined: gone) and by whom, so the pictures it shows are seen with it (`resources/uses.ts`). */
export type ContextUsed = (name: QualifiedName, item: ContextRecord | undefined, by: ActorId) => Promise<void>;

/** An item as a version keeps it. */
export function snapshotOf(record: ContextRecord): ContextSnapshot {
  return {
    decl: record.decl, status: record.status, ...(record.owner === undefined ? {} : { owner: record.owner }), ...(record.group === undefined ? {} : { group: record.group }),
    ...(record.origin?.type === 'memory' ? { scope: record.origin.scope } : {}), ...(record.validUntil === undefined ? {} : { validUntil: record.validUntil }),
  };
}

/** The history over the store. */
export class ContextHistory {
  readonly #store: HubStore;
  readonly #clock: () => number;
  readonly #random: IdRandom | undefined;
  readonly #used: ContextUsed | undefined;

  constructor(deps: { readonly store: HubStore; readonly clock: () => number; readonly random?: IdRandom; readonly used?: ContextUsed | undefined }) {
    this.#store = deps.store;
    this.#clock = deps.clock;
    this.#random = deps.random;
    this.#used = deps.used;
  }

  /** An item's changes, oldest first. */
  async of(name: QualifiedName): Promise<ContextChangeRecord[]> {
    return (await allRows(this.#store.table('contextChanges'), { where: { name } })).sort((a, b) => a.number - b.number);
  }

  /** The changes a run made, oldest first. */
  async ofRun(run: RunId): Promise<ContextChangeRecord[]> {
    return (await allRows(this.#store.table('contextChanges'), { where: { run } })).sort((a, b) => a.at - b.at || a.number - b.number);
  }

  async get(id: ContextChangeId): Promise<ContextChangeRecord | undefined> {
    return this.#store.table('contextChanges').get(id);
  }

  /**
   * Record one change: `after` is the item now (undefined when it is gone), `before` the item as it was (undefined
   * when it is new). The first change of an item that was there before writes its baseline first.
   */
  async record(name: QualifiedName, action: ContextChangeAction, after: ContextRecord | undefined, meta: ChangeMeta, before?: ContextRecord): Promise<ContextChangeRecord> {
    const table = this.#store.table('contextChanges');
    const rows = await this.of(name);
    let number = (rows.at(-1)?.number ?? 0) + 1;
    const at = this.#clock();
    if (rows.length === 0 && before !== undefined) {
      const baseline: ContextChangeRecord = { id: mintId('contextChange', this.#random), name, action: 'baseline', by: meta.by, number, snapshot: snapshotOf(before), group: contextHomeGroup(before), at };
      await table.put(baseline);
      rows.push(baseline);
      number += 1;
    }
    // the group it was in, kept on the row (a version may be dropped later), so Activity picks a group's changes in SQL
    const home = after ?? before;
    const row: ContextChangeRecord = {
      id: mintId('contextChange', this.#random), name, action, by: meta.by, number, at, ...(home === undefined ? {} : { group: contextHomeGroup(home) }),
      ...(meta.run === undefined ? {} : { run: meta.run }), ...(meta.proposal === undefined ? {} : { proposal: meta.proposal }),
      ...(meta.reason === undefined ? {} : { reason: meta.reason.slice(0, 2000) }), ...(after === undefined ? {} : { snapshot: snapshotOf(after) }),
    };
    await table.put(row);
    if (this.#used !== undefined) {
      // a proposal's words are its maker's, whoever accepted it
      const by = meta.proposal === undefined ? meta.by : (await this.#store.table('contextProposals').get(meta.proposal))?.by ?? meta.by;
      await this.#used(name, after, by);
    }
    // only the last versions keep the item; older rows stay as the audit
    const versions = [...rows, row].filter((one) => one.snapshot !== undefined);
    for (const old of versions.slice(0, Math.max(0, versions.length - CONTEXT_VERSIONS_KEPT))) {
      const { snapshot: _snapshot, ...rest } = old;
      await table.put(rest);
    }
    return row;
  }

  /** A page of an item's changes, newest first. */
  async page(query: ContextHistoryQuery): Promise<ContextHistoryPage> {
    const rows = (await this.of(query.name)).reverse();
    const offset = Number.parseInt(query.cursor ?? '0', 10) || 0;
    const limit = query.limit ?? PAGE;
    return { items: rows.slice(offset, offset + limit), ...(rows.length > offset + limit ? { next: String(offset + limit) } : {}) };
  }

  /** The version an item had just before a change (undefined when none is kept). */
  async versionBefore(change: ContextChangeRecord): Promise<ContextSnapshot | undefined> {
    const rows = await this.of(change.name);
    return rows.filter((one) => one.number < change.number && one.snapshot !== undefined).at(-1)?.snapshot;
  }
}
