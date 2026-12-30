/**
 * `ctx.data`'s batch methods against the fake hub: `saveMany` saves each item on its own (a refused one says why with
 * the code a single save throws, the others done), `getMany` maps the ids found, `removeMany` names the ids removed.
 * On a hub with the `dataBatch` feature each is one hub call; on one without it, one call per record, to the same end.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { RECORD_MOVED_ON, RecordId } from '@fnloom/core';
import { type } from '../declare.ts';
import { fn } from '../fn.ts';
import { g, json } from '../gin.ts';
import { system } from '../system.ts';
import { testHub, type TestSystem } from '../testing/index.ts';

const Note = type({
  description: 'A note.',
  shape: g.obj({ title: g.text({ minLength: 1 }) }),
  display: { label: 'Note', title: 'title' },
  records: { shape: 'table', owner: 'person', search: { text: ['title'] } },
});

const notes = system('notes', { description: 'Notes kept by the hub.', grants: { hub: ['data'] } }).with({ types: { Note } }).with(() => ({
  fns: {
    batch: fn({ description: 'Save, read and remove notes in batches.', args: g.obj({ titles: g.list(g.text()) }), returns: json() }),
  },
}));

let kit: TestSystem<'notes', (typeof notes)['defs']> | undefined;
afterEach(async () => {
  await kit?.stop();
  kit = undefined;
});

async function start(dataBatch: boolean): Promise<TestSystem<'notes', (typeof notes)['defs']>> {
  kit = await testHub(notes, {
    fns: {
      batch: {
        async run(args, ctx) {
          const saved = await ctx.data.saveMany(notes.types.Note, args.titles.map((title) => ({ value: { title } })));
          const ids = saved.flatMap((outcome) => (outcome.ok ? [outcome.record.id] : []));
          const first = ids[0];
          // a second save of the first note naming a version it moved past
          const moved = first === undefined ? [] : await ctx.data.saveMany(notes.types.Note, [{ id: first, value: { title: 'Again' }, expect: 1 }, { id: first, value: { title: 'Late' }, expect: 1 }]);
          const found = await ctx.data.getMany(notes.types.Note, [...ids, RecordId.parse('rec_gone')]);
          const removed = await ctx.data.removeMany(notes.types.Note, [...ids.slice(0, 1), RecordId.parse('rec_gone')]);
          const after = await ctx.data.getMany(notes.types.Note, ids);
          return ctx.done({
            saved: saved.map((outcome) => (outcome.ok ? outcome.record.value.title : outcome.refused.code)),
            moved: moved.map((outcome) => (outcome.ok ? outcome.record.version : outcome.refused.code)),
            found: [...found.values()].map((record) => record.value.title),
            removed: removed.length,
            after: after.size,
          });
        },
      },
    },
  }, { hub: { dataBatch } });
  return kit;
}

describe('ctx.data in batches', () => {
  it.each([[true, { recordsSave: 2, recordsGet: 2, recordsRemove: 1 }], [false, { saveRecord: 4, record: 5, removeRecord: 2 }]] as const)('with the hub\'s batches %s: each save on its own, the found and removed ones named', async (batches, calls) => {
    const system = await start(batches);
    const outcome = await system.hub.run(notes.fns.batch.name, { titles: ['Tea', 'Cake'] });
    expect(outcome).toEqual({
      status: 'done',
      result: { saved: ['Tea', 'Cake'], moved: [2, RECORD_MOVED_ON], found: ['Again', 'Cake'], removed: 1, after: 1 },
    });
    expect(Object.fromEntries(system.hub.dataCalls)).toEqual(calls);
  });
});
