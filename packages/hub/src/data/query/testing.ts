/**
 * The hub data query's SQL for a store driver's tests (`@fnloom/hub/extend/testing`): the statement the hub would run
 * for a query over some stored types on a store, written as `DataQueryService` writes it (the engine on the store's
 * dialect and its driver's reads of a field, the query checked, then planned), so a driver can see how its database
 * plans it (an extension's Postgres driver EXPLAINs it against the record indexes). Tests only.
 */
import { ActorId, type Json, type RecordStorage, type TypeRecord } from '@fnloom/core';
import type { CallPlan } from '@fnloom/sdk/query';
import type { HubStore } from '../../store/index.ts';
import { dataEnv } from '../env.ts';
import { recordsEngine } from './engine.ts';
import { DataQueryService } from './service.ts';

/** A stored type as a test gives it: its record, and how many records it has (the cost estimate's count). */
export interface PlannedType {
  readonly type: TypeRecord & { readonly records: RecordStorage };
  readonly count?: number;
}

/**
 * The SQL and values the hub data query runs for `query` (a query's JSON, as `hub/records_run_query` takes it) with
 * `args`, over `types` on `store`, read as the hub (no person's own records kept apart). Throws the query's problems
 * when it doesn't check.
 */
export function dataQueryPlan(store: HubStore, types: readonly PlannedType[], query: Json, args: Readonly<Record<string, Json>> = {}): Pick<CallPlan, 'sql' | 'params'> {
  const reads = store.sql;
  const engine = recordsEngine(types.map((one) => ({ type: one.type, count: one.count ?? 1000, ownOnly: false })), {
    dialect: store.dataQuery?.dialect ?? 'sqlite', actor: ActorId.parse('act_hub'), ...(reads === undefined ? {} : { reads }),
  });
  const service = new DataQueryService({
    store, catalog: { type: () => Promise.resolve(undefined), entries: () => Promise.resolve([]) }, search: () => ({ search: () => Promise.resolve([]) }),
    settings: dataEnv.parse(), limits: () => Promise.resolve({ timeLimit: 10, costLimit: 1_000_000_000, typesBudget: 50_000 }), clock: () => Date.now(),
  });
  const compiled = service.compile(engine, { query });
  if (!('query' in compiled)) throw new Error(`the query doesn't check: ${compiled.problems.join(' ')}`);
  const { sql, params } = service.plan(engine, compiled, args, []);
  return { sql, params };
}
