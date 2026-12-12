/**
 * Action messages at their edges: `$ref`s that don't resolve or loop, schemas that aren't objects, paths too deep for
 * a template, JSON cut at its depth cap, and text that looks like JSON but isn't.
 */
import { describe, expect, it } from 'vitest';
import { schemaFields, schemaHasPath, shortenJson, shortenResult, templateProblem } from './action-messages.ts';

describe('schemas with references', () => {
  it('follows a $ref into $defs and definitions, and stops at one it can’t follow', () => {
    const schema = {
      type: 'object',
      properties: { a: { $ref: '#/$defs/A' }, b: { $ref: '#/definitions/B' }, c: { $ref: 'https://example.com/c.json' }, d: { $ref: '#/$defs/Missing' } },
      $defs: { A: { type: 'object', properties: { x: { type: 'string' } } } },
      definitions: { B: { type: 'object', properties: { y: { type: 'number' } } } },
    };
    expect(schemaHasPath(schema, ['a', 'x'])).toBe(true);
    expect(schemaHasPath(schema, ['b', 'y'])).toBe(true);
    // an outside reference is taken as the schema it sits in, which names no fields
    expect(schemaHasPath(schema, ['c', 'z'])).toBe(false);
    // a reference to nothing is nothing
    expect(schemaHasPath(schema, ['d', 'z'])).toBe(false);
    expect(schemaFields(schema)).toEqual(['a', 'a.x', 'b', 'b.y', 'c', 'd']);
  });

  it('gives up on a reference that loops', () => {
    const schema = { $ref: '#/$defs/Loop', $defs: { Loop: { $ref: '#/$defs/Loop' } } };
    expect(schemaHasPath(schema, ['x'])).toBe(false);
    expect(schemaFields(schema)).toEqual([]);
  });

  it('finds nothing in a schema that is not an object', () => {
    expect(schemaHasPath(true, ['x'])).toBe(false);
    expect(schemaHasPath([], ['x'])).toBe(false);
    expect(schemaFields('string')).toEqual([]);
  });

  it('lists fields only four levels deep', () => {
    const deep = (n: number): unknown => (n === 0 ? { type: 'string' } : { type: 'object', properties: { f: deep(n - 1) } });
    expect(schemaFields(deep(6))).toEqual(['f', 'f.f', 'f.f.f', 'f.f.f.f']);
  });
});

describe('templateProblem', () => {
  it('refuses a placeholder that reaches more than four fields deep', () => {
    const shape = { input: { type: 'object' } };
    expect(templateProblem('Reading {args.a.b.c.d.e}', 'active', 'one', shape)).toBe('{args.a.b.c.d.e}: it reaches more than 4 fields deep.');
  });
});

describe('shortenJson at its depth cap', () => {
  it('counts a list or object past the cap instead of showing it', () => {
    const value = { a: [[1, 2, 3]], b: { c: { d: 1, e: 2 } } };
    expect(shortenJson(value, { string: 10, items: 10, depth: 2 })).toEqual({ a: ['[… 3 items]'], b: { c: '{… 2 fields}' } });
  });
});

describe('shortenResult with text that looks like JSON', () => {
  it('keeps the tail of text that starts like JSON but doesn’t parse', () => {
    expect(shortenResult('{"open": ', 100)).toBe('{"open": ');
    expect(shortenResult(`[${'x'.repeat(50)}`, 10)).toBe(`…${'x'.repeat(10)}`);
  });

  it('reads text that is JSON as JSON', () => {
    expect(shortenResult('  {"ok": true}  ', 100)).toBe('{"ok":true}');
  });
});
