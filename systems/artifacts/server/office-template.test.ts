/** Office's template files: merge fields read and written, and a template that comes back from its .dotx as it left. */
import { strFromU8, unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import type { Json } from '@fnloom/core';
import { slotTypes, type SlotType } from '../shared/slots.ts';
import { documentWriter } from './import/document.ts';
import { deckWriter } from './import/deck.ts';
import { deckTree, documentTree, planned } from './import/files.ts';
import { readImportHere } from './import/read.ts';
import { blocksAroundRows, importedSlots } from './import/slots.ts';
import { mergeInstruction, readMergeField, slotName, tagOf } from './merge-fields.ts';
import { makeFile, type Outside } from './pipeline.ts';

const T = { name: 'text' };
const PICTURE = { name: 'artifacts/Picture' };
const MONEY = { name: 'artifacts/Money' };
const group = (props: Record<string, Json>): Json => ({ name: 'obj', props: Object.fromEntries(Object.entries(props).map(([name, type]) => [name, { type }])) });
const SLOTS = group({
  client: group({ name: T }), logo: PICTURE, company: T, due: { name: 'date' }, total: MONEY, qty: { name: 'num' }, code: T, photo: PICTURE, map: PICTURE,
  items: { name: 'list', generic: { V: group({ name: T, price: MONEY }) } }, notes: { name: 'list', generic: { V: group({ title: T, body: T }) } },
});
const SOURCE = `---
title: Invoice for {{client.name}}
accent: "#7c2d12"
logo: {{logo}}
footer: "{{company}} · Page {page} of {pages}"
---

Dear {{client.name}}, due **{{date due "D MMM YYYY"}}**. Total {{money total "EUR"}}, {{number qty 2}} at {{upper code}}.

| Item | Price |
| --- | --- |
{{#each items}}
| {{name}} | {{money price "USD"}} |
{{/each}}

{{photo}}

![The map]({{map}}){width=40%}

{{#each notes}}
## {{title}}

{{body}}
{{/each}}
`;
const outside: Outside = { browserMermaid: () => Promise.resolve(undefined), widget: () => Promise.resolve({ problem: 'none' }), resource: (uri) => Promise.resolve({ problem: `no ${uri}` }) };

/** A made file's parts. */
async function parts(input: Parameters<typeof makeFile>[0]): Promise<{ bytes: Uint8Array; part: (name: string) => string; all: string }> {
  const made = await makeFile(input, outside);
  if ('problem' in made) { throw new Error(made.problem); }
  const files = unzipSync(made.bytes);
  return { bytes: made.bytes, part: (name) => strFromU8(files[name] ?? new Uint8Array()), all: Object.values(files).map((file) => strFromU8(file, true)).join('\n') };
}

describe('merge fields', () => {
  it.each([
    [' MERGEFIELD Name ', { name: 'Name' }],
    [' MERGEFIELD "First Name" \\* MERGEFORMAT ', { name: 'First Name' }],
    [' MERGEFIELD due \\@ "dd/MM/yyyy" ', { name: 'due', format: 'date {} "DD/MM/YYYY"' }],
    [' MERGEFIELD total \\# "$#,##0.00" ', { name: 'total', format: 'money {} "USD"' }],
    [' MERGEFIELD total \\# "#,##0.00 €" ', { name: 'total', format: 'money {} "EUR"' }],
    [' MERGEFIELD qty \\# ",0" ', { name: 'qty', format: 'number {} 0' }],
    [' MERGEFIELD qty \\# 0.0 ', { name: 'qty', format: 'number {} 1' }],
    [' MERGEFIELD code \\* Upper ', { name: 'code', format: 'upper {}' }],
  ])('reads %s', (instruction, field) => { expect(readMergeField(instruction)).toEqual(field); });

  it('leaves other fields, and names a slot after any field', () => {
    expect(readMergeField(' DATE \\@ "d" ')).toBeUndefined();
    expect(['First Name', 'Prénom', '2nd line', 'this', '???'].map(slotName)).toEqual(['First_Name', 'Prenom', '_2nd_line', 'this_', 'field']);
    expect(tagOf('due', 'date {} "D MMM"')).toBe('{{date due "D MMM"}}');
  });

  it('writes one that reads back as it was', () => {
    const { root } = slotTypes(SLOTS);
    const type = (name: string) => root.fields?.get(name) ?? root;
    const back = (name: string, format: 'date' | 'money' | 'number' | 'upper', arg?: string) => readMergeField(mergeInstruction(name, { format, type: type(name), ...(arg === undefined ? {} : { arg }) }))?.format;
    expect(back('due', 'date', 'D MMM YYYY, h:mm A')).toBe('date {} "D MMM YYYY, h:mm A"');
    for (const currency of ['USD', 'EUR', 'GBP', 'JPY', 'CHF', 'CAD']) { expect(back('total', 'money', currency)).toBe(`money {} "${currency}"`); }
    expect(back('qty', 'number', '2')).toBe('number {} 2');
    expect(back('code', 'upper')).toBe('upper {}');
  });
});

describe('repeats in a table\'s cells', () => {
  it('go on lines around their rows, and stay in a cell they are whole in', () => {
    expect(blocksAroundRows('| {{#each items}} {{name}} | {{price}} {{/each}} |')).toBe('{{#each items}}\n| {{name}} | {{price}} |\n{{/each}}');
    expect(blocksAroundRows('| {{#if a}} | |\n| {{a}} | b |\n| {{/if}} | |')).toBe('{{#if a}}\n| {{a}} | b |\n{{/if}}');
    expect(blocksAroundRows('| x {{#if a}}y{{/if}} | b |')).toBe('| x {{#if a}}y{{/if}} | b |');
    expect(blocksAroundRows('no table {{#each a}}')).toBe('no table {{#each a}}');
  });
});

describe('a template as Word\'s own', () => {
  it('has a merge field for each value, its other slots as text, and comes back with the slots it left with', async () => {
    const file = await parts({ kind: 'document', title: 'Invoice for {{client.name}}', source: SOURCE, format: 'dotx', template: { uses: 'both', slots: SLOTS } });
    expect(file.part('[Content_Types].xml')).toContain('wordprocessingml.template.main+xml');
    const body = file.part('word/document.xml');
    expect([...body.matchAll(/<w:instrText[^>]*> (MERGEFIELD [^<]*) </g)].map((match) => match[1])).toEqual([
      'MERGEFIELD client_name', 'MERGEFIELD client_name', 'MERGEFIELD due \\@ &quot;d MMM yyyy&quot;', 'MERGEFIELD total \\# &quot;€,0.00&quot;', 'MERGEFIELD qty \\# &quot;,0.00&quot;', 'MERGEFIELD code \\* Upper',
    ]);
    expect(body).toContain('{{#each items}}');
    // nothing they were held aside with is left
    expect(file.all).not.toMatch(/[\uE010\uE011]|slot:/);
    const tree = documentTree(await readImportHere('invoice.dotx', file.bytes));
    const { source, slots } = planned(documentWriter, tree, { comments: 'report' }, 'both').write(() => undefined);
    expect(source).toContain('due **{{date due "D MMM YYYY"}}**. Total {{money total "EUR"}}, {{number qty 2}} at {{upper code}}.');
    expect(source).toMatch(/\{\{#each items\}\}\n\| \{\{name\}\} \| \{\{money price "USD"\}\} \|\n\{\{\/each\}\}/);
    expect(source).toMatch(/logo: "\{\{logo\}\}"/);
    expect(source).toContain('{{company}} · Page {page} of {pages}');
    const types = slotTypes(importedSlots(source, slots) ?? null).root.fields ?? new Map<string, SlotType>();
    expect(Object.fromEntries([...types].map(([name, type]) => [name, type.kind]))).toEqual({
      client_name: 'text', logo: 'image', company: 'text', due: 'date', total: 'money', qty: 'num', code: 'text', photo: 'image', map: 'image', items: 'list', notes: 'list',
    });
  }, 60_000);

  it('is only another word in the file for an artifact that is no template', async () => {
    const input = { kind: 'document', title: 'Plain', source: '# Plain\n\n{{x}} stays.\n' } as const;
    const file = await parts({ ...input, format: 'dotx' });
    expect(file.part('word/document.xml')).toBe((await parts({ ...input, format: 'docx' })).part('word/document.xml'));
    expect(file.part('word/document.xml')).not.toContain('MERGEFIELD');
  }, 60_000);

  it('comes back from PowerPoint with its slots, its logo and what repeats on every slide', async () => {
    const source = '---\ntitle: "Pitch for {{client.name}}"\naccent: "#b45309"\nlogo: "{{logo}}"\nlogoAt: top-left\nfooter: "{{company}} confidential"\n---\n\n<!-- layout: title -->\n\n# Pitch for {{client.name}}\n\n{{date due "D MMMM YYYY"}}\n\n---\n\n# Where\n\n{{photo}}\n\n---\n\n# Rows\n\n| Item | Price |\n| --- | --- |\n{{#each items}}\n| {{name}} | {{price}} |\n{{/each}}\n';
    const file = await parts({ kind: 'deck', title: 'Pitch', source, format: 'potx', template: { uses: 'both', slots: SLOTS } });
    expect(file.all).not.toMatch(/[\uE010\uE011]|slot:/);
    const tree = deckTree(await readImportHere('pitch.potx', file.bytes));
    const { source: back, slots } = planned(deckWriter, tree, { comments: 'report' }, 'both').write(() => undefined);
    expect(back).toMatch(/title: "Pitch for \{\{client\.name\}\}"[\s\S]*footer: "\{\{company\}\} confidential"[\s\S]*logo: "\{\{logo\}\}"\nlogoAt: top-left/);
    expect(back).toMatch(/slide: pitch-for -->[\s\S]*\{\{date due "D MMMM YYYY"\}\}[\s\S]*\]\(\{\{photo\}\}\)/);
    expect(back).toMatch(/\{\{#each items\}\}\n\| \{\{name\}\} \| \{\{price\}\} \|\n\{\{\/each\}\}/);
    expect(slots?.pictures).toEqual(expect.arrayContaining(['logo', 'photo']));
  }, 60_000);

  it('works for PowerPoint and Excel, with their slots as text', async () => {
    const deck = await parts({ kind: 'deck', title: 'Hi {{name}}', source: '# Hi {{name}}\n\n---\n\n## For {{name}}\n\n- {{name}}\n', format: 'potx', template: { uses: 'both', slots: group({ name: T }) } });
    expect(deck.part('[Content_Types].xml')).toContain('presentationml.template.main+xml');
    expect(deck.part('ppt/slides/slide2.xml')).toContain('{{name}}');
    expect(deck.all).not.toMatch(/[\uE010\uE011]|slot:/);
    const sheet = await parts({ kind: 'sheet', title: 'S', source: JSON.stringify({ sheets: [{ name: 'S', cells: { A1: '{{name}}' } }] }), format: 'xltx', template: { uses: 'both', slots: group({ name: T }) } });
    expect(sheet.part('[Content_Types].xml')).toContain('spreadsheetml.template.main+xml');
    expect(sheet.all).toContain('{{name}}');
  }, 60_000);
});
