/**
 * What a slide's own markup says that its text doesn't: which placeholder each paragraph stands in, how deep its bullet
 * is (most take it from their layout or master, so the slide itself says nothing), which layout the slide has, and the
 * picture behind it. An OpenDocument slide says the first by its frames.
 */
import type { Element } from 'domhandler';
import { textContent } from 'domutils';
import type { SlideFacts, LineFacts } from './adapter.ts';
import type { TableLook } from '../../shared/deck-look.ts';
import { at, EMU, find, kids, num, walk } from './ooxml.ts';
import type { Align, SlideKind, SlidePlace } from './tree.ts';

/** What a slide takes from. */
export interface SlideParents {
  readonly layout: Element | undefined;
  readonly master: Element | undefined;
}

/** PowerPoint's placeholder types by the place they are to us; one with none of these is the text's. */
const PLACES: Readonly<Record<string, SlidePlace>> = { title: 'title', ctrTitle: 'title', subTitle: 'subtitle', ftr: 'footer', sldNum: 'number', dt: 'date', hdr: 'footer' };

/** The kinds of layout that say how we lay a slide out; the rest is worked out from where things stand. */
function kindOf(layout: Element | undefined): SlideKind | undefined {
  const type = layout?.attribs['type'];
  const name = at(layout, 'p:cSld')?.attribs['name'] ?? '';
  if (/\bquote\b/i.test(name)) { return 'quote'; }
  if (type === 'title') { return 'title'; }
  if (type === 'secHead' || /\bsection\b/i.test(name)) { return 'section'; }
  if (type === 'twoTxTwoObj') { return 'comparison'; }
  return undefined;
}

/** Text as it is looked up by: whatever space a parser puts in it. */
export function lineKey(text: string): string {
  return text.replace(/\s+/g, '');
}

const holderOf = (shape: Element) => at(shape, 'p:nvSpPr/p:nvPr/p:ph') ?? at(shape, 'p:nvPicPr/p:nvPr/p:ph');

/** The placeholder a shape takes after: the one with its number, else of its type. */
function parentOf(root: Element | undefined, holder: Element): Element | undefined {
  const shapes = kids(at(root, 'p:cSld/p:spTree'), 'p:sp').filter((one) => holderOf(one) !== undefined);
  const { idx, type } = holder.attribs;
  const same = (wanted: string | undefined, had: string | undefined) => (wanted ?? 'obj') === (had ?? 'obj') || (['body', 'obj', undefined].includes(wanted) && ['body', 'obj', undefined].includes(had));
  return (idx === undefined ? undefined : shapes.find((one) => holderOf(one)?.attribs['idx'] === idx)) ?? shapes.find((one) => same(type, holderOf(one)?.attribs['type']));
}

/** What marks a paragraph with these properties, or undefined when they don't say. */
function markOf(properties: Element | undefined): { list?: 'bullet' | 'number'; start?: number } | undefined {
  for (const one of kids(properties)) {
    if (one.name === 'a:buNone') { return {}; }
    if (one.name === 'a:buAutoNum') { const start = num(one, 'startAt'); return { list: 'number', ...(start === undefined ? {} : { start }) }; }
    if (one.name === 'a:buChar' || one.name === 'a:buBlip') { return { list: 'bullet' }; }
  }
  return undefined;
}

/** The lines of a slide by their words, in order. */
class Lines {
  readonly #lines = new Map<string, LineFacts[]>();

  add(text: string, facts: LineFacts): void {
    const key = lineKey(text);
    if (key === '') { return; }
    const same = this.#lines.get(key);
    if (same === undefined) { this.#lines.set(key, [facts]); } else { same.push(facts); }
  }

  all(): ReadonlyMap<string, readonly LineFacts[]> {
    return this.#lines;
  }
}

/** Where a picture stands that has no place of its own: its placeholder's. */
function placedBy(picture: Element, layout: Element | undefined, master: Element | undefined): NonNullable<SlideFacts['pictures']>[number] | undefined {
  const holder = holderOf(picture);
  if (holder === undefined || at(picture, 'p:spPr/a:xfrm') !== undefined) { return undefined; }
  const frame = at(parentOf(layout, holder), 'p:spPr/a:xfrm') ?? at(parentOf(master, holder), 'p:spPr/a:xfrm');
  const [x, y, width, height] = [num(at(frame, 'a:off'), 'x'), num(at(frame, 'a:off'), 'y'), num(at(frame, 'a:ext'), 'cx'), num(at(frame, 'a:ext'), 'cy')];
  return x === undefined || y === undefined || width === undefined || height === undefined ? undefined : { x: x / EMU, y: y / EMU, width: width / EMU, height: height / EMU };
}

/** PowerPoint's two plain table styles by their ids; nearly every other colours its header. */
const TABLE_STYLES: Readonly<Record<string, TableLook>> = { '{5940675A-B579-460E-94D1-54222C63F5DA}': 'grid', '{2D5ABB26-0587-4C30-8999-92F81FD0307C}': 'minimal' };
const ALIGNS: Readonly<Record<string, Align>> = { l: 'left', ctr: 'center', r: 'right', just: 'justify' };

function tableFacts(table: Element): NonNullable<SlideFacts['tables']>[number] {
  const properties = at(table, 'a:tblPr');
  const style = textContent(at(properties, 'a:tableStyleId') ?? []).trim().toUpperCase();
  const on = (name: string) => ['1', 'true'].includes(properties?.attribs[name] ?? '');
  const look = TABLE_STYLES[style] ?? (style === '' ? undefined : on('firstRow') ? 'accent-header' as const : on('bandRow') ? 'striped' as const : undefined);
  return {
    aligns: kids(table, 'a:tr').map((row) => kids(row, 'a:tc').map((cell) => ALIGNS[at(cell, 'a:txBody/a:p/a:pPr')?.attribs['algn'] ?? ''])),
    ...(look === undefined ? {} : { look }),
  };
}

/** Read a PowerPoint slide's facts. */
export function slideFacts(slide: Element | undefined, { layout, master }: SlideParents): SlideFacts {
  const lines = new Lines();
  const pictures: Array<NonNullable<SlideFacts['pictures']>[number]> = [];
  const tables: Array<NonNullable<SlideFacts['tables']>[number]> = [];
  for (const shape of walk(at(slide, 'p:cSld/p:spTree'))) {
    if (shape.name === 'p:pic') { const box = placedBy(shape, layout, master); if (box !== undefined) { pictures.push(box); } }
    if (shape.name === 'a:tbl') { tables.push(tableFacts(shape)); }
    if (shape.name !== 'p:sp') { continue; }
    const holder = holderOf(shape);
    const type = holder?.attribs['type'];
    const place = holder === undefined ? undefined : PLACES[type ?? ''] ?? 'body';
    const above = holder === undefined ? [] : [parentOf(layout, holder), parentOf(master, holder)];
    const named = at(master, `p:txStyles/${place === 'title' ? 'p:titleStyle' : 'p:bodyStyle'}`);
    const lists = [shape, ...above].map((one) => at(one, 'p:txBody/a:lstStyle'));
    for (const paragraph of kids(at(shape, 'p:txBody'), 'a:p')) {
      const own = at(paragraph, 'a:pPr');
      const level = Math.min(8, Math.max(0, num(own, 'lvl') ?? 0));
      const style = `a:lvl${String(level + 1)}pPr`;
      const inherited = [...lists, ...(holder === undefined || place === 'footer' || place === 'number' || place === 'date' ? [] : [named])].map((list) => at(list, style));
      const mark = [own, ...inherited].map(markOf).find((one) => one !== undefined) ?? {};
      lines.add(textContent(paragraph), { ...(place === undefined ? {} : { place }), level, ...mark });
    }
  }
  const kind = kindOf(layout);
  return { ...(kind === undefined ? {} : { kind }), lines: lines.all(), pictures, tables };
}

/** The picture behind a slide, by its relationship. */
export function backdropOf(root: Element | undefined): string | undefined {
  return find(at(root, 'p:cSld/p:bg/p:bgPr/a:blipFill'), 'a:blip')?.attribs['r:embed'];
}

/** A slide's drawing: its shapes without words (lines, arrows, boxes) and whether its words stand in shapes put anywhere. */
export interface Drawn {
  readonly wordless: number;
  readonly free: boolean;
}
/** As many boxes of words on one slide, beside its title and text, are a drawing. */
const MANY_BOXES = 4;
const drawnOf = (lines: number, wordless: number, boxes: number): Drawn => ({ wordless: lines + wordless, free: boxes >= MANY_BOXES || (lines > 0 && boxes > 1) });

/** What is drawn on a PowerPoint slide. */
export function slideDrawing(slide: Element | undefined): Drawn {
  let [lines, wordless, boxes] = [0, 0, 0];
  for (const one of walk(at(slide, 'p:cSld/p:spTree'))) {
    if (one.name === 'p:cxnSp') { lines += 1; }
    if (one.name === 'p:sp' && holderOf(one) === undefined) { if (lineKey(textContent(at(one, 'p:txBody') ?? [])) === '') { wordless += 1; } else { boxes += 1; } }
  }
  return drawnOf(lines, wordless, boxes);
}

const ODP_LINES = new Set(['draw:line', 'draw:connector', 'draw:measure']);
const ODP_SHAPES = new Set(['draw:custom-shape', 'draw:rect', 'draw:ellipse', 'draw:circle', 'draw:path', 'draw:polygon', 'draw:polyline', 'draw:regular-polygon']);

/** What is drawn on an OpenDocument slide. */
export function odpDrawing(page: Element): Drawn {
  let [lines, wordless, boxes] = [0, 0, 0];
  for (const one of walk(page)) {
    if (one.attribs['presentation:class'] !== undefined || one.attribs['presentation:style-name'] !== undefined) { continue; }
    if (ODP_LINES.has(one.name)) { lines += 1; }
    if (ODP_SHAPES.has(one.name)) { if (lineKey(textContent(one)) === '') { wordless += 1; } else { boxes += 1; } }
  }
  return drawnOf(lines, wordless, boxes);
}

/** OpenDocument's classes of frames by the place they are to us. */
const CLASSES: Readonly<Record<string, SlidePlace>> = { title: 'title', subtitle: 'subtitle', outline: 'body', footer: 'footer', 'page-number': 'number', 'date-time': 'date' };

/** Read an OpenDocument slide's facts: only where its words stand (its lists are lists already). */
export function odpSlideFacts(page: Element): SlideFacts {
  const lines = new Lines();
  for (const frame of kids(page)) {
    const name = frame.attribs['draw:name'] ?? '';
    // PowerPoint gives these frames no class, only the names it had for them
    const place = CLASSES[frame.attribs['presentation:class'] ?? ''] ?? (/^footer placeholder/i.test(name) ? 'footer' : /^slide number placeholder/i.test(name) ? 'number' : /^date placeholder/i.test(name) ? 'date' : undefined);
    if (frame.name === 'presentation:notes' || place === undefined) { continue; }
    for (const one of walk(frame)) { if (one.name === 'text:p') { lines.add(textContent(one), { place }); } }
  }
  const layout = page.attribs['draw:master-page-name'] ?? '';
  const kind: SlideKind | undefined = /quote/i.test(layout) ? 'quote' : /-secHead-|section/i.test(layout) ? 'section' : /-twoTxTwoObj-|comparison/i.test(layout) ? 'comparison' : /-title-/.test(layout) || kids(page).some((one) => one.attribs['presentation:class'] === 'subtitle') ? 'title' : undefined;
  return { ...(kind === undefined ? {} : { kind }), lines: lines.all() };
}
