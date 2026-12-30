import { ApiError } from '@ayepi/core';
import { ActorId, MAIN_INSTANCE, mintId, QualifiedName, SystemName, TurnId, type LinkSession, type Manifest, type Run, type SystemGrants } from '@fnloom/core';
import { fn, g, system } from '@fnloom/sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { manifestFor } from '../catalog/fixtures.ts';
import { capabilityOf } from './grants.ts';
import { FakeSystem, linkRig, pairDirectly, type LinkRig } from './rig.ts';

const NOTES = SystemName.parse('notes');
const LINK: LinkSession = { system: NOTES, instance: MAIN_INSTANCE, boot: 'b1' };

const notes = system('notes', { description: 'Notes.' }).with({
  fns: {
    read: fn({ description: 'Read a note.', args: g.obj({ id: g.text() }), returns: g.text(), effects: { mode: 'read' } }),
    write: fn({ description: 'Write a note.', args: g.obj({ id: g.text() }), returns: g.bool(), effects: { mode: 'write' } }),
    wipe: fn({ description: 'Delete every note.', args: g.obj({}), returns: g.bool(), effects: { mode: 'delete' } }),
    peek: fn({ description: 'Read the projects table.', args: g.obj({}), returns: g.text(), effects: { mode: 'read', reads: [QualifiedName.parse('database/projects')] } }),
  },
});

let rig: LinkRig;
const started: LinkRig[] = [];
afterEach(async () => { for (const one of started.splice(0)) { await one.stop(); } });

/** A rig, stopped after the test. */
async function newRig(options: Parameters<typeof linkRig>[0] = {}): Promise<LinkRig> {
  rig = await linkRig(options);
  started.push(rig);
  return rig;
}

/** A rig enforcing grants, with notes connected and live, declaring `grants` (and, `change`d, more of its manifest). */
async function withGrants(grants: SystemGrants | undefined, pause = 50, change: (manifest: Manifest) => Manifest = (same) => same): Promise<Manifest> {
  await newRig({ review: { FNLOOM_GRANTS: 'enforce', FNLOOM_REFUSALS_PAUSE: pause } });
  const manifest = change({ ...await manifestFor(notes), ...(grants === undefined ? {} : { grants }) });
  const fake = new FakeSystem(rig.app, 'notes', manifest);
  await pairDirectly(rig, fake);
  await fake.start();
  return manifest;
}

/** A running run of a notes fn, as the hub keeps it. */
async function runOf(name: string): Promise<Run> {
  const id = mintId('run');
  const actor = ActorId.parse('act_admin');
  return rig.store.table('runs').insert({
    id, fn: QualifiedName.parse(`notes/${name}`), fnVersion: '1', kind: 'native', system: NOTES, root: id, turn: TurnId.parse('trn_1'), key: 'k', actor, caller: actor,
    args: {}, status: 'running', allowed: { cancel: true, pause: false, background: false }, cost: 0, totalCost: 0, priority: 'interactive', background: false,
    attempt: 1, errors: [], stateChanges: [], createdAt: rig.time.now,
  });
}

async function refused(promise: Promise<unknown>): Promise<string> {
  try { await promise; } catch (error) {
    if (error instanceof ApiError && error.status === 403) { return error.message; }
    throw error;
  }
  throw new Error('expected a refusal');
}

describe('capabilities', () => {
  it('maps endpoints to their capability, with the base needing none', () => {
    expect(capabilityOf('llm')).toBe('ai');
    expect(capabilityOf('stateSet')).toBe('state');
    expect(capabilityOf('progress')).toBeUndefined();
    expect(capabilityOf('manifest')).toBeUndefined();
  });

  it('gives a system that declares nothing the base only, and logs each refusal', async () => {
    await withGrants(undefined);
    await rig.grants.check(LINK, 'progress', {});
    expect(await refused(rig.grants.check(LINK, 'llm', {}))).toContain('ai capability');
    expect(await refused(rig.grants.check(LINK, 'stateGet', {}))).toContain('state capability');
    const page = await rig.store.table('refusals').find({ where: { system: NOTES }, order: [['at', 'desc']], limit: 10 });
    expect(page.items.map((r) => [r.rule, r.attempt])).toEqual(expect.arrayContaining([['capability', 'llm'], ['capability', 'stateGet']]));
  });

  it('only logs in log mode', async () => {
    await newRig({ review: { FNLOOM_GRANTS: 'log' } });
    await rig.grants.check(LINK, 'llm', {});
    expect(await rig.store.table('refusals').count({ system: NOTES })).toBe(1);
  });
});

describe('calls and modes', () => {
  it('lets a system call its own fns, and others only as declared', async () => {
    await withGrants({ hub: ['fns'], calls: [SystemName.parse('database')] });
    const parent = await runOf('write');
    await rig.grants.check(LINK, 'call', { parent: parent.id, fn: 'notes/read' });
    await rig.grants.check(LINK, 'call', { parent: parent.id, fn: 'database/query_run' });
    expect(await refused(rig.grants.check(LINK, 'call', { parent: parent.id, fn: 'fs/write' }))).toBe('it didn\'t declare that it calls fs/write');
  });

  // a saved program (a code or api fn) calls the fns its describe gave as deps, which were reviewed with it
  it('lets a run call what its fn declares as a dep', async () => {
    await withGrants({ hub: ['fns'] }, 50, (manifest) => ({ ...manifest, fns: manifest.fns.map((fn) => (fn.name === 'write' ? { ...fn, deps: [QualifiedName.parse('fs/write')] } : fn)) }));
    await rig.grants.check(LINK, 'call', { parent: (await runOf('write')).id, fn: 'fs/write' });
    expect(await refused(rig.grants.check(LINK, 'call', { parent: (await runOf('read')).id, fn: 'fs/write' }))).toBe('it didn\'t declare that it calls fs/write');
  });

  it('keeps a read fn from writing, and a write fn from deleting', async () => {
    await withGrants({ hub: ['approvals'] });
    const reader = await runOf('read');
    expect(await refused(rig.grants.check(LINK, 'call', { parent: reader.id, fn: 'notes/write' }))).toBe('notes/read is declared read and tried notes/write, which can write');
    const writer = await runOf('write');
    await rig.grants.check(LINK, 'call', { parent: writer.id, fn: 'notes/read' });
    expect(await refused(rig.grants.check(LINK, 'call', { parent: writer.id, fn: 'notes/wipe' }))).toContain('which can delete');
    expect(await refused(rig.grants.check(LINK, 'propose', { parent: reader.id, fn: 'write', args: {}, key: 'k', approver: 'person' }))).toBe('notes/read is declared read and tried notes/write, which can write');
  });

  it('keeps record endpoints to the run fn’s mode and declared types', async () => {
    await withGrants({ hub: ['data'] });
    const reader = await runOf('read');
    const note = { type: 'notes/note', value: {}, run: reader.id };
    expect(await refused(rig.grants.check(LINK, 'saveRecord', note))).toBe('notes/read is declared read and tried to save a notes/note record');
    expect(await refused(rig.grants.check(LINK, 'removeRecord', { type: 'notes/note', id: 'rec_1', run: (await runOf('write')).id }))).toContain('declared write and tried to remove');
    await rig.grants.check(LINK, 'removeRecord', { type: 'notes/note', id: 'rec_1', run: (await runOf('wipe')).id });
    // a fn that declares the types it reads reads only those of other systems, and writes none of them
    const peek = await runOf('peek');
    await rig.grants.check(LINK, 'records', { type: 'database/projects', run: peek.id });
    expect(await refused(rig.grants.check(LINK, 'record', { type: 'database/owners', id: 'rec_1', run: peek.id }))).toBe('notes/peek declares the types it reads and writes, and database/owners is not among them');
  });

  it('checks a record batch as one call of its kind: its type, its run\'s mode, the data capability', async () => {
    await withGrants({ hub: ['data'] });
    const reader = await runOf('read');
    expect(await refused(rig.grants.check(LINK, 'recordsSave', { type: 'notes/note', items: [{ value: {} }], run: reader.id }))).toBe('notes/read is declared read and tried to save a notes/note record');
    await rig.grants.check(LINK, 'recordsGet', { type: 'notes/note', ids: ['rec_1'], run: reader.id });
    expect(await refused(rig.grants.check(LINK, 'recordsRemove', { type: 'notes/note', ids: ['rec_1'], run: (await runOf('write')).id }))).toContain('declared write and tried to remove');
    const peek = await runOf('peek');
    expect(await refused(rig.grants.check(LINK, 'recordsGet', { type: 'database/owners', ids: ['rec_1'], run: peek.id }))).toBe('notes/peek declares the types it reads and writes, and database/owners is not among them');
    await withGrants({ hub: [] });
    expect(await refused(rig.grants.check(LINK, 'recordsGet', { type: 'notes/note', ids: ['rec_1'] }))).toBe('it didn\'t declare the data capability, which recordsGet needs');
  });

  it('lets a run ask for the types its fn declares and its own system’s, and no others', async () => {
    await withGrants({ hub: [] });
    const peek = await runOf('peek');
    await rig.grants.check(LINK, 'types', { names: ['database/projects', 'notes/note'], run: peek.id });
    expect(await refused(rig.grants.check(LINK, 'types', { names: ['database/owners'], run: peek.id })))
      .toBe('notes/peek declares the types it reads and writes, and database/owners is not among them');
    // a fn that declares no types is not limited by them
    await rig.grants.check(LINK, 'types', { names: ['database/owners'], run: (await runOf('read')).id });
    expect((await rig.store.table('refusals').find({ where: { system: NOTES, rule: 'types' }, limit: 5 })).items.map((r) => r.fn)).toEqual(['notes/peek']);
    // under no run, or another system's run, notes/read declares none, so its system is not limited either
    await rig.grants.check(LINK, 'types', { names: ['database/owners'] });
  });

  it('holds a system whose fns all declare their types to them when it names no run, or a run not its own', async () => {
    await newRig({ review: { FNLOOM_GRANTS: 'enforce' } });
    const typed = system('notes', { description: 'Notes.' }).with({
      fns: { peek: fn({ description: 'Read the projects table.', args: g.obj({}), returns: g.text(), effects: { mode: 'read', reads: [QualifiedName.parse('database/projects')] } }) },
    });
    const fake = new FakeSystem(rig.app, 'notes', await manifestFor(typed));
    await pairDirectly(rig, fake);
    await fake.start();
    await rig.grants.check(LINK, 'types', { names: ['database/projects'] });
    expect(await refused(rig.grants.check(LINK, 'types', { names: ['database/owners'] }))).toBe("notes's fns declare the types they read and write, and database/owners is not among them");
    const foreign = await rig.store.table('runs').update((await runOf('peek')).id, { system: SystemName.parse('tasks') });
    expect(await refused(rig.grants.check(LINK, 'types', { names: ['database/owners'], run: foreign.id }))).toContain("notes's fns declare");
  });
});

describe('models and spend', () => {
  it('refuses a model or role not declared, and a run or day past its cap', async () => {
    await withGrants({ hub: ['ai'], models: { roles: ['chat', 'speak'], models: ['openrouter/free'], perRun: 0.5, perDay: 1 } });
    const run = await runOf('read');
    await rig.grants.check(LINK, 'llm', { run: run.id, request: { messages: [] }, model: { model: 'openrouter/free' }, stream: false });
    expect(await refused(rig.grants.check(LINK, 'llm', { run: run.id, request: { messages: [] }, model: { model: 'openai/gpt-5' }, stream: false }))).toBe('it didn\'t declare that it uses the model openai/gpt-5');
    expect(await refused(rig.grants.check(LINK, 'model', { modality: 'image', prompt: 'a cat', model: { category: 'vision' } }))).toBe('it didn\'t declare that it uses the vision models');
    // naming no model uses a role, which must be declared (an image the image role); automatic selection may use any
    expect(await refused(rig.grants.check(LINK, 'model', { run: run.id, modality: 'transcribe', audio: { hash: 'a'.repeat(64), size: 1, mime: 'audio/wav' } }))).toBe("it names no model, so it would use the transcribe role, which it didn't declare");
    expect(await refused(rig.grants.check(LINK, 'llm', { run: run.id, request: { messages: [] }, model: { auto: { accuracy: 1 } }, stream: false }))).toBe('it declared the models it uses, and automatic selection may pick any model');
    expect(await refused(rig.grants.check(LINK, 'model', { run: run.id, modality: 'image', prompt: 'a cat' }))).toBe("it names no model, so it would use the image role, which it didn't declare");
    // an image call that streams its drafts, and an estimate, are checked the same way
    expect(await refused(rig.grants.check(LINK, 'modelImage', { run: run.id, modality: 'image', prompt: 'a cat', drafts: 2 }))).toBe("it names no model, so it would use the image role, which it didn't declare");
    expect(await refused(rig.grants.check(LINK, 'modelEstimate', { modality: 'image', prompt: 'a cat', model: { model: 'openai/gpt-image-2' } }))).toBe("it didn't declare that it uses the model openai/gpt-image-2");
    await rig.store.table('runs').update(run.id, { totalCost: 0.6 });
    expect(await refused(rig.grants.check(LINK, 'llm', { run: run.id, request: { messages: [] }, stream: false }))).toContain('its cap of $0.50 per run');
    // with a per-run cap, a model call must name one of its own runs
    expect(await refused(rig.grants.check(LINK, 'model', { modality: 'speech', text: 'hi' }))).toContain('must name one of its own runs');
    await rig.store.table('ledger').insert({ id: mintId('ledger'), at: rig.time.now, cost: 1.2, tokens: 10, actor: ActorId.parse('act_admin'), system: NOTES, fn: QualifiedName.parse('notes/read'), run: run.id });
    expect(await refused(rig.grants.check(LINK, 'model', { modality: 'speech', text: 'hi' }))).toContain('per day');
  });
});

describe('host refusals', () => {
  it('keeps what a host refused for an instance it hosts, and refuses a report from anyone else', async () => {
    await newRig({ review: { FNLOOM_GRANTS: 'enforce' } });
    const fake = new FakeSystem(rig.app, 'notes', { ...await manifestFor(notes), grants: { hub: ['approvals'] } });
    await pairDirectly(rig, fake);
    await fake.start();
    const ref = { system: SystemName.parse('random'), instance: MAIN_INSTANCE };
    const report = { instance: ref, rule: 'network', attempt: 'evil.example.net:443', detail: 'random tried to reach evil.example.net' } as const;
    await expect(fake.sdk.call('reportRefusal', report)).rejects.toMatchObject({ status: 403 });
    await rig.store.table('instances').put({
      system: ref.system, instance: ref.instance, description: '', status: 'connected', keyFingerprint: 'f', publicKey: 'k', version: '0.1.0', manifestHash: 'm',
      host: { host: { system: NOTES, instance: MAIN_INSTANCE }, path: '/src/random', bundleHash: 'b', approval: mintId('approval') },
    });
    await fake.sdk.call('reportRefusal', report);
    expect((await rig.store.table('refusals').find({ where: { system: ref.system }, limit: 5 })).items).toMatchObject([{ rule: 'network', attempt: 'evil.example.net:443', instance: 'main' }]);
  });
});

describe('pausing', () => {
  it('switches a system that keeps going past its grants off, and tells the admins', async () => {
    await withGrants(undefined, 3);
    for (let i = 0; i < 3; i += 1) { await refused(rig.grants.check(LINK, 'llm', {})); }
    expect((await rig.store.table('systems').get(NOTES))?.enabled.functions).toBe(false);
    expect(rig.bus.of('system.paused')).toEqual([{ system: NOTES, refusals: 3 }]);
    expect(await rig.catalog.availability(QualifiedName.parse('notes/read'))).toMatchObject({ unavailable: 'disabled' });
  });
});
