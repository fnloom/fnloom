/**
 * The context fns (`registerContextFns`): each one reads its args as its web endpoint does, runs the matching
 * operation as the run's person, in its chat, with the run; a write records its run as how it is undone, and undoing
 * a run puts back what it changed and says so (or that there was nothing left to undo).
 */
import { hub } from '@fnloom/sdk';
import { IDS, type Json, type UndoOutcome } from '@fnloom/core';
import { describe, expect, it, vi } from 'vitest';
import type { HubFnCtx, HubFns } from '../execution/executors.ts';
import type { ResourceServices } from '../resources/index.ts';
import { contextAsking, registerContextFns, undoContextRun } from './fns.ts';

const RUN = IDS.run.parse('run_ctx');
const USER = IDS.actor.parse('act_ada');
const SESSION = IDS.session.parse('ses_1');

type Impl = (args: unknown, ctx: HubFnCtx) => Promise<unknown>;
type Undo = (payload: unknown, ctx: { info: { user: { id: string } } }) => Promise<UndoOutcome>;

/** A stand-in holding only the members the code under test uses. */
function standIn<T>(value: unknown): T {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a fake with only the members the fns read and call
  return value as T;
}

/** A run's context: who, which chat, and the undo it records. */
function ctxOf(role: 'admin' | 'member' = 'member', session: typeof SESSION | null = SESSION): HubFnCtx & { undoWith: ReturnType<typeof vi.fn> } {
  return standIn({
    request: { run: { id: RUN, user: { id: USER, role }, ...(session === null ? {} : { session }) } },
    signal: new AbortController().signal, undoWith: vi.fn(), progress: vi.fn(),
  });
}

/** Resources whose every operation answers with its own name, and how many items a run changed. */
function fakeResources(changed: number, undone: { items: number; proposals: number }) {
  const op = (name: string) => vi.fn(() => Promise.resolve({ op: name }));
  const resources = {
    context: { update: op('update') },
    owners: {
      edit: op('edit'), tree: op('tree'), addGroup: op('addGroup'), updateGroup: op('updateGroup'), removeGroup: op('removeGroup'), move: op('move'),
      setOwner: op('setOwner'), historyPage: op('historyPage'), revert: op('revert'), proposals: op('proposals'), decide: op('decide'),
      history: { ofRun: vi.fn(() => Promise.resolve(Array.from({ length: changed }, () => ({})))) },
      undoRun: vi.fn(() => Promise.resolve(undone)),
    },
    sweep: { sweep: op('sweep') },
    folders: { export: op('export'), import: op('import') },
    questions: { review: { review: op('review'), setStatus: op('setStatus'), merge: op('merge'), notDuplicate: op('notDuplicate') } },
    insight: { tracer: { test: op('trace') } },
  };
  return resources;
}

function registered(resources: ReturnType<typeof fakeResources>) {
  const impls = new Map<string, Impl>();
  const undos = new Map<string, Undo>();
  const fns = {
    register: (ref: { name: string }, impl: Impl) => { impls.set(ref.name, impl); },
    registerUndo: (ref: { name: string }, _type: unknown, undo: Undo) => { undos.set(ref.name, undo); },
  };
  registerContextFns(standIn<HubFns>(fns), () => standIn<ResourceServices>(resources));
  return { impls, undos };
}

const NAME = 'fs/guide';
/** Valid args for each context fn, with the operation it runs and whether its run can be undone. */
const CALLS: ReadonlyArray<[keyof typeof hub.fns, Json, string, boolean]> = [
  ['memory_update', { name: NAME, text: 'New words.' }, 'update', true],
  ['ctx_edit', { name: NAME, text: 'New words.' }, 'edit', true],
  ['ctx_groups', {}, 'tree', false],
  ['ctx_group_add', { name: 'Kitchen' }, 'addGroup', false],
  ['ctx_group_update', { id: 'shared', name: 'All' }, 'updateGroup', false],
  ['ctx_group_remove', { id: 'shared' }, 'removeGroup', false],
  ['ctx_move', { names: [NAME], group: 'shared' }, 'move', true],
  ['ctx_owner_set', { names: [NAME], owner: 'act_bo' }, 'setOwner', true],
  ['ctx_history', { name: NAME }, 'historyPage', false],
  ['ctx_revert', { name: NAME, change: 'cch_1' }, 'revert', true],
  ['ctx_proposals', {}, 'proposals', false],
  ['ctx_decide', { ids: ['cpr_1'], decision: 'accept' }, 'decide', true],
  ['ctx_sweep', { groups: ['shared'] }, 'sweep', false],
  ['ctx_export', { group: 'shared' }, 'export', false],
  ['ctx_import', { group: 'shared', files: [{ path: 'a.md', text: 'Hello.' }] }, 'import', true],
  ['ctx_review', {}, 'review', false],
  ['ctx_status', { names: [NAME], action: 'hide' }, 'setStatus', true],
  ['ctx_merge', { keep: NAME, drop: 'fs/other' }, 'merge', true],
  ['ctx_not_duplicate', { name: NAME, of: 'fs/other' }, 'notDuplicate', false],
  ['ctx_trace', { text: 'how do I read a file' }, 'trace', false],
];

describe('the context fns', () => {
  it('ask as the run’s person, in its chat, with the run', () => {
    expect(contextAsking(ctxOf('admin'))).toEqual({ actor: USER, run: RUN, admin: true, session: SESSION });
    expect(contextAsking(ctxOf('member', null))).toEqual({ actor: USER, run: RUN, admin: false });
  });

  it('run each operation with the args read, and record the run as the undo of each write', async () => {
    const resources = fakeResources(0, { items: 0, proposals: 0 });
    const { impls, undos } = registered(resources);
    expect(impls.size).toBe(CALLS.length);
    for (const [name, args, op, undoable] of CALLS) {
      const impl = impls.get(hub.fns[name].name);
      expect(impl, name).toBeDefined();
      const ctx = ctxOf();
      expect(await impl?.(args, ctx), name).toEqual({ op });
      expect(ctx.undoWith.mock.calls, name).toEqual(undoable ? [[{ run: RUN }]] : []);
      expect(undos.has(hub.fns[name].name), name).toBe(undoable);
    }
    // the person's own operations got the asker: an edit by this run, a trace as the person (not an admin)
    expect(resources.owners.edit).toHaveBeenCalledWith({ name: NAME, text: 'New words.' }, { actor: USER, run: RUN, admin: false, session: SESSION });
    expect(resources.insight.tracer.test).toHaveBeenCalledWith(expect.objectContaining({ text: 'how do I read a file' }), { actor: USER, admin: false }, expect.any(AbortSignal));
    // remember and forget are undone the same way
    expect(undos.has(hub.fns.remember.name)).toBe(true);
    expect(undos.has(hub.fns.forget.name)).toBe(true);
  });

  it('refuse args their endpoint refuses, running nothing', async () => {
    const resources = fakeResources(0, { items: 0, proposals: 0 });
    const { impls } = registered(resources);
    await expect(impls.get(hub.fns.ctx_move.name)?.({ names: [], group: 'shared' }, ctxOf())).rejects.toThrow();
    expect(resources.owners.move).not.toHaveBeenCalled();
  });

  it('undo a run: each item put back, and its proposals withdrawn, or nothing left to undo', async () => {
    const by = IDS.actor.parse('act_admin');
    const as = (changed: number, items: number, proposals: number) => standIn<ResourceServices>(fakeResources(changed, { items, proposals }));
    expect(await undoContextRun(as(0, 0, 0), { run: RUN }, by)).toEqual({ status: 'gone' });
    expect(await undoContextRun(as(0, 0, 2), { run: RUN }, by)).toEqual({ status: 'undone', summary: '2 proposals withdrawn' });
    expect(await undoContextRun(as(3, 3, 0), { run: RUN }, by)).toEqual({ status: 'undone', summary: '3 context items put back' });
    expect(await undoContextRun(as(1, 1, 4), { run: RUN }, by)).toEqual({ status: 'undone', summary: '1 context items put back, 4 proposals withdrawn' });
    // the registered undos run the same, as the person undoing
    const resources = fakeResources(2, { items: 2, proposals: 0 });
    const { undos } = registered(resources);
    for (const name of [hub.fns.ctx_edit.name, hub.fns.remember.name, hub.fns.forget.name]) {
      expect(await undos.get(name)?.({ run: RUN }, { info: { user: { id: by } } })).toEqual({ status: 'undone', summary: '2 context items put back' });
    }
    expect(resources.owners.undoRun).toHaveBeenCalledWith(RUN, by);
  });
});
