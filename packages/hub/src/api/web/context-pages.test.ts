/**
 * The Context page's owner, source and Review endpoints: each runs its operation as the signed-in person (an admin or
 * not), passing the body on and the service's answer (or refusal) back; a source's location choices are asked only of
 * a system that offers the kind, with the person's own sign-in; an item shared away from the person reads as missing.
 */
import { describe, expect, it } from 'vitest';
import { reject } from '@ayepi/core';
import {
  ConnectionId, ConnectionNeeded, ContextSourceId, mintId, QualifiedName, SystemName, type ContextRecord, type NewContextStatusView, type ProviderToken, type SourceChoice, type Tokens,
} from '@fnloom/core';
import { openScope } from '../../access/index.ts';
import { ScryptHasher } from '../hash.ts';
import { fake, rig, severalPeople, testSettings, webRig, type Fakes, type WebRig } from '../testing/rig.ts';
import type { HubServices } from '../../boot/index.ts';

type Resources = HubServices['resources'];

/** A record with only the fields the code under test reads. */
function partial<T>(fields: Partial<T>): T {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- only the given fields are read
  return fields as T;
}

/** Records each call a fake gets, and answers with a refusal naming it (the handler passes it back as it is). */
function recorder() {
  const calls: Array<{ readonly name: string; readonly args: unknown[] }> = [];
  const refuse = (name: string) => (...args: unknown[]): Promise<never> => {
    // the abort signal a long run gets is not compared, only that there is one
    calls.push({ name, args: args.map((arg) => (arg instanceof AbortSignal ? 'signal' : arg)) });
    return Promise.reject(reject(418, 'REACHED', name));
  };
  const argsOf = (name: string): unknown[] | undefined => calls.findLast((call) => call.name === name)?.args;
  return { calls, refuse, argsOf };
}

/** Call an endpoint by name with a body of its own (the server checks each body against its endpoint's schema). */
type LooseCall = (endpoint: string, body: object, options: { headers: { authorization: string } }) => Promise<unknown>;
function loose(web: WebRig): LooseCall {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- each body is its endpoint's, checked by the server
  return web.client.call.bind(web.client) as unknown as LooseCall;
}

/** A hub for several people with these fakes, its admin and a member signed in. */
async function people(fakes: Fakes) {
  const r = await rig(fakes, testSettings(), { capabilities: severalPeople() });
  const web = await webRig(r);
  const adminTokens = await web.admin();
  const id = mintId('actor');
  await r.store.table('actors').insert({ id, kind: 'user', name: 'Mem', about: '', email: 'mem@example.com', role: 'member', createdAt: 1, disabled: false });
  await r.store.table('credentials').insert({ user: id, kind: 'password', secretHash: await new ScryptHasher(10).hash('member password'), createdAt: 1 });
  const member: Tokens = await web.client.call('signIn', { email: 'mem@example.com', password: 'member password' });
  return { r, web, admin: web.as(adminTokens), adminId: adminTokens.user.id, member: web.as(member), memberId: id };
}

const note = QualifiedName.parse('hub/note');
const other = QualifiedName.parse('hub/other');
const source = ContextSourceId.parse('csr_1');
const reached = { status: 418, code: 'REACHED' };

describe('the context owners endpoints', () => {
  it('run each group and item operation as the person who asked', async () => {
    const { refuse, argsOf } = recorder();
    const owners = fake<Resources['owners']>('owners', {
      tree: refuse('tree'), addGroup: refuse('addGroup'), updateGroup: refuse('updateGroup'), removeGroup: refuse('removeGroup'), edit: refuse('edit'), move: refuse('move'),
      setOwner: refuse('setOwner'), historyPage: refuse('historyPage'), revert: refuse('revert'), proposals: refuse('proposals'), decide: refuse('decide'),
    });
    const sweep = fake<Resources['sweep']>('sweep', { sweep: refuse('sweep') });
    const folders = fake<Resources['folders']>('folders', { export: refuse('export'), import: refuse('import') });
    const { web, admin, adminId, member, memberId } = await people({ resources: { owners, sweep, folders } });
    const asAdmin = { actor: adminId, admin: true };
    const asMember = { actor: memberId, admin: false };

    const cases: Array<[string, object, typeof admin, string, unknown[]]> = [
      ['contextGroups', {}, member, 'tree', [asMember]],
      ['addContextGroup', { name: 'Team' }, admin, 'addGroup', [expect.objectContaining({ name: 'Team' }), asAdmin]],
      ['updateContextGroup', { id: 'team', name: 'Crew' }, member, 'updateGroup', [expect.objectContaining({ id: 'team', name: 'Crew' }), asMember]],
      ['removeContextGroup', { id: 'team' }, admin, 'removeGroup', [{ id: 'team' }, asAdmin]],
      ['editContext', { name: note, text: 'new words' }, member, 'edit', [expect.objectContaining({ name: note, text: 'new words' }), asMember]],
      ['moveContext', { names: [note], group: 'team' }, member, 'move', [expect.objectContaining({ names: [note], group: 'team' }), asMember]],
      ['setContextOwner', { names: [note], owner: memberId }, admin, 'setOwner', [expect.objectContaining({ owner: memberId }), asAdmin]],
      ['contextHistory', { name: note }, member, 'historyPage', [expect.objectContaining({ name: note }), asMember]],
      ['revertContext', { name: note, change: 'cch_1' }, member, 'revert', [expect.objectContaining({ change: 'cch_1' }), asMember]],
      ['contextProposals', { mine: true }, member, 'proposals', [expect.objectContaining({ mine: true }), asMember]],
      ['decideProposals', { ids: ['cpr_1'], decision: 'reject' }, admin, 'decide', [expect.objectContaining({ ids: ['cpr_1'], decision: 'reject' }), asAdmin]],
      ['sweepContext', { groups: ['team'] }, admin, 'sweep', [expect.objectContaining({ groups: ['team'] }), asAdmin, 'signal']],
      ['exportContextGroup', { group: 'team' }, member, 'export', [{ group: 'team' }, asMember]],
      ['importContextGroup', { group: 'team', files: [{ path: 'a.md', text: 'A' }] }, member, 'import', [{ group: 'team', files: [{ path: 'a.md', text: 'A' }] }, asMember]],
    ];
    for (const [endpoint, body, who, method, args] of cases) {
      await expect(loose(web)(endpoint, body, who), endpoint).rejects.toMatchObject(reached);
      expect(argsOf(method), endpoint).toEqual(args);
    }
  });
});

describe('the context sources endpoints', () => {
  it('run each source operation as the person who asked', async () => {
    const { refuse, argsOf } = recorder();
    const methods = [
      'list', 'get', 'add', 'update', 'remove', 'sync', 'previewList', 'listPage', 'wanted', 'fileReady', 'files', 'decide', 'reevaluate', 'pause', 'rollback', 'release', 'syncs', 'audit',
    ] as const;
    const given: Partial<Resources['sources']> = Object.fromEntries(methods.map((name) => [name, refuse(name)]));
    const kinds = fake<Resources['sources']['kinds']>('kinds', { get: () => undefined });
    const sources = fake<Resources['sources']>('sources', { ...given, kinds, kindsList: () => [] });
    const { web, admin, adminId, member, memberId } = await people({ resources: { sources } });
    const asAdmin = { actor: adminId, admin: true };
    const asMember = { actor: memberId, admin: false };
    const sync = 'ssy_1';
    const content = { hash: 'a'.repeat(64), size: 1, mime: 'text/plain' };

    expect(await web.client.call('sourceKinds', member)).toEqual([]);
    const cases: Array<[string, object, typeof admin, string, unknown[]]> = [
      ['contextSources', {}, member, 'list', [expect.any(Object), asMember]],
      ['contextSource', { id: source }, member, 'get', [source, asMember]],
      ['addContextSource', { name: 'Docs', group: 'team', kind: 'files' }, admin, 'add', [expect.objectContaining({ name: 'Docs', kind: 'files' }), asAdmin]],
      ['updateContextSource', { id: source }, member, 'update', [expect.objectContaining({ id: source }), asMember]],
      ['removeContextSource', { id: source }, admin, 'remove', [source, asAdmin]],
      ['syncContextSource', { source }, member, 'sync', [expect.objectContaining({ source }), asMember]],
      ['previewSourceList', { source, files: [{ path: 'a.md' }] }, member, 'previewList', [expect.objectContaining({ source }), asMember]],
      ['sourceListPage', { source, sync, files: [{ path: 'a.md' }] }, member, 'listPage', [expect.objectContaining({ sync }), asMember]],
      ['sourceWanted', { source }, member, 'wanted', [expect.objectContaining({ source }), asMember]],
      ['sourceFileReady', { source, sync, path: 'a.md', content }, member, 'fileReady', [expect.objectContaining({ path: 'a.md' }), asMember]],
      ['sourceFiles', { source }, member, 'files', [expect.objectContaining({ source }), asMember]],
      ['decideSourceFiles', { source, paths: ['a.md'], decision: 'excluded' }, admin, 'decide', [expect.objectContaining({ decision: 'excluded' }), asAdmin]],
      ['reevaluateSource', { source }, admin, 'reevaluate', [expect.objectContaining({ source }), asAdmin]],
      ['pauseContextSources', { paused: true }, admin, 'pause', [expect.objectContaining({ paused: true }), asAdmin]],
      ['rollbackSource', { source, to: 2 }, admin, 'rollback', [expect.objectContaining({ to: 2 }), asAdmin]],
      ['releaseSourceFile', { source, path: 'a.md', import: true }, admin, 'release', [expect.objectContaining({ import: true }), asAdmin]],
      ['sourceSyncs', { source }, member, 'syncs', [expect.objectContaining({ source }), asMember]],
      ['sourceAudit', { source }, member, 'audit', [expect.objectContaining({ source }), asMember]],
    ];
    for (const [endpoint, body, who, method, args] of cases) {
      await expect(loose(web)(endpoint, body, who), endpoint).rejects.toMatchObject(reached);
      expect(argsOf(method), endpoint).toEqual(args);
    }
  });

  it('ask a kind’s system for location choices only when it offers the kind, with the person’s own sign-in', async () => {
    const drive = SystemName.parse('gdrive');
    const connection = ConnectionId.parse('cnx_mine');
    const asked: unknown[][] = [];
    let fail: Error | undefined;
    const choice: SourceChoice = { value: 'f1', label: 'Folder 1' };
    const systems = {
      choices: (...args: unknown[]) => { asked.push(args); return fail === undefined ? Promise.resolve([choice]) : Promise.reject(fail); },
    };
    let offered = false;
    let withSystems = true;
    const kinds = fake<Resources['sources']['kinds']>('kinds', { get: () => (offered ? partial<NonNullable<ReturnType<Resources['sources']['kinds']['get']>>>({ system: drive }) : undefined) });
    Object.defineProperty(kinds, 'systems', { get: () => (withSystems ? systems : undefined) });
    const tokens: unknown[][] = [];
    const token: ProviderToken = { token: 't', provider: 'google' };
    let tokenFails: Error | undefined;
    const { web, member, memberId } = await people({
      resources: { sources: fake<Resources['sources']>('sources', { kinds }) },
      connections: {
        providerToken: (...args: unknown[]) => { tokens.push(args); return tokenFails === undefined ? Promise.resolve(token) : Promise.reject(tokenFails); },
      },
    });
    const ask = (body: object = {}) => web.client.call('sourceChoices', { kind: 'google-drive', field: 'folder', location: {}, ...body }, member);

    await expect(ask()).rejects.toMatchObject({ status: 404 });
    offered = true;
    withSystems = false;
    await expect(ask()).rejects.toMatchObject({ status: 404 });
    withSystems = true;

    expect(await ask()).toEqual([choice]);
    // the asker comes last: who asks, and whether they're an admin (a source kind may limit its choices to what they can see)
    const asker: unknown = expect.objectContaining({ admin: false });
    expect(asked.at(-1)).toEqual(['google-drive', 'folder', {}, undefined, undefined, asker]);
    expect(await ask({ connection, parent: 'root' })).toEqual([choice]);
    expect(tokens.at(-1)).toEqual([connection, memberId]);
    expect(asked.at(-1)).toEqual(['google-drive', 'folder', {}, token, 'root', asker]);

    // a sign-in that is gone, from the connections or the system, asks for a new one
    tokenFails = new ConnectionNeeded('sign in to Google again');
    await expect(ask({ connection })).rejects.toMatchObject({ status: 409, message: 'sign in to Google again' });
    tokenFails = new Error('store down');
    await expect(ask({ connection })).rejects.toMatchObject({ status: 500 });
    tokenFails = undefined;
    fail = new ConnectionNeeded('the drive wants you again');
    await expect(ask()).rejects.toMatchObject({ status: 409, message: 'the drive wants you again' });
    fail = new Error('drive down');
    await expect(ask()).rejects.toMatchObject({ status: 500 });
  });
});

describe('the context Review endpoints', () => {
  it('run Review operations as the person, re-extracting as an admin, and hide an item shared away', async () => {
    const { refuse, argsOf } = recorder();
    const status: NewContextStatusView = { value: 'pending_approval' };
    const review = fake<Resources['questions']['review']>('review', {
      metadata: refuse('metadata'), setStatus: refuse('setStatus'), review: refuse('review'), merge: refuse('merge'), notDuplicate: refuse('notDuplicate'), reextract: refuse('reextract'),
      newContextStatus: () => Promise.resolve(status),
      setNewContextStatus: (value, by) => Promise.resolve({ value, setBy: by.actor }),
    });
    let seen = true;
    const record = partial<ContextRecord>({ name: note });
    const { web, admin, adminId, member, memberId } = await people({
      resources: { questions: { review } },
      catalog: { context: (name) => Promise.resolve(name === note ? record : undefined) },
      access: { scope: (actor) => Promise.resolve({ ...openScope(actor), seesContext: () => seen }) },
    });
    const asAdmin = { actor: adminId, admin: true };
    const asMember = { actor: memberId, admin: false };

    await expect(web.client.call('contextMetadata', { name: note }, member)).rejects.toMatchObject(reached);
    expect(argsOf('metadata')).toEqual([note, { actor: memberId }]);
    // one the catalog doesn't know is still asked about
    await expect(web.client.call('contextMetadata', { name: other }, member)).rejects.toMatchObject(reached);
    seen = false;
    await expect(web.client.call('contextMetadata', { name: note }, member)).rejects.toMatchObject({ status: 404, code: 'NO_CONTEXT' });
    expect(argsOf('metadata')).toEqual([other, { actor: memberId }]);

    await expect(web.client.call('setContextStatus', { names: [note], action: 'hide' }, member)).rejects.toMatchObject(reached);
    expect(argsOf('setStatus')).toEqual([expect.objectContaining({ action: 'hide' }), asMember]);
    await expect(web.client.call('contextReview', {}, admin)).rejects.toMatchObject(reached);
    expect(argsOf('review')?.[1]).toEqual(asAdmin);
    await expect(web.client.call('mergeContext', { keep: note, drop: other }, member)).rejects.toMatchObject(reached);
    expect(argsOf('merge')).toEqual([expect.objectContaining({ keep: note, drop: other }), asMember]);
    await expect(web.client.call('notDuplicate', { name: note, of: other }, member)).rejects.toMatchObject(reached);
    expect(argsOf('notDuplicate')).toEqual([expect.objectContaining({ name: note, of: other }), asMember]);

    // admins only: re-extracting, and the setting for new context
    await expect(web.client.call('reextractContext', { names: [note] }, member)).rejects.toMatchObject({ status: 403 });
    await expect(web.client.call('reextractContext', { names: [note] }, admin)).rejects.toMatchObject(reached);
    expect(argsOf('reextract')).toEqual([expect.objectContaining({ names: [note] }), asAdmin, 'signal']);
    await expect(web.client.call('newContextStatus', {}, member)).rejects.toMatchObject({ status: 403 });
    expect(await web.client.call('newContextStatus', {}, admin)).toEqual(status);
    expect(await web.client.call('setNewContextStatus', { value: 'hidden' }, admin)).toEqual({ value: 'hidden', setBy: adminId });
  });
});
