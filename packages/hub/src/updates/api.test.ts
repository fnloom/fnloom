/**
 * Settings › Updates over the web API: every call reaches the update service with what the admin sent (and who they
 * are), then answers the page as it is now; anyone signed in may ask the status and the release notes. Without an
 * update service on the hub, the calls answer that updates aren't available.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { client as apiClient, server, spec } from '@ayepi/core';
import { createPluginHost } from '@ayepi/plugin';
import { hubWebSpec, mintId, type HubWebSpec } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { rig, TEST_KEYS } from '../api/testing/rig.ts';
import { webPlugins } from '../api/web/index.ts';
import { memoryLog } from '../testing.ts';
import { UpdateService } from './service.ts';

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of closers.splice(0)) await close(); });

/** The web API with an update service whose changing calls are recorded (its page is a real, idle service's). */
async function signedIn(withUpdates = true) {
  const r = await rig();
  const real = new UpdateService({
    store: r.store, log: memoryLog().log, clock: () => r.now, data: mkdtempSync(join(tmpdir(), 'fnloom-updates-api-')), version: '1.0.0', boot: 'boot_api',
    intake: { hold: () => undefined, resume: () => undefined, held: () => false },
    settings: { baseUrl: 'file:///nowhere', keysFile: '', checkEvery: 60_000, drainSoft: 1_000, holdFor: 5_000, controlPath: '', launcher: '' },
    notify: () => Promise.resolve(), checkType: () => Promise.resolve([]), cancelRun: () => Promise.resolve(), backup: undefined, keys: [],
    facts: () => Promise.reject(new Error('unused')),
  });
  await real.start();
  closers.push(() => real.stop());
  const calls: unknown[][] = [];
  const record = (name: string) => (...args: unknown[]): Promise<void> => { calls.push([name, ...args]); return Promise.resolve(); };
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the API reads only these calls of the service
  const fake = {
    view: () => real.view(), status: (admin: boolean) => real.status(admin), notes: (query: Parameters<UpdateService['notes']>[0]) => real.notes(query),
    check: record('check'), setSettings: async (change: Parameters<UpdateService['setSettings']>[0]) => { calls.push(['setSettings', change]); await real.setSettings(change); },
    checkCompatibility: record('checkCompatibility'), install: record('install'), answer: record('answer'), stopWork: record('stopWork'), moveWork: record('moveWork'),
    finishDrain: record('finishDrain'), actionDone: record('actionDone'), rollback: record('rollback'), restore: record('restore'),
  } as unknown as UpdateService;
  const app = server(spec({ endpoints: {} }), []);
  const host = createPluginHost(app);
  for (const plugin of webPlugins(r.hub, { secret: TEST_KEYS.jwtSecret, sockets: app.ws, ...(withUpdates ? { updates: () => fake } : {}) })) await host.install(plugin);
  const client = apiClient<HubWebSpec>({ baseUrl: 'http://hub', manifest: hubWebSpec, validate: hubWebSpec, fetchImpl: (req) => app.fetch(req) });
  const tokens = await client.call('createAdmin', { email: 'admin@example.com', name: 'Admin', password: 'correct horse battery', setup: await r.hub.api.auth.openSetup() ?? 'none' });
  const admin = (await r.store.table('actors').find({ limit: 10 })).items.find((actor) => actor.kind === 'user')?.id;
  return { client, as: { headers: { authorization: `Bearer ${tokens.access}` } }, calls, admin };
}

describe('updates over the web API', () => {
  it('hands each admin call to the update service, with who asked, and answers the page', async () => {
    const { client, as, calls, admin } = await signedIn();
    const run = mintId('run');
    expect((await client.call('updates', {}, as)).version).toBe('1.0.0');
    await client.call('checkUpdates', {}, as);
    const changed = await client.call('setUpdateSettings', { channel: 'beta' }, as);
    expect(changed.settings.channel).toBe('beta');
    await client.call('checkCompatibility', {}, as);
    await client.call('installUpdate', { version: '1.1.0', allowData: true, dryRun: false }, as);
    await client.call('answerUpdateAsk', { ask: 'ask_1', answer: 'install' }, as);
    await client.call('stopUpdateWork', { run }, as);
    await client.call('moveUpdateWork', { run }, as);
    await client.call('finishUpdateDrain', {}, as);
    await client.call('updateActionDone', { id: '1.1.0:export', skip: true }, as);
    await client.call('rollbackUpdate', {}, as);
    await client.call('restoreUpdateBackup', {}, as);
    expect(calls).toEqual([
      ['check', true], ['setSettings', expect.objectContaining({ channel: 'beta' })], ['checkCompatibility'],
      ['install', { version: '1.1.0', allowData: true, dryRun: false }, admin], ['answer', 'ask_1', 'install', admin],
      ['stopWork', run, admin], ['moveWork', run], ['finishDrain', admin], ['actionDone', '1.1.0:export', true, admin], ['rollback', admin], ['restore', admin],
    ]);
  });

  it('answers the status and release notes to anyone signed in', async () => {
    const { client, as } = await signedIn();
    expect(await client.call('updateStatus', {}, as)).toMatchObject({ version: '1.0.0', automatic: false, actions: [] });
    expect(await client.call('updateNotes', {}, as)).toEqual({ notes: [] });
  });

  it('says updates aren’t available on a hub without them', async () => {
    const { client, as } = await signedIn(false);
    await expect(client.call('updates', {}, as)).rejects.toMatchObject({ status: 503, code: 'NO_UPDATES' });
  });
});
