/**
 * Table fns on a real SQLite file (owners and their projects), now that the hub generates them: one this system
 * generated before still runs by its name, rebuilt over the tables as they are; and the hub's generated writes reach
 * the database as a query source (`queryValidate` / `queryRun` with `writes`), only where rows may be written.
 */
import { join } from 'node:path';
import type { Json, OutcomeWire } from '@fnloom/core';
import { TEST_USER } from '@fnloom/sdk/server/testing';
import BetterSqlite3 from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { PROJECTS_SQL, serveDatabase, shopConfig, testFolder, type ServedDatabase } from './fixture.ts';

function done(outcome: OutcomeWire): Json {
  if (outcome.status !== 'done') { throw new Error(`expected done, got ${JSON.stringify(outcome)}`); }
  return outcome.result;
}

/** A row the hub's generated `create` writes: the columns as params. */
const ADD_OWNER = { kind: 'insert', into: 'owners', rows: [{ name: { kind: 'param', name: 'name' } }], returning: [{ expr: { kind: 'field-ref', source: 'owners', field: 'id' }, as: 'id' }] };

describe('table fns', () => {
  let served: ServedDatabase | undefined;
  afterEach(async () => { await served?.stop(); served = undefined; });

  async function start(options: { data?: 'read-only' | 'read-write' } = {}): Promise<ServedDatabase> {
    const dir = testFolder('table-fns');
    const db = new BetterSqlite3(join(dir, 'shop.db'));
    db.exec(PROJECTS_SQL);
    db.close();
    served = await serveDatabase({ dir, config: shopConfig({ label: 'Projects', ...(options.data === undefined ? {} : { data: options.data }) }) });
    return served;
  }

  it('runs a table fn it generated before the hub did, by its name, rebuilt over the tables as they are', async () => {
    const { hub } = await start();
    // as the old table_fns_generate kept it: its op, and a hash from a schema long gone
    hub.fns.save({
      kind: 'database/query', name: 'main.projects_selectPage', description: 'The projects, a page at a time.', routing: { to: 'instance', instance: 'main' },
      payload: { source: 'main', description: 'The projects, a page at a time.', query: { kind: 'select', fields: [], from: { kind: 'type', type: 'projects' } }, sorters: [], list: true, generated: { op: { kind: 'selectPage', table: 'projects' }, hash: 'old' } },
    });
    expect(done(await hub.run('database/run_query', { fn: 'database/main.projects_selectPage', args: {} }))).toMatchObject({ result: { total: 3 } });
  });

  it('takes a write the person approved as a query source, where rows may be written', async () => {
    const { hub } = await start();
    const as = { user: TEST_USER };
    // without `writes` a query still only reads
    expect(JSON.stringify(await hub.queryValidate({ query: ADD_OWNER, as }))).toContain('Only reads');
    expect(await hub.queryValidate({ query: ADD_OWNER, as, writes: true })).toEqual({ problems: [] });
    const written = await hub.queryRun({ query: ADD_OWNER, params: { name: 'Cy' }, includeTotal: false, maxRows: 10, timeout: 5_000, as, writes: true });
    expect(written).toMatchObject({ affected: 1, columns: ['id'], rows: [[3]] });
  });

  it('refuses a write where rows can only be read', async () => {
    const { hub } = await start({ data: 'read-only' });
    const as = { user: TEST_USER };
    expect(JSON.stringify(await hub.queryValidate({ query: ADD_OWNER, as, writes: true }))).toContain('can only be read');
    await expect(hub.queryRun({ query: ADD_OWNER, params: { name: 'Cy' }, includeTotal: false, maxRows: 10, timeout: 5_000, as, writes: true })).rejects.toThrow();
  });
});
