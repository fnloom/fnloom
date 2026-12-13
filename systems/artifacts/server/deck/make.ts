/**
 * A deck's files: PDF and PNG slides through Typst, an editable PowerPoint file through pptxgenjs, one self-contained
 * HTML file, and its Markdown. Each slide's embeds (diagrams, widgets frozen with when their data was read, pictures
 * from their resources) are made once through the documents' own pipeline and sized to the room the layout gives.
 */
import type { ParsedDoc } from '../markdown/parse.ts';
import { parseDoc } from '../markdown/parse.ts';
import type { Asset, DocAssets } from '../markdown/typst.ts';
import { makeEmbeds, MIMES, pictureSize, type Embeds, type Made, type Outside } from '../pipeline.ts';
import { compileTypst, svgToPng } from '../render/offload.ts';
import { shadowName, type TypstOutput } from '../render/typst.ts';
import { deckHtml } from './html.ts';
import { parseDeck, type DeckFront, type Slide } from './parse.ts';
import { deckPptx } from './pptx.ts';
import { deckTypst, embedsIn, pictureBudget, slideParts } from './typst.ts';

/** The formats a deck exports to. */
export type DeckFormat = 'pdf' | 'pptx' | 'png' | 'html' | 'md';

/** Pixels to points. */
const PT = 0.75;

const encoder = new TextEncoder();

/** The pictures Typst reads, by type, with their extension. */
const PICTURES: ReadonlyMap<string, string> = new Map([['image/png', 'png'], ['image/jpeg', 'jpg'], ['image/gif', 'gif'], ['image/svg+xml', 'svg'], ['image/webp', 'webp']]);

/** One slide with its parse and embeds, made once for every format. */
export interface MadeSlide {
  readonly slide: Slide;
  readonly doc: ParsedDoc;
  readonly embeds: Embeds;
}

/** Make every slide's embeds. */
export async function makeSlides(slides: readonly Slide[], outside: Outside): Promise<MadeSlide[]> {
  return Promise.all(slides.map(async (slide) => {
    const doc = parseDoc(slide.markdown);
    return { slide, doc, embeds: await makeEmbeds(doc, outside) };
  }));
}

/** The scale that fits a size into a budget, at most `most` (pictures never larger than they are; drawings a little). */
export function fit(size: { width: number; height: number }, budget: { width: number; height: number }, most = 1): number {
  return Math.min(most, budget.width / Math.max(1, size.width), budget.height / Math.max(1, size.height));
}

/** A slide's pictures for Typst: drawings as SVG (PDF) or PNG (pictures of slides), each sized to the room it gets. */
async function slideAssets(made: MadeSlide, front: DeckFront, raster: boolean, files: Map<string, Uint8Array>): Promise<DocAssets> {
  const map = (bytes: Uint8Array, ext: string): string => {
    const name = shadowName(bytes, ext);
    files.set(name, bytes);
    return name;
  };
  const found = embedsIn(made.doc);
  const titled = slideParts(made.slide, made.doc).title !== undefined;
  const budget = pictureBudget(made.slide.layout, front.size, titled, found.fences.length + found.images.length);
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
    if ('problem' in read) { images.set(url, { problem: `The picture ${url} could not be read: ${read.problem}` }); continue; }
    const ext = PICTURES.get(read.mime);
    if (ext === undefined) { images.set(url, { problem: `The picture ${url} is ${read.mime}, which slides can't hold: use PNG, JPEG, GIF, WebP or SVG.` }); continue; }
    const pixels = pictureSize(read.bytes, read.mime);
    const size = { width: pixels.width * PT, height: pixels.height * PT };
    const scale = fit(size, budget);
    images.set(url, { name: map(read.bytes, ext), width: size.width * scale, height: size.height * scale });
  }
  return { fences, images };
}

/** Compile the deck with Typst (`raster`: pictures as PNG, for pictures of slides). */
export async function compileDeck(front: DeckFront, made: readonly MadeSlide[], raster: boolean): Promise<TypstOutput & { problems: string[] }> {
  const files = new Map<string, Uint8Array>();
  const slides = await Promise.all(made.map(async (one) => ({ slide: one.slide, doc: one.doc, assets: await slideAssets(one, front, raster, files) })));
  const typst = deckTypst(front, slides);
  return { ...(await compileTypst(typst.source, files)), problems: typst.problems };
}

/** Make a file of a deck. `page` is the slide a PNG shows (1-based), `width` its width in pixels. */
export async function makeDeckFile(input: { title: string; source: string; format: DeckFormat; page?: number | undefined; width?: number | undefined }, outside: Outside): Promise<Made | { problem: string }> {
  const type = MIMES[input.format];
  const deck = parseDeck(input.source);
  const count = deck.slides.length;
  if (input.format === 'md') { return { bytes: encoder.encode(input.source), ...type, pages: count, notes: [] }; }
  const made = await makeSlides(deck.slides, outside);
  const notes = made.flatMap((one) => one.embeds.notes);
  const title = deck.front.title ?? input.title;
  if (input.format === 'html') { return { bytes: encoder.encode(deckHtml(deck.front, title, made)), ...type, pages: count, notes }; }
  if (input.format === 'pptx') {
    const pptx = await deckPptx(deck.front, title, made);
    return { bytes: pptx.bytes, ...type, pages: count, notes: [...notes, ...pptx.notes] };
  }
  const out = await compileDeck(deck.front, made, input.format === 'png');
  const all = [...notes, ...out.problems, ...out.warnings.map((warning) => warning.message)];
  if (input.format === 'pdf') { return { bytes: out.pdf, ...type, pages: out.pages, notes: all }; }
  const page = Math.min(Math.max(1, input.page ?? 1), out.svgs.length);
  const svg = out.svgs[page - 1];
  if (svg === undefined) { return { problem: 'The deck has no slides.' }; }
  const png = await svgToPng(svg, { width: input.width ?? 1280 });
  return { bytes: png.bytes, ...type, pages: out.pages, width: png.width, height: png.height, notes: all };
}
