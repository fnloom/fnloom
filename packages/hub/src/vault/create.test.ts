/**
 * The vault module as the hub builds it (`create.ts`) over a rig's services: at start it loads and makes the entries
 * the stored fns need, it follows fns as they are added and systems as they connect, it stops following when the hub
 * stops, and its link slice (`vaultRead`) reads for a system within its grant, refusing a run that isn't the system's,
 * a settled run, and a name the grant leaves out.
 */
import { peers } from '@ayepi/core';
import { ActorId, MAIN_INSTANCE, NotificationId, SystemGrants, noFnStats, QualifiedName, RunId, SystemName, systemLinkSpec, type FnDecl, type FnRecord, type LinkSession, type Manifest } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { rig, testManifest } from '../api/testing/rig.ts';
import { makeRun } from '../chat/testing.ts';
import { JwtSystemTokens } from '../link/tokens.ts';
import { settle } from '../testing.ts';
import { vaultModule } from './create.ts';

const ADA = ActorId.parse('act_ada');
const HUB_ACTOR = ActorId.parse('act_hub');
const PROBE = SystemName.parse('probe');
const link: LinkSession = { system: PROBE, instance: MAIN_INSTANCE, boot: 'b1' };

/** A link plugin's handlers by endpoint, as the hub's link server mounts them (the plugin's own implementation). */
function handlersOf(linkPlugin: unknown): Record<string, (payload: unknown) => Promise<unknown>> {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the plugin's runtime, as `@ayepi/plugin`'s host reads it
  const runtime = linkPlugin as { __implement(ctx: unknown): { __bag: { handlers: Map<string, (payload: unknown) => Promise<unknown>> } } };
  return Object.fromEntries(runtime.__implement({}).__bag.handlers);
}

/** A saved fn that needs these entries. */
function fnNeeding(name: string, needs: FnDecl['needs'], addedBy?: ActorId): FnRecord {
  const [system = '', local = ''] = name.split('/');
  return {
    name: QualifiedName.parse(name), system: SystemName.parse(system), version: 'h1', origin: 'runtime', available: true, paused: false, disabled: false, stats: noFnStats(), updatedAt: 1,
    ...(addedBy === undefined ? {} : { addedBy }),
    decl: {
      name: local, description: 'A fn.', kind: 'native', args: { name: 'any' }, returns: { name: 'any' }, deps: [], handlers: {}, progress: { type: 'none' },
      operations: { cancel: true, pause: false, undo: false, background: false }, display: 'card', limits: {}, visibility: 'both', tags: [], ...(needs === undefined ? {} : { needs }),
    },
  };
}

async function world(stored: readonly FnRecord[] = []) {
  const manifests = new Map<string, Manifest>();
  const r = await rig({
    catalog: {
      eachFn: async function* () { yield* stored; },
      manifest: (system) => Promise.resolve(manifests.get(system)),
      check: () => Promise.resolve([]),
    },
    chat: { notifications: { notify: (input) => Promise.resolve({ id: NotificationId.parse('ntf_1'), ...input, read: false, pushed: false, createdAt: 1 }), resolveKeyed: () => Promise.resolve() } },
    link: { grants: { grants: () => Promise.resolve(SystemGrants.parse({ hub: [], vault: ['region'] })) } },
  });
  await r.store.table('actors').insert({ id: ADA, kind: 'user', name: 'Ada', about: '', email: 'ada@example.com', role: 'admin', createdAt: 1, disabled: false });
  await r.store.table('actors').insert({ id: HUB_ACTOR, kind: 'system', system: SystemName.parse('hub'), name: 'Hub', about: '', createdAt: 1, disabled: false });
  const built = vaultModule({ hub: r.hub, peers: peers(systemLinkSpec), hubActor: HUB_ACTOR, systemTokens: new JwtSystemTokens({ secret: 'x'.repeat(32), ttl: 60_000 }) });
  return { r, built, manifests, handlers: handlersOf(built.linkPlugins?.[0]) };
}

describe('the vault module\'s work', () => {
  it('makes the entries stored fns need at start, then those of added fns and connecting systems, until stopped', async () => {
    const { r, built, manifests } = await world([fnNeeding('code/a', [{ name: 'a_region', secret: false }], ADA), fnNeeding('code/plain', undefined)]);
    const vault = built.services;
    await built.hooks?.work?.up?.();
    expect(await vault.entry('a_region')).toMatchObject({ owner: ADA, origin: { fns: ['code/a'] } });

    // an added fn's needs, owned by the hub when no one saved it; a changed (not added) fn's needs are left
    r.bus.publish('catalog.changed', { fns: [fnNeeding('code/b', [{ name: 'b_region', secret: false }]), fnNeeding('code/c', [{ name: 'c_region', secret: false }])], removed: [], added: [QualifiedName.parse('code/b')] });
    for (let i = 0; i < 50 && (await vault.entry('b_region')) === undefined; i++) await settle(5);
    expect(await vault.entry('b_region')).toMatchObject({ owner: HUB_ACTOR });
    expect(await vault.entry('c_region')).toBeUndefined();

    // a connected system's own needs; a disconnect asks nothing
    manifests.set('probe', testManifest(PROBE, { vault: [{ name: 'probe_region', secret: false }] }));
    r.bus.publish('system.status', { system: PROBE, status: 'disconnected' });
    r.bus.publish('system.status', { system: SystemName.parse('none'), status: 'connected' });
    r.bus.publish('system.status', { system: PROBE, status: 'connected' });
    for (let i = 0; i < 50 && (await vault.entry('probe_region')) === undefined; i++) await settle(5);
    expect(await vault.entry('probe_region')).toMatchObject({ owner: HUB_ACTOR, origin: { systems: ['probe'] } });

    await built.hooks?.work?.pre?.();
    r.bus.publish('catalog.changed', { fns: [fnNeeding('code/d', [{ name: 'd_region', secret: false }])], removed: [], added: [QualifiedName.parse('code/d')] });
    await settle(20);
    expect(await vault.entry('d_region')).toBeUndefined();
  });
});

describe('the vault module on the system link', () => {
  it('reads the values the system\'s grant names, for its own unsettled run or none', async () => {
    const { r, built, handlers } = await world();
    await built.hooks?.work?.up?.();
    await built.services.declare({ name: 'region', secret: false, value: 'eu-west-1' }, await built.services.asker(ADA));
    await built.services.declare({ name: 'zone', secret: false, value: 'b' }, await built.services.asker(ADA));
    await expect(handlers['vaultRead']?.({ data: { names: ['region'] }, link })).resolves.toMatchObject({ values: { region: 'eu-west-1' } });
    // a name outside the grant is refused as the vault's own code
    await expect(handlers['vaultRead']?.({ data: { names: ['zone'] }, link })).rejects.toMatchObject({ status: 403, code: 'VAULT_NOT_GRANTED' });

    const runs = r.store.table('runs');
    await runs.insert(makeRun({ id: RunId.parse('run_theirs'), fn: QualifiedName.parse('other/x'), turn: 'trn_1', actor: ADA, status: 'running' }));
    await runs.insert(makeRun({ id: RunId.parse('run_done'), fn: QualifiedName.parse('probe/x'), turn: 'trn_1', actor: ADA, status: 'done' }));
    await expect(handlers['vaultRead']?.({ data: { names: ['region'], run: RunId.parse('run_none') }, link })).rejects.toMatchObject({ status: 403, code: 'NOT_YOUR_RUN' });
    await expect(handlers['vaultRead']?.({ data: { names: ['region'], run: RunId.parse('run_theirs') }, link })).rejects.toMatchObject({ status: 403, code: 'NOT_YOUR_RUN' });
    await expect(handlers['vaultRead']?.({ data: { names: ['region'], run: RunId.parse('run_done') }, link })).rejects.toMatchObject({ status: 403, code: 'RUN_SETTLED' });
    await built.hooks?.work?.pre?.();
  });
});

describe('the vault service the module serves', () => {
  it('sets the shared value a plain declaration brings when only a person\'s value is kept', async () => {
    const { built } = await world();
    const vault = built.services;
    const ada = await vault.asker(ADA);
    await vault.declare({ name: 'city', secret: false, per: 'either' }, ada);
    await vault.set({ name: 'city', target: 'mine', value: 'Oslo' }, ada);
    const view = await vault.declare({ name: 'city', secret: false, value: 'Bergen' }, ada);
    expect(view.shared).toMatchObject({ set: true, value: 'Bergen' });
  });

  it('answers the requests for a host an admin then adds, and keeps the others', async () => {
    const { r, built } = await world();
    const vault = built.services;
    const ada = await vault.asker(ADA);
    await vault.declare({ name: 'api_key', hosts: ['api.example.com'] }, ada);
    await r.store.table('vaultEntries').update('api_key', {
      hostRequests: [{ host: 'new.example.com', status: 'pending', by: ADA, at: 1 }, { host: 'other.example.com', status: 'pending', by: ADA, at: 1 }],
    });
    const shared = await vault.share({ name: 'api_key', hosts: ['api.example.com', 'NEW.example.com'] }, ada);
    expect(shared.hosts).toEqual(['api.example.com', 'new.example.com']);
    expect((await vault.entry('api_key'))?.hostRequests?.map((request) => request.host)).toEqual(['other.example.com']);
  });

  it('reads with `*` what its run\'s fn needs, and leaves an optional need with no value out', async () => {
    const { r, built } = await world();
    const vault = built.services;
    await vault.declare({ name: 'region', secret: false, value: 'eu' }, await vault.asker(ADA));
    await vault.declare({ name: 'zone', secret: false }, await vault.asker(ADA));
    await r.store.table('fns').put(fnNeeding('probe/sync', [{ name: 'region', secret: false }, { name: 'zone', secret: false, optional: true }]));
    await r.store.table('runs').insert(makeRun({ id: RunId.parse('run_sync'), fn: QualifiedName.parse('probe/sync'), turn: 'trn_1', actor: ADA, status: 'running' }));
    const read = await vault.read({ system: PROBE, grant: ['*'], names: ['region', 'zone'], run: RunId.parse('run_sync') });
    expect(read.values).toEqual({ region: 'eu' });
    expect(read).toMatchObject({ missing: { zone: 'no shared value' } });
  });
});

describe('the vault service\'s refusals', () => {
  it('refuses what an entry\'s kind of value, its rules and its values don\'t allow, saying why', async () => {
    const { r, built } = await world();
    const vault = built.services;
    const ben = ActorId.parse('act_ben');
    await r.store.table('actors').insert({ id: ben, kind: 'user', name: 'Ben', about: '', email: 'ben@example.com', role: 'member', createdAt: 1, disabled: false });
    const ada = await vault.asker(ADA);
    await expect(vault.get('nope', ada)).rejects.toMatchObject({ status: 404, code: 'VAULT_NOT_FOUND' });
    await vault.declare({ name: 'team_key', per: 'shared' }, ada);
    await vault.declare({ name: 'own_key', per: 'person' }, ada);
    await expect(vault.set({ name: 'team_key', target: 'mine', value: 'abcd-1234-efgh' }, ada)).rejects.toMatchObject({ status: 400, code: 'VAULT_NO_OWN_VALUE' });
    await expect(vault.set({ name: 'own_key', target: 'shared', value: 'abcd-1234-efgh' }, ada)).rejects.toMatchObject({ status: 400, code: 'VAULT_NO_SHARED_VALUE' });
    await expect(vault.reveal('team_key', 'shared', ada)).rejects.toMatchObject({ status: 404, code: 'VAULT_NO_VALUE' });
    await expect(vault.decideHost({ name: 'team_key', host: 'api.example.com', allow: false }, ada)).rejects.toMatchObject({ status: 404, code: 'VAULT_NO_HOST_REQUEST' });
    // Ben neither owns it nor is an admin: he changes no rules and reads no audit
    const asBen = await vault.asker(ben);
    await expect(vault.share({ name: 'team_key', label: 'Team' }, asBen)).rejects.toMatchObject({ status: 403, code: 'VAULT_NOT_ALLOWED' });
    await expect(vault.uses({ name: 'team_key' }, asBen)).rejects.toMatchObject({ status: 403, code: 'VAULT_NOT_ALLOWED' });
    // a need of another kind of value leaves the entry as it is
    await vault.ensureNeeds([{ name: 'team_key', type: { name: 'obj', props: { key: { type: { name: 'text' } } } } }], { owner: ADA, system: PROBE });
    expect((await vault.entry('team_key'))?.origin.systems ?? []).toEqual([]);
  });

  it('says why a fn can\'t run for a person, and finds nothing in a call with no placeholders', async () => {
    const { built } = await world();
    const vault = built.services;
    await vault.declare({ name: 'own_key', per: 'person' }, await vault.asker(ADA));
    await expect(vault.unavailable(fnNeeding('code/a', [{ name: 'own_key' }]), ADA)).resolves.toMatch(/set your own value on the Vault page/);
    await expect(vault.unavailable(fnNeeding('code/b', [{ name: 'missing_key' }]), ADA)).resolves.toMatch(/isn't in the vault yet/);
    await expect(vault.callProblem({ text: 'no placeholders here' }, ADA, QualifiedName.parse('code/a'))).resolves.toBeUndefined();
  });

  it('refuses a read of an entry that isn\'t there, or a secret to a host not on its list', async () => {
    const { built } = await world();
    const vault = built.services;
    await vault.declare({ name: 'api_key', hosts: ['api.example.com'] }, await vault.asker(ADA));
    await expect(vault.read({ system: PROBE, grant: ['*'], names: ['nope'] })).rejects.toMatchObject({ code: 'not-found' });
    await expect(vault.read({ system: PROBE, grant: ['api_key'], names: ['api_key'], host: 'evil.example.com' })).rejects.toMatchObject({ code: 'host' });
    await expect(vault.read({ system: PROBE, grant: ['api_key'], names: ['api_key'], host: 'api.example.com' })).rejects.toMatchObject({ code: 'no-value' });
  });
});
