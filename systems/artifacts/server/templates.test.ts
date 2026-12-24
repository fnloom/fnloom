/**
 * Templates over the link, with the SDK test kit: an artifact made a template (slots checked, or proposed from its
 * source), found, its slots read, new artifacts made from it with values or left for the model, in every kind; the
 * check and the picture of a template use its sample values; versions, undo, copies and shared templates.
 */
import { checkGinValue, Json, type RunSettled } from '@fnloom/core';
import { hub } from '@fnloom/sdk';
import { testHub, type TestSystem } from '@fnloom/sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { artifacts, readWorkbook } from '../shared/index.ts';
import { detectSlots } from '../shared/slot-detect.ts';
import { slotRows, slotTypes } from '../shared/slots.ts';
import { artifactsEnv } from './env.ts';
import { createArtifactsImpl } from './impl.ts';
import { RunUploads } from './outputs.ts';
import { checkValues } from './templates.ts';

type Kit = TestSystem<'artifacts', (typeof artifacts)['defs']>;
let kit: Kit | undefined;
afterEach(async () => { await kit?.stop(); kit = undefined; });

const Stored = z.object({ source: z.string(), title: z.string(), isTemplate: z.boolean().optional(), template: z.object({ guide: z.string().optional() }).loose().optional(), madeFrom: z.object({ template: z.string(), version: z.number(), values: Json.optional() }).optional() });
const matching = (pattern: RegExp): unknown => expect.stringMatching(pattern);

/** The system, its Mermaid check answering that a diagram with a slot left in it doesn't parse. */
async function start(): Promise<Kit> {
  const uploads = new RunUploads('.harness-test/artifacts');
  const mermaid = { check: (source: string) => Promise.resolve(source.includes('{{') ? { ok: false as const, message: 'Parse error on line 2', line: 2 } : { ok: true as const, type: 'flowchart-v2' }) };
  kit = await testHub(artifacts, createArtifactsImpl({ settings: artifactsEnv.parse(), mermaid, uploads }), { serve: { files: uploads.factory } });
  const running = kit;
  running.hub.onCall = async (call) => {
    await Promise.resolve();
    if (call.fn === hub.fns.record_versions.name) {
      const id = z.object({ id: z.string() }).parse(call.args).id;
      const settled: RunSettled = { status: 'done', result: Json.parse({ items: running.hub.data.versions.filter((version) => version.record === id).reverse() }) };
      return settled;
    }
    return running.hub.fns.settle(call) ?? { status: 'done', result: null };
  };
  return running;
}

const T = { name: 'text' };
const SLOTS = {
  name: 'obj',
  props: {
    client: { docs: 'Who it is for', type: T }, due: { type: { name: 'date' } },
    items: { type: { name: 'list', generic: { V: { name: 'obj', props: { name: { type: T }, price: { type: { name: 'artifacts/Money' } } } } } } },
    note: { type: { name: 'optional', generic: { T: { name: 'hub/LongText' } } } }, title: { type: T, default: { kind: 'new', type: T, value: 'Invoice' } },
  },
};
const VALUES = { client: 'Acme', due: '2026-03-01', items: [{ name: 'Design', price: 1200 }, { name: 'Build', price: 800 }] };
const INVOICE = '# {{title}} for {{client}}\n\nDue {{date due "D MMM YYYY"}}.\n\n| Item | Price |\n|---|---|\n{{#each items}}\n| {{name}} | {{price}} |\n{{/each}}\n\n{{#if note}}\n{{note}}\n{{/if}}\n';

/** A stored artifact's value by id. */
function stored(running: Kit, id: string): z.infer<typeof Stored> {
  return Stored.parse(running.records('Artifact').find((record) => record.id === id)?.value);
}

async function invoice(running: Kit): Promise<string> {
  const { id } = (await running.call('create', { kind: 'document', title: 'Invoice', source: INVOICE, tags: ['billing'] })).result.artifact;
  await running.call('template_set', { id, template: { slots: SLOTS, guide: 'Keep it short.', category: 'Invoice' } });
  return id;
}

describe('templates', () => {
  it('makes an artifact a template, finds it and reads its slots', async () => {
    const running = await start();
    const { id } = (await running.call('create', { kind: 'document', title: 'Invoice', source: INVOICE })).result.artifact;
    await running.call('create', { kind: 'document', title: 'Notes', source: '# Notes\n\nx' });
    const set = await running.call('template_set', { id, template: { slots: SLOTS, guide: ' Keep it short. ', category: ' Invoice ' } });
    expect(set.result.check).toMatchObject({ ok: true, warnings: 0 });
    expect(set.result.artifact).toMatchObject({ version: 2, template: { uses: 'both', category: 'invoice', slots: 5 } });
    expect(set.result.slots.map((slot) => [slot.path, slot.type, slot.required])).toEqual([['client', 'text', true], ['due', 'date', true], ['items', 'list', true], ['items[].name', 'text', true], ['items[].price', 'money', true], ['note', 'text', false], ['title', 'text', false]]);
    const found = await running.call('templates', {});
    expect(found.result.items).toMatchObject([{ artifact: { title: 'Invoice' }, template: { guide: 'Keep it short.', category: 'invoice' } }]);
    expect((await running.call('templates', { kind: 'deck' })).result.items).toEqual([]);
    expect((await running.call('templates', { category: 'INVOICE', from: 'mine' })).result.items).toHaveLength(1);
    expect((await running.call('templates', { category: 'report' })).result.items).toEqual([]);
    const slots = await running.call('template_slots', { id });
    expect(slots.result).toMatchObject({ slots: SLOTS, unused: [], undeclared: [], guide: 'Keep it short.' });
    // changing its source checks its slots again, and its settings stay
    const edited = await running.call('edit', { id, edits: [{ find: '{{client}}', replace: '{{clinet}}' }] });
    expect(edited.result.check.problems).toMatchObject([{ severity: 'warning', message: matching(/client/) }, { severity: 'warning', message: matching(/clinet/), line: 1 }]);
    expect((await running.call('template_slots', { id })).result).toMatchObject({ unused: ['client'], undeclared: ['clinet'] });
    expect(stored(running, id).isTemplate).toBe(true);
  });

  it('makes a new artifact with values, defaults in, and says each that is missing or wrong', async () => {
    const running = await start();
    const id = await invoice(running);
    const made = await running.call('from_template', { template: id, title: ' March ', values: VALUES });
    expect(made.result).toMatchObject({ artifact: { title: 'March', tags: ['billing'], madeFrom: { template: id, version: 2 } }, check: { ok: true }, unfilled: [] });
    expect(made.result.next).toBeUndefined();
    expect(made.result.artifact.template).toBeUndefined();
    const value = stored(running, made.result.artifact.id);
    expect(value.source).toBe('# Invoice for Acme\n\nDue 1 Mar 2026.\n\n| Item | Price |\n|---|---|\n| Design | \\$1,200.00 |\n| Build | \\$800.00 |\n\n');
    expect(value.madeFrom?.values).toEqual(VALUES);
    const refused = async (values: Record<string, Json>): Promise<unknown> => (await running.run('from_template', { template: id, title: 'X', values })).outcome;
    expect(await refused({ client: 'Acme' })).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ path: 'values.due' }, { path: 'values.items' }] } });
    expect(await refused({ ...VALUES, due: 'soon', other: 1 })).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ path: 'values.due' }, { path: 'values.other', message: matching(/no slot other/) }] } });
    expect(await refused({ ...VALUES, items: [{ name: 'x' }] })).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ path: matching(/^values\.items/) }] } });
    expect(running.records('Artifact')).toHaveLength(2);
    expect((await running.run('from_template', { template: made.result.artifact.id, title: 'X' })).outcome).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ path: 'template', message: matching(/not a template/) }] } });
    expect((await running.run('from_template', { template: 'nope', title: 'X' })).outcome).toMatchObject({ status: 'invalid-input' });
    expect((await running.run('template_slots', { id: made.result.artifact.id })).outcome).toMatchObject({ status: 'invalid-input' });
  });

  it('copies it for the model to write, with what is open and the guide', async () => {
    const running = await start();
    const id = await invoice(running);
    const made = await running.call('from_template', { template: id, title: 'April', fill: 'model', values: { client: 'Acme' }, tags: ['X', 'x'] });
    expect(made.result).toMatchObject({ unfilled: ['due', 'items', 'note'], guide: 'Keep it short.', next: matching(/due, items, note.*following `guide`/), artifact: { tags: ['x'] } });
    expect(stored(running, made.result.artifact.id).source).toContain('# Invoice for Acme\n\nDue {{date due "D MMM YYYY"}}.');
    const { id: plain } = (await running.call('create', { kind: 'document', title: 'Report', source: '# Report\n\nWrite here.' })).result.artifact;
    await running.call('template_set', { id: plain, template: {} });
    const copied = await running.call('from_template', { template: plain, title: 'May' });
    expect(copied.result).toMatchObject({ unfilled: [], next: matching(/Write its content/) });
    expect(copied.result.guide).toBeUndefined();
  });

  it('proposes slots from the source, keeping the ones given', async () => {
    const running = await start();
    const { id } = (await running.call('create', { kind: 'document', title: 'Invoice', source: INVOICE })).result.artifact;
    const set = await running.call('template_set', { id, template: { slots: { name: 'obj', props: { client: { docs: 'Who', type: { name: 'hub/LongText' } } } } }, detect: true });
    expect(set.result.slots).toMatchObject([
      { path: 'client', type: 'text', docs: 'Who' }, { path: 'title', type: 'text', docs: '' }, { path: 'due', type: 'date' }, { path: 'items', type: 'list' }, { path: 'items[].name', type: 'text' }, { path: 'items[].price', type: 'money' }, { path: 'note', type: 'text' },
    ]);
    expect(set.result.check.ok).toBe(true);
    const sheet = JSON.stringify({ sheets: [{ name: 'S', cells: { A1: '{{#each rows}}{{name}}', B1: '{{qty}}{{/each}}', A2: '{{#if paid}}x{{/if}} {{list tags}}' } }] });
    const { id: book } = (await running.call('create', { kind: 'sheet', title: 'Book', source: sheet })).result.artifact;
    expect((await running.call('template_set', { id: book, template: {}, detect: true })).result.slots.map((slot) => [slot.path, slot.type])).toEqual([['rows', 'list'], ['rows[].name', 'text'], ['rows[].qty', 'num'], ['paid', 'bool'], ['tags', 'list']]);
  });

  it('takes slots of the types the form is made of, checked as the hub checks a call\'s args', () => {
    const { args } = artifacts.defs.fns.template_set;
    const checked = (template: Json) => checkGinValue(args, { id: 'rec_1', template }, { unknownKeys: 'refuse', nullIsAbsent: true });
    expect(checked({ uses: 'both', slots: SLOTS })).toMatchObject({ ok: true });
    for (const name of ['artifacts/Money', 'artifacts/Picture', 'artifacts/Markdown', 'hub/LongText', 'date']) { expect(checked({ slots: { name: 'obj', props: { a: { docs: 'A', type: { name } } } } }), name).toMatchObject({ ok: true }); }
  });

  it('refuses slots that aren\'t a type, and drops the settings with null', async () => {
    const running = await start();
    const id = await invoice(running);
    const bad = (await running.run('template_set', { id, template: { slots: { name: 'obj', props: { a: { type: { name: 'fn' } } } } } })).outcome;
    expect(bad).toMatchObject({ status: 'invalid-input' });
    // what is left out stays
    const kept = await running.call('template_set', { id, template: { guide: 'New.' } });
    expect(kept.result.artifact.template).toMatchObject({ category: 'invoice', slots: 5 });
    const off = await running.run('template_set', { id, template: null });
    expect(stored(running, id).template).toBeUndefined();
    expect(stored(running, id).isTemplate).toBeUndefined();
    expect((await running.call('templates', {})).result.items).toEqual([]);
    expect(off.outcome).toMatchObject({ status: 'done' });
    await running.call('revert', { id, version: 3 });
    expect(stored(running, id).template?.guide).toBe('New.');
  });

  it('checks a template filled with its samples, in every kind', async () => {
    const running = await start();
    const make = async (kind: 'diagram' | 'deck' | 'page' | 'sheet', source: string): Promise<string> => {
      const { id } = (await running.call('create', { kind, title: kind, source })).result.artifact;
      return id;
    };
    const slots = { name: 'obj', props: { name: { type: T }, n: { type: { name: 'num' } }, data: { type: { name: 'any' } }, items: { type: { name: 'list', generic: { V: { name: 'obj', props: { what: { type: T }, cost: { type: { name: 'num' } } } } } } } } };
    const only = (...names: Array<keyof typeof slots.props>) => ({ name: 'obj', props: Object.fromEntries(names.map((name) => [name, slots.props[name]])) });
    const diagram = await make('diagram', 'flowchart LR\n  A[{{name}}] --> B');
    expect((await running.call('check', { id: diagram })).result.errors).toBe(1);
    expect((await running.call('template_set', { id: diagram, template: { slots: only('name') } })).result.check.errors).toBe(0);
    const deck = await make('deck', '# {{name}}\n\n---\n\n# Two\n\nHi\n');
    expect((await running.call('template_set', { id: deck, template: { slots: only('name') } })).result.check).toMatchObject({ errors: 0 });
    const page = await make('page', '<!doctype html><html><head><meta name="viewport" content="width=device-width"><title>{{name}}</title></head><body><script>const n = "{{name}}";</script></body></html>');
    expect((await running.call('template_set', { id: page, template: { slots: only('name') } })).result.check.problems[0]).toMatchObject({ severity: 'error', message: matching(/only JSON/) });
    // and it can't be used until that is put right
    expect((await running.run('from_template', { template: page, title: 'x', values: { name: 'x' } })).outcome).toMatchObject({ status: 'invalid-input' });
    const sheet = await make('sheet', JSON.stringify({ sheets: [{ name: 'S', cells: { A1: '{{name}}', A2: '{{#each items}}{{what}}', B2: '{{cost}}{{/each}}', B3: '=SUM(B2:B2)*{{n}}' } }] }));
    expect((await running.call('template_set', { id: sheet, template: { slots: only('name', 'items', 'n') } })).result.check).toMatchObject({ errors: 0, warnings: 0 });
    const filled = await running.call('from_template', { template: sheet, title: 'x', values: { name: '=1', n: 2, items: [{ what: 'a', cost: 1 }, { what: 'b', cost: 2 }, { what: 'c', cost: 3 }] } });
    const book = readWorkbook(stored(running, filled.result.artifact.id).source);
    expect(book.ok ? book.book.sheets[0] : undefined).toMatchObject({ cells: { A1: '\'=1', A4: 'c', B4: 3, B5: '=SUM(B2:B4)*2' }, shown: { B5: '12' } });
  });

  it('shares a template and copies it, settings and all', async () => {
    const running = await start();
    const id = await invoice(running);
    const { shared } = (await running.call('share', { id })).result;
    expect(shared.template).toMatchObject({ category: 'invoice' });
    // the person has the original, so the shared copy isn't listed twice
    expect((await running.call('templates', {})).result.items.map((item) => item.artifact.id)).toEqual([id]);
    expect((await running.call('templates', { from: 'shared' })).result.items.map((item) => item.artifact.id)).toEqual([shared.id]);
    const made = await running.call('from_template', { template: shared.id, title: 'From shared', values: VALUES });
    expect(made.result.artifact.madeFrom?.template).toBe(shared.id);
    const copy = await running.call('copy', { id: shared.id, title: 'Mine' });
    expect(copy.result.artifact.template).toMatchObject({ slots: 5 });
  });
});

describe('proposing and checking values', () => {
  it('guesses types by formatter and name', () => {
    const source = '{{money fee}} {{date sent}} {{number n}} {{list tags}} {{json rows}} {{startDate}} {{quantity}} {{logo}} {{invoiceNumber}} {{summary}} {{who.name}} {{who.city}} {{#each xs}}{{this}}{{@index}}{{/each}} {{ a + b }} {{x y}} {{#if ok}}{{who.name}}{{/if}} {{other';
    const rows = slotRows(slotTypes(detectSlots(source, undefined)).root).map((row) => `${row.path}:${row.type}`);
    expect(rows).toEqual(['fee:money', 'sent:date', 'n:num', 'tags:list', 'rows:json', 'startDate:date', 'quantity:num', 'logo:image', 'invoiceNumber:text', 'summary:text', 'who:obj', 'who.name:text', 'who.city:text', 'xs:list', 'ok:bool']);
    expect(detectSlots('nothing', undefined)).toBeUndefined();
  });

  it('takes null for a slot that may be left out, and only an object of values', () => {
    expect(checkValues(SLOTS, { ...VALUES, note: null }, false)).toEqual({ ok: true, values: VALUES });
    expect(checkValues(SLOTS, [], false).ok).toBe(false);
    expect(checkValues(undefined, { a: 1 }, true).ok).toBe(false);
    expect(checkValues(SLOTS, Json.parse(JSON.parse('{"constructor": 1}')), true).ok).toBe(false);
  });
});
