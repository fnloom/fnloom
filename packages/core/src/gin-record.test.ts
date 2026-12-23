/**
 * The harness's `record<V>` gin type (`gin-record.ts`): parsed from its TypeDef in a harness registry, it checks each
 * value by `V` and keeps the object as sent, starts empty, joins only with a record of a compatible `V`, copies itself,
 * prints as code, and gives a `new` an expression per key.
 */
import { createRegistry } from '@aeye/gin';
import { LENIENT } from '@aeye/schema';
import { describe, expect, it } from 'vitest';
import { checkGinValue, ginValueCheck, HarnessGrammar } from './gin-a.ts';
import { defineHarnessTypes, harnessRegistry, RecordType, takesNull } from './gin-record.ts';

const registry = harnessRegistry();
const record = (def: object) => registry.parse(def);
const scores = record({ name: 'record', generic: { V: { name: 'num' } } });

describe('record<V>', () => {
  it('checks each value by V and keeps the object as it was sent', () => {
    expect(scores).toBeInstanceOf(RecordType);
    expect(scores.parse({ ann: 1, bo: 2 }).raw).toEqual({ ann: 1, bo: 2 });
    expect(() => scores.parse({ ann: 'one' })).toThrow(/record\.parse: ann:/);
    expect(() => scores.parse([1, 2])).toThrow(/expected an object of values by key/);
    expect(() => scores.parse(null)).toThrow(/expected an object/);
    expect(scores.valid({ ann: 1 })).toBe(true);
    expect(scores.valid({ ann: 'one' })).toBe(false);
    expect(scores.valid(new Map([['ann', 1]]))).toBe(false);
    expect(scores.encode({ ann: 1 })).toEqual({ ann: 1 });
  });

  it('takes any value when V is left out', () => {
    const open = record({ name: 'record' });
    expect(open.toJSON()).toEqual({ name: 'record', generic: { V: { name: 'any' } } });
    expect(open.parse({ a: [1], b: 'x' }).raw).toEqual({ a: [1], b: 'x' });
  });

  it('starts empty, joins only with a record of a compatible V, and copies itself', () => {
    expect(scores.create()).toEqual({});
    expect(scores.random(() => 0)).toEqual({});
    expect(scores.narrow({})).toEqual({});
    const more = record({ name: 'record', generic: { V: { name: 'num' } } });
    const words = record({ name: 'record', generic: { V: { name: 'text' } } });
    expect(scores.or(more)).toBe(scores);
    expect(scores.or(words)).toBe(words);
    expect(scores.compatibleType(more)).toBe(true);
    expect(scores.compatibleType(words)).toBe(false);
    expect(scores.compatibleType(registry.parse({ name: 'num' }))).toBe(false);
    const copy = scores.clone();
    expect(copy).not.toBe(scores);
    expect(copy.toJSON()).toEqual(scores.toJSON());
  });

  it('compares its values with compatible, so a record of a union accepts the same record parsed again', () => {
    // a widget's presets (`record<or<{literal}, {relative}>>`): an identical definition, parsed again, is the same type;
    // comparing the values with `compatibleType` refused it, since only `compatible` takes the other side's union apart
    const choice = (variants: object[]) => ({ name: 'record', generic: { V: { name: 'or', options: { types: variants } } } });
    const literal = { name: 'obj', props: { literal: { type: { name: 'any' } } } };
    const relative = { name: 'obj', props: { relative: { type: { name: 'enum', generic: { V: { name: 'text' } }, options: { values: { today: 'today' } } } } } };
    const other = { name: 'obj', props: { other: { type: { name: 'num' } } } };
    const sets = record(choice([literal, relative]));
    expect(sets.compatible(record(choice([literal, relative])))).toBe(true);
    expect(sets.or(record(choice([literal, relative])))).toBe(sets);
    // widening the values still accepts the old; a record whose values may be something the old didn't take is refused
    expect(sets.compatible(record({ name: 'record', generic: { V: literal } }))).toBe(true);
    expect(record({ name: 'record', generic: { V: literal } }).compatible(sets)).toBe(false);
    expect(sets.compatible(record(choice([literal, other])))).toBe(false);
    // optional values: an optional value takes a required one, not the other way round
    const optionalNum = record({ name: 'record', generic: { V: { name: 'optional', generic: { T: { name: 'num' } } } } });
    expect(optionalNum.compatible(scores)).toBe(true);
    expect(scores.compatible(optionalNum)).toBe(false);
  });

  it('prints as code, and its value and new slots are objects by key', () => {
    expect(scores.toCode()).toBe('record<num>');
    expect(ginValueCheck(scores).render(LENIENT).jsonSchema).toMatchObject({ type: 'object', additionalProperties: { type: 'number' } });
    // a `new record` takes an expression per key, in the grammar's `Expr`
    const slot = HarnessGrammar.result(scores.toNewA()).bind(registry).render(LENIENT).jsonSchema;
    expect(slot).toMatchObject({ type: 'object', additionalProperties: { $ref: '#/$defs/Expr' } });
  });

  it('is defined once on a registry made elsewhere, which can then read it', () => {
    const elsewhere = createRegistry();
    expect(elsewhere.typeClass(RecordType.NAME)).toBeUndefined();
    expect(defineHarnessTypes(defineHarnessTypes(elsewhere))).toBe(elsewhere);
    expect(elsewhere.typeClass(RecordType.NAME)).toBe(RecordType);
    expect(elsewhere.parse({ name: 'record', generic: { V: { name: 'bool' } } }).toCode()).toBe('record<bool>');
  });
});

describe('optional', () => {
  const removable = registry.obj({ note: registry.optional(registry.nullable(registry.text())), limit: registry.optional(registry.num()) });
  /** What a fn gets of args, for the type as built, as parsed again from its definition, and copied. */
  const read = (value: unknown): unknown[] => [removable, registry.parse(removable.toJSON()), removable.clone()].map((type): unknown => type.parse(value).toLogical());

  it('keeps a null its type takes, and reads any other null as absent', () => {
    for (const got of read({ note: null, limit: null })) { expect(got).toEqual({ note: null, limit: undefined }); }
    for (const got of read({})) { expect(got).toEqual({ note: undefined, limit: undefined }); }
    for (const got of read({ note: 'Hi', limit: 3 })) { expect(got).toEqual({ note: 'Hi', limit: 3 }); }
    // and on the wire: the null is sent, an absent field is left out
    expect(removable.parse({ note: null }).encodeLogical()).toEqual({ note: null });
    expect(removable.parse({}).encodeLogical()).toEqual({});
  });

  it('knows which types take null, and keeps it when joined or in a union', () => {
    const text = registry.text();
    const either = registry.or([text, registry.null()]);
    expect([text, registry.nullable(text), registry.null(), either].map(takesNull)).toEqual([false, true, true, true]);
    expect(registry.optional(either).parse(null).raw).toBeNull();
    const joined = registry.optional(registry.nullable(text)).or(registry.optional(registry.nullable(text)));
    expect(joined.parse(null).raw).toBeNull();
    expect(registry.optional(text).or(text).parse(null).raw).toBeUndefined();
    expect(registry.parse({ name: 'optional' }).parse(null).raw).toBeUndefined();
  });

  it('checks args with a null at an unused optional as if it were left out, when asked', () => {
    const args = { note: null, limit: null };
    expect(checkGinValue(removable, args, { nullIsAbsent: true })).toEqual({ ok: true, value: { note: null } });
    expect(args).toEqual({ note: null, limit: null });
    expect(checkGinValue(removable, args)).toMatchObject({ ok: false, problems: [{ path: 'limit' }] });
    expect(checkGinValue(removable, { note: 3, limit: null }, { nullIsAbsent: true })).toMatchObject({ ok: false, problems: [{ path: 'note' }] });
    // what a model is shown is the same either way
    const shown = (nullIsAbsent: boolean) => ginValueCheck(removable, { nullIsAbsent }).render(LENIENT).jsonSchema;
    expect(shown(true)).toEqual(shown(false));
  });
});
