/**
 * The hub's reads shared by the web API and the hub fns: an item's history only of an item the person sees, lists of
 * model calls that can't be searched by model for someone the hub hides model names from, a member's own runs and
 * model calls, single calls that are missing, and a system's output for admins only.
 */
import { describe, expect, it } from 'vitest';
import {
  ActorId, mintId, QualifiedName, RunId, SystemName, TurnId, type ContextRecord, type FnRecord, type Run, type TypeRecord, type UserView,
} from '@fnloom/core';
import { openScope } from '../access/index.ts';
import { setModelVisibility } from '../chat/model-visibility.ts';
import { hubReads } from './reads.ts';
import { rig, type Fakes } from './testing/rig.ts';

const admin: UserView = { id: ActorId.parse('act_admin'), kind: 'user', name: 'Admin', email: 'admin@example.com', role: 'admin' };
const member: UserView = { ...admin, id: ActorId.parse('act_member'), name: 'Member', email: 'member@example.com', role: 'member' };
const fs = SystemName.parse('fs');
const hidden = SystemName.parse('hidden');

const run = (id: string, actor: ActorId): Run => ({
  id: RunId.parse(id), fn: QualifiedName.parse('fs/read'), fnVersion: 'v1', kind: 'native', system: fs, root: RunId.parse(id), turn: TurnId.parse('trn_1'), key: id, actor, caller: actor,
  args: {}, status: 'done', allowed: { cancel: true, pause: false, background: true }, cost: 0, totalCost: 0, priority: 'interactive', background: false, attempt: 1, errors: [],
  stateChanges: [], createdAt: 1,
});

/** A record with only the fields the code under test reads. */
function partial<T>(fields: Partial<T>): T {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- only the given fields are read
  return fields as T;
}

/** Reads over a rig with these fakes; the person sees every system but `hidden`, and none of the items whose names end in "/secret". */
async function reads(fakes: Fakes = {}) {
  const secret = (name: string) => name.endsWith('/secret');
  const r = await rig({
    access: {
      scope: (actor) => Promise.resolve({
        ...openScope(actor), seesSystem: (system) => system !== hidden,
        seesFn: (fn) => !secret(fn.name), seesType: (type) => !('name' in type && secret(String(type.name))), seesContext: (item) => !secret(item.name),
      }),
    },
    catalog: {
      fn: (name) => Promise.resolve(name.endsWith('/missing') ? undefined : partial<FnRecord>({ name })),
      type: (name) => Promise.resolve(partial<TypeRecord>({ name, system: fs })),
      context: (name) => Promise.resolve(partial<ContextRecord>({ name })),
      ...fakes.catalog,
    },
    ...fakes,
  });
  return { r, reads: hubReads(r.hub) };
}

describe('hub reads', () => {
  it('give an item’s history only of an item the person sees, in a system they see', async () => {
    const { reads: ops } = await reads();
    const history = (section: 'fns' | 'types' | 'context' | 'roots', name: string, system = fs) => ops.item_versions({ system, section, name, limit: 10 }, member);
    for (const [section, name] of [['fns', 'fs/secret'], ['types', 'fs/secret'], ['context', 'fs/secret']] as const) {
      await expect(history(section, name), `${section} ${name}`).rejects.toMatchObject({ status: 404, code: 'NO_SUCH_ITEM' });
    }
    await expect(history('fns', 'fs/read', hidden)).rejects.toMatchObject({ status: 404 });
    // seen, unknown to the catalog, not a qualified name, or a section with no sharing of its own: its history (none yet)
    for (const [section, name] of [['fns', 'fs/read'], ['fns', 'fs/missing'], ['types', 'fs/file'], ['context', 'fs/note'], ['roots', 'fs/secret'], ['fns', 'not qualified']] as const) {
      expect((await history(section, name)).items, `${section} ${name}`).toEqual([]);
    }
  });

  it('refuse searching, filtering or sorting model calls by model for someone the hub hides model names from', async () => {
    const { r, reads: ops } = await reads();
    await setModelVisibility(r.store, { who: 'admins', except: [] }, admin.id, 1);
    await expect(ops.query({ list: 'llmCalls', query: { text: 'gpt' } }, member)).rejects.toMatchObject({ status: 403, code: 'MODELS_HIDDEN' });
    await expect(ops.query({ list: 'modelCalls', query: { filters: [{ field: 'model', op: 'is', value: 'gpt' }] } }, member)).rejects.toMatchObject({ status: 403 });
    await expect(ops.query({ list: 'modelCalls', query: { sort: [{ field: 'provider', dir: 'asc' }] } }, member)).rejects.toMatchObject({ status: 403 });
    await expect(ops.model_calls({ query: { text: 'gpt' } }, member)).rejects.toMatchObject({ status: 403 });
    // other fields, other lists, and admins are fine
    expect((await ops.query({ list: 'modelCalls', query: {} }, member)).items).toEqual([]);
    expect((await ops.query({ list: 'runs', query: { text: 'gpt' } }, member)).items).toEqual([]);
    expect((await ops.query({ list: 'llmCalls', query: { text: 'gpt' } }, admin)).items).toEqual([]);
  });

  it('show a member their own runs and the model calls of a run they can see', async () => {
    const listed: unknown[] = [];
    const { r, reads: ops } = await reads({
      execution: { runs: { get: (id) => r.store.table('runs').get(id) } },
      metrics: { calls: { list: (query) => { listed.push(query); return Promise.resolve({ items: [] }); }, get: () => Promise.resolve(undefined) } },
    });
    await r.store.table('runs').insert(run('run_mine', member.id));
    await r.store.table('runs').insert(run('run_theirs', admin.id));
    expect((await ops.runs_list({}, member)).items.map((one) => one.id)).toEqual(['run_mine']);
    expect((await ops.runs_list({ limit: 10 }, admin)).items).toHaveLength(2);

    await expect(ops.model_calls({}, member)).rejects.toMatchObject({ status: 403, code: 'ADMIN_ONLY' });
    await expect(ops.model_calls({ run: RunId.parse('run_theirs') }, member)).rejects.toMatchObject({ status: 404 });
    expect(await ops.model_calls({ run: RunId.parse('run_mine') }, member)).toEqual({ items: [] });
    expect(await ops.model_calls({}, admin)).toEqual({ items: [] });
    expect(listed).toEqual([{ run: 'run_mine' }, {}]);
    expect((await ops.model_calls({ query: {} }, admin)).items).toEqual([]);

    await expect(ops.modelCall(mintId('modelCall'))).rejects.toMatchObject({ status: 404, code: 'MODEL_CALL_NOT_FOUND' });
    await expect(ops.llm_call({ id: mintId('llmInteraction') }, admin)).rejects.toMatchObject({ status: 404, code: 'LLM_CALL_NOT_FOUND' });
    await r.store.table('llmInteractions').insert({
      id: mintId('llmInteraction'), turn: TurnId.parse('trn_1'), run: RunId.parse('run_theirs'), iteration: 0, provider: 'openrouter', model: 'm', request: { messages: [] },
      cost: 0, status: 'done', priority: 'interactive', queuedAt: 1,
    });
    const [call] = (await r.store.table('llmInteractions').find({ limit: 1 })).items;
    if (call === undefined) throw new Error('no call');
    expect((await ops.llm_call({ id: call.id }, admin)).model).toBe('m');
    // the run it belongs to is someone else's
    await expect(ops.llm_call({ id: call.id }, member)).rejects.toMatchObject({ status: 404 });
  });

  it('show a system’s output to admins only, and list systems by a query', async () => {
    const { reads: ops } = await reads({ link: { output: { read: (query, lines) => Promise.resolve([{ at: 1, stream: 'stdout', text: `${query.system}: ${String(lines)} lines` }]) } } });
    expect(() => ops.system_logs({ system: fs }, member)).toThrow('only an admin');
    expect(await ops.system_logs({ system: fs, limit: 5 }, admin)).toEqual([{ at: 1, stream: 'stdout', text: 'fs: 5 lines' }]);
    expect(await ops.systems_list({ query: {} }, admin)).toEqual([]);
  });
});
