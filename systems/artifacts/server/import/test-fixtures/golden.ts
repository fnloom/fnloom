/**
 * The golden set imports are tested on: files made here, so nothing is downloaded and every fact in them is known.
 * Word files come from the `docx` package (with the parts it doesn't write, such as a theme, put in afterwards),
 * PowerPoint ones from `pptxgenjs`, and the hostile ones are plain zips. Only tests use this.
 */
import { crc32, deflateSync } from 'node:zlib';
import {
  AlignmentType, CommentRangeEnd, CommentRangeStart, CommentReference, DeletedTextRun, Document, ExternalHyperlink, Footer, FootnoteReferenceRun, Header,
  HeadingLevel, HorizontalPositionAlign, HorizontalPositionRelativeFrom, ImageRun, InsertedTextRun, LevelFormat, Math as Equation, MathFraction, MathRun, Packer, PageBreak, PageNumber, PageOrientation, Paragraph, SimpleMailMergeField,
  Table, TableCell, TableRow, TextRun, TextWrappingSide, TextWrappingType, VerticalMergeType, VerticalPositionRelativeFrom, WidthType, type IRunOptions, type ISectionOptions,
} from 'docx';
import { strFromU8, strToU8, unzipSync, zipSync, type Unzipped } from 'fflate';
import pptxgen from 'pptxgenjs';

/** A chunk of a PNG. */
function chunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE(crc32(body));
  return Buffer.concat([size, body, sum]);
}

/** A PNG of one grey, `width` × `height`. */
export function greyPng(width: number, height: number, grey = 0x80): Uint8Array<ArrayBuffer> {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  const rows = Buffer.alloc(height * (width + 1), grey);
  for (let row = 0; row < height; row++) { rows[row * (width + 1)] = 0; }
  return new Uint8Array(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', new Uint8Array())]));
}

const NS_A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
/** A theme part with one accent and one pair of fonts. */
export function themeXml(accent: string, heading: string, body: string): string {
  const colour = (name: string, hex: string) => `<a:${name}><a:srgbClr val="${hex}"/></a:${name}>`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><a:theme xmlns:a="${NS_A}" name="Golden"><a:themeElements><a:clrScheme name="Golden"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>${colour('dk2', '1F2937')}${colour('lt2', 'EEECE1')}${colour('accent1', accent)}${colour('accent2', 'C0504D')}${colour('accent3', '9BBB59')}${colour('accent4', '8064A2')}${colour('accent5', '4BACC6')}${colour('accent6', 'F79646')}${colour('hlink', '0000FF')}${colour('folHlink', '800080')}</a:clrScheme><a:fontScheme name="Golden"><a:majorFont><a:latin typeface="${heading}"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="${body}"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme><a:fmtScheme name="Golden"/></a:themeElements></a:theme>`;
}

/** A zip with some parts changed (`undefined` takes one out). */
export function repack(file: Uint8Array, change: (parts: Unzipped) => void): Uint8Array {
  const parts = unzipSync(file);
  change(parts);
  return zipSync(parts);
}

/** One part's text, changed. */
export function editPart(parts: Unzipped, path: string, change: (text: string) => string): void {
  const part = parts[path];
  if (part === undefined) { throw new Error(`The file has no ${path}.`); }
  parts[path] = strToU8(change(strFromU8(part)));
}

/** Numbered and bulleted lists, as Word keeps them. */
const NUMBERING = {
  config: [
    { reference: 'steps', levels: [
      { level: 0, format: LevelFormat.DECIMAL, text: '%1.', alignment: AlignmentType.START, style: { paragraph: { indent: { left: 720, hanging: 360 } } } },
      { level: 1, format: LevelFormat.LOWER_LETTER, text: '%2)', alignment: AlignmentType.START, style: { paragraph: { indent: { left: 1440, hanging: 360 } } } },
    ] },
  ],
};

async function pack(sections: ISectionOptions[], more: Partial<Omit<ConstructorParameters<typeof Document>[0], 'sections'>> = {}): Promise<Uint8Array> {
  return new Uint8Array(await Packer.toBuffer(new Document({ creator: 'Golden', numbering: NUMBERING, ...more, sections })));
}

/** A run with a look of its own. */
const run = (options: IRunOptions) => new TextRun(options);
const text = (value: string) => new Paragraph({ children: [new TextRun(value)] });
const cell = (value: string, more: Partial<ConstructorParameters<typeof TableCell>[0]> = {}) => new TableCell({ children: [text(value)], ...more });

/** Headings, runs, links, alignment, a page break, nested lists. */
export function structureDocx(): Promise<Uint8Array> {
  const bullet = (value: string, level: number) => new Paragraph({ children: [new TextRun(value)], bullet: { level } });
  const step = (value: string, level: number) => new Paragraph({ children: [new TextRun(value)], numbering: { reference: 'steps', level } });
  return pack([{ children: [
    new Paragraph({ text: 'Annual report', heading: HeadingLevel.TITLE }),
    new Paragraph({ text: 'Overview', heading: HeadingLevel.HEADING_1 }),
    new Paragraph({ children: [
      new TextRun('Plain '), run({ text: 'bold', bold: true }), new TextRun(' '), run({ text: 'italic', italics: true }), new TextRun(' '), run({ text: 'struck', strike: true }),
      new TextRun(' '), new TextRun({ text: 'under', underline: {} }), new TextRun(' H'), new TextRun({ text: '2', subScript: true }), new TextRun('O '), new TextRun({ text: 'red', color: 'C00000' }), new TextRun(' '),
      new ExternalHyperlink({ link: 'https://example.com/a', children: [new TextRun('link')] }),
    ] }),
    new Paragraph({ children: [new TextRun('Centred')], alignment: AlignmentType.CENTER }),
    new Paragraph({ children: [new TextRun('Right')], alignment: AlignmentType.RIGHT }),
    new Paragraph({ children: [new TextRun('First line'), new TextRun({ text: 'second line', break: 1 })] }),
    new Paragraph({ text: 'Lists', heading: HeadingLevel.HEADING_2 }),
    bullet('Fruit', 0), bullet('Apple', 1), bullet('Braeburn', 2), bullet('Veg', 0),
    text('Then the steps.'),
    step('Open', 0), step('Lift the lid', 1), step('Look in', 1), step('Close', 0),
    new Paragraph({ children: [new PageBreak()] }),
    new Paragraph({ text: 'Deep', heading: HeadingLevel.HEADING_3 }),
    text('After the page break.'),
  ] }]);
}

/** A table with a header row, a cell over two columns, one over two rows, set widths, and a table in a cell. */
export function tablesDocx(): Promise<Uint8Array> {
  return pack([{ children: [
    new Paragraph({ text: 'Tables', heading: HeadingLevel.HEADING_1 }),
    new Table({ columnWidths: [4500, 2250, 2250], width: { size: 9000, type: WidthType.DXA }, rows: [
      new TableRow({ tableHeader: true, children: [cell('Item'), cell('Q1'), cell('Q2')] }),
      new TableRow({ children: [cell('Both quarters'), cell('12', { columnSpan: 2 })] }),
      new TableRow({ children: [cell('Tall', { verticalMerge: VerticalMergeType.RESTART, shading: { fill: 'FFEECC' } }), new TableCell({ children: [new Paragraph({ children: [new TextRun('3')], alignment: AlignmentType.RIGHT })] }), cell('4')] }),
      new TableRow({ children: [cell('', { verticalMerge: VerticalMergeType.CONTINUE }), cell('5'), cell('6')] }),
    ] }),
    text('Between.'),
    new Table({ columnWidths: [4500, 4500], rows: [new TableRow({ children: [
      cell('Outer'), new TableCell({ children: [text('Holds'), new Table({ rows: [new TableRow({ children: [cell('Inner A'), cell('Inner B')] })] })] }),
    ] })] }),
  ] }]);
}

/** An inline picture and one floated to the right, both with alt text. */
export function picturesDocx(): Promise<Uint8Array> {
  return pack([{ children: [
    new Paragraph({ text: 'Pictures', heading: HeadingLevel.HEADING_1 }),
    new Paragraph({ children: [new ImageRun({ type: 'png', data: greyPng(64, 32), transformation: { width: 200, height: 100 }, altText: { name: 'chart', title: 'Chart', description: 'Sales by month' } })] }),
    new Paragraph({ children: [
      new ImageRun({ type: 'png', data: greyPng(40, 40, 0x20), transformation: { width: 96, height: 96 }, altText: { name: 'logo', title: 'Logo', description: 'The logo' }, floating: {
        horizontalPosition: { relative: HorizontalPositionRelativeFrom.MARGIN, align: HorizontalPositionAlign.RIGHT }, verticalPosition: { relative: VerticalPositionRelativeFrom.PARAGRAPH, offset: 0 },
        wrap: { type: TextWrappingType.SQUARE, side: TextWrappingSide.BOTH_SIDES },
      } }),
      new TextRun('Text beside the logo.'),
    ] }),
  ] }]);
}

/** Footnotes, a comment, tracked changes and a merge field. */
export function notesDocx(): Promise<Uint8Array> {
  const when = new Date('2026-12-01T10:00:00Z');
  return pack([{ children: [
    new Paragraph({ text: 'Notes', heading: HeadingLevel.HEADING_1 }),
    new Paragraph({ children: [new TextRun('Sales rose'), new FootnoteReferenceRun(1), new TextRun(' and costs fell'), new FootnoteReferenceRun(2), new TextRun('.')] }),
    new Paragraph({ children: [new CommentRangeStart(0), new TextRun('Check this'), new CommentRangeEnd(0), new TextRun({ children: [new CommentReference(0)] }), new TextRun(' figure.')] }),
    new Paragraph({ children: [
      new TextRun('The price is '), new DeletedTextRun({ id: 1, author: 'Ann', date: when.toISOString(), text: 'ten' }), new InsertedTextRun({ id: 2, author: 'Ann', date: when.toISOString(), text: 'twelve' }), new TextRun(' dollars.'),
    ] }),
    new Paragraph({ children: [new TextRun('Dear '), new SimpleMailMergeField('FirstName'), new TextRun(',')] }),
  ] }], {
    footnotes: { 1: { children: [text('By 12 percent.')] }, 2: { children: [text('In euros.')] } },
    comments: { children: [{ id: 0, author: 'Bea', date: when, children: [text('Is it audited?')] }] },
  });
}

/** Letter paper with a header and a footer with page numbers, a landscape section, a theme and numbered headings. */
export async function layoutDocx(): Promise<Uint8Array> {
  const file = await pack([
    {
      properties: { page: { size: { width: 12240, height: 15840 }, margin: { top: 1440, right: 1080, bottom: 1440, left: 1080 } } },
      headers: { default: new Header({ children: [text('Golden Ltd')] }) },
      footers: { default: new Footer({ children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ children: ['Page ', PageNumber.CURRENT, ' of ', PageNumber.TOTAL_PAGES] })] })] }) },
      children: [new Paragraph({ text: 'Layout', heading: HeadingLevel.HEADING_1 }), text('On a tall page.')],
    },
    {
      properties: { page: { size: { width: 12240, height: 15840, orientation: PageOrientation.LANDSCAPE } } },
      children: [new Paragraph({ text: 'Wide', heading: HeadingLevel.HEADING_1 }), text('On a wide page.')],
    },
  ]);
  return repack(file, (parts) => {
    parts['word/theme/theme1.xml'] = strToU8(themeXml('2F7D4F', 'Georgia', 'Calibri'));
    editPart(parts, '[Content_Types].xml', (xml) => xml.replace('</Types>', '<Override PartName="/word/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/></Types>'));
    editPart(parts, 'word/_rels/document.xml.rels', (xml) => xml.replace('</Relationships>', '<Relationship Id="rIdTheme" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/></Relationships>'));
  });
}

/** A file of many plain paragraphs, for what a large one costs. */
export async function longDocx(paragraphs: number): Promise<Uint8Array> {
  return repack(await structureDocx(), (parts) => { editPart(parts, 'word/document.xml', (xml) => xml.replace('<w:body>', `<w:body>${'<w:p><w:r><w:t>Some words.</w:t></w:r></w:p>'.repeat(paragraphs)}`)); });
}

/** An equation, two lines of code and a bar chart. */
export async function blocksDocx(): Promise<Uint8Array> {
  const code = (value: string) => new Paragraph({ children: [run({ text: value, font: 'Consolas' })] });
  const file = await pack([{ children: [
    new Paragraph({ children: [new Equation({ children: [new MathFraction({ numerator: [new MathRun('a')], denominator: [new MathRun('b')] })] })] }),
    text('The program below counts.'), code('let x = 1;'), code('  x += 1;'), text('CHART'),
  ] }]);
  const series = (name: string, values: number[]) => `<c:ser><c:tx><c:strRef><c:strCache><c:pt idx="0"><c:v>${name}</c:v></c:pt></c:strCache></c:strRef></c:tx><c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>Q1</c:v></c:pt><c:pt idx="1"><c:v>Q2</c:v></c:pt></c:strCache></c:strRef></c:cat><c:val><c:numRef><c:numCache>${values.map((value, i) => `<c:pt idx="${i}"><c:v>${value}</c:v></c:pt>`).join('')}</c:numCache></c:numRef></c:val></c:ser>`;
  return repack(file, (parts) => {
    parts['word/charts/chart1.xml'] = strToU8(`<?xml version="1.0"?><c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="${NS_A}"><c:chart><c:plotArea><c:barChart>${series('Sales', [3, 5])}${series('Costs', [2, 1])}</c:barChart></c:plotArea></c:chart></c:chartSpace>`);
    editPart(parts, 'word/_rels/document.xml.rels', (xml) => xml.replace('</Relationships>', '<Relationship Id="rIdChart" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="charts/chart1.xml"/></Relationships>'));
    editPart(parts, 'word/document.xml', (xml) => xml.replace(/<w:t[^>]*>CHART<\/w:t>/, `<w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><wp:extent cx="1" cy="1"/><a:graphic xmlns:a="${NS_A}"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="rIdChart"/></a:graphicData></a:graphic></wp:inline></w:drawing>`));
  });
}

/** A deck: a title slide, bullets with speaker notes, a table, a picture; a theme with its own accent and fonts. */
export async function deckPptx(): Promise<Uint8Array> {
  const deck = new pptxgen();
  deck.layout = 'LAYOUT_WIDE';
  deck.theme = { headFontFace: 'Georgia', bodyFontFace: 'Calibri' };
  const logo = `data:image/png;base64,${Buffer.from(greyPng(20, 20)).toString('base64')}`;
  deck.defineSlideMaster({ title: 'MAIN', background: { color: '0F172A' }, objects: [{ image: { x: 12, y: 0.2, w: 1, h: 0.5, data: logo } }, { text: { text: 'Golden Ltd', options: { x: 0.5, y: 7, w: 4, h: 0.3 } } }, { placeholder: { options: { name: 'title', type: 'title', x: 0.5, y: 0.5, w: 11, h: 1 }, text: '' } }] });
  const one = deck.addSlide({ masterName: 'MAIN' });
  one.addText('Results', { placeholder: 'title' });
  one.addText([{ text: 'Sales up', options: { bullet: true, breakLine: true } }, { text: 'Costs down', options: { bullet: true, indentLevel: 1 } }], { x: 0.5, y: 2, w: 8, h: 3 });
  one.addNotes('Say thank you.');
  const two = deck.addSlide({ masterName: 'MAIN' });
  two.addText('Numbers', { placeholder: 'title' });
  two.addTable([[{ text: 'Both', options: { colspan: 2 } }], [{ text: 'a' }, { text: 'b' }]], { x: 0.5, y: 2, w: 6 });
  two.addImage({ data: `data:image/png;base64,${Buffer.from(greyPng(64, 32)).toString('base64')}`, x: 7, y: 2, w: 4, h: 2, altText: 'A chart' });
  const made = await deck.write({ outputType: 'nodebuffer' });
  if (!Buffer.isBuffer(made)) { throw new Error('pptxgenjs gave no buffer.'); }
  return repack(new Uint8Array(made), (parts) => {
    editPart(parts, 'ppt/theme/theme1.xml', (xml) => xml.replace(/<a:accent1>.*?<\/a:accent1>/s, '<a:accent1><a:srgbClr val="FBBF24"/></a:accent1>'));
  });
}

/** Files that are broken or hostile, by name. */
export async function hostileFiles(): Promise<Record<string, Uint8Array>> {
  const good = await structureDocx();
  const bomb = strToU8(' '.repeat(80 * 1024 * 1024));
  const deep = `<w:tbl><w:tr><w:tc>`.repeat(20_000) + '<w:p/>' + `</w:tc></w:tr></w:tbl>`.repeat(20_000);
  return {
    empty: new Uint8Array(),
    notZip: strToU8('This is not a Word file.'),
    truncated: good.slice(0, Math.floor(good.length / 2)),
    noDocument: repack(good, (parts) => { Reflect.deleteProperty(parts, 'word/document.xml'); }),
    brokenXml: repack(good, (parts) => { editPart(parts, 'word/document.xml', (xml) => xml.slice(0, Math.floor(xml.length / 2))); }),
    bomb: repack(good, (parts) => { parts['word/media/padding.xml'] = bomb; parts['word/styles.xml'] = bomb; }),
    deep: repack(good, (parts) => { editPart(parts, 'word/document.xml', (xml) => xml.replace('<w:body>', `<w:body>${deep}`)); }),
    manyElements: repack(good, (parts) => { editPart(parts, 'word/document.xml', (xml) => xml.replace('<w:body>', `<w:body>${'<w:p/>'.repeat(2_500_000)}`)); }),
    entities: repack(good, (parts) => { editPart(parts, 'word/document.xml', (xml) => xml.replace(/^<\?xml[^>]*\?>/, '<?xml version="1.0"?><!DOCTYPE d [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;"><!ENTITY c "&b;&b;&b;&b;&b;&b;&b;&b;&b;&b;"><!ENTITY d "&c;&c;&c;&c;&c;&c;&c;&c;&c;&c;"><!ENTITY e "&d;&d;&d;&d;&d;&d;&d;&d;&d;&d;"><!ENTITY f "&e;&e;&e;&e;&e;&e;&e;&e;&e;&e;">]>').replace('Then the steps.', '&f;')); }),
  };
}
