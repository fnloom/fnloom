/**
 * A deck as an editable PowerPoint file (pptxgenjs): every title and body is a real text box (paragraphs, bullets and
 * numbers with their levels, bold, italic, struck, code and links as runs), tables are PowerPoint tables, code blocks
 * monospace text boxes, and pictures, diagrams and widgets PNG pictures. Each layout places its boxes as the PDF does;
 * speaker notes go in the notes. Heights are estimated from the text (PowerPoint lays text out itself), so the check's
 * fullness, measured by Typst, is what says a slide is too full. Maths is kept as its LaTeX text.
 */
import type { List, PhrasingContent, RootContent, Table } from 'mdast';
import PptxGenJS from 'pptxgenjs';
import { plainText } from '../markdown/parse.ts';
import { pictureSize } from '../pipeline.ts';
import { svgToPng } from '../render/offload.ts';
import type { MadeSlide } from './make.ts';
import type { DeckFront } from './parse.ts';
import { GUTTER, MARGIN, SLIDE_SIZES, THEMES, slideParts, type ThemeLook } from './typst.ts';

type TextProps = PptxGenJS.TextProps;
type TextOptions = NonNullable<TextProps['options']>;
type Slide = PptxGenJS.Slide;

/** Points to inches. */
const IN = 1 / 72;

/** A colour as PowerPoint takes it. */
function hex(color: string): string {
  return color.replace(/^#/, '').toUpperCase();
}

/** A picture ready to place: PNG bytes as a data URL and its size in pixels. */
interface Picture {
  readonly data: string;
  readonly width: number;
  readonly height: number;
  readonly caption?: string;
}

/** A slide's pictures for PowerPoint, by fence offset and picture URL. */
interface SlidePictures {
  readonly fences: Map<number, Picture | { problem: string }>;
  readonly images: Map<string, Picture | { problem: string }>;
}

/** The PNG data URL of some bytes. */
function dataUrl(bytes: Uint8Array, mime: string): string {
  return `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`;
}

/** Make a slide's pictures as PNG (or JPEG as it is). */
async function picturesOf(made: MadeSlide): Promise<SlidePictures> {
  const fences = new Map<number, Picture | { problem: string }>();
  for (const [offset, drawn] of made.embeds.fences) {
    if ('problem' in drawn) { fences.set(offset, drawn); continue; }
    const png = await svgToPng(drawn.svg, { width: Math.min(2400, Math.round(drawn.width * 2)) });
    fences.set(offset, { data: dataUrl(png.bytes, 'image/png'), width: drawn.width, height: drawn.height, ...(drawn.caption === undefined ? {} : { caption: drawn.caption }) });
  }
  const images = new Map<string, Picture | { problem: string }>();
  for (const [url, read] of made.embeds.images) {
    if ('problem' in read) { images.set(url, { problem: `The picture ${url} could not be read: ${read.problem}` }); continue; }
    if (read.mime === 'image/svg+xml') {
      const png = await svgToPng(new TextDecoder().decode(read.bytes), { width: 1600 });
      images.set(url, { data: dataUrl(png.bytes, 'image/png'), width: png.width / 2, height: png.height / 2 });
    } else if (read.mime === 'image/png' || read.mime === 'image/jpeg' || read.mime === 'image/gif') {
      const size = pictureSize(read.bytes, read.mime);
      images.set(url, { data: dataUrl(read.bytes, read.mime), width: size.width, height: size.height });
    } else {
      images.set(url, { problem: `The picture ${url} is ${read.mime}, which PowerPoint files here hold only as PNG, JPEG, GIF or SVG.` });
    }
  }
  return { fences, images };
}

/** Inline runs and their style. */
interface RunStyle {
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly strike?: boolean;
  readonly code?: boolean;
  readonly url?: string;
}

/** The box a slide's flow fills. */
interface Box {
  readonly x: number;
  y: number;
  readonly w: number;
  readonly bottom: number;
}

/** Writes one slide's content into PowerPoint objects. */
class SlideWriter {
  readonly #slide: Slide;
  readonly #look: ThemeLook;
  readonly #pictures: SlidePictures;
  readonly #notes: string[];
  #text: TextProps[] = [];
  #textHeight = 0;
  #size = 22;

  constructor(slide: Slide, look: ThemeLook, pictures: SlidePictures, notes: string[]) {
    this.#slide = slide;
    this.#look = look;
    this.#pictures = pictures;
    this.#notes = notes;
  }

  /** Runs of inline content. */
  runs(nodes: readonly PhrasingContent[], style: RunStyle = {}): TextProps[] {
    return nodes.flatMap((node): TextProps[] => {
      switch (node.type) {
        case 'text': return [this.run(node.value.replace(/\n/g, ' '), style)];
        case 'emphasis': return this.runs(node.children, { ...style, italic: true });
        case 'strong': return this.runs(node.children, { ...style, bold: true });
        case 'delete': return this.runs(node.children, { ...style, strike: true });
        case 'inlineCode': return [this.run(node.value, { ...style, code: true })];
        case 'break': return [{ text: '', options: { breakLine: true } }];
        case 'link': return this.runs(node.children, { ...style, url: node.url });
        case 'linkReference': return this.runs(node.children, style);
        case 'inlineMath': this.math(); return [this.run(node.value, { ...style, italic: true })];
        case 'image': case 'imageReference': return [this.run(`[${node.alt ?? 'picture'}]`, { ...style, italic: true })];
        case 'footnoteReference': case 'html': return [];
      }
    });
  }

  /** One run. */
  run(text: string, style: RunStyle): TextProps {
    const options: TextOptions = {
      ...(style.bold === true ? { bold: true } : {}), ...(style.italic === true ? { italic: true } : {}),
      ...(style.strike === true ? { strike: 'sngStrike' as const } : {}), ...(style.code === true ? { fontFace: 'Consolas' } : {}),
      ...(style.url === undefined || /^(?:javascript|vbscript|data):/i.test(style.url) ? {} : { hyperlink: { url: style.url } }),
    };
    return { text, options };
  }

  math(): void {
    if (!this.#notes.includes('maths')) { this.#notes.push('maths'); }
  }

  /** Add a paragraph's runs to the open text box. */
  paragraph(runs: TextProps[], options: TextOptions, width: number, size = this.#size): void {
    const chars = runs.reduce((sum, run) => sum + (run.text ?? '').length, 0);
    const perLine = Math.max(10, (width / IN) / (size * 0.5));
    const lines = Math.max(1, Math.ceil(chars / perLine));
    this.#textHeight += lines * size * 1.25 * IN + 6 * IN;
    const shaped = (runs.length === 0 ? [{ text: '' }] : runs).map((run, index, all): TextProps => ({
      text: run.text ?? '',
      options: { ...run.options, ...options, ...(size === this.#size ? {} : { fontSize: size }), ...(index === all.length - 1 ? { breakLine: true } : {}) },
    }));
    this.#text.push(...shaped);
  }

  /** Close the open text box, placing it at the box's top. */
  flushText(box: Box, extra: TextOptions = {}): void {
    if (this.#text.length === 0) { return; }
    const h = Math.min(Math.max(this.#textHeight, 0.4), Math.max(0.4, box.bottom - box.y));
    this.#slide.addText(this.#text, {
      x: box.x, y: box.y, w: box.w, h, valign: 'top', fontSize: this.#size, fontFace: this.#look.pptFont, color: hex(this.#look.text),
      paraSpaceAfter: 6, margin: 0, ...extra,
    });
    box.y += h + 0.12;
    this.#text = [];
    this.#textHeight = 0;
  }

  /** A list's items as paragraphs, nested lists one level in. */
  list(node: List, box: Box, level: number): void {
    node.children.forEach((item, index) => {
      const mark = item.checked === true ? '☑ ' : item.checked === false ? '☐ ' : '';
      const bullet: TextOptions['bullet'] = node.ordered === true ? { type: 'number', ...(index === 0 && (node.start ?? 1) !== 1 ? { numberStartAt: node.start ?? 1 } : {}) } : true;
      let first = true;
      for (const child of item.children) {
        if (child.type === 'paragraph') {
          const runs = this.runs(child.children);
          if (first && mark !== '') { runs.unshift({ text: mark }); }
          this.paragraph(runs, first ? { bullet, indentLevel: level } : { indentLevel: level + 1 }, box.w - level * 0.4);
          first = false;
        } else if (child.type === 'list') {
          this.list(child, box, level + 1);
        } else {
          this.block(child, box);
        }
      }
    });
  }

  /** A table as a PowerPoint table. */
  table(node: Table, box: Box): void {
    this.flushText(box);
    const align = node.align ?? [];
    const rows = node.children.map((row, rowIndex) => row.children.map((cell, column) => ({
      text: plainText(cell),
      options: {
        ...(rowIndex === 0 ? { bold: true, fill: { color: hex(this.#look.code) } } : {}),
        align: align[column] === 'center' ? 'center' as const : align[column] === 'right' ? 'right' as const : 'left' as const,
      },
    })));
    const size = Math.max(11, this.#size - 4);
    const h = rows.length * (size * 1.9 * IN);
    this.#slide.addTable(rows, {
      x: box.x, y: box.y, w: box.w, fontSize: size, fontFace: this.#look.pptFont, color: hex(this.#look.text),
      border: { type: 'solid', pt: 0.5, color: hex(this.#look.rule) }, margin: 0.05,
    });
    box.y += h + 0.15;
  }

  /** Code as a monospace text box. */
  code(value: string, box: Box): void {
    this.flushText(box);
    const size = Math.max(10, this.#size - 6);
    const lines = value.split('\n');
    const h = Math.min(box.bottom - box.y, lines.length * size * 1.25 * IN + 0.2);
    this.#slide.addText(value, {
      x: box.x, y: box.y, w: box.w, h: Math.max(0.3, h), fontFace: 'Consolas', fontSize: size, color: hex(this.#look.text),
      fill: { color: hex(this.#look.code) }, valign: 'top', margin: 6,
    });
    box.y += Math.max(0.3, h) + 0.12;
  }

  /** A picture fitted to the room left (or its problem as text). */
  picture(found: Picture | { problem: string } | undefined, what: string, box: Box, room: number): void {
    this.flushText(box);
    if (found === undefined || 'problem' in found) {
      this.#slide.addText(found === undefined ? `${what}: not drawn` : found.problem, { x: box.x, y: box.y, w: box.w, h: 0.5, fontSize: 12, color: hex(this.#look.dim), italic: true });
      box.y += 0.6;
      return;
    }
    const caption = found.caption === undefined ? 0 : 0.3;
    const width = found.width * 0.75 * IN;
    const height = found.height * 0.75 * IN;
    const scale = Math.min(1.5, box.w / width, Math.max(0.5, Math.min(room, box.bottom - box.y) - caption) / height);
    const w = width * scale;
    const h = height * scale;
    this.#slide.addImage({ data: found.data, x: box.x + (box.w - w) / 2, y: box.y, w, h });
    box.y += h + 0.08;
    if (found.caption !== undefined) {
      this.#slide.addText(found.caption, { x: box.x, y: box.y, w: box.w, h: 0.25, fontSize: 10, color: hex(this.#look.dim), align: 'center', margin: 0 });
      box.y += 0.3;
    }
  }

  /** One block of a slide's body. */
  block(node: RootContent, box: Box, room = Number.POSITIVE_INFINITY): void {
    switch (node.type) {
      case 'heading': {
        const size = node.depth <= 1 ? 28 : node.depth === 2 ? 24 : 22;
        this.paragraph(this.runs(node.children, { bold: true }), { fontFace: this.#look.pptHeading }, box.w, size);
        return;
      }
      case 'paragraph': {
        const only = node.children.length === 1 ? node.children[0] : undefined;
        if (only?.type === 'image') { this.picture(this.#pictures.images.get(only.url), only.alt ?? 'Picture', box, room); return; }
        this.paragraph(this.runs(node.children), {}, box.w);
        return;
      }
      case 'list': this.list(node, box, 0); return;
      case 'blockquote':
        for (const child of node.children) {
          if (child.type === 'paragraph') { this.paragraph(this.runs(child.children, { italic: true }), { color: hex(this.#look.dim) }, box.w); } else { this.block(child, box, room); }
        }
        return;
      case 'code':
        if (node.lang === 'mermaid' || node.lang === 'widget') {
          this.picture(this.#pictures.fences.get(node.position?.start.offset ?? -1), node.lang === 'mermaid' ? 'Diagram' : 'Widget', box, room);
          return;
        }
        this.code(node.value, box);
        return;
      case 'math': this.math(); this.paragraph([this.run(node.value, { italic: true })], { align: 'center' }, box.w); return;
      case 'table': this.table(node, box); return;
      case 'thematicBreak': this.flushText(box); box.y += 0.15; return;
      case 'text': case 'emphasis': case 'strong': case 'delete': case 'inlineCode': case 'inlineMath': case 'link': case 'linkReference':
      case 'image': case 'imageReference': case 'break':
        this.paragraph(this.runs([node]), {}, box.w);
        return;
      case 'yaml': case 'definition': case 'footnoteDefinition': case 'footnoteReference': case 'html': case 'listItem': case 'tableRow': case 'tableCell':
        // not drawn: front matter, definitions, footnotes, raw HTML, and parts only their parents draw
        return;
    }
  }

  /** Some blocks flowed down a box, pictures sharing the room left. */
  flow(nodes: readonly RootContent[], box: Box, options: { size?: number; extra?: TextOptions } = {}): void {
    this.#size = options.size ?? 22;
    const pictures = nodes.filter((node) => (node.type === 'code' && (node.lang === 'mermaid' || node.lang === 'widget')) || (node.type === 'paragraph' && node.children.length === 1 && node.children[0]?.type === 'image')).length;
    const room = (box.bottom - box.y) * (pictures > 0 ? 0.8 : 1) / Math.max(1, pictures);
    for (const node of nodes) { this.block(node, box, room); }
    this.flushText(box, options.extra ?? {});
  }
}

/** A deck as a PowerPoint file, and what it couldn't carry. */
export async function deckPptx(front: DeckFront, title: string, made: readonly MadeSlide[]): Promise<{ bytes: Uint8Array; notes: string[] }> {
  const look = THEMES[front.theme];
  const size = SLIDE_SIZES[front.size];
  const pptx = new PptxGenJS();
  pptx.layout = front.size === '4:3' ? 'LAYOUT_4x3' : 'LAYOUT_WIDE';
  pptx.title = title;
  if (front.author !== undefined) { pptx.author = front.author; }
  pptx.theme = { headFontFace: look.pptHeading, bodyFontFace: look.pptFont };
  const width = size.width * IN;
  const height = size.height * IN;
  const mx = MARGIN.x * IN;
  const top = MARGIN.top * IN;
  const bottom = height - MARGIN.bottom * IN;
  const cw = width - 2 * mx;
  const seen: string[] = [];
  for (const one of made) {
    const slide = pptx.addSlide();
    slide.background = { color: hex(look.background) };
    slide.slideNumber = { x: width - mx - 0.5, y: height - 0.4, w: 0.5, h: 0.3, fontSize: 10, color: hex(look.dim), align: 'right' };
    const writer = new SlideWriter(slide, look, await picturesOf(one), seen);
    const parts = slideParts(one.slide, one.doc);
    const titleRuns = parts.title === undefined ? [] : writer.runs(parts.title.children);
    const body = parts.columns.flat();
    const layout = one.slide.layout;
    if (layout === 'title') {
      if (titleRuns.length > 0) { slide.addText(titleRuns, { x: mx, y: height / 2 - 1.2, w: cw, h: 1.2, fontSize: 44, bold: true, fontFace: look.pptHeading, color: hex(look.text), align: 'center', valign: 'bottom' }); }
      writer.flow(body, { x: mx, y: height / 2 + 0.15, w: cw, bottom }, { size: 24, extra: { align: 'center', color: hex(look.dim) } });
    } else if (layout === 'section') {
      slide.addShape('rect', { x: mx, y: height / 2 - 1, w: 0.09, h: 2, fill: { color: hex(look.accent) }, line: { color: hex(look.accent) } });
      if (titleRuns.length > 0) { slide.addText(titleRuns, { x: mx + 0.35, y: height / 2 - 1, w: cw - 0.35, h: 1.1, fontSize: 40, bold: true, fontFace: look.pptHeading, color: hex(look.text), valign: 'bottom' }); }
      writer.flow(body, { x: mx + 0.35, y: height / 2 + 0.15, w: cw - 0.35, bottom }, { size: 22, extra: { color: hex(look.dim) } });
    } else {
      let y = top;
      if (titleRuns.length > 0) {
        slide.addText(titleRuns, { x: mx, y: top, w: cw, h: 0.75, fontSize: 32, bold: true, fontFace: look.pptHeading, color: hex(look.accent), valign: 'top', margin: 0 });
        y = top + 0.95;
      }
      if (layout === 'two-column') {
        const half = (cw - GUTTER * IN) / 2;
        writer.flow(parts.columns[0] ?? [], { x: mx, y, w: half, bottom });
        writer.flow(parts.columns.slice(1).flat(), { x: mx + half + GUTTER * IN, y, w: half, bottom });
      } else if (layout === 'quote') {
        writer.flow(body, { x: mx + cw * 0.075, y: Math.max(y, height / 2 - 1.2), w: cw * 0.85, bottom }, { size: 28, extra: { italic: true, align: 'center' } });
      } else {
        writer.flow(body, { x: mx, y, w: cw, bottom });
      }
    }
    if (one.slide.notes !== '') { slide.addNotes(one.slide.notes); }
  }
  const out = await pptx.write({ outputType: 'uint8array' });
  if (!(out instanceof Uint8Array)) { throw new Error('pptxgenjs gave no bytes.'); }
  const bytes = out;
  return { bytes, notes: seen.includes('maths') ? ['PowerPoint holds the maths as its LaTeX text.'] : [] };
}
