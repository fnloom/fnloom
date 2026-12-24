/**
 * Typst, through its Node compiler (`@myriaddreamin/typst-ts-node-compiler`, a native addon: the system is hub-run, so
 * it may load one). One compiler per process, with our own fonts and its own (`carried.ts`) ahead of the machine's; each compile maps its files (images, diagrams,
 * charts) into a fresh shadow folder and clears them after. A compile gives a PDF, the pages as SVG (Typst's plain
 * SVG stacks every page in one drawing, so it is cut into pages here), and its errors with where they are.
 */
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { NodeCompiler } from '@myriaddreamin/typst-ts-node-compiler';
import { z } from 'zod';
import { carriedFonts, pinned } from './carried.ts';
import { deckFonts, sansFonts } from './fonts.ts';

/** One of the compiler's diagnostics, as far as it is read. */
const Entry = z.record(z.string(), z.unknown());

/** A Typst problem as the compiler gives it. */
export interface TypstProblem {
  readonly message: string;
  /** 1-based line in the Typst source, when known. */
  readonly line?: number;
  readonly severity: 'error' | 'warning';
}

/** What a compile made. */
export interface TypstOutput {
  readonly pdf: Uint8Array;
  readonly pages: number;
  /** One SVG per page, in order. */
  readonly svgs: string[];
  readonly warnings: TypstProblem[];
}

/** A compile that failed: its errors. */
export class TypstFailed extends Error {
  readonly problems: TypstProblem[];
  constructor(problems: TypstProblem[]) {
    super(problems.map((problem) => problem.message).join('; ') || 'Typst could not compile the document.');
    this.problems = problems;
    this.name = 'TypstFailed';
  }
}

/** Where shadow files live: a folder that exists nowhere, so nothing on disk is ever read (absolute, on this machine's root). */
const WORKSPACE = resolve('/fnloom-artifacts');

let compiler: NodeCompiler | undefined;

/** The one compiler, made on first use with Inter, the deck fonts and Typst's own given to it, so none of the machine's stands in for one. */
function typst(): NodeCompiler {
  compiler ??= NodeCompiler.create({ workspace: WORKSPACE, fontArgs: [{ fontBlobs: [...sansFonts(), ...deckFonts(), ...carriedFonts()] }] });
  return compiler;
}

/** The workspace path a file is mapped at, by its name. */
export function shadowPath(name: string): string {
  return resolve(WORKSPACE, name);
}

/** A name for mapped bytes: their hash and extension, so the same picture is mapped once. */
export function shadowName(bytes: Uint8Array, ext: string): string {
  return `f/${createHash('sha256').update(bytes).digest('hex').slice(0, 24)}.${ext}`;
}

/** The line of a byte range in the Typst source, when the compiler gave one. */
function lineOf(source: string, range: unknown): number | undefined {
  if (typeof range !== 'string' && !Array.isArray(range)) { return undefined; }
  const text = Array.isArray(range) ? String(range[0]) : range;
  const start = Number.parseInt(text.split(/[-:,]/)[0] ?? '', 10);
  if (!Number.isFinite(start)) { return undefined; }
  return source.slice(0, start).split('\n').length;
}

/** The compiler's diagnostics as problems. */
function problemsOf(source: string, diagnostics: unknown): TypstProblem[] {
  if (!Array.isArray(diagnostics)) { return []; }
  return diagnostics.map((raw: unknown): TypstProblem => {
    const entry = Entry.safeParse(raw).data ?? {};
    const line = lineOf(source, entry['range']);
    const severity = entry['severity'] === 2 || entry['severity'] === 'warning' ? 'warning' : 'error';
    return { message: typeof entry['message'] === 'string' ? entry['message'] : 'a Typst problem', severity, ...(line === undefined ? {} : { line }) };
  });
}

/**
 * Compile a Typst document with these files mapped by name, on this thread (the compiler holds it): the render
 * worker's job; everything else calls `compileTypst` (offload.ts).
 */
export function compileTypstHere(source: string, files: ReadonlyMap<string, Uint8Array> = new Map()): TypstOutput {
  const c = typst();
  try {
    for (const [name, bytes] of files) { c.mapShadow(shadowPath(name), Buffer.from(bytes)); }
    const result = c.compile({ mainFileContent: pinned(source, sansFonts().slice(0, 1)) });
    const diagnostics = result.takeDiagnostics();
    const problems = diagnostics === null ? [] : problemsOf(source, diagnostics.shortDiagnostics);
    const doc = result.result;
    if (result.hasError() || doc === null) {
      throw new TypstFailed(problems.filter((problem) => problem.severity === 'error').length > 0 ? problems : [{ message: 'Typst could not compile the document.', severity: 'error' }]);
    }
    const pdf = c.pdf(doc, { creationTimestamp: 0 });
    // Typst writes a link's address as it is, and a bare & (`?a=1&b=2`) is no XML: the picture couldn't be drawn
    const svgs = splitPages(c.plainSvg(doc).replace(/&(?!(?:#\d+|#x[\da-f]+|amp|lt|gt|quot|apos);)/gi, '&amp;'));
    return { pdf: new Uint8Array(pdf), pages: doc.numOfPages, svgs, warnings: problems.filter((problem) => problem.severity === 'warning') };
  } finally {
    c.resetShadow();
    c.evictCache(30);
  }
}

/** Code to colour: its language as a fence names it, and its text. */
export interface CodeBlock {
  readonly lang: string;
  readonly text: string;
}

/** A piece of code, with its colour (#rrggbb) when it isn't the text's own. */
export interface CodePiece {
  readonly text: string;
  readonly color?: string;
}

/** What Typst says of one word or sign of code: its block, its line (from 1), itself and its colour. */
const Seen = z.array(z.tuple([z.number(), z.number(), z.string(), z.string()]));
/** The text's own colour. */
const PLAIN = '#000000';

/**
 * Code coloured as Typst colours it in a PDF, on this thread: its own grammars, read back word by word, so every
 * export and the app's View have the same colours. A language it doesn't know gives one plain piece.
 */
export function colorCodeHere(blocks: readonly CodeBlock[]): CodePiece[][] {
  const words = blocks.map(({ lang, text }, index) => `#[#show raw.line: it => { show regex("\\\\w+|\\\\S"): word => context [#metadata((${String(index)}, it.number, word.text, text.fill.to-hex()))<seen>#word]; it.body }
#raw(block: true, lang: ${JSON.stringify(lang.replace(/[^\w.+#-]/g, ''))}, ${codeString(text)})]`);
  const c = typst();
  try {
    const { result } = c.compile({ mainFileContent: `#set page(width: auto, height: auto)\n${words.join('\n')}` });
    const seen = result === null ? [] : Seen.parse(c.query(result, { selector: '<seen>', field: 'value' }));
    return blocks.map(({ text }, index) => piecesOf(text, seen.filter(([block]) => block === index)));
  } finally {
    c.evictCache(30);
  }
}

/** A Typst string: only a backslash, a quote and line ends mean anything in one. */
function codeString(text: string): string {
  return `"${text.replace(/[\\"]/g, '\\$&').replace(/\r/g, '').replace(/\n/g, '\\n').replace(/\t/g, '\\t')}"`;
}

/** Code cut where its colour changes; spaces go with the word before them. */
function piecesOf(code: string, seen: z.infer<typeof Seen>): CodePiece[] {
  const pieces: Array<{ text: string; color: string }> = [];
  const add = (text: string, color: string) => {
    const last = pieces.at(-1);
    if (last?.color === color) { last.text += text; } else if (text !== '') { pieces.push({ text, color }); }
  };
  const byLine = new Map<number, Array<readonly [string, string]>>();
  for (const [, line, word, color] of seen) { byLine.set(line, [...byLine.get(line) ?? [], [word, color]]); }
  for (const [index, line] of code.split('\n').entries()) {
    let at = 0;
    if (index > 0) { add('\n', pieces.at(-1)?.color ?? PLAIN); }
    for (const [word, color] of byLine.get(index + 1) ?? []) {
      const next = line.indexOf(word, at);
      if (next === -1) { continue; }
      add(line.slice(at, next), pieces.at(-1)?.color ?? PLAIN);
      add(word, color);
      at = next + word.length;
    }
    add(line.slice(at), pieces.at(-1)?.color ?? PLAIN);
  }
  return pieces.map(({ text, color }) => (color === PLAIN ? { text } : { text, color }));
}

/** One top-level element of an SVG: its text and tag name. */
interface Element {
  readonly name: string;
  readonly text: string;
}

/** The SVG's root open tag and its top-level elements, by a depth-counting scan of its tags. */
export function topLevel(svg: string): { open: string; elements: Element[] } {
  const rootStart = svg.indexOf('<svg');
  const rootEnd = svg.indexOf('>', rootStart);
  if (rootStart < 0 || rootEnd < 0) { throw new Error('Not an SVG.'); }
  const open = svg.slice(rootStart, rootEnd + 1);
  const elements: Element[] = [];
  const tag = /<!--[\s\S]*?-->|<(\/)?([A-Za-z][\w:.-]*)[^>]*?(\/)?>/g;
  tag.lastIndex = rootEnd + 1;
  let depth = 0;
  let start = -1;
  let name = '';
  for (let match = tag.exec(svg); match !== null; match = tag.exec(svg)) {
    if (match[0].startsWith('<!--')) { continue; }
    const closing = match[1] === '/';
    const selfClosing = match[3] === '/';
    if (closing) {
      if (depth === 0) { break; } // the root's own close
      depth -= 1;
      if (depth === 0) { elements.push({ name, text: svg.slice(start, tag.lastIndex) }); }
      continue;
    }
    if (depth === 0) { start = match.index; name = match[2] ?? ''; }
    if (selfClosing) {
      if (depth === 0) { elements.push({ name, text: svg.slice(start, tag.lastIndex) }); }
    } else {
      depth += 1;
    }
  }
  return { open, elements };
}

/** A number attribute of a tag. */
function attr(tag: string, name: string): string | undefined {
  return new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
}

/** How far down a page's group is moved (its `matrix(… ty)` or `translate(x y)`), 0 when not. */
function offsetOf(group: string): number {
  const transform = attr(group.slice(0, group.indexOf('>') + 1), 'transform');
  if (transform === undefined) { return 0; }
  const numbers = transform.match(/-?\d+(?:\.\d+)?(?:e-?\d+)?/g)?.map(Number) ?? [];
  if (transform.startsWith('matrix')) { return numbers[5] ?? 0; }
  if (transform.startsWith('translate')) { return numbers[1] ?? 0; }
  return 0;
}

/** A page's own width, from the background drawn for it, when the drawing (as wide as its widest page) is wider. */
function pageWidth(background: readonly string[], widest: number): number {
  const own = Number(/\sd="M 0 0v [\d.]+ h ([\d.]+) /.exec(background[0] ?? '')?.[1] ?? widest);
  return own < widest - 0.01 ? own : widest;
}

/**
 * Cut Typst's plain SVG (every page stacked, each page's background drawn at the origin and its group moved down)
 * into one SVG per page, each with the shared defs (glyphs, clips, pictures).
 */
export function splitPages(svg: string): string[] {
  const { open, elements } = topLevel(svg);
  const viewBox = (attr(open, 'viewBox') ?? '0 0 0 0').split(/\s+/).map(Number);
  const width = viewBox[2] ?? 0;
  const total = viewBox[3] ?? 0;
  const shared = elements.filter((element) => element.name === 'defs' || element.name === 'style').map((element) => element.text).join('\n');
  const pages: Array<{ background: string[]; group: string; y: number }> = [];
  let background: string[] = [];
  for (const element of elements) {
    if (element.name === 'defs' || element.name === 'style') { continue; }
    if (element.name === 'g') {
      pages.push({ background, group: element.text, y: offsetOf(element.text) });
      background = [];
    } else {
      background.push(element.text);
    }
  }
  const xmlns = 'xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"';
  return pages.map((page, index) => {
    const height = (pages[index + 1]?.y ?? total) - page.y;
    const back = page.background.length === 0 ? '' : `<g transform="translate(0 ${String(page.y)})">${page.background.join('')}</g>`;
    const wide = pageWidth(page.background, width);
    return `<svg ${xmlns} viewBox="0 ${String(page.y)} ${String(wide)} ${String(height)}" width="${String(wide)}pt" height="${String(height)}pt">${back}${page.group}${shared}</svg>`;
  });
}
