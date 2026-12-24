/**
 * From a source to files: a diagram drawn as SVG (the web system's browser first, the pure renderer for its types),
 * a document's embeds made (diagrams, widgets frozen with their data of now, pictures read from their resources), then
 * the document written as Typst (PDF, PNG pages), Word, HTML or Markdown, and a diagram as SVG, PNG, PDF or Mermaid.
 * What comes from outside (the browser, widgets, resources) is an `Outside` the caller gives, so tests fake it.
 */
import type { ResultTable } from '@fnloom/core';
import type { ChartGround } from '@fnloom/system-widgets';
import type { Code, Image, Root } from 'mdast';
import { readWidgetFence, widgetTitle, type WidgetEmbed } from '../shared/embeds.ts';
import { isOfficeTemplate, OFFICE_TEMPLATES, type ArtifactKind, type ExportFormat, type TemplateValue } from '../shared/types.ts';
import { browserOnly } from './check.ts';
import { ommlOf } from './markdown/omml.ts';
import { typstMaths } from './markdown/typst-maths.ts';
import { toDocx, mathKey, type DocxAssets, type DocxPicture } from './markdown/docx.ts';
import { codeKey, escapeHtml, toHtml, type HtmlAssets } from './markdown/html.ts';
import { parseDoc, walkTree, type ParsedDoc } from './markdown/parse.ts';
import { toPlainMarkdown } from './markdown/plain.ts';
import { toTypst, str, type Asset, type DocAssets } from './markdown/typst.ts';
import { drawsWithoutBrowser } from './mermaid/draw.ts';
import { colorCode, compileTypst, drawPure, svgToPng } from './render/offload.ts';
import { RenderTimedOut } from './render/pool.ts';
import { shadowName, TypstFailed, type CodePiece, type TypstOutput } from './render/typst.ts';
import { makeDeckFile } from './deck/make.ts';
import { makePageFile } from './page/make.ts';
import { Recent } from './recent.ts';
import { makeSheetFile } from './sheet/files.ts';
import { heldSlots, slotPicture, templateFile } from './office-template.ts';

/** An SVG drawing and its size in CSS pixels. */
export interface Drawing {
  readonly svg: string;
  readonly width: number;
  readonly height: number;
  readonly caption?: string;
  /** When its data was read, in words: kept beside a caption the document gives it. */
  readonly stamp?: string;
}

/** A drawing, or why there is none. */
export type Drawn = Drawing | { readonly problem: string };

/** A file made from an artifact. */
export interface Made {
  readonly bytes: Uint8Array;
  readonly mime: string;
  readonly ext: string;
  /** The pages it has (a document's PDF), for render's answer. */
  readonly pages?: number;
  readonly width?: number;
  readonly height?: number;
  /** What went wrong on the way without stopping it (a diagram drawn by the fallback, a widget left out). */
  readonly notes: string[];
}

/** What the pipeline needs from outside. */
export interface Outside {
  /** Mermaid drawn by the web system's browser: its SVG, a problem, or `undefined` when the browser isn't there. */
  browserMermaid(source: string): Promise<string | { problem: string } | undefined>;
  /** A widget drawn once as SVG by the widgets system (on white, or clear in the colours of a `ground`), with when its data was read. */
  widget(embed: WidgetEmbed, size: { width: number; height: number }, ground?: ChartGround): Promise<(Drawing & { readonly title: string; readonly readAt: number }) | { problem: string }>;
  /** A resource's bytes and type. */
  resource(uri: string): Promise<{ bytes: Uint8Array; mime: string } | { problem: string }>;
  /**
   * A page drawn by the web system's browser (PNG or PDF, no network): its bytes and console errors, a problem, or
   * `undefined` when the web system isn't there. Absent (tests of other kinds), pages can't be drawn.
   */
  page?(args: { html: string; width: number; height?: number; format: 'png' | 'pdf' }): Promise<{ bytes: Uint8Array; width: number; height: number; console: string[] } | { problem: string } | undefined>;
  /**
   * A range of a sheet artifact as a table (its first row naming the columns), for a deck's editable PowerPoint charts.
   * Absent, or a problem, the chart goes in as a picture.
   */
  sheetTable?(id: string, range: string): Promise<ResultTable | { problem: string }>;
}

/** The format's file type. */
export const MIMES: Readonly<Record<ExportFormat, { mime: string; ext: string }>> = {
  pdf: { mime: 'application/pdf', ext: 'pdf' },
  docx: { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', ext: 'docx' },
  html: { mime: 'text/html', ext: 'html' },
  md: { mime: 'text/markdown', ext: 'md' },
  png: { mime: 'image/png', ext: 'png' },
  svg: { mime: 'image/svg+xml', ext: 'svg' },
  mmd: { mime: 'text/vnd.mermaid', ext: 'mmd' },
  xlsx: { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ext: 'xlsx' },
  csv: { mime: 'text/csv', ext: 'csv' },
  json: { mime: 'application/json', ext: 'json' },
  pptx: { mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', ext: 'pptx' },
  dotx: { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.template', ext: 'dotx' },
  potx: { mime: 'application/vnd.openxmlformats-officedocument.presentationml.template', ext: 'potx' },
  xltx: { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.template', ext: 'xltx' },
};

const encoder = new TextEncoder();

/** A number attribute of the root `<svg>` tag (a plain number or px; not a percentage). */
function rootNumber(svg: string, name: string): number | undefined {
  const open = /<svg[^>]*>/.exec(svg)?.[0] ?? '';
  const value = new RegExp(`\\s${name}="([\\d.]+)(?:px)?"`).exec(open)?.[1];
  return value === undefined ? undefined : Number(value);
}

/** An SVG made safe and plain: no scripts, no event handlers, no outside references, and an explicit size from its viewBox. */
export function normalizeSvg(svg: string): Drawing {
  let clean = svg.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/\son[a-z]+="[^"]*"/gi, '').replace(/(href|src)="(?!#|data:)[^"]*"/gi, '$1="#"');
  if (!/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/.test(clean.slice(0, clean.indexOf('>') + 1))) { clean = clean.replace(/<svg/, '<svg xmlns="http://www.w3.org/2000/svg"'); }
  const open = /<svg[^>]*>/.exec(clean)?.[0] ?? '<svg>';
  const box = /\sviewBox="([^"]*)"/.exec(open)?.[1]?.split(/[\s,]+/).map(Number);
  const width = box?.[2] ?? rootNumber(clean, 'width') ?? 800;
  const height = box?.[3] ?? rootNumber(clean, 'height') ?? 600;
  const sized = open.replace(/\s(width|height)="[^"]*"/g, '').replace(/\sstyle="[^"]*max-width[^"]*"/, '').replace(/<svg/, `<svg width="${String(width)}" height="${String(height)}"`);
  return { svg: clean.replace(open, sized), width, height };
}

/** Draw a diagram: the web system's browser when it is there, else the pure renderer for the types it draws. */
export async function drawDiagram(source: string, outside: Outside, notes: string[] = []): Promise<Drawn> {
  const browser = await outside.browserMermaid(source).catch((error: unknown) => ({ problem: error instanceof Error ? error.message : String(error) }));
  if (typeof browser === 'string') { return normalizeSvg(browser); }
  if (drawsWithoutBrowser(source)) {
    try {
      if (browser !== undefined) { notes.push(`The web system's browser couldn't draw a diagram (${browser.problem}); it was drawn without it.`); }
      return normalizeSvg(await drawPure(source));
    } catch (error) {
      return { problem: `The diagram couldn't be drawn: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  return { problem: browser === undefined ? browserOnly(source) : `The web system's browser couldn't draw the diagram: ${browser.problem}` };
}

/** A document's embeds, made once for every format. */
export interface Embeds {
  readonly fences: Map<number, Drawn>;
  readonly images: Map<string, { bytes: Uint8Array; mime: string } | { problem: string }>;
  readonly maths: Array<{ tex: string; display: boolean }>;
  readonly notes: string[];
  /** Whether a widget is in it (its data is read now, so the file is never served from the cache). */
  readonly live: boolean;
}

/** When widget data was read, in words. */
function readWhen(at: number): string {
  return new Date(at).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

/** Make a document's embeds: draw its diagrams and widgets (each on the ground its place in the source has, when not white), read its pictures. */
export async function makeEmbeds(doc: ParsedDoc, outside: Outside, grounds?: ReadonlyMap<number, ChartGround>): Promise<Embeds> {
  const fences = new Map<number, Drawn>();
  const images = new Map<string, { bytes: Uint8Array; mime: string } | { problem: string }>();
  const maths: Array<{ tex: string; display: boolean }> = [];
  const notes: string[] = [];
  let live = false;
  const work: Array<Promise<void>> = [];
  for (const node of walkTree(doc.tree)) {
    if (node.type === 'code' && (node.lang === 'mermaid' || node.lang === 'widget')) {
      const code: Code = node;
      const offset = code.position?.start.offset ?? -1;
      if (code.lang === 'mermaid') {
        work.push(drawDiagram(code.value, outside, notes).then((drawn) => { fences.set(offset, drawn); }));
      } else {
        live = true;
        const read = readWidgetFence(code.value);
        if (!read.ok) { fences.set(offset, { problem: read.problem }); continue; }
        work.push(outside.widget(read.embed, { width: 800, height: 400 }, grounds?.get(offset)).then((drawn) => {
          if ('problem' in drawn) { fences.set(offset, { problem: `${widgetTitle(read.embed)}: ${drawn.problem}` }); return; }
          const title = read.embed.title ?? drawn.title;
          const stamp = `data as of ${readWhen(drawn.readAt)}`;
          fences.set(offset, { ...normalizeSvg(drawn.svg), ...(read.asOf === false ? { caption: title } : { caption: `${title} · ${stamp}`, stamp }) });
        }));
      }
    } else if (node.type === 'image') {
      const image: Image = node;
      if (!images.has(image.url)) {
        images.set(image.url, { problem: 'not read yet' });
        work.push(outside.resource(image.url).then((read) => { images.set(image.url, read); }));
      }
    } else if (node.type === 'math' || node.type === 'inlineMath') {
      maths.push({ tex: node.value, display: node.type === 'math' });
    }
  }
  const { logo } = doc.front;
  if (logo !== undefined && !images.has(logo)) {
    images.set(logo, { problem: 'not read yet' });
    work.push(outside.resource(logo).then((read) => { images.set(logo, read); if ('problem' in read) { notes.push(`The logo could not be read: ${read.problem}`); } }));
  }
  await Promise.all(work);
  return { fences, images, maths, notes, live };
}

/** The pictures Typst reads, by type, with their extension. */
const TYPST_PICTURES: ReadonlyMap<string, string> = new Map([['image/png', 'png'], ['image/jpeg', 'jpg'], ['image/gif', 'gif'], ['image/svg+xml', 'svg'], ['image/webp', 'webp']]);

/** A picture's extension Typst reads, by type; undefined for one it can't. */
function typstExt(mime: string): string | undefined {
  return TYPST_PICTURES.get(mime);
}

/** A drawing's own words, for its caption. */
function captionsOf(drawn: Drawing): { caption?: string; stamp?: string } {
  return { ...(drawn.caption === undefined ? {} : { caption: drawn.caption }), ...(drawn.stamp === undefined ? {} : { stamp: drawn.stamp }) };
}

/** Pixels to points. */
const PT = 0.75;

/**
 * The document written as Typst with its pictures mapped. For PDF the drawings go in as SVG (Typst sets their text in
 * its fonts, so it stays vector); for page pictures they go in as PNG, since a picture of a page draws an embedded
 * SVG without fonts.
 */
export async function typstOf(doc: ParsedDoc, embeds: Embeds, raster: boolean, refused: ReadonlySet<string>): Promise<{ source: string; files: Map<string, Uint8Array>; problems: string[] }> {
  const files = new Map<string, Uint8Array>();
  const map = (bytes: Uint8Array, ext: string): string => {
    const name = shadowName(bytes, ext);
    files.set(name, bytes);
    return name;
  };
  const fences = new Map<number, Asset>();
  for (const [offset, drawn] of embeds.fences) {
    if ('problem' in drawn) { fences.set(offset, drawn); continue; }
    const name = raster ? map((await svgToPng(drawn.svg, { width: Math.min(2400, Math.round(drawn.width * 2)) })).bytes, 'png') : map(encoder.encode(drawn.svg), 'svg');
    fences.set(offset, { name, width: drawn.width * PT, height: drawn.height * PT, ...captionsOf(drawn) });
  }
  const images = new Map<string, Asset>();
  for (const [url, read] of embeds.images) {
    if ('problem' in read) { images.set(url, { problem: `The picture ${url} could not be read: ${read.problem}` }); continue; }
    const ext = typstExt(read.mime);
    const size = pictureSize(read.bytes, read.mime);
    images.set(url, ext === undefined ? { problem: `The picture ${url} is ${read.mime}, which PDFs can't hold: use PNG, JPEG, GIF, WebP or SVG.` } : { name: map(read.bytes, ext), width: size.width * PT, height: size.height * PT });
  }
  const assets: DocAssets = { fences, images, refused };
  const typst = toTypst(doc.tree, doc.front, assets);
  return { source: typst.source, files, problems: typst.problems };
}

/** Documents set lately for page pictures: each page is asked for on its own, and setting sets them all. */
const setLately = new Recent<TypstOutput>(60_000_000, (out) => out.pdf.byteLength + out.svgs.reduce((sum, svg) => sum + svg.length, 0));

/** Compile a document to Typst's outputs (`raster`: for page pictures). */
export async function compileDoc(doc: ParsedDoc, embeds: Embeds, raster: boolean): Promise<TypstOutput & { problems: string[] }> {
  const set = async (refused: ReadonlySet<string>): Promise<TypstOutput & { problems: string[] }> => {
    const { source, files, problems } = await typstOf(doc, embeds, raster, refused);
    // a file's name is made from what is in it, so the source and the names say all there is
    const out = raster ? await setLately.get(`${[...files.keys()].join(' ')}\n${source}`, () => compileTypst(source, files)) : await compileTypst(source, files);
    return { ...out, problems };
  };
  try { return await set(new Set()); } catch (error) {
    // one equation Typst refuses must not cost the whole document: those are found, and shown as they were written
    const refused = error instanceof TypstFailed ? await refusedMaths(embeds.maths) : new Set<string>();
    if (refused.size === 0) { throw error; }
    return set(refused);
  }
}

/** The maths Typst can't set, each tried on its own. */
async function refusedMaths(maths: Embeds['maths']): Promise<Set<string>> {
  const refused = new Set<string>();
  const tried = new Map(maths.map(({ tex, display }) => [`${display ? 'display' : 'inline'}:${tex}`, tex]));
  for (const [key, tex] of tried) {
    const made = typstMaths(tex);
    if ('problem' in made) { continue; }
    try { await compileTypst(`$${made.typst}$`); } catch { refused.add(key); }
  }
  return refused;
}

/** A maths formula drawn by Typst as a PNG, for the ones Word can't hold as an equation. */
export async function mathPng(tex: string, display: boolean): Promise<DocxPicture> {
  const root: Root = { type: 'root', children: [display ? { type: 'math', value: tex } : { type: 'paragraph', children: [{ type: 'inlineMath', value: tex }] }] };
  const typst = toTypst(root, {}, { fences: new Map(), images: new Map() });
  if (typst.problems.length > 0) { return { problem: typst.problems.join(' ') }; }
  const page = `#set page(width: auto, height: auto, margin: 2pt)\n#set text(size: 12pt)\n${typst.source.split('\n').filter((line) => !line.startsWith('#set page') && !line.startsWith('#set text')).join('\n')}`;
  try {
    const out = await compileTypst(page);
    const svg = out.svgs[0];
    if (svg === undefined) { return { problem: 'empty' }; }
    const width = rootNumber(svg.replace(/pt"/g, '"'), 'width') ?? 50;
    const png = await svgToPng(svg, { width: Math.ceil(width * (96 / 72) * 2) });
    return { bytes: png.bytes, type: 'png', width: png.width, height: png.height };
  } catch (error) {
    return { problem: error instanceof Error ? error.message : String(error) };
  }
}

/** The Word file's pictures: fences and SVG pictures drawn as PNG, and the maths Word has no form for drawn by Typst. */
async function docxAssets(embeds: Embeds): Promise<DocxAssets> {
  const fences = new Map<number, DocxPicture>();
  for (const [offset, drawn] of embeds.fences) {
    if ('problem' in drawn) { fences.set(offset, drawn); continue; }
    const png = await svgToPng(drawn.svg, { width: Math.min(2400, Math.round(drawn.width * 2)) });
    fences.set(offset, { bytes: png.bytes, type: 'png', width: png.width, height: png.height, ...captionsOf(drawn) });
  }
  const images = new Map<string, DocxPicture>();
  for (const [url, read] of embeds.images) {
    if ('problem' in read) { images.set(url, read); continue; }
    if (read.mime === 'image/svg+xml') {
      const png = await svgToPng(new TextDecoder().decode(read.bytes), { width: 1200 });
      const slot = slotPicture(url);
      images.set(url, { bytes: png.bytes, type: 'png', width: png.width, height: png.height, ...(slot === undefined ? {} : { alt: slot }) });
    } else if (read.mime === 'image/png' || read.mime === 'image/jpeg') {
      const size = pictureSize(read.bytes, read.mime);
      images.set(url, { bytes: read.bytes, type: read.mime === 'image/png' ? 'png' : 'jpg', width: size.width, height: size.height });
    } else {
      images.set(url, { problem: `The picture ${url} is ${read.mime}, which Word files here hold only as PNG or JPEG.` });
    }
  }
  const maths = new Map<string, DocxPicture>();
  for (const math of embeds.maths) {
    const key = mathKey(math.tex, math.display);
    if (!maths.has(key) && 'problem' in ommlOf(math.tex, math.display)) { maths.set(key, await mathPng(math.tex, math.display)); }
  }
  return { fences, images, maths };
}

/** A PNG's or JPEG's size in pixels, read from its header (800×600 when it can't be read). */
export function pictureSize(bytes: Uint8Array, mime: string): { width: number; height: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (mime === 'image/png' && bytes.byteLength > 24) { return { width: view.getUint32(16), height: view.getUint32(20) }; }
  if (mime === 'image/gif' && bytes.byteLength > 10) { return { width: view.getUint16(6, true), height: view.getUint16(8, true) }; }
  if (mime === 'image/svg+xml') { const drawn = normalizeSvg(new TextDecoder().decode(bytes)); return { width: drawn.width, height: drawn.height }; }
  if (mime === 'image/jpeg') {
    let at = 2;
    while (at + 9 < bytes.byteLength) {
      if (bytes[at] !== 0xff) { break; }
      const marker = bytes[at + 1] ?? 0;
      const length = view.getUint16(at + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) { return { width: view.getUint16(at + 7), height: view.getUint16(at + 5) }; }
      at += 2 + length;
    }
  }
  return { width: 800, height: 600 };
}

/** The most code in one document that is coloured, in characters: past it, all of it is plain. */
const COLORED_CODE = 60_000;

/** A document's code in the colours its PDF has, by its text and language; empty when there is none, or it can't be coloured. */
export async function coloredCode(doc: ParsedDoc): Promise<Map<string, readonly CodePiece[]>> {
  const blocks = new Map([...walkTree(doc.tree)].flatMap((node) => (node.type !== 'code' || node.lang === null || node.lang === undefined || ['', 'mermaid', 'widget'].includes(node.lang) ? [] : [[codeKey(node.lang, node.value), { lang: node.lang, text: node.value }] as const])));
  if (blocks.size === 0 || [...blocks.values()].reduce((sum, { text }) => sum + text.length, 0) > COLORED_CODE) { return new Map(); }
  try {
    const pieces = await colorCode([...blocks.values()]);
    return new Map([...blocks.keys()].map((key, index) => [key, pieces[index] ?? []]));
  } catch {
    // plain code reads as well
    return new Map();
  }
}

/** The HTML file's embeds: SVG inline, pictures as data URLs. */
function htmlAssets(embeds: Embeds, code: HtmlAssets['code']): HtmlAssets {
  const fences: HtmlAssets['fences'] = new Map([...embeds.fences].map(([offset, drawn]) => [offset, 'problem' in drawn ? drawn : { svg: drawn.svg, ...captionsOf(drawn) }]));
  const images: HtmlAssets['images'] = new Map([...embeds.images].map(([url, read]) => [url, 'problem' in read ? read : { dataUrl: `data:${read.mime};base64,${Buffer.from(read.bytes).toString('base64')}` }]));
  return { fences, images, code };
}

/** A whole diagram page for PDF: the drawing on a page its own size. */
async function diagramPdf(drawing: Drawing): Promise<Uint8Array> {
  const bytes = encoder.encode(drawing.svg);
  const name = shadowName(bytes, 'svg');
  return (await compileTypst(`#set page(width: auto, height: auto, margin: 16pt)\n#image(${str(`/${name}`)}, width: ${String(drawing.width * PT)}pt)\n`, new Map([[name, bytes]]))).pdf;
}

/** Make a file of an artifact. `page` is for a document's or deck's PNG, `width` for any PNG, `range` and `sheet` for a sheet's, `markdown` for a document's (plain, or its source as it is). A render over its time limit is a problem, not a crash. */
export async function makeFile(input: Parameters<typeof makeFileNow>[0], outside: Outside): Promise<Made | { problem: string }> {
  try {
    return await makeFileNow(input, outside);
  } catch (error) {
    if (error instanceof RenderTimedOut) { return { problem: error.message }; }
    throw error;
  }
}

async function makeFileNow(input: { template?: TemplateValue | undefined; id?: string; kind: ArtifactKind; title: string; source: string; format: ExportFormat; page?: number | undefined; width?: number | undefined; range?: string | undefined; sheet?: string | undefined; charts?: 'native' | 'picture' | undefined; markdown?: 'plain' | 'source' | undefined }, outside: Outside): Promise<Made | { problem: string }> {
  const { kind, source, format } = input;
  const type = MIMES[format];
  if (isOfficeTemplate(format)) {
    // a template's slots are held aside while the file is written; a sheet's cells keep theirs as text
    const held = input.template === undefined || kind === 'sheet' ? undefined : heldSlots(source, input.template);
    const made = await makeFileNow({ ...input, source: held?.source ?? source, title: held === undefined ? input.title : held.text(input.title), format: OFFICE_TEMPLATES[format] }, held === undefined ? outside : { ...outside, resource: async (uri) => held.picture(uri) ?? await outside.resource(uri) });
    return 'problem' in made ? made : { ...made, bytes: templateFile(made.bytes, format, held), ...type };
  }
  if (kind === 'sheet') { return makeSheetFile({ id: input.id ?? '', title: input.title, source, format, range: input.range, sheet: input.sheet, width: input.width }, outside); }
  if (kind === 'deck') {
    if (format !== 'pdf' && format !== 'pptx' && format !== 'png' && format !== 'html' && format !== 'md') { return { problem: `A deck exports as pdf, pptx, png, html or md, not ${format}.` }; }
    return makeDeckFile({ title: input.title, source, format, page: input.page, width: input.width, charts: input.charts }, outside);
  }
  if (kind === 'page') {
    if (format !== 'html' && format !== 'pdf' && format !== 'png') { return { problem: `A page exports as html, pdf or png, not ${format}.` }; }
    return makePageFile({ title: input.title, source, format, width: input.width }, { render: (args) => (outside.page === undefined ? Promise.resolve(undefined) : outside.page(args)) });
  }
  if (kind === 'diagram') {
    if (format === 'mmd') { return { bytes: encoder.encode(source), ...type, notes: [] }; }
    const notes: string[] = [];
    const drawn = await drawDiagram(source, outside, notes);
    if ('problem' in drawn) { return drawn; }
    if (format === 'svg') { return { bytes: encoder.encode(drawn.svg), ...type, width: drawn.width, height: drawn.height, notes }; }
    if (format === 'png') {
      const png = await svgToPng(drawn.svg, { width: input.width ?? Math.min(2400, Math.round(drawn.width * 2)) });
      return { bytes: png.bytes, ...type, width: png.width, height: png.height, pages: 1, notes };
    }
    if (format === 'pdf') { return { bytes: await diagramPdf(drawn), ...type, pages: 1, notes }; }
    return { problem: `A diagram exports as svg, png, pdf or mmd, not ${format}.` };
  }
  if (format === 'md') { return { bytes: encoder.encode(input.markdown === 'source' ? source : toPlainMarkdown(parseDoc(source))), ...type, notes: [] }; }
  if (format === 'svg' || format === 'mmd') { return { problem: `A document exports as pdf, docx, html, md or png, not ${format}.` }; }
  const doc = parseDoc(source);
  const embeds = await makeEmbeds(doc, outside);
  const title = doc.front.title ?? input.title;
  if (format === 'html') { return { bytes: encoder.encode(toHtml(doc.tree, doc.front, title, htmlAssets(embeds, await coloredCode(doc)))), ...type, notes: embeds.notes }; }
  if (format === 'docx') { return { bytes: await toDocx(doc.tree, doc.front, title, await docxAssets(embeds)), ...type, notes: embeds.notes }; }
  const out = await compileDoc(doc, embeds, format === 'png');
  const notes = [...embeds.notes, ...out.problems, ...out.warnings.map((warning) => warning.message)];
  if (format === 'pdf') { return { bytes: out.pdf, ...type, pages: out.pages, notes }; }
  const page = Math.min(Math.max(1, input.page ?? 1), out.svgs.length);
  const svg = out.svgs[page - 1];
  if (svg === undefined) { return { problem: 'The document has no pages.' }; }
  const png = await svgToPng(svg, { width: input.width ?? 1224 });
  return { bytes: png.bytes, ...type, pages: out.pages, width: png.width, height: png.height, notes };
}

/** The HTML page the web system's browser draws a Mermaid diagram from (Inter inline, so text measures as it draws). */
export function mermaidPage(source: string, font: string | undefined): string {
  const face = font === undefined ? '' : `@font-face { font-family: Inter; src: url(data:font/ttf;base64,${font}) format("truetype"); }`;
  const config = JSON.stringify({ startOnLoad: false, securityLevel: 'strict', theme: 'default', fontFamily: 'Inter, sans-serif', htmlLabels: false, flowchart: { htmlLabels: false }, deterministicIds: true });
  return `<!doctype html><html><head><meta charset="utf-8"><style>${face} body { margin: 0; background: #fff; font-family: Inter, sans-serif; }</style></head><body>`
    + `<pre class="mermaid">${escapeHtml(source)}</pre>`
    + `<script>mermaid.initialize(${config}); mermaid.run({ querySelector: 'pre.mermaid' }).then(function () { document.body.dataset.done = '1'; }, function (error) { document.body.dataset.done = 'error'; console.error(String(error && error.message || error)); });</script>`
    + '</body></html>';
}
