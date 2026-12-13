/**
 * Who may make hooks and with which reaction presets (the admin's events settings): `hub/fns_save` refuses a
 * hook its person may not make, or whose target is a preset people who aren't admins may not use; admins may use
 * every preset. The hook builder reads the same rules (`hookRules`).
 */
import { ActorId, EVENTS_HUB_DEFAULT, EVENTS_OPTION, type QualifiedName, hookPresetOf, type EventsHubSettings } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { openScope } from '../access/index.ts';
import { checkHookRules, HOOK_NOT_ALLOWED } from '../boot/hub-fns.ts';
import { RunRefused } from '../execution/errors.ts';
import { openTestStore } from '../store/fixtures.ts';
import { RecordingBus } from '../testing.ts';
import { EventsAdmin } from './admin.ts';

const ANN = ActorId.parse('act_ann');
const ADMIN = ActorId.parse('act_admin');
const TEAM = ActorId.parse('act_team');

async function world(settings: Partial<EventsHubSettings>) {
  const store = await openTestStore();
  await store.table('hubOptions').put({ key: EVENTS_OPTION, value: { ...EVENTS_HUB_DEFAULT, ...settings }, setBy: ADMIN, updatedAt: 1 });
  const access = (actor: ActorId) => Promise.resolve({ ...openScope(actor), admin: actor === ADMIN });
  // only the kinds of the fns the presets pick among: a code program and an api request
  const kinds: Record<string, string> = { 'code/tax': 'code/program', 'api/post_hook': 'api/request' };
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a catalog with only what the check reads
  const catalog = () => ({ fn: (name: QualifiedName) => Promise.resolve(kinds[name] === undefined ? undefined : { decl: { kind: kinds[name] } }) }) as never;
  const deps = { store: () => store, access, catalog };
  const admin = new EventsAdmin({ store, clock: () => 1, catalog: { list: () => Promise.resolve([]), update: () => Promise.resolve(undefined), get: () => Promise.resolve(undefined) } as never, scope: access, bus: new RecordingBus() }); // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the rules read no catalog
  const save = (person: ActorId, fn: string) => checkHookRules(deps, person, { on: { events: ['tasks/task.done'] }, do: { fn, args: { kind: 'new', type: { name: 'obj', props: {} }, value: {} } } });
  return { store, save, admin };
}

/** The code a refusal carries. */
async function refusal(promise: Promise<unknown>): Promise<string | undefined> {
  try { await promise; return undefined; } catch (error) { return error instanceof RunRefused ? error.error.code : String(error); }
}

describe('hook presets', () => {
  it('reads each target as its preset: fixed fns, kinds, agents, and anything else as "call any fn"', () => {
    expect(hookPresetOf('hooks/notify')).toBe('notify');
    expect(hookPresetOf('tasks/create')).toBe('task');
    expect(hookPresetOf('hub/chat_send')).toBe('chat');
    expect(hookPresetOf('schedule/add')).toBe('schedule');
    expect(hookPresetOf('code/tax', 'code/program')).toBe('program');
    expect(hookPresetOf('api/post_hook', 'api/request')).toBe('api');
    expect(hookPresetOf('tasks/worker')).toBe('agent');
    expect(hookPresetOf('notes/save_note', 'native')).toBe('fn');
  });
});

describe('saving a hook keeps to the admin\'s events settings', () => {
  it('by default lets everyone use every preset but "call any fn", which only admins may', async () => {
    const { save } = await world({});
    expect(await refusal(save(ANN, 'hooks/notify'))).toBeUndefined();
    expect(await refusal(save(ANN, 'code/tax'))).toBeUndefined();
    expect(await refusal(save(ANN, 'notes/save_note'))).toBe(HOOK_NOT_ALLOWED);
    expect(await refusal(save(ADMIN, 'notes/save_note'))).toBeUndefined();
  });

  it('refuses a preset the admin left out, for everyone but admins', async () => {
    const { save } = await world({ hooks: { who: 'everyone', kinds: ['notify', 'task'] } });
    expect(await refusal(save(ANN, 'tasks/create'))).toBeUndefined();
    expect(await refusal(save(ANN, 'api/post_hook'))).toBe(HOOK_NOT_ALLOWED);
    expect(await refusal(save(ANN, 'hub/chat_send'))).toBe(HOOK_NOT_ALLOWED);
    expect(await refusal(save(ADMIN, 'api/post_hook'))).toBeUndefined();
  });

  it('refuses anyone outside the groups the admin chose, and lets their members in', async () => {
    const { store, save } = await world({ hooks: { who: [TEAM] } });
    expect(await refusal(save(ANN, 'hooks/notify'))).toBe(HOOK_NOT_ALLOWED);
    await store.table('memberships').put({ user: ANN, group: TEAM, addedBy: ADMIN, addedAt: 1 });
    expect(await refusal(save(ANN, 'hooks/notify'))).toBeUndefined();
  });

  it('gives the builder the same rules: whether the person may make hooks, and which presets', async () => {
    const { admin } = await world({ hooks: { who: 'admins', kinds: ['notify'] }, maxDepth: 3, pauseHooks: true });
    expect(await admin.rules({ id: ANN, role: 'user' })).toEqual({ mayMake: false, presets: ['notify'], admin: false, maxDepth: 3, paused: true });
    const forAdmin = await admin.rules({ id: ADMIN, role: 'admin' });
    expect(forAdmin.mayMake).toBe(true);
    expect(forAdmin.presets).toContain('fn');
  });
});
