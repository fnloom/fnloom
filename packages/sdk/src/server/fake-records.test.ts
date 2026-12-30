/**
 * The fake hub's data system keeps to the same ownership rules as the hub: a person-owned type is read and written
 * only in a run (as its person), and one person's records are hidden from another.
 */
import { describe, expect, it } from 'vitest';
import { ActorId, QualifiedName, RECORD_MOVED_ON, RunId, TypeDecl, type ListQuery } from '@fnloom/core';
import { CallFailed } from '../ctx.ts';
import { isRecordMoved } from '../record-moved.ts';
import { FakeRecords, type StoredTypeDecl } from './fake-records.ts';

const NOTE = QualifiedName.parse('notes/Note');
const RUN = RunId.parse('run_1');
const ANN = ActorId.parse('act_ann');
const BOB = ActorId.parse('act_bob');
const ALL: ListQuery = { limit: 10 };

const decl: StoredTypeDecl = {
  ...TypeDecl.parse({ name: 'Note', description: 'A note.', def: { name: 'obj', props: { title: { type: { name: 'text' } } } }, display: { label: 'Note' }, methods: [] }),
  records: { shape: 'table', owner: 'person', search: { text: ['title'], embed: false } },
};

/** A fake whose run acts for whoever `as.actor` names. */
function fake() {
  const as = { actor: ANN };
  const records = new FakeRecords((name) => (name === NOTE ? decl : undefined), () => as.actor);
  return { records, as };
}

describe('person-owned records on the fake hub', () => {
  it('lets the system keep every record of its own types outside a run, keeping each owner', () => {
    const { records, as } = fake();
    const ann = records.save({ type: NOTE, value: { title: 'Ann note' }, run: RUN });
    as.actor = BOB;
    expect(records.find({ type: NOTE, query: ALL }).items.map((record) => record.id)).toEqual([ann.id]);
    expect(records.save({ type: NOTE, id: ann.id, value: { title: 'done' } }).owner).toBe(ANN);
  });

  it('hides one person\'s records from another', () => {
    const { records, as } = fake();
    const ann = records.save({ type: NOTE, value: { title: 'Ann\'s' }, run: RUN });
    expect(records.get({ type: NOTE, id: ann.id, run: RUN }).record?.owner).toBe(ANN);
    as.actor = BOB;
    expect(records.find({ type: NOTE, query: ALL, run: RUN }).items).toEqual([]);
    expect(records.get({ type: NOTE, id: ann.id, run: RUN })).toEqual({});
    expect(() => records.save({ type: NOTE, id: ann.id, value: { title: 'mine now' }, run: RUN })).toThrow(/No notes\/Note record/);
  });
});

describe('declared refs on the fake hub', () => {
  const BOARD = QualifiedName.parse('work/Board');
  const TASK = QualifiedName.parse('work/Task');
  const TAG = QualifiedName.parse('work/Tag');
  const stored = (name: string, props: Record<string, unknown>, refs?: NonNullable<StoredTypeDecl['records']['refs']>): StoredTypeDecl => ({
    ...TypeDecl.parse({ name, description: name, def: { name: 'obj', props }, display: { label: name, title: 'name' }, methods: [] }),
    records: { shape: 'table', owner: 'shared', search: { text: [], embed: false }, ...(refs === undefined ? {} : { refs }) },
  });
  const text = { type: { name: 'text' } };
  const types = new Map<QualifiedName, StoredTypeDecl>([
    [BOARD, stored('Board', { name: text })],
    [TAG, stored('Tag', { name: text })],
    [TASK, stored('Task', { name: text, board: text, tags: { type: { name: 'list', generic: { V: { name: 'text' } } } } }, {
      board: { to: BOARD, onRemove: 'refuse' }, tags: { to: TAG, many: true, onRemove: 'clear' },
    })],
  ]);
  const records = () => new FakeRecords((name) => types.get(name), () => ANN, () => [...types].map(([name, decl]) => ({ name, decl })));

  it("refuses a save naming a record that isn't there, as the hub does", () => {
    const fake = records();
    const board = fake.save({ type: BOARD, value: { name: 'Launch' } });
    expect(fake.save({ type: TASK, value: { name: 'Ship', board: board.id, tags: [] } }).version).toBe(1);
    expect(() => fake.save({ type: TASK, value: { name: 'Lost', board: 'rec_nope', tags: [] } })).toThrow('board: no work/Board rec_nope');
  });

  it('refuses a removal a refuse ref names, and clears a clear ref', () => {
    const fake = records();
    const board = fake.save({ type: BOARD, value: { name: 'Launch' } });
    const tag = fake.save({ type: TAG, value: { name: 'urgent' } });
    const task = fake.save({ type: TASK, value: { name: 'Ship', board: board.id, tags: [tag.id] } });
    expect(() => fake.remove({ type: BOARD, id: board.id })).toThrow('which refuse its removal');
    expect(fake.remove({ type: TAG, id: tag.id })).toEqual({ removed: true });
    expect(fake.records.get(task.id)).toMatchObject({ value: { name: 'Ship', board: board.id, tags: [] }, version: 2 });
  });
});

describe('a save that lost a race', () => {
  it('is refused with the hub\'s own code, so a system\'s conflict branch runs the same under test', () => {
    const { records } = fake();
    const note = records.save({ type: NOTE, value: { title: 'First' }, run: RUN });
    records.save({ type: NOTE, id: note.id, value: { title: 'Second' }, run: RUN, expect: 1 });
    let refused: unknown;
    try { records.save({ type: NOTE, id: note.id, value: { title: 'Late' }, run: RUN, expect: 1 }); } catch (error) { refused = error; }
    expect(refused).toMatchObject({ status: 409, code: RECORD_MOVED_ON });
    expect(isRecordMoved(refused)).toBe(true);
  });

  it('is told apart from other failures, also when a called fn failed with it', () => {
    expect(isRecordMoved(new CallFailed(undefined, { class: 'caller', code: RECORD_MOVED_ON, message: 'moved on' }))).toBe(true);
    expect(isRecordMoved(new CallFailed(undefined, { class: 'cancelled' }))).toBe(false);
    expect(isRecordMoved(new CallFailed(undefined, { class: 'caller', code: 'NOT_FOUND', message: 'gone' }))).toBe(false);
    expect(isRecordMoved(new Error(`409 ${RECORD_MOVED_ON}: read it again`))).toBe(true);
    expect(isRecordMoved(new Error('The version is wrong'))).toBe(false);
    expect(isRecordMoved({ code: RECORD_MOVED_ON })).toBe(true);
    expect(isRecordMoved(undefined)).toBe(false);
  });
});
