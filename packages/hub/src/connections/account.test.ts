/**
 * A provider-flow system's account choices: asked from the system with the fresh token right after the sign-in, and
 * again when the page opens with none (the system was away when the person connected).
 */
import { ActorId, SystemName, type ConnectDecl, type SystemRecord } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AesSecretVault, SecretBox } from '../api/secrets.ts';
import { TEST_KEYS, testManifest } from '../api/testing/rig.ts';
import { linkServer, TestSystem } from '../execution/testing.ts';
import { memoryLog, RecordingBus, testStore } from '../testing.ts';
import { connectionsEnv } from './env.ts';
import { ProviderSignIns } from './providers.ts';
import { seal } from './seal.ts';
import { StoreConnectionService } from './service.ts';

const SERVICE = 'https://relay.test/api/connect';
const ADA = ActorId.parse('act_ada');
const CAL = SystemName.parse('cal');
const DECL: ConnectDecl = {
  title: 'Calendar', description: 'Yours.', how: { flow: 'provider', provider: 'google', scopes: ['https://www.googleapis.com/auth/calendar.events'] }, settings: { name: 'object', props: {} }, fns: {},
};

/** fnloom.com with Google listed, sealing a token for every claim. */
const relay: typeof fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.endsWith('/providers')) return Response.json({ providers: { google: { scopes: ['openid', 'email', 'https://www.googleapis.com/auth/calendar.events'] } } });
  if (url.endsWith('/claim')) {
    const body = z.object({ key: z.string() }).parse(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));
    return Response.json({ sealed: seal(JSON.stringify({ provider: 'google', accessToken: 'cal-at', expiresIn: 3600 }), body.key, 'google') });
  }
  return new Response('no', { status: 404 });
};

async function world() {
  const store = await testStore();
  const row: SystemRecord = { name: CAL, description: '', status: 'connected', enabled: { functions: true, renderers: true }, version: '1', manifestHash: 'h', actor: ADA };
  await store.table('systems').insert(row);
  const hub = linkServer();
  const system = new TestSystem('cal', hub);
  const online = { at: true };
  const secrets = new AesSecretVault({ store, box: new SecretBox(TEST_KEYS.secretKey), clock: () => 1_000 });
  const service = new StoreConnectionService({
    store, secrets, bus: new RecordingBus(), log: memoryLog().log, clock: () => 1_000, settings: connectionsEnv.parse(), hubUrl: 'http://127.0.0.1:4310',
    catalog: { manifest: (name) => Promise.resolve(name === CAL ? testManifest(CAL, { connect: DECL }) : undefined), check: () => Promise.resolve([]), fn: () => Promise.resolve(undefined) },
    link: { connection: (name) => (name === CAL && online.at ? system.connection(hub) : undefined) },
    signIns: new ProviderSignIns({ service: SERVICE, clients: {} }, { fetch: relay, clock: () => 1_000 }),
  });
  /** Sign Ada in through fnloom.com, all the way through the callback. */
  const signIn = async (): Promise<void> => {
    const started = await service.connect(ADA, CAL);
    if (!('url' in started)) throw new Error('expected a URL');
    const state = new URL(started.url).searchParams.get('state') ?? '';
    const answer = await service.callback({ state, handle: 'h', provider: 'google' }, { [started.binding.cookie]: started.binding.value });
    if (answer.problem !== undefined) throw new Error(answer.problem);
  };
  return { service, system, online, signIn };
}

describe('a provider-flow system\'s account', () => {
  it('fills the settings pickers from the system right after the sign-in, with the fresh token', async () => {
    const w = await world();
    const asked: string[] = [];
    w.system.behaviour.connectAccount = (input) => { asked.push(input.token.token); return { label: 'ignored', choices: { calendars: [{ value: 'primary', label: 'Ada' }, { value: 'work', label: 'Work' }] } }; };
    await w.signIn();
    expect(asked).toEqual(['cal-at']);
    const [page] = await w.service.pages(ADA);
    expect(page?.connections[0]?.account).toMatchObject({ label: 'Google', detail: 'Signed in through fnloom.com', choices: { calendars: [{ value: 'primary' }, { value: 'work' }] } });
  });

  it('asks again when the page opens if the system was away at the sign-in', async () => {
    const w = await world();
    w.online.at = false;
    await w.signIn();
    w.online.at = true;
    const [page] = await w.service.pages(ADA);
    expect(page?.connections[0]?.account?.choices).toEqual({ calendars: [{ value: 'primary', label: 'Ada' }] });
  });
});
