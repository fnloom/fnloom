/**
 * What a Word file says that a parser's tree leaves out: its look (page, header and footer, accent, fonts, numbered
 * headings, the logo in its header), its tables' column widths and header rows, the names of its merge fields, and how
 * many tracked changes, diagrams and embedded objects it holds. Read from its parts (`styles.xml`, `theme1.xml`,
 * `numbering.xml`, the section properties, the header and footer parts), never drawn.
 */
import type { Document, Element } from 'domhandler';
import { textContent } from 'domutils';
import type { Unzipped } from 'fflate';
import { hexColor, type LogoCorner } from '../../shared/deck-look.ts';
import { readMergeField } from '../merge-fields.ts';
import type { Source } from '../../shared/sources.ts';
import { readReferences, readWordSources, type FieldLink } from './docx-refs.ts';
import { readXml, type Budget } from './limits.ts';
import { at, find, fontHints, isOn, kids, mainPart, nearBlack, num, pageSetup, pickedAccent, readTheme, relations, walk, type Relation, type Theme } from './ooxml.ts';
import type { LookHints, PageSetup, RunningLine } from './tree.ts';

/** A table's shape. */
export interface TableShape {
  readonly rows: number;
  readonly columns: number;
  /** Each column's part of the width. */
  readonly widths?: readonly number[];
  /** How many of its first rows are headers. */
  readonly header: number;
}

/** A file's merge fields by name, each with how it writes its value every time it stands in the text, in order. */
export type MergeFields = ReadonlyMap<string, ReadonlyArray<string | undefined>>;

/** What a look reader gives beside the look. */
export interface LookFacts {
  readonly look: LookHints;
  /** The logo's part in the zip, and its corner. */
  readonly logo?: { readonly path: string; readonly corner: LogoCorner; /** Its alt text, when that is a slot. */ readonly slot?: string };
  /** SmartArt diagrams, and objects of other programs. */
  readonly diagrams: number;
  readonly objects: number;
}

export interface DocxFacts extends LookFacts {
  /** In the order they start in the file (a table in a cell after the one around it). */
  readonly tables: readonly TableShape[];
  readonly mergeFields: MergeFields;
  /** The words each comment is on, by its id. */
  readonly commented: ReadonlyMap<string, string>;
  readonly trackedChanges: number;
  readonly equations: readonly string[];
  readonly fields: ReadonlyMap<string, readonly FieldLink[]>;
  /** What the text cites. */
  readonly sources: readonly Source[];
}

/** Twips in a point. */
const TWIPS = 20;

/** Read what a Word file says about itself. */
export function readDocxLook(parts: Unzipped, budget: Budget): DocxFacts {
  const main = mainPart(parts, 'word/document.xml', budget);
  const rels = relations(parts, main, budget);
  const linked = (type: string) => { const path = rels.find((rel) => rel.type === type)?.path; return path === undefined ? undefined : readXml(parts, path, budget); };
  const styles = new Styles(linked('styles'), readTheme(linked('theme')));
  const doc = readXml(parts, main, budget);
  const body = readBody(doc);
  const running = readRunning(parts, body.sections, rels, budget);
  const first = body.sections[0];
  const accent = styles.accent();
  const text = styles.colour('Normal');
  const size = styles.size();
  const page = first === undefined ? undefined : sectionPage(first);
  return {
    look: {
      ...(accent === undefined ? {} : { accent }), ...(text === undefined || nearBlack(text) ? {} : { text }),
      ...fontHints(styles.font('Normal'), styles.font('Heading1')), ...(size === undefined ? {} : { size }),
      ...(styles.justified() ? { justify: true } : {}), ...(page === undefined ? {} : { page }), ...running.look,
      ...(isOn(at(first, 'w:titlePg')) ? { differentFirstPage: true } : {}),
      ...(styles.numbered() || numbersHeadings(linked('numbering')) ? { numbered: true } : {}), ...(body.toc ? { toc: true } : {}),
    },
    ...(running.logo === undefined ? {} : { logo: running.logo }),
    tables: body.tables, mergeFields: mergeFieldsIn(doc), commented: body.commented, trackedChanges: body.changes, diagrams: body.diagrams, objects: body.objects,
    ...readReferences(doc), sources: readWordSources(parts, budget),
  };
}

/** The document's styles, each with what it is based on, over the document's defaults and theme. */
class Styles {
  readonly #byId = new Map<string, Element>();
  readonly #defaults: Element | undefined;
  readonly #root: Element | undefined;
  readonly #theme: Theme;

  constructor(doc: Document | undefined, theme: Theme) {
    const root = at(doc, 'w:styles');
    this.#theme = theme;
    this.#root = root;
    this.#defaults = at(root, 'w:docDefaults/w:rPrDefault/w:rPr');
    const styles = kids(root, 'w:style');
    for (const style of styles) { this.#byId.set(style.attribs['w:styleId'] ?? '', style); }
    // their ids are translated (`berschrift1`), their names are not
    const heading = styles.find((style) => at(style, 'w:name')?.attribs['w:val']?.toLowerCase() === 'heading 1');
    const normal = styles.find((style) => style.attribs['w:type'] === 'paragraph' && style.attribs['w:default'] === '1');
    if (heading !== undefined) { this.#byId.set('Heading1', heading); }
    if (normal !== undefined) { this.#byId.set('Normal', normal); }
  }

  /** A style, then the ones it is based on. */
  #chain(name: string): Element[] {
    const found: Element[] = [];
    for (let style = this.#byId.get(name); style !== undefined && !found.includes(style); style = this.#byId.get(at(style, 'w:basedOn')?.attribs['w:val'] ?? '')) { found.push(style); }
    return found;
  }

  /** The run properties that apply to a style, nearest first. */
  #runs(name: string): Element[] {
    return [...this.#chain(name).map((style) => at(style, 'w:rPr')), this.#defaults].filter((one) => one !== undefined);
  }

  font(name: string): string | undefined {
    for (const run of this.#runs(name)) {
      const fonts = at(run, 'w:rFonts');
      const themed = fonts?.attribs['w:asciiTheme'];
      const font = themed === undefined ? fonts?.attribs['w:ascii'] : themed.startsWith('major') ? this.#theme.major : this.#theme.minor;
      if (font !== undefined && font !== '') { return font; }
    }
    return undefined;
  }

  colour(name: string): string | undefined {
    return this.#runs(name).map((run) => hexColor(`#${at(run, 'w:color')?.attribs['w:val'] ?? ''}`)).find((one) => one !== undefined);
  }

  /** The text's size in points (Word keeps half points). */
  size(): number | undefined {
    const half = this.#runs('Normal').map((run) => num(at(run, 'w:sz'), 'w:val')).find((one) => one !== undefined);
    return half === undefined ? undefined : half / 2;
  }

  /** Whether the text's style sets both its edges straight. */
  justified(): boolean {
    const said = [...this.#chain('Normal').map((style) => at(style, 'w:pPr/w:jc')), at(this.#root, 'w:docDefaults/w:pPrDefault/w:pPr/w:jc')].find((one) => one !== undefined);
    return said?.attribs['w:val'] === 'both' || said?.attribs['w:val'] === 'distribute';
  }

  accent(): string | undefined {
    return pickedAccent(this.colour('Heading1')) ?? pickedAccent(this.#theme.colours.get('accent1'));
  }

  /** Whether the top heading's style numbers it. */
  numbered(): boolean {
    const id = this.#chain('Heading1').map((style) => at(style, 'w:pPr/w:numPr/w:numId')?.attribs['w:val']).find((one) => one !== undefined);
    return id !== undefined && id !== '0';
  }
}

/** Whether a numbering is tied to the heading styles. */
function numbersHeadings(doc: Document | undefined): boolean {
  for (const one of walk(doc)) {
    if (one.name === 'w:pStyle' && /^heading\s?1$/i.test(one.attribs['w:val'] ?? '')) { return true; }
  }
  return false;
}

interface BodyFacts {
  readonly sections: Element[];
  readonly tables: TableShape[];
  readonly commented: Map<string, string>;
  changes: number;
  diagrams: number;
  objects: number;
  toc: boolean;
}

/** The merge fields of a part, in order. */
function mergeFieldsIn(doc: Document | Element | undefined): Map<string, Array<string | undefined>> {
  const found = new Map<string, Array<string | undefined>>();
  const field = (instruction: string) => {
    const merge = readMergeField(instruction);
    if (merge !== undefined) { found.set(merge.name, [...found.get(merge.name) ?? [], merge.format]); }
  };
  let instruction = '';
  for (const one of walk(doc)) {
    if (one.name === 'w:fldSimple') { field(one.attribs['w:instr'] ?? ''); }
    if (one.name === 'w:instrText') { instruction += textContent(one); }
    if (one.name === 'w:fldChar') { if (one.attribs['w:fldCharType'] !== 'begin') { field(instruction); } instruction = ''; }
  }
  return found;
}

/** What one walk over the body finds. */
function readBody(doc: Document | undefined): BodyFacts {
  const found: BodyFacts = { sections: [], tables: [], commented: new Map(), changes: 0, diagrams: 0, objects: 0, toc: false };
  const field = (instruction: string) => {
    if (/^\s*TOC\b/i.test(instruction)) { found.toc = true; }
  };
  /** The instruction being read: Word may split one over several runs. */
  let instruction = '';
  /** The comments whose words are being read. */
  const open = new Set<string>();
  for (const one of walk(doc)) {
    switch (one.name) {
      case 'w:sectPr': found.sections.push(one); break;
      case 'w:tbl': found.tables.push(tableShape(one)); break;
      case 'w:ins': case 'w:del': case 'w:moveFrom': case 'w:moveTo':
        // among run properties it marks a paragraph's end; the words changed are counted on their own
        if (kids(one).length > 0) { found.changes += 1; }
        break;
      case 'w:fldSimple': field(one.attribs['w:instr'] ?? ''); break;
      case 'w:instrText': instruction += textContent(one); break;
      case 'w:fldChar':
        if (one.attribs['w:fldCharType'] !== 'begin') { field(instruction); }
        instruction = '';
        break;
      case 'a:graphicData': if ((one.attribs['uri'] ?? '').endsWith('/diagram')) { found.diagrams += 1; } break;
      case 'w:commentRangeStart': open.add(one.attribs['w:id'] ?? ''); break;
      case 'w:commentRangeEnd': open.delete(one.attribs['w:id'] ?? ''); break;
      case 'w:t': for (const id of open) { found.commented.set(id, `${found.commented.get(id) ?? ''}${textContent(one)}`); } break;
      case 'w:object': found.objects += 1; break;
      default: break;
    }
  }
  return found;
}

/** A table's columns, their widths and its header rows. */
function tableShape(table: Element): TableShape {
  const grid = kids(at(table, 'w:tblGrid'), 'w:gridCol').map((column) => num(column, 'w:w') ?? 0);
  const total = grid.reduce((sum, width) => sum + width, 0);
  const rows = kids(table, 'w:tr');
  const plain = rows.findIndex((row) => !isOn(at(row, 'w:trPr/w:tblHeader')));
  const marked = plain < 0 ? rows.length : plain;
  // few people mark the header row; a table style that sets the first row apart says the same
  const style = at(table, 'w:tblPr/w:tblStyle')?.attribs['w:val'];
  const look = at(table, 'w:tblPr/w:tblLook');
  const styled = rows.length > 1 && style !== undefined && !/^Table(Grid|Normal)$/i.test(style)
    && (look?.attribs['w:firstRow'] === '1' || (Number.parseInt(look?.attribs['w:val'] ?? '0', 16) & 0x20) !== 0);
  // a program that never worked the widths out writes each as 100 or nothing
  const known = grid.length > 1 && grid.every((width) => width > 100);
  return { rows: rows.length, columns: grid.length, header: marked === 0 && styled ? 1 : marked, ...(known ? { widths: grid.map((width) => width / total) } : {}) };
}

/** A section's page. */
function sectionPage(section: Element): PageSetup | undefined {
  const size = at(section, 'w:pgSz');
  const width = num(size, 'w:w');
  const height = num(size, 'w:h');
  if (width === undefined || height === undefined) { return undefined; }
  const margin = at(section, 'w:pgMar');
  const side = (name: string) => Math.abs(num(margin, `w:${name}`) ?? 1_440) / TWIPS;
  return pageSetup(width / TWIPS, height / TWIPS, {
    ...(margin === undefined ? {} : { margins: { top: side('top'), right: side('right'), bottom: side('bottom'), left: side('left') } }),
    columns: num(at(section, 'w:cols'), 'w:num'),
  });
}

/** The header and footer most pages have (the first section's that has one), and the picture in them. */
function readRunning(parts: Unzipped, sections: readonly Element[], rels: readonly Relation[], budget: Budget): { look: Pick<LookHints, 'header' | 'footer' | 'mergeFields'>; logo?: { path: string; corner: LogoCorner } } {
  const fields: Record<string, string> = {};
  const read = (which: 'header' | 'footer'): { line?: RunningLine | undefined; logo?: { path: string; corner: LogoCorner } } => {
    for (const section of sections) {
      const id = kids(section, `w:${which}Reference`).find((one) => (one.attribs['w:type'] ?? 'default') === 'default')?.attribs['r:id'];
      const path = rels.find((rel) => rel.id === id)?.path;
      const root = path === undefined ? undefined : at(readXml(parts, path, budget), which === 'header' ? 'w:hdr' : 'w:ftr');
      if (path === undefined || root === undefined) { continue; }
      const line = runningLine(root);
      const picture = pictureIn(root);
      const media = picture === undefined ? undefined : relations(parts, path, budget).find((rel) => rel.id === picture.id)?.path;
      if (line === undefined && media === undefined) { continue; }
      for (const [name, formats] of mergeFieldsIn(root)) { fields[name] = formats[0] ?? ''; }
      return { line, ...(media === undefined ? {} : { logo: { path: media, corner: `${which === 'header' ? 'top' : 'bottom'}-${picture?.right === true ? 'right' : 'left'}` } }) };
    }
    return {};
  };
  const header = read('header');
  const footer = read('footer');
  const logo = header.logo ?? footer.logo;
  return {
    look: { ...(header.line === undefined ? {} : { header: header.line }), ...(footer.line === undefined ? {} : { footer: footer.line }), ...(Object.keys(fields).length === 0 ? {} : { mergeFields: fields }) },
    ...(logo === undefined ? {} : { logo }),
  };
}

/** The first picture in a header, by its relationship, and whether it stands on the right. */
function pictureIn(root: Element): { id: string; right: boolean } | undefined {
  for (const paragraph of walk(root)) {
    const id = paragraph.name === 'w:p' ? find(paragraph, 'a:blip')?.attribs['r:embed'] : undefined;
    if (id === undefined) { continue; }
    const align = find(paragraph, 'wp:align');
    return { id, right: (align === undefined ? sideOf(paragraph) : textContent(align).trim()) === 'right' };
  }
  return undefined;
}

type Side = 'left' | 'center' | 'right';

/** The side of the page a paragraph's text is on. */
function sideOf(paragraph: Element): Side {
  const value = at(paragraph, 'w:pPr/w:jc')?.attribs['w:val'];
  return value === 'center' ? 'center' : value === 'right' || value === 'end' ? 'right' : 'left';
}

/** A header's words by their side: from its paragraphs' alignment, the tabs in them, or the cells of the table it is laid out with. */
export function runningLine(root: Element): RunningLine | undefined {
  const sides: Record<Side, string[]> = { left: [], center: [], right: [] };
  const put = (side: Side, text: string) => { const line = text.replace(/\s+/g, ' ').trim(); if (line !== '') { sides[side].push(line); } };
  const paragraph = (one: Element, cell: Side) => {
    const pieces = fieldText(one);
    const own = sideOf(one);
    if (pieces.length === 1) { put(own === 'left' ? cell : own, pieces[0] ?? ''); return; }
    // Word's own header style has a centre stop, then a right one
    const stops = kids(at(one, 'w:pPr/w:tabs'), 'w:tab').map((tab) => tab.attribs['w:val']);
    const order: Side[] = stops.includes('right') && !stops.includes('center') ? ['left', 'right'] : ['left', 'center', 'right'];
    pieces.forEach((piece, i) => { put(order[i] ?? 'right', piece); });
  };
  const blocks = (parent: Element, cell: Side) => {
    for (const one of kids(parent)) {
      if (one.name === 'w:p') { paragraph(one, cell); }
      if (one.name === 'w:sdt') { kids(one, 'w:sdtContent').forEach((content) => { blocks(content, cell); }); }
      if (one.name === 'w:tbl') {
        for (const row of kids(one, 'w:tr')) {
          const cells = kids(row, 'w:tc');
          cells.forEach((inner, i) => { blocks(inner, i === 0 ? 'left' : i === cells.length - 1 ? 'right' : 'center'); });
        }
      }
    }
  };
  blocks(root, 'left');
  const said = (side: Side) => sides[side].join(' · ');
  if (said('left') + said('center') + said('right') === '') { return undefined; }
  return { ...(said('left') === '' ? {} : { left: said('left') }), ...(said('center') === '' ? {} : { center: said('center') }), ...(said('right') === '' ? {} : { right: said('right') }) };
}

/** What a field stands for in a header of ours, for the ones it can hold. */
function token(instruction: string): string | undefined {
  switch (/^\s*(\w*)/.exec(instruction)?.[1]?.toUpperCase() ?? '') {
    case 'PAGE': return '{page}';
    case 'NUMPAGES': case 'SECTIONPAGES': return '{pages}';
    case 'TITLE': return '{title}';
    default: return undefined;
  }
}

/** A field open while its paragraph is read. */
interface OpenField {
  instruction: string;
  /** Its instruction is still being read (its result comes after). */
  reading: boolean;
  /** It became a token, so its saved result is passed over. */
  known: boolean;
}

/** A paragraph's text between its tabs, with page fields as `{page}` and `{pages}`; other fields as they last read. */
function fieldText(paragraph: Element): string[] {
  const pieces = [''];
  const fields: OpenField[] = [];
  const say = (text: string) => { if (!fields.some((open) => open.reading || open.known)) { pieces[pieces.length - 1] = `${pieces.at(-1) ?? ''}${text}`; } };
  /** A field's instruction is whole: say its token, if it has one. */
  const settle = (field: OpenField) => {
    const known = token(field.instruction);
    field.reading = false;
    if (known !== undefined) { say(known); field.known = true; }
  };
  const visit = (node: Element): void => {
    for (const one of kids(node)) {
      const field = fields.at(-1);
      switch (one.name) {
        case 'w:pPr': case 'w:rPr': case 'w:del': case 'w:moveFrom': case 'mc:Fallback': case 'w:drawing': case 'w:pict': break;
        case 'w:t': say(textContent(one)); break;
        case 'w:tab': case 'w:ptab': if (!fields.some((open) => open.reading || open.known)) { pieces.push(''); } break;
        case 'w:br': case 'w:cr': say(' '); break;
        case 'w:instrText': if (field?.reading === true) { field.instruction += textContent(one); } break;
        case 'w:fldSimple': {
          const known = token(one.attribs['w:instr'] ?? '');
          if (known === undefined) { visit(one); } else { say(known); }
          break;
        }
        case 'w:fldChar':
          if (one.attribs['w:fldCharType'] === 'begin') { fields.push({ instruction: '', reading: true, known: false }); break; }
          if (field?.reading === true) { settle(field); }
          if (one.attribs['w:fldCharType'] === 'end') { fields.pop(); }
          break;
        default: visit(one);
      }
    }
  };
  visit(paragraph);
  return pieces;
}
