/**
 * The `types` fn's answer under a budget (Phil's follow-up, 2026-12-12): every detail when it fits, then fields with
 * their kinds, then field names, then the types alone, then as many types as fit; what was left out is counted, with
 * calls that show it, the biggest first and each sized to fit; `types` and `fields` narrow it and start again at every
 * detail. And a saved query from before sources were named still reads.
 */
import { createRegistry, QueryEngine, type FieldDef } from '@aeye/query';
import { describe, expect, it } from 'vitest';
import { QueryPayload } from './shapes.ts';
import { renderTypes, typeEntriesOf, type TypeEntry } from './types-fn.ts';

/** A type with `n` described fields, so its size is known to grow with `n`. */
function typeDef(name: string, n: number, count = 10) {
  const fields: FieldDef[] = [{ name: 'id', type: { kind: 'text' } }];
  for (let at = 0; at < n; at += 1) {
    fields.push({ name: `field${String(at)}`, type: { kind: 'text', values: [{ value: 'open' }, { value: 'done' }] }, description: `The ${String(at)}th thing a person keeps about a ${name}, in some detail.` });
  }
  fields.push({ name: 'due', type: { kind: 'date' }, nullable: true, description: 'When it is due.' });
  return { name, fields, count, indexes: [{ exprs: [{ expr: { kind: 'field-ref' as const, source: name, field: 'id' }, count: 1 }] }] };
}

/** Entries of some types, all of one source. */
function entries(types: ReadonlyArray<{ name: string; n: number }>): TypeEntry[] {
  const registry = createRegistry();
  for (const type of types) { registry.registerType(registry.parseType(typeDef(type.name, type.n))); }
  const engine = new QueryEngine(registry);
  return typeEntriesOf(engine, engine.registry.typeList(), { source: 'hub', group: 'Hub data: tasks', aliases: (type) => [`tasks/${type.name}`] });
}

const PLACES = [{ source: 'hub', label: 'Hub data', kind: 'hub' as const, types: 3, writes: false }];
const ALL = entries([{ name: 'Task', n: 30 }, { name: 'Board', n: 4 }, { name: 'Note', n: 8 }]);

describe('the types fn', () => {
  it('shows every field with every detail when it fits', () => {
    const answer = renderTypes(ALL, { budget: 50_000, args: {}, places: PLACES }, 'record');
    expect(answer.level).toBe(1);
    expect(answer.omitted).toBeUndefined();
    expect(answer.more).toBeUndefined();
    expect(answer.text).toContain('# Hub data: tasks');
    // describeType's own lines: the field's kind and choices, and its description
    expect(answer.text).toContain('field3: text');
    expect(answer.text).toContain('The 3th thing a person keeps about a Task');
    expect(answer.shown).toEqual({ types: 3, fields: 3 + 30 + 2 + 4 + 2 + 8 + 2 - 3 });
  });

  it('falls back level by level: fields with kinds, then names, then the types, saying what it left out and how to see it', () => {
    const full = renderTypes(ALL, { budget: 1_000_000, args: {}, places: PLACES }).text.length;
    const levels = [2, 3, 4].map((level) => {
      // the largest budget at which the answer is at this level: just under what the level above takes
      let budget = full - 1;
      let answer = renderTypes(ALL, { budget, args: {}, places: PLACES });
      while (answer.level < level && budget > 50) {
        budget = Math.floor(budget * 0.9);
        answer = renderTypes(ALL, { budget, args: {}, places: PLACES });
      }
      return answer;
    });
    const [two, three, four] = levels;
    expect(two?.level).toBe(2);
    expect(two?.text).toContain('field3: text');
    expect(two?.text).not.toContain('The 3th thing');
    expect(two?.omitted).toMatchObject({ types: 0, fields: 0 });
    expect(two?.omitted?.details).toBeGreaterThan(0);
    expect(two?.omitted?.chars).toBeGreaterThan(0);
    expect(three?.level).toBe(3);
    expect(three?.text).toContain('fields: id, field0, field1');
    expect(four?.level).toBe(4);
    expect(four?.text).toContain('- Task: ');
    expect(four?.omitted?.fields).toBe(four?.shown.types === 3 ? 3 + 30 + 2 + 4 + 2 + 8 + 2 - 3 : four?.omitted?.fields);
    // the biggest left-out type first, each call fitting the budget it was written for
    for (const answer of [two, three, four]) {
      expect(answer?.more?.[0]?.args.types?.[0]).toBe('Task');
      for (const call of answer?.more ?? []) {
        const shown = renderTypes(ALL, { budget: answer?.budget ?? 0, args: call.args, places: PLACES });
        expect(shown.level, JSON.stringify(call.args)).toBe(1);
      }
    }
  });

  it('lists as many types as fit when not even the types alone do, and counts the rest', () => {
    const many = entries(Array.from({ length: 40 }, (_, at) => ({ name: `Thing${String(at)}`, n: 2 })));
    const answer = renderTypes(many, { budget: 1_000, args: {}, places: PLACES });
    expect(answer.level).toBe(4);
    expect(answer.text.length).toBeLessThanOrEqual(1_000);
    expect(answer.shown.types).toBeGreaterThan(0);
    expect(answer.shown.types + (answer.omitted?.types ?? 0)).toBe(40);
    expect(answer.more?.[0]?.gives).toContain('more types');
  });

  it('narrows to types and fields by any name they answer to, starting again at every detail, and names what is not there', () => {
    const one = renderTypes(ALL, { budget: 3_000, args: { types: ['tasks/Board'] }, places: PLACES });
    expect(one.level).toBe(1);
    expect(one.shown.types).toBe(1);
    expect(one.text).toContain('## Board');
    const fields = renderTypes(ALL, { budget: 3_000, args: { fields: ['Task.due', 'tasks/Task.field2', 'Task.ghost'] }, places: PLACES });
    expect(fields.level).toBe(1);
    expect(fields.shown).toEqual({ types: 1, fields: 2 });
    expect(fields.text).toContain('due: date');
    expect(fields.text).not.toContain('field3');
    expect(fields.unknown).toEqual(['Task.ghost']);
    // a bare field name belongs to the one type named
    expect(renderTypes(ALL, { budget: 3_000, args: { types: ['Note'], fields: ['due'] }, places: PLACES }).shown).toEqual({ types: 1, fields: 1 });
    // a type too big for the budget alone is split into calls by its fields
    const big = renderTypes(ALL, { budget: 1_500, args: { types: ['Task'] }, places: PLACES });
    expect(big.level).toBeGreaterThan(1);
    expect(big.more?.every((call) => call.args.fields !== undefined)).toBe(true);
    expect(renderTypes(ALL, { budget: 1_500, args: { types: ['Nope'] }, places: PLACES })).toMatchObject({ shown: { types: 0 }, unknown: ['Nope'] });
  });
});

describe('a saved query', () => {
  it('names its source, and one saved before sources were named reads its instance as the source', () => {
    const now = { source: 'main', description: 'x', query: { kind: 'select' }, sorters: [], list: true };
    expect(QueryPayload.parse(now).source).toBe('main');
    const before = { instance: 'shop', description: 'x', query: { kind: 'select' }, sorters: [], list: true };
    expect(QueryPayload.parse(before)).toMatchObject({ source: 'shop' });
    expect(QueryPayload.parse(before)).not.toHaveProperty('instance');
  });
});
