/** `doc_eval` and `deck_eval` over the link with models that answer by rule: which items there are, and what the models see. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { evalKit, type EvalKit, type EvalKitOptions, type Rule } from './testing.ts';

let on: EvalKit | undefined;
let cache = '';
beforeEach(() => { cache = mkdtempSync(join(tmpdir(), 'eval-')); });
afterEach(async () => { await on?.kit.stop(); on = undefined; rmSync(cache, { recursive: true, force: true }); });

async function made(kind: 'document' | 'deck', source: string, rule: Rule, options: EvalKitOptions = {}): Promise<{ kit: EvalKit; id: string }> {
  const kit = await evalKit(rule, { cache, ...options });
  on = kit;
  const { id } = (await kit.kit.call('create', { kind, title: 'Plan', source })).result.artifact;
  return { kit, id };
}

const DOC = 'Before it all.\n\n# Plan\n\n## Goals\n\nShip by March 1.\n\n## Risks\n\nNone known.\n\n### Weather\n\nRain by April 2.\n';
const DATED: Rule = (text) => (/by \w+ \d/.test(text) ? 'Yes' : 'No');
const YES_NO = { instructions: 'Does it name a date?', options: ['Yes', 'No'] };

describe('doc_eval', { timeout: 60_000 }, () => {
  it('asks about each section\'s own text, the text before the first heading too', async () => {
    const { kit, id } = await made('document', DOC, DATED);
    const { result } = await kit.kit.call('doc_eval', { id, kind: 'section', ...YES_NO });
    expect(result.results).toEqual([
      { at: '(root)', value: 'No' }, { at: 'Plan > Goals', value: 'Yes' }, { at: 'Plan > Risks', value: 'No' }, { at: 'Plan > Risks > Weather', value: 'Yes' },
    ]);
    expect(result).toMatchObject({ complete: true, blank: 1, counts: { Yes: 2, No: 2 } });
    expect(kit.calls).toHaveLength(1);
  });

  it('keeps to the sections from start to end, as the outline counts them, and pays only for a changed one after', async () => {
    const { kit, id } = await made('document', DOC, DATED);
    const outline = (await kit.kit.call('doc_outline', { id })).result.sections.map(({ n, key }) => [n, key]);
    expect(outline[1]).toEqual([2, 'Plan > Goals']);
    const one = await kit.kit.call('doc_eval', { id, kind: 'section', start: 2, end: 3, ...YES_NO });
    expect(one.result.results.map(({ at }) => at)).toEqual(['Plan > Goals', 'Plan > Risks']);
    await kit.kit.call('doc_replace_section', { id, section: 'Plan > Goals', markdown: 'Ship when ready.' });
    const two = await kit.kit.call('doc_eval', { id, kind: 'section', start: 2, end: 3, ...YES_NO });
    expect(two.result).toMatchObject({ remembered: 1, counts: { No: 2 } });
    expect(kit.calls[1]?.items).toEqual(['## Goals\n\nShip when ready.']);
    await expect(kit.kit.call('doc_eval', { id, kind: 'section', start: 9, ...YES_NO })).rejects.toThrow(/only 4 sections/);
    await expect(kit.kit.call('doc_eval', { id, kind: 'section', start: 3, end: 2, ...YES_NO })).rejects.toThrow(/before start/);
  });

  it('reads printed pages as text, and as pictures', async () => {
    const { kit, id } = await made('document', '# One\n\nFirst page by May 3.\n\n::pagebreak\n\n# Two\n\nSecond page.\n', (text) => (text.startsWith('Picture') ? 'Yes' : DATED(text, 0, 'decide')));
    const text = await kit.kit.call('doc_eval', { id, kind: 'page', ...YES_NO });
    expect(text.result.results).toEqual([{ at: 'page 1', value: 'Yes' }, { at: 'page 2', value: 'No' }]);
    expect(kit.calls[0]?.items[1]).toContain('Second page.');
    const seen = await kit.kit.call('doc_eval', { id, kind: 'page-image', start: 2, ...YES_NO });
    expect(seen.result.results).toEqual([{ at: 'page 2', value: 'Yes' }]);
    expect(kit.calls[1]).toMatchObject({ by: 'decide', pictures: 1, items: ['Picture 1 (page 2 of 2)'] });
  });
});

const DECK = '# Launch\n\n---\n\n## Goals\n\n- Ship by June 5\n\n<!-- notes: Say it slowly -->\n\n---\n\n## Costs\n\nLow\n';

describe('deck_eval', { timeout: 60_000 }, () => {
  it('asks about each slide with its notes, named by number and id', async () => {
    const { kit, id } = await made('deck', DECK, DATED);
    const { result } = await kit.kit.call('deck_eval', { id, kind: 'slide', start: 2, ...YES_NO });
    expect(result.results).toEqual([{ at: 'slide 2 (goals)', value: 'Yes' }, { at: 'slide 3 (costs)', value: 'No' }]);
    expect(kit.calls[0]?.items[0]).toContain('Speaker notes: Say it slowly');
  });

  it('has a model that sees write about slides\' pictures, and remembers them', async () => {
    const { kit, id } = await made('deck', DECK, () => 'A plain slide');
    const first = await kit.kit.call('deck_eval', { id, kind: 'slide-image', instructions: 'Describe it' });
    expect(first.result).toMatchObject({ complete: true, answered: 3, models: ['Test describe'] });
    expect(kit.calls).toMatchObject([{ by: 'chat', pictures: 3 }]);
    const second = await kit.kit.call('deck_eval', { id, kind: 'slide-image', instructions: 'Describe it' });
    expect(second.result).toMatchObject({ remembered: 3, cost: 0 });
    expect(kit.calls).toHaveLength(1);
  });

  it('says which kind of artifact it is for', async () => {
    const { kit, id } = await made('document', DOC, DATED);
    await expect(kit.kit.call('deck_eval', { id, kind: 'slide', ...YES_NO })).rejects.toThrow(/is a document, not a deck/);
  });
});
