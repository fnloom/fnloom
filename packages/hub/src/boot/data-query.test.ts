/**
 * The hub data query end to end on a hub started the real way (`startHub` with every real module, `hubModules`) on a
 * SQLite database file, as an installed hub runs: a scripted chat model asks `hub/records_get_query` in words, the
 * authoring agent (the same scripted model) finds the type, drafts a grouped query, sees its preview and saves it;
 * the chat then runs the saved query with `hub/records_run_query` and drills into one group with
 * `hub/records_drill_down`.
 *
 * The data query's own tests run on the bare store; the real hub's store is the vault's guarded one, which once left
 * the driver's `dataQuery` out, so every real hub said "This hub's store can't run hub data queries yet."
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActorId, QualifiedName, ResultTable, mintId, type Manifest, type SessionId, type TurnId } from '@fnloom/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordingPush, testSettings } from '../api/testing/rig.ts';
import { manifestFor, shop } from '../catalog/fixtures.ts';
import { tableServiceOf } from '../tables/fns.ts';
import { memoryLog } from '../testing.ts';
import { SCRIPTED_AS, ScriptedProvider, TEST_MODEL, calls, says, type ScriptedReply } from '../execution/testing.ts';
import type { RunningHub } from './index.ts';
import { hubModules } from './modules.ts';
import { startHub } from './start.ts';

const dir = mkdtempSync(join(tmpdir(), 'fnloom-data-query-'));
let running: RunningHub;
const provider = new ScriptedProvider();
const ADA = ActorId.parse(mintId('actor'));
const TASK = QualifiedName.parse('shop/Task');

beforeAll(async () => {
  const base = testSettings();
  running = await startHub({
    port: 0, log: memoryLog().log, pushSender: recordingPush(), signals: false,
    keyMaker: { secret: () => 'k'.repeat(48), vapid: () => ({ publicKey: 'pub', privateKey: 'priv' }) },
    settings: {
      ...base,
      // a database file, as an installed hub has
      hubEnv: { ...base.hubEnv, FNLOOM_DATA: dir, FNLOOM_DB_FILE: join(dir, 'hub.db'), FNLOOM_KEYS_FILE: join(dir, 'keys.json'), FNLOOM_FILES_DIR: join(dir, 'files'), FNLOOM_SYSTEMS_DIR: join(dir, 'systems') },
      logEnv: { ...base.logEnv, FNLOOM_LOG_FILES: false },
    },
    modules: hubModules({ llm: () => ({ providers: { [SCRIPTED_AS]: provider }, models: [TEST_MODEL] }) }),
  });
  await running.services.store.table('actors').insert({ id: ADA, kind: 'user', name: 'Ada', about: '', email: 'ada@example.com', role: 'admin', createdAt: 1, disabled: false });
  const shopManifest = await manifestFor(shop);
  const manifest: Manifest = {
    ...shopManifest,
    types: [...shopManifest.types, {
      name: 'Task', description: 'A task someone keeps on a list.', display: { label: 'Task', title: 'title' }, methods: [],
      def: { name: 'obj', props: { title: { type: { name: 'text' } }, list: { type: { name: 'text' } }, done: { type: { name: 'bool' } } } },
      records: { shape: 'table', owner: 'shared', search: { text: ['title'], embed: false } },
    }],
  };
  expect((await running.services.catalog.importManifest(manifest)).refused).toEqual([]);
  const asker = { actor: ADA, access: await running.services.access.scope(ADA) };
  for (const [title, list, done] of [['Pay rent', 'Home', false], ['Fix the tap', 'Home', true], ['Mow the lawn', 'Home', false], ['File the report', 'Work', false]] as const) {
    await running.services.data.save({ type: TASK, value: { title, list, done } }, asker);
  }
});

afterAll(async () => {
  await running.stop();
  rmSync(dir, { recursive: true, force: true });
});

/**
 * Send a message and run its turn to the end with the model's scripted `replies` (the chat's and the authoring agent's,
 * in the order the model is asked), approving whatever it waits on. Gives the turn and what the chat model was sent
 * back for each of its tool calls.
 */
async function chat(text: string, replies: ScriptedReply[], session?: SessionId): Promise<{ session: SessionId; turn: TurnId; results: string[] }> {
  const { chat: service, store, execution } = running.services;
  const id = session ?? (await service.sessions.create({ owner: ADA })).id;
  provider.script(...replies);
  const sent = await service.turns.send({ session: id, author: ADA, parts: [{ type: 'text', text }], client: { timeZone: 'UTC', locale: 'en', now: 0 } });
  for (let i = 0; i < 1_000; i += 1) {
    if ((await store.table('turns').get(sent.turn))?.status !== 'running') { break; }
    const pending = (await store.table('approvals').find({ where: { status: 'pending' }, limit: 1 })).items[0];
    if (pending !== undefined) {
      await execution.policies.answer(pending.id, { by: ADA, approve: true, remember: 'once' });
      continue;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect((await store.table('turns').get(sent.turn))?.status).toBe('done');
  // every scripted reply was asked for
  expect(provider.replies).toEqual([]);
  const last = provider.requests.at(-1);
  const results = (last?.messages ?? []).filter((message) => message.role === 'tool').map((message) => (typeof message.content === 'string' ? message.content : JSON.stringify(message.content)));
  return { session: id, turn: sent.turn, results };
}

/** The runs of a turn, oldest first, as fn and status. */
async function runsOf(turn: TurnId): Promise<Array<{ fn: string; status: string }>> {
  const runs = (await running.services.store.table('runs').find({ where: { turn }, limit: 50 })).items;
  return runs.filter((run) => run.fn !== 'hub/chat').sort((a, b) => a.createdAt - b.createdAt).map((run) => ({ fn: run.fn, status: run.status }));
}

const ref = (field: string) => ({ kind: 'field-ref', source: 'shop.Task', field });

/** The grouped read the authoring agent drafts: open tasks per list, most first. */
const PER_LIST = {
  name: 'open_tasks_per_list', title: 'Open tasks per list', description: 'How many shop.Task records with done false each list has, most first.', sorters: ['tasks'],
  query: {
    kind: 'select',
    fields: [{ expr: ref('list'), as: 'list' }, { expr: { kind: 'aggregate', function: 'count', args: {} }, as: 'tasks' }],
    from: { kind: 'type', type: 'shop.Task' },
    where: [{ kind: 'comparison', op: '=', left: ref('done'), right: { kind: 'param', name: 'done' } }],
    groupBy: [ref('list')],
    order: [{ expr: { kind: 'output', name: 'tasks' }, dir: 'desc' }],
  },
  args: { done: false },
};

describe('the hub data query on a real hub', () => {
  it('runs on the hub\'s store: the guarded store passes the driver\'s data query through', () => {
    expect(running.services.store.dataQuery?.dialect).toBe('sqlite');
    expect(running.services.data.query?.available).toBe(true);
  });

  it('writes a query from words, runs it saved, and drills into one of its groups', async () => {
    const asked = await chat('How many open tasks does each list have?', [
      calls([['hub__fns_load', { fns: ['hub/records_get_query'] }]]),
      calls([['hub__records_get_query', { detailedDescription: 'shop.Task records whose done is false, grouped by list, with the count per list as tasks, most first; done is a param, false this time.', source: 'hub' }]]),
      // the authoring agent: find, inspect, draft (checked, with a preview), save
      calls([['find_queries', { text: 'open tasks per list' }]]),
      calls([['load_types', { types: ['shop.Task'] }]]),
      calls([['draft', { draft: PER_LIST }]]),
      calls([['save', {}]]),
      says('Saved open_tasks_per_list.'),
      says('Home has 2 open tasks, Work 1.'),
    ]);
    expect(await runsOf(asked.turn)).toEqual([{ fn: 'hub/fns_load', status: 'done' }, { fn: 'hub/records_get_query', status: 'done' }]);
    const answer = asked.results[1] ?? '';
    expect(answer).not.toContain('can\'t run hub data queries');
    // saved as hub/data.open_tasks_per_list, named to the model as it calls it
    const fn = 'hub__data__open_tasks_per_list';
    expect(answer).toContain(`"name":"${fn}"`);
    expect(answer).toContain('"how":"created"');
    expect((await running.services.catalog.fn(QualifiedName.parse('hub/data.open_tasks_per_list')))?.decl.kind).toBe('hub/records_query');
    expect(answer).toContain('Home');
    expect(answer).toContain('Work');

    // the chat runs it again, saved, by the name it was given
    const ran = await chat('How many open tasks per list now?', [
      calls([['hub__fns_load', { fns: ['hub/records_run_query'] }]]),
      calls([['hub__records_run_query', { fn, args: { done: false } }]]),
      says('Home 2, Work 1.'),
    ]);
    expect(await runsOf(ran.turn)).toEqual([{ fn: 'hub/fns_load', status: 'done' }, { fn: 'hub/records_run_query', status: 'done' }]);
    expect(ran.results[1]).toContain('"sample":[{"list":"Home","tasks":2},{"list":"Work","tasks":1}]');

    // the app, as the person: the saved query's table says how its groups drill, and a click on Home's bar reads the
    // rows behind it (`hub/records_drill_down` is the app's, never the model's), both quiet reads as the web's readFn
    const tables = tableServiceOf(running.services);
    const ada = { kind: 'user' as const, id: ADA, name: 'Ada', email: 'ada@example.com', role: 'admin' as const };
    const table = ResultTable.parse(await tables.readAs({ fn: QualifiedName.parse('hub/data.open_tasks_per_list'), args: { done: false } }, ada));
    expect(table.rows).toEqual([['Home', 2], ['Work', 1]]);
    const drill = table.drill;
    expect(drill?.fn).toBe('hub/records_drill_down');
    if (drill === undefined) { return; }
    const home = Object.fromEntries(drill.keys.map((key) => [key, table.rows[0]?.[table.columns.findIndex((column) => column.name === key)] ?? null]));
    const behind = ResultTable.parse(await tables.readAs({ fn: drill.fn, args: { ...drill.args, group: home } }, ada));
    const titles = behind.rows.map((row) => row[behind.columns.findIndex((column) => column.name === 'title')]).sort();
    expect(titles).toEqual(['Mow the lawn', 'Pay rent']);
  });
});
