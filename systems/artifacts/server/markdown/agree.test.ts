/**
 * What every export of a document must agree on: its headings' numbers (levels left out above one included), a
 * table's columns and width, real italics in every font the bundle carries, and what stands on a dark box.
 */
import { strFromU8, unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { resolveDocLook } from '../../shared/doc-look.ts';
import { deckFonts, fontFaceCss, sansFonts } from '../render/fonts.ts';
import { compileTypstHere } from '../render/typst.ts';
import { toDocx } from './docx.ts';
import { headingsOf } from './headings.ts';
import { toHtml } from './html.ts';
import { parseDoc } from './parse.ts';
import { toPlainMarkdown } from './plain.ts';
import { contentWidths, gridOf } from './tables.ts';
import { toTypst } from './typst.ts';

const NOTHING = { fences: new Map<number, never>(), images: new Map<string, never>() };
const typstOf = (source: string) => { const doc = parseDoc(source); return toTypst(doc.tree, doc.front, NOTHING).source; };
const htmlOf = (source: string) => { const doc = parseDoc(source); return toHtml(doc.tree, doc.front, 'T', NOTHING); };
async function wordOf(source: string): Promise<string> {
  const doc = parseDoc(source);
  return strFromU8(unzipSync(await toDocx(doc.tree, doc.front, 'T', { ...NOTHING, maths: new Map() }))['word/document.xml'] ?? new Uint8Array());
}

describe('heading numbers', () => {
  const SOURCE = '---\nnumbered: true\n---\n\n# One\n\n### Deep\n\n## Next\n\n#### Deeper\n\n## Left out {.unnumbered}\n\n# Two\n\n:::box\n### Boxed\n:::\n';
  const NUMBERS = ['1', '1.1', '1.2', '1.2.1', '2', '2.1'];

  it('count the headings above, not the levels between', () => {
    const doc = parseDoc(SOURCE);
    expect([...headingsOf(doc.tree, resolveDocLook(doc.front)).entries.values()].map((entry) => entry.number)).toEqual(['1', '1.1', '1.2', '1.2.1', undefined, '2', '2.1']);
  });

  it('are the same in PDF, HTML and Markdown', () => {
    const typst = typstOf(SOURCE);
    expect([...typst.matchAll(/numbering: \(\.\.\) => "([\d.]+)"/g)].map((match) => match[1])).toEqual(NUMBERS);
    expect(compileTypstHere(typst).pages).toBe(1);
    expect([...htmlOf(SOURCE).matchAll(/<span class="number">([\d.]+)</g)].map((match) => match[1])).toEqual(NUMBERS);
    expect([...toPlainMarkdown(parseDoc(SOURCE)).matchAll(/^#+ ([\d.]+)/gm)].map((match) => match[1])).toEqual(NUMBERS);
  });

  it('are the same in Word, which counts by itself', async () => {
    // a level other than the style's own is written on the paragraph; count them as Word does
    const counts = [0, 0, 0, 0];
    const numbers = [...(await wordOf(SOURCE)).matchAll(/<w:pStyle w:val="Heading(\d)"\/>(?:(?!<\/w:pPr>).)*/g)].flatMap((match) => {
      if (match[0].includes('<w:numId w:val="0"/>')) { return []; }
      const level = Number(/<w:ilvl w:val="(\d)"\/>/.exec(match[0])?.[1] ?? Number(match[1]) - 1);
      counts[level] = (counts[level] ?? 0) + 1;
      counts.fill(0, level + 1);
      return [counts.slice(0, level + 1).join('.')];
    });
    expect(numbers).toEqual(NUMBERS);
  });
});

describe('tables', () => {
  const TABLE = '| Item | Q1 |\n|---|--:|\n| A longer name | 100 |\n';
  const gridFor = (table: string) => { const [node] = parseDoc(table).tree.children; if (node?.type !== 'table') { throw new Error('no table'); } return gridOf(node); };

  it('share the width by what the columns hold, each wide enough for its longest word', () => {
    const near = (table: string) => contentWidths(gridFor(table)).map((width) => Math.round(width * 100));
    expect(near(TABLE)).toEqual([75, 25]);
    expect(near('| a | b |\n|---|---|\n| 1 | 2 |\n')).toEqual([50, 50]);
    expect(near(`| ${'word '.repeat(40)} | ${'more '.repeat(40)} | Unbreakableword |\n|---|---|---|\n| x | y | z |\n`)).toEqual([39, 39, 21]);
    expect(contentWidths(gridFor(`|${' internationalisation |'.repeat(6)}\n|${'---|'.repeat(6)}\n`)).reduce((sum, one) => sum + one, 0)).toBeCloseTo(1);
    expect(near('| A | < |\n|---|---|\n| | |\n')).toHaveLength(2);
  });

  for (const [what, source] of [['with a look, in any document', `:::table{look=striped}\n${TABLE}:::\n`], ['in a document with a look', `---\ntheme: report\n---\n\n${TABLE}`]] as const) {
    it(`span the text ${what}, with the same columns`, async () => {
      expect(typstOf(source)).toContain('columns: (75fr, 25fr)');
      expect(htmlOf(source)).toMatch(/<table[^>]* style="width: 100%"><colgroup><col style="width: 75%"><col style="width: 25%"><\/colgroup>/);
      const [first = 0, second = 1] = [...(await wordOf(source)).matchAll(/<w:gridCol w:w="(\d+)"\/>/g)].map((match) => Number(match[1]));
      expect(first / second).toBeCloseTo(3, 1);
    });
  }

  it('stay as they were in a plain document', () => {
    expect(typstOf(TABLE)).toContain('columns: 2,');
    expect(htmlOf(TABLE)).toContain('<table><thead>');
  });
});

describe('italics', () => {
  const drawn = (font: string, text: string) => compileTypstHere(`#set text(font: "${font}")\n${text}\n`).svgs[0];
  for (const font of ['Inter', 'Lora', 'Nunito', 'Barlow', 'Libertinus Serif', 'DejaVu Sans Mono']) {
    it(`${font} has them, bold ones too`, () => {
      expect(drawn(font, '#emph[Quick]')).not.toBe(drawn(font, 'Quick'));
      expect(drawn(font, '#strong[#emph[Quick]]')).not.toBe(drawn(font, '#strong[Quick]'));
    });
  }

  it('are carried in the bundle, and in an HTML file only when its text uses them', () => {
    expect(sansFonts()).toHaveLength(6);
    expect(deckFonts()).toHaveLength(12);
    expect(fontFaceCss('Inter', { italic: true, boldItalic: true })).toEqual([]);
    const faces = (body: string) => [...htmlOf(`---\nfont: serif\n---\n\n${body}\n`).matchAll(/font-weight: (\d+);( font-style: italic;)? src/g)].map((match) => `${match[1] ?? ''}${match[2] === undefined ? '' : 'i'}`);
    expect(faces('Plain **bold**.')).toEqual(['400', '700']);
    expect(faces('An *italic*.')).toEqual(['400', '700', '400i']);
    expect(faces('**Bold *both***.')).toEqual(['400', '700', '400i', '700i']);
    expect(faces('*Slanted **both***.')).toEqual(['400', '700', '400i', '700i']);
    expect(faces('# A *heading*')).toEqual(['400', '700', '400i', '700i']);
  });
});

describe('on a dark box', () => {
  it('a callout and code keep to their own fill, and a table to its own size', () => {
    const typst = typstOf('::::box{tone=accent}\n:::note\nA callout.\n:::\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```\ncode\n```\n::::\n');
    expect(typst).toContain('#block(width: 100%)[#set text(fill: black)\n#block(width: 100%, fill: rgb("');
    expect(typst).toContain('#block(width: 100%, fill: white)[#set text(fill: black)\n#table(');
    expect(typst).toContain('#block(width: 100%)[#set text(fill: black)\n#raw(');
    expect(typst).not.toContain('fill: white, inset: 6pt');
    expect(compileTypstHere(typst).pages).toBe(1);
  });
});
