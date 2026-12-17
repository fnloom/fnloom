/**
 * Edited approvals end to end: a hub started the real way (`startHub`, every real module, a SQLite file), a system
 * paired over a real WebSocket link whose fn always asks with a preview, and the admin answering over the web API. The
 * card is served with what it may offer to edit; edited args that don't fit are refused (422) and the card stays; edited
 * args that fit run, with a fresh preview from the system, the args as first sent kept on the run, and the system given
 * the edited args. A preview the edit makes irreversible brings the card back pending.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { client } from '@ayepi/core';
import { fn, g, system } from '@fnloom/sdk';
import { LinkHost, serve, type RunningSystem } from '@fnloom/sdk/server';
import { hubWebSpec, QualifiedName, SystemName, type Approval, type HubWebSpec, type RunId } from '@fnloom/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SETUP_FILE } from '../api/auth.ts';
import { recordingPush, testSettings } from '../api/testing/rig.ts';
import { memoryLog } from '../testing.ts';
import type { RunningHub } from './index.ts';
import { hubModules } from './modules.ts';
import { startHub } from './start.ts';

const notes = system('notes', { description: 'Notes for the edited-approvals test.' }).with({
  fns: {
    write: fn({
      description: 'Write a note.', args: g.obj({ title: g.text({ minLength: 1 }), text: g.text() }), returns: g.obj({ wrote: g.text() }),
      approval: { preview: true }, examples: [{ args: { title: 'a', text: 'b' } }],
    }),
  },
});
const NOTES = SystemName.parse('notes');

const dir = mkdtempSync(join(tmpdir(), 'fnloom-approval-edits-'));
let running: RunningHub;
let served: RunningSystem<'notes'> | undefined;
let headers: { authorization: string };
/** The args the system was asked to preview and to run, in order. */
const previewed: unknown[] = [];
const ran: unknown[] = [];

async function until(check: () => Promise<boolean> | boolean, what: string, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) { return; }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A matcher, typed as the value it stands for is not. */
const containing = (text: string): unknown => expect.stringContaining(text);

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
  const { token } = await running.services.link.pairing.createToken({ name: NOTES, expiresIn: 60_000, by: tokens.user.id });
  served = await serve(notes, {
    fns: {
      write: {
        async run(args, ctx) { ran.push(args); return ctx.done({ wrote: `${args.title}: ${args.text}` }); },
        async preview(args) {
          previewed.push(args);
          return { preview: { title: `Write “${args.title}”`, parts: [{ type: 'text', text: args.text }], irreversible: args.text === 'erase everything' } };
        },
      },
    },
  }, { hub: `${running.url.replace(/^http/, 'ws')}/link`, state: join(dir, 'notes-state'), version: '1.0.0', pairingToken: token },
  new LinkHost({ process: { restart: () => new Promise<never>(() => undefined), exit: () => new Promise<never>(() => undefined) } }));
  await until(async () => (await running.services.catalog.fn(QualifiedName.parse('notes/write')))?.available === true, 'notes/write to be available');
}, 120_000);

afterAll(async () => {
  await served?.stop();
  await running.stop();
  rmSync(dir, { recursive: true, force: true });
});

/** Run notes/write by hand (it always asks) and wait for its card. */
async function waiting(args: { title: string; text: string }): Promise<{ run: RunId; approval: Approval }> {
  const { run } = await api().call('startRun', { fn: QualifiedName.parse('notes/write'), args }, { headers });
  let found: Approval | undefined;
  await until(async () => {
    found = (await api().call('approvals', { runs: [run] }, { headers })).find((a) => a.status === 'pending');
    return found !== undefined;
  }, 'the card');
  if (found === undefined) { throw new Error('no card'); }
  return { run, approval: found };
}
const listApprovals = (runs: RunId[]) => api().call('approvals', { runs }, { headers });

describe('editing a call on its approval card, over the web API', () => {
  it('serves the card with its args type, refuses args that do not fit, and runs the edited call with a fresh preview', async () => {
    const { run, approval } = await waiting({ title: 'Groceries', text: 'milk' });
    expect(approval.edit?.args).toMatchObject({ name: 'obj' });
    expect(approval.preview?.title).toBe('Write “Groceries”');
    await expect(api().call('approve', { approval: approval.id, approve: true, remember: 'once', args: { title: '', text: 'milk' } }, { headers }))
      .rejects.toMatchObject({ status: 422 });
    expect((await listApprovals([run]))[0]?.status).toBe('pending');

    const answered = await api().call('approve', { approval: approval.id, approve: true, remember: 'always', args: { title: 'Groceries', text: 'milk and eggs' } }, { headers });
    expect(answered).toMatchObject({ status: 'approved', preview: { title: 'Write “Groceries”', parts: [{ type: 'text', text: 'milk and eggs' }] }, edited: { before: { title: 'Groceries', text: 'milk' } } });
    expect(answered.decisions.at(-1)?.remember).toBe('once');
    await until(async () => (await api().call('run', { run }, { headers })).status === 'done', 'the run to finish');
    const record = await api().call('run', { run }, { headers });
    expect(record).toMatchObject({ args: { title: 'Groceries', text: 'milk and eggs' }, edited: { approval: approval.id, before: { title: 'Groceries', text: 'milk' } }, outcome: { result: { wrote: 'Groceries: milk and eggs' } } });
    expect(ran).toEqual([{ title: 'Groceries', text: 'milk and eggs' }]);
    expect(previewed).toEqual([{ title: 'Groceries', text: 'milk' }, { title: 'Groceries', text: 'milk and eggs' }]);
    // "always" was not kept: an edited answer is for this run only
    expect(await running.services.store.table('policies').count({})).toBe(0);
  });

  it('brings the card back pending when the edit makes the call irreversible', async () => {
    const { run, approval } = await waiting({ title: 'Old', text: 'keep' });
    const again = await api().call('approve', { approval: approval.id, approve: true, remember: 'once', args: { title: 'Old', text: 'erase everything' } }, { headers });
    expect(again).toMatchObject({ status: 'pending', preview: { irreversible: true }, edited: { asked: containing("can't be undone") } });
    expect((await api().call('run', { run }, { headers })).status).toBe('awaiting-approval');
    await api().call('approve', { approval: approval.id, approve: false, remember: 'once', reason: 'not that' }, { headers });
    await until(async () => (await api().call('run', { run }, { headers })).status === 'cancelled', 'the run to be declined');
  });
});
