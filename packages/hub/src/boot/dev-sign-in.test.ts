/**
 * Dev sign-in links in the whole hub: `/dev-sign-in` is there only with FNLOOM_DEV_LOGIN_LINKS on a hub that doesn't
 * look like a real install (a server here: the log says it stayed off), and there a link signs the admin in.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { devLoginKey, makeDevSignInToken } from '../api/dev-sign-in.ts';
import { fakeModules, recordingPush, testSettings } from '../api/testing/rig.ts';
import { memoryLog } from '../testing.ts';
import type { HubSettings } from './env.ts';
import { startHub } from './start.ts';

function settingsFor(data: string, devLinks: boolean, runsOn: 'computer' | 'server'): HubSettings {
  const base = testSettings();
  const web = join(data, 'web');
  mkdirSync(web, { recursive: true });
  writeFileSync(join(web, 'index.html'), '<!doctype html><title>harness</title>');
  return {
    ...base,
    hubEnv: { ...base.hubEnv, FNLOOM_DATA: data, FNLOOM_RUNS_ON: runsOn, FNLOOM_HOST: '127.0.0.1', FNLOOM_KEYS_FILE: join(data, 'keys.json'), FNLOOM_FILES_DIR: join(data, 'files'), FNLOOM_LOG_DIR: join(data, 'logs') },
    httpEnv: { ...base.httpEnv, FNLOOM_WEB_DIST: web },
    logEnv: { ...base.logEnv, FNLOOM_LOG_FILES: false },
    authEnv: { ...base.authEnv, FNLOOM_ADMIN_EMAIL: 'admin@example.com', FNLOOM_ADMIN_PASSWORD: 'correct horse battery', FNLOOM_DEV_LOGIN_LINKS: devLinks, NODE_ENV: undefined },
  };
}

/** Start a hub, POST a link for its admin to `/dev-sign-in`, stop it: the answer's status and the log. */
async function tryLink(devLinks: boolean, runsOn: 'computer' | 'server' = 'computer') {
  const data = mkdtempSync(join(tmpdir(), 'fnloom-devlink-hub-'));
  const logged = memoryLog();
  const hub = await startHub({
    settings: settingsFor(data, devLinks, runsOn), port: 0, log: logged.log, pushSender: recordingPush(),
    keyMaker: { secret: () => `secret-${Math.random().toString(36).padEnd(40, '0')}`, vapid: () => ({ publicKey: 'pub', privateKey: 'priv' }) },
    modules: fakeModules({
      catalog: { manifest: () => Promise.resolve(undefined) },
      link: { connections: { stopAll: () => Promise.resolve() }, supervisor: { startAll: () => Promise.resolve(), stopAll: () => Promise.resolve() } },
    }),
  });
  try {
    const { token } = makeDevSignInToken(devLoginKey(data), { email: 'admin@example.com' });
    const response = await fetch(`${hub.url}/dev-sign-in`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }) });
    return { status: response.status, body: await response.text(), records: logged.records };
  } finally {
    await hub.stop();
    rmSync(data, { recursive: true, force: true });
  }
}

describe('dev sign-in links in the hub', () => {
  it('are not there when off (404)', async () => {
    expect((await tryLink(false)).status).toBe(404);
  });

  it('stay off on a hub that runs on a server, saying so in the log', async () => {
    const { status, records } = await tryLink(true, 'server');
    expect(status).toBe(404);
    expect(records.find((record) => record.msg === 'auth.dev-sign-in.refused')?.level).toBe('error');
  });

  it('sign the admin in when on', async () => {
    const { status, body, records } = await tryLink(true);
    expect(status).toBe(200);
    expect(JSON.parse(body)).toMatchObject({ tokens: { user: { email: 'admin@example.com' } } });
    expect(records.some((record) => record.msg === 'auth.dev-sign-in.on')).toBe(true);
  });
});
