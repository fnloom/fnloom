/**
 * A document's sections or pages, or a deck's slides, as an eval's items: their text, or a picture of each as it is
 * exported. Sections, pages and slides are counted from 1 as the outlines count them; what has nothing on it isn't an
 * item. Pictures are drawn only when they are sent, and known by their drawing, so an unchanged page isn't asked about
 * again.
 */
import type { InputProblem } from '@fnloom/core';
import { createDocumentRegistry } from '@fnloom/sdk/server/documents';
import { compileDeck, makeSlides } from '../deck/make.ts';
import { parseDeck, type Slide } from '../deck/parse.ts';
import { parseDoc, ROOT_SECTION } from '../markdown/parse.ts';
import { compileDoc, makeEmbeds, type Outside } from '../pipeline.ts';
import { svgToPng } from '../render/offload.ts';
import { hashOf } from './memory.ts';
import type { Item } from './types.ts';

/** What of a document is looked at one by one. */
export type DocItems = 'page-image' | 'page' | 'section';
/** What of a deck is looked at one by one. */
export type DeckItems = 'slide-image' | 'slide';

/** The width a page's or slide's picture is sent with, in pixels: its text reads, and it takes few tokens. */
const [PAGE_WIDTH, SLIDE_WIDTH] = [1000, 1120];

/** The items and how many of the range had nothing on them. */
export interface PageItems {
  readonly items: Item[];
  readonly blank: number;
  /** What could not be drawn on the pictures, which the judge doesn't see. */
  readonly notes: readonly string[];
}

export interface Span { readonly start?: number | undefined; readonly end?: number | undefined }

/** The part of a list from `start` to `end`, both counted from 1 and included; or why there is none. */
export function spanOf<T>(all: readonly T[], span: Span, one: string): readonly T[] | InputProblem {
  const from = span.start ?? 1;
  const to = Math.min(span.end ?? all.length, all.length);
  if (all.length === 0) { return { path: 'id', message: `It has no ${one}s.` }; }
  if (from > all.length) { return { path: 'start', message: `It has only ${String(all.length)} ${one}${all.length === 1 ? '' : 's'}.` }; }
  return to < from ? { path: 'end', message: `end (${String(span.end)}) is before start (${String(from)}).` } : all.slice(from - 1, to);
}

/** Pictures as items, each drawn from its SVG once it is sent. */
function pictured(pages: ReadonlyArray<{ at: string; text: string; svg: string }>, width: number): Item[] {
  return pages.map(({ at, text, svg }) => ({ at, text, key: hashOf(svg), picture: { mime: 'image/png', bytes: async () => (await svgToPng(svg, { width })).bytes } }));
}

/** What didn't get drawn, each thing once. */
const noted = (...notes: ReadonlyArray<readonly string[]>): string[] => [...new Set(notes.flat())].slice(0, 10);

/** A document's sections: each with its own text, not that of the sections under it. */
function sections(source: string, span: Span): PageItems | InputProblem {
  const doc = parseDoc(source);
  const some = doc.sections.length === 0 ? [] : spanOf(doc.sections, span, 'section');
  if ('message' in some) { return some; }
  const items: Item[] = [];
  let blank = 0;
  // what stands before the first heading is part of the whole document, but no section of its outline
  const intro = source.slice(doc.bodyStart, doc.sections[0]?.start ?? source.length).trim();
  if (span.start === undefined && intro !== '') { items.push({ at: ROOT_SECTION, text: intro, key: hashOf(intro) }); }
  for (const section of some) {
    if (source.slice(section.headingEnd, section.ownEnd).trim() === '') { blank += 1; continue; }
    const text = source.slice(section.start, section.ownEnd).trim();
    items.push({ at: section.key, text, key: hashOf(text) });
  }
  return { items, blank, notes: [] };
}

/** A document's pages as they are printed: their text, or a picture of each. */
async function pages(source: string, pictures: boolean, span: Span, outside: Outside, signal: AbortSignal): Promise<PageItems | InputProblem> {
  const doc = parseDoc(source);
  const embeds = await makeEmbeds(doc, outside);
  const out = await compileDoc(doc, embeds, pictures);
  const notes = pictures ? noted(embeds.notes, out.problems) : [];
  const texts = pictures ? [] : await pageTexts(out.pdf, signal);
  const all = Array.from({ length: out.pages }, (_, index) => index);
  const some = spanOf(all, span, 'page');
  if ('message' in some) { return some; }
  if (pictures) {
    return { items: pictured(some.flatMap((index) => { const svg = out.svgs[index]; return svg === undefined ? [] : [{ at: `page ${String(index + 1)}`, text: `page ${String(index + 1)} of ${String(out.pages)}`, svg }]; }), PAGE_WIDTH), blank: 0, notes };
  }
  const items = some.flatMap((index): Item[] => { const text = (texts[index] ?? '').trim(); return text === '' ? [] : [{ at: `page ${String(index + 1)}`, text, key: hashOf(text) }]; });
  return { items, blank: some.length - items.length, notes };
}

/** The text of a PDF's pages. */
async function pageTexts(pdf: Uint8Array, signal: AbortSignal): Promise<readonly string[]> {
  const read = await createDocumentRegistry().convertSource({ location: 'document.pdf', name: 'document.pdf', input: pdf, type: 'pdf' }, { signal });
  return read !== undefined && read.kind === 'pages' ? read.pages : [];
}

/** A document's items, or why there are none. */
export async function docItems(source: string, kind: DocItems, span: Span, outside: Outside, signal: AbortSignal): Promise<PageItems | InputProblem> {
  return kind === 'section' ? sections(source, span) : pages(source, kind === 'page-image', span, outside, signal);
}

/** What a slide is called in results: its place and its id. */
const slideAt = (slide: Slide): string => `slide ${String(slide.index + 1)} (${slide.id})`;

/** A deck's items, or why there are none. */
export async function deckItems(source: string, kind: DeckItems, span: Span, outside: Outside): Promise<PageItems | InputProblem> {
  const deck = parseDeck(source);
  const some = spanOf(deck.slides, span, 'slide');
  if ('message' in some) { return some; }
  if (kind === 'slide') {
    const items = some.flatMap((slide): Item[] => {
      const text = [slide.markdown.trim(), slide.notes.trim() === '' ? '' : `Speaker notes: ${slide.notes.trim()}`].filter((part) => part !== '').join('\n\n');
      return text === '' ? [] : [{ at: slideAt(slide), text, key: hashOf(text) }];
    });
    return { items, blank: some.length - items.length, notes: [] };
  }
  // the whole deck is set, so slide numbers are right
  const made = await makeSlides(deck.front, deck.slides, outside);
  const logo = deck.front.logo === undefined ? undefined : await outside.resource(deck.front.logo);
  const out = await compileDeck(deck.front, made, true, logo);
  const drawn = some.flatMap((slide) => { const svg = out.svgs[slide.index]; return svg === undefined ? [] : [{ at: slideAt(slide), text: `slide ${String(slide.index + 1)} of ${String(deck.slides.length)}`, svg }]; });
  return { items: pictured(drawn, SLIDE_WIDTH), blank: 0, notes: noted(made.flatMap((one) => one.embeds.notes), out.problems) };
}
