/**
 * The fonts the Typst compiler carries inside its addon (Libertinus Serif, New Computer Modern and its maths, DejaVu
 * Sans Mono), handed back to it as ours. The compiler also reads the fonts of the machine it runs on, and takes one of
 * those over its own of the same name (a Linux desktop has a DejaVu Sans Mono), but never over a font it is given: so a
 * document looks the same on every machine. For a symbol the document's font lacks (☑, ★) it would take whichever font
 * of the machine looks nearest, so those a carried font has are named to it (`pinned`). The machine's fonts are left
 * for the letters no font here has. An addon the fonts aren't found in changes nothing: the compiler uses its own.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

/** The tables every font has; a font starts with a list of its own, in the order of their names. */
const TABLES = ['cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'post'] as const;
/** How a font file starts: CFF outlines, and TrueType's. */
const STARTS = [Buffer.from('OTTO'), Buffer.from([0, 1, 0, 0])];

/** Where each table of the font at `at` is, and where the font ends; undefined when there is no font there. */
function tablesAt(bytes: Buffer, at: number): { readonly tables: ReadonlyMap<string, number>; readonly end: number } | undefined {
  const count = at + 12 <= bytes.length ? bytes.readUInt16BE(at + 4) : 0;
  if (count < TABLES.length || count > 40 || at + 12 + count * 16 > bytes.length) { return undefined; }
  const tables = new Map<string, number>();
  let end = 0;
  let before = '';
  for (let index = 0; index < count; index += 1) {
    const entry = at + 12 + index * 16;
    const name = bytes.toString('latin1', entry, entry + 4);
    if (!/^[\w/ ]{4}$/.test(name) || name <= before) { return undefined; }
    before = name;
    tables.set(name, bytes.readUInt32BE(entry + 8));
    end = Math.max(end, bytes.readUInt32BE(entry + 8) + bytes.readUInt32BE(entry + 12));
  }
  return at + end <= bytes.length && TABLES.every((name) => tables.has(name)) ? { tables, end } : undefined;
}

/** The font files inside a larger one. */
export function fontsIn(bytes: Buffer): Buffer[] {
  const found: Array<{ readonly at: number; readonly font: Buffer }> = [];
  for (const start of STARTS) {
    for (let at = bytes.indexOf(start); at >= 0; at = bytes.indexOf(start, at + 4)) {
      const font = tablesAt(bytes, at);
      if (font !== undefined) { found.push({ at, font: Buffer.from(bytes.subarray(at, at + font.end)) }); }
    }
  }
  return found.sort((a, b) => a.at - b.at).map(({ font }) => font);
}

/** The addon's file, once it is loaded. */
function addonFile(): string | undefined {
  const { cache } = createRequire(import.meta.url);
  return Object.keys(cache).find((file) => /typst-ts-node-compiler[^\\/]*\.node$/.test(file));
}

let carried: readonly Buffer[] | undefined;
/** The fonts the loaded compiler carries, read once. */
export function carriedFonts(): readonly Buffer[] {
  if (carried === undefined) {
    const file = addonFile();
    try { carried = file === undefined ? [] : fontsIn(readFileSync(file)); } catch { carried = []; }
  }
  return carried;
}

/** Whether a font has a character (its `cmap`, formats 4 and 12, which every font of ours has). */
export function hasCharacter(font: Buffer, code: number): boolean {
  const cmap = tablesAt(font, 0)?.tables.get('cmap');
  if (cmap === undefined) { return false; }
  for (let index = 0; index < font.readUInt16BE(cmap + 2); index += 1) {
    const at = cmap + font.readUInt32BE(cmap + 4 + index * 8 + 4);
    const format = font.readUInt16BE(at);
    if (format === 12) {
      for (let group = 0, count = font.readUInt32BE(at + 12); group < count; group += 1) {
        const from = at + 16 + group * 12;
        if (code >= font.readUInt32BE(from) && code <= font.readUInt32BE(from + 4)) { return true; }
      }
    } else if (format === 4 && code <= 0xffff) {
      const twice = font.readUInt16BE(at + 6);
      for (let segment = 0; segment < twice; segment += 2) {
        if (code > font.readUInt16BE(at + 14 + segment)) { continue; }
        const start = font.readUInt16BE(at + 16 + twice + segment);
        if (code < start) { break; }
        const offsetAt = at + 16 + twice * 3 + segment;
        const offset = font.readUInt16BE(offsetAt);
        const glyph = offset === 0 ? (code + font.readUInt16BE(at + 16 + twice * 2 + segment)) % 0x1_0000 : font.readUInt16BE(offsetAt + offset + (code - start) * 2);
        if (glyph !== 0) { return true; }
        break;
      }
    }
  }
  return false;
}

/** The carried families a symbol is looked for in, the ones most like the text around it first. */
const FAMILIES = ['Libertinus Serif', 'DejaVu Sans Mono', 'New Computer Modern', 'New Computer Modern Math'];

/**
 * A Typst source with the symbols its own fonts lack set in a carried one (all on its first line, so its lines keep
 * their numbers); the same source when it has none. Letters are left alone: a machine's own font for a script reads
 * better than the few letters a carried one has of it.
 */
export function pinned(source: string, own: readonly Buffer[]): string {
  const symbols = [...new Set(source.match(/[^\P{S}\p{ASCII}]|[^\P{P}\p{ASCII}]|[^\P{N}\p{ASCII}]/gu) ?? [])]
    .filter((symbol) => { const code = symbol.codePointAt(0) ?? 0; return !own.some((font) => hasCharacter(font, code)) && carriedFonts().some((font) => hasCharacter(font, code)); });
  if (symbols.length === 0) { return source; }
  return `#show regex("[${symbols.map((symbol) => `\\u{${(symbol.codePointAt(0) ?? 0).toString(16)}}`).join('')}]"): set text(font: (${FAMILIES.map((family) => `"${family}"`).join(', ')}));${source}`;
}
