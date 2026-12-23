// eslint-disable-next-line @typescript-eslint/triple-slash-reference -- pdf.js's worker has no types; this file declares it for every program that compiles this one
/// <reference path="./pdfjs-worker.d.ts" />
/**
 * Pdfs to the text of each page, with Mozilla's pdf.js (`pdfjs-dist`). It only reads text: no fonts are loaded, no
 * pictures drawn, no forms or scripts run. A page with no text on it (a scan) is empty.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type * as PdfJs from 'pdfjs-dist';
import { DocumentError, type DocumentBudget } from './limits.ts';

/** A pdf's pages as text, and its title when it has one. */
export interface PdfText {
  readonly pages: readonly string[];
  readonly title?: string;
}

/** pdf.js, loaded for the first pdf. Its worker's code runs in this process (big files are read on a hub worker already). */
let engine: Promise<typeof PdfJs> | undefined;
function pdfjs(): Promise<typeof PdfJs> {
  engine ??= Promise.all([import('pdfjs-dist/legacy/build/pdf.mjs'), import('pdfjs-dist/legacy/build/pdf.worker.mjs')]).then(([loaded]) => loaded);
  return engine;
}

/**
 * Where pdf.js's character maps are, which some Chinese, Japanese and Korean pdfs name instead of carrying them. A
 * system built into one file doesn't have them: the text in those fonts is missing there.
 */
function characterMaps(): { cMapUrl?: string; cMapPacked?: boolean } {
  try {
    return { cMapUrl: `${join(dirname(fileURLToPath(import.meta.resolve('pdfjs-dist/package.json'))), 'cmaps')}/`, cMapPacked: true };
  } catch {
    return {};
  }
}

/** A piece of a page's text: where it is (`transform`) and whether a line ends after it. */
interface TextPiece {
  readonly str: string;
  readonly transform: readonly number[];
  readonly hasEOL: boolean;
}

/**
 * A page's text: a new line where a piece ends one, or where the next is on another baseline. A blank piece is never
 * its own line: pdf.js places it where the text after it starts.
 */
function pageText(pieces: readonly TextPiece[]): string {
  let text = '';
  let baseline: number | undefined;
  let ended = false;
  for (const piece of pieces) {
    if (piece.str.trim() === '') {
      if (!ended) { text += piece.str; }
      ended ||= piece.hasEOL;
      continue;
    }
    const y = piece.transform[5];
    if (text !== '' && (ended || y !== baseline)) { text += '\n'; }
    text += piece.str;
    baseline = y;
    ended = piece.hasEOL;
  }
  return text.split('\n').map((line) => line.trimEnd()).join('\n').trim();
}

/** Why pdf.js couldn't open a pdf, for the person who added it. */
function problemOf(error: unknown): Error {
  if (error instanceof DocumentError) { return error; }
  if (error instanceof Error && error.name === 'PasswordException') { return new DocumentError('It is protected with a password: save a copy without one.', { cause: error }); }
  return new DocumentError(`It is damaged, or isn't a pdf: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
}

/** `work`, or a refusal once the document's time is up. */
async function within<T>(work: Promise<T>, budget: DocumentBudget): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, fail) => { timer = setTimeout(() => { fail(budget.late()); }, budget.left); });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The title a pdf gives itself, when it does. */
async function titleOf(pdf: PdfJs.PDFDocumentProxy): Promise<string> {
  try {
    const { info } = await pdf.getMetadata();
    return 'Title' in info && typeof info.Title === 'string' ? info.Title.trim() : '';
  } catch {
    return '';
  }
}

/** One page's text. A damaged page is empty, so the rest of the pdf still reads. */
async function readPage(pdf: PdfJs.PDFDocumentProxy, number: number): Promise<string> {
  try {
    const page = await pdf.getPage(number);
    const { items } = await page.getTextContent();
    page.cleanup();
    return pageText(items.flatMap((item) => ('str' in item ? [item] : [])));
  } catch {
    return '';
  }
}

/** Read a pdf's text, page by page. */
export async function readPdf(bytes: Uint8Array, budget: DocumentBudget): Promise<PdfText> {
  const { getDocument, VerbosityLevel } = await pdfjs();
  const task = getDocument({
    // pdf.js takes the memory it is given, so it gets a copy
    data: new Uint8Array(bytes), verbosity: VerbosityLevel.ERRORS, ...characterMaps(),
    disableFontFace: true, useSystemFonts: false, useWorkerFetch: false, useWasm: false, enableXfa: false, isOffscreenCanvasSupported: false, isImageDecoderSupported: false,
  });
  try {
    const pdf = await within(task.promise, budget);
    if (pdf.numPages > budget.limits.pages) { throw new DocumentError(`It has more than ${budget.limits.pages.toLocaleString('en-US')} pages: split it into smaller files.`); }
    const title = await within(titleOf(pdf), budget);
    const pages: string[] = [];
    for (let number = 1; number <= pdf.numPages; number += 1) {
      budget.tick();
      const text = await within(readPage(pdf, number), budget);
      budget.text(text.length);
      pages.push(text);
    }
    return { pages, ...(title === '' ? {} : { title }) };
  } catch (error) {
    // a caller who stopped waiting hears that, not that the pdf is damaged
    budget.tick();
    throw problemOf(error);
  } finally {
    await task.destroy();
  }
}
