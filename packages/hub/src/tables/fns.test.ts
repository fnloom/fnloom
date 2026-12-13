/**
 * The table fns on the hub (`fns.ts`): `hub/read_table`, `hub/visuals` and `hub/row_actions` hand their parsed args
 * and the run's person to the table service; and the service the hub builds (`tableServiceOf`) lists the hub's own
 * visuals from its manifest and finds row actions through the hub's catalog and access.
 */
import { ActorId, HUB_VISUALS, mintId, QualifiedName, SystemName, type Json, type OutcomeWire } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { rig, testManifest } from '../api/testing/rig.ts';
import { HubFns } from '../execution/executors.ts';
import type { ExecutionJob } from '../execution/ports.ts';
import type { TableService } from './index.ts';
import { registerTableFns, tableServiceOf } from './fns.ts';

const ADA = ActorId.parse('act_ada');

/** Run a table fn as a run of Ada's. */
function caller(fns: HubFns) {
  return (fn: string, args: Json): Promise<OutcomeWire> => fns.execute(
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the fns read only the run and its request
    { run: { id: mintId('run'), fn: QualifiedName.parse(`hub/${fn}`) }, request: { args, run: { id: mintId('run'), turn: 'trn_1', caller: ADA, user: { id: ADA } } } } as unknown as ExecutionJob,
    new AbortController().signal,
  );
}

describe('the table fns', () => {
  it('pass their parsed args and the run\'s person to the table service', async () => {
    const asked: unknown[] = [];
    const service: Pick<TableService, 'read' | 'visuals' | 'rowActions'> = {
      read: (input, run) => { asked.push(['read', input, run.user.id]); return Promise.resolve({ columns: [], rows: [], offset: 0, truncated: false, sort: [] }); },
      visuals: (actor) => { asked.push(['visuals', actor]); return Promise.resolve([]); },
      rowActions: (query, actor) => { asked.push(['rowActions', query, actor]); return Promise.resolve([]); },
    };
    const fns = new HubFns();
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the fns call only these three
    registerTableFns(fns, () => service as TableService);
    const call = caller(fns);
    expect((await call('read_table', { fn: 'shop/orders', args: { limit: 2 } })).status).toBe('done');
    expect((await call('visuals', {})).status).toBe('done');
    expect((await call('row_actions', { types: ['shop/Task'] })).status).toBe('done');
    expect(asked).toEqual([
      ['read', { fn: 'shop/orders', args: { limit: 2 } }, ADA],
      ['visuals', ADA],
      ['rowActions', { types: ['shop/Task'] }, ADA],
    ]);
  });
});

describe('tableServiceOf', () => {
  it('lists the hub\'s own visuals and a type\'s method actions over the hub\'s services', async () => {
    const shop = SystemName.parse('shop');
    const hubManifest = testManifest(SystemName.parse('hub'), { contributes: [{ registry: HUB_VISUALS, name: 'table', label: 'Table' }] });
    const shopManifest = testManifest(shop, { types: [{ name: 'Task', description: 'A task.', def: { name: 'obj', props: {} }, display: { label: 'Task' }, methods: ['close'] }] });
    const r = await rig({
      catalog: {
        manifest: (system) => Promise.resolve(system === 'hub' ? hubManifest : system === shop ? shopManifest : undefined),
        fn: () => Promise.resolve(undefined),
        entries: () => Promise.resolve([]),
      },
      link: { connections: { connected: () => [] } },
      fns: { facts: { modes: () => Promise.resolve(new Map()) } },
    });
    const tables = tableServiceOf(r.hub);
    expect((await tables.visuals(ADA)).map((visual) => visual.name)).toEqual(['table']);
    // the method fn isn't in the catalog: nothing to offer
    await expect(tables.rowActions({ types: [QualifiedName.parse('shop/Task')] }, ADA)).resolves.toEqual([]);
  });
});
