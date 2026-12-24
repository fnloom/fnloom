/**
 * A deck's files: PDF and PNG slides through Typst, an editable PowerPoint file through pptxgenjs, one self-contained
 * HTML file, and its Markdown. Each slide's embeds (diagrams, widgets frozen with when their data was read, pictures
 * from their resources, its backdrop or split picture) are made once through the documents' own pipeline and sized
 * to the room the layout gives; the deck's logo is read once. A PowerPoint file's charts over sheet ranges are read
 * as tables, so they go in as editable charts.
 */
import type { ResultTable } from '@fnloom/core';
import type { z } from 'zod';
import { chartLook, type ChartLook } from '@fnloom/system-widgets';
import { pictureRoom } from '../../shared/deck-look.ts';
import { SheetChartFence, readWidgetFence } from '../../shared/embeds.ts';
import type { ParsedDoc } from '../markdown/parse.ts';
import { parseSlide, walkTree } from '../markdown/parse.ts';
import type { Asset, DocAssets } from '../markdown/typst.ts';
import { makeEmbeds, MIMES, pictureSize, type Embeds, type Made, type Outside } from '../pipeline.ts';
import { compileTypst, svgToPng } from '../render/offload.ts';
import { shadowName, type TypstOutput } from '../render/typst.ts';
import { chartGrounds, designLook, slideDesign, type SlideDesign } from './design.ts';
import { deckHtml } from './html.ts';
import { parseDeck, type DeckFront, type Slide } from './parse.ts';
import { deckPptx } from './pptx.ts';
import { deckTypst, flowPictures, lookOf, pictureBudget, textSpan, type DeckAssets, type PagePictures } from './typst.ts';

/** The formats a deck exports to. */
export type DeckFormat = 'pdf' | 'pptx' | 'png' | 'html' | 'md';

/** How a PowerPoint file holds charts over sheet ranges: editable charts, or pictures as everywhere else. */
export type DeckCharts = 'native' | 'picture';

/** Pixels to points. */
const PT = 0.75;

const encoder = new TextEncoder();

/** The pictures Typst reads, by type, with their extension. */
const PICTURES: ReadonlyMap<string, string> = new Map([['image/png', 'png'], ['image/jpeg', 'jpg'], ['image/gif', 'gif'], ['image/svg+xml', 'svg'], ['image/webp', 'webp']]);

/** A picture read from its resource, or why not. */
export type ReadPicture = { bytes: Uint8Array; mime: string } | { problem: string };

/** One slide with its parse, design and embeds, made once for every format. */
export interface MadeSlide {
  readonly slide: Slide;
  readonly doc: ParsedDoc;
  readonly design: SlideDesign;
  readonly embeds: Embeds;
}

/** A chart over a sheet range read as a table, by its fence's offset. */
export type SheetCharts = ReadonlyMap<number, SheetChart>;

/** A chart over a sheet range: its fence, the range read as a table, and its look as the widgets system draws it. */
export interface SheetChart {
  readonly fence: z.infer<typeof SheetChartFence>;
  readonly table: ResultTable;
  readonly look: ChartLook;
}

/** Make every slide's embeds, its charts in the colours of what they stand on, its backdrop and split pictures among its pictures. */
export async function makeSlides(front: DeckFront, slides: readonly Slide[], outside: Outside): Promise<MadeSlide[]> {
  return Promise.all(slides.map(async (slide) => {
    const doc = parseSlide(slide.markdown);
    const design = slideDesign(slide, doc);
    const embeds = await makeEmbeds(doc, outside, chartGrounds(design, designLook(lookOf(front), design), slide.layout === 'comparison'));
    for (const placed of [design.backdrop, design.split]) {
      if (placed !== undefined && !embeds.images.has(placed.url)) { embeds.images.set(placed.url, await outside.resource(placed.url)); }
    }
    return { slide, doc, design, embeds };
  }));
}

/** The scale that fits a size into a budget, at most `most` (pictures never larger than they are; drawings a little). */
export function fit(size: { width: number; height: number }, budget: { width: number; height: number }, most = 1): number {
  return Math.min(most, budget.width / Math.max(1, size.width), budget.height / Math.max(1, size.height));
}

/** A picture's size in points as a slide's flow draws it: its own words (w:, h:, fit), else fitted to the budget; never taller than `room`. */
export function placedSize(pixels: { width: number; height: number }, spec: { width?: number | undefined; height?: number | undefined; grow?: boolean | undefined } | undefined, budget: { width: number; height: number }, room = Number.POSITIVE_INFINITY): { width: number; height: number } {
  const size = { width: pixels.width * PT, height: pixels.height * PT };
  const aspect = size.height / Math.max(1, size.width);
  if (spec?.width !== undefined) { const width = Math.min(spec.width * PT, budget.width, room / Math.max(0.01, aspect)); return { width, height: width * aspect }; }
  if (spec?.height !== undefined) { const height = Math.min(spec.height * PT, room); const width = Math.min(height / Math.max(0.01, aspect), budget.width); return { width, height: width * aspect }; }
  const scale = fit(size, budget, spec?.grow === true ? Number.POSITIVE_INFINITY : 1);
  return { width: size.width * scale, height: size.height * scale };
}

/** A slide's pictures for Typst: drawings as SVG (PDF) or PNG (pictures of slides), each sized to the room it gets. */
async function slideAssets(made: MadeSlide, front: DeckFront, raster: boolean, files: Map<string, Uint8Array>): Promise<{ assets: DocAssets; pictures: PagePictures }> {
  const map = (bytes: Uint8Array, ext: string): string => {
    const name = shadowName(bytes, ext);
    files.set(name, bytes);
    return name;
  };
  const span = textSpan(front.size, made.design);
  const budget = pictureBudget(made.slide.layout, front.size, made.design.title !== undefined, flowPictures(made.design), span.width);
  const room = pictureRoom(lookOf(front).scale, made.design.title !== undefined) * PT;
  const fences = new Map<number, Asset>();
  for (const [offset, drawn] of made.embeds.fences) {
    if ('problem' in drawn) { fences.set(offset, drawn); continue; }
    const size = { width: drawn.width * PT, height: drawn.height * PT };
    // a diagram or chart may grow to half again its drawn size, so a small one is readable on a slide
    const scale = fit(size, { width: budget.width, height: budget.height - (drawn.caption === undefined ? 0 : 18) }, 1.5);
    const name = raster ? map((await svgToPng(drawn.svg, { width: Math.min(2400, Math.round(drawn.width * 2)) })).bytes, 'png') : map(encoder.encode(drawn.svg), 'svg');
    fences.set(offset, { name, width: size.width * scale, height: size.height * scale, ...(drawn.caption === undefined ? {} : { caption: drawn.caption }) });
  }
  const images = new Map<string, Asset>();
  for (const [url, read] of made.embeds.images) {
    const asset = await pictureAsset(url, read, map, raster);
    if ('problem' in asset) { images.set(url, asset); continue; }
    const size = placedSize({ width: asset.width / PT, height: asset.height / PT }, made.design.sizes.get(url), budget, room);
    images.set(url, { ...asset, ...size });
  }
  const placed = (url: string | undefined): Asset | undefined => (url === undefined ? undefined : images.get(url));
  const backdrop = placed(made.design.backdrop?.url);
  const split = placed(made.design.split?.url);
  return { assets: { fences, images }, pictures: { ...(backdrop === undefined ? {} : { backdrop }), ...(split === undefined ? {} : { split }) } };
}

/**
 * A picture mapped for Typst at its own size in points, or why it can't be. For pictures of slides (`raster`) an SVG
 * goes in as PNG, since Typst draws an embedded SVG's text there without fonts.
 */
async function pictureAsset(url: string, read: ReadPicture, map: (bytes: Uint8Array, ext: string) => string, raster: boolean): Promise<Asset> {
  if ('problem' in read) { return { problem: `The picture ${url} could not be read: ${read.problem}` }; }
  const ext = PICTURES.get(read.mime);
  if (ext === undefined) { return { problem: `The picture ${url} is ${read.mime}, which slides can't hold: use PNG, JPEG, GIF, WebP or SVG.` }; }
  const pixels = pictureSize(read.bytes, read.mime);
  if (raster && ext === 'svg') {
    const png = await svgToPng(new TextDecoder().decode(read.bytes), { width: Math.min(2400, Math.round(pixels.width * 2)) });
    return { name: map(png.bytes, 'png'), width: pixels.width * PT, height: pixels.height * PT };
  }
  return { name: map(read.bytes, ext), width: pixels.width * PT, height: pixels.height * PT };
}

/** Compile the deck with Typst (`raster`: pictures as PNG, for pictures of slides). */
export async function compileDeck(front: DeckFront, made: readonly MadeSlide[], raster: boolean, logo?: ReadPicture): Promise<TypstOutput & { problems: string[] }> {
  const files = new Map<string, Uint8Array>();
  const map = (bytes: Uint8Array, ext: string): string => {
    const name = shadowName(bytes, ext);
    files.set(name, bytes);
    return name;
  };
  const slides = await Promise.all(made.map(async (one) => ({ slide: one.slide, doc: one.doc, design: one.design, ...(await slideAssets(one, front, raster, files)) })));
  const deck: DeckAssets = logo === undefined || front.logo === undefined ? {} : { logo: await pictureAsset(front.logo, logo, map, raster) };
  const typst = deckTypst(front, slides, deck);
  return { ...(await compileTypst(typst.source, files)), problems: typst.problems };
}

/** Read the tables behind a deck's charts over sheet ranges (for editable PowerPoint charts); a failure leaves a picture. */
async function sheetCharts(made: readonly MadeSlide[], outside: Outside, notes: string[]): Promise<SheetCharts> {
  const out = new Map<number, SheetChart>();
  const read = outside.sheetTable?.bind(outside);
  if (read === undefined) { return out; }
  for (const one of made) {
    for (const node of walkTree(one.doc.tree)) {
      if (node.type !== 'code' || node.lang !== 'widget') { continue; }
      let json: unknown;
      try { json = JSON.parse(node.value); } catch { continue; }
      const fence = SheetChartFence.safeParse(json);
      if (!fence.success) { continue; }
      const table = await read(fence.data.sheet, fence.data.range);
      if ('problem' in table) { notes.push(`The chart over ${fence.data.range} went in as a picture: ${table.problem}`); continue; }
      const embed = readWidgetFence(node.value);
      const visual = embed.ok && 'spec' in embed.embed ? embed.embed.spec.visuals[0] : undefined;
      if (visual === undefined) { continue; }
      // the series a chart draws: every value column (a pie its first)
      const series = Math.max(1, table.columns.length - 1);
      out.set(node.position?.start.offset ?? -1, { fence: fence.data, table, look: chartLook(visual, series) });
    }
  }
  return out;
}

/** Make a file of a deck. `page` is the slide a PNG shows (1-based), `width` its width in pixels. */
export async function makeDeckFile(input: { title: string; source: string; format: DeckFormat; page?: number | undefined; width?: number | undefined; charts?: DeckCharts | undefined }, outside: Outside): Promise<Made | { problem: string }> {
  const type = MIMES[input.format];
  const deck = parseDeck(input.source);
  const count = deck.slides.length;
  if (input.format === 'md') { return { bytes: encoder.encode(input.source), ...type, pages: count, notes: [] }; }
  const made = await makeSlides(deck.front, deck.slides, outside);
  const logo = deck.front.logo === undefined ? undefined : await outside.resource(deck.front.logo);
  const notes = made.flatMap((one) => one.embeds.notes);
  if (logo !== undefined && 'problem' in logo) { notes.push(`The logo ${deck.front.logo ?? ''} could not be read: ${logo.problem}`); }
  const title = deck.front.title ?? input.title;
  if (input.format === 'html') { return { bytes: encoder.encode(deckHtml(deck.front, title, made, logo)), ...type, pages: count, notes }; }
  if (input.format === 'pptx') {
    const charts = input.charts === 'picture' ? new Map() : await sheetCharts(made, outside, notes);
    const pptx = await deckPptx(deck.front, title, made, { logo, charts });
    return { bytes: pptx.bytes, ...type, pages: count, notes: [...notes, ...pptx.notes] };
  }
  const out = await compileDeck(deck.front, made, input.format === 'png', logo);
  const all = [...notes, ...out.problems, ...out.warnings.map((warning) => warning.message)];
  if (input.format === 'pdf') { return { bytes: out.pdf, ...type, pages: out.pages, notes: all }; }
  const page = Math.min(Math.max(1, input.page ?? 1), out.svgs.length);
  const svg = out.svgs[page - 1];
  if (svg === undefined) { return { problem: 'The deck has no slides.' }; }
  const png = await svgToPng(svg, { width: input.width ?? 1280 });
  return { bytes: png.bytes, ...type, pages: out.pages, width: png.width, height: png.height, notes: all };
}

