/** Reading a row: parsed with its table's schema, and not parsed again when the very same cells come back. */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { RowCodec } from './codec.ts';
import { KEY_COLUMN, type ColumnKind } from './schema.ts';

/** A small table: a name (its key), a count with a default, and a JSON list of tags. */
function table() {
  let parses = 0;
  const schema = z.object({ name: z.string(), count: z.number().int().default(0), tags: z.array(z.string()).optional() });
  const row = { safeParse: (input: unknown) => { parses++; return schema.safeParse(input); } };
  const layout = new Map<string, ColumnKind>([['name', 'text'], ['count', 'integer'], ['tags', 'json']]);
  const codec = new RowCodec('things', { row, rowKey: (r: z.infer<typeof schema>) => r.name, key: (k: string) => k }, layout);
  return { codec, parses: () => parses };
}

describe('the row codec', () => {
  it('parses a row once, then gives the same cells back as the same row without parsing them again', () => {
    const { codec, parses } = table();
    const cells = { [KEY_COLUMN]: 'a', name: 'a', count: 2, tags: '["x"]' };
    const first = codec.decode(cells);
    const again = codec.decode({ ...cells });
    expect(again).toEqual(first);
    expect(again).toEqual({ name: 'a', count: 2, tags: ['x'] });
    expect(parses()).toBe(1);
    // a fresh object each read: changing one never changes the next
    again.tags?.push('y');
    expect(codec.decode({ ...cells }).tags).toEqual(['x']);
  });

  it('parses again when any cell differs, and refuses what the schema refuses', () => {
    const { codec, parses } = table();
    codec.decode({ [KEY_COLUMN]: 'a', name: 'a', count: 2, tags: '["x"]' });
    expect(codec.decode({ [KEY_COLUMN]: 'a', name: 'a', count: 3, tags: '["x"]' }).count).toBe(3);
    expect(parses()).toBe(2);
    expect(() => codec.decode({ [KEY_COLUMN]: 'a', name: 'a', count: 2, tags: '[1]' })).toThrow();
  });

  it('keeps parsing a row the schema reshapes (an older row without a field that has a default)', () => {
    const { codec, parses } = table();
    const old = { [KEY_COLUMN]: 'b', name: 'b', count: null, tags: null };
    expect(codec.decode(old)).toEqual({ name: 'b', count: 0 });
    expect(codec.decode({ ...old })).toEqual({ name: 'b', count: 0 });
    expect(parses()).toBe(2);
  });

  it('parses every time a read that left columns out', () => {
    const { codec, parses } = table();
    const cells = { [KEY_COLUMN]: 'c', name: 'c', count: 1 };
    codec.decode(cells, { tags: ['z'] });
    codec.decode(cells, { tags: ['z'] });
    expect(parses()).toBe(2);
  });
});
