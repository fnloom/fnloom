/**
 * Table fns this system generated before the hub did (`database/main.projects_selectPage`, made by the old
 * `table_fns_generate`): they still run by their names. A generated fn's payload records the op it was built from, so
 * its query is rebuilt from the tables as they are now (`refreshPayload`) and a schema change reaches it at once.
 * New ones are made by the hub (`hub/records_fns_generate` with source `database/<instance>`), which also keeps a copy
 * of each of these as its own fn.
 */
import { TableFnError, tableFnQuery, tableSchemaHash, type TableFn, type TableFnOp, type TableFnOptions } from '@aeye/query';
import { Json } from '@fnloom/core';
import { QueryPayload, type TableFnOpValue } from '../shared/shapes.ts';
import type { DatabaseInstance } from './instance.ts';

/** The generators' tunables (`DATABASE_TABLE_FNS_DEPTH`, `DATABASE_TABLE_FNS_CAP`) and the paging every list uses. */
export interface TableFnLimits {
  readonly depth: number;
  readonly cap: number;
  readonly page: number;
  readonly max: number;
}

/** A stored op as `@aeye/query` takes it (its absent parts left out, not undefined). */
export function toTableFnOp(op: TableFnOpValue): TableFnOp {
  return {
    kind: op.kind,
    table: op.table,
    ...(op.column === undefined ? {} : { column: op.column }),
    ...(op.child === undefined ? {} : { child: op.child }),
    ...(op.bucket === undefined ? {} : { bucket: op.bucket }),
    ...(op.derived === undefined ? {} : { derived: op.derived }),
  };
}

/** The payload a generated fn is kept with. */
function payloadOf(instance: string, fn: TableFn, hash: string): QueryPayload {
  return QueryPayload.parse({
    source: instance,
    description: fn.about,
    query: Json.parse(fn.query),
    sorters: [...fn.sorters],
    list: fn.list,
    ...(fn.optional.length === 0 ? {} : { optional: [...fn.optional] }),
    generated: { op: Json.parse(fn.op), hash },
  });
}

/** One instance's table fns generated before the hub generated them. */
export class TableFnService {
  readonly #limits: TableFnLimits;

  constructor(limits: TableFnLimits) {
    this.#limits = limits;
  }

  /**
   * A saved query's payload as it runs now: a generated one is rebuilt from its op over the tables as they are, so a
   * schema change reaches it at once. Any other payload, or one whose table or columns are gone, is returned as it
   * is, and its compile says what no longer fits.
   */
  refreshPayload(instance: DatabaseInstance, payload: QueryPayload): QueryPayload {
    if (payload.generated === undefined) { return payload; }
    const specs = instance.catalog.tables.map((table) => table.scanned.spec);
    try {
      const fn = tableFnQuery(toTableFnOp(payload.generated.op), specs, this.#options(Number.MAX_SAFE_INTEGER));
      return { ...payloadOf(instance.instance, fn, tableSchemaHash(fn.table, specs)), description: payload.description };
    } catch (error) {
      if (error instanceof TableFnError) { return payload; }
      throw error;
    }
  }

  #options(cap: number): TableFnOptions {
    return { depth: this.#limits.depth, cap, paging: { page: this.#limits.page, max: this.#limits.max } };
  }
}
