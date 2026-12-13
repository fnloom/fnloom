/**
 * The update service's control channel and page beyond the main install flow (`service.test.ts`): the commands an
 * installer sends during a rolling handover (health, activate, move a run, drain, finish), the channel's own checks
 * (an unknown command, a bad or too-small token, the hub's own drain, a finished update, a key sent again, a dry run),
 * people's questions and notes, probes, release notes, the chat status, going back and restarting without a launcher,
 * clean-ups run later, automatic installs that wait for a person, and a cluster's leftovers. Notifications fail on
 * purpose in places: a person who can't be told never stops an update.
 */
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { FRONT_DOOR_PROTOCOL, mintId, type ActorId, type Json, type RunId, type UpdateActivityItem, type UpdateCapability, type UpdateRecord, type UserActor } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { NotificationInput } from '../chat/index.ts';
import type { DataStep } from '../store/hub-meta.ts';
import { memoryLog, testStore } from '../testing.ts';
import type { HubDrain } from './drain.ts';
import type { UpdatePolicy } from './policy.ts';
import { UpdateService, type UpdateServiceOptions } from './service.ts';
import { packTarGz } from './tar.ts';
import { loadControlKey, mintToken } from './tokens.ts';
import { serveControl } from './wire.ts';

const pair = generateKeyPairSync('ed25519');
const KEY = { keyId: 'cov-key', publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString() };
const temp = (name: string): string => mkdtempSync(join(tmpdir(), `fnloom-${name}-`));
const signedFile = (path: string, bytes: Buffer): void => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, bytes); writeFileSync(`${path}.sig`, sign(null, bytes, pair.privateKey).toString('base64')); };
const hashes = (bytes: Buffer) => ({ size: bytes.length, sha512: createHash('sha512').update(bytes).digest('base64') });

/** A feed folder offering `version` (signed), with a blocking before-action and one for after. */
function feed(version: string): string {
  const dir = temp('cov-feed');
  const bundle = temp('cov-bundle');
  writeFileSync(join(bundle, 'runtime.json'), JSON.stringify({ format: 1, version }));
  const tar = packTarGz(bundle);
  writeFileSync(join(dir, 'runtime.tar.gz'), tar);
  writeFileSync(join(dir, 'updater.mjs'), 'export {};');
  const manifest = {
    format: 1, product: 'fnloom', version, channel: 'stable', date: 'x', keyId: KEY.keyId, notes: { title: 'Shiny things' },
    update: {
      fromAtLeast: '1.0.0', rolling: true, frontendRefresh: 'required', apiEpoch: 1, apiAccepts: [1], schema: { epoch: 1, readsFrom: 0, minReader: 1 }, systems: { protocol: { min: 1, max: 2 } },
      runtime: { nodeRange: '>=22' }, actions: [{ id: 'after', when: 'after', who: 'admin', text: 'Look around.' }, { id: 'export', when: 'before', who: 'admin', blocking: true, text: 'Export your old notes.' }],
      destructive: [{ id: 'd', what: 'Old notes go.' }],
    },
    artifacts: [
      { id: `runtime-${process.platform}-${process.arch}`, name: 'runtime.tar.gz', url: pathToFileURL(join(dir, 'runtime.tar.gz')).href, ...hashes(tar) },
      { id: 'updater', name: 'updater.mjs', url: pathToFileURL(join(dir, 'updater.mjs')).href, ...hashes(Buffer.from('export {};')) },
    ],
  };
  signedFile(join(dir, 'releases', version, 'manifest.json'), Buffer.from(JSON.stringify(manifest)));
  signedFile(join(dir, 'channels', 'stable.json'), Buffer.from(JSON.stringify({ format: 1, channel: 'stable', latest: version, versions: [{ version, date: 'x', fromAtLeast: '1.0.0', rolling: true, frontendRefresh: 'required', destructive: true, actions: 2, title: version }], generatedAt: 'x' })));
  return pathToFileURL(dir).href;
}

const ADMIN = mintId('actor');
const OTHER = mintId('actor');
const HUB_ACTOR = mintId('actor');

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of closers.splice(0)) await close(); });

/** A stand-in handover drain: what it was asked, and whether it drains now. */
function fakeDrain() {
  const did: string[] = [];
  const state: { draining: boolean; update: string | undefined; movable: boolean } = { draining: false, update: undefined, movable: true };
  const items: UpdateActivityItem[] = [{ kind: 'run', id: 'run_x', label: 'shop/order', stoppable: true, movable: true }];
  const drain = {
    get draining() { return state.draining; },
    get update() { return state.update; },
    start: (input: { update: string; version: string; refresh: string; to?: string }) => { did.push(`start ${input.update} ${input.version} ${input.refresh} ${input.to ?? '-'}`); state.draining = true; state.update = input.update; },
    cancel: () => { did.push('cancel'); state.draining = false; },
    status: () => Promise.resolve({ draining: true, settled: false, left: 1, since: 7, items, moved: { windows: 1, systems: 0, runs: 2 } }),
    handOver: (run: RunId, to?: string) => { did.push(`handOver ${run} ${to ?? '-'}`); return Promise.resolve(state.movable); },
    finish: (by: ActorId) => { did.push(`finish ${by}`); return Promise.resolve({ moved: 1, stopped: 2 }); },
  };
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the service reads only these members of its drain
  return { drain: drain as unknown as HubDrain, did, state, items };
}

interface HubOptions {
  readonly extra?: Partial<UpdateServiceOptions>;
  readonly settings?: Partial<UpdateServiceOptions['settings']>;
  readonly notify?: (input: NotificationInput) => Promise<unknown>;
  readonly feedUrl?: string;
}

async function hub(options: HubOptions = {}) {
  const data = temp('cov-data');
  const store = await testStore();
  const { log, records } = memoryLog();
  const clock = { now: 1_800_000_000_000 };
  const notified: NotificationInput[] = [];
  const intake = { isHeld: false, hold() { this.isHeld = true; }, resume() { this.isHeld = false; }, held() { return this.isHeld; } };
  const cancelled: RunId[] = [];
  for (const [id, role] of [[ADMIN, 'admin'], [OTHER, 'member']] as const) {
    const actor: UserActor = { id, kind: 'user', name: id, about: '', email: `${id}@example.com`, role, createdAt: 1, disabled: false };
    await store.table('actors').insert(actor);
  }
  const updates = new UpdateService({
    store, log, clock: () => clock.now, data, version: '1.0.0', boot: 'boot_cov', intake,
    settings: { baseUrl: options.feedUrl ?? 'file:///nowhere', keysFile: '', checkEvery: 60_000, drainSoft: 1_000, holdFor: 5_000, controlPath: '', launcher: '', ...options.settings },
    notify: options.notify ?? ((input) => { notified.push(input); return Promise.resolve(); }),
    checkType: () => Promise.resolve([]),
    cancelRun: (run) => { cancelled.push(run); return Promise.resolve(); },
    backup: undefined,
    facts: () => Promise.resolve({ hub: { version: '1.0.0', steps: [], driver: 'sqlite', node: process.versions.node, platform: process.platform, arch: process.arch, launcher: false, deployment: 'machine' }, systems: [], extensions: [], settings: ['FNLOOM_X'] }),
    keys: [KEY],
    ...options.extra,
  });
  await updates.start();
  closers.push(() => updates.stop());
  return { updates, store, data, records, notified, intake, cancelled, clock };
}

/** An update under way (or `state`), with a stored plan, and a token for it with `caps`. */
async function underWay(h: Awaited<ReturnType<typeof hub>>, caps: readonly UpdateCapability[], fields: Partial<UpdateRecord> = {}) {
  const id = `upd_${mintId('run').slice(4)}`;
  mkdirSync(join(h.data, 'updates', id), { recursive: true });
  const combined = { to: '1.1.0', actions: [{ id: 'after', when: 'after', who: 'admin', text: 'Look around.' }], destructive: [], migrations: [], frontendRefresh: 'soft' };
  writeFileSync(join(h.data, 'updates', id, 'plan.json'), JSON.stringify({ update: id, from: '1.0.0', to: '1.1.0', combined, artifacts: [], manifestSha256: 'm', dryRun: false, timeouts: { drainSoft: 1, drainHard: 2, start: 1, ready: 1 } }));
  const row: UpdateRecord = { id, from: '1.0.0', to: '1.1.0', path: ['1.1.0'], state: 'stopping', rolling: true, by: ADMIN, startedAt: h.clock.now, dryRun: false, log: [], ...fields };
  await h.store.table('updates').insert(row);
  const token = h.updates.mint(id, caps, h.clock.now + 600_000);
  const send = async (command: string, args: Record<string, Json> = {}, more: { key?: string; dryRun?: boolean; token?: string } = {}) => {
    const response = await h.updates.handle({ id: '1', token: more.token ?? token, command, args, dryRun: more.dryRun ?? false, ...(more.key === undefined ? {} : { key: more.key }) });
    if (!response.ok) throw Object.assign(new Error(response.error.message), { code: response.error.code });
    return response.result;
  };
  return { id, token, send };
}

const REPORT: Json = {
  format: 1, checker: '1.1.0', from: '1.0.0', to: '1.1.0', path: ['1.1.0'], at: 'x', took: 1, verdict: 'pass', rolling: true, frontendRefresh: 'soft',
  estimate: { downloadBytes: 1, migrationSeconds: 0, downtimeSeconds: 0 }, items: [],
};

describe('a rolling handover on the control channel', () => {
  it('says which role this hub plays, and makes a standby hub active', async () => {
    const { drain, state } = fakeDrain();
    let standby = true;
    let activated = 0;
    const h = await hub({ extra: { handover: { frontDoor: true, drain, standby: () => standby, activate: () => { activated += 1; standby = false; return Promise.resolve(); }, hubActor: HUB_ACTOR } } });
    const { id, send } = await underWay(h, ['read', 'instances']);
    expect(await send('instance.health')).toEqual({ ok: true, version: '1.0.0', boot: 'boot_cov', role: 'standby', draining: false });
    expect(await send('hub.activate')).toEqual({ active: true });
    expect(activated).toBe(1);
    expect(await send('instance.health')).toMatchObject({ role: 'active', draining: false });
    state.draining = true;
    expect(await send('instance.health')).toMatchObject({ role: 'draining', draining: true });
    await expect(send('hub.activate')).rejects.toMatchObject({ code: 'DRAINING' });
    expect((await h.store.table('updates').get(id))?.log.map((l) => l.text)).toContain('fnloom 1.0.0 took over new work.');
    expect(await send('instances.list')).toEqual([{ id: 'boot_cov', version: '1.0.0', pid: process.pid, role: 'active' }]);
    expect(await send('policy.read')).toMatchObject({ drainSoft: 1_000 });
    expect(await send('update.heartbeat')).toEqual({ ok: true });
    // the facts say this hub is behind the front door, and name the settings it reads
    expect(await send('facts.read')).toMatchObject({ hub: { launcher: false, deployment: 'machine', frontDoorProtocol: FRONT_DOOR_PROTOCOL }, settings: ['FNLOOM_X'], activity: { runs: 1 } });
  });

  it('hands runs over, drains toward the new hub, reports the drain, and finishes it', async () => {
    const { drain, did, state } = fakeDrain();
    const h = await hub({ extra: { handover: { frontDoor: true, drain, standby: () => false, activate: () => Promise.resolve(), hubActor: HUB_ACTOR } } });
    const { id, send } = await underWay(h, ['read', 'intake', 'drain'], { by: 'automatically' });
    const run = mintId('run');
    await expect(send('run.handover', {})).rejects.toMatchObject({ code: 'NO_RUN' });
    expect(await send('run.handover', { run, to: 'boot_next' })).toEqual({ moved: true });
    // not draining: nothing to finish, and the status is this hub's own work
    expect(await send('drain.finish')).toEqual({ moved: 0, stopped: 0 });
    expect(await send('drain.start', {})).toEqual({ started: true });
    expect(await send('drain.status')).toEqual({ settled: true, left: 0, since: h.clock.now });
    expect(await send('drain.start', { mode: 'handover', to: 'boot_next' })).toEqual({ started: true });
    expect(await send('drain.status')).toEqual({ settled: false, left: 1, since: 7, items: [{ kind: 'run', id: 'run_x', label: 'shop/order', stoppable: true, movable: true }], moved: { windows: 1, systems: 0, runs: 2 } });
    // an update nobody started by hand: the hub's own actor stops what can't move
    expect(await send('drain.finish')).toEqual({ moved: 1, stopped: 2 });
    expect(await send('drain.finish', { by: OTHER })).toEqual({ moved: 1, stopped: 2 });
    expect(did).toEqual([`handOver ${run} boot_next`, `start ${id} 1.1.0 soft boot_next`, `finish ${HUB_ACTOR}`, `finish ${OTHER}`]);
    // the page's activity and its Move now / Finish now go to the drain
    expect(await h.updates.activity()).toHaveLength(1);
    await h.updates.moveWork(run);
    state.movable = false;
    await expect(h.updates.moveWork(run)).rejects.toMatchObject({ code: 'NOT_MOVABLE' });
    await h.updates.finishDrain(ADMIN);
    expect(did.slice(-3)).toEqual([`handOver ${run} -`, `handOver ${run} -`, `finish ${ADMIN}`]);
    // the update came back to this hub: the drain ends and it takes work again
    expect(await send('intake.hold', { what: 'runs' })).toEqual({ held: true });
    expect(h.intake.held()).toBe(true);
    expect(await send('intake.resume')).toEqual({ held: false });
    expect(did.at(-1)).toBe('cancel');
    expect((await h.store.table('updates').get(id))?.log.map((l) => l.text)).toEqual(expect.arrayContaining(['This version took its work back.', 'fnloom 1.0.0 is handing its work to 1.1.0.']));
  });

  it('without a handover, says what it can’t do', async () => {
    const h = await hub();
    const { send } = await underWay(h, ['read', 'instances', 'intake', 'drain']);
    await expect(send('hub.activate')).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    await expect(send('run.handover', { run: mintId('run') })).rejects.toMatchObject({ code: 'NO_RUN' });
    await expect(send('drain.start', { mode: 'handover' })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    await expect(h.updates.moveWork(mintId('run'))).rejects.toMatchObject({ code: 'NOT_UPDATING' });
    await expect(h.updates.finishDrain(ADMIN)).rejects.toMatchObject({ code: 'NOT_UPDATING' });
    expect(await send('instance.health')).toMatchObject({ role: 'active' });
  });
});

describe('the control channel’s own checks', () => {
  it('refuses an unknown command, a bad token, the hub’s own commands, a missing capability and an unknown update', async () => {
    const h = await hub();
    const { send } = await underWay(h, ['read']);
    await expect(send('nonsense.do')).rejects.toMatchObject({ code: 'UNKNOWN_COMMAND' });
    await expect(send('instance.start')).rejects.toMatchObject({ code: 'UNKNOWN_COMMAND' });
    await expect(send('plan.read', {}, { token: 'not-a-token' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(send('hub.drain')).rejects.toThrow("only the hub's own tools");
    await expect(send('intake.hold')).rejects.toThrow('it needs intake');
    const stray = h.updates.mint('upd_gone', ['read'], h.clock.now + 60_000);
    await expect(send('plan.read', {}, { token: stray })).rejects.toMatchObject({ code: 'NO_UPDATE' });
    // a refused command is audited
    const audit = (await h.store.table('updateCommands').find({ limit: 10 })).items;
    expect(audit.some((c) => c.command === 'intake.hold' && !c.ok)).toBe(true);
  });

  it('drains for a deployment’s stop with the hub’s own token, answering at once when nothing runs', async () => {
    const h = await hub();
    const token = mintToken(loadControlKey(h.data).privateKey, { update: 'deploy', caps: ['drain'], iat: h.clock.now, exp: h.clock.now + 60_000, hub: true });
    const response = await h.updates.handle({ id: 'd', token, command: 'hub.drain', args: { wait: 5_000 }, dryRun: false });
    expect(response).toEqual({ id: 'd', ok: true, result: { settled: true, left: 0 } });
    expect(h.intake.held()).toBe(true);
  });

  it('answers a finished update only reads, a key sent again with its stored result, and a dry run only describes', async () => {
    const h = await hub();
    const done = await underWay(h, ['read', 'progress', 'intake'], { state: 'done' });
    expect(await done.send('plan.read')).toMatchObject({ to: '1.1.0' });
    await expect(done.send('intake.hold')).rejects.toMatchObject({ code: 'FINISHED' });
    const open = await underWay(h, ['read', 'intake', 'progress']);
    expect(await open.send('intake.hold', { what: 'runs' }, { key: 'k:1' })).toEqual({ held: true });
    // the same key again: the stored answer, nothing runs twice
    expect(await open.send('intake.hold', { what: 'other' }, { key: 'k:1' })).toEqual({ held: true });
    expect(await open.send('intake.resume', {}, { dryRun: true })).toEqual({ dryRun: true, would: 'intake.resume', args: {} });
    expect(h.intake.held()).toBe(true);
    // the update ends: its holds go, and the hub takes work again
    expect(await open.send('update.finish', { state: 'exploded', outcome: '' })).toEqual({ ok: true });
    expect((await h.store.table('updates').get(open.id))?.state).toBe('failed');
    expect(h.intake.held()).toBe(false);
  });
});

describe('people, progress and backups on the control channel', () => {
  it('asks the admins, the person who started it or someone named, and tells them even when a note can’t be sent', async () => {
    const tried: string[] = [];
    const h = await hub({ notify: (input) => { tried.push(`${input.user}:${input.title}`); return Promise.reject(new Error('inbox down')); } });
    const auto = await underWay(h, ['read', 'ask', 'progress'], { by: 'automatically' });
    const asked = z.object({ id: z.string() }).parse(await auto.send('person.ask', { title: 'Go ahead?', type: { name: 'boolean' } }));
    expect(tried).toEqual([`${ADMIN}:Go ahead?`]);
    expect(await h.store.table('updates').get(auto.id)).toMatchObject({ state: 'asking', step: 'Go ahead?' });
    expect(await auto.send('person.answer', { ask: asked.id })).toEqual({ status: 'open' });
    await h.updates.answer(asked.id, true, ADMIN);
    expect(await auto.send('person.answer', { ask: asked.id })).toEqual({ status: 'answered', answer: true });
    await expect(auto.send('person.answer', { ask: 'ask_nope' })).rejects.toMatchObject({ code: 'NO_QUESTION' });
    await auto.send('person.ask', { title: 'For you', to: OTHER, why: 'Because.', type: { name: 'boolean' } });
    expect(tried.at(-1)).toBe(`${OTHER}:For you`);
    expect(await auto.send('person.notify', { title: 'Hello', text: 'All fine.' })).toEqual({ sent: 1 });
    expect(await auto.send('person.notify')).toEqual({ sent: 1 });
    // the update ends: open questions are cancelled, and the people are told (the note fails, the update doesn't)
    expect(await auto.send('update.finish', { state: 'done', outcome: 'Done.' })).toEqual({ ok: true });
    const asks = (await h.store.table('updateAsks').find({ limit: 10 })).items;
    expect(asks.find((a) => a.title === 'For you')?.status).toBe('cancelled');
    // what to do after it is listed (its note failed too)
    expect((await h.store.table('updateActions').get('1.1.0:after'))?.status).toBe('open');
    expect(tried).toContain(`${ADMIN}:Something to do after the update`);
  });

  it('records progress, a check report, and the backups it has (none made without a way to make one)', async () => {
    const h = await hub();
    const { id, send } = await underWay(h, ['read', 'progress', 'backup', 'instances']);
    expect(await send('progress.report', { step: 'stage', report: REPORT })).toEqual({ ok: true });
    expect(await h.store.table('updates').get(id)).toMatchObject({ state: 'downloading', step: 'Downloading and checking the new version', report: { verdict: 'pass' } });
    await send('progress.report', { step: 'custom-step', message: 'Doing my own thing' });
    expect(await h.store.table('updates').get(id)).toMatchObject({ state: 'downloading', step: 'Doing my own thing' });
    expect(await send('backup.list')).toEqual([]);
    mkdirSync(join(h.data, 'backups'));
    writeFileSync(join(h.data, 'backups', 'a.sqlite'), 'x');
    writeFileSync(join(h.data, 'backups', 'notes.txt'), 'x');
    expect(await send('backup.list')).toEqual(['a.sqlite']);
    expect(await send('backup.make')).toEqual({ made: false, why: 'This database is backed up by its deployment.' });
    await expect(send('runtime.stage', { version: '9.9.9' })).rejects.toMatchObject({ code: 'NOT_IN_MANIFEST' });
  });

  it('on a container platform leaves staging to the platform', async () => {
    const h = await hub({ settings: { platform: 'kubernetes' } });
    const { send } = await underWay(h, ['read', 'instances']);
    expect(await send('runtime.stage')).toEqual({ path: 'platform', version: '1.1.0' });
  });
});

describe('what the hub answers about itself', () => {
  it('answers probes: the schema rows, the database size, a refused table, a table it lacks, and counts', async () => {
    const h = await hub();
    expect(await h.updates.probe({ id: 'm', op: 'meta', timeoutMs: 100 })).toMatchObject({ id: 'm', ok: true });
    expect(await h.updates.probe({ id: 's', op: 'size', timeoutMs: 100 })).toEqual({ id: 's', ok: true, value: 0 });
    writeFileSync(join(h.data, 'hub.sqlite'), 'abc');
    expect(await h.updates.probe({ id: 's', op: 'size', timeoutMs: 100 })).toEqual({ id: 's', ok: true, value: 3 });
    expect(await h.updates.probe({ id: 'x', op: 'count', table: 'secrets', timeoutMs: 100 })).toEqual({ id: 'x', ok: false, error: "secrets can't be read by an update" });
    expect(await h.updates.probe({ id: 'n', op: 'count', table: 'noSuchTable', timeoutMs: 100 })).toEqual({ id: 'n', ok: true, value: 0 });
    expect(await h.updates.probe({ id: 'n', op: 'exists', table: 'noSuchTable', timeoutMs: 100 })).toEqual({ id: 'n', ok: true, value: false });
    expect(await h.updates.probe({ id: 'c', op: 'count', table: 'actors', timeoutMs: 1_000 })).toEqual({ id: 'c', ok: true, value: 2 });
    expect(await h.updates.probe({ id: 'e', op: 'exists', table: 'runs', timeoutMs: 1_000 })).toEqual({ id: 'e', ok: true, value: false });
    expect((await h.updates.facts()).data.dbBytes).toBe(3);
  });

  it('keeps the release notes it found, by version or since one, skipping a file it can’t read', async () => {
    const h = await hub({ feedUrl: feed('1.1.0') });
    expect(h.updates.notes({})).toEqual({ notes: [] });
    await h.updates.check(true);
    writeFileSync(join(h.data, 'updates', 'manifests', 'broken.json'), '{');
    expect(h.updates.notes({ version: '1.1.0' }).notes.map((n) => n.notes.title)).toEqual(['Shiny things']);
    expect(h.updates.notes({ since: '1.0.0' }).notes.map((n) => n.version)).toEqual(['1.1.0']);
    expect(h.updates.notes({ since: '1.0.0', version: '1.0.5' }).notes).toEqual([]);
    expect(h.updates.notes({ since: '1.1.0' }).notes).toEqual([]);
  });

  it('tells admins in chat what was found and how the last update ended; others only the version', async () => {
    const h = await hub({ feedUrl: feed('1.1.0') });
    await h.updates.check(true);
    await h.store.table('updates').insert({ id: 'upd_old', from: '0.9.0', to: '1.0.0', path: ['1.0.0'], state: 'done', rolling: false, by: ADMIN, startedAt: 1, endedAt: 2, outcome: 'Updated.', dryRun: false, log: [] });
    await h.store.table('updates').insert({ id: 'upd_now', from: '1.0.0', to: '1.1.0', path: ['1.1.0'], state: 'stopping', step: 'Letting running work finish', rolling: false, by: ADMIN, startedAt: 3, dryRun: false, log: [] });
    const admin = await h.updates.status(true);
    expect(admin).toMatchObject({
      version: '1.0.0', automatic: false, actions: ['Export your old notes.'],
      available: { version: '1.1.0', title: 'Shiny things', installsWithoutStop: false, windowsReload: true, changesData: true },
      inProgress: { to: '1.1.0', step: 'Letting running work finish' }, last: { from: '0.9.0', to: '1.0.0', at: 2, outcome: 'Updated.' },
    });
    const member = await h.updates.status(false);
    expect(member.available).toBeUndefined();
    expect(member.actions).toEqual([]);
    // a blocking before-action can't be skipped, only done
    await expect(h.updates.actionDone('1.1.0:export', true, ADMIN)).rejects.toMatchObject({ code: 'BLOCKING' });
    await expect(h.updates.actionDone('nope', false, ADMIN)).rejects.toMatchObject({ code: 'NO_ACTION' });
    await h.updates.actionDone('1.1.0:export', false, ADMIN);
    expect((await h.updates.status(true)).actions).toEqual([]);
  });

  it('without a launcher, can’t restart, go back or restore, and says so', async () => {
    const h = await hub();
    expect(h.updates.canRestart()).toBe(false);
    expect(() => { h.updates.restart('extension installed'); }).toThrow('start itself again');
    await expect(h.updates.rollback(ADMIN)).rejects.toMatchObject({ code: 'NO_LAUNCHER' });
    await expect(h.updates.restore(ADMIN)).rejects.toMatchObject({ code: 'NO_LAUNCHER' });
    expect((await h.updates.view()).install).toMatchObject({ ok: false });
    await expect(h.updates.answer('ask_nope', true, ADMIN)).rejects.toMatchObject({ code: 'NO_QUESTION' });
    await expect(h.updates.decide('upd_nope', { approved: true, by: ADMIN })).rejects.toMatchObject({ code: 'NOT_PENDING' });
    await expect(h.updates.setSettings({ quietHours: { start: '01:00', end: '02:00', timeZone: 'Mars/Olympus' } })).rejects.toMatchObject({ code: 'UNKNOWN_TIME_ZONE' });
    await expect(h.updates.checkCompatibility()).rejects.toMatchObject({ code: 'NOTHING_FOUND' });
  });

  it('with a launcher, restarts a moment after it answers, and has nothing to go back to without an earlier version', async () => {
    const h = await hub({ settings: { launcher: join(temp('cov-nolauncher'), 'launcher.sock') } });
    expect(h.updates.canRestart()).toBe(true);
    h.updates.restart('extension installed');
    expect(h.records.some((r) => r.msg === 'hub.restart')).toBe(true);
    await expect(h.updates.rollback(ADMIN)).rejects.toMatchObject({ code: 'NO_PREVIOUS' });
    await expect(h.updates.restore(ADMIN)).rejects.toMatchObject({ code: 'NO_BACKUP' });
  });
});

describe('leftovers, clean-ups and automatic installs', () => {
  it('on a cluster, ends an update as interrupted only once its token can no longer work', async () => {
    const h = await hub({ settings: { platform: 'kubernetes' } });
    await h.store.table('updates').insert({ id: 'upd_fresh', from: '1.0.0', to: '1.1.0', path: [], state: 'stopping', rolling: false, by: ADMIN, startedAt: h.clock.now - 1_000, dryRun: false, log: [] });
    await h.store.table('updates').insert({ id: 'upd_stale', from: '1.0.0', to: '1.1.0', path: [], state: 'stopping', rolling: false, by: 'automatically', startedAt: h.clock.now - 10 * 3_600_000, dryRun: false, log: [] });
    await h.updates.reconcile();
    expect((await h.store.table('updates').get('upd_fresh'))?.state).toBe('stopping');
    expect((await h.store.table('updates').get('upd_stale'))?.state).toBe('interrupted');
    expect(h.notified.some((n) => n.user === ADMIN && n.title === "fnloom 1.1.0 wasn't installed")).toBe(true);
  });

  it('runs clean-ups later: an unknown one is dropped, one that fails is kept, and a contract step waits for a version that ran lately', async () => {
    let fail = true;
    const ran: string[] = [];
    const step = (id: string, kind: 'data' | 'contract'): DataStep => ({ header: { id, rev: 1, kind, since: '1.0.0' }, run: () => { ran.push(id); return Promise.resolve(1); } });
    const steps = [step('cov.move', 'data'), step('cov.drop', 'contract')];
    const h = await hub({
      extra: {
        steps: { list: () => steps, run: (list) => (fail && list[0]?.header.id === 'cov.move' ? Promise.reject(new Error('locked')) : Promise.all(list.map((s) => s.run())).then(() => Object.fromEntries(list.map((s) => [s.header.id, 1])))) },
        instances: () => Promise.resolve([]),
      },
    });
    const { send } = await underWay(h, ['read', 'migrate']);
    await h.store.meta.set('version:0.9.0', JSON.stringify({ version: '0.9.0', lastAt: h.clock.now }));
    await h.store.meta.set('version:junk', 'not json');
    await expect(send('hub.run_step', { step: 'cov.drop' })).rejects.toThrow('0.9.0 ran on this data in the last few minutes');
    expect(await send('later.schedule', { steps: ['cov.move', 'cov.drop'] })).toEqual({ scheduled: ['cov.move', 'cov.drop'] });
    // scheduled again: nothing is added twice
    expect(await send('later.schedule', { steps: ['cov.move'] })).toEqual({ scheduled: [] });
    await h.store.meta.set('updates.later', JSON.stringify([...z.array(z.unknown()).parse(JSON.parse(await h.store.meta.get('updates.later') ?? '[]')), { step: 'gone.step', update: 'u', since: '1.0.0', at: 0 }]));
    h.clock.now += 400_000;
    await h.updates.runLater();
    // past the probation, and the old version last ran before it: the contract step runs; the failing one stays
    expect(ran).toEqual(['cov.drop']);
    expect(h.records.some((r) => r.msg === 'updates.later.unknown')).toBe(true);
    expect(h.records.some((r) => r.msg === 'updates.later.failed')).toBe(true);
    fail = false;
    await h.updates.runLater();
    await h.updates.runLater();
    expect(ran).toEqual(['cov.drop', 'cov.move']);
  });

  it('with automatic installs on and no launcher, waits for a person and tells the admins once', async () => {
    const tried: string[] = [];
    const h = await hub({ feedUrl: feed('1.1.0'), notify: (input) => { tried.push(input.title); return Promise.reject(new Error('inbox down')); }, extra: { usage: () => Promise.reject(new Error('unknown')) } });
    await h.updates.autoTick();
    expect((await h.updates.view()).auto).toBeUndefined();
    await h.updates.setSettings({ autoInstall: true });
    await h.updates.check(true);
    expect(tried).toEqual(['fnloom 1.1.0 is ready', 'Before installing fnloom 1.1.0']);
    await h.updates.autoTick();
    await h.updates.autoTick();
    expect((await h.updates.view()).auto).toEqual({ waiting: 'Installing needs fnloom start (or the desktop app).' });
    expect(tried.filter((t) => t === 'fnloom 1.1.0 is waiting for you')).toHaveLength(1);
    expect(h.records.some((r) => r.msg === 'updates.notify.failed')).toBe(true);
    // an update under way: nothing more is decided
    await h.store.table('updates').insert({ id: 'upd_open', from: '1.0.0', to: '1.1.0', path: [], state: 'stopping', rolling: false, by: ADMIN, startedAt: 1, dryRun: false, log: [] });
    await h.updates.autoTick();
    expect((await h.updates.view()).auto).toEqual({ waiting: 'Installing needs fnloom start (or the desktop app).' });
  });
});

/** A control channel address for a stand-in launcher or peer hub. */
const pipe = (name: string): string => (process.platform === 'win32' ? `\\\\.\\pipe\\fnloom-cov-${name}-${String(Date.now())}-${String(Math.random()).slice(2)}` : join(temp(`cov-${name}`), 'c.sock'));

/** A stand-in control endpoint answering each command with `answer` (an Error is a refusal). */
async function endpoint(name: string, answer: (command: string, args: Record<string, Json>) => Json | Error) {
  const seen: string[] = [];
  const server = await serveControl(pipe(name), (request) => {
    seen.push(request.command);
    const result = answer(request.command, request.args);
    return Promise.resolve(result instanceof Error ? { id: request.id, ok: false, error: { code: 'FAILED', message: result.message } } : { id: request.id, ok: true, result });
  });
  closers.push(() => server.close());
  return { address: server.address, seen };
}

/** A policy that answers everything plainly, with `change` on top. */
function policyWith(change: Partial<UpdatePolicy> = {}): UpdatePolicy {
  return {
    name: 'cov', settings: () => ({ forced: {}, locked: { locked: [], by: 'IT' } }), allows: () => ({ ok: true }), window: () => ({ open: true }), capabilities: () => undefined,
    blockOnWarn: () => false, approval: () => ({ required: false, dryRunFirst: false }), requestApproval: () => Promise.resolve(), source: () => ({ extraKeys: [] }), ...change,
  };
}

describe('the old version draining beside this one', () => {
  it('shows its activity, moves a run to it and finishes it, through what the launcher says', async () => {
    const peer = await endpoint('peer', (command) => {
      if (command === 'drain.status') return { items: [{ kind: 'run', id: 'run_old', label: 'old work', stoppable: true }] };
      if (command === 'run.handover') return { moved: true };
      return { moved: 0, stopped: 0 };
    });
    const launcher = await endpoint('launcher', (command) => (command === 'launcher.instances' ? [{ role: 'active', control: 'x' }, { role: 'draining', control: peer.address }] : new Error('no')));
    const { drain } = fakeDrain();
    const h = await hub({ settings: { launcher: launcher.address }, extra: { handover: { frontDoor: true, drain, standby: () => false, activate: () => Promise.resolve(), hubActor: HUB_ACTOR } } });
    // no rolling update: this hub's own work
    expect(await h.updates.activity()).toEqual([]);
    await h.store.table('updates').insert({ id: 'upd_roll', from: '0.9.0', to: '1.0.0', path: [], state: 'starting', rolling: true, by: ADMIN, startedAt: h.clock.now, dryRun: false, log: [] });
    expect(await h.updates.activity()).toEqual([{ kind: 'run', id: 'run_old', label: 'old work', stoppable: true }]);
    await h.updates.moveWork(mintId('run'));
    await h.updates.finishDrain(ADMIN);
    expect(peer.seen).toEqual(['drain.status', 'run.handover', 'drain.finish']);
  });

  it('treats a run the old version won’t move, or a launcher it can’t ask, as nothing moving', async () => {
    const peer = await endpoint('peer2', (command) => (command === 'drain.status' ? { items: 'garbled' } : { moved: false }));
    let listed: Json | Error = [{ role: 'draining', control: peer.address }];
    const launcher = await endpoint('launcher2', () => listed);
    const { drain } = fakeDrain();
    const h = await hub({ settings: { launcher: launcher.address }, extra: { handover: { frontDoor: true, drain, standby: () => false, activate: () => Promise.resolve(), hubActor: HUB_ACTOR } } });
    await h.store.table('updates').insert({ id: 'upd_roll', from: '0.9.0', to: '1.0.0', path: [], state: 'starting', rolling: true, by: ADMIN, startedAt: h.clock.now, dryRun: false, log: [] });
    // a garbled answer: this hub's own work instead
    expect(await h.updates.activity()).toEqual([]);
    await expect(h.updates.moveWork(mintId('run'))).rejects.toMatchObject({ code: 'NOT_MOVABLE' });
    listed = [{ role: 'active', control: 'x' }];
    await expect(h.updates.finishDrain(ADMIN)).rejects.toMatchObject({ code: 'NOT_UPDATING' });
    listed = new Error('launcher is busy');
    await expect(h.updates.moveWork(mintId('run'))).rejects.toMatchObject({ code: 'NOT_UPDATING' });
  });
});

describe('installing against a launcher that can’t be reached', () => {
  it('refuses an update not found (twice in a row), and one whose blocking before-action is open', async () => {
    const h = await hub({ feedUrl: feed('1.1.0'), settings: { launcher: pipe('gone') } });
    await expect(h.updates.install({ version: '9.9.9', allowData: false, dryRun: false }, ADMIN)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(h.updates.install({ version: '9.9.9', allowData: false, dryRun: false }, ADMIN)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await h.updates.check(true);
    // an update the launcher can't be asked about stays as it is
    await h.store.table('updates').insert({ id: 'upd_unknown', from: '1.0.0', to: '1.1.0', path: [], state: 'done', rolling: false, by: ADMIN, startedAt: 1, dryRun: false, log: [] });
    await expect(h.updates.install({ version: '1.1.0', allowData: false, dryRun: false }, ADMIN)).rejects.toThrow('Before installing: Export your old notes.');
  });
});

describe('an organization’s policy', () => {
  it('backs up through a webhook, and says when the service failed or gave no id', async () => {
    const replies = [{ status: 200, body: '{"id":"snap-1"}' }, { status: 500, body: '' }, { status: 200, body: 'not json' }];
    const posted: string[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
      req.on('end', () => { posted.push(`${String(req.headers['x-org'] ?? '')} ${body}`); const reply = replies.shift() ?? { status: 500, body: '' }; res.writeHead(reply.status); res.end(reply.body); });
    });
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    closers.push(() => new Promise<void>((resolve) => { server.close(() => { resolve(); }); }));
    const address = server.address();
    const url = `http://127.0.0.1:${String(typeof address === 'object' && address !== null ? address.port : 0)}/backup`;
    const h = await hub({ extra: { policy: () => policyWith({ backup: () => ({ kind: 'webhook', url, headers: { 'x-org': 'acme' } }) }) } });
    const { id, send } = await underWay(h, ['read', 'backup']);
    expect(await send('backup.make')).toEqual({ made: true, file: 'snapshot snap-1' });
    expect((await h.store.table('updates').get(id))?.backup).toBe('snapshot snap-1');
    await expect(send('backup.make')).rejects.toMatchObject({ code: 'BACKUP_FAILED', message: 'the backup service answered 500' });
    await expect(send('backup.make')).rejects.toMatchObject({ code: 'BACKUP_FAILED', message: 'the backup service gave no backup id' });
    expect(posted[0]).toBe(`acme ${JSON.stringify({ update: id, from: '1.0.0', to: '1.1.0' })}`);
  });

  it('asks the admins to confirm a backup, even when they can’t be told', async () => {
    const h = await hub({ notify: () => Promise.reject(new Error('inbox down')), extra: { policy: () => policyWith({ backup: () => ({ kind: 'confirm' }) }) } });
    const { id, send } = await underWay(h, ['read', 'backup']);
    const made = z.object({ made: z.boolean(), confirm: z.string() }).parse(await send('backup.make'));
    expect(made.made).toBe(false);
    expect(await h.store.table('updates').get(id)).toMatchObject({ state: 'asking', step: 'Is there a backup of the database?' });
    await h.updates.answer(made.confirm, true, ADMIN);
    expect((await h.store.table('updates').get(id))?.backup).toMatch(/^confirmed by /);
  });

  it('decides automatic installs with the policy: a backup only a person confirms waits for them', async () => {
    const events: string[] = [];
    const h = await hub({ feedUrl: feed('1.1.0'), settings: { launcher: pipe('auto') }, extra: { usage: () => Promise.resolve({ idle: true, active: false }), policy: () => policyWith({ backup: () => ({ kind: 'confirm' }), record: (event) => { events.push(event.name); } }) } });
    await h.updates.setSettings({ autoInstall: true });
    await h.updates.check(true);
    await h.updates.actionDone('1.1.0:export', false, ADMIN);
    await h.updates.autoTick();
    // no checker could run (there is none in this release): it waits for the check
    const view = await h.updates.view();
    expect(view.auto?.waiting).toBeTypeOf('string');
    expect(view.policy).toMatchObject({ window: { open: true }, approval: false });
    expect(h.records.some((r) => r.msg === 'updates.auto.check.failed')).toBe(true);
  });

  it('reads nothing it can’t trust: a policy that fails checks nowhere and locks everything on the page', async () => {
    const broken = policyWith({
      settings: () => { throw new Error('unreadable'); }, source: () => { throw new Error('unreadable'); }, window: () => { throw new Error('unreadable'); },
      approval: () => { throw new Error('unreadable'); }, allows: () => { throw new Error('unreadable'); }, record: () => { throw new Error('unreadable'); },
    });
    const h = await hub({ feedUrl: feed('1.1.0'), extra: { policy: () => broken } });
    await h.updates.setSettings({ check: true });
    await h.updates.check(true);
    expect((await h.updates.view()).lastCheck).toMatchObject({ ok: false });
    const view = await h.updates.view();
    expect(view.policy?.window.open).toBe(false);
    expect(view.policy?.approval).toBe(true);
    expect(view.policy?.locked.locked).toContain('channel');
    expect(h.records.filter((r) => r.msg === 'updates.policy.failed').length).toBeGreaterThan(2);
    // the update's record still goes on when the policy's audit log fails
    const { send } = await underWay(h, ['read', 'progress']);
    await send('update.finish', { state: 'done', outcome: 'ok' });
    expect(h.records.some((r) => r.msg === 'updates.policy.record.failed')).toBe(true);
  });
});

describe('the facts a check gets', () => {
  it('names the hub’s FNLOOM settings when the hub gives none, and counts connected systems', async () => {
    const h = await hub({
      extra: {
        facts: () => Promise.resolve({
          hub: { version: '1.0.0', steps: [], driver: 'sqlite', node: process.versions.node, platform: process.platform, arch: process.arch, launcher: false, deployment: 'machine' },
          // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the facts count only whether each system is connected
          systems: [{ connected: true }, { connected: false }] as unknown as never[], extensions: [],
        }),
      },
    });
    const facts = await h.updates.facts();
    expect(facts.activity).toEqual({ runs: 0, systems: 1 });
    expect(facts.settings.every((name) => name.startsWith('FNLOOM_'))).toBe(true);
  });
});
