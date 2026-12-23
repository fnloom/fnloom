/**
 * The fonts every render uses first, so a document looks the same on every machine: Inter (OFL) for the
 * modern theme, diagrams and charts, carried in the bundle (`inter.gen.ts`), the fonts a deck may pick (Lora, Nunito,
 * Barlow Condensed, all OFL: `deck-fonts.gen.ts`), each with its italics, beside the fonts the Typst compiler carries (Libertinus Serif, New
 * Computer Modern and its maths, DejaVu Sans Mono: `carried.ts`). Typst takes a font of the machine only for letters none
 * of these has (Chinese, Thai; `import/letters.ts` says when the machine has none either); a diagram's or chart's
 * picture never does.
 * resvg reads fonts from files only, so they are written once to a folder of their own under the system's temp folder.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DECK_TTF } from './deck-fonts.gen.ts';
import { INTER_TTF } from './inter.gen.ts';

/** The family name diagrams, charts and the modern theme are set in. */
export const SANS = 'Inter';

let loaded: Buffer[] | undefined;
let files: string[] | undefined;

/** Inter's files, decoded once. */
export function sansFonts(): Buffer[] {
  loaded ??= Object.values(INTER_TTF).map((text) => Buffer.from(text, 'base64'));
  return loaded;
}

/** Inter's files on disk (named by their content, so a stale copy is never used), written on first use. */
export function sansFontFiles(): string[] {
  if (files !== undefined) { return files; }
  const folder = join(tmpdir(), 'fnloom-artifacts-fonts');
  mkdirSync(folder, { recursive: true });
  files = sansFonts().map((bytes) => {
    const file = join(folder, `${createHash('sha256').update(bytes).digest('hex').slice(0, 16)}.ttf`);
    if (!existsSync(file)) { writeFileSync(file, bytes); }
    return file;
  });
  return files;
}

let deckLoaded: Buffer[] | undefined;

/** The deck fonts' files (Lora, Nunito, Barlow Condensed), decoded once: Typst sets slides in them. */
export function deckFonts(): Buffer[] {
  deckLoaded ??= Object.values(DECK_TTF).flatMap((weights) => Object.values(weights).map((text) => Buffer.from(text, 'base64')));
  return deckLoaded;
}

/** Which italics a text uses: an HTML file carries only those. */
export interface Italics {
  readonly italic: boolean;
  readonly boldItalic: boolean;
}

/**
 * The @font-face rules that embed a deck font in an HTML file, its italics only where the text uses them (each face is
 * about 185 kB). None for the others: Inter is large (most of a megabyte), so an HTML file names it with the system's
 * sans as its stand-in.
 */
export function fontFaceCss(family: string, italics: Italics): string[] {
  return fontFaces(family, italics).map((face) => face.css);
}

/** The same rules, each with its face's name ("Lora 400i"), so a preview is sent only the ones it hasn't got. */
export function fontFaces(family: string, { italic, boldItalic }: Italics): Array<{ readonly name: string; readonly css: string }> {
  const used = new Set(['400', '700', ...(italic ? ['400i'] : []), ...(boldItalic ? ['700i'] : [])]);
  return Object.entries(DECK_TTF[family] ?? {}).filter(([face]) => used.has(face)).map(([face, base64]) => ({
    name: `${family} ${face}`,
    css: `@font-face { font-family: "${family}"; font-weight: ${face.slice(0, 3)};${face.endsWith('i') ? ' font-style: italic;' : ''} src: url(data:font/ttf;base64,${base64}) format("truetype"); }`,
  }));
}
