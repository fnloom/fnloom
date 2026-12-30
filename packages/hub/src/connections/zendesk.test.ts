/**
 * Zendesk as a sign-in provider: always at the company's own Zendesk address (an own app needs it, so does a pasted
 * token), never through fnloom Connect, its OAuth at `/oauth/authorizations/new` and `/oauth/tokens` with PKCE, the
 * account read from `/api/v2/users/me.json`, and a pasted API token (`<email>/token:<token>`) sent as HTTP Basic.
 */
import { ActorId, isZendeskApiToken, providerAuthorization, SystemName, type Manifest, type SystemRecord } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { AesSecretVault, SecretBox } from '../api/secrets.ts';
import { TEST_KEYS, testManifest } from '../api/testing/rig.ts';
import { memoryLog, RecordingBus, testStore } from '../testing.ts';
import { connectionsEnv } from './env.ts';
import { ProviderSignIns, providerEndpoints, providerSettings } from './providers.ts';
import { OwnApps } from './own-apps.ts';
import { StoreConnectionService } from './service.ts';

const REDIRECT = 'https://hub.example/connect/callback';
const ZENDESK = 'https://acme.zendesk.com';
const API_TOKEN = 'ada@acme.com/token:abc123';

describe('Zendesk sign-ins', () => {
  it('signs in at the company\'s Zendesk with PKCE and reads the account from users/me', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetcher: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      calls.push({ url, init });
      if (url.endsWith('/oauth/tokens')) return Response.json({ access_token: 'zd-at', token_type: 'bearer', scope: 'read' });
      return Response.json({ user: { id: 1, name: 'Ada', email: 'ada@acme.com' } });
    };
    const signIns = new ProviderSignIns({ service: 'https://relay.test/api/connect', clients: { zendesk: { clientId: 'fnloom_hub', clientSecret: 'sec', baseUrl: ZENDESK } } }, { fetch: fetcher, clock: () => 0 });
    expect(await signIns.defaultWay('zendesk', ['read'])).toBe('hub');
    const { url, pending } = await signIns.begin('zendesk', 'hub', ['read'], REDIRECT, 'st');
    const auth = new URL(url);
    expect(`${auth.origin}${auth.pathname}`).toBe(`${ZENDESK}/oauth/authorizations/new`);
    expect(auth.searchParams.get('scope')).toBe('read');
    expect(auth.searchParams.get('code_challenge_method')).toBe('S256');
    const credentials = await signIns.finish(pending, { code: 'c', state: 'st' }, REDIRECT);
    expect(credentials).toMatchObject({ provider: 'zendesk', via: 'hub', accessToken: 'zd-at', baseUrl: ZENDESK, scopes: ['read'] });
    expect(calls[0]?.url).toBe(`${ZENDESK}/oauth/tokens`);
    expect(await signIns.account('zendesk', 'zd-at', ZENDESK)).toBe('ada@acme.com');
    expect(calls[1]).toMatchObject({ url: `${ZENDESK}/api/v2/users/me.json` });
    expect(new Headers(calls[1]?.init?.headers).get('authorization')).toBe('Bearer zd-at');
  });

  it('sends a pasted API token as HTTP Basic, an OAuth token as a bearer', async () => {
    expect(isZendeskApiToken(API_TOKEN)).toBe(true);
    expect(isZendeskApiToken('zd-at')).toBe(false);
    expect(isZendeskApiToken('ada@acme.com/token:')).toBe(false);
    expect(providerAuthorization('zendesk', API_TOKEN)).toBe(`Basic ${Buffer.from(API_TOKEN).toString('base64')}`);
    expect(providerAuthorization('zendesk', 'zd-at')).toBe('Bearer zd-at');
    // only Zendesk reads the form: any other provider's token is a bearer, whatever it looks like
    expect(providerAuthorization('github', API_TOKEN)).toBe(`Bearer ${API_TOKEN}`);
    let sent: string | null = null;
    const signIns = new ProviderSignIns({ service: undefined, clients: {} }, { fetch: async (_input, init) => { sent = new Headers(init?.headers).get('authorization'); return Response.json({ user: { email: 'ada@acme.com' } }); } });
    expect(await signIns.account('zendesk', API_TOKEN, ZENDESK)).toBe('ada@acme.com');
    expect(sent).toBe(`Basic ${Buffer.from(API_TOKEN).toString('base64')}`);
  });

  it('never goes through fnloom.com, and takes an own app from the settings only with its Zendesk address', async () => {
    const base = connectionsEnv.parse();
    const both = { ...base, FNLOOM_OAUTH_ZENDESK_CLIENT_ID: 'id', FNLOOM_OAUTH_ZENDESK_CLIENT_SECRET: 's' };
    expect(providerSettings(both).clients).toEqual({});
    expect(providerSettings({ ...both, FNLOOM_OAUTH_ZENDESK_URL: ZENDESK }).clients).toEqual({ zendesk: { clientId: 'id', clientSecret: 's', baseUrl: ZENDESK } });
    const signIns = new ProviderSignIns({ service: 'https://relay.test/api/connect', clients: {} }, { fetch: () => Promise.resolve(Response.json({ providers: { zendesk: { scopes: ['read'] } } })) });
    expect(await signIns.fnloomWhyNot('zendesk', ['read'])).toMatch(/your company's own Zendesk app/);
    expect(await signIns.ways('zendesk', ['read'])).toMatchObject({ fnloom: false, hub: false });
    expect(providerEndpoints('zendesk', `${ZENDESK}/`).token).toBe(`${ZENDESK}/oauth/tokens`);
  });

  it('refuses a pasted token or an own app without the Zendesk address', async () => {
    const store = await testStore();
    const ADA = ActorId.parse('act_ada');
    const SYS = SystemName.parse('zendesk');
    const manifest: Manifest = { ...testManifest(SYS), sources: { zendesk: { label: 'Zendesk', about: 'Tickets.', schedules: ['manual'], connect: { provider: 'zendesk', scopes: ['read'], tokenPaste: true } } } };
    const row: SystemRecord = { name: SYS, description: '', status: 'connected', enabled: { functions: true, renderers: true }, version: '1', manifestHash: 'h', actor: ADA };
    await store.table('systems').insert(row);
    const fetcher: typeof fetch = async (_input, init) => (new Headers(init?.headers).get('authorization')?.startsWith('Basic ') === true ? Response.json({ user: { email: 'ada@acme.com' } }) : new Response('no', { status: 401 }));
    const secrets = new AesSecretVault({ store, box: new SecretBox(TEST_KEYS.secretKey), clock: () => 0 });
    const service = new StoreConnectionService({
      store, catalog: { manifest: (name: SystemName) => Promise.resolve(name === SYS ? manifest : undefined), check: () => Promise.resolve([]), fn: () => Promise.resolve(undefined) },
      secrets, bus: new RecordingBus(), log: memoryLog().log, clock: () => 0,
      settings: connectionsEnv.parse(), hubUrl: 'https://hub.example', link: { connection: () => undefined }, signIns: new ProviderSignIns({ service: undefined, clients: {} }, { fetch: fetcher }),
      ownApps: new OwnApps({ store, secrets, clock: () => 0 }),
    });
    await expect(service.connectToken(ADA, SYS, 'zendesk', API_TOKEN)).rejects.toMatchObject({ code: 'ADDRESS_NEEDED' });
    const view = await service.connectToken(ADA, SYS, 'zendesk', API_TOKEN, ZENDESK);
    expect(view).toMatchObject({ provider: 'zendesk', status: 'connected', account: { label: 'ada@acme.com' } });
    expect(await service.providerToken(view.id, ADA)).toMatchObject({ token: API_TOKEN, provider: 'zendesk', baseUrl: ZENDESK });
    await expect(service.setSignInApp({ provider: 'zendesk', clientId: 'id', clientSecret: 's' }, ADA)).rejects.toMatchObject({ code: 'ADDRESS_NEEDED' });
  });
});
