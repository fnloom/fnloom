/**
 * What IronCalc's XLSX writer doesn't write, added to its file afterwards, and read back from a file on import: merged
 * cells, data validation (dropdowns and input rules), notes (cell comments, with the VML drawing Excel shows them
 * with), charts, the filter buttons of a table, sheet protection with its editable cells unlocked, the tab's colour, and cell
 * indents. Each part goes where the worksheet schema puts it (its elements have a fixed order), so Excel, LibreOffice
 * and Google Sheets open the file without repairing it. The file is a zip (fflate); the parts are XML, read with
 * htmlparser2 in XML mode and written as text.
 */
import { strFromU8, strToU8, unzipSync, zipSync, type Unzipped } from 'fflate';
import { getElementsByTagName, textContent } from 'domutils';
import type { Element } from 'domhandler';
import { parseDocument } from 'htmlparser2';
import { a1, areaText, parseCell, parseRange, type Area, type CellInput } from '../../shared/sheet.ts';
import { dateSerial, serialDate } from '../../shared/sheet-look.ts';
import type { SheetValidation } from '../../shared/sheet-style.ts';
import { drawingXml, type ChartPartXml } from './xlsx-charts.ts';

/** The order of a worksheet's elements (CT_Worksheet). */
const ORDER = [
  'sheetPr', 'dimension', 'sheetViews', 'sheetFormatPr', 'cols', 'sheetData', 'sheetCalcPr', 'sheetProtection', 'protectedRanges', 'scenarios', 'autoFilter',
  'sortState', 'dataConsolidate', 'customSheetViews', 'mergeCells', 'phoneticPr', 'conditionalFormatting', 'dataValidations', 'hyperlinks', 'printOptions',
  'pageMargins', 'pageSetup', 'headerFooter', 'rowBreaks', 'colBreaks', 'customProperties', 'cellWatches', 'ignoredErrors', 'smartTags', 'drawing',
  'legacyDrawing', 'legacyDrawingHF', 'picture', 'oleObjects', 'controls', 'webPublishItems', 'tableParts', 'extLst',
] as const;
type Part = (typeof ORDER)[number];

const REL_COMMENTS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments';
const REL_VML = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/vmlDrawing';
const REL_DRAWING = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing';
const REL_CHART = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart';
const REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';

/** IronCalc writes a column's width as its pixels over this; Excel shows a width as that many digits (7 pixels each). */
const IRON_COLUMN = 9;
const EXCEL_COLUMN = 7;
/** IronCalc writes a row's height as its pixels times this; Excel's heights are points (three quarters of a pixel). */
const IRON_ROW = 0.64;
const EXCEL_ROW = 0.75;

/** A width or height as a file holds it. */
function measure(value: number): string {
  return String(Math.round(value * 10_000) / 10_000);
}

/** The styles part as Excel reads it: named fonts used (not the theme's instead of them), and dashed borders' name. */
export function tidyStyles(styles: string): string {
  const plain = /<font>[\s\S]*?<name val="([^"]*)"/.exec(styles)?.[1];
  return styles
    // a font with a scheme is the theme's font whatever its name: only the workbook's own font has one
    .replace(/<font>[\s\S]*?<\/font>/g, (font) => (/<name val="([^"]*)"/.exec(font)?.[1] === plain ? font : font.replace(/<scheme\b[^>]*\/>/, '')))
    .replace(/ style="mediumdashed"/g, ' style="mediumDashed"');
}

/** A worksheet part with its sizes in Excel's units, and icon sets that give the lowest value its icon. */
export function tidySheet(doc: string, plainWidth: number): string {
  const sized = doc
    .replace(/(<col\b[^>]*?\swidth=")([\d.]+)"/g, (_whole, head: string, width: string) => `${head}${measure((Number(width) * IRON_COLUMN) / EXCEL_COLUMN)}"`)
    .replace(/(<row\b[^>]*?\sht=")([\d.]+)"/g, (_whole, head: string, height: string) => `${head}${measure((Number(height) / IRON_ROW) * EXCEL_ROW)}"`)
    // "greater than" on each threshold leaves the lowest value without an icon: Excel's default is "at least"
    .replace(/<iconSet\b[\s\S]*?<\/iconSet>/g, (set) => set.replace(/ gte="0"/g, ''));
  return placePart(sized, 'sheetFormatPr', `<sheetFormatPr defaultColWidth="${measure(plainWidth / EXCEL_COLUMN)}" defaultRowHeight="15"/>`);
}

/** What one sheet adds to the file. */
export interface SheetExtras {
  readonly merges?: readonly string[];
  readonly validations?: ReadonlyArray<{ readonly range: string; readonly validation: SheetValidation }>;
  readonly notes?: ReadonlyArray<{ readonly cell: string; readonly text: string }>;
  /** The range with filter buttons. */
  readonly filter?: string;
  /** Protected, with these areas unlocked. */
  readonly protect?: { readonly editable: readonly Area[] };
  readonly tab?: string;
  /** Indents by cell. */
  readonly indent?: ReadonlyMap<string, number>;
  /** The Excel names of the sheet's icon sets, in the order its rules are in the file (IronCalc writes every set as arrows). */
  readonly iconSets?: readonly string[];
  /** The sheet's charts, as Excel's own. */
  readonly charts?: readonly ChartPartXml[];
}

/** Text safe in XML. */
function xml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** #rrggbb as Excel's ARGB. */
function argb(colour: string): string {
  const hex = colour.slice(1);
  return `FF${(hex.length === 3 ? hex.split('').map((char) => char + char).join('') : hex).toUpperCase()}`;
}

/** The end of the last element named `tag` at the worksheet's top level, or -1. */
function endOf(doc: string, tag: string): number {
  const close = doc.lastIndexOf(`</${tag}>`);
  if (close >= 0) { return close + tag.length + 3; }
  const self = [...doc.matchAll(new RegExp(`<${tag}(?=[\\s/>])[^>]*/>`, 'g'))].pop();
  return self === undefined ? -1 : self.index + self[0].length;
}

/** The worksheet with `part` put in its place (an element of that name already there is replaced). */
export function placePart(doc: string, part: Part, element: string): string {
  let text = doc.replace(new RegExp(`<${part}(?=[\\s/>])[^>]*/>|<${part}(?=[\\s>])[^>]*>[\\s\\S]*?</${part}>`, 'g'), '');
  const index = ORDER.indexOf(part);
  for (let at = index - 1; at >= 0; at -= 1) {
    const end = endOf(text, ORDER[at] ?? '');
    if (end >= 0) { return text.slice(0, end) + element + text.slice(end); }
  }
  const open = /<worksheet[^>]*>/.exec(text);
  const start = open === null ? 0 : (open.index + open[0].length);
  text = text.slice(0, start) + element + text.slice(start);
  return text;
}

/** A sheet's part files, by its place in the workbook: its own path and its rels path. */
function sheetPaths(files: Unzipped): string[] {
  const book = strFromU8(files['xl/workbook.xml'] ?? new Uint8Array());
  const rels = strFromU8(files['xl/_rels/workbook.xml.rels'] ?? new Uint8Array());
  const targets = new Map<string, string>();
  for (const rel of getElementsByTagName('Relationship', parseDocument(rels, { xmlMode: true }).children, true)) {
    const target = rel.attribs['Target'] ?? '';
    targets.set(rel.attribs['Id'] ?? '', target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`);
  }
  return getElementsByTagName('sheet', parseDocument(book, { xmlMode: true }).children, true).map((sheet) => targets.get(sheet.attribs['r:id'] ?? '') ?? '');
}

/** The rels file of a part (`xl/worksheets/sheet1.xml` → `xl/worksheets/_rels/sheet1.xml.rels`). */
function relsPath(path: string): string {
  const slash = path.lastIndexOf('/');
  return `${path.slice(0, slash)}/_rels/${path.slice(slash + 1)}.rels`;
}

/** A data validation as its XML. */
function validationXml(range: string, validation: SheetValidation): string | undefined {
  const message = validation.message === undefined ? '' : ` errorTitle="Not allowed" error="${xml(validation.message)}" promptTitle="Enter" prompt="${xml(validation.message)}"`;
  const head = (type: string, operator: string | undefined) => `<dataValidation type="${type}"${operator === undefined ? '' : ` operator="${operator}"`} allowBlank="1" showInputMessage="${validation.message === undefined ? '0' : '1'}" showErrorMessage="1"${message} sqref="${range}">`;
  if (validation.list !== undefined) {
    const formula = Array.isArray(validation.list) ? `"${validation.list.map((item) => item.replace(/"/g, '""')).join(',')}"` : absolute(validation.list.replace(/^=/, ''));
    if (Array.isArray(validation.list) && formula.length > 257) { return undefined; }
    return `${head('list', undefined)}<formula1>${xml(formula)}</formula1></dataValidation>`;
  }
  const limits = (low: number | undefined, high: number | undefined): { operator: string; formulas: string } | undefined => {
    if (low !== undefined && high !== undefined) { return { operator: 'between', formulas: `<formula1>${String(low)}</formula1><formula2>${String(high)}</formula2>` }; }
    if (low !== undefined) { return { operator: 'greaterThanOrEqual', formulas: `<formula1>${String(low)}</formula1>` }; }
    if (high !== undefined) { return { operator: 'lessThanOrEqual', formulas: `<formula1>${String(high)}</formula1>` }; }
    return undefined;
  };
  if (validation.number !== undefined) {
    const type = validation.number.whole === true ? 'whole' : 'decimal';
    const bounds = limits(validation.number.min, validation.number.max) ?? { operator: 'between', formulas: '<formula1>-1E+307</formula1><formula2>1E+307</formula2>' };
    return `${head(type, bounds.operator)}${bounds.formulas}</dataValidation>`;
  }
  if (validation.date !== undefined) {
    const after = validation.date.after === undefined ? undefined : dateSerial(validation.date.after);
    const before = validation.date.before === undefined ? undefined : dateSerial(validation.date.before);
    const bounds = limits(after, before) ?? { operator: 'between', formulas: '<formula1>1</formula1><formula2>2958465</formula2>' };
    return `${head('date', bounds.operator)}${bounds.formulas}</dataValidation>`;
  }
  return undefined;
}

/** A range reference with `$` on each part (`Lists!A1:A5` → `Lists!$A$1:$A$5`). */
function absolute(ref: string): string {
  const bang = ref.lastIndexOf('!');
  const sheet = bang < 0 ? '' : ref.slice(0, bang + 1);
  const rest = bang < 0 ? ref : ref.slice(bang + 1);
  return sheet + rest.split(':').map((part) => part.replace(/^\$?([A-Za-z]*)\$?(\d*)$/, (_, col: string, row: string) => `${col === '' ? '' : `$${col.toUpperCase()}`}${row === '' ? '' : `$${row}`}`)).join(':');
}

/** The comments part of a sheet. */
function commentsXml(notes: ReadonlyArray<{ cell: string; text: string }>): string {
  const list = notes.map((note) => `<comment ref="${note.cell}" authorId="0"><text><r><t xml:space="preserve">${xml(note.text)}</t></r></text></comment>`).join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<comments xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><authors><author>Note</author></authors><commentList>${list}</commentList></comments>`;
}

/** The VML drawing Excel draws a sheet's notes with (one hidden note box per cell). */
function vmlXml(notes: ReadonlyArray<{ cell: string; text: string }>): string {
  const shapes = notes.map((note, index) => {
    const cell = parseCell(note.cell) ?? { row: 1, col: 1 };
    return `<v:shape id="_x0000_s${String(1025 + index)}" type="#_x0000_t202" style="position:absolute;margin-left:80pt;margin-top:2pt;width:144pt;height:72pt;z-index:${String(index + 1)};visibility:hidden" fillcolor="#ffffe1" o:insetmode="auto"><v:fill color2="#ffffe1"/><v:shadow on="t" color="black" obscured="t"/><v:path o:connecttype="none"/><v:textbox style="mso-direction-alt:auto"><div style="text-align:left"></div></v:textbox><x:ClientData ObjectType="Note"><x:MoveWithCells/><x:SizeWithCells/><x:Anchor>${String(cell.col)}, 15, ${String(cell.row - 1)}, 2, ${String(cell.col + 2)}, 15, ${String(cell.row + 3)}, 16</x:Anchor><x:AutoFill>False</x:AutoFill><x:Row>${String(cell.row - 1)}</x:Row><x:Column>${String(cell.col - 1)}</x:Column></x:ClientData></v:shape>`;
  }).join('');
  return `<xml xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel"><o:shapelayout v:ext="edit"><o:idmap v:ext="edit" data="1"/></o:shapelayout><v:shapetype id="_x0000_t202" coordsize="21600,21600" o:spt="202" path="m,l,21600r21600,l21600,xe"><v:stroke joinstyle="miter"/><v:path gradientshapeok="t" o:connecttype="rect"/></v:shapetype>${shapes}</xml>`;
}

/** A rels file with one more relationship; its id. */
function addRel(rels: string | undefined, type: string, target: string): { text: string; id: string } {
  const text = rels ?? `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="${REL_NS}"></Relationships>`;
  const used = new Set([...text.matchAll(/Id="([^"]+)"/g)].map((match) => match[1] ?? ''));
  let n = 1;
  while (used.has(`rIdX${String(n)}`)) { n += 1; }
  const id = `rIdX${String(n)}`;
  return { text: text.replace('</Relationships>', `<Relationship Id="${id}" Type="${type}" Target="${target}"/></Relationships>`), id };
}

/** The content types with a default for an extension and overrides for parts. */
function addTypes(types: string, defaults: ReadonlyArray<[string, string]>, overrides: ReadonlyArray<[string, string]>): string {
  let text = types;
  for (const [extension, type] of defaults) {
    if (!new RegExp(`Extension="${extension}"`, 'i').test(text)) { text = text.replace(/<Types[^>]*>/, (open) => `${open}<Default Extension="${extension}" ContentType="${type}"/>`); }
  }
  for (const [part, type] of overrides) {
    if (!text.includes(`PartName="${part}"`)) { text = text.replace('</Types>', `<Override PartName="${part}" ContentType="${type}"/></Types>`); }
  }
  return text;
}

/** A cell style (xf) with an indent or unlocked laid over it. */
function patchXf(xf: string, patch: { indent?: number | undefined; unlocked?: boolean | undefined }): string {
  let open = /^<xf\b[^>]*?(\/?)>/.exec(xf)?.[0] ?? '<xf>';
  const selfClosing = open.endsWith('/>');
  let inner = selfClosing ? '' : xf.slice(open.length, xf.lastIndexOf('</xf>'));
  open = open.replace(/\/>$/, '>');
  const attr = (name: string, value: string) => { open = new RegExp(`\\s${name}="`).test(open) ? open.replace(new RegExp(`(\\s${name}=")[^"]*"`), `$1${value}"`) : open.replace(/>$/, ` ${name}="${value}">`); };
  if (patch.indent !== undefined && patch.indent > 0) {
    attr('applyAlignment', '1');
    const alignment = /<alignment\b[^>]*\/>|<alignment\b[^>]*>[\s\S]*?<\/alignment>/.exec(inner)?.[0];
    if (alignment === undefined) { inner = `<alignment horizontal="left" indent="${String(patch.indent)}"/>${inner}`; }
    else {
      let next = /\shorizontal="/.test(alignment) ? alignment.replace(/\shorizontal="(general)"/, ' horizontal="left"') : alignment.replace('<alignment', '<alignment horizontal="left"');
      next = /\sindent="/.test(next) ? next.replace(/(\sindent=")[^"]*"/, `$1${String(patch.indent)}"`) : next.replace('<alignment', `<alignment indent="${String(patch.indent)}"`);
      inner = inner.replace(alignment, next);
    }
  }
  if (patch.unlocked === true) {
    attr('applyProtection', '1');
    inner = `${inner.replace(/<protection\b[^>]*\/>/, '')}<protection locked="0"/>`;
  }
  return `${open}${inner}</xf>`;
}

/** The cell styles (xf) of styles.xml's cellXfs, in order. */
function cellXfs(styles: string): { list: string[]; start: number; end: number } {
  const match = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(styles);
  if (match === null) { return { list: [], start: -1, end: -1 }; }
  const list = [...(match[1] ?? '').matchAll(/<xf\b[^>]*\/>|<xf\b[^>]*>[\s\S]*?<\/xf>/g)].map((each) => each[0]);
  return { list, start: match.index, end: match.index + match[0].length };
}

/** Each cell (by A1) of a sheet's data given a new style index by `restyle`, which gets its old one. */
function restyleCells(sheet: string, cells: ReadonlySet<string>, restyle: (cell: string, style: number) => number): string {
  return sheet.replace(/<c\b([^>]*?)(\/?)>/g, (whole, attrs: string, close: string) => {
    const ref = /\sr="([A-Z]+\d+)"/.exec(attrs)?.[1];
    if (ref === undefined || !cells.has(ref)) { return whole; }
    const style = Number(/\ss="(\d+)"/.exec(attrs)?.[1] ?? '0');
    const next = restyle(ref, style);
    const rest = attrs.replace(/\ss="\d+"/, '');
    return `<c${rest} s="${String(next)}"${close}>`;
  });
}

/** The cells of an area, at most `limit`. */
function cellsIn(area: Area, limit: number): string[] {
  const cells: string[] = [];
  for (let row = area.top; row <= area.bottom && cells.length < limit; row += 1) {
    for (let col = area.left; col <= area.right && cells.length < limit; col += 1) { cells.push(a1({ row, col })); }
  }
  return cells;
}

/** The most cells protection unlocks one by one. */
export const MAX_UNLOCKED_CELLS = 100_000;

/**
 * An XLSX file with each sheet's extras added (sheets in workbook order), and what IronCalc wrote put as Excel reads it.
 * `plainWidth` is how wide a column is, in pixels, when its sheet sets nothing.
 */
export function addExtras(bytes: Uint8Array, sheets: ReadonlyArray<SheetExtras | undefined>, plainWidth: number): Uint8Array {
  const files = unzipSync(bytes);
  const paths = sheetPaths(files);
  let types = strFromU8(files['[Content_Types].xml'] ?? new Uint8Array());
  let styles = tidyStyles(strFromU8(files['xl/styles.xml'] ?? new Uint8Array()));
  const xfs = cellXfs(styles);
  const added: string[] = [];
  const patched = new Map<string, number>();
  let [comments, drawings, charts] = [0, 0, 0];
  const linkIn = (path: string, type: string, target: string) => {
    const file = relsPath(path);
    const made = addRel(files[file] === undefined ? undefined : strFromU8(files[file]), type, target);
    files[file] = strToU8(made.text);
    return made.id;
  };
  sheets.forEach((extras, index) => {
    const path = paths[index];
    if (path === undefined || files[path] === undefined) { return; }
    let doc = tidySheet(strFromU8(files[path]), plainWidth);
    if (extras === undefined) { files[path] = strToU8(doc); return; }
    if (extras.iconSets !== undefined) {
      let at = 0;
      doc = doc.replace(/<iconSet iconSet="[^"]*"/g, (whole) => {
        const name = extras.iconSets?.[at];
        at += 1;
        return name === undefined ? whole : `<iconSet iconSet="${name}"`;
      });
    }
    if (extras.tab !== undefined) {
      const color = `<tabColor rgb="${argb(extras.tab)}"/>`;
      const existing = /<sheetPr\b[^>]*\/>|<sheetPr\b[^>]*>[\s\S]*?<\/sheetPr>/.exec(doc)?.[0];
      const next = existing === undefined ? `<sheetPr>${color}</sheetPr>` : existing.endsWith('/>') ? existing.replace(/\/>$/, `>${color}</sheetPr>`) : existing.replace(/<tabColor\b[^>]*\/>/, '').replace(/^(<sheetPr\b[^>]*>)/, `$1${color}`);
      doc = placePart(doc, 'sheetPr', next);
    }
    // cell styles: indents and unlocked (editable) cells get a copy of their style with that laid over it
    const restyled = new Map<string, { indent?: number; unlocked?: boolean }>();
    for (const [cell, indent] of extras.indent ?? []) { restyled.set(cell, { indent }); }
    for (const area of extras.protect?.editable ?? []) {
      for (const cell of cellsIn(area, MAX_UNLOCKED_CELLS)) { restyled.set(cell, { ...restyled.get(cell), unlocked: true }); }
    }
    if (restyled.size > 0 && xfs.start >= 0) {
      doc = doc.replace(/<sheetData\b[\s\S]*?<\/sheetData>/, (data) => restyleCells(data, new Set(restyled.keys()), (cell, style) => {
        const patch = restyled.get(cell) ?? {};
        const key = `${String(style)}:${String(patch.indent ?? 0)}:${patch.unlocked === true ? 'u' : 'l'}`;
        const known = patched.get(key);
        if (known !== undefined) { return known; }
        const next = xfs.list.length + added.length;
        added.push(patchXf(xfs.list[style] ?? xfs.list[0] ?? '<xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>', patch));
        patched.set(key, next);
        return next;
      }));
    }
    if (extras.protect !== undefined) { doc = placePart(doc, 'sheetProtection', `<sheetProtection sheet="1" objects="1" scenarios="1"${extras.filter === undefined ? '' : ' autoFilter="0"'}/>`); }
    if (extras.filter !== undefined) { doc = placePart(doc, 'autoFilter', `<autoFilter ref="${extras.filter}"/>`); }
    if (extras.merges !== undefined && extras.merges.length > 0) {
      doc = placePart(doc, 'mergeCells', `<mergeCells count="${String(extras.merges.length)}">${extras.merges.map((merge) => `<mergeCell ref="${merge}"/>`).join('')}</mergeCells>`);
    }
    const validations = (extras.validations ?? []).flatMap((each) => validationXml(each.range, each.validation) ?? []);
    if (validations.length > 0) { doc = placePart(doc, 'dataValidations', `<dataValidations count="${String(validations.length)}">${validations.join('')}</dataValidations>`); }
    if (extras.notes !== undefined && extras.notes.length > 0) {
      comments += 1;
      const n = String(comments);
      files[`xl/comments${n}.xml`] = strToU8(commentsXml(extras.notes));
      files[`xl/drawings/vmlDrawing${n}.vml`] = strToU8(vmlXml(extras.notes));
      linkIn(path, REL_COMMENTS, `../comments${n}.xml`);
      doc = placePart(doc, 'legacyDrawing', `<legacyDrawing r:id="${linkIn(path, REL_VML, `../drawings/vmlDrawing${n}.vml`)}"/>`);
      types = addTypes(types, [['vml', 'application/vnd.openxmlformats-officedocument.vmlDrawing']], [[`/xl/comments${n}.xml`, 'application/vnd.openxmlformats-officedocument.spreadsheetml.comments+xml']]);
    }
    if (extras.charts !== undefined && extras.charts.length > 0) {
      drawings += 1;
      const drawing = `xl/drawings/drawing${String(drawings)}.xml`;
      const parts = extras.charts.map((chart) => {
        charts += 1;
        const name = `charts/chart${String(charts)}.xml`;
        files[`xl/${name}`] = strToU8(chart.xml);
        types = addTypes(types, [], [[`/xl/${name}`, 'application/vnd.openxmlformats-officedocument.drawingml.chart+xml']]);
        return linkIn(drawing, REL_CHART, `../${name}`);
      });
      files[drawing] = strToU8(drawingXml(extras.charts, parts));
      types = addTypes(types, [], [[`/${drawing}`, 'application/vnd.openxmlformats-officedocument.drawing+xml']]);
      doc = placePart(doc, 'drawing', `<drawing r:id="${linkIn(path, REL_DRAWING, `../drawings/drawing${String(drawings)}.xml`)}"/>`);
    }
    if (/ r:id="/.test(doc) && !/xmlns:r="/.test(/<worksheet[^>]*>/.exec(doc)?.[0] ?? '')) { doc = doc.replace('<worksheet', '<worksheet xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'); }
    files[path] = strToU8(doc);
  });
  if (added.length > 0) {
    const list = [...xfs.list, ...added];
    const before = styles.slice(0, xfs.start);
    const after = styles.slice(xfs.end);
    styles = `${before}<cellXfs count="${String(list.length)}">${list.join('')}</cellXfs>${after}`;
  }
  if (styles !== '') { files['xl/styles.xml'] = strToU8(styles); }
  files['[Content_Types].xml'] = strToU8(types);
  return zipSync(files, { level: 6 });
}

// ─── Reading them back ───

/** The most columns whose widths are read. */
const MAX_READ_COLUMNS = 200;

/** What one sheet of a file holds beyond what IronCalc reads (it reads widths and heights too, in its own units). */
export interface ReadExtras {
  merges: string[];
  validations: SheetValidation[];
  notes: Record<string, string>;
  filter?: string;
  protect?: { editable: string[] };
  tab?: string;
  gridlines?: false;
  /** Indents by cell. */
  indent: Map<string, number>;
  /** The widths of the columns and the heights of the rows that set one, in pixels, by number. */
  widths: Map<number, number>;
  heights: Map<number, number>;
  /** The values the file keeps for its formulas, by cell; an error is left out. */
  cached: Map<string, CellInput>;
  /** The ranges with a data validation we have none of. */
  lost: string[];
}

/** An element's child elements by name. */
function children(element: Element, name: string): Element[] {
  return getElementsByTagName(name, element.children, false);
}

/** A validation read back from its element for one of its ranges, or undefined when it is a kind we don't keep. */
function readValidation(element: Element, range: string): SheetValidation | undefined {
  const type = element.attribs['type'] ?? '';
  const message = element.attribs['error'] ?? element.attribs['prompt'];
  const formula = (name: string) => {
    const found = children(element, name)[0];
    return found === undefined ? undefined : textContent(found).trim();
  };
  const first = formula('formula1');
  const second = formula('formula2');
  const extra = message === undefined || message === '' ? {} : { message: message.slice(0, 255) };
  if (range === '' || first === undefined) { return undefined; }
  if (type === 'list') {
    if (first.startsWith('"')) { return { range, list: first.slice(1, -1).split(',').map((item) => item.trim()).filter((item) => item !== ''), ...extra }; }
    return { range, list: first.replace(/\$/g, ''), ...extra };
  }
  const operator = element.attribs['operator'] ?? 'between';
  const low = Number(first);
  const high = second === undefined ? undefined : Number(second);
  if (Number.isNaN(low)) { return undefined; }
  const bounds = operator === 'greaterThanOrEqual' || operator === 'greaterThan' ? { min: low } : operator === 'lessThanOrEqual' || operator === 'lessThan' ? { max: low } : operator === 'between' ? { min: low, ...(high === undefined || Number.isNaN(high) ? {} : { max: high }) } : undefined;
  if (bounds === undefined) { return undefined; }
  if (type === 'whole' || type === 'decimal') { return { range, number: { ...bounds, ...(type === 'whole' ? { whole: true } : {}) }, ...extra }; }
  if (type === 'date') {
    const { min, max } = { min: undefined, max: undefined, ...bounds };
    return { range, date: { ...(min === undefined ? {} : { after: serialDate(min) }), ...(max === undefined ? {} : { before: serialDate(max) }) }, ...extra };
  }
  return undefined;
}

/** The value a file keeps for a formula's cell, or undefined when it keeps none or an error. */
function cachedValue(cell: Element): CellInput | undefined {
  const said = children(cell, 'v')[0];
  if (said === undefined) { return undefined; }
  const text = textContent(said);
  switch (cell.attribs['t'] ?? 'n') {
    case 'n': return text.trim() === '' || !Number.isFinite(Number(text)) ? undefined : Number(text);
    case 'b': return text.trim() === '1';
    case 'str': return /^[=']/.test(text) ? `'${text}` : text;
    default: return undefined;
  }
}

/** Areas from cells: runs along rows, stacked when the same run continues below. */
export function areasOf(cells: readonly string[]): string[] {
  const places = cells.flatMap((cell) => { const place = parseCell(cell); return place === undefined ? [] : [place]; }).sort((x, y) => x.row - y.row || x.col - y.col);
  const runs: Area[] = [];
  for (const cell of places) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last.top === cell.row && last.right === cell.col - 1) { runs[runs.length - 1] = { ...last, right: cell.col }; } else { runs.push({ top: cell.row, bottom: cell.row, left: cell.col, right: cell.col }); }
  }
  const areas: Area[] = [];
  for (const run of runs) {
    const index = areas.findIndex((area) => area.left === run.left && area.right === run.right && area.bottom === run.top - 1);
    const found = index < 0 ? undefined : areas[index];
    if (found !== undefined) { areas[index] = { ...found, bottom: run.bottom }; } else { areas.push(run); }
  }
  return areas.map(areaText);
}

/** Each sheet's extras read from a file, in workbook order. */
export function readExtras(bytes: Uint8Array): ReadExtras[] {
  let files: Unzipped;
  try {
    files = unzipSync(bytes);
  } catch {
    return [];
  }
  const styles = strFromU8(files['xl/styles.xml'] ?? new Uint8Array());
  const xfs = cellXfs(styles).list.map((xf) => ({
    unlocked: /<protection\b[^>]*\slocked="(?:0|false)"/.test(xf),
    indent: Number(/<alignment\b[^>]*\sindent="(\d+)"/.exec(xf)?.[1] ?? '0'),
  }));
  return sheetPaths(files).map((path): ReadExtras => {
    const out: ReadExtras = { merges: [], validations: [], notes: {}, indent: new Map(), widths: new Map(), heights: new Map(), cached: new Map(), lost: [] };
    const raw = files[path];
    if (raw === undefined) { return out; }
    const text = strFromU8(raw);
    const doc = parseDocument(text, { xmlMode: true });
    out.merges = getElementsByTagName('mergeCell', doc.children, true).map((cell) => cell.attribs['ref'] ?? '').filter((ref) => parseRange(ref) !== undefined);
    for (const element of getElementsByTagName('dataValidation', doc.children, true)) {
      // one validation of the file may be on several ranges: each gets it
      const read = (element.attribs['sqref'] ?? '').split(/\s+/).flatMap((range) => readValidation(element, range) ?? []);
      if (read.length === 0) { out.lost.push(element.attribs['sqref'] ?? '?'); } else { out.validations.push(...read); }
    }
    const custom = (element: Element, name: string) => element.attribs[name] === '1' || element.attribs[name] === 'true';
    for (const col of getElementsByTagName('col', doc.children, true)) {
      const width = Number(col.attribs['width']);
      if (!custom(col, 'customWidth') || !(width > 0)) { continue; }
      for (let at = Number(col.attribs['min']); at <= Math.min(Number(col.attribs['max']), MAX_READ_COLUMNS); at += 1) { out.widths.set(at, Math.round(width * EXCEL_COLUMN)); }
    }
    for (const row of getElementsByTagName('row', doc.children, true)) {
      const height = Number(row.attribs['ht']);
      if (custom(row, 'customHeight') && height > 0) { out.heights.set(Number(row.attribs['r']), Math.round(height / EXCEL_ROW)); }
    }
    const filter = getElementsByTagName('autoFilter', doc.children, true)[0]?.attribs['ref'];
    if (filter !== undefined && parseRange(filter) !== undefined) { out.filter = filter; }
    const tab = getElementsByTagName('tabColor', doc.children, true)[0]?.attribs['rgb'];
    if (tab !== undefined && /^[0-9A-Fa-f]{8}$/.test(tab)) { out.tab = `#${tab.slice(2).toLowerCase()}`; }
    if (getElementsByTagName('sheetView', doc.children, true).some((view) => view.attribs['showGridLines'] === '0' || view.attribs['showGridLines'] === 'false')) { out.gridlines = false; }
    const protection = getElementsByTagName('sheetProtection', doc.children, true)[0];
    const unlocked: string[] = [];
    for (const cell of getElementsByTagName('c', doc.children, true)) {
      const style = xfs[Number(cell.attribs['s'] ?? '0')];
      const ref = cell.attribs['r'];
      const value = ref === undefined || children(cell, 'f').length === 0 ? undefined : cachedValue(cell);
      if (ref !== undefined && value !== undefined) { out.cached.set(ref, value); }
      if (style === undefined || ref === undefined) { continue; }
      if (style.unlocked) { unlocked.push(ref); }
      if (style.indent > 0) { out.indent.set(ref, style.indent); }
    }
    if (protection !== undefined && (protection.attribs['sheet'] === '1' || protection.attribs['sheet'] === 'true')) { out.protect = { editable: areasOf(unlocked).slice(0, 100) }; }
    // notes: the comments part this sheet's rels names
    const rels = files[relsPath(path)];
    if (rels !== undefined) {
      for (const rel of getElementsByTagName('Relationship', parseDocument(strFromU8(rels), { xmlMode: true }).children, true)) {
        if (rel.attribs['Type'] !== REL_COMMENTS) { continue; }
        const target = rel.attribs['Target'] ?? '';
        const part = target.startsWith('/') ? target.slice(1) : new URL(target, `file:///${path}`).pathname.slice(1);
        const comments = files[part];
        if (comments === undefined) { continue; }
        for (const comment of getElementsByTagName('comment', parseDocument(strFromU8(comments), { xmlMode: true }).children, true)) {
          const ref = comment.attribs['ref'];
          const body = getElementsByTagName('t', comment.children, true).map((each) => textContent(each)).join('').replace(/^\[Threaded comment\][\s\S]*?\nComment:\s*/, '').trim();
          if (ref !== undefined && body !== '') { out.notes[ref] = body.slice(0, 2000); }
        }
      }
    }
    return out;
  });
}

/** The parts of one sheet of a file, by name, for tests: whether each extra part is there. */
export function partsOf(bytes: Uint8Array, sheet = 0): { sheet: string; files: string[]; styles: string } {
  const files = unzipSync(bytes);
  const path = sheetPaths(files)[sheet] ?? '';
  return { sheet: strFromU8(files[path] ?? new Uint8Array()), files: Object.keys(files), styles: strFromU8(files['xl/styles.xml'] ?? new Uint8Array()) };
}

