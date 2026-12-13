/**
 * Admin pages over the web API: the Workers page, action messages (an outside action's templates), a system's store
 * and its switches, a person's chat notices and the hub's notice settings, and the admin lists (models of a
 * provider, budgets with their spend, model calls without their bodies, resources). Each passes the admin on and its
 * module's answer (or refusal) back; members are turned away.
 */
import { describe, expect, it } from 'vitest';
import { reject } from '@ayepi/core';
import {
  ActorId, InstanceName, MAIN_INSTANCE, mintId, noFnStats, QualifiedName, RunId, SystemName, TurnId, type ActionMessagesSettings, type ActionTemplateProblem, type ActionTemplates, type ActionTemplatesRecord, type ActionTemplatesView, type FnRecord, type KindRecord, type ModelInfo, type Tokens,
} from '@fnloom/core';
import { ScryptHasher } from '../hash.ts';
import { fake, rig, severalPeople, testSettings, webRig, type Fakes } from '../testing/rig.ts';
import type { HubServices } from '../../boot/index.ts';

/** Records each call a fake gets, and answers with a refusal naming it (the handler passes it back as it is). */
function recorder() {
  const calls: Array<{ readonly name: string; readonly args: unknown[] }> = [];
  const refuse = (name: string) => (...args: unknown[]): Promise<never> => {
    calls.push({ name, args });
    return Promise.reject(reject(418, 'REACHED', name));
  };
  const record = <T>(name: string, value: T) => (...args: unknown[]): Promise<T> => {
    calls.push({ name, args });
    return Promise.resolve(value);
  };
  const refuseNow = (name: string) => (...args: unknown[]): never => {
    calls.push({ name, args });
    throw reject(418, 'REACHED', name);
  };
  const names = (): string[] => calls.map((call) => call.name);
  const argsOf = (name: string): unknown[] | undefined => calls.findLast((call) => call.name === name)?.args;
  return { calls, refuse, refuseNow, record, names, argsOf };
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

const reached = { status: 418, code: 'REACHED' };

/** A record with only the fields the code under test reads. */
function partial<T>(fields: Partial<T>): T {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- only the given fields are read
  return fields as T;
}
const mcp = SystemName.parse('mcp');
const fs = SystemName.parse('fs');

/** One status phase's words. */
const words = { one: 'Working', many: 'Working on {n}' };

/** An fn of the mcp system, of a kind, on an instance. */
function mcpFn(local: string, fields: { kind?: string; instance?: string; ownWords?: boolean } = {}): FnRecord {
  return {
    name: QualifiedName.parse(`mcp/${local}`), system: mcp, version: 'v1', origin: 'runtime', available: true, paused: false, disabled: false, stats: noFnStats(), updatedAt: 0,
    decl: {
      name: local, description: local, kind: QualifiedName.parse(fields.kind ?? 'mcp/tool'), payload: {}, args: { name: 'obj', props: {} }, returns: { name: 'any' }, deps: [], handlers: {},
      progress: { type: 'none' }, operations: { cancel: true, pause: false, undo: false, background: false }, display: 'card', limits: {}, visibility: 'both', tags: [],
      routing: { to: 'instance', instance: InstanceName.parse(fields.instance ?? 'srv') }, ...(fields.ownWords === true ? { status: { active: words, retry: words, done: words, failed: words } } : {}),
    },
  };
}

describe('the Workers page', () => {
  it('passes each change to the workers, then answers with the page', async () => {
    const { calls, refuse, record, names, argsOf } = recorder();
    const workers: Partial<HubServices['workers']> = {
      view: refuse('view'), set: refuse('set'), pause: refuse('pause'), retry: refuse('retry'), drop: refuse('drop'),
      remote: fake<HubServices['workers']['remote']>('remote', { add: refuse('add'), revoke: record('revoke', true), remove: record('remove', true) }),
    };
    const { web, admin, adminId, member } = await people({
      workers,
      link: { supervisor: { replicas: record('replicas', []) } },
    });
    await expect(web.client.call('workers', {}, member)).rejects.toMatchObject({ status: 403 });
    await expect(web.client.call('workers', {}, admin)).rejects.toMatchObject(reached);
    await expect(web.client.call('setWorkers', { enabled: true }, admin)).rejects.toMatchObject(reached);
    expect(argsOf('set')).toEqual([{ enabled: true }, adminId]);
    await expect(web.client.call('pauseWorkerPool', { pool: 'gpu', paused: true }, admin)).rejects.toMatchObject(reached);
    expect(argsOf('pause')).toEqual(['gpu', true, adminId]);
    await expect(web.client.call('retryWorkerTask', { id: 't1' }, admin)).rejects.toMatchObject(reached);
    expect(argsOf('retry')).toEqual(['t1']);
    await expect(web.client.call('dropWorkerTask', { id: 't2' }, admin)).rejects.toMatchObject(reached);
    expect(argsOf('drop')).toEqual(['t2']);
    await expect(web.client.call('addWorkerToken', { name: 'Desk GPU' }, admin)).rejects.toMatchObject(reached);
    expect(argsOf('add')).toEqual([expect.objectContaining({ name: 'Desk GPU', pool: 'cpu' }), adminId]);

    // each of these changes first, then answers with the page
    const before = names().length;
    await expect(web.client.call('revokeWorkerToken', { id: 'wjt_abcdefgh' }, admin)).rejects.toMatchObject(reached);
    await expect(web.client.call('removeRemoteWorker', { id: 'rw_abcdefgh' }, admin)).rejects.toMatchObject(reached);
    await expect(web.client.call('setSystemReplicas', { system: fs, count: 2 }, admin)).rejects.toMatchObject(reached);
    await expect(web.client.call('setSystemReplicas', { system: fs, instance: InstanceName.parse('two'), count: 0 }, admin)).rejects.toMatchObject(reached);
    expect(names().slice(before)).toEqual(['revoke', 'view', 'remove', 'view', 'replicas', 'view', 'replicas', 'view']);
    expect(argsOf('revoke')).toEqual(['wjt_abcdefgh', adminId]);
    expect(argsOf('remove')).toEqual(['rw_abcdefgh', adminId]);
    // the main instance unless one is named
    expect(calls.filter((call) => call.name === 'replicas').map((call) => call.args)).toEqual([[fs, MAIN_INSTANCE, 2, adminId], [fs, 'two', 0, adminId]]);
  });
});

describe('action messages', () => {
  it('lists an instance’s outside actions, and edits, resets and rewrites only outside actions', async () => {
    const { record, argsOf, names } = recorder();
    const view = (fn: FnRecord): ActionTemplatesView => ({ fn: fn.name, action: fn.decl.name, fields: [] });
    let wrote: ActionTemplatesRecord | undefined = partial<ActionTemplatesRecord>({});
    const problem: ActionTemplateProblem = { phase: 'active', form: 'one', template: 'Asking {args.nope}', problem: 'args.nope is not an input field' };
    const actions: Partial<HubServices['execution']['actionMessages']> = {
      settings: record('settings', { value: { templates: true, live: false, resultChars: 200, liveTimeoutMs: 1000 } }),
      setSettings: (value: ActionMessagesSettings, by: ActorId) => record('setSettings', { value, setBy: by })(value, by),
      view: (fn: FnRecord) => record('view', view(fn))(fn.name),
      edit: (fn: FnRecord, templates: ActionTemplates, by: ActorId) => record('edit', { problems: [problem] })(fn.name, templates, by),
      reset: (fn: FnRecord) => record('reset', undefined)(fn.name),
      write: (fn: FnRecord, by: ActorId, force?: boolean) => record('write', wrote)(fn.name, by, force),
    };
    const outsideKind = partial<KindRecord>({ decl: partial<KindRecord['decl']>({ outside: true }) });
    const insideKind = partial<KindRecord>({ decl: partial<KindRecord['decl']>({}) });
    const fns = [mcpFn('zeta'), mcpFn('alpha'), mcpFn('inside', { kind: 'mcp/inside' }), mcpFn('old', { ownWords: true }), mcpFn('elsewhere', { instance: 'other' })];
    const byName = new Map(fns.map((fn) => [fn.name, fn]));
    const { r, web, admin, adminId, member } = await people({
      execution: { actionMessages: actions },
      catalog: {
        fn: (name) => Promise.resolve(byName.get(name)),
        kind: (name) => Promise.resolve(name === 'mcp/tool' ? outsideKind : name === 'mcp/inside' ? insideKind : undefined),
      },
    });
    for (const fn of fns) await r.store.table('fns').insert(fn);
    const native: FnRecord = { ...mcpFn('native'), decl: { ...mcpFn('native').decl, kind: 'native' } };
    await r.store.table('fns').insert(native);

    await expect(web.client.call('actionMessages', {}, member)).rejects.toMatchObject({ status: 403 });
    expect((await web.client.call('actionMessages', {}, admin)).value.templates).toBe(true);
    const value = { templates: false, live: true, resultChars: 100, liveTimeoutMs: 2000 };
    expect(await web.client.call('setActionMessages', { value }, admin)).toEqual({ value, setBy: adminId });

    // the instance's outside actions, by name; not a native fn, one with its own status words, one of a kind that isn't outside, or another instance's
    const listed = await web.client.call('actionTemplates', { system: mcp, instance: InstanceName.parse('srv') }, admin);
    expect(listed.map((one) => one.fn)).toEqual(['mcp/alpha', 'mcp/zeta']);
    // every instance's when none is named
    expect((await web.client.call('actionTemplates', { system: mcp }, admin)).map((one) => one.fn)).toEqual(['mcp/alpha', 'mcp/elsewhere', 'mcp/zeta']);

    const templates = { active: { one: 'Asking {args.q}' }, retry: {}, done: {}, failed: {} };
    expect(await web.client.call('editActionTemplates', { fn: QualifiedName.parse('mcp/alpha'), templates }, admin)).toEqual({
      view: { fn: 'mcp/alpha', action: 'alpha', fields: [] }, problems: [problem],
    });
    expect(argsOf('edit')).toEqual(['mcp/alpha', templates, adminId]);
    for (const fn of ['mcp/inside', 'mcp/old', 'mcp/nothing', 'mcp/native']) {
      await expect(web.client.call('resetActionTemplates', { fn: QualifiedName.parse(fn) }, admin), fn).rejects.toMatchObject({ status: 404, code: 'NOT_AN_ACTION' });
    }
    const resets = names().filter((name) => name === 'reset').length;
    expect(await web.client.call('resetActionTemplates', { fn: QualifiedName.parse('mcp/zeta') }, admin)).toEqual({ fn: 'mcp/zeta', action: 'zeta', fields: [] });
    expect(names().filter((name) => name === 'reset')).toHaveLength(resets + 1);
    expect(await web.client.call('rewriteActionTemplates', { fn: QualifiedName.parse('mcp/zeta') }, admin)).toEqual({ fn: 'mcp/zeta', action: 'zeta', fields: [] });
    expect(argsOf('write')).toEqual(['mcp/zeta', adminId, true]);
    wrote = undefined;
    await expect(web.client.call('rewriteActionTemplates', { fn: QualifiedName.parse('mcp/zeta') }, admin)).rejects.toMatchObject({ status: 409, code: 'NO_MODEL' });
  });
});

describe('a system’s store and switches', () => {
  it('reaches the store of the instance asked for, else the system’s default one', async () => {
    const { refuse, refuseNow, record, argsOf } = recorder();
    const { r, web, admin, adminId } = await people({
      link: {
        stores: { view: refuse('view') },
        moves: { start: refuse('start'), state: () => undefined, answer: refuseNow('answer') },
        storeBackups: { list: record('list', []), remove: refuse('remove') },
        admin: { switchItem: record('switchItem', { on: false }) },
        lifecycle: { switchPart: refuse('switchPart') },
        supervisor: { upgrade: refuse('upgrade'), stop: record('stop', undefined), start: record('start', undefined) },
      },
    });
    await r.store.table('systems').insert({ name: fs, description: '', status: 'connected', enabled: { functions: true, renderers: true }, version: '1', manifestHash: 'h', actor: ActorId.parse('act_fs') });
    const two = InstanceName.parse('two');

    await expect(web.client.call('systemStore', { system: fs }, admin)).rejects.toMatchObject(reached);
    expect(argsOf('view')).toEqual([{ system: fs, instance: MAIN_INSTANCE }]);
    await expect(web.client.call('systemStore', { system: fs, instance: two }, admin)).rejects.toMatchObject(reached);
    expect(argsOf('view')).toEqual([{ system: fs, instance: two }]);
    // a system the hub doesn't have
    await expect(web.client.call('systemStore', { system: SystemName.parse('nope') }, admin)).rejects.toMatchObject({ status: 404 });

    await expect(web.client.call('systemStoreMove', { system: fs, to: { placement: 'hub' } }, admin)).rejects.toMatchObject(reached);
    expect(argsOf('start')).toEqual([{ system: fs, instance: MAIN_INSTANCE }, { placement: 'hub' }, 'ask', adminId]);
    expect(await web.client.call('systemStoreMoveState', { system: fs }, admin)).toEqual({});
    await expect(web.client.call('systemStoreMoveAnswer', { system: fs, instance: two, answer: 'wait' }, admin)).rejects.toMatchObject(reached);
    expect(argsOf('answer')).toEqual([{ system: fs, instance: two }, 'wait']);
    expect(await web.client.call('systemStoreBackups', { system: fs }, admin)).toEqual([]);
    expect(argsOf('list')).toEqual([fs, undefined]);
    await expect(web.client.call('systemStoreBackupDelete', { system: fs, backup: 'b1' }, admin)).rejects.toMatchObject(reached);
    expect(argsOf('remove')).toEqual([{ system: fs, instance: MAIN_INSTANCE }, 'b1', adminId]);

    // switches: an item of a system the hub has; a part through the lifecycle
    expect(await web.client.call('switchItem', { section: 'fns', name: QualifiedName.parse('fs/read'), on: false }, admin)).toEqual({ on: false });
    await expect(web.client.call('switchItem', { section: 'fns', name: QualifiedName.parse('nope/read'), on: false }, admin)).rejects.toMatchObject({ status: 404 });
    await expect(web.client.call('switchPart', { system: fs, section: 'kinds', name: 'fs/file', on: true }, admin)).rejects.toMatchObject(reached);
    expect(argsOf('switchPart')).toEqual([{ system: fs, section: 'kinds', name: 'fs/file', on: true }, adminId]);
    await expect(web.client.call('upgradeSystem', { system: fs, version: '2.0.0' }, admin)).rejects.toMatchObject(reached);
    expect(argsOf('upgrade')).toEqual([fs, '2.0.0']);
    // a restart stops, then starts, the instance
    expect(await web.client.call('restartSystem', { system: fs, reason: 'stuck' }, admin)).toEqual({ ok: true });
    expect(argsOf('stop')).toEqual([fs, 'restart', undefined]);
    expect(argsOf('start')).toEqual([fs, undefined]);
  });
});

describe('chat notices', () => {
  it('keep a person’s own notice setting and the hub’s, and refuse notices that aren’t there', async () => {
    const { web, admin, adminId, member } = await people({});
    const mine = await web.client.call('myNotifyMe', {}, member);
    const changed = await web.client.call('setMyNotifyMe', { value: { ...mine.value, allow: 'inbox' } }, member);
    expect(changed.value.allow).toBe('inbox');
    expect((await web.client.call('myNotifyMe', {}, member)).value.allow).toBe('inbox');
    // another person's stays as it was
    expect((await web.client.call('myNotifyMe', {}, admin)).value.allow).toBe(mine.value.allow);

    await expect(web.client.call('notifyMeSettings', {}, member)).rejects.toMatchObject({ status: 403 });
    const settings = await web.client.call('notifyMeSettings', {}, admin);
    const set = await web.client.call('setNotifyMeSettings', { value: { ...settings.value, perChatHour: 3 } }, admin);
    expect(set.value.perChatHour).toBe(3);
    expect(set.setBy).toBe(adminId);

    const notification = mintId('notification');
    await expect(web.client.call('noticeReply', { notification }, member)).rejects.toMatchObject({ status: 404 });
    await expect(web.client.call('respondNotification', { notification, token: 'not-the-notice-token-at-all', reply: 'hi' }, member)).rejects.toMatchObject({ status: 401 });
    await expect(web.client.call('answerNotification', { notification, reply: 'hi' }, member)).rejects.toMatchObject({ status: 404 });
  });
});

describe('the admin lists', () => {
  it('filter models by a provider, add each budget’s spend, and leave model calls’ bodies out', async () => {
    const model = (id: string, provider: ModelInfo['provider']): ModelInfo => ({ id, provider, name: id, capabilities: [] });
    const spentFor: unknown[] = [];
    const { r, web, admin, adminId } = await people({
      execution: {
        llm: { models: () => Promise.resolve([model('a', 'openrouter'), model('b', 'ollama'), model('c', 'openrouter')]) },
        ledger: { spent: (rule, at) => { spentFor.push([rule.id, at]); return Promise.resolve(1.5); } },
      },
    });
    const provider = mintId('provider');
    await r.store.table('providers').insert({ id: provider, config: { provider: 'openrouter', apiKey: mintId('secret') }, createdAt: 1 });
    // no such provider: nothing; a provider's own: its models only; none named: every model
    expect(await web.client.call('models', { provider: mintId('provider') }, admin)).toEqual([]);
    expect((await web.client.call('models', { provider }, admin)).map((one) => one.id)).toEqual(['a', 'c']);
    expect((await web.client.call('models', {}, admin)).map((one) => one.id)).toEqual(['a', 'b', 'c']);

    expect(await web.client.call('budgets', {}, admin)).toEqual([]);
    const budget = mintId('budget');
    await r.store.table('budgets').insert({ id: budget, target: { scope: 'hub' }, period: 'per-turn', maxCost: 10, onLimit: 'refuse', setBy: adminId });
    expect(await web.client.call('budgets', {}, admin)).toEqual([expect.objectContaining({ id: budget, maxCost: 10, spent: 1.5 })]);
    expect(spentFor).toEqual([[budget, { now: r.now }]]);

    await r.store.table('llmInteractions').insert({
      id: mintId('llmInteraction'), turn: TurnId.parse('trn_1'), run: RunId.parse('run_1'), iteration: 0, provider: 'openrouter', model: 'm', request: { messages: [{ role: 'user', content: 'secret words' }] },
      cost: 0.01, status: 'done', priority: 'interactive', queuedAt: 1,
    });
    const calls = await web.client.call('llmCalls', {}, admin);
    expect(calls.items).toHaveLength(1);
    expect(calls.items[0]).toMatchObject({ model: 'm', cost: 0.01 });
    expect(calls.items[0]).not.toHaveProperty('request');
    const resources = await web.client.call('resources', { limit: 5 }, admin);
    expect(resources.items).toEqual([]);
  });
});
