/**
 * A person's own connections over the web API: the connect pages and sign-ins of the systems they may see (a system
 * they can't see reads as having none), a source kind's sign-in through the system that offers it, sign-in codes and
 * pasted tokens, the sign-in apps, and the visibility endpoints; each passes the person on and the answer back.
 */
import { describe, expect, it } from 'vitest';
import { reject } from '@ayepi/core';
import {
  ConnectionId, ContextSourceId, QualifiedName, SystemName, type AccessTarget, type CodeSignIn, type CodeSignInStatus, type ConnectionSource, type ConnectionView, type ConnectPage,
} from '@fnloom/core';
import type { ConnectStart } from '../../connections/index.ts';
import { openScope } from '../../access/index.ts';
import { fake, rig, webRig, type Fakes } from '../testing/rig.ts';
import type { HubServices } from '../../boot/index.ts';

type Resources = HubServices['resources'];

const files = SystemName.parse('files');
const hidden = SystemName.parse('hidden');
const drive = SystemName.parse('gdrive');
const connection = ConnectionId.parse('cnx_1');
const reached = { status: 418, code: 'REACHED' };

/** A record with only the fields the code under test reads. */
function partial<T>(fields: Partial<T>): T {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- only the given fields are read
  return fields as T;
}

/** Records each call a fake gets; `refuse` answers with a refusal naming it, `record` with a value. */
function recorder() {
  const calls: Array<{ readonly name: string; readonly args: unknown[] }> = [];
  const refuse = (name: string) => (...args: unknown[]): Promise<never> => { calls.push({ name, args }); return Promise.reject(reject(418, 'REACHED', name)); };
  const record = <T>(name: string, value: T) => (...args: unknown[]): Promise<T> => { calls.push({ name, args }); return Promise.resolve(value); };
  const argsOf = (name: string): unknown[] | undefined => calls.findLast((call) => call.name === name)?.args;
  return { calls, refuse, record, argsOf };
}

/** An admin signed in on a hub with these fakes, who sees every system but `hidden`, and where `drive` offers Google Drive sources. */
async function signedIn(fakes: Fakes) {
  const kinds = fake<Resources['sources']['kinds']>('kinds', { get: (kind) => (kind === 'google-drive' ? partial<NonNullable<ReturnType<Resources['sources']['kinds']['get']>>>({ system: drive }) : undefined) });
  const r = await rig({
    ...fakes,
    access: { scope: (actor) => Promise.resolve({ ...openScope(actor), seesSystem: (system) => system !== hidden }), ...fakes.access },
    resources: { sources: fake<Resources['sources']>('sources', { kinds }) },
  });
  const web = await webRig(r);
  const tokens = await web.admin();
  return { r, web, as: web.as(tokens), me: tokens.user.id };
}

describe('a person’s connections', () => {
  it('lists the connect pages of systems the person sees, and starts a sign-in with its cookie or a form’s connection', async () => {
    const page = (system: SystemName): ConnectPage => ({
      system, decl: partial<ConnectPage['decl']>({ title: 'Files', description: '', how: { flow: 'oauth' }, settings: { name: 'object', props: {} }, fns: {} }), ready: true, connections: [],
    });
    const { record, argsOf } = recorder();
    let started: ConnectStart = { url: 'https://accounts.example/sign-in', binding: { cookie: 'harness_connect_cnx_9', value: 'browser-secret', maxAge: 600, secure: false } };
    const { web, as, me } = await signedIn({
      connections: {
        pages: () => Promise.resolve([page(files), page(hidden)]),
        connect: (...args: unknown[]) => record('connect', started)(...args),
      },
    });
    expect((await web.client.call('connectPages', {}, as)).map((one) => one.system)).toEqual([files]);

    // a provider sign-in: the URL, with the cookie that ties it to this browser
    const answer = await web.app.fetch(new Request('http://hub/connect', {
      method: 'POST', headers: { 'content-type': 'application/json', ...as.headers }, body: JSON.stringify({ system: files, via: 'hub', returnTo: '/connect/files' }),
    }));
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ url: 'https://accounts.example/sign-in' });
    const cookie = answer.headers.get('set-cookie') ?? '';
    expect(cookie).toContain('harness_connect_cnx_9=browser-secret');
    expect(cookie).toContain('HttpOnly');
    expect(argsOf('connect')).toEqual([me, files, undefined, undefined, undefined, { via: 'hub', returnTo: '/connect/files', renew: undefined, origin: 'http://hub' }]);

    // a form is enough: the connection as it is
    const view: ConnectionView = { id: connection, system: files, owner: me, status: 'connected', account: { label: 'Me' }, settings: {}, fns: {}, share: { visibility: 'private', with: [] }, createdAt: 1, updatedAt: 1 };
    started = { connection: view };
    expect(await web.client.call('connect', { system: files, form: { key: 'k' } }, as)).toMatchObject({ connection: { id: connection } });
    // a system the person can't see has no connections
    await expect(web.client.call('connect', { system: hidden }, as)).rejects.toMatchObject({ status: 404 });
  });

  it('signs in for a source kind through the system that offers it', async () => {
    const { record, argsOf } = recorder();
    let started: ConnectStart = { url: 'https://accounts.example/drive', binding: { cookie: 'harness_connect_cnx_8', value: 'v', maxAge: 60, secure: true } };
    const { web, as, me } = await signedIn({ connections: { connectSource: (...args: unknown[]) => record('connectSource', started)(...args) } });
    expect(await web.client.call('connectSource', { kind: 'google-drive' }, as)).toEqual({ url: 'https://accounts.example/drive' });
    expect(argsOf('connectSource')).toEqual([me, drive, 'google-drive', { via: undefined, returnTo: undefined, renew: undefined, origin: 'http://hub' }]);
    // no system offers it
    await expect(web.client.call('connectSource', { kind: 'zip' }, as)).rejects.toMatchObject({ status: 404 });
    // a sign-in that gave nothing to open
    started = { connection: partial<ConnectionView>({ id: connection }) };
    await expect(web.client.call('connectSource', { kind: 'google-drive' }, as)).rejects.toMatchObject({ status: 500, code: 'NO_SIGN_IN' });
  });

  it('starts code sign-ins for a kind or a system the person sees, and passes the rest on', async () => {
    const { refuse, record, argsOf } = recorder();
    const code: CodeSignIn = { id: connection, userCode: 'ABCD-EFGH', verificationUri: 'https://fnloom.com/connect/code', verificationUriComplete: 'https://fnloom.com/connect/code?c=ABCD-EFGH', expiresAt: 9 };
    const waiting: CodeSignInStatus = { status: 'waiting' };
    const sources: ConnectionSource[] = [{ id: ContextSourceId.parse('csr_1'), name: 'Docs', kind: 'google-drive' }];
    const { web, as, me } = await signedIn({
      connections: {
        connectCode: record('connectCode', code),
        codeStatus: record('codeStatus', waiting),
        cancelCode: record('cancelCode', true),
        connectToken: refuse('connectToken'),
        signInWays: record('signInWays', { fnloom: true, hub: false }),
        signInApps: refuse('signInApps'),
        setSignInApp: refuse('setSignInApp'),
        clearSignInApp: refuse('clearSignInApp'),
        checkSignInApp: refuse('checkSignInApp'),
        sourceAccounts: record('sourceAccounts', []),
        connectionSources: record('connectionSources', sources),
        update: refuse('update'),
        disconnect: record('disconnect', true),
      },
    });
    expect(await web.client.call('connectCode', { kind: 'google-drive' }, as)).toEqual(code);
    expect(argsOf('connectCode')).toEqual([me, { system: drive, kind: 'google-drive' }, { renew: undefined, origin: 'http://hub' }]);
    expect(await web.client.call('connectCode', { system: files, key: undefined, renew: connection }, as)).toEqual(code);
    expect(argsOf('connectCode')).toEqual([me, { system: files, instance: undefined, key: undefined }, { renew: connection, origin: 'http://hub' }]);
    await expect(web.client.call('connectCode', { system: hidden }, as)).rejects.toMatchObject({ status: 404 });
    await expect(web.client.call('connectCode', { kind: 'zip' }, as)).rejects.toMatchObject({ status: 404 });

    expect(await web.client.call('connectCodeStatus', { id: connection }, as)).toEqual({ status: 'waiting' });
    expect(argsOf('codeStatus')).toEqual([me, connection]);
    expect(await web.client.call('cancelConnectCode', { id: connection }, as)).toEqual({ ok: true });
    await expect(web.client.call('connectToken', { kind: 'google-drive', token: 'pasted' }, as)).rejects.toMatchObject(reached);
    expect(argsOf('connectToken')).toEqual([me, drive, 'google-drive', 'pasted', undefined]);

    // the fnloom scopes are the scopes unless given
    expect(await web.client.call('signInWays', { provider: 'google', scopes: ['drive'] }, as)).toEqual({ fnloom: true, hub: false });
    expect(argsOf('signInWays')).toEqual(['google', ['drive'], ['drive']]);
    await web.client.call('signInWays', { provider: 'github', fnloomScopes: ['repo'] }, as);
    expect(argsOf('signInWays')).toEqual(['github', [], ['repo']]);

    await expect(web.client.call('signInApps', {}, as)).rejects.toMatchObject(reached);
    await expect(web.client.call('setSignInApp', { provider: 'google', clientId: 'id', clientSecret: 'secret' }, as)).rejects.toMatchObject(reached);
    expect(argsOf('setSignInApp')).toEqual([expect.objectContaining({ provider: 'google', clientId: 'id' }), me]);
    await expect(web.client.call('clearSignInApp', { provider: 'google' }, as)).rejects.toMatchObject(reached);
    expect(argsOf('clearSignInApp')).toEqual(['google', me]);
    await expect(web.client.call('checkSignInApp', { provider: 'dropbox' }, as)).rejects.toMatchObject(reached);

    // a kind no system offers has no accounts to pick
    expect(await web.client.call('sourceConnections', { kind: 'zip' }, as)).toEqual([]);
    expect(await web.client.call('sourceConnections', { kind: 'google-drive' }, as)).toEqual([]);
    expect(argsOf('sourceAccounts')).toEqual([me, drive, 'google-drive']);
    expect(await web.client.call('connectionSources', { connection }, as)).toHaveLength(1);
    await expect(web.client.call('updateConnection', { connection, name: 'Work' }, as)).rejects.toMatchObject(reached);
    expect(argsOf('update')).toEqual([me, expect.objectContaining({ connection, name: 'Work' })]);
    expect(await web.client.call('disconnect', { connection }, as)).toEqual({ ok: true });
    expect(argsOf('disconnect')).toEqual([me, connection]);
  });

  it('answers the hub’s sharing info, each target’s sharing, and sets one as the person', async () => {
    const { refuse, argsOf } = recorder();
    const { web, as, me } = await signedIn({ access: { info: refuse('info'), views: refuse('views'), set: refuse('set') } });
    const target: AccessTarget = { kind: 'fn', fn: QualifiedName.parse('files/read') };
    await expect(web.client.call('accessInfo', {}, as)).rejects.toMatchObject(reached);
    await expect(web.client.call('access', { targets: [target] }, as)).rejects.toMatchObject(reached);
    expect(argsOf('views')).toEqual([me, [target]]);
    await expect(web.client.call('setAccess', { target, sharing: { visibility: 'shared', with: [] } }, as)).rejects.toMatchObject(reached);
    expect(argsOf('set')).toEqual([me, target, { visibility: 'shared', with: [] }]);
  });
});
