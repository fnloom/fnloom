/**
 * Files read for import: what Word, OpenDocument, RTF, EPUB, HTML, PDF and PowerPoint files become in the import tree,
 * what their own parts say about their look, what the report counts, and that broken and hostile files are refused in
 * plain words. The files are made here (`test-fixtures/golden.ts`); OpenDocument, RTF and EPUB ones are the Word ones
 * written again by officeparser. The worker tests run the system's real entry in its import role.
 */
import { isTag } from 'domutils';
import { strToU8 } from 'fflate';
import { parseDocument } from 'htmlparser2';
import { parseOffice } from 'officeparser';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { compileTypst } from '../render/offload.ts';
import type { RenderPool } from '../render/pool.ts';
import { runningLine } from './docx-look.ts';
import { IMPORT_LIMITS, ImportRefused } from './limits.ts';
import { importPool, readImport, useImportPool } from './offload.ts';
import { nearestFont, pickedAccent } from './ooxml.ts';
import { formatOf, readImportHere } from './read.ts';
import { ReportBuilder, reportComments, reportLines } from './report.ts';
import { blocksDocx, deckPptx, editPart, greyPng, hostileFiles, layoutDocx, longDocx, notesDocx, picturesDocx, repack, structureDocx, tablesDocx, themeXml } from './test-fixtures/golden.ts';
import { blockText, inlineText, type Block, type ImportTree, type Inline, type List, type PicturePlace, type Table } from './tree.ts';

/** A document's blocks. */
function blocksOf(tree: ImportTree): readonly Block[] {
  if (tree.content.kind !== 'document') { throw new Error('This is a deck.'); }
  return tree.content.blocks;
}
function tablesOf(tree: ImportTree): Table[] {
  return blocksOf(tree).filter((block) => block.kind === 'table');
}
/** Every inline of a document's paragraphs. */
function inlinesOf(tree: ImportTree): Inline[] {
  return blocksOf(tree).flatMap((block) => block.kind === 'paragraph' || block.kind === 'heading' ? block.inlines : []);
}
function placesOf(tree: ImportTree): PicturePlace[] {
  return inlinesOf(tree).filter((one) => one.kind === 'picture');
}
/** A list as nested words. */
function outline(list: List): unknown[] {
  return list.items.map((item) => item.blocks.map((block) => block.kind === 'list' ? outline(block) : blockText([block])));
}
/** Why a file is refused. */
async function refusal(name: string, bytes: Uint8Array, options: Parameters<typeof readImportHere>[2] = {}): Promise<string> {
  try { await readImportHere(name, bytes, options); } catch (error) { if (error instanceof ImportRefused) { return error.why; } throw error; }
  return 'read';
}
/** A golden Word file written in another format. */
async function as(format: 'odt' | 'rtf' | 'epub', docx: Uint8Array): Promise<Uint8Array> {
  const { value } = await (await parseOffice(docx, { fileType: 'docx', extractAttachments: true })).to(format);
  return typeof value === 'string' ? strToU8(value) : new Uint8Array(value);
}

describe('a Word file', () => {
  it('keeps its title, headings, runs, links, alignment and breaks', async () => {
    const tree = await readImportHere('report.docx', await structureDocx());
    expect(tree).toMatchObject({ format: 'docx', author: 'Golden' });
    const blocks = blocksOf(tree);
    expect(blocks.flatMap((block) => block.kind === 'heading' ? [[block.level, block.role, inlineText(block.inlines)]] : [])).toEqual([[1, 'title', 'Annual report'], [1, undefined, 'Overview'], [2, undefined, 'Lists'], [3, undefined, 'Deep']]);
    const runs = inlinesOf(tree);
    expect(runs).toContainEqual({ kind: 'text', text: 'bold', look: { bold: true } });
    expect(runs).toContainEqual({ kind: 'text', text: 'italic', look: { italic: true } });
    expect(runs).toContainEqual({ kind: 'text', text: 'struck', look: { strike: true } });
    expect(runs).toContainEqual({ kind: 'text', text: '2', look: { sub: true } });
    expect(runs).toContainEqual({ kind: 'text', text: 'red', look: { color: '#c00000' } });
    expect(runs).toContainEqual({ kind: 'text', text: 'link', link: 'https://example.com/a' });
    expect(blocks).toContainEqual({ kind: 'paragraph', inlines: [{ kind: 'text', text: 'Centred' }], align: 'center' });
    expect(blocks).toContainEqual({ kind: 'paragraph', inlines: [{ kind: 'text', text: 'First line' }, { kind: 'break' }, { kind: 'text', text: 'second line' }] });
    expect(blocks.filter((block) => block.kind === 'page-break')).toHaveLength(1);
  });

  it('nests its lists', async () => {
    const lists = blocksOf(await readImportHere('report.docx', await structureDocx())).filter((block) => block.kind === 'list');
    expect(lists.map((list) => [list.ordered, outline(list)])).toEqual([
      [false, [['Fruit', [['Apple', [['Braeburn']]]]], ['Veg']]],
      [true, [['Open', [['Lift the lid'], ['Look in']]], ['Close']]],
    ]);
  });

  it('keeps its tables\' merged cells, header row, column widths, fills and tables inside cells', async () => {
    const tree = await readImportHere('tables.docx', await tablesDocx());
    const [first, second] = tablesOf(tree);
    expect(first).toMatchObject({ header: 1, columns: 3, widths: [0.5, 0.25, 0.25] });
    expect(first?.rows.map((row) => row.map((cell) => [blockText(cell.blocks), cell.colSpan ?? 1, cell.rowSpan ?? 1]))).toEqual([
      [['Item', 1, 1], ['Q1', 1, 1], ['Q2', 1, 1]], [['Both quarters', 1, 1], ['12', 2, 1]], [['Tall', 1, 2], ['3', 1, 1], ['4', 1, 1]], [['5', 1, 1], ['6', 1, 1]],
    ]);
    expect(first?.rows[2]?.[0]?.fill).toBe('#ffeecc');
    expect(first?.rows[2]?.[1]?.align).toBe('right');
    expect(second?.rows[0]?.[1]?.blocks[1]).toMatchObject({ kind: 'table', columns: 2 });
    expect(reportLines(tree.report).kept).toContain('3 tables');
  });

  it('takes a styled first row as the header when none is marked', async () => {
    const styled = repack(await tablesDocx(), (parts) => {
      editPart(parts, 'word/document.xml', (xml) => xml.replaceAll(/<w:tblHeader[^>]*\/>/g, '').replace('<w:tblPr>', '<w:tblPr><w:tblStyle w:val="GridTable4"/>').replace('</w:tblPr>', '<w:tblLook w:firstRow="1"/></w:tblPr>'));
    });
    expect(tablesOf(await readImportHere('tables.docx', styled)).map((table) => table.header)).toEqual([1, 0]);
  });

  it('takes its pictures out once each, with their size, alt text and side', async () => {
    const tree = await readImportHere('pictures.docx', await picturesDocx());
    const places = placesOf(tree);
    expect(places).toEqual([
      { kind: 'picture', picture: 'picture-1.png', alt: 'Sales by month', width: 150, height: 75 },
      { kind: 'picture', picture: 'picture-2.png', alt: 'The logo', width: 72, height: 72, float: 'right' },
    ]);
    expect(tree.pictures.map((one) => [one.id, one.mime])).toEqual([['picture-1.png', 'image/png'], ['picture-2.png', 'image/png']]);
    expect(tree.pictures[0]?.bytes).toEqual(greyPng(64, 32));
  });

  it('leaves out a picture nothing can show, and says so', async () => {
    const emf = repack(await picturesDocx(), (parts) => {
      const [path] = Object.keys(parts).filter((one) => one.startsWith('word/media/'));
      if (path !== undefined) { parts[path] = strToU8('not really a picture'); }
    });
    const tree = await readImportHere('pictures.docx', emf);
    expect(tree.pictures).toHaveLength(1);
    expect(reportLines(tree.report).dropped).toEqual(['1 picture: not in a format that can be shown (such as EMF or WMF) (under "Pictures")']);
  });

  it('keeps footnotes, comments with their words, and merge fields, and takes tracked changes as accepted', async () => {
    const tree = await readImportHere('notes.docx', await notesDocx());
    const [, sales, check, price, dear] = blocksOf(tree);
    expect(sales).toMatchObject({ inlines: [{ text: 'Sales rose' }, { kind: 'note', note: 'footnote-1' }, { text: ' and costs fell' }, { kind: 'note', note: 'footnote-2' }, { text: '.' }] });
    expect(tree.notes.map((note) => blockText(note.blocks))).toEqual(['By 12 percent.', 'In euros.']);
    expect(check).toMatchObject({ inlines: [{ text: 'Check this' }, { kind: 'comment', comment: '0' }, { text: ' figure.' }] });
    expect(tree.comments).toEqual([{ id: '0', author: 'Bea', at: '2026-12-01T10:00:00.000Z', text: 'Is it audited?', on: 'Check this', where: 'under "Notes"' }]);
    expect(blockText(price === undefined ? [] : [price])).toBe('The price is twelve dollars.');
    expect(dear).toMatchObject({ inlines: [{ text: 'Dear ' }, { kind: 'field', field: 'merge', name: 'FirstName' }, { text: ',' }] });
    expect(reportLines(tree.report)).toMatchObject({ kept: ['1 heading', '1 mail-merge field', '2 footnotes'], approximated: ['2 tracked changes: taken as accepted'], dropped: [] });
  });

  it('keeps equations, code, and charts as their numbers', async () => {
    const tree = await readImportHere('blocks.docx', await blocksDocx());
    expect(blocksOf(tree)).toEqual([
      { kind: 'paragraph', inlines: [{ kind: 'math', tex: '\\frac{a}{b}' }] },
      { kind: 'paragraph', inlines: [{ kind: 'text', text: 'The program below counts.' }] },
      { kind: 'code', text: 'let x = 1;\n  x += 1;' },
      { kind: 'chart', type: 'bar', labels: ['Q1', 'Q2'], series: [{ name: 'Sales', values: ['3', '5'] }, { name: 'Costs', values: ['2', '1'] }] },
    ]);
    expect(reportLines(tree.report)).toEqual({ kept: ['1 equation'], approximated: ['1 chart: kept as its numbers'], dropped: [] });
  });

  it('reads its look: page, header, footer with page numbers, accent and fonts, and the sections turned on their side', async () => {
    const styled = repack(await layoutDocx(), (parts) => {
      editPart(parts, 'word/styles.xml', (xml) => xml.replace('<w:style ', '<w:style w:type="paragraph" w:default="1" w:styleId="Standard"><w:name w:val="Normal"/><w:rPr><w:rFonts w:asciiTheme="minorHAnsi"/><w:sz w:val="22"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="berschrift1"><w:name w:val="heading 1"/><w:basedOn w:val="Standard"/><w:pPr><w:numPr><w:numId w:val="3"/></w:numPr></w:pPr><w:rPr><w:rFonts w:asciiTheme="majorHAnsi"/><w:color w:val="8B1E1E"/></w:rPr></w:style><w:style '));
    });
    const plain = await readImportHere('layout.docx', await layoutDocx());
    expect(plain.look).toMatchObject({
      accent: '#2f7d4f', header: { left: 'Golden Ltd' }, footer: { center: 'Page {page} of {pages}' },
      page: { paper: 'letter', orientation: 'portrait', margins: { top: 72, right: 54, bottom: 72, left: 54 } },
    });
    expect(blocksOf(plain).find((block) => block.kind === 'section')).toMatchObject({ page: { paper: 'letter', orientation: 'landscape' } });
    // the heading's own colour is the accent before the theme's, and styles are found by name in any language
    expect((await readImportHere('layout.docx', styled)).look).toMatchObject({ accent: '#8b1e1e', fontName: 'Calibri', font: 'sans', headingFontName: 'Georgia', headingFont: 'serif', size: 11, numbered: true });
  });

  it('finds the logo in its header', async () => {
    const branded = repack(await layoutDocx(), (parts) => {
      const header = Object.keys(parts).find((path) => /^word\/header\d+\.xml$/.test(path)) ?? '';
      parts['word/media/logo.png'] = greyPng(30, 10);
      parts[header.replace('word/', 'word/_rels/').concat('.rels')] = strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/logo.png"/></Relationships>');
      editPart(parts, header, (xml) => xml.replace('</w:hdr>', '<w:p><w:pPr><w:jc w:val="right"/></w:pPr><w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:blip r:embed="rId9"/></a:graphic></wp:inline></w:drawing></w:r></w:p></w:hdr>'));
    });
    const tree = await readImportHere('layout.docx', branded);
    expect(tree.look.logo).toEqual({ picture: 'picture-1.png', corner: 'top-right' });
    expect(tree.pictures[0]?.bytes).toEqual(greyPng(30, 10));
  });

  it('reads headers laid out with tabs, tables and saved fields', () => {
    const line = (xml: string) => { const root = parseDocument(`<w:hdr>${xml}</w:hdr>`, { xmlMode: true }).children[0]; return root !== undefined && isTag(root) ? runningLine(root) : undefined; };
    const text = (value: string) => `<w:r><w:t>${value}</w:t></w:r>`;
    const tab = '<w:r><w:tab/></w:r>';
    const field = (code: string, saved: string) => `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>${code}</w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${text(saved)}<w:r><w:fldChar w:fldCharType="end"/></w:r>`;
    expect(line(`<w:p>${text('Left')}${tab}${text('Mid')}${tab}${field(' PAGE \\* MERGEFORMAT ', '7')}/${field('NUMPAGES', '9')}${text(' p')}</w:p>`)).toEqual({ left: 'Left', center: 'Mid', right: '{page}{pages} p' });
    expect(line(`<w:p><w:pPr><w:tabs><w:tab w:val="right"/></w:tabs></w:pPr>${text('Left')}${tab}${field('DATE', '1 May')}</w:p>`)).toEqual({ left: 'Left', right: '1 May' });
    expect(line(`<w:tbl><w:tr><w:tc><w:p>${text('A')}</w:p></w:tc><w:tc><w:p>${text('B')}</w:p></w:tc></w:tr></w:tbl><w:p/>`)).toEqual({ left: 'A', right: 'B' });
    expect(line('<w:p/>')).toBeUndefined();
  });

  it('drops the lines of a table of contents and says it has one', async () => {
    const listed = repack(await structureDocx(), (parts) => {
      editPart(parts, 'word/document.xml', (xml) => xml.replace('<w:body>', '<w:body><w:p><w:pPr><w:pStyle w:val="TOC1"/></w:pPr><w:r><w:t>Overview 1</w:t></w:r></w:p>'));
      editPart(parts, 'word/styles.xml', (xml) => xml.replace('</w:styles>', '<w:style w:type="paragraph" w:styleId="TOC1"><w:name w:val="toc 1"/></w:style></w:styles>'));
    });
    const tree = await readImportHere('report.docx', listed);
    expect(tree.look.toc).toBe(true);
    expect(blockText(blocksOf(tree))).not.toContain('Overview 1');
    expect(reportLines(tree.report).approximated).toContain('1 table of contents: made anew from the headings');
  });
});

describe('the other documents', () => {
  it.each(['odt', 'epub'] as const)('reads %s as it reads the Word file it came from', async (format) => {
    const structure = await readImportHere(`a.${format}`, await as(format, await structureDocx()));
    expect(structure.format).toBe(format);
    expect(blocksOf(structure).filter((block) => block.kind === 'list').map(outline)).toEqual([[['Fruit', [['Apple', [['Braeburn']]]]], ['Veg']], [['Open', [['Lift the lid'], ['Look in']]], ['Close']]]);
    const [table] = tablesOf(await readImportHere(`a.${format}`, await as(format, await tablesDocx())));
    expect(table).toMatchObject({ header: 1, columns: 3 });
    expect(table?.rows[1]?.[1]).toMatchObject({ colSpan: 2 });
    expect(table?.rows[2]?.[0]).toMatchObject({ rowSpan: 2 });
    expect((await readImportHere(`a.${format}`, await as(format, await notesDocx()))).notes).toHaveLength(2);
    expect((await readImportHere(`a.${format}`, await as(format, await picturesDocx()))).pictures).toHaveLength(2);
  });

  it('reads RTF', async () => {
    const tree = await readImportHere('a.rtf', await as('rtf', await tablesDocx()));
    expect(tablesOf(tree)[0]?.rows).toHaveLength(4);
    expect(blockText(blocksOf(tree))).toContain('Between.');
  });

  it('reads HTML without fetching its pictures', async () => {
    const tree = await readImportHere('a.html', strToU8('<h1>Hi</h1><p>One <b>two</b><img src="https://example.com/x.png"></p><ul><li>a<ul><li>b</li></ul></li></ul>'));
    expect(blockText(blocksOf(tree))).toBe('Hi\nOne two\na\nb');
    expect(tree.pictures).toEqual([]);
    expect(reportLines(tree.report).dropped).toEqual(['1 picture: linked from the web, not in the file (under "Hi")']);
  });

  it('reads a PDF\'s headings, lists and tables, and its header', async () => {
    const { pdf } = await compileTypst('#set page(header: [Golden Ltd])\n= Head\nSome words that say things.\n\n- one\n- two\n\n#table(columns: 2, [a], [b], [c], [d])\n#pagebreak()\n== Second\nMore words.');
    const tree = await readImportHere('a.pdf', pdf);
    expect(blocksOf(tree).map((block) => block.kind)).toEqual(['heading', 'paragraph', 'list', 'table', 'heading', 'paragraph']);
    expect(tree.look).toMatchObject({ header: { left: 'Golden Ltd' }, page: { paper: 'a4' } });
    expect(blockText(blocksOf(await readImportHere('a.pdf', pdf, { pages: '2' })))).toBe('Second\nMore words.');
    // the first PDF loads Typst and pdf.js
  }, 60_000);

  it('says which of a PDF\'s pages are only pictures', async () => {
    const { pdf } = await compileTypst('First page.\n#pagebreak()\n#image("/scan.png", width: 100%)', new Map([['scan.png', greyPng(200, 280)]]));
    const tree = await readImportHere('scan.pdf', pdf);
    expect(tree.scanned).toEqual([2]);
    expect(reportLines(tree.report).dropped).toEqual(['1 page: pictures with no text (page 2)']);
    // also when its picture can't be taken out
    expect(await readImportHere('scan.pdf', pdf, { limits: { picturePixels: 100 } })).toMatchObject({ pictures: [], scanned: [2] });
  });
});

describe('a PowerPoint file', () => {
  let tree: ImportTree;
  beforeAll(async () => { tree = await readImportHere('deck.pptx', await deckPptx()); });

  it('gives its slides with their notes, tables and pictures, each where it stands', () => {
    if (tree.content.kind !== 'deck') { throw new Error('This is not a deck.'); }
    const [one, two] = tree.content.slides;
    expect(one?.blocks.map(({ block }) => blockText([block]))).toEqual(['Results', 'Sales up\nCosts down']);
    expect(one?.blocks[1]?.box?.width).toBeCloseTo(0.6);
    expect(blockText(one?.notes ?? [])).toBe('Say thank you.');
    expect(two?.blocks[1]?.block).toMatchObject({ kind: 'table', rows: [[{ colSpan: 2 }], [{}, {}]] });
    expect(two?.blocks[2]?.block).toMatchObject({ kind: 'paragraph', inlines: [{ kind: 'picture', alt: 'A chart', width: 288 }] });
    // every slide has the deck's own background
    expect(one?.background).toBeUndefined();
  });

  it('reads its look: accent, fonts, background, logo, small print and slide size', () => {
    expect(tree.look).toMatchObject({
      accent: '#fbbf24', background: { kind: 'solid', color: '#0f172a' }, fontName: 'Calibri', headingFont: 'serif', footer: { left: 'Golden Ltd' }, logo: { corner: 'top-right' }, slide: { width: 960, height: 540 },
    });
    expect(tree.pictures.find((one) => one.id === tree.look.logo?.picture)?.bytes).toEqual(greyPng(20, 20));
  });
});

describe('fonts and accents', () => {
  it('takes the nearest of our fonts by name', () => {
    expect(['Times New Roman', 'Courier New', 'Arial Narrow', 'Comic Sans MS', 'Source Sans Pro', 'Monotype Corsiva', 'Aptos', 'Merriweather'].map(nearestFont)).toEqual(['serif', 'mono', 'condensed', 'rounded', 'sans', 'sans', 'sans', 'serif']);
  });

  it('takes only an accent someone picked', () => {
    expect([pickedAccent('#4472c4'), pickedAccent('#333333'), pickedAccent('#2f7d4f'), pickedAccent(undefined)]).toEqual([undefined, undefined, '#2f7d4f', undefined]);
    expect(themeXml('2F7D4F', 'A', 'B')).toContain('2F7D4F');
  });
});

describe('the report', () => {
  it('counts the same thing once, names a few places, and puts what was dropped last', () => {
    const report = new ReportBuilder();
    for (let i = 1; i <= 7; i++) { report.add('dropped', 'picture', { how: 'too large', where: `slide ${i}` }); }
    report.add('kept', 'table');
    report.add('kept', 'list', { count: 0 });
    expect(reportLines(report.done())).toEqual({ kept: ['1 table'], approximated: [], dropped: ['7 pictures: too large (slide 1, slide 2, slide 3, slide 4, slide 5, …)'] });
    expect(new ReportBuilder(report.done()).done()).toEqual(report.done());
  });

  it('lists comments, counts them as notes, or only says they were left out', () => {
    const comments = [{ id: '1', author: 'Bea', text: 'Is it\naudited?', on: 'Check this', where: 'under "Notes"' }];
    const lines = (mode: Parameters<typeof reportComments>[2]) => { const report = new ReportBuilder(); reportComments(report, comments, mode); return reportLines(report.done()); };
    expect(lines('report').dropped).toEqual(['1 comment: Bea on "Check this": Is it audited? (under "Notes")']);
    expect(lines('notes').kept).toEqual(['1 comment: as notes in the text']);
    expect(lines('drop').dropped).toEqual(['1 comment']);
  });
});

describe('what a file is', () => {
  it('goes by what is in it before its name', async () => {
    expect(formatOf('a.txt', await structureDocx())).toBe('docx');
    expect(formatOf('a.docx', await deckPptx())).toBe('pptx');
    expect(formatOf('a.dotx', await structureDocx())).toBe('docx');
    expect(formatOf('a', strToU8('%PDF-1.7'))).toBe('pdf');
    expect(formatOf('a.htm', strToU8('<p>'))).toBe('html');
  });

  it('says plainly why an old, locked or unknown file is refused', async () => {
    const ole = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    expect(await refusal('a.doc', ole)).toBe('unsupported');
    expect(await refusal('a.docx', ole)).toBe('password');
    expect(await refusal('a.exe', strToU8('MZ'))).toBe('unsupported');
  });
});

describe('broken and hostile files', () => {
  it('are refused, or read without what is hostile in them', async () => {
    const files = await hostileFiles();
    const why = Object.fromEntries(await Promise.all(Object.entries(files).map(async ([name, bytes]) => [name, await refusal('a.docx', bytes)] as const)));
    expect(why).toEqual({
      empty: 'unreadable', notZip: 'unreadable', truncated: 'unreadable', noDocument: 'unreadable', brokenXml: 'unreadable', bomb: 'unreadable', deep: 'too-big', manyElements: 'too-big', entities: 'read',
    });
    // an entity made of entities is not written out
    expect(blockText(blocksOf(await readImportHere('a.docx', files['entities'] ?? new Uint8Array()))).length).toBeLessThan(1_000);
  }, 60_000);

  it('stops a zip at what it unpacks to and how many parts it has, before unpacking it', async () => {
    const { bomb } = await hostileFiles();
    const started = performance.now();
    expect(await refusal('a.docx', bomb ?? new Uint8Array(), { limits: { unpackedBytes: 50 * 1024 * 1024 } })).toBe('too-big');
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(await refusal('a.docx', await structureDocx(), { limits: { parts: 3 } })).toBe('too-big');
    expect(await refusal('a.docx', await structureDocx(), { limits: { fileBytes: 100 } })).toBe('too-big');
  });

  it('leaves out the pictures past the limits and says so', async () => {
    const pictures = await picturesDocx();
    const few = await readImportHere('a.docx', pictures, { limits: { pictures: 1 } });
    expect(few.pictures).toHaveLength(1);
    expect(reportLines(few.report).dropped).toEqual(['1 picture: past the first 1 (under "Pictures")']);
    expect((await readImportHere('a.docx', pictures, { limits: { pictureBytes: 10 } })).pictures).toEqual([]);
    expect((await readImportHere('a.docx', pictures, { limits: { allPictureBytes: 100 } })).pictures).toHaveLength(1);
    expect(IMPORT_LIMITS.pictures).toBeGreaterThan(100);
  });
});

describe('reading in the import worker', () => {
  const entry = new URL('../main.ts', import.meta.url);
  let pool: RenderPool | undefined;
  const use = (options: { timeout?: number; heapMb?: number } = {}) => { pool = importPool({ entry, ...options }); useImportPool(pool); };
  afterEach(async () => { useImportPool(undefined); await pool?.close(); });

  it('gives the tree this thread would, a new thread for each file', async () => {
    use();
    const [pictures, notes] = [await picturesDocx(), await notesDocx()];
    expect(await Promise.all([readImport('a.docx', pictures), readImport('b.docx', notes)])).toEqual([await readImportHere('a.docx', pictures), await readImportHere('b.docx', notes)]);
  }, 60_000);

  it('answers a refusal as one', async () => {
    use();
    await expect(readImport('a.docx', strToU8('no'))).rejects.toMatchObject({ name: 'ImportRefused', why: 'unreadable' });
  }, 60_000);

  it('stops a file that takes longer than it may', async () => {
    use({ timeout: 1 });
    await expect(readImport('a.docx', await structureDocx())).rejects.toMatchObject({ name: 'ImportRefused', why: 'too-slow' });
  }, 60_000);

  it('stops a file that takes too much memory without taking the system with it', async () => {
    use({ heapMb: 128 });
    await expect(readImport('a.docx', await longDocx(300_000))).rejects.toMatchObject({ name: 'ImportRefused', why: 'memory' });
  }, 120_000);
});
