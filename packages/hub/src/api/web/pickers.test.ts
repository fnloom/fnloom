import { ActorId, KindRecord, QualifiedName, RecordId, ResourceUri, SystemName, TypeRecord, type Actor, type DataRecord } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { openScope, type AccessScope } from '../../access/index.ts';
import { FixtureCatalog } from '../../chat/testing.ts';
import { queryEnv } from '../../query/env.ts';
import { testStore } from '../../testing.ts';
import { matchScore, pick, type PickerDeps } from './pickers.ts';
import { seeing } from '../../access/testing.ts';

const ADA = ActorId.parse('act_ada');
const person = (id: string, name: string): Actor => ({ id: ActorId.parse(id), kind: 'user', name, email: `${name}@x`, role: 'member', about: '', createdAt: 0, disabled: false });

async function world(scope: Partial<AccessScope> = {}): Promise<PickerDeps> {
  const store = await testStore();
  for (const actor of [person('act_ada', 'Ada'), person('act_ben', 'Ben')]) await store.table('actors').insert(actor);
  const catalog = new FixtureCatalog();
  catalog.addFn('fs', { name: 'read', description: 'Read a file.' });
  catalog.addFn('fs', { name: 'grep', description: 'Search files for text.' });
  catalog.addFn('notes', { name: 'secret', description: 'Private notes.' });
  return {
    access: { scope: (actor) => Promise.resolve({ ...openScope(actor), ...scope }) },
    catalog,
    // the fns search stands in for the hub's database: words in the name or description, only what the asker sees
    fns: {
      search: async (query, asker) => {
        const words = query.text?.toLowerCase() ?? '';
        const seen = (await catalog.fns({})).filter((fn) => asker.access.seesFn(fn) && `${fn.name} ${fn.decl.description}`.toLowerCase().includes(words));
        return { items: seen.map((fn) => ({ item: 'fn' as const, name: fn.name, system: fn.system, description: fn.decl.description, available: true })) };
      },
    },
    store,
    llm: { models: () => Promise.resolve([{ id: 'qwen2.5:3b', provider: 'ollama', name: 'Qwen 2.5 3B', capabilities: ['chat'] }, { id: 'qwen-old', provider: 'openrouter', name: 'Qwen Old', capabilities: ['chat'], deprecated: true }]) },
    settings: queryEnv.parse(),
  };
}

describe('pick', () => {
  it('ranks exact and prefix matches first, and searches hints last', () => {
    const option = { value: 'fs/read', label: 'fs/read', hint: 'Read a file.' };
    expect(matchScore(option, 'fs/read')).toBeGreaterThan(matchScore(option, 'fs'));
    expect(matchScore(option, 'read')).toBeGreaterThan(matchScore(option, 'ea'));
    expect(matchScore(option, 'file')).toBe(1);
    expect(matchScore(option, 'nope')).toBe(0);
  });

  it('answers only what the asker may see, best match first', async () => {
    const deps = await world({ seesFn: (fn) => fn.system !== 'notes' });
    expect((await pick(deps, ADA, { source: 'fn', text: '' })).map((o) => o.value)).toEqual(['fs/read', 'fs/grep']);
    expect((await pick(deps, ADA, { source: 'fn', text: 'grep' })).map((o) => o.value)).toEqual(['fs/grep']);
    expect((await pick(deps, ADA, { source: 'fn', text: 'search' })).map((o) => o.value)).toEqual(['fs/grep']);
    expect(await pick(deps, ADA, { source: 'fn', text: 'grep' })).toEqual([{ value: 'fs/grep', label: 'fs/grep', hint: 'Search files for text.', icon: 'fn' }]);
    expect(await pick(deps, ADA, { source: 'person', text: 'be' })).toEqual([{ value: 'act_ben', label: 'Ben', hint: 'Ben@x', icon: 'person' }]);
    expect(await pick(deps, ADA, { source: 'model', text: 'qwen' })).toEqual([{ value: 'qwen2.5:3b', label: 'Qwen 2.5 3B', hint: 'ollama' }]);
  });

  it('leaves deprecated models out of a model search unless asked, but labels a chosen one', async () => {
    const deps = await world({});
    expect((await pick(deps, ADA, { source: 'model', text: 'qwen' })).map((o) => o.value)).toEqual(['qwen2.5:3b']);
    expect((await pick(deps, ADA, { source: 'model', text: 'qwen', includeDeprecated: true })).map((o) => o.value)).toEqual(['qwen2.5:3b', 'qwen-old']);
    expect(await pick(deps, ADA, { source: 'model', values: ['qwen-old'] })).toEqual([{ value: 'qwen-old', label: 'Qwen Old', hint: 'openrouter' }]);
  });

  it('labels chips by value, marking values that are gone or hidden as missing', async () => {
    const deps = await world({ seesFn: (fn) => fn.system !== 'notes' });
    expect(await pick(deps, ADA, { source: 'fn', values: ['fs/read', 'notes/secret', 'fs/gone'] })).toEqual([
      { value: 'fs/read', label: 'fs/read', hint: 'Read a file.', icon: 'fn' },
      { value: 'notes/secret', label: 'notes/secret', missing: true },
      { value: 'fs/gone', label: 'fs/gone', missing: true },
    ]);
    expect((await pick(deps, ADA, { source: 'kind', text: 'nat' }))[0]?.value).toBe('native');
  });

  it('reads systems, context, people, groups, resources, types and kinds from the store', async () => {
    const deps = await world({ ...seeing((uri) => !uri.includes('secret')) });
    const fs = SystemName.parse('fs');
    await deps.store.table('systems').insert({ name: fs, description: 'Files.', status: 'connected', enabled: { functions: true, renderers: true }, version: '1', manifestHash: 'h', actor: ADA });
    await deps.store.table('context').insert(new FixtureCatalog().addContext('fs', { name: 'guide', description: 'How to use fs.' }));
    await deps.store.table('actors').insert({ id: ActorId.parse('act_team'), kind: 'group', name: 'Team', about: '', createdAt: 0, disabled: false });
    for (const name of ['notes.md', 'secret.md']) {
      const uri = ResourceUri.parse(`fs://work/${name}`);
      await deps.store.table('resources').insert({ uri, system: fs, stat: { uri, name, type: 'file', version: 'v1' }, links: [], seenAt: 1 });
    }
    await deps.store.table('types').insert(TypeRecord.parse({ name: QualifiedName.parse('fs/Entry'), system: fs, description: 'A file.', def: { name: 'text' }, display: { label: 'Entry' }, references: [], updatedAt: 1 }));
    await deps.store.table('kinds').insert(KindRecord.parse({ name: QualifiedName.parse('input/form'), system: SystemName.parse('input'), decl: { name: 'form', description: 'A form.', applicability: 'Asking.', payload: { name: 'text' }, approveChanges: false } }));
    const values = async (source: Parameters<typeof pick>[2]['source']) => (await pick(deps, ADA, { source, text: '' })).map((o) => o.value);
    expect(await values('system')).toEqual(['fs']);
    expect(await values('context')).toEqual(['fs/guide']);
    expect(await values('group')).toEqual(['act_team']);
    expect(await values('resource')).toEqual(['fs://work/notes.md']);
    expect(await values('type')).toEqual(['fs/Entry']);
    expect(await values('kind')).toEqual(['native', 'input/form']);
  });

  it('lists the memories of another person only where their scope reaches the asker', async () => {
    const deps = await world();
    const BEN = ActorId.parse('act_ben');
    const memory = (name: string, scope: { to: 'user'; user: ActorId } | { to: 'everyone' }) => ({
      ...new FixtureCatalog().addContext('hub', { name, description: `About ${name}.` }), origin: { type: 'memory' as const, scope, author: BEN },
    });
    await deps.store.table('context').insert(memory('bens-diary', { to: 'user', user: BEN }));
    await deps.store.table('context').insert(memory('team-notes', { to: 'everyone' }));
    expect((await pick(deps, ADA, { source: 'context', text: '' })).map((o) => o.value)).toEqual(['hub/team-notes']);
    expect((await pick(deps, BEN, { source: 'context', text: '' })).map((o) => o.value).sort()).toEqual(['hub/bens-diary', 'hub/team-notes']);
  });

  it("picks a stored type's records as the asker sees them, by title, and labels their ids", async () => {
    const TASK = QualifiedName.parse('tasks/Task');
    const record = (id: string, title: string): DataRecord => ({ id: RecordId.parse(id), type: TASK, value: { title }, title, version: 1, createdAt: 1, updatedAt: 1 });
    const records = [record('rec_000001', 'Paint the fence'), record('rec_000002', 'File taxes')];
    const asked: unknown[] = [];
    const deps: PickerDeps = {
      ...(await world()),
      // the data system stands in: words in the title, only the type asked for, as the asker
      data: {
        find: (query, asker) => {
          asked.push({ type: query.type, search: query.search, limit: query.query?.limit, actor: asker.actor });
          const words = query.search?.toLowerCase() ?? '';
          return Promise.resolve({ items: query.type === TASK ? records.filter((r) => r.title.toLowerCase().includes(words)) : [] });
        },
        get: (query) => Promise.resolve(query.type === TASK ? records.find((r) => r.id === query.id) : undefined),
      },
    };
    expect(await pick(deps, ADA, { source: 'record', type: TASK, text: 'tax' })).toEqual([{ value: 'rec_000002', label: 'File taxes', hint: 'tasks/Task', icon: 'database' }]);
    expect((await pick(deps, ADA, { source: 'record', type: TASK, limit: 5 })).map((o) => o.label)).toEqual(['Paint the fence', 'File taxes']);
    expect(asked).toEqual([{ type: TASK, search: 'tax', limit: 20, actor: ADA }, { type: TASK, search: undefined, limit: 5, actor: ADA }]);
    expect(await pick(deps, ADA, { source: 'record', type: TASK, values: ['rec_000001', 'rec_000009', 'not-an-id'] })).toEqual([
      { value: 'rec_000001', label: 'Paint the fence', hint: 'tasks/Task', icon: 'database' },
      { value: 'rec_000009', label: 'rec_000009', missing: true },
      { value: 'not-an-id', label: 'not-an-id', missing: true },
    ]);
    // no stored type named: nothing to offer
    expect(await pick(deps, ADA, { source: 'record', text: 'tax' })).toEqual([]);
  });
});
