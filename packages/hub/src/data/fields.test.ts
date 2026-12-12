import { describe, expect, it } from 'vitest';
import { fieldOpsOf, filterable, queryable, recordFields } from './fields.ts';

describe('record fields', () => {
  // a claude/Session's status is an enum: the fleet page and the claude system's restart sweep filter on it
  it('reads an enum field as its value type, so it can be filtered', () => {
    const fields = recordFields({
      name: 'obj',
      props: {
        status: { type: { name: 'enum', generic: { V: { name: 'text' } }, options: { values: { idle: 'idle', working: 'working' } } } },
        tasks: { type: { name: 'list', generic: { V: { name: 'text' } } } },
      },
    });
    expect(fields.map((field) => [field.name, field.kind, queryable(field)])).toEqual([['status', 'text', true], ['tasks', 'json', false]]);
  });

  // a task's categories: filtered by its values, never sorted
  it('reads a list of texts as filterable by its values but not sortable', () => {
    const fields = recordFields({
      name: 'obj',
      props: {
        categories: { type: { name: 'list', generic: { V: { name: 'text' } } } },
        sizes: { type: { name: 'list', generic: { V: { name: 'num' } } } },
        title: { type: { name: 'text' } },
      },
    });
    expect(fields.map((field) => [field.name, field.list, filterable(field), queryable(field)])).toEqual([
      ['categories', true, true, false], ['sizes', false, false, false], ['title', false, true, true],
    ]);
    const [categories, , title] = fields;
    expect(categories === undefined ? [] : fieldOpsOf(categories)).toEqual(['has', 'hasAny', 'hasAll', 'hasNone', 'contains', 'is', 'isNot', 'in', 'notIn', 'empty', 'notEmpty']);
    expect(title === undefined ? [] : fieldOpsOf(title)).not.toContain('has');
  });
});
