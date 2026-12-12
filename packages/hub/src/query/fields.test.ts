/**
 * Each list's fields as they read off a row (`listSources`): the value a filter, sort or values menu compares for every
 * field of every list (spans, token counts by modality, failure counts, the shown shapes of chats and LLM calls), and
 * the people and groups lists, admins only, narrowed on a hub for one person to its owner.
 */
import { ApiError } from '@ayepi/core';
import { HUB_OWNER_OPTION, IDS, type ActorId } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { FixtureCatalog } from '../chat/testing.ts';
import { systemRow } from '../catalog/fixtures.ts';
import { openScope } from '../access/index.ts';
import { NO_FN_SEARCH } from '../index/testing.ts';
import { memoryLog, RecordingBus, testStore } from '../testing.ts';
import { StoreCatalog } from '../catalog/catalog.ts';
import { queryEnv } from './env.ts';
import { HubQuery } from './service.ts';
import { listSources, type ListSources } from './sources.ts';

const admin = { id: IDS.actor.parse('act_admin'), role: 'admin' as const };
const member = { id: IDS.actor.parse('act_bo'), role: 'member' as const };
/** Any text, where a matcher sits inside an expected object. */
const ANY_TEXT: unknown = expect.any(String);
const OPEN_ACCESS = { scope: (actor: ActorId) => Promise.resolve(openScope(actor)) };

/** Every field of a source read off one row, by field name. The row holds only the fields the list reads. */
function read<R>(fields: Readonly<Record<string, (row: R) => unknown>>, row: unknown): Record<string, unknown> {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a row with only the fields the accessors read, not a whole record
  const whole = row as R;
  return Object.fromEntries(Object.entries(fields).map(([name, get]) => [name, get(whole)]));
}

async function sources(): Promise<ListSources> {
  const store = await testStore();
  return listSources({ store, catalog: new FixtureCatalog(), access: OPEN_ACCESS, fns: NO_FN_SEARCH }, queryEnv.parse());
}

describe('each list’s fields off a row', () => {
  it('reads resources, fns and runs, with a run’s span from its start (or creation) to its end', async () => {
    const s = await sources();
    const resource = { uri: 'fs://a', system: 'fs', stat: { name: 'a.md', format: 'markdown', mime: 'text/markdown', size: 12, modifiedAt: 4 }, seenAt: 5 };
    expect(read(s.resources.fields, resource)).toEqual({
      name: 'a.md', system: 'fs', family: ANY_TEXT, source: 'system', forms: [], size: 12, seenAt: 5, modifiedAt: 4,
    });
    expect(read(s.resources.fields, { ...resource, source: { from: 'drive' }, forms: ['text'] })['source']).toBe('drive');
    expect(read(s.resources.fields, { ...resource, forms: ['text'] })['forms']).toEqual(['text']);

    const fn = {
      name: 'fs/read', system: 'fs', decl: { kind: 'tool' }, available: undefined, paused: false, disabled: true, updatedAt: 9,
      stats: { outcomes: { done: 3, failed: 2, 'invalid-input': 1, cancelled: 0 }, averageCost: 0.1, averageTime: 20, lastRunAt: 8 },
    };
    const fnRead = read(s.fns.fields, fn);
    expect(fnRead).toMatchObject({ name: 'fs/read', system: 'fs', kind: 'tool', available: false, paused: false, disabled: true, failures: 3, averageCost: 0.1, averageTime: 20, lastRunAt: 8, updatedAt: 9 });
    expect(fnRead['runs']).toBeGreaterThanOrEqual(6);
    expect(read(s.fns.fields, { ...fn, available: true })['available']).toBe(true);

    const run = { fn: 'fs/read', system: 'fs', status: 'done', session: 'ses_1', actor: 'act_a', cost: 0.5, createdAt: 100, startedAt: 110, endedAt: 150 };
    expect(read(s.runs.fields, run)).toEqual({ fn: 'fs/read', system: 'fs', status: 'done', session: 'ses_1', actor: 'act_a', cost: 0.5, duration: 40, createdAt: 100, endedAt: 150 });
    // no start: from creation; an end before the start never makes a negative span; no end: no span
    expect(read(s.runs.fields, { ...run, startedAt: undefined })['duration']).toBe(50);
    expect(read(s.runs.fields, { ...run, endedAt: 90 })['duration']).toBe(0);
    expect(read(s.runs.fields, { ...run, endedAt: undefined })['duration']).toBeUndefined();
  });

  it('counts a model call’s tokens by its modality', async () => {
    const s = await sources();
    const base = { modality: 'chat', model: 'm', provider: 'p', system: 'fs', status: 'done', session: 'ses_1', cost: 0.2, total: 30, startedAt: 7 };
    const call = (units: unknown) => ({ ...base, units });
    const chat = call({ modality: 'chat', input: 10, output: 5, reasoning: 2 });
    expect(read(s.modelCalls.fields, chat)).toMatchObject({ modality: 'chat', model: 'm', provider: 'p', system: 'fs', status: 'done', session: 'ses_1', cost: 0.2, duration: 30, createdAt: 7 });
    expect(read(s.modelCalls.fields, chat)['tokens']).toBe(17);
    expect(read(s.modelCalls.fields, call({ modality: 'chat', input: 10, output: 5 }))['tokens']).toBe(15);
    expect(read(s.modelCalls.fields, call({ modality: 'embed', tokens: 40 }))['tokens']).toBe(40);
    expect(read(s.modelCalls.fields, call({ modality: 'decide', tokens: 3 }))['tokens']).toBe(3);
    for (const modality of ['image', 'transcribe', 'speech']) expect(read(s.modelCalls.fields, call({ modality }))['tokens']).toBeUndefined();
  });

  it('reads LLM calls and chats off their shown shapes, and notifications, systems, types, people and groups', async () => {
    const s = await sources();
    const llm = { model: 'm', system: 'fs', status: 'done', session: 'ses_1', cost: 0.3, usage: { input: 8, output: 4 }, queuedAt: 10, startedAt: 12, endedAt: 20 };
    expect(read(s.llmCalls.fields, llm)).toEqual({ model: 'm', system: 'fs', status: 'done', session: 'ses_1', cost: 0.3, tokens: 12, duration: 8, createdAt: 10 });
    expect(read(s.llmCalls.fields, { ...llm, usage: undefined })['tokens']).toBeUndefined();
    expect(read(s.llmCalls.fields, { ...llm, startedAt: undefined })['duration']).toBe(10);

    const chat = { title: 'Trip', agent: 'helper', status: 'idle', archived: false, folder: 'Travel', createdAt: 1, updatedAt: 2 };
    expect(read(s.sessions.fields, chat)).toEqual(chat);

    expect(read(s.notifications.fields, { reason: 'message', read: true, createdAt: 3 })).toEqual({ kind: 'message', read: true, createdAt: 3 });

    const system = { name: 'fs', status: 'connected', version: '1.0.0', lastSeenAt: 9, counts: { instances: 1, fns: 2, context: 3, types: 4, parts: 5, pending: 6, refusals: 7 } };
    expect(read(s.systems.fields, system)).toEqual({ name: 'fs', status: 'connected', version: '1.0.0', instances: 1, fns: 2, context: 3, types: 4, parts: 5, pending: 6, refusals: 7, lastSeenAt: 9 });

    expect(read(s.types.fields, { name: 'fs/Entry', system: 'fs', instance: 'main', references: ['a', 'b'], updatedAt: 4 }))
      .toEqual({ name: 'fs/Entry', system: 'fs', instance: 'main', references: 2, updatedAt: 4 });

    const user = { kind: 'user', name: 'Bo', email: 'bo@example.com', role: 'member', disabled: false, createdAt: 5 };
    expect(read(s.users.fields, user)).toEqual({ name: 'Bo', email: 'bo@example.com', role: 'member', disabled: false, createdAt: 5 });
    // a group has no email or role
    expect(read(s.users.fields, { kind: 'group', name: 'Team', disabled: false, createdAt: 6 })).toEqual({ name: 'Team', email: undefined, role: undefined, disabled: false, createdAt: 6 });
    expect(read(s.groups.fields, { kind: 'group', name: 'Team', createdAt: 6 })).toEqual({ name: 'Team', createdAt: 6 });

    const ctx = { name: 'fs/guide', system: 'fs', decl: { tags: ['files'] }, status: 'active', askedBy: undefined, stale: false, tokens: { full: 40 }, lastModified: 3, updatedAt: 4, owner: 'act_a' };
    expect(read(s.contexts.fields, ctx)).toMatchObject({ name: 'fs/guide', system: 'fs', origin: 'system', tags: ['files'], status: 'active', stale: false, tokens: 40, lastModified: 3, updatedAt: 4, owner: 'act_a' });
    expect(read(s.contexts.fields, { ...ctx, origin: { type: 'memory', scope: { to: 'everyone' }, author: 'act_a' } })['origin']).toBe('memory');
    expect(read(s.contexts.fields, { ...ctx, tokens: undefined })['tokens']).toBeUndefined();
    expect(typeof read(s.contexts.fields, ctx)['group']).toBe('string');

    const model = { name: 'M', provider: 'p', capabilities: ['chat'], pricing: { input: 1, output: 2 }, contextWindow: 8000, roles: ['chat'], deprecated: true, id: 'm' };
    expect(read(s.models.fields, model)).toMatchObject({ name: 'M', provider: 'p', can: ['chat'], input: 1, output: 2, context: 8000, inRole: true, deprecated: true });
    expect(read(s.models.fields, { ...model, deprecated: undefined })['deprecated']).toBe(false);
    expect(read(s.models.fields, { ...model, pricing: undefined })['input']).toBeUndefined();
  });
});

describe('the people and groups lists, and values menus', () => {
  async function world(options: { onePerson?: boolean; groups?: boolean } = {}) {
    const store = await testStore();
    const actors = store.table('actors');
    await actors.insert({ id: admin.id, kind: 'user', name: 'Ada', about: '', email: 'ada@example.com', role: 'admin', createdAt: 1, disabled: false });
    await actors.insert({ id: member.id, kind: 'user', name: 'Bo', about: '', email: 'bo@example.com', role: 'member', createdAt: 2, disabled: true });
    await actors.insert({ id: IDS.actor.parse('act_team'), kind: 'group', name: 'Team', about: '', createdAt: 3, disabled: false });
    await store.table('hubOptions').put({ key: HUB_OWNER_OPTION, value: { user: admin.id }, setBy: admin.id, updatedAt: 1 });
    const capabilities = options.onePerson === undefined ? undefined
      : { has: (name: string) => (name === 'people.manage' ? !options.onePerson : name === 'groups.manage' ? options.groups === true : false) };
    const lists = new HubQuery(listSources({ store, catalog: new FixtureCatalog(), access: OPEN_ACCESS, fns: NO_FN_SEARCH, ...(capabilities === undefined ? {} : { capabilities }) }, queryEnv.parse()));
    return { store, lists };
  }

  it('lists people and groups to admins, each list holding its own kind', async () => {
    const { lists } = await world();
    expect((await lists.page('users', {}, admin)).items.map((a) => a.name)).toEqual(['Ada', 'Bo']);
    expect((await lists.page('users', { filters: [{ field: 'disabled', op: 'is', value: true }] }, admin)).items.map((a) => a.name)).toEqual(['Bo']);
    expect((await lists.page('groups', {}, admin)).items.map((a) => a.name)).toEqual(['Team']);
    await expect(lists.page('users', {}, member)).rejects.toSatisfy((e) => e instanceof ApiError && e.status === 403);
    await expect(lists.page('groups', {}, member)).rejects.toSatisfy((e) => e instanceof ApiError && e.status === 403);
    const roles = await lists.values({ list: 'users', field: 'role' }, admin);
    expect(Object.fromEntries(roles.map((v) => [String(v.value), v.count]))).toMatchObject({ admin: 1, member: 1 });
  });

  it('on a hub for one person shows only its owner and no groups, unless groups are managed', async () => {
    const alone = await world({ onePerson: true });
    expect((await alone.lists.page('users', {}, admin)).items.map((a) => a.name)).toEqual(['Ada']);
    expect((await alone.lists.page('groups', {}, admin)).items).toEqual([]);
    // the menu never names a kept person
    expect((await alone.lists.values({ list: 'users', field: 'name' }, admin)).map((v) => v.value)).toEqual(['Ada']);
    const grouped = await world({ onePerson: true, groups: true });
    expect((await grouped.lists.page('groups', {}, admin)).items.map((a) => a.name)).toEqual(['Team']);
    const shared = await world({ onePerson: false });
    expect((await shared.lists.page('users', {}, admin)).items.map((a) => a.name)).toEqual(['Ada', 'Bo']);
  });

  it('counts the values of a list read whole (systems) and of a list shown as another shape (chats)', async () => {
    const store = await testStore();
    await store.table('systems').put(systemRow('fs', 'connected'));
    await store.table('systems').put(systemRow('web', 'disconnected'));
    await store.table('systems').put(systemRow('old', 'removed'));
    const catalog = new StoreCatalog({ store, bus: new RecordingBus(), log: memoryLog().log, clock: () => 1, describer: { describe: () => Promise.resolve({ problems: [] }) } });
    const lists = new HubQuery(listSources({ store, catalog, access: OPEN_ACCESS, fns: NO_FN_SEARCH }, queryEnv.parse()));
    const statuses = await lists.values({ list: 'systems', field: 'status' }, admin);
    expect(Object.fromEntries(statuses.filter((v) => v.count > 0).map((v) => [String(v.value), v.count]))).toEqual({ connected: 1, disconnected: 1 });
    expect((await lists.values({ list: 'systems', field: 'name', prefix: 'w' }, admin)).map((v) => v.value)).toEqual(['web']);
    await expect(lists.values({ list: 'systems', field: 'name' }, member)).rejects.toSatisfy((e) => e instanceof ApiError && e.status === 403);
    // no chats yet: the archived menu offers both answers, counted nil
    const archived = await lists.values({ list: 'sessions', field: 'archived' }, admin);
    expect(archived.every((v) => v.count === 0)).toBe(true);
    expect(await lists.values({ list: 'llmCalls', field: 'model' }, admin)).toEqual([]);
  });
});
