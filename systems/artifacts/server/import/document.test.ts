/**
 * Imported files written as documents: what the writer makes of a tree, what our own parser reads back from it (the
 * round trip: import, write, parse, draw), that a file's words are never read as markup, and what files saved by Word
 * itself become (`test-fixtures/word-*`, written by Word for these tests).
 */
import { readFileSync } from 'node:fs';
import { strToU8 } from 'fflate';
import type { Nodes } from 'mdast';
import { parseOffice } from 'officeparser';
import { describe, expect, it } from 'vitest';
import { walkTree, parseDoc, plainText } from '../markdown/parse.ts';
import { toHtml } from '../markdown/html.ts';
import { checkSource } from '../check.ts';
import { makeFile } from '../pipeline.ts';
import { documentWriter } from './document.ts';
import { documentTree, normaliseMarkdown, treeFile } from './files.ts';
import { readImportHere } from './read.ts';
import { reportLines, type CommentsMode } from './report.ts';
import { readableHtml } from './readable.ts';
import { blocksDocx, editPart, layoutDocx, notesDocx, picturesDocx, repack, structureDocx, tablesDocx } from './test-fixtures/golden.ts';
import type { Block, ImportTree, Inline, PageSetup, TableCell } from './tree.ts';

const pictureUri = (id: string) => `hub://resources/artifacts/rec_1/${id}`;
const text = (value: string, more: Partial<Extract<Inline, { kind: 'text' }>> = {}): Inline => ({ kind: 'text', text: value, ...more });
const para = (...inlines: Array<Inline | string>): Block => ({ kind: 'paragraph', inlines: inlines.map((one) => typeof one === 'string' ? text(one) : one) });
const cell = (value: string, more: Partial<TableCell> = {}): TableCell => ({ blocks: value === '' ? [] : [para(value)], ...more });

/** A tree of blocks. */
function treeOf(blocks: readonly Block[], more: Partial<Omit<ImportTree, 'content'>> = {}): Parameters<typeof documentWriter.write>[0] {
  return { format: 'docx', notes: [], comments: [], pictures: [], look: {}, report: { items: [] }, ...more, content: { kind: 'document', blocks } };
}
/** Blocks written, without front matter. */
const write = (...blocks: Block[]) => documentWriter.write(treeOf(blocks, { format: 'html' }), { pictureUri, comments: 'report' }).source;
/** A file read and written. */
async function written(name: string, bytes: Uint8Array, comments: CommentsMode = 'report') {
  return documentWriter.write(documentTree(await readImportHere(name, bytes)), { pictureUri, comments });
}
const word = (name: string) => new Uint8Array(readFileSync(new URL(`./test-fixtures/word-${name}`, import.meta.url)));
const kinds = (source: string) => parseDoc(source).tree.children.map((node) => node.type === 'containerDirective' || node.type === 'leafDirective' ? node.name : node.type);
const nodesOf = <T extends Nodes['type']>(source: string, type: T) => [...walkTree(parseDoc(source).tree)].filter((node): node is Extract<Nodes, { type: T }> => node.type === type);

describe('a tree written as a document', () => {
  it('keeps runs, links and notes, one span for runs that look the same', () => {
    const bold = { look: { bold: true as const } };
    expect(write(para('A ', text('bold ', bold), text('and ', { look: { bold: true, italic: true } }), text('more', bold), ' word.'))).toBe('A **bold *and* more** word.\n');
    expect(write(para(text('H'), text('2', { look: { sub: true } }), text('O, m'), text('2', { look: { sup: true } }), ' 1', text('st', { look: { sup: true } }), ' x', text('ab', { look: { sub: true } })))).toBe('H₂O, m² 1st x$_{\\text{ab}}$\n');
    expect(write(para(text('red', { look: { color: '#c00000' } }), ' ', text('lit', { look: { highlight: '#ffff00' } }), ' ', text('x < 1', { look: { code: true } }), ' ', text('gone', { look: { strike: true } })))).toBe(':span[red]{color="#c00000"} :mark[lit] `x < 1` ~~gone~~\n');
    expect(write(para('See ', text('this', { link: 'https://example.com/a_b' }), ' or https://example.com/c_d, ann@example.com'))).toBe('See [this](https://example.com/a_b) or <https://example.com/c_d>, <ann@example.com>\n');
  });

  it('takes no link that runs or reaches into this machine', () => {
    const { source, report } = documentWriter.write(treeOf([para(...['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x', '#nowhere'].map((link) => text('w ', { link })))], { format: 'html' }), { pictureUri, comments: 'report' });
    expect(source).toBe('w w w w\n');
    expect(reportLines(report).dropped).toEqual(['4 links: not to a web address or a heading; the words are kept']);
  });

  it('writes words that look like markup so they stay words', () => {
    const lines = [
      '# not a heading', '- not a list', '1. not one', '> not a quote', '::pagebreak', ':::table', ':::landscape', ':mark[x] and :span[y]{color=red}', '[text]{.mark}', '\\newpage', '---', '***', '```widget', '{"widget": "x/y"}',
      '| a | b |', '$x$ and $5 or $6', '<b>bold</b> &amp; <script>', '*a* _b_ `c` ~~d~~', '![x](hub://resources/y)', '[^1]: note', '[a]: http://b', 'a\\', '{#id}', '= x', '+ y', '<!-- c -->', '~~~', '    four spaces', 'title: x', ':kbd[Ctrl]',
    ];
    for (const line of lines) {
      const source = write(para(line));
      const { tree, notes } = parseDoc(source);
      expect([line, plainText(tree), notes]).toEqual([line, line.trim(), []]);
      expect([line, tree.children.map((node) => node.type)]).toEqual([line, ['paragraph']]);
    }
    const all = write(...lines.map((line) => para(line)));
    expect(parseDoc(all).tree.children.map((node) => node.type)).toEqual(lines.map(() => 'paragraph'));
    // in a heading, a cell and a quote too, and right after a picture
    expect(parseDoc(write({ kind: 'heading', level: 2, inlines: [text('Results {#mine}')] })).sections[0]).toMatchObject({ heading: 'Results {#mine}' });
    const picture = nodesOf(write(para({ kind: 'picture', picture: 'p.png' }, '{width=9%} x')), 'image');
    expect(picture[0]?.data).toBeUndefined();
    expect(kinds(write({ kind: 'paragraph', role: 'quote', inlines: [text('said')] }))).toEqual(['blockquote']);
  });

  it('writes a table plainly when that says it all, and with a directive when it doesn\'t', () => {
    const rows = [[cell('A'), cell('B')], [cell('1|2'), cell('<', { align: 'right' })], [cell('^'), cell('x', { align: 'right' })]];
    expect(write({ kind: 'table', header: 1, columns: 2, rows })).toBe('| A | B |\n| - | -: |\n| 1\\|2 | \\< |\n| \\^ | x |\n');
    const merged = write({ kind: 'table', header: 1, columns: 3, widths: [0.6, 0.2, 0.2], rows: [[cell('Item'), cell('Q', { colSpan: 2 })], [cell('Tall', { rowSpan: 2, colSpan: 2 }), cell('1')], [cell('2')]] });
    expect(merged).toBe(':::table{widths="3,1,1"}\n| Item | Q | < |\n| - | - | - |\n| Tall | < | 1 |\n| ^ | < | 2 |\n:::\n');
    expect(write({ kind: 'table', header: 0, columns: 2, rows: [[cell('a'), cell('b')], [cell('c'), cell('d')]] })).toBe(':::table{header="0"}\n| | |\n| - | - |\n| a | b |\n| c | d |\n:::\n');
    // a cell merged from the header into the rows is parted
    expect(write({ kind: 'table', header: 1, columns: 2, rows: [[cell('H', { rowSpan: 2 }), cell('I')], [cell('x')]] })).toBe('| H | I |\n| - | - |\n| | x |\n');
  });

  it('reads tables that only lay things out as boxes and columns', () => {
    const list: Block = { kind: 'list', ordered: false, items: [{ blocks: [para('one')] }] };
    expect(kinds(write({ kind: 'table', header: 0, columns: 1, rows: [[{ blocks: [para('In a box')], fill: '#ffeecc' }]] }))).toEqual(['box']);
    expect(write({ kind: 'table', header: 0, columns: 2, rows: [[{ blocks: [list] }, cell('beside')]] })).toBe(':::columns{count="2"}\n- one\n\n::colbreak\n\nbeside\n:::\n');
  });

  it('puts captions with what they are about, numbered as the file numbers them', () => {
    const caption = (value: string): Block => ({ kind: 'paragraph', role: 'caption', inlines: [text(value)] });
    const picture: Block = { kind: 'paragraph', align: 'center', inlines: [{ kind: 'picture', picture: 'p.png', alt: 'Plan', width: 234 }] };
    const table: Block = { kind: 'table', header: 1, columns: 1, rows: [[cell('A')], [cell('b')]] };
    expect(write(picture, caption('Figure 3: The "plan"'), caption('Table 1. Costs'), table)).toBe('![Plan](hub://resources/artifacts/rec_1/p.png "The \\"plan\\""){width=50% align=center}\n\n:::table{caption="Costs"}\n| A |\n| - |\n| b |\n:::\n');
    expect(write(picture, caption('The plan'))).toContain('"The plan"){width=50% align=center .unnumbered}');
    expect(write(caption('About nothing'))).toBe('About nothing\n');
    // pictures in one line show no caption, so with one each stands alone; without a size a caption still needs attributes to show
    const two: Block = { kind: 'paragraph', align: 'center', inlines: [{ kind: 'picture', picture: 'a.png' }, text(' '), { kind: 'picture', picture: 'b.png' }] };
    expect(write(two, caption('Figure 1: Both'))).toBe('![](hub://resources/artifacts/rec_1/a.png){align=center}\n\n![](hub://resources/artifacts/rec_1/b.png "Both"){align=center}\n');
    expect(write(two)).toBe(':::center\n![](hub://resources/artifacts/rec_1/a.png) ![](hub://resources/artifacts/rec_1/b.png)\n:::\n');
    expect(write(para({ kind: 'picture', picture: 'a.png' }), caption('Figure 1: One'))).toBe('![](hub://resources/artifacts/rec_1/a.png "One"){width=100%}\n');
  });

  it('turns pages, sets columns and breaks pages as the file does', () => {
    const page = (more: Partial<PageSetup> = {}): PageSetup => ({ width: 595, height: 842, orientation: 'portrait', paper: 'a4', ...more });
    const wide = page({ width: 842, height: 595, orientation: 'landscape' });
    const heading = (value: string): Block => ({ kind: 'heading', level: 1, inlines: [text(value)] });
    const { source } = documentWriter.write(treeOf([
      para('One'), { kind: 'page-break' }, heading('Two'), { kind: 'section', page: wide }, para('Wide'), { kind: 'page-break' }, para('Wider'), { kind: 'section', page: page() }, para('Up'),
      { kind: 'section', page: page({ columns: 2 }) }, para('In two'), { kind: 'page-break' }, para('More'),
    ], { look: { page: page() } }), { pictureUri, comments: 'report' });
    expect(parseDoc(source)).toMatchObject({ front: { paper: 'a4' }, frontProblems: [] });
    expect(kinds(source)).toEqual(['yaml', 'paragraph', 'heading', 'landscape', 'paragraph', 'pagebreak', 'columns', 'pagebreak', 'columns']);
    expect(source).toContain('# Two {break=page}');
    expect(source).toContain(':::landscape\nWide\n\n::pagebreak\n\nWider\n:::');
    // a document that only has wide pages is a landscape one
    expect(parseDoc(documentWriter.write(treeOf([para('All')], { look: { page: wide } }), { pictureUri, comments: 'report' }).source).front).toMatchObject({ orientation: 'landscape' });
  });

  it('never writes a fence that runs a widget, and keeps callouts to a kind and plain words', () => {
    const source = write({ kind: 'code', language: 'widget', text: '{"widget": "x/y"}' }, { kind: 'code', language: 'ts', text: 'let x = `a`;' }, { kind: 'callout', tone: 'tip', title: 'Mind *this* [x]', blocks: [para('Body')] });
    expect(nodesOf(source, 'code').map((node) => node.lang)).toEqual([null, 'ts']);
    expect(source).toContain('> [!tip] Mind this x\n>\n> Body');
    expect(kinds(source).at(-1)).toBe('tip');
  });

  it('writes front matter only for what the file says, with a pale accent and unknown fields left out', () => {
    const { source, report } = documentWriter.write(treeOf([{ kind: 'heading', level: 1, role: 'title', inlines: [text('Plan: "A"')] }, { kind: 'page-break' }, para('x')], {
      language: 'en-GB', look: { accent: '#ffee00', font: 'serif', headingFont: 'mono', size: 10, header: { left: '{title} {bad} {', right: '{page}' }, numbered: true, page: { width: 500, height: 700, orientation: 'portrait' } },
    }), { pictureUri, comments: 'report' });
    const doc = parseDoc(source);
    expect(doc.frontProblems).toEqual([]);
    expect(doc.front).toMatchObject({ title: 'Plan: "A"', titlePage: true, theme: 'classic', headingFont: 'mono', size: 10, justify: false, numbered: true, lang: 'en-GB', header: { left: '{title} bad', right: '{page}' }, headerOnFirstPage: true });
    expect(doc.front.accent).toBeUndefined();
    expect(reportLines(report)).toMatchObject({ approximated: ['1 page size: set to a5, the nearest we have'], dropped: ['1 text style: an accent colour too pale to read on white paper'] });
  });
});

// reading a file loads its parser, which takes a while on a busy machine
describe('files as documents', { timeout: 90_000 }, () => {
  it('writes a Word file\'s structure, look, tables, pictures and notes', async () => {
    const structure = await written('a.docx', await structureDocx());
    expect(structure).toMatchObject({ title: 'Annual report' });
    expect(structure.source).toContain('- Fruit\n  - Apple\n    - Braeburn\n- Veg');
    expect(structure.source).toContain('1. Open\n   1. Lift the lid\n   2. Look in\n2. Close');
    expect(structure.source).toContain('First line\\\nsecond line');
    expect(structure.source).toContain('### Deep {break=page}');
    expect((await written('a.docx', await tablesDocx())).source).toContain('| Both quarters | 12 | < |\n| Tall | 3 | 4 |\n| ^ | 5 | 6 |');
    expect((await written('a.docx', await picturesDocx())).source).toContain('![The logo](hub://resources/artifacts/rec_1/picture-2.png){width=16% float=right}Text beside the logo.');
    expect(parseDoc((await written('a.docx', await layoutDocx())).source).front).toMatchObject({ paper: 'letter', accent: '#2f7d4f', header: { left: 'Golden Ltd' }, footer: { center: 'Page {page} of {pages}' }, headerOnFirstPage: true });
    const blocks = await written('a.docx', await blocksDocx());
    expect(blocks.source).toContain('$$\n\\frac{a}{b}\n$$');
    expect(blocks.source).toContain('```\nlet x = 1;\n  x += 1;\n```');
    expect(blocks.source).toContain('| | Sales | Costs |\n| - | -: | -: |\n| Q1 | 3 | 2 |');
  });

  it('lists comments, writes them as notes, or drops them', async () => {
    const file = await notesDocx();
    const [listed, noted, dropped] = [await written('a.docx', file), await written('a.docx', file, 'notes'), await written('a.docx', file, 'drop')];
    expect(reportLines(listed.report).dropped).toEqual(['1 comment: Bea on "Check this": Is it audited? (under "Notes")']);
    expect(listed.source).toContain('Sales rose[^1] and costs fell[^2].');
    expect(listed.source).toContain('[^1]: By 12 percent.');
    expect(noted.source).toContain('Check this figure.\n\n> [!note] Comment from Bea\n>\n> On "Check this": Is it audited?');
    expect(reportLines(noted.report).kept).toContain('1 comment: as notes in the text');
    expect(dropped.source).toBe(listed.source);
    expect(reportLines(dropped.report).dropped).toEqual(['1 comment']);
  });

  it('writes what Word itself saved, and the same file as OpenDocument', async () => {
    const report = await written('report.docx', word('report.docx'));
    expect(parseDoc(report.source).front).toMatchObject({ title: 'Harbour review', subtitle: 'What the port did in 2025', paper: 'a4', theme: 'modern', toc: { depth: 3 }, header: { left: 'Harbour office', right: 'Review' }, footer: { center: 'Page {page} of {pages}' } });
    for (const said of [
      'The :mark[harbour] :span[handled]{color="#c00000"} **more boats** than ever, and it *cost less*. See [the site](https://example.com/harbour?a=1\\&b=2)', 'H₂O and area is m²', 'Fees rose by twelve percent[^1].',
      ':::table{caption="What was spent" widths="9,3,3,5"}', '| Paint | 30 | < | two coats |', 'picture-1.png "Boats by month"){width=50% align=center}', '{width=18% float=right}A picture floats', ':::landscape\n# Wide', 'Go back to [Costs](#costs)', '# Costs {#costs}',
    ]) { expect(report.source).toContain(said); }
    expect(reportLines(report.report)).toMatchObject({ dropped: ['1 text style: underlines', '1 comment: Author on "Fees rose": Is this audited? (under "Overview")'] });
    const odt = await written('report.odt', word('report.odt'));
    expect(parseDoc(odt.source).front).toMatchObject({ title: 'Harbour review', subtitle: 'What the port did in 2025', toc: { depth: 3 } });
    expect(odt.source).toContain(':::table{caption="What was spent"}\n| Item | Spring | Autumn | Note |');
    expect((await written('lists.docx', word('lists.docx'))).source).toContain('1. Boats\n   1. Sail\n   2. Motor\n      1. Small\n2. Berths\n\nBetween the lists.\n\n1. Open\n   1. Lift the lid\n2. Close\n\n> A quoted line.\n>\n> It goes on.');
    // a template reads as the document it makes
    expect((await written('letter.dotx', word('letter.dotx'))).source).toContain('margins:\n  x: 3.18cm\n  y: 2.54cm\ntheme: classic');
    // its text's style has both edges straight, which that theme does by itself
    expect((await written('letter.dotx', word('letter.dotx'))).source).not.toContain('justify');
    expect((await written('report.rtf', word('report.rtf'))).source).toContain('Fees rose by twelve percent[^1].');
  });

  it('writes an EPUB as a book with its author, and a web page as its own text', async () => {
    const { value } = await (await parseOffice(repack(await structureDocx(), (parts) => { editPart(parts, 'docProps/core.xml', (xml) => xml.replace(/<dc:creator>[^<]*/, '<dc:creator>Ann')); }), { fileType: 'docx' })).to('epub');
    const book = await written('book.epub', typeof value === 'string' ? strToU8(value) : new Uint8Array(value));
    expect(book.source).toContain('- Fruit\n  - Apple');
    const page = await written('page.html', strToU8('<!doctype html><html lang="fr"><title>Site</title><body><nav><a href="/">Accueil</a></nav><aside>Pub</aside><main><header><h1>Les ports</h1></header><p>Des <b>bateaux</b> et des <i>gens</i>, plus que jamais.</p><p hidden>non</p><script>x()</script></main><footer>© Site</footer></body></html>'));
    expect(page.source).toBe('---\nlang: fr\n---\n\n# Les ports\n\nDes **bateaux** et des *gens*, plus que jamais.\n');
    // a small article beside much else is not the page
    expect(readableHtml(`<article>Teaser</article><p>${'Words that matter. '.repeat(9)}</p>`)).toContain('Words that matter');
    // a page in an older encoding
    expect((await written('old.html', new Uint8Array(Buffer.from('<meta charset="windows-1252"><p>café</p>', 'latin1')))).source).toBe('café\n');
  });

  it('makes documents that check clean and draw as HTML and PDF', async () => {
    const { source } = await written('report.docx', word('report.docx'));
    const check = await checkSource('document', source, { mermaid: () => Promise.resolve({ ok: true, type: 'x' }) }, 50);
    // only what a wide page's heading can't be: a section of its own
    expect(check.problems.map((problem) => problem.message)).toEqual([expect.stringMatching(/^The heading "Wide" is inside :::landscape/)]);
    const { tree, front } = parseDoc(source);
    const html = toHtml(tree, front, 'Harbour review', { fences: new Map(), images: new Map([['hub://resources/artifacts/rec_1/picture-1.png', { dataUrl: 'data:image/png;base64,AA' }]]) });
    expect(html).toContain('<h1 class="title">Harbour review</h1>');
    // what the writer says is what the exporters draw: a merged cell, widths, captions, a picture beside the text, centred words, a box, a wide page
    expect(html).toMatch(/<td[^>]*colspan="2"[^>]*>30<\/td>/);
    expect(html).toMatch(/Table 1<\/[a-z]+>: What was spent/);
    expect(html).toMatch(/Figure 1<\/[a-z]+>: Boats by month/);
    for (const drawn of [/<col [^>]*width/, /float: ?right|float-right/, /class="align-center"><p>Centred words/, /class="box[^>]*>\s*<p>Remember the tide tables/, /<section class="landscape">/]) { expect(html).toMatch(drawn); }
    expect(html).toContain('Words that look like *markup* # and [links](x) and :mark[this] and $5 to $6');
    expect(html).toContain('<p>::pagebreak</p>');
    const nothing = () => Promise.resolve(undefined);
    const make = (format: 'pdf' | 'png') => makeFile({ id: 'rec_1', kind: 'document', title: 'Harbour review', source, format, page: undefined, width: undefined, range: undefined, sheet: undefined, charts: undefined }, {
      browserMermaid: nothing, page: nothing, widget: () => Promise.resolve({ problem: 'none' }), resource: () => Promise.resolve({ problem: 'not kept' }),
    });
    const pdf = await make('pdf');
    expect('problem' in pdf ? pdf.problem : Buffer.from(pdf.bytes.subarray(0, 4)).toString()).toBe('%PDF');
    // its first page has a link with an & in it, which the picture must survive
    expect(await make('png')).toMatchObject({ pages: 5, mime: 'image/png' });
  });
});

describe('hostile files', { timeout: 60_000 }, () => {
  it('are written without what is hostile in them', async () => {
    const page = await written('a.html', strToU8('<img src=x onerror=alert(1)><a href="JaVaScRiPt:alert(1)">go</a><p>:::table{x}</p><p>[!note] hi</p><iframe src="http://x"></iframe><p onclick="x()">```widget<br>{"widget":"a/b"}</p><pre><code class="language-widget">{"widget":"a/b"}</code></pre><svg><script>alert(1)</script></svg>'));
    expect(page.source).not.toMatch(/javascript|onerror|iframe|<script/i);
    expect(nodesOf(page.source, 'code').map((node) => node.lang)).toEqual([null]);
    expect(nodesOf(page.source, 'containerDirective')).toEqual([]);
  });

  it('refuse a page nested or crowded past what can be read', async () => {
    await expect(readImportHere('a.html', strToU8('<div>'.repeat(200_000)))).rejects.toMatchObject({ name: 'ImportRefused', why: 'too-big' });
    await expect(readImportHere('a.html', strToU8('<b>'.repeat(1_000)), { limits: { elements: 100 } })).rejects.toMatchObject({ why: 'too-big' });
  });
});

describe('which files are read how', () => {
  it('goes by the name, then the type', () => {
    expect(['a.docx', 'a.DOTX', 'a.odt', 'a.rtf', 'a.epub', 'a.htm', 'a.doc'].map((name) => treeFile(name, '')?.name)).toEqual(['a.docx', 'a.DOTX', 'a.odt', 'a.rtf', 'a.epub', 'a.htm', 'a.doc']);
    expect(treeFile('upload', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')).toEqual({ name: 'upload.docx', kind: 'document' });
    expect(treeFile('page', 'text/html; charset=utf-8')?.name).toBe('page.html');
    expect(['a.pptx', 'a.POTX', 'a.odp', 'a.ppt'].map((name) => treeFile(name, '')?.kind)).toEqual(['deck', 'deck', 'deck', 'deck']);
    expect(treeFile('upload', 'application/vnd.openxmlformats-officedocument.presentationml.presentation')).toEqual({ name: 'upload.pptx', kind: 'deck' });
    expect(['a.pdf', 'a.bin', 'a.zip'].map((name) => treeFile(name, 'application/octet-stream'))).toEqual([undefined, undefined, undefined]);
  });

  it('writes Markdown in other tools\' spellings as ours, and leaves the rest as it is', () => {
    const plain = '# A\r\n\r\ntext  \nmore\n';
    expect(normaliseMarkdown(plain)).toEqual({ source: plain, report: { items: [] } });
    const { source, report } = normaliseMarkdown('---\ntitle_page: true # yes\ntitle: X\n---\n\n::: warning Mind it\nBody\n:::\n\n\\newpage\n\n```\n::: note\n```\n');
    expect(source).toBe('---\ntitlePage: true # yes\ntitle: X\n---\n\n:::warning[Mind it]\nBody\n:::\n\n::pagebreak\n\n```\n::: note\n```\n');
    expect(reportLines(report).approximated).toEqual(['3 spellings of other tools: written as ours (line 6, line 10, title_page)']);
    expect(parseDoc(source).notes).toEqual([]);
  });
});
