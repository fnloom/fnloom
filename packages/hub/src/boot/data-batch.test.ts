/**
 * `ctx.data`'s batches end to end: a hub started the real way (`startHub`, every real module, a SQLite file) welcomes a
 * system over a real WebSocket link naming the `dataBatch` feature, and a run started over the web API saves, reads
 * and removes records of the system's person-owned type in one link call each, as the run's person. A save naming a
 * version its record moved past is refused on its own, with the single save's code, and the rest are kept.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { client } from '@ayepi/core';
import { fn, g, json, system, type } from '@fnloom/sdk';
import { LinkHost, serve, type RunningSystem } from '@fnloom/sdk/server';
import { DATA_BATCH_FEATURE, HUB_FEATURES, hubWebSpec, QualifiedName, SystemName, type HubWebSpec } from '@fnloom/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SETUP_FILE } from '../api/auth.ts';
import { recordingPush, testSettings } from '../api/testing/rig.ts';
import { memoryLog } from '../testing.ts';
import { StoreDataService } from '../data/service.ts';
import type { RunningHub } from './index.ts';
import { hubModules } from './modules.ts';
import { startHub } from './start.ts';

const Note = type({
  description: 'A note.',
  shape: g.obj({ title: g.text({ minLength: 1 }) }),
  display: { label: 'Note', title: 'title' },
  records: { shape: 'table', owner: 'person', search: { text: ['title'] } },
});

const notes = system('notes', { description: 'Notes in batches, for the data batch test.', grants: { hub: ['data'] } }).with({ types: { Note } }).with(() => ({
  fns: {
    copy: fn({ description: 'Save, read and remove notes in batches.', args: g.obj({ titles: g.list(g.text()) }), returns: json(), tags: ['write'], effects: { mode: 'delete' }, examples: [{ args: { titles: ['Tea'] } }] }),
  },
}));

const dir = mkdtempSync(join(tmpdir(), 'fnloom-data-batch-'));
let running: RunningHub;
let served: RunningSystem<'notes'> | undefined;
let headers: { authorization: string };
let me: string;
/** The batch reads the hub answered. */
const calls: string[] = [];

async function until(check: () => Promise<boolean> | boolean, what: string, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) { return; }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const api = () => client<HubWebSpec>({ baseUrl: `${running.url}/api`, manifest: hubWebSpec, validate: hubWebSpec });

beforeAll(async () => {
  const base = testSettings();
  running = await startHub({
    port: 0, log: memoryLog().log, pushSender: recordingPush(), signals: false,
    keyMaker: { secret: () => 'k'.repeat(48), vapid: () => ({ publicKey: 'pub', privateKey: 'priv' }) },
    settings: {
      ...base,
      hubEnv: { ...base.hubEnv, FNLOOM_DATA: dir, FNLOOM_DB_FILE: join(dir, 'hub.db'), FNLOOM_KEYS_FILE: join(dir, 'keys.json'), FNLOOM_FILES_DIR: join(dir, 'files'), FNLOOM_SYSTEMS_DIR: join(dir, 'systems') },
      logEnv: { ...base.logEnv, FNLOOM_LOG_FILES: false },
      authEnv: { ...base.authEnv, FNLOOM_ADMIN_EMAIL: undefined, FNLOOM_ADMIN_PASSWORD: undefined },
    },
    modules: hubModules({ llm: () => ({ providers: {}, models: [] }) }),
  });
  const tokens = await api().call('createAdmin', { email: 'ada@example.com', name: 'Ada', password: 'correct horse battery', setup: readFileSync(join(dir, SETUP_FILE), 'utf8') });
  headers = { authorization: `Bearer ${tokens.access}` };
  me = tokens.user.id;
  const link = `${running.url.replace(/^http/, 'ws')}/link`;
  const host = new LinkHost({ process: { restart: () => new Promise<never>(() => undefined), exit: () => new Promise<never>(() => undefined) } });
  const token = await running.services.link.pairing.createToken({ name: SystemName.parse('notes'), expiresIn: 60_000, by: tokens.user.id });
  served = await serve(notes, {
    fns: {
      copy: {
        async run(args, ctx) {
          const saved = await ctx.data.saveMany(notes.types.Note, args.titles.map((title) => ({ value: { title } })));
          const ids = saved.flatMap((outcome) => (outcome.ok ? [outcome.record.id] : []));
          const first = ids[0];
          const moved = first === undefined ? [] : await ctx.data.saveMany(notes.types.Note, [{ id: first, value: { title: 'Again' }, expect: 1 }, { id: first, value: { title: 'Late' }, expect: 1 }]);
          const found = await ctx.data.getMany(notes.types.Note, ids);
          const removed = await ctx.data.removeMany(notes.types.Note, ids.slice(0, 1));
          return ctx.done({
            owners: saved.map((outcome) => (outcome.ok ? outcome.record.owner ?? null : null)),
            moved: moved.map((outcome) => (outcome.ok ? outcome.record.version : outcome.refused.code)),
            found: [...found.values()].map((record) => record.value.title),
            removed: removed.length,
          });
        },
      },
    },
  }, { hub: link, state: join(dir, 'notes-state'), version: '1.0.0', pairingToken: token.token }, host);
  await until(async () => (await running.services.catalog.fn(QualifiedName.parse('notes/copy')))?.available === true, 'notes/copy to be available');
  // the batch read is only the batch endpoint's: count it on the data service the link answers from
  const data = running.services.data;
  if (!(data instanceof StoreDataService)) { throw new Error('the hub serves another data service'); }
  const getMany = data.getMany.bind(data);
  data.getMany = (query, asker) => { calls.push('recordsGet'); return getMany(query, asker); };
}, 120_000);

afterAll(async () => {
  await served?.stop();
  await running.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe('ctx.data batches against a real hub', () => {
  it('names the dataBatch feature in its welcome', () => {
    expect(HUB_FEATURES).toContain(DATA_BATCH_FEATURE);
  });

  it('saves, reads and removes as the run\'s person in one link call each, a moved-on save refused on its own', async () => {
    const { run } = await api().call('startRun', { fn: QualifiedName.parse('notes/copy'), args: { titles: ['Tea', 'Cake', 'Bread'] } }, { headers });
    await until(async () => (await api().call('run', { run }, { headers })).status === 'done', 'the run to finish');
    const outcome = (await api().call('run', { run }, { headers })).outcome;
    const result = outcome?.status === 'done' ? outcome.result : outcome;
    expect(result).toEqual({ owners: [me, me, me], moved: [2, 'RECORD_MOVED_ON'], found: ['Again', 'Cake', 'Bread'], removed: 1 });
    const left = await running.services.store.table('records').find({ where: { type: QualifiedName.parse('notes/Note') }, limit: 10 });
    expect(left.items.map((record) => record.title).sort()).toEqual(['Bread', 'Cake']);
    expect(calls).toEqual(['recordsGet']);
  });
});
