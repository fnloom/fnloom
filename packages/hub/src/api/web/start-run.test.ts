/**
 * `startRun`: a fn run as the signed-in person outside any chat (a system page's `host.runs`). It runs in a turn of its
 * own with no session, so no chat is ever made for it; the turn ends with the run, and a fn the person may not see is
 * refused before anything is written.
 */
import { describe, expect, it } from 'vitest';
import { RunId, type RunSettled } from '@fnloom/core';
import { fn, g } from '@fnloom/sdk';
import { openScope } from '../../access/index.ts';
import { TestCatalog } from '../../execution/testing.ts';
import { rig, webRig } from '../testing/rig.ts';

const books = new TestCatalog();
const lend = books.add('books', 'lend', fn({ description: 'Lend a book', args: g.obj({ book: g.text() }), returns: g.text(), tags: ['write'] }));
const secret = books.add('books', 'secret', fn({ description: 'Hidden', args: g.obj({}), returns: g.text(), tags: ['read'] }));
const RUN = RunId.parse('run_page');

describe('startRun', () => {
  it('runs the fn as the person in a turn of its own, with no chat', async () => {
    const started: Array<Record<string, unknown>> = [];
    let settle: (outcome: RunSettled) => void = () => undefined;
    const r = await rig({
      catalog: { fn: (name) => Promise.resolve(name === lend.name ? lend : name === secret.name ? secret : undefined) },
      access: { scope: (actor) => Promise.resolve({ ...openScope(actor), seesFn: (f) => f.name !== secret.name }) },
      execution: {
        limits: { resolve: () => Promise.resolve({ priority: 'interactive', priorityFrom: { default: 'hub' }, turn: { cost: 1, time: 60_000 }, budgets: [] }) },
        runs: {
          start: (input) => {
            started.push({ ...input });
            return Promise.resolve({ run: RUN, settled: new Promise<RunSettled>((resolve) => { settle = resolve; }) });
          },
        },
      },
    });
    const web = await webRig(r);
    const tokens = await web.admin();
    const as = web.as(tokens);
    const me = tokens.user.id;

    const { run, turn } = await web.client.call('startRun', { fn: lend.name, args: { book: 'Dune' } }, as);
    expect(run).toBe(RUN);
    expect(started).toEqual([expect.objectContaining({ fn: lend.name, args: { book: 'Dune' }, turn, actor: me, caller: me, background: false })]);
    expect(started[0]).not.toHaveProperty('session');
    // no chat: the turn has none, and none was made
    expect(await r.store.table('turns').get(turn)).toMatchObject({ actor: me, status: 'running', root: RUN });
    expect(await r.store.table('turns').get(turn)).not.toHaveProperty('session');
    expect((await r.store.table('sessions').find({ where: {}, limit: 100 })).items).toEqual([]);

    // the turn ends with its run
    settle({ status: 'done', result: 'lent' } satisfies RunSettled);
    await new Promise((wake) => { setTimeout(wake, 10); });
    expect(await r.store.table('turns').get(turn)).toMatchObject({ status: 'done' });

    // a fn the person may not see is refused before a turn is opened
    const turns = (await r.store.table('turns').find({ where: {}, limit: 100 })).items.length;
    await expect(web.client.call('startRun', { fn: secret.name, args: {} }, as)).rejects.toMatchObject({ status: 404 });
    expect((await r.store.table('turns').find({ where: {}, limit: 100 })).items.length).toBe(turns);
  });
});
