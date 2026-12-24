/**
 * A deck as an editable PowerPoint file (pptxgenjs): every title and body is a real text box (paragraphs, bullets and
 * numbers with their levels, bold, italic, struck, code and links as runs), tables are PowerPoint tables in their look,
 * code blocks monospace text boxes, panels and callouts filled text boxes, charts over sheet ranges editable
 * PowerPoint charts (or pictures), and other pictures, diagrams and widgets PNG pictures. The deck's background,
 * footer, slide number and logo live on slide masters (one for title slides without the brand when it skips them);
 * a slide's own background, a gradient (a picture, since PowerPoint backgrounds here are a colour or a picture), a
 * backdrop with its dimming and a split picture are on the slide. Each layout places its boxes as the PDF does;
 * speaker notes go in the notes. The fonts are ones every Office has (a PowerPoint file holds none), and heights are
 * worked out from their widths (`fit.ts`; PowerPoint lays text out itself): text that fits the slide in the deck's own
 * fonts and not in Office's is set a little smaller. The check's fullness, measured by Typst, says a slide is too full. Maths is kept as its LaTeX text.
 */
import { chartColoursOn } from '@fnloom/system-widgets';
import type { List, PhrasingContent, RootContent, Table } from 'mdast';
import PptxGenJS from 'pptxgenjs';
import { boxColors, calloutColors, panelLook, readPictureAlt, titleOn, type Fill, type FontFace, type Look, type TableLook } from '../../shared/deck-look.ts';
import { plainText } from '../markdown/parse.ts';
import { contentWidths, gridOf } from '../markdown/tables.ts';
import { pictureSize } from '../pipeline.ts';
import { svgToPng } from '../render/offload.ts';
import { excelFormat } from '../sheet/xlsx-charts.ts';
import { slotPicture } from '../office-template.ts';
import { designLook, type Segment } from './design.ts';
import { LINE, wrapped, type SetText } from './fit.ts';
import type { MadeSlide, ReadPicture, SheetChart, SheetCharts } from './make.ts';
import type { DeckFront } from './parse.ts';
import { TITLE_NAME, tidyPptx } from './pptx-tidy.ts';
import { GUTTER, LOGO_HEIGHT, MARGIN, SLIDE_SIZES, branded, columnCount, lookOf, textSpan } from './typst.ts';

type TextProps = PptxGenJS.TextProps;
type TextOptions = NonNullable<TextProps['options']>;
type Slide = PptxGenJS.Slide;

/** Points to inches. */
const IN = 1 / 72;
/** The room after a paragraph, in points. */
const PARAGRAPH_GAP = 6;
/** The size of a chart's axis, legend and value labels, in points. */
const CHART_LABELS = 12;
/** How far a list's marks and each of its levels indent, in points (pptxgenjs's own). */
const INDENT = 27;
/** The room inside a table's cells, in inches. */
const CELL = 0.05;
/** How much smaller text may be set to fit its room, tried in order. */
const SMALLER = [1, 0.95, 0.9, 0.85, 0.8, 0.75, 0.7] as const;
/** What counts as over the edge, in inches. */
const OVER = 0.02;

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

/** A picture read from its resource, as PowerPoint holds it (PNG, JPEG, GIF; SVG drawn as PNG). */
async function pictureOf(url: string, read: ReadPicture): Promise<Picture | { problem: string }> {
  if ('problem' in read) { return { problem: `The picture ${url} could not be read: ${read.problem}` }; }
  if (read.mime === 'image/svg+xml') {
    const png = await svgToPng(new TextDecoder().decode(read.bytes), { width: 1600 });
    return { data: dataUrl(png.bytes, 'image/png'), width: png.width / 2, height: png.height / 2 };
  }
  if (read.mime === 'image/png' || read.mime === 'image/jpeg' || read.mime === 'image/gif') {
    const size = pictureSize(read.bytes, read.mime);
    return { data: dataUrl(read.bytes, read.mime), width: size.width, height: size.height };
  }
  return { problem: `The picture ${url} is ${read.mime}, which PowerPoint files here hold only as PNG, JPEG, GIF or SVG.` };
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
  for (const [url, read] of made.embeds.images) { images.set(url, await pictureOf(url, read)); }
  return { fences, images };
}

/** A gradient drawn as a picture the slide's size (PowerPoint backgrounds here are a colour or a picture). */
async function gradientPicture(fill: Extract<Fill, { kind: 'gradient' }>, width: number, height: number): Promise<string> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${String(width)}" height="${String(height)}"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${fill.from}"/><stop offset="1" stop-color="${fill.to}"/></linearGradient></defs><rect width="100%" height="100%" fill="url(#g)"/></svg>`;
  const png = await svgToPng(svg, { width });
  return dataUrl(png.bytes, 'image/png');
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

/** What a slide is drawn on: pptxgenjs's slide, or nothing when only the room is asked for. */
interface Drawing {
  addText(...given: Parameters<Slide['addText']>): unknown;
  addTable(...given: Parameters<Slide['addTable']>): unknown;
  addImage(...given: Parameters<Slide['addImage']>): unknown;
  addChart(...given: Parameters<Slide['addChart']>): unknown;
}
const nothing = (): undefined => undefined;
const NOWHERE: Drawing = { addText: nothing, addTable: nothing, addImage: nothing, addChart: nothing };

/** The pieces of runs as they are set in a font, for their width. */
function setIn(runs: readonly TextProps[], font: string, bold: boolean): SetText[] {
  return runs.map(({ text = '', options }) => ({ text: options?.breakLine === true && text === '' ? '\n' : text, font: options?.fontFace ?? font, bold: bold || options?.bold === true }));
}

/** A title's size (its own, or the largest smaller one whose words and lines fit) and height, in points and inches. */
function fitTitle(runs: readonly TextProps[], font: string, points: number, width: number, most: number): { readonly points: number; readonly h: number } {
  const pieces = setIn(runs, font, true);
  let fitted = { points, h: 0 };
  for (const factor of SMALLER) {
    const size = Math.round(points * factor * 10) / 10;
    const { lines, cut } = wrapped(pieces, size, width / IN);
    fitted = { points: size, h: lines * size * LINE * IN };
    if (!cut && fitted.h <= most) { break; }
  }
  return fitted;
}

/** How a flow's text is set: its size and the options every text box gets. */
interface FlowOptions {
  readonly size?: number;
  readonly extra?: TextOptions;
  /** A quote is the slide's point (the quote layout), so it is in the text's own colour, not dimmed. */
  readonly quote?: boolean;
}

/** Writes one slide's content into PowerPoint objects. */
class SlideWriter {
  readonly #slide: Drawing;
  #look: Look;
  readonly #pictures: SlidePictures;
  readonly #charts: SheetCharts;
  readonly #notes: string[];
  readonly #align: 'left' | 'center';
  #text: TextProps[] = [];
  #textHeight = 0;
  #size = 22;
  #quoteColor: string;
  /** What headings are made smaller by, with the rest of the text. */
  #factor = 1;
  /** The room inside the filled box the text goes in, in points. */
  #pad = 0;
  /** Whether some text didn't fit the room it had. */
  #over = false;

  constructor(slide: Drawing, look: Look, pictures: SlidePictures, charts: SheetCharts, notes: string[], align: 'left' | 'center') {
    this.#slide = slide;
    this.#look = look;
    this.#quoteColor = look.dim;
    this.#pictures = pictures;
    this.#charts = charts;
    this.#notes = notes;
    this.#align = align;
  }

  /** Points scaled by the deck's text scale. */
  scaled(points: number): number {
    return Math.round(points * this.#look.scale * 10) / 10;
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
        // slides are parsed without directives
        case 'textDirective': return this.runs(node.children, style);
        case 'footnoteReference': case 'html': return [];
      }
    });
  }

  /** One run. */
  run(text: string, style: RunStyle): TextProps {
    const options: TextOptions = {
      ...(style.bold === true ? { bold: true } : {}), ...(style.italic === true ? { italic: true } : {}),
      ...(style.strike === true ? { strike: 'sngStrike' as const } : {}), ...(style.code === true ? { fontFace: 'Consolas' } : {}),
      // a run with no colour of its own keeps the text's: a link says the accent, as the other renderers draw it
      ...(style.url === undefined || /^(?:javascript|vbscript|data):/i.test(style.url) ? {} : { hyperlink: { url: style.url }, color: hex(this.#look.accent) }),
    };
    return { text, options };
  }

  math(): void {
    if (!this.#notes.includes('maths')) { this.#notes.push('maths'); }
  }

  /** Add a paragraph's runs to the open text box. */
  paragraph(runs: TextProps[], options: TextOptions, width: number, size = this.#size): void {
    const inset = 2 * this.#pad + (options.bullet === undefined ? 0 : INDENT * (1 + (options.indentLevel ?? 0)));
    const { lines } = wrapped(setIn(runs, options.fontFace ?? this.#look.font.ppt, false), size, width / IN - inset);
    this.#textHeight += (lines * size * LINE + (options.paraSpaceAfter ?? PARAGRAPH_GAP)) * IN;
    const shaped = (runs.length === 0 ? [{ text: '' }] : runs).map((run, index, all): TextProps => ({
      text: run.text ?? '',
      options: { ...run.options, ...options, ...(size === this.#size ? {} : { fontSize: size }), ...(index === all.length - 1 ? { breakLine: true } : {}) },
    }));
    this.#text.push(...shaped);
  }

  /** Close the open text box, placing it at the box's top. */
  flushText(box: Box, extra: TextOptions = {}, pad = 0): void {
    if (this.#text.length === 0) { return; }
    // a filled box ends at its last line, without the room a paragraph leaves for the next one
    const wanted = Math.max(this.#textHeight + (pad === 0 ? 0 : pad * 2 - PARAGRAPH_GAP) * IN, 0.4);
    const h = Math.min(wanted, Math.max(0.4, box.bottom - box.y));
    this.#over ||= wanted - PARAGRAPH_GAP * IN > h + OVER;
    this.#slide.addText(this.#text, {
      x: box.x, y: box.y, w: box.w, h, valign: 'top', fontSize: this.#size, fontFace: this.#look.font.ppt, color: hex(this.#look.text),
      paraSpaceAfter: PARAGRAPH_GAP, margin: pad, align: this.#align, ...extra,
    });
    box.y += h + 0.12;
    this.#text = [];
    this.#textHeight = 0;
  }

  /** A list's items as paragraphs, nested lists one level in. */
  list(node: List, box: Box, level: number, numbered = false): void {
    node.children.forEach((item, index) => {
      const mark = item.checked === true ? '☑ ' : item.checked === false ? '☐ ' : '';
      const bullet: TextOptions['bullet'] = node.ordered === true || numbered ? { type: 'number', ...(index === 0 && (node.start ?? 1) !== 1 ? { numberStartAt: node.start ?? 1 } : {}) } : true;
      let first = true;
      for (const child of item.children) {
        if (child.type === 'paragraph') {
          const runs = this.runs(child.children);
          if (first && mark !== '') { runs.unshift({ text: mark }); }
          this.paragraph(runs, first ? { bullet, indentLevel: level, ...(numbered ? { paraSpaceAfter: 12 } : {}) } : { indentLevel: level + 1 }, box.w);
          first = false;
        } else if (child.type === 'list') {
          this.list(child, box, level + 1);
        } else {
          this.block(child, box);
        }
      }
    });
  }

  /** A table as a PowerPoint table, in a look. */
  table(node: Table, box: Box, look: TableLook | 'plain' = 'plain'): void {
    this.flushText(box);
    const align = node.align ?? [];
    const theme = this.#look;
    const headFill = look === 'accent-header' ? theme.accent : look === 'minimal' ? undefined : theme.code;
    const rows = node.children.map((row, rowIndex) => row.children.map((cell, column) => {
      const fill = rowIndex === 0 ? headFill : look === 'striped' && rowIndex % 2 === 0 ? theme.stripe : undefined;
      const none: PptxGenJS.BorderProps = { type: 'none' };
      const under: PptxGenJS.BorderProps | undefined = look === 'minimal' ? (rowIndex === 0 ? { type: 'solid', pt: 1.2, color: hex(theme.text) } : { type: 'solid', pt: 0.5, color: hex(theme.rule) })
        : look === 'striped' ? (rowIndex === 0 ? { type: 'solid', pt: 1, color: hex(theme.rule) } : none) : undefined;
      // top, right, bottom, left: the looks without a grid draw only lines under rows
      const border: [PptxGenJS.BorderProps, PptxGenJS.BorderProps, PptxGenJS.BorderProps, PptxGenJS.BorderProps] | undefined = under === undefined ? undefined : [none, none, under, none];
      return {
        text: plainText(cell),
        options: {
          ...(rowIndex === 0 ? { bold: true } : {}),
          ...(fill === undefined ? {} : { fill: { color: hex(fill) } }),
          ...(rowIndex === 0 && look === 'accent-header' ? { color: hex(theme.onAccent) } : {}),
          ...(border === undefined ? {} : { border }),
          align: align[column] === 'center' ? 'center' as const : align[column] === 'right' ? 'right' as const : 'left' as const,
        },
      };
    }));
    const size = Math.max(11, this.#size - 4);
    const widths = contentWidths(gridOf(node)).map((width) => width * box.w);
    const across = (column: number) => Math.max(CELL, (widths[column] ?? box.w) - 2 * CELL) / IN;
    // a row is as tall as its tallest cell
    const h = rows.reduce((sum, row, index) => sum + 2 * CELL + Math.max(1, ...row.map((cell, column) => wrapped([{ text: cell.text, font: theme.font.ppt, bold: index === 0 }], size, across(column)).lines)) * size * LINE * IN, 0);
    this.#slide.addTable(rows, {
      x: box.x, y: box.y, w: box.w, colW: widths, fontSize: size, fontFace: theme.font.ppt, color: hex(theme.text),
      ...(look === 'minimal' || look === 'striped' ? {} : { border: { type: 'solid', pt: look === 'grid' ? 0.9 : 0.5, color: hex(theme.rule) } }), margin: CELL,
    });
    box.y += h + 0.15;
  }

  /** Code as a monospace text box. */
  code(value: string, box: Box): void {
    this.flushText(box);
    const size = Math.max(10, this.#size - 6);
    const { lines } = wrapped([{ text: value, font: 'Consolas' }], size, box.w / IN - 12);
    const wanted = lines * size * LINE * IN + 0.2;
    const h = Math.min(box.bottom - box.y, wanted);
    this.#over ||= wanted > h + OVER;
    this.#slide.addText(value, {
      x: box.x, y: box.y, w: box.w, h: Math.max(0.3, h), fontFace: 'Consolas', fontSize: size, color: hex(this.#look.text),
      fill: { color: hex(this.#look.code) }, valign: 'top', margin: 6,
    });
    box.y += Math.max(0.3, h) + 0.12;
  }

  /** A picture fitted to the room left (or its problem as text). */
  picture(found: Picture | { problem: string } | undefined, what: string, alt: string, box: Box, room: number): void {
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
    this.#slide.addImage({ data: found.data, altText: alt, x: box.x + (box.w - w) / 2, y: box.y, w, h });
    box.y += h + 0.08;
    if (found.caption !== undefined) {
      this.#slide.addText(found.caption, { x: box.x, y: box.y, w: box.w, h: 0.25, fontSize: 10, color: hex(this.#look.dim), align: 'center', margin: 0 });
      box.y += 0.3;
    }
  }

  /**
   * A chart over a sheet range as an editable PowerPoint chart in the look the widgets system draws it with (its
   * colours, legend, value axis and labels). False when PowerPoint has no such chart (a waterfall, a pareto, bars with
   * a line, or a style of its own): it goes in as a picture.
   */
  chart(found: SheetChart, box: Box, room: number): boolean {
    const { fence, table, look: chart } = found;
    if (chart.kind === 'other' || chart.special !== undefined || chart.combo) { return false; }
    this.flushText(box);
    const look = this.#look;
    const categories = table.rows.map((row) => { const first = row[0]; return typeof first === 'string' || typeof first === 'number' || typeof first === 'boolean' ? String(first) : ''; });
    const columns = table.columns.map((column, index) => ({ column, index })).slice(1).filter(({ column }) => column.kind === 'integer' || column.kind === 'number');
    const round = chart.kind === 'pie' || chart.kind === 'doughnut';
    const series = (round ? columns.slice(0, 1) : columns).map(({ column, index }) => ({
      name: column.label, labels: categories, values: table.rows.map((row) => { const value = row[index]; return typeof value === 'number' ? value : 0; }),
    }));
    const h = Math.max(1.5, Math.min(room, box.bottom - box.y, box.w * 0.6));
    const format = excelFormat(chart.axis.format);
    const legends: Readonly<Record<string, 't' | 'b' | 'r' | undefined>> = { top: 't', bottom: 'b', right: 'r' };
    const legend = legends[chart.legend];
    const axis = {
      catAxisLabelFontSize: CHART_LABELS, valAxisLabelFontSize: CHART_LABELS, catAxisLabelColor: hex(look.dim), valAxisLabelColor: hex(look.dim), catAxisLabelFontFace: look.font.ppt, valAxisLabelFontFace: look.font.ppt,
      valGridLine: { color: hex(look.rule), size: 0.5 }, catGridLine: { style: 'none' as const },
      ...(format === undefined ? {} : { valAxisLabelFormatCode: format }),
      ...(chart.axis.title === undefined ? {} : { showValAxisTitle: true, valAxisTitle: chart.axis.title, valAxisTitleColor: hex(look.dim), valAxisTitleFontFace: look.font.ppt }),
      ...(chart.axis.min === undefined ? {} : { valAxisMinVal: chart.axis.min }), ...(chart.axis.max === undefined ? {} : { valAxisMaxVal: chart.axis.max }),
    };
    this.#slide.addChart(chart.kind, series, {
      x: box.x, y: box.y, w: box.w, h,
      chartColors: (fence.colors ?? chartColoursOn(look.base)).map(hex), showTitle: true, title: fence.title ?? 'Chart', titleColor: hex(look.text), titleFontFace: look.heading.ppt, titleFontSize: 16,
      showLegend: legend !== undefined, ...(legend === undefined ? {} : { legendPos: legend }), legendFontSize: CHART_LABELS, legendColor: hex(look.dim), legendFontFace: look.font.ppt,
      ...(chart.labels ? { showValue: !round, showPercent: round, dataLabelFontSize: CHART_LABELS, dataLabelFontFace: look.font.ppt, dataLabelColor: hex(round ? '#ffffff' : look.text), ...(format === undefined || round ? {} : { dataLabelFormatCode: format }) } : {}),
      ...(chart.kind === 'bar' ? { barDir: chart.horizontal ? 'bar' : 'col', barGrouping: chart.grouping === 'percent' ? 'percentStacked' : chart.grouping, ...(chart.grouping === 'clustered' ? {} : { barOverlap: 100 }) } : {}),
      ...(chart.kind === 'area' && chart.grouping !== 'clustered' ? { barGrouping: chart.grouping === 'percent' ? 'percentStacked' : 'stacked' } : {}),
      ...(chart.kind === 'line' && chart.smooth ? { lineSmooth: true } : {}),
      ...(chart.kind === 'doughnut' ? { holeSize: 55 } : {}),
      ...(round ? {} : axis),
    });
    box.y += h + 0.12;
    return true;
  }

  /** One block of a slide's body. */
  block(node: RootContent, box: Box, room = Number.POSITIVE_INFINITY): void {
    switch (node.type) {
      case 'heading': {
        const size = this.scaled((node.depth <= 1 ? 28 : node.depth === 2 ? 24 : 22) * this.#factor);
        this.paragraph(this.runs(node.children, { bold: true }), { fontFace: this.#look.heading.ppt }, box.w, size);
        return;
      }
      case 'paragraph': {
        const only = node.children.length === 1 ? node.children[0] : undefined;
        if (only?.type === 'image') { this.picture(this.#pictures.images.get(only.url), only.alt ?? 'Picture', readPictureAlt(only.alt ?? '').alt, box, room); return; }
        this.paragraph(this.runs(node.children), {}, box.w);
        return;
      }
      case 'list': this.list(node, box, 0); return;
      case 'blockquote':
        for (const child of node.children) {
          if (child.type === 'paragraph') { this.paragraph(this.runs(child.children, { italic: true }), { color: hex(this.#quoteColor) }, box.w); } else { this.block(child, box, room); }
        }
        return;
      case 'code':
        if (node.lang === 'widget') {
          const chart = this.#charts.get(node.position?.start.offset ?? -1);
          if (chart !== undefined && this.chart(chart, box, room)) { return; }
        }
        if (node.lang === 'mermaid' || node.lang === 'widget') {
          this.picture(this.#pictures.fences.get(node.position?.start.offset ?? -1), node.lang === 'mermaid' ? 'Diagram' : 'Widget', node.lang === 'mermaid' ? 'Diagram' : 'Chart', box, room);
          return;
        }
        this.code(node.value, box);
        return;
      case 'math': this.math(); this.paragraph([this.run(node.value, { italic: true })], { align: 'center' }, box.w); return;
      case 'table': this.table(node, box); return;
      case 'thematicBreak': this.flushText(box); box.y += 0.15; return;
      case 'text': case 'emphasis': case 'strong': case 'delete': case 'inlineCode': case 'inlineMath': case 'link': case 'linkReference':
      case 'image': case 'imageReference': case 'break': case 'textDirective':
        this.paragraph(this.runs([node]), {}, box.w);
        return;
      case 'yaml': case 'definition': case 'footnoteDefinition': case 'footnoteReference': case 'html': case 'listItem': case 'tableRow': case 'tableCell': case 'containerDirective': case 'leafDirective':
        // not drawn: directives (slides are parsed without them), front matter, definitions, footnotes, raw HTML (and the slide's markers), and parts only their parents draw
        return;
    }
  }

  /** Segments flowed down a box: plain blocks, tables in their look, callouts and panels as filled text boxes. */
  segments(segments: readonly Segment[], box: Box, room: number, extra: TextOptions, numbered: boolean): void {
    for (const segment of segments) {
      switch (segment.kind) {
        case 'flow':
          for (const node of segment.nodes) {
            if (numbered && node.type === 'list') { this.list(node, box, 0, true); } else { this.block(node, box, room); }
          }
          break;
        case 'table': this.table(segment.node, box, segment.look); break;
        case 'callout': {
          this.flushText(box, extra);
          const colors = calloutColors(segment.callout, this.#look);
          const outside = this.#pad;
          this.#pad = 8;
          this.paragraph([this.run(segment.title === '' ? colors.label : segment.title, { bold: true })], { color: hex(colors.color) }, box.w, Math.max(11, this.#size - 6));
          for (const node of segment.nodes) { this.block(node, box, room); }
          this.flushText(box, { ...extra, fill: { color: hex(colors.fill) }, line: { color: hex(colors.color), width: 1.5 } }, this.#pad);
          this.#pad = outside;
          break;
        }
        case 'box': {
          this.flushText(box, extra);
          const colors = boxColors(segment.tone, this.#look);
          const outer = this.#look;
          const outside = this.#pad;
          this.#pad = 10;
          this.#look = panelLook(outer, colors);
          this.segments(segment.inner, box, room, {}, numbered);
          this.flushText(box, { ...extra, color: hex(colors.text), fill: { color: hex(colors.fill) }, shape: 'roundRect', rectRadius: 0.12 }, this.#pad);
          this.#pad = outside;
          this.#look = outer;
          break;
        }
      }
    }
  }

  /** A column's segments flowed down a box, set smaller when they wouldn't fit it otherwise. */
  flow(segments: readonly Segment[], box: Box, options: FlowOptions & { numbered?: boolean } = {}): void {
    const fits = (factor: number): boolean => new SlideWriter(NOWHERE, this.#look, this.#pictures, this.#charts, [], this.#align).#fill(segments, { ...box }, options, factor);
    this.#fill(segments, box, options, SMALLER.find(fits) ?? SMALLER.at(-1) ?? 1);
  }

  /** Segments flowed down a box, pictures sharing the room left; whether they all fit it. */
  #fill(segments: readonly Segment[], box: Box, options: FlowOptions & { numbered?: boolean }, factor: number): boolean {
    this.#factor = factor;
    this.#size = this.scaled((options.size ?? 22) * factor);
    const nodes = segments.flatMap((segment) => (segment.kind === 'flow' || segment.kind === 'callout' ? segment.nodes : []));
    const pictures = nodes.filter((node) => (node.type === 'code' && (node.lang === 'mermaid' || node.lang === 'widget')) || (node.type === 'paragraph' && node.children.length === 1 && node.children[0]?.type === 'image')).length;
    // pictures leave some room for the text beside them, when there is any
    const room = (box.bottom - box.y) * (pictures > 0 && nodes.length > pictures ? 0.8 : 1) / Math.max(1, pictures);
    this.#quoteColor = options.quote === true ? this.#look.text : this.#look.dim;
    this.segments(segments, box, room, options.extra ?? {}, options.numbered === true);
    this.flushText(box, options.extra ?? {});
    // what was placed last left its gap under it
    return !this.#over && box.y - 0.15 <= box.bottom + OVER;
  }
}

/** A picture placed over an area, covering it (cropped) or contained in it. */
function placePicture(slide: Slide, picture: Picture | { problem: string } | undefined, area: { x: number; y: number; w: number; h: number }, fit: 'cover' | 'contain', alt: string): void {
  if (picture === undefined || 'problem' in picture) { return; }
  const aspect = picture.height / Math.max(1, picture.width);
  if (fit === 'contain') {
    const w = Math.min(area.w, area.h / aspect);
    const h = w * aspect;
    slide.addImage({ data: picture.data, altText: alt, x: area.x + (area.w - w) / 2, y: area.y + (area.h - h) / 2, w, h });
    return;
  }
  const w = Math.max(area.w, area.h / aspect);
  slide.addImage({ data: picture.data, altText: alt, x: area.x, y: area.y, w, h: w * aspect, sizing: { type: 'cover', w: area.w, h: area.h } });
}

/** What a PowerPoint export is given beside the slides: the logo and the charts read as tables. */
export interface PptxOptions {
  readonly logo?: ReadPicture | undefined;
  readonly charts?: SheetCharts | undefined;
}

/** A deck as a PowerPoint file, and what it couldn't carry. */
export async function deckPptx(front: DeckFront, title: string, made: readonly MadeSlide[], options: PptxOptions = {}): Promise<{ bytes: Uint8Array; notes: string[] }> {
  const deckLook = lookOf(front);
  const size = SLIDE_SIZES[front.size];
  const pptx = new PptxGenJS();
  pptx.layout = front.size === '4:3' ? 'LAYOUT_4x3' : 'LAYOUT_WIDE';
  pptx.title = title;
  if (front.author !== undefined) { pptx.author = front.author; }
  pptx.theme = { headFontFace: deckLook.heading.ppt, bodyFontFace: deckLook.font.ppt };
  const width = size.width * IN;
  const height = size.height * IN;
  const mx = MARGIN.x * IN;
  const top = MARGIN.top * IN;
  const bottom = height - MARGIN.bottom * IN;
  const cw = width - 2 * mx;
  const backgrounds = new Map<string, PptxGenJS.BackgroundProps>();
  const background = async (fill: Fill): Promise<PptxGenJS.BackgroundProps> => {
    const key = fill.kind === 'solid' ? fill.color : `${fill.from}-${fill.to}`;
    let found = backgrounds.get(key);
    if (found === undefined) {
      found = fill.kind === 'solid' ? { color: hex(fill.color) } : { data: await gradientPicture(fill, Math.round(size.width * 2), Math.round(size.height * 2)) };
      backgrounds.set(key, found);
    }
    return found;
  };
  // the masters: the deck's background with its brand (footer, number, logo), and the same without for title slides
  const logo = options.logo === undefined || front.logo === undefined ? undefined : await pictureOf(front.logo, options.logo);
  const objects: NonNullable<PptxGenJS.SlideMasterProps['objects']> = [];
  let logoWidth = 0;
  const drawnLogo: PptxGenJS.ImageProps[] = [];
  if (logo !== undefined && !('problem' in logo)) {
    const h = LOGO_HEIGHT * IN;
    logoWidth = h * (logo.width / Math.max(1, logo.height));
    const [v, side] = front.logoAt.split('-');
    drawnLogo.push({ data: logo.data, altText: slotPicture(front.logo ?? '') ?? 'Logo', x: side === 'left' ? mx : width - mx - logoWidth, y: v === 'top' ? 12 * IN : height - 12 * IN - h, w: logoWidth, h });
  }
  objects.push(...drawnLogo.map((image) => ({ image })));
  const footers = (look: Look): Array<{ text: string; options: TextOptions }> => {
    if (front.footer === undefined) { return []; }
    const shift = logo !== undefined && front.logoAt === 'bottom-left' ? logoWidth + 0.15 : 0;
    return [{ text: front.footer, options: { x: mx + shift, y: height - 0.42, w: cw * 0.7 - shift, h: 0.3, fontSize: Math.round(11 * look.scale), fontFace: look.font.ppt, color: hex(look.dim), margin: 0, valign: 'middle' } }];
  };
  objects.push(...footers(deckLook).map((text) => ({ text })));
  const deckBackground = await background(deckLook.fill);
  const numberRight = logo !== undefined && front.logoAt === 'bottom-right' ? logoWidth + 0.15 : 0;
  const slideNumber = (look: Look): PptxGenJS.SlideNumberProps => ({ x: width - mx - 0.6 - numberRight, y: height - 0.42, w: 0.6, h: 0.3, fontSize: Math.round(10 * look.scale), fontFace: look.font.ppt, color: hex(look.dim), align: 'right' });
  pptx.defineSlideMaster({ title: 'DECK', background: deckBackground, objects, ...(front.numbers ? { slideNumber: slideNumber(deckLook) } : {}) });
  pptx.defineSlideMaster({ title: 'DECK_PLAIN', background: deckBackground });
  const seen: string[] = [];
  const charts = options.charts ?? new Map();
  for (const one of made) {
    const design = one.design;
    const look = designLook(deckLook, design);
    const brand = branded(front, one.slide);
    // a master is under everything on its slide and in the deck's colours: a slide with a picture over its background,
    // or a look of its own, has the brand on the slide instead
    const own = design.fill !== undefined || design.color !== undefined || design.backdrop !== undefined || design.split !== undefined;
    const slide = pptx.addSlide({ masterName: brand && !own ? 'DECK' : 'DECK_PLAIN' });
    if (design.fill !== undefined) { slide.background = await background(design.fill); }
    const pictures = await picturesOf(one);
    if (design.backdrop !== undefined) {
      placePicture(slide, pictures.images.get(design.backdrop.url), { x: 0, y: 0, w: width, h: height }, design.backdrop.fit, design.backdrop.alt);
      if (design.dim > 0) { slide.addShape('rect', { x: 0, y: 0, w: width, h: height, fill: { color: '000000', transparency: Math.round((1 - design.dim) * 100) }, line: { type: 'none' } }); }
    }
    const span = textSpan(front.size, design);
    if (design.split !== undefined) {
      const w = width * design.split.share;
      placePicture(slide, pictures.images.get(design.split.url), { x: design.split.side === 'left' ? 0 : width - w, y: 0, w, h: height }, design.split.fit, design.split.alt);
    }
    if (brand && own) {
      for (const image of drawnLogo) { slide.addImage(image); }
      for (const footer of footers(look)) { slide.addText(footer.text, footer.options); }
      if (front.numbers) { slide.slideNumber = slideNumber(look); }
    }
    const x0 = mx + span.offset * IN;
    const w0 = span.width * IN;
    const writer = new SlideWriter(slide, look, pictures, charts, seen, design.align);
    const titleRuns = design.title === undefined ? [] : writer.runs(design.title.children);
    const body = design.columns.flat();
    const layout = one.slide.layout;
    const align = design.align;
    const titleColor = hex(titleOn(look, design.color));
    if (layout === 'title' || layout === 'title-image' || layout === 'big-number') {
      const big = layout === 'big-number';
      if (titleRuns.length > 0) {
        const face = big && titleRuns.some(({ text }) => /\d/.test(text ?? '')) ? look.heading.pptNumber ?? look.heading.ppt : look.heading.ppt;
        const title = fitTitle(titleRuns, face, writer.scaled(big ? 110 : 44), w0, height / 2 - 0.2);
        const h = Math.max(big ? writer.scaled(110) * 1.3 * IN : 1.2, title.h);
        slide.addText(titleRuns, {
          objectName: TITLE_NAME, x: x0, y: height / 2 - h, w: w0, h, fontSize: title.points, bold: true, fontFace: face,
          color: big ? titleColor : hex(look.text), align, valign: 'bottom', margin: 0,
        });
      }
      writer.flow(body, { x: x0, y: height / 2 + 0.15, w: w0, bottom }, { size: big ? 26 : 24, extra: { align, color: hex(look.dim) } });
    } else if (layout === 'section') {
      slide.addShape('rect', { x: x0, y: height / 2 - 1, w: 0.09, h: 2, fill: { color: hex(look.accent) }, line: { color: hex(look.accent) } });
      if (titleRuns.length > 0) {
        const title = fitTitle(titleRuns, look.heading.ppt, writer.scaled(40), w0 - 0.35, height / 2 - 0.2);
        const h = Math.max(1.1, title.h);
        slide.addText(titleRuns, { objectName: TITLE_NAME, x: x0 + 0.35, y: height / 2 + 0.1 - h, w: w0 - 0.35, h, fontSize: title.points, bold: true, fontFace: look.heading.ppt, color: hex(look.text), valign: 'bottom', margin: 0 });
      }
      writer.flow(body, { x: x0 + 0.35, y: height / 2 + 0.15, w: w0 - 0.35, bottom }, { size: 22, extra: { color: hex(look.dim) } });
    } else {
      let y = top;
      if (titleRuns.length > 0) {
        // a long title wraps, and the body starts under its last line
        const title = fitTitle(titleRuns, look.heading.ppt, writer.scaled(32), w0, height * 0.35);
        const h = title.h + 0.05;
        slide.addText(titleRuns, { objectName: TITLE_NAME, x: x0, y: top, w: w0, h, fontSize: title.points, bold: true, fontFace: look.heading.ppt, color: titleColor, valign: 'top', margin: 0, align });
        y = top + h + 0.15;
      }
      const columns = columnCount(layout);
      if (columns > 1) {
        const each = (w0 - GUTTER * IN * (columns - 1)) / columns;
        for (let index = 0; index < columns; index += 1) {
          const segments = index === columns - 1 ? design.columns.slice(index).flat() : design.columns[index] ?? [];
          const x = x0 + index * (each + GUTTER * IN);
          if (layout === 'comparison') {
            comparisonColumn(slide, writer, segments, { x, y, w: each, bottom }, look);
          } else {
            writer.flow(segments, { x, y, w: each, bottom });
          }
        }
      } else if (layout === 'quote') {
        writer.flow(body, { x: x0 + w0 * 0.075, y: Math.max(y, height / 2 - 1.2), w: w0 * 0.85, bottom }, { size: 28, quote: true, extra: { italic: true, align: 'center' } });
      } else {
        writer.flow(body, { x: x0, y, w: w0, bottom }, { numbered: layout === 'agenda', ...(layout === 'agenda' ? { size: 24 } : {}) });
      }
    }
    if (one.slide.notes !== '') { slide.addNotes(one.slide.notes); }
  }
  const written = await pptx.write({ outputType: 'uint8array' });
  if (!(written instanceof Uint8Array)) { throw new Error('pptxgenjs gave no bytes.'); }
  const out = tidyPptx(written, deckLook, { x: mx, y: top, w: cw, h: deckLook.scale * 32 * 1.2 * IN + 0.05 });
  const notes: string[] = [];
  if (seen.includes('maths')) { notes.push('PowerPoint holds the maths as its LaTeX text.'); }
  const swapped = [...new Set([deckLook.font, deckLook.heading])].map((face: FontFace) => `${face.ppt} for ${face.name}`);
  notes.push(`The PowerPoint file uses fonts every Office has: ${swapped.join(', ')}.`);
  if (made.some((one) => one.design.fill?.kind === 'gradient') || deckLook.fill.kind === 'gradient') { notes.push('PowerPoint holds gradient backgrounds as pictures.'); }
  if (logo !== undefined && 'problem' in logo) { notes.push(logo.problem); }
  return { bytes: out, notes };
}

/** A comparison column: a header band (its first heading) over a muted panel holding the rest. */
function comparisonColumn(slide: Slide, writer: SlideWriter, segments: readonly Segment[], box: Box, look: Look): void {
  const first = segments[0];
  const head = first?.kind === 'flow' && first.nodes[0]?.type === 'heading' ? first.nodes[0] : undefined;
  const rest: Segment[] = head === undefined || first?.kind !== 'flow' ? [...segments] : [{ kind: 'flow', nodes: first.nodes.slice(1) }, ...segments.slice(1)];
  slide.addShape('roundRect', { x: box.x, y: box.y, w: box.w, h: box.bottom - box.y, fill: { color: hex(look.code) }, line: { type: 'none' }, rectRadius: 0.1 });
  let y = box.y + 0.12;
  if (head !== undefined) {
    // on the accent band a link keeps the band's text colour
    const runs = writer.runs(head.children, { bold: true }).map((run): TextProps => ({ ...run, options: { ...run.options, color: hex(look.onAccent) } }));
    const title = fitTitle(runs, look.heading.ppt, writer.scaled(20), box.w - 0.24 - 12 * IN, 1.2);
    const h = Math.max(0.55, title.h + 12 * IN);
    slide.addText(runs, { x: box.x + 0.12, y, w: box.w - 0.24, h, fill: { color: hex(look.accent) }, color: hex(look.onAccent), fontSize: title.points, fontFace: look.heading.ppt, margin: 6, shape: 'roundRect', rectRadius: 0.08, valign: 'middle' });
    y += h + 0.15;
  }
  writer.flow(rest, { x: box.x + 0.18, y, w: box.w - 0.36, bottom: box.bottom - 0.1 }, { size: 20 });
}
