/**
 * Declared refs on stored types (`RecordStorage.refs`): what a declaration may say (`refsProblems`, `refFieldProblems`),
 * the relations they make for the records query engine (`relationsOf`, both ways), and a manifest's refs between a hub
 * and a system of different ages (the refs are a deeper key: an older side strips them, and nothing needs them).
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { fitLinkBody, LINK_V1_HUB_BODY_KEYS } from './link.ts';
import { RecordStorage, refFieldProblems, refsProblems, type GinTypeDef, type RecordStorage as Storage } from './index.ts';
import { QualifiedName } from './primitives.ts';
import { relationsOf, refsTo, type RefsOfType } from './record-refs.ts';

const text: GinTypeDef = { name: 'text' };
const optional = (type: GinTypeDef): GinTypeDef => ({ name: 'optional', generic: { T: type } });
const list = (type: GinTypeDef): GinTypeDef => ({ name: 'list', generic: { V: type } });
const TASK_DEF: GinTypeDef = {
  name: 'obj', props: {
    title: { type: text }, board: { type: text }, tags: { type: list(text) }, contact: { type: optional(text) }, owner: { type: optional(text) }, stars: { type: { name: 'num' } },
  },
};
const base: Storage = { shape: 'table', owner: 'shared', search: { text: [], embed: false } };

const TASK = QualifiedName.parse('work/Task');
const BOARD = QualifiedName.parse('work/Board');
const TAG = QualifiedName.parse('work/Tag');
const CONTACT = QualifiedName.parse('crm/Contact');
const NOTE = QualifiedName.parse('crm/Note');
const VAULT = QualifiedName.parse('secret/Vault');

describe('declaring refs', () => {
  it('takes refs to stored types and hub things, with inverses and removal rules only where they mean something', () => {
    const storage = RecordStorage.parse({
      ...base, indexes: ['stars'],
      refs: {
        board: { to: BOARD, inverse: 'tasks', onRemove: 'refuse' }, tags: { to: TAG, many: true, onRemove: 'clear' }, contact: { to: CONTACT }, owner: { to: 'person' },
      },
    });
    expect(storage.refs?.['board']).toEqual({ to: BOARD, inverse: 'tasks', onRemove: 'refuse' });
    expect(refFieldProblems(TASK_DEF, storage)).toEqual([]);
    // a person has no inverse and is never removed, so nothing clears or refuses for one
    expect(RecordStorage.safeParse({ ...base, refs: { owner: { to: 'person', inverse: 'tasks' } } }).success).toBe(false);
    expect(RecordStorage.safeParse({ ...base, refs: { owner: { to: 'group', onRemove: 'clear' } } }).success).toBe(false);
    expect(RecordStorage.safeParse({ ...base, refs: { owner: { to: 'nobody' } } }).success).toBe(false);
    expect(refsProblems({ refs: { board: { to: BOARD, inverse: 'tasks' }, other: { to: BOARD, inverse: 'tasks' } } }).map((p) => p.message)).toEqual(['other and board both name work/Board.tasks']);
    expect(RecordStorage.safeParse({ ...base, refs: { 'not a field': { to: BOARD } } }).success).toBe(false);
    expect(RecordStorage.safeParse({ ...base, indexes: ['stars', 'stars'] }).success).toBe(false);
  });

  it("checks each ref against the type's fields: there, holding ids (a list for many), optional when it clears", () => {
    const problems = refFieldProblems(TASK_DEF, {
      refs: {
        missing: { to: BOARD }, stars: { to: BOARD }, tags: { to: TAG }, board: { to: BOARD, many: true, onRemove: 'clear' }, title: { to: BOARD, onRemove: 'clear' },
      },
      indexes: ['nope'],
    });
    expect(problems.map((p) => [p.path.join('.'), p.message])).toEqual([
      ['refs.missing', 'missing is not a top-level field of the type'],
      ['refs.stars', 'stars is a ref: the field must be text (an id)'],
      ['refs.tags', 'tags is a ref: the field must be text (an id)'],
      ['refs.board', 'board is a list ref: the field must be a list of texts'],
      ['refs.title.onRemove', 'title clears on removal, so it must be optional'],
      ['indexes.0', 'nope is not a top-level field of the type'],
    ]);
    // a field of a named type is taken on trust (it may be an id type of its system's own)
    expect(refFieldProblems({ name: 'obj', props: { board: { type: { name: 'work/Id' } } } }, { refs: { board: { to: BOARD } } })).toEqual([]);
    expect(refFieldProblems({ name: 'text' }, { refs: { board: { to: BOARD } } })).toHaveLength(1);
  });

  it('keeps refs between a hub and a system of different ages: optional, and stripped by a side that has none', () => {
    // a system from before refs: its storage reads as it always did
    expect(RecordStorage.parse(base)).toEqual(base);
    // a hub from before refs reads the storage with the keys it knows: the refs drop out, the rest stays
    const before = z.object({ shape: z.enum(['table', 'value']), owner: z.enum(['shared', 'person']), search: z.object({ text: z.array(z.string()), embed: z.boolean() }) });
    expect(before.parse({ ...base, refs: { board: { to: BOARD } }, indexes: ['board'] })).toEqual(base);
    // the manifest's top-level keys a protocol-1 hub knows: the types (and their records) travel as before
    const manifest = { name: 'work', types: [{ name: 'Task', records: { ...base, refs: { board: { to: BOARD } } } }] };
    expect(LINK_V1_HUB_BODY_KEYS['manifest']).toContain('types');
    expect(fitLinkBody(1, 'manifest', manifest, LINK_V1_HUB_BODY_KEYS)).toEqual({ data: manifest });
  });
});

describe('relations for the query engine', () => {
  const types: RefsOfType[] = [
    { name: TASK, records: { refs: { board: { to: BOARD, inverse: 'tasks', onRemove: 'refuse' }, tags: { to: TAG, many: true, inverse: 'tasks', onRemove: 'clear' }, contact: { to: CONTACT, inverse: 'tasks' }, owner: { to: 'person' }, vault: { to: VAULT } } } },
    { name: NOTE, records: { refs: { board: { to: BOARD, inverse: 'notes' } } } },
    { name: VAULT, records: { refs: { board: { to: BOARD, inverse: 'vaults' } } } },
    { name: BOARD, records: { refs: {} } },
  ];
  const sees = (type: QualifiedName): boolean => type !== VAULT;

  it("gives a type's own refs (belongs-to, or a list) with whether the reader sees what they name", () => {
    expect(relationsOf(TASK, types, sees).map((r) => [r.name, r.direction, r.other, r.cardinality, r.onRemove, r.visible])).toEqual([
      ['board', 'out', BOARD, 'one', 'refuse', true],
      ['tags', 'out', TAG, 'many', 'clear', true],
      ['contact', 'out', CONTACT, 'one', 'keep', true],
      ['owner', 'out', 'person', 'one', 'keep', true],
      // a ref to a type the reader can't see: the id only, no join
      ['vault', 'out', VAULT, 'one', 'keep', false],
    ]);
    expect(relationsOf(TASK, types, sees)[0]).toMatchObject({ from: TASK, field: 'board', to: BOARD, inverse: 'tasks', many: false });
  });

  it('gives a target its inverses (has-many) from the types the reader sees, each named by its declaring system', () => {
    expect(relationsOf(BOARD, types, sees).map((r) => [r.name, r.direction, r.from, r.field, r.cardinality])).toEqual([
      ['notes', 'in', NOTE, 'board', 'many'],
      ['tasks', 'in', TASK, 'board', 'many'],
    ]);
    // the list ref's inverse: a tag's tasks hold it in their list
    expect(relationsOf(TAG, types)).toEqual([expect.objectContaining({ name: 'tasks', direction: 'in', from: TASK, field: 'tags', many: true, cardinality: 'many' })]);
    // seen by someone who sees everything, the hidden type's inverse is there too
    expect(relationsOf(BOARD, types).map((r) => r.name)).toEqual(['notes', 'vaults', 'tasks']);
    // the refs a removal of a board's record looks at, declarers in name order
    expect(refsTo(BOARD, types).map((r) => `${r.from}.${r.field}`)).toEqual(['crm/Note.board', 'secret/Vault.board', 'work/Task.board']);
  });
});
