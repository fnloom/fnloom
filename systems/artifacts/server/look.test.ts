/** Looks put on documents, decks and sheets: what goes over, what stays, and never a word changed. */
import { describe, expect, it } from 'vitest';
import { readWorkbook } from '../shared/sheet.ts';
import { applyLook, lookTemplate, startWithLook } from './look.ts';

const DOC = '---\ntitle: Mine\nauthor: Ann\naccent: "#ff0000"\nlineHeight: 1.6\nfooter: "Mine · {page}"\n---\n\n# Words\n\nStay.\n';
const HOUSE = '---\ntitle: House\npaper: a4\ntheme: report\naccent: "#0f766e"\nlogo: hub://resources/logo.png\nheader: "{{client}}"\n---\n\n# Not these\n';

const matching = (pattern: RegExp): unknown => expect.stringMatching(pattern);

/** A look that went on. */
function put(...args: Parameters<typeof applyLook>): Extract<ReturnType<typeof applyLook>, { ok: true }> {
  const look = applyLook(...args);
  if (!look.ok) { throw new Error(look.problem); }
  return look;
}

describe('applyLook', () => {
  it('gives a document the other\'s look, keeps its words and names, and says what it left', () => {
    const look = put('document', DOC, HOUSE);
    expect(look.applied).toEqual(['page', 'type', 'colors', 'logo']);
    expect(look.source).toMatch(/title: Mine\nauthor: Ann/);
    expect(look.source).toMatch(/theme: report/);
    expect(look.source).toContain('hub://resources/logo.png');
    // what the other leaves to its theme goes back to the theme; a footer it hasn't got stays
    expect(look.source).not.toContain('lineHeight');
    expect(look.source).toContain('footer: "Mine · {page}"');
    expect(look.source).not.toContain('{{client}}');
    expect(look.source.endsWith('---\n\n# Words\n\nStay.\n')).toBe(true);
    expect(look.skipped).toEqual([expect.stringMatching(/^header: it has slots/), expect.stringMatching(/^footer: it has none/), expect.stringMatching(/^heading numbers: the same/)]);
    // twice is once
    expect(put('document', look.source, HOUSE)).toMatchObject({ source: look.source, applied: [] });
  });

  it('takes only the parts asked for, and refuses one the kind hasn\'t got', () => {
    const look = put('document', DOC, HOUSE, ['colors']);
    expect(look.source).toBe(DOC.replace('#ff0000', '#0f766e'));
    expect(applyLook('document', DOC, HOUSE, ['widths'])).toEqual({ ok: false, problem: matching(/no "widths"/) });
    expect(applyLook('page', '<p>x</p>', '<p>y</p>')).toMatchObject({ ok: false });
  });

  it('gives a document without front matter one', () => {
    expect(put('document', '# Words\n', HOUSE).source).toMatch(/^---\n[\s\S]*theme: report[\s\S]*---\n\n?# Words\n$/);
  });

  it('gives a deck a theme, colours and a logo, and leaves its slides', () => {
    const deck = '---\ntitle: Mine\ntheme: dark\n---\n\n# One\n\n---\n\n## Two\n';
    const look = put('deck', deck, '---\ntitle: Other\naccent: "#0f766e"\nfooter: House\nsize: "4:3"\n---\n\n# Other\n');
    expect(look.applied).toEqual(['page', 'type', 'colors', 'footer']);
    expect(look.source).toMatch(/title: Mine/);
    expect(look.source).toMatch(/theme: light/);
    expect(look.source).toMatch(/footer: House/);
    expect(look.source.endsWith('# One\n\n---\n\n## Two\n')).toBe(true);
  });

  it('gives a sheet the widths, table looks and tab colour of the sheet with its name, else in its place', () => {
    const sheet = (name: string, more: object) => ({ name, cells: { A1: 'Item', B1: 'Cost', A2: 'Rent', B2: 1 }, ...more });
    const own = JSON.stringify({ sheets: [sheet('Costs', { tables: [{ range: 'A1:B2', look: 'plain', color: '#111111' }] })] });
    const other = JSON.stringify({ sheets: [sheet('First', { tab: '#111111' }), sheet('Costs', { widths: { A: 30 }, tab: '#0f766e', tables: [{ range: 'A1:B9', look: 'banded' }] })] });
    const look = put('sheet', own, other);
    expect(new Set(look.applied)).toEqual(new Set(['colors', 'widths', 'tables']));
    const read = readWorkbook(look.source);
    expect(read.ok && read.book.sheets).toMatchObject([{ name: 'Costs', widths: { A: 30 }, tab: '#0f766e', tables: [{ range: 'A1:B2', look: 'banded' }], cells: { A2: 'Rent' } }]);
    expect(put('sheet', own, own)).toMatchObject({ source: own, applied: [] });
  });
});

describe('a template of only a look', () => {
  it('has the look and none of the words, and one made from it starts empty', () => {
    const only = lookTemplate('document', HOUSE.replace('# Not these', 'Secret words'));
    expect(only).toMatch(/theme: report/);
    expect(only).not.toMatch(/Secret|House/);
    expect(startWithLook('document', only, 'New: one')).toMatch(/^---\n[\s\S]*title: "New: one"\n[\s\S]*---\n\n$|^---\n[\s\S]*title: 'New: one'\n[\s\S]*---\n\n$/);
    expect(startWithLook('deck', '---\ntitle: Other\nauthor: Ann\ntheme: dark\n---\n\n# Old\n', 'New *one*')).toMatch(/theme: dark[\s\S]*# New \\\*one\\\*\n$/);
    expect(startWithLook('deck', '---\ntitle: Other\nauthor: Ann\n---\n\n# Old\n', 'New')).not.toMatch(/Ann|Old/);
  });
});
