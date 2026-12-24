/**
 * Presentations as decks of ours: a file PowerPoint saved (its masters, placeholders, SmartArt, grouped shapes, charts
 * and notes) and the same one as OpenDocument, what of a slide's words could be read as ours, and a deck of ours
 * exported to PowerPoint and imported again.
 */
import { readFileSync } from 'node:fs';
import { strToU8 } from 'fflate';
import { beforeAll, describe, expect, it } from 'vitest';
import { makeDeckFile } from '../deck/index.ts';
import { parseDeck } from '../deck/parse.ts';
import type { Outside } from '../pipeline.ts';
import { sourceOf } from '../sheet/index.ts';
import { chartWorkbook } from './chart-sheet.ts';
import { deckWriter } from './deck.ts';
import { deckCharts, deckTree } from './files.ts';
import { readImportHere } from './read.ts';
import { deckPptx, editPart, repack } from './test-fixtures/golden.ts';
import type { Block, ChartBlock, PlacedBlock, Slide, SlideBox } from './tree.ts';
import type { TreeOf, WrittenImport } from './writer.ts';

/** A matcher for text that holds some, typed as what it stands in for. */
const containing = (text: string): unknown => expect.stringContaining(text);
const SHEET = 'rec_01JSHE0000000000000000000';
const file = (name: string) => new Uint8Array(readFileSync(new URL(`./test-fixtures/${name}`, import.meta.url)));

/** A deck written with its pictures kept and its charts over a sheet. */
function write(tree: TreeOf<'deck'>): WrittenImport {
  const charts = deckCharts(tree);
  return deckWriter.write(tree, {
    comments: 'notes', pictureUri: (id) => `hub://resources/${id}`,
    chartRange: (chart) => { const range = charts?.ranges.get(chart); return range === undefined ? undefined : { sheet: SHEET, range }; },
  });
}
async function imported(name: string, bytes: Uint8Array): Promise<{ tree: TreeOf<'deck'>; written: WrittenImport }> {
  const tree = deckTree(await readImportHere(name, bytes));
  return { tree, written: write(tree) };
}
/** Slides by their layout and title. */
const outline = (source: string) => parseDeck(source).slides.map((slide) => [slide.layout, slide.title]);

/** A tree of slides made here. */
function deckOf(slides: ReadonlyArray<Partial<Slide> & { readonly blocks: readonly PlacedBlock[] }>): TreeOf<'deck'> {
  return {
    format: 'pptx', content: { kind: 'deck', slides: slides.map((slide, index) => ({ number: index + 1, notes: [], ...slide })) },
    notes: [], comments: [], pictures: [], look: {}, report: { items: [] },
  };
}
const line = (text: string): Block => ({ kind: 'paragraph', inlines: [{ kind: 'text', text }] });
const at = (block: Block, box: SlideBox, more: Partial<PlacedBlock> = {}): PlacedBlock => ({ block, box, ...more });
const TITLE = { x: 0.05, y: 0.05, width: 0.9, height: 0.1 };
const BODY = { x: 0.05, y: 0.3, width: 0.9, height: 0.5 };

describe('a presentation PowerPoint saved', () => {
  let tree: TreeOf<'deck'>;
  let written: WrittenImport;
  // the first file read loads the parser
  beforeAll(async () => { ({ tree, written } = await imported('review.pptx', file('powerpoint-review.pptx'))); }, 60_000);

  it('becomes a deck with its titles, layouts, lists, table, picture, notes and look', () => {
    expect(written.title).toBe('Harbor Coffee: third quarter review');
    expect(outline(written.source)).toEqual([
      ['title', 'Harbor Coffee: third quarter review'], ['content', 'What changed since June'], ['section', 'The numbers'], ['content', 'Sales by month'], ['two-column', 'Where orders come from'],
      ['content', 'Costs against the budget'], ['comparison', 'Two ways to grow'], ['content', 'Pier 4 on its first morning'], ['content', 'How an order moves'], ['three-column', 'Three things to decide'], ['content', 'Backup: supplier list'], ['title', 'Questions?'],
    ]);
    const deck = parseDeck(written.source);
    expect(deck.front).toMatchObject({ theme: 'light', size: '16:9', headingFont: 'serif', accent: '#1f6e3c', titleColor: '#000000', footer: 'Harbor Coffee, internal', numbers: true, logoAt: 'top-right' });
    expect(written.source).toContain('- **Two new cafes** opened, both on the waterfront\n  - Pier 4 opened in July\n    - Seats 40, with a terrace\n');
    expect(written.source).toMatch(/<!-- table: accent-header -->\n\n\| Cost +\| +Budget \|/);
    expect(written.source).toContain('![bg right:57% contain Hills behind the pier at sunrise](hub://resources/');
    expect(deck.slides.filter((slide) => slide.notes !== '')).toHaveLength(2);
    expect(written.report.items).toContainEqual(expect.objectContaining({ outcome: 'approximated', thing: 'hidden-slide', where: ['slide 11'] }));
  });

  it('has its charts over a sheet of their numbers, or as tables without one', () => {
    expect(deckCharts(tree)?.book.sheets.map(({ name, cells }) => [name, cells])).toEqual([
      ['Slide 4', { A1: 'Category', B1: 'Cafes', C1: 'Online', A2: 'July', B2: 182, C2: 31, A3: 'August', B3: 205, C3: 44, A4: 'September', B4: 198, C4: 52 }],
      ['Slide 5', expect.objectContaining({ A1: 'Category', A2: 'Walk-in' })],
    ]);
    expect(written.source).toContain(`{"sheet":"${SHEET}","range":"'Slide 4'!A1:C4","chart":"bar","title":"Sales in thousands","colors":["#1f6e3c","#e97132"],"legend":"bottom","asOf":false}`);
    const plain = deckWriter.write(tree, { comments: 'report', pictureUri: () => undefined });
    expect(plain.source).not.toContain('```widget');
    expect(plain.source).toMatch(/\| +\| Cafes \| Online \|/i);
  });

  it('says when its background is one colour in place of what the theme paints', async () => {
    const backgrounds = async (name: string, change: (parts: Parameters<Parameters<typeof repack>[1]>[0]) => void, format = 'pptx') =>
      (await imported(`review.${format}`, repack(file(name), change))).written.report.items.filter((item) => item.thing === 'background').map((item) => item.how);
    const themed = (index: number) => backgrounds('powerpoint-review.pptx', (parts) => {
      editPart(parts, 'ppt/slideMasters/slideMaster1.xml', (xml) => xml.replace(/<p:bgRef idx="\d+"/, `<p:bgRef idx="${String(index)}"`));
      editPart(parts, 'ppt/theme/theme1.xml', (xml) => xml.replace(/<a:bgFillStyleLst>[\s\S]*<\/a:bgFillStyleLst>/, '<a:bgFillStyleLst><a:solidFill/><a:gradFill/><a:blipFill/></a:bgFillStyleLst>'));
    });
    expect(await themed(1001)).toEqual([]);
    expect(await themed(1002)).toEqual(['one colour in place of its gradient']);
    expect(await themed(1003)).toEqual(['one colour in place of its picture']);
    expect(await backgrounds('powerpoint-review.odp', (parts) => { editPart(parts, 'styles.xml', (xml) => xml.replace(/draw:fill="solid"/g, 'draw:fill="gradient"')); }, 'odp')).toEqual(['one colour in place of its gradient']);
  });

  it('names the shapes it leaves out, and the slides that may have said something by where things stood', async () => {
    const lines = (written: WrittenImport) => written.report.items.filter((item) => item.outcome === 'unsure' || item.thing === 'shape');
    const line = '<p:cxnSp><p:nvCxnSpPr/></p:cxnSp>';
    const box = (words: string) => `<p:sp><p:nvSpPr><p:nvPr/></p:nvSpPr><p:txBody><a:p><a:r><a:t>${words}</a:t></a:r></a:p></p:txBody></p:sp>`;
    const drawn = (more: string) => imported('review.pptx', repack(file('powerpoint-review.pptx'), (parts) => { editPart(parts, 'ppt/slides/slide2.xml', (xml) => xml.replace('</p:spTree>', `${more}</p:spTree>`)); }));
    expect(lines((await drawn('')).written)).toEqual([{ outcome: 'unsure', thing: 'slide', count: 1, how: containing('slide 10. ') }]);
    expect(lines((await drawn(line + box('') + box('In') + box('Out'))).written)).toEqual([
      { outcome: 'dropped', thing: 'shape', count: 2, how: 'lines, arrows, boxes', where: ['slide 2'] }, { outcome: 'unsure', thing: 'slide', count: 1, how: containing('slide 2, slide 10. ') },
    ]);
  });

  it('comes out the same from OpenDocument', async () => {
    const open = (await imported('review.odp', file('powerpoint-review.odp'))).written;
    const layouts = outline(open.source);
    expect(layouts.map(([, title]) => title)).toEqual(outline(written.source).map(([, title]) => title));
    expect(layouts.map(([layout]) => layout)).toEqual(['title', 'content', 'section', 'content', 'two-column', 'content', 'comparison', 'content', 'content', 'three-column', 'content', 'title']);
    expect(open.source).toContain('"range":"\'Slide 4\'!A1:C4","chart":"bar"');
    expect(parseDeck(open.source).front).toMatchObject({ accent: '#1f6e3c', footer: 'Harbor Coffee, internal' });
  });
});

describe('a deck of ours', () => {
  it('comes back from PowerPoint as it was: titles, layouts, lists, table, columns and notes', async () => {
    const source = [
      '---\ntitle: Spring\ntheme: light\naccent: "#1f6e3c"\nfooter: Harbor\nnumbers: true\n---\n\n<!-- slide: spring -->\n<!-- layout: title -->\n\n# Spring\n\nWhat comes next\n',
      '<!-- slide: news -->\n\n# News & plans\n\n- One **bold** point\n  - Under it\n- Two\n\n<!--\nnotes: Slow down here.\n-->\n',
      '<!-- slide: sides -->\n<!-- layout: two-column -->\n\n# Sides\n\n### Left\n\nWords on the left\n\n<!-- column -->\n\n### Right\n\nWords on the right\n',
    ].join('\n---\n\n');
    const outside = { browserMermaid: () => Promise.resolve(undefined), widget: () => Promise.resolve({ problem: 'none' }), resource: () => Promise.resolve({ problem: 'none' }) } satisfies Outside;
    const made = await makeDeckFile({ title: 'Spring', source, format: 'pptx' }, outside);
    if ('problem' in made) { throw new Error(made.problem); }
    const { tree, written } = await imported('spring.pptx', made.bytes);
    // each title is the title placeholder PowerPoint's outline reads
    expect(tree.content.slides.map((slide) => slide.blocks.find((one) => one.place === 'title')?.block.kind)).toEqual(['heading', 'heading', 'heading']);
    expect(outline(written.source)).toEqual([['title', 'Spring'], ['content', 'News & plans'], ['two-column', 'Sides']]);
    expect(parseDeck(written.source).front).toMatchObject({ title: 'Spring', accent: '#1f6e3c', footer: 'Harbor', numbers: true });
    expect(written.source).toContain('- One **bold** point\n  - Under it\n- Two\n');
    expect(written.source).toContain('### Left\n\nWords on the left\n\n<!-- column -->\n\n### Right\n\nWords on the right');
    expect(parseDeck(written.source).slides[1]?.notes).toBe('Slow down here.');
  });

  it('keeps the fonts it was given when a file PowerPoint saved goes out and comes in again', async () => {
    const first = (await imported('review.pptx', file('powerpoint-review.pptx'))).written;
    const outside = { browserMermaid: () => Promise.resolve(undefined), widget: () => Promise.resolve({ problem: 'none' }), resource: () => Promise.resolve({ problem: 'none' }) } satisfies Outside;
    const made = await makeDeckFile({ title: 'Review', source: first.source, format: 'pptx' }, outside);
    if ('problem' in made) { throw new Error(made.problem); }
    const { tree, written } = await imported('again.pptx', made.bytes);
    // the file names Arial and Georgia, which stand for ours
    expect(tree.look).toMatchObject({ font: 'sans', fontName: 'Inter', headingFont: 'serif', headingFontName: 'Lora' });
    expect(parseDeck(written.source).front.headingFont).toBe(parseDeck(first.source).front.headingFont);
    expect(outline(written.source).map(([, title]) => title)).toEqual(outline(first.source).map(([, title]) => title));
  });
});

describe('what a slide says', () => {
  it('is never read as a directive, a new slide or the end of its notes', () => {
    const { source } = write(deckOf([
      { blocks: [at(line('<!-- layout: section --> ---'), TITLE, { place: 'title' }), at(line('---'), BODY), at(line('```widget {"sheet":"x"}'), BODY)], notes: [line('---'), line('--> <!-- slide: mine -->'), line('```')] },
      { blocks: [at(line('Next'), TITLE, { place: 'title' })] },
    ]));
    const deck = parseDeck(source);
    expect(deck.slides.map((slide) => [slide.layout, slide.title])).toEqual([['content', '<!-- layout: section --> ---'], ['content', 'Next']]);
    expect(source).not.toContain('```widget');
  });

  it('gives a title by its size when none is marked, and a big number, a quote and a picture their layouts', () => {
    const picture = (id: string): Block => ({ kind: 'paragraph', inlines: [{ kind: 'picture', picture: id, alt: 'right:20% of it' }] });
    const { source } = write(deckOf([
      { blocks: [at(line('Large words'), TITLE, { size: 32 }), at(line('Small words'), BODY, { size: 18 })] },
      { blocks: [at(line('42%'), { x: 0.1, y: 0.3, width: 0.8, height: 0.25 }, { size: 96 }), at(line('of orders'), { x: 0.1, y: 0.6, width: 0.8, height: 0.1 }, { size: 24 })] },
      { kind: 'quote', blocks: [at(line('Be kind'), TITLE, { place: 'title' }), at(line('Someone'), BODY)] },
      { blocks: [at(line('A view'), TITLE, { place: 'title' }), at(picture('a.png'), { x: 0, y: 0, width: 1, height: 1 })] },
      { blocks: [at(line('A small one'), TITLE, { place: 'title' }), at(line('Words'), { ...BODY, y: 0.7, height: 0.2 }), at(picture('b.png'), { x: 0.3, y: 0.3, width: 0.25, height: 0.25 })] },
    ]));
    expect(outline(source).map(([layout]) => layout)).toEqual(['content', 'big-number', 'quote', 'content', 'content']);
    expect(source).toContain('# Large words');
    expect(source).toContain('> Be kind');
    // words of a description that would place the picture stand in quotes
    expect(source).toContain('![bg “right:20%” of it](hub://resources/a.png)');
    expect(source).toMatch(/!\[w:\d+ “right:20%” of it\]\(hub:\/\/resources\/b\.png\)/);
  });

  it('keeps a chart\'s words as words in the sheet its numbers go to', () => {
    const chart: ChartBlock = { kind: 'chart', labels: ['=1+1', '2025', '-x'], series: [{ name: '+sum', values: ['1.5', '', 'n/a'] }], draw: { type: 'bar' } };
    const made = chartWorkbook([{ chart, slide: 3 }, { chart: { ...chart }, slide: 3 }]);
    expect(made?.book.sheets.map((sheet) => sheet.name)).toEqual(['Slide 3', 'Slide 3 (2)']);
    expect(made?.book.sheets[0]?.cells).toEqual({ A1: 'Category', B1: '\'+sum', A2: '\'=1+1', B2: 1.5, A3: '\'2025', A4: '\'-x', B4: 'n/a' });
    expect(sourceOf(made?.book ?? { sheets: [] })).toContain('Slide 3');
  });
});

describe('a hostile presentation', () => {
  it('has nothing outside it fetched and no entity written out', async () => {
    const bytes = repack(await deckPptx(), (parts) => {
      editPart(parts, 'ppt/slides/_rels/slide2.xml.rels', (xml) => xml.replace(/Target="\.\.\/media\/[^"]*"/, 'Target="https://example.invalid/track.png" TargetMode="External"'));
      editPart(parts, 'ppt/slides/slide1.xml', (xml) => xml.replace(/^<\?xml[^>]*\?>/, '<?xml version="1.0"?><!DOCTYPE d [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;"><!ENTITY x SYSTEM "file:///etc/passwd">]>').replace('Sales up', '&b;&x;'));
      parts['ppt/vbaProject.bin'] = strToU8('Sub AutoOpen()');
    });
    const { tree, written } = await imported('deck.pptm', bytes);
    expect(written.source).not.toMatch(/example\.invalid|aaaaaaaaaa|root:/);
    expect(tree.pictures.map((picture) => picture.id)).toEqual([tree.look.logo?.picture]);
  });
});
