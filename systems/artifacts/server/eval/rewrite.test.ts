/** Rewriting every section or slide, ranking, and summing up. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { masked, restored } from './rewrite.ts';
import { evalKit, model, type EvalKit, type EvalKitOptions, type Rule } from './testing.ts';

let on: EvalKit | undefined;
let cache = '';
beforeEach(() => { cache = mkdtempSync(join(tmpdir(), 'eval-')); });
afterEach(async () => { await on?.kit.stop(); on = undefined; rmSync(cache, { recursive: true, force: true }); });

async function made(kind: 'document' | 'deck' | 'sheet', source: string, options: EvalKitOptions = {}, rule: Rule = () => 'x'): Promise<{ kit: EvalKit; id: string; source: () => Promise<string> }> {
  const kit = await evalKit(rule, { cache, ...options });
  on = kit;
  const { id } = (await kit.kit.call('create', { kind, title: 'Plan', source })).result.artifact;
  return { kit, id, source: async () => (await kit.kit.call('read', { id })).result.source };
}

const DOC = `---
title: Plan
---

Hello there.

# Plan {#plan}

## Goals {#goals}

Ship by March 1, see [the site](https://example.com/a_(b)) and ![Chart](hub://a/b.png){width=50%}.

\`\`\`mermaid
graph TD
# not a heading
\`\`\`

## Costs

:::box{tone=accent}
About 1,200 euros.
:::
`;
const pieceIn = (read: string): string => /<piece>\n([\s\S]*)\n<\/piece>/.exec(read)?.[1] ?? '';
/** Words of three letters or more in capitals, as a rewrite. */
const loud = (text: string): string => text.replace(/[a-z]{3,}/g, (word) => word.toUpperCase());

describe('what a rewrite may not touch', () => {
  it('goes in as marks and comes back as it was', () => {
    const { text, kept } = masked(DOC);
    expect(kept.join('\n')).toContain('# not a heading');
    for (const gone of ['https://', 'hub://', 'mermaid', ':::', '{#goals}']) { expect(text).not.toContain(gone); }
    expect(restored(DOC, kept, text, '')).toEqual({ text: DOC.trim() });
  });

  it.each([
    ['a mark is missing', 'Go to the site.', /each be in it exactly once/],
    ['a heading is gone', 'See [here]⟦1⟧ and 5.', /headings/],
    ['a number is new', '## A\n\nSee [here]⟦1⟧ and 6.', /number that isn't in the original: 6/],
    ['a link is new', '## A\n\nSee [here]⟦1⟧ and [there](https://x.y).', /a link/],
  ])('is refused when %s', (_name, now, why) => {
    const was = '## A\n\nSee [it](https://a.b) and 5.';
    const back = restored(was, masked(was).kept, now, 'Shorter');
    expect('wrong' in back ? back.wrong : '').toMatch(why);
  });

  it('may use the numbers of the instructions, group digits otherwise and number a list', () => {
    const was = 'In 2025 it was 1,200 euros.';
    expect(restored(was, [], '1. 2026\n2. 1.200 Euro', 'Change 2025 to 2026')).toEqual({ text: '1. 2026\n2. 1.200 Euro' });
  });
});

describe('doc_rewrite and deck_rewrite', { timeout: 60_000 }, () => {
  it('rewrites each section as one change that undoes, keeping what isn\'t prose', async () => {
    const { kit, id, source } = await made('document', DOC, { write: (read) => loud(pieceIn(read)) });
    const { result } = await kit.kit.call('doc_rewrite', { id, instructions: 'Shout' });
    expect(result).toMatchObject({ complete: true, changed: ['(root)', 'Plan', 'Plan > Goals', 'Plan > Costs'], artifact: { version: 2 } });
    expect(await source()).toBe(DOC.replace('Hello there', 'HELLO THERE').replace('# Plan', '# PLAN').replace('Goals {', 'GOALS {').replace('Ship by March', 'SHIP by MARCH').replace('see [the site]', 'SEE [THE SITE]').replace('and !', 'AND !').replace('## Costs', '## COSTS').replace('About 1,200 euros', 'ABOUT 1,200 EUROS'));
  });

  it('asks once more for one that broke, then leaves it and says so', async () => {
    const { kit, id, source } = await made('document', DOC, { write: (read) => (read.includes('Goals') ? '## Goals\n\nShip by April 9.' : pieceIn(read)) });
    const { result } = await kit.kit.call('doc_rewrite', { id, instructions: 'Tighten', start: 2, end: 3 });
    expect(result).toMatchObject({ complete: false, changed: [], same: 1, failed: [{ at: 'Plan > Goals' }] });
    expect(kit.calls.filter((call) => call.read.includes('Goals'))).toHaveLength(2);
    expect(kit.calls.at(-1)?.read).toContain('Your last try could not be used');
    expect(await source()).toBe(DOC);
  });

  it('doesn\'t write over a section changed while it ran', async () => {
    const { kit, id, source } = await made('document', DOC, { write: (read) => loud(pieceIn(read)), config: { askOver: 0 } });
    const { result } = await kit.kit.call('doc_rewrite', { id, instructions: 'Shout' });
    expect(result).toMatchObject({ complete: false, changed: [], waiting: {} });
    // agreed to only after the person changed a section: it is read anew, so pretend the change comes in between
    const { putSections, docPieces } = await import('./rewrite.ts');
    const plan = docPieces(DOC, {});
    if ('message' in plan) { throw new Error(plan.message); }
    const answers = new Map(plan.items.map((item) => [item, { values: { answer: loud(item.text) } }]));
    const put = putSections(DOC.replace('Ship by', 'Send by'), answers);
    expect(put.moved).toEqual(['Plan > Goals']);
    expect(put.source).toContain('Send by March');
    expect(put.source).toContain('HELLO THERE');
    expect(await source()).toBe(DOC);
  });

  it('rewrites slides, and their notes only when asked', async () => {
    const deck = '# Launch\n\n---\n\n<!-- slide: goals -->\n<!-- layout: two-column -->\n\n## Goals\n\nShip it\n\n<!-- column -->\n\nSell it\n\n<!-- notes: Say it slowly -->\n';
    const { kit, id, source } = await made('deck', deck, { write: (read) => loud(pieceIn(read)) });
    const first = await kit.kit.call('deck_rewrite', { id, instructions: 'Shout', start: 2 });
    expect(first.result).toMatchObject({ complete: true, changed: ['slide 2 (goals)'] });
    expect(await source()).toMatch(/SHIP it\n\n<!-- column -->\n\nSELL it/);
    expect(await source()).toContain('Say it slowly');
    const second = await kit.kit.call('deck_rewrite', { id, instructions: 'Shout', start: 2, notes: true });
    expect(second.result).toMatchObject({ changed: ['slide 2 (goals) notes'], same: 1 });
    expect(await source()).toContain('Say it SLOWLY');
  });
});

const BOOK = JSON.stringify({ sheets: [{ name: 'Sheet1', cells: { A1: 'Note', A2: 'quiet', A3: 'fire', A4: 'late' } }] });
const URGENT: Rule = (text) => (text === 'fire' ? '4' : text === 'late' ? '2' : '0');

describe('rank and summary', { timeout: 60_000 }, () => {
  it('lists the highest scores first, and saves each beside its row', async () => {
    const { kit, id, source } = await made('sheet', BOOK, {}, URGENT);
    const { result } = await kit.kit.call('sheet_eval', { id, range: 'A2:A4', instructions: 'How urgent?', rank: { top: 2 }, saveTo: 'B2' });
    expect(result.results).toEqual([{ at: 'A3', value: 100 }, { at: 'A4', value: 50 }]);
    expect(kit.calls).toMatchObject([{ by: 'decide' }]);
    expect(JSON.parse(await source())).toMatchObject({ sheets: [{ cells: { B2: 0, B3: 100, B4: 50 } }] });
    await expect(kit.kit.call('sheet_eval', { id, range: 'A2:A4', instructions: 'x', rank: {}, options: ['a', 'b'] })).rejects.toThrow(/only one of them/);
  });

  it('sums up all the answers, saying what has none', async () => {
    const { kit, id } = await made('sheet', BOOK, { models: [model('chat')], write: (read) => `Read ${String(read.match(/^- A\d: /gm)?.length)}` }, (text) => (text === 'late' ? undefined : `about ${text}`));
    const { result } = await kit.kit.call('sheet_eval', { id, range: 'A2:A4', instructions: 'What is it?', summary: 'In one line' });
    expect(result.summary).toBe('Read 2');
    expect(kit.calls.at(-1)?.read).toMatch(/2 items have an answer; 1 have none \(A4\), which you must say/);
    expect(result.complete).toBe(false);
  });

  it('reads the content of the highest items with a ranking, as a score alone says nothing', async () => {
    let read = '';
    const kit = await evalKit((text) => ({ pick: text.includes('fire') ? '4' : '1', sure: 1 }), { write: (all) => { read = all; return 'Fire first.'; } });
    const id = (await kit.kit.call('create', { kind: 'sheet', title: 'Calls', source: '' })).result.artifact.id;
    await kit.kit.call('sheet_set', { id, range: 'A1', values: [['Call'], ['A lost key'], ['A fire in the shed'], ['A flat tyre']] });
    const { result } = await kit.kit.call('sheet_eval', { id, range: 'A2:A4', instructions: 'How urgent?', rank: { top: 1 }, summary: 'What to do first' });
    expect(result.summary).toBe('Fire first.');
    expect(read).toContain('- A3: 100 (its content: "A fire in the shed")');
    expect(read).not.toContain('A lost key');
  });

  it('says when the summary could not be written', async () => {
    const { kit, id } = await made('sheet', BOOK, { models: [model('chat')], write: () => '' }, () => 'fine');
    const { result } = await kit.kit.call('sheet_eval', { id, range: 'A2:A4', instructions: 'x', summary: 'y' });
    expect(result).toMatchObject({ complete: false, answered: 3 });
    expect(result.says).toContain('The summary could NOT be written');
  });
});
