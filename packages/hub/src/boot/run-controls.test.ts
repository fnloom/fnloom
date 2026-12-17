/**
 * A run's own Stop end to end: a hub started the real way (`startHub`, every real module, a SQLite file), two systems
 * paired over real WebSocket links, and the admin over the web API. `jobs/batch` calls `steps/step`, and both wait until
 * they are stopped. The run's controls say Stop also stops its call; Stop from them (`controlRun`) ends the run and its
 * call, marks who stopped it, and the controls then offer nothing more.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { client } from '@ayepi/core';
import { fn, g, system } from '@fnloom/sdk';
import { LinkHost, serve, type RunningSystem } from '@fnloom/sdk/server';
import { hubWebSpec, QualifiedName, SystemName, type HubWebSpec, type RunId } from '@fnloom/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SETUP_FILE } from '../api/auth.ts';
import { recordingPush, testSettings } from '../api/testing/rig.ts';
import { memoryLog } from '../testing.ts';
import type { RunningHub } from './index.ts';
import { hubModules } from './modules.ts';
import { startHub } from './start.ts';

const steps = system('steps', { description: 'Slow steps for the run controls test.' }).with({
  fns: { step: fn({ description: 'Take a slow step.', args: g.obj({ n: g.num() }), returns: g.text(), tags: ['read'], examples: [{ args: { n: 1 } }] }) },
});
const jobs = system('jobs', { description: 'Slow jobs for the run controls test.' }).with({
  fns: { batch: fn({ description: 'Run a slow batch of steps.', args: g.obj({ size: g.num() }), returns: g.text(), tags: ['read'], deps: { step: steps.fns.step }, examples: [{ args: { size: 1 } }] }) },
});

const dir = mkdtempSync(join(tmpdir(), 'fnloom-run-controls-'));
let running: RunningHub;
const served: Array<RunningSystem<'steps'> | RunningSystem<'jobs'>> = [];
let headers: { authorization: string };
let me: string;
/** How each fn ended on its system: stopped through its signal. */
const ended: string[] = [];

async function until(check: () => Promise<boolean> | boolean, what: string, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) { return; }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Until the signal aborts: a slow fn that stops when it is told to. */
function stopped(signal: AbortSignal, name: string): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => { ended.push(name); reject(new Error(`${name} stopped`)); }, { once: true });
  });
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
  const host = () => new LinkHost({ process: { restart: () => new Promise<never>(() => undefined), exit: () => new Promise<never>(() => undefined) } });
  const stepsToken = await running.services.link.pairing.createToken({ name: SystemName.parse('steps'), expiresIn: 60_000, by: tokens.user.id });
  served.push(await serve(steps, { fns: { step: { run: (_args, ctx) => stopped(ctx.signal, 'step') } } }, { hub: link, state: join(dir, 'steps-state'), version: '1.0.0', pairingToken: stepsToken.token }, host()));
  const jobsToken = await running.services.link.pairing.createToken({ name: SystemName.parse('jobs'), expiresIn: 60_000, by: tokens.user.id });
  served.push(await serve(jobs, {
    fns: {
      batch: {
        async run(args, ctx) {
          // its step goes on until it is stopped; the batch waits on it, and on its own signal
          const step = ctx.fns.step({ n: args.size });
          await Promise.race([step, stopped(ctx.signal, 'batch')]);
          return ctx.done('finished');
        },
      },
    },
  }, { hub: link, state: join(dir, 'jobs-state'), version: '1.0.0', pairingToken: jobsToken.token }, host()));
  await until(async () => (await running.services.catalog.fn(QualifiedName.parse('jobs/batch')))?.available === true && (await running.services.catalog.fn(QualifiedName.parse('steps/step')))?.available === true, 'both fns to be available');
}, 120_000);

afterAll(async () => {
  for (const one of served) { await one.stop(); }
  await running.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe('stopping a run from its own controls, over the web API', () => {
  it('stops the run and the call it made, says so first, and marks who stopped it', async () => {
    const { run } = await api().call('startRun', { fn: QualifiedName.parse('jobs/batch'), args: { size: 3 } }, { headers });
    let child: RunId | undefined;
    await until(async () => {
      const under = await running.services.execution.runs.activeUnder(run);
      child = under.find((one) => one.fn === 'steps/step' && one.status === 'running')?.id;
      return child !== undefined && (await api().call('run', { run }, { headers })).status === 'running';
    }, 'the batch and its step to be running');
    if (child === undefined) { throw new Error('no step'); }

    const before = await api().call('runControls', { run }, { headers });
    expect(before).toMatchObject({ may: true, cancel: true, pause: false, resume: false, children: { runs: 1, subagents: 0 } });

    const answer = await api().call('controlRun', { run, action: 'cancel' }, { headers });
    expect(answer).toMatchObject({ accepted: true });
    const step = child;
    await until(async () => (await api().call('run', { run }, { headers })).status === 'cancelled' && (await api().call('run', { run: step }, { headers })).status === 'cancelled', 'the batch and its step to stop');
    expect((await api().call('run', { run }, { headers })).stopped).toMatchObject({ by: me, action: 'cancel' });
    expect((await api().call('run', { run: step }, { headers })).stopped).toBeUndefined();
    expect(await api().call('runControls', { run }, { headers })).toMatchObject({ may: true, cancel: false, pause: false, resume: false, status: 'cancelled', stopped: { by: me, action: 'cancel' } });
    await until(() => ended.includes('batch') && ended.includes('step'), 'both fns to hear they were stopped');
  });
});
