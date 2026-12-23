/** Documents for tests: small real .xlsx files, made of the parts given or of plain rows, and small real .docx files and pdfs. */
import { strToU8, zipSync } from 'fflate';

/** A cell's value. */
export type CellValue = string | number | boolean;

/** Text as XML. */
function escaped(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

/** A column's letters (0 is `A`). */
function lettersOf(column: number): string {
  return (column >= 26 ? lettersOf(Math.floor(column / 26) - 1) : '') + String.fromCharCode(65 + (column % 26));
}

/** One cell's XML (`A1`, its value). */
function cellXml(ref: string, value: CellValue): string {
  if (typeof value === 'number') { return `<c r="${ref}"><v>${value}</v></c>`; }
  if (typeof value === 'boolean') { return `<c r="${ref}" t="b"><v>${value ? 1 : 0}</v></c>`; }
  return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${escaped(value)}</t></is></c>`;
}

/** A sheet's rows as its `<sheetData>`. */
function rowsXml(rows: ReadonlyArray<readonly CellValue[]>): string {
  return rows.map((cells, r) => `<row r="${r + 1}">${cells.map((value, c) => cellXml(`${lettersOf(c)}${r + 1}`, value)).join('')}</row>`).join('');
}

/** What goes in a workbook besides its sheets. */
export interface WorkbookParts {
  /** Each sheet's `<sheetData>` content, by name. */
  readonly sheets: ReadonlyArray<readonly [name: string, rows: string]>;
  /** The shared strings' `<si>` elements. */
  readonly strings?: string;
  /** The style sheet's content (`<numFmts>`, `<cellXfs>`). */
  readonly styles?: string;
  /** The workbook's `<workbookPr>` attributes. */
  readonly properties?: string;
}

/** A workbook of XML written by hand. */
export function workbookOf({ sheets, strings = '', styles = '', properties = '' }: WorkbookParts): Uint8Array {
  const relation = (id: string, type: string, target: string): string => `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`;
  const relations = (content: string): Uint8Array => strToU8(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${content}</Relationships>`);
  const part = (root: string, content: string): Uint8Array => strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<${root} xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${content}</${root}>`);
  const type = (name: string, kind: string): string => `<Override PartName="/xl/${name}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.${kind}+xml"/>`;
  return zipSync({
    '[Content_Types].xml': strToU8([
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
      type('workbook.xml', 'sheet.main'), type('sharedStrings.xml', 'sharedStrings'), type('styles.xml', 'styles'), ...sheets.map((_, i) => type(`worksheets/sheet${i + 1}.xml`, 'worksheet')), '</Types>',
    ].join('')),
    '_rels/.rels': relations(relation('rId1', 'officeDocument', 'xl/workbook.xml')),
    'xl/workbook.xml': part('workbook', `<workbookPr ${properties}/><sheets>${sheets.map(([name], i) => `<sheet name="${escaped(name)}" sheetId="${i + 1}" r:id="rId${i + 1}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/>`).join('')}</sheets>`),
    'xl/_rels/workbook.xml.rels': relations([...sheets.map((_, i) => relation(`rId${i + 1}`, 'worksheet', `worksheets/sheet${i + 1}.xml`)), relation('strings', 'sharedStrings', '/xl/sharedStrings.xml'), relation('styles', 'styles', 'styles.xml')].join('')),
    'xl/sharedStrings.xml': part('sst', strings),
    'xl/styles.xml': part('styleSheet', styles),
    ...Object.fromEntries(sheets.map(([, rows], i) => [`xl/worksheets/sheet${i + 1}.xml`, part('worksheet', `<sheetData>${rows}</sheetData>`)])),
  });
}

/** A workbook with one sheet per entry, each a header row then its rows. */
export function workbookFile(sheets: Readonly<Record<string, ReadonlyArray<readonly CellValue[]>>>): Uint8Array {
  return workbookOf({ sheets: Object.entries(sheets).map(([name, rows]) => [name, rowsXml(rows)] as const) });
}

const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

/** A Word document of these paragraphs. */
export function wordFile(paragraphs: readonly string[]): Uint8Array {
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument';
  const body = paragraphs.map((text) => `<w:p><w:r><w:t>${escaped(text)}</w:t></w:r></w:p>`).join('');
  return zipSync({
    '[Content_Types].xml': strToU8('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
    '_rels/.rels': strToU8(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="${rel}" Target="word/document.xml"/></Relationships>`),
    'word/document.xml': strToU8(`<w:document xmlns:w="${WORD}"><w:body>${body}</w:body></w:document>`),
  });
}

/** Pdf text with its special characters escaped. */
function pdfText(text: string): string {
  return text.replace(/[\\()]/g, (c) => `\\${c}`);
}

/** A pdf with one page per entry, each showing its lines in Helvetica (every object and offset made here). */
export function pdfFile(pages: ReadonlyArray<readonly string[]>, title?: string): Uint8Array {
  const [catalog, tree, font, info, first] = [1, 2, 3, 4, 5];
  const objects = [
    `<< /Type /Catalog /Pages ${tree} 0 R >>`,
    `<< /Type /Pages /Kids [${pages.map((_, i) => `${first + i * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Title (${pdfText(title ?? '')}) >>`,
    ...pages.flatMap((lines, i) => {
      const stream = ['BT', '/F1 18 Tf', '72 720 Td', '22 TL', ...lines.map((line, n) => `${n === 0 ? '' : 'T* '}(${pdfText(line)}) Tj`), 'ET'].join('\n');
      return [
        `<< /Type /Page /Parent ${tree} 0 R /MediaBox [0 0 612 792] /Contents ${first + i * 2 + 1} 0 R /Resources << /Font << /F1 ${font} 0 R >> >> >>`,
        `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
      ];
    }),
  ];
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((object, i) => {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, '0')} 00000 n \n`).join('')}`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R /Info ${info} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return strToU8(body, true);
}
