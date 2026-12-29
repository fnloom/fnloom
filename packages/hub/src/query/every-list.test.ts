/**
 * Every list of `LIST_FIELDS`, as a member and as an admin, over the hub's real reads: the store, the catalog of paired
 * systems, the access service and the people rules. A database that keeps rows apart by person (Postgres row-level
 * security, which an extension's store driver runs these tests under) makes each list's reads as the person who asked,
 * so a table a list reads that a person's reads may not, or a row rule narrower than the list's own, fails here. Each
 * list has its case below: a list added without one fails the first test.
 */
import { ApiError } from '@ayepi/core';
import {
  IDS, LIST_FIELDS, QualifiedName, ResourceUri, SessionId, SystemName, type ActorId, type ListName, type ModelCall, type Notification, type ResourceRecord, type Session,
} from '@fnloom/core';
import { context, fn, g, kind, system, type } from '@fnloom/sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StoreAccessService } from '../access/service.ts';
import { severalPeople } from '../api/testing/rig.ts';
import { manifestFor } from '../catalog/fixtures.ts';
import { makeRun } from '../chat/testing.ts';
import { NO_FN_SEARCH } from '../index/testing.ts';
import { FakeSystem, linkRig, pairDirectly, type LinkRig } from '../link/rig.ts';
import { bumpAccessGeneration } from '../store/context-tree.ts';
import { RecordingBus } from '../testing.ts';
import { queryEnv } from './env.ts';
import { HubQuery } from './service.ts';
import { listSources } from './sources.ts';

const q = (name: string): QualifiedName => QualifiedName.parse(name);

const notes = system('notes', { description: 'Notes.' }).with({
  types: { Note: type({ description: 'A note.', shape: g.obj({ id: g.text(), text: g.text() }), display: { label: 'Note', title: 'id' } }) },
  kinds: { saved: kind({ description: 'A saved note search.', applicability: 'When a search is kept.', payload: g.obj({ text: g.text() }) }) },
  fns: {
    read: fn({ description: 'Read a note.', args: g.obj({ id: g.text() }), returns: g.text(), effects: { mode: 'read' } }),
    keep: fn({ description: 'Keep a search as a fn.', args: g.obj({ text: g.text() }), returns: g.text(), effects: { mode: 'write', registry: [{ thing: 'fns', action: 'create', kind: 'notes/saved' }] } }),
  },
  context: { guide: context({ description: 'How notes work.', content: 'Read one with @notes/read.' }) },
});

const ada = IDS.actor.parse('act_ada');
const bo = IDS.actor.parse('act_bo');
const cy = IDS.actor.parse('act_cy');
const team = IDS.actor.parse('act_team');
const admin = { id: ada, role: 'admin' as const };
const member = { id: bo, role: 'member' as const };

const chatOf = (owner: ActorId): SessionId => SessionId.parse(`ses_${owner.slice(4)}`);
const session = (owner: ActorId): Session => ({
  id: chatOf(owner), title: `${owner}'s chat`, owner, agent: q('hub/chat'), participants: [], systems: 'all', tools: [], context: [], status: 'idle',
  transcript: [], createdAt: 1, updatedAt: 1, archived: false,
});
const notification = (user: ActorId): Notification => ({
  id: IDS.notification.parse(`ntf_${user.slice(4)}`), user, reason: 'message', title: 'Hi', body: 'A message', link: { session: chatOf(user) }, read: false, pushed: false, createdAt: 4,
});
const modelCall = (owner: ActorId): ModelCall => ({
  id: IDS.modelCall.parse(`mdl_${owner.slice(4)}`), provider: 'p', model: 'm', modality: 'chat', units: { modality: 'chat', input: 10, output: 5 }, cost: 0.001, status: 'done',
  sent: 0, received: 0, queued: 0, total: 30, startedAt: 1, session: chatOf(owner),
});
/** A file the hub keeps for a person, private to them. */
const keptFile = (owner: ActorId): ResourceRecord => {
  const uri = ResourceUri.parse(`hub://resources/uploads/${owner.slice(4)}.png`);
  return {
    uri, system: SystemName.parse('hub'), stat: { uri, name: `${owner}.png`, type: 'file', version: 'v1' }, links: [], seenAt: 3,
    owner, share: { visibility: 'private', with: [] }, source: { from: 'upload', by: owner },
  };
};
const systemFile = ResourceUri.parse('file:///notes/a.md');

/** What a list shows each viewer: every row it has (`all`), or a member's own (the ids an item is read by), or refused to a member. */
interface Case {
  /** The ids of the items, to compare who sees what. */
  readonly id: (item: never) => string;
  /** A member: refused (an admin's list), or the rows they see. */
  readonly member: 'refused' | readonly string[] | ((all: readonly string[]) => readonly string[]);
  /** Rows an admin sees (of every list kept per person, their own). */
  readonly admin: readonly string[];
}

const by = <T>(read: (item: T) => string) => read as (item: never) => string;
/** The rows of everyone's that a member sees too (none of them per person). */
const everyone = (all: readonly string[]): readonly string[] => all;

const CASES: { readonly [L in ListName]: Case } = {
  resources: { id: by((r: ResourceRecord) => r.uri), admin: [systemFile, keptFile(bo).uri, keptFile(cy).uri], member: [systemFile, keptFile(bo).uri] },
  fns: { id: by((f: { name: string }) => f.name), admin: ['notes/keep', 'notes/read'], member: 'refused' },
  runs: { id: by((r: { id: string }) => r.id), admin: ['run_bo', 'run_cy'], member: ['run_bo'] },
  modelCalls: { id: by((c: { id: string }) => c.id), admin: ['mdl_bo', 'mdl_cy'], member: ['mdl_bo'] },
  llmCalls: { id: by((c: { id: string }) => c.id), admin: ['llm_1'], member: 'refused' },
  // everyone's chats list is their own and those shared with them, an admin's too
  sessions: { id: by((s: { id: string }) => s.id), admin: [chatOf(ada)], member: [chatOf(bo)] },
  contexts: { id: by((c: { name: string }) => c.name), admin: ['notes/guide'], member: everyone },
  notifications: { id: by((n: { id: string }) => n.id), admin: ['ntf_ada'], member: ['ntf_bo'] },
  systems: { id: by((s: { name: string }) => s.name), admin: ['notes'], member: 'refused' },
  types: { id: by((t: { name: string }) => t.name), admin: ['notes/Note'], member: everyone },
  graph: { id: by((n: { id: string }) => n.id), admin: ['fn:notes/read', 'fn:notes/keep', 'kind:notes/saved', 'type:notes/Note', 'context:notes/guide', 'system:notes'], member: everyone },
  users: { id: by((a: { id: string }) => a.id), admin: [ada, bo, cy], member: 'refused' },
  groups: { id: by((a: { id: string }) => a.id), admin: [team], member: 'refused' },
  models: { id: by((m: { id: string }) => m.id), admin: [], member: 'refused' },
};

let rig: LinkRig;
let lists: HubQuery;

beforeEach(async () => {
  rig = await linkRig();
  const fake = new FakeSystem(rig.app, notes.name, await manifestFor(notes));
  await pairDirectly(rig, fake);
  await fake.start();
  const { store } = rig;
  // the fns module keeps these as it works out facts; the graph reads them
  await store.table('fnUses').put({ fn: q('notes/keep'), uses: q('notes/read') });
  await store.table('fnTypes').put({ fn: q('notes/read'), type: q('notes/Note'), use: 'read' });
  for (const [id, role] of [[ada, 'admin'], [bo, 'member'], [cy, 'member']] as const) {
    await store.table('actors').insert({ id, kind: 'user', name: id, email: `${id}@example.com`, role, about: '', createdAt: 0, disabled: false });
  }
  await store.table('actors').insert({ id: team, kind: 'group', name: 'Team', about: '', createdAt: 0, disabled: false });
  await store.table('memberships').put({ group: team, user: cy, addedBy: ada, addedAt: 1 });
  // a running hub has its bookkeeping rows (the access generation a person's scope is kept by)
  await bumpAccessGeneration(store);
  const turn = IDS.turn.parse('trn_1');
  for (const owner of [bo, cy]) {
    await store.table('sessions').insert(session(owner));
    await store.table('runs').insert(makeRun({ id: IDS.run.parse(`run_${owner.slice(4)}`), fn: 'notes/read', turn, actor: owner, status: 'done', createdAt: 2, session: chatOf(owner) }));
    await store.table('modelCalls').insert(modelCall(owner));
    await store.table('resources').insert(keptFile(owner));
  }
  await store.table('sessions').insert(session(ada));
  for (const user of [ada, bo]) await store.table('notifications').insert(notification(user));
  await store.table('resources').insert({ uri: systemFile, system: SystemName.parse('notes'), stat: { uri: systemFile, name: 'a.md', type: 'file', version: 'v1' }, links: [], seenAt: 2 });
  await store.table('llmInteractions').insert({
    id: IDS.llmInteraction.parse('llm_1'), turn, run: IDS.run.parse('run_cy'), iteration: 0, provider: 'openrouter', model: 'm', request: { messages: [] }, cost: 0, status: 'done', priority: 'interactive', queuedAt: 1,
  });
  const access = new StoreAccessService({
    store, bus: new RecordingBus(), clock: () => 5, catalog: rig.catalog, hubActor: IDS.actor.parse('act_hub'), gate: () => Promise.resolve({ fn: () => undefined }),
    systemOf: (uri) => (uri.startsWith('file://') ? 'notes' : undefined),
  });
  lists = new HubQuery(listSources({ store, catalog: rig.catalog, access, fns: NO_FN_SEARCH, capabilities: severalPeople() }, queryEnv.parse()));
});
afterEach(() => rig.stop());

/** A list's whole page of ids for a viewer, every page read. */
async function ids(list: ListName, viewer: typeof admin | typeof member): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await lists.page(list, { limit: 100, ...(cursor === undefined ? {} : { cursor }) }, viewer);
    out.push(...page.items.map((item) => CASES[list].id(item as never)));
    cursor = page.cursor;
  } while (cursor !== undefined);
  return out.sort();
}

/** A field of the list whose values can be offered (a filterable one). */
function offeredField(list: ListName): string | undefined {
  return Object.entries(LIST_FIELDS[list].fields).find(([, decl]) => decl.filterable)?.[0];
}

const refused = (error: unknown): boolean => error instanceof ApiError && error.status === 403;

describe('every list, as a member and as an admin', () => {
  it('has a case for each list', () => {
    expect(Object.keys(CASES).sort()).toEqual(Object.keys(LIST_FIELDS).sort());
  });

  for (const list of Object.keys(LIST_FIELDS) as ListName[]) {
    it(`${list}: an admin reads every row, a member theirs or a refusal, and both its values`, async () => {
      const how = CASES[list];
      const all = await ids(list, admin);
      expect(all).toEqual(expect.arrayContaining([...how.admin]));
      const field = offeredField(list);
      if (field !== undefined) await lists.values({ list, field }, admin);
      if (how.member === 'refused') {
        await expect(ids(list, member)).rejects.toSatisfy(refused);
        if (field !== undefined) await expect(lists.values({ list, field }, member)).rejects.toSatisfy(refused);
        return;
      }
      const mine = await ids(list, member);
      expect(mine).toEqual([...(typeof how.member === 'function' ? how.member(all) : how.member)].sort());
      if (field !== undefined) await lists.values({ list, field }, member);
    });
  }
});
