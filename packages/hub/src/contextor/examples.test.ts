/**
 * Example writers for hub contract fns (`examples.ts`): outside a prompt the code shape; in tools mode a hub fn's args
 * written as its lone tool takes them (kept from the fn-name speller, or as JSON text in a hub fn's own output); in
 * static mode `run`'s args for it, a deferred value whose fallback is the code shape; and deferred values held as JSON
 * strings put back in place.
 */
import { deferEncode, LENIENT, ModelProfile, plainDeferred } from '@aeye/schema';
import { hub } from '@fnloom/sdk';
import { modelFnNames, QualifiedName, type Json } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { ContextCatalog } from './testing.ts';
import { inlineDeferred, loneToolExamples, PLAIN_EXAMPLES, promptExamples, runExamples, spelled, verbatim } from './examples.ts';

const ARGS: Json = { names: ['fs/guide'], action: 'hide' };
/** A fn whose result an example shows: its declaration is all a writer reads. */
const CATALOG = new ContextCatalog();
const RECORD = CATALOG.addFn(QualifiedName.parse('fs/read'));

async function names() {
  const { index } = await new ContextCatalog().modelNames();
  return modelFnNames({ index, mode: { type: 'tools' } });
}

describe('example writers for hub fns', () => {
  it('write the code shape outside a prompt', async () => {
    expect(PLAIN_EXAMPLES.contract(hub.fns.ctx_status, ARGS)).toBe(JSON.stringify(ARGS));
    expect(PLAIN_EXAMPLES.result(RECORD, { ok: true })).toBe('{"ok":true}');
    expect(PLAIN_EXAMPLES.args({ record: RECORD, signature: await CATALOG.signature(RECORD.name) }, ARGS)).toBe(JSON.stringify(ARGS));
  });

  it('write a hub fn’s args as its lone tool takes them, kept from the speller or as JSON text', async () => {
    const spell = await names();
    const kept = loneToolExamples(spell, ModelProfile.of(LENIENT));
    const written = kept.contract(hub.fns.ctx_status, ARGS);
    expect(written).toBe(verbatim(ARGS));
    // asked again: the same schema, made once
    expect(kept.contract(hub.fns.ctx_status, ARGS)).toBe(written);
    const own = loneToolExamples(spell, ModelProfile.of(LENIENT), false);
    expect(JSON.parse(own.contract(hub.fns.ctx_status, ARGS))).toEqual(ARGS);
    expect(own.result(RECORD, { done: 1 })).toBe('{"done":1}');
    // args that don't fit the schema are shown as they were written
    expect(JSON.parse(own.contract(hub.fns.ctx_status, { names: 'not a list' }))).toEqual({ names: 'not a list' });
    // the text protocol writes the same way
    expect(promptExamples('text', spell, undefined, false).contract(hub.fns.ctx_status, ARGS)).toBe(own.contract(hub.fns.ctx_status, ARGS));
    expect(promptExamples('tools', spell, undefined, false).contract(hub.fns.ctx_status, ARGS)).toBe(own.contract(hub.fns.ctx_status, ARGS));
  });

  it('write a hub fn’s args in static mode as `run`’s args, the code shape before a plan', async () => {
    const spell = await names();
    const deferred = runExamples(spell).contract(hub.fns.ctx_status, ARGS);
    expect(deferred).toBe(deferEncode({ tool: 'run', path: 'args', value: ARGS, fallback: JSON.stringify(ARGS) }));
    expect(plainDeferred(deferred)).toBe(JSON.stringify(ARGS));
    expect(JSON.parse(runExamples(spell, false).contract(hub.fns.ctx_status, ARGS))).toEqual(ARGS);
    expect(runExamples(spell, false).result(RECORD, [1, 2])).toBe('[1,2]');
    expect(runExamples(spell).result(RECORD, [1, 2])).toBe(verbatim([1, 2]));
    expect(promptExamples('static', spell, undefined, false).contract(hub.fns.ctx_status, ARGS)).toBe(JSON.stringify(ARGS));
  });

  it('put deferred values held as JSON strings back in place, and spell text around them', async () => {
    const value = verbatim({ a: 1 });
    const held = JSON.stringify({ example: value, other: 'plain' });
    expect(inlineDeferred(held)).toBe(`{"example":${value},"other":"plain"}`);
    expect(inlineDeferred('{"x":"no deferred here"}')).toBe('{"x":"no deferred here"}');
    const spell = await names();
    expect(spelled(spell, `Call it like ${verbatim({ path: 'a.md' })}.`)).toBe('Call it like {"path":"a.md"}.');
    // a value only the request's plan can write stays for it
    const forTool = deferEncode({ tool: 'run', value: { a: 1 }, fallback: '{}' });
    expect(spelled(spell, `Like ${forTool}`)).toBe(`Like ${forTool}`);
  });
});
