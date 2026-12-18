/**
 * The fonts every render uses, and only these, so an export looks the same on every machine: Inter (OFL) for the
 * modern theme, diagrams and charts, carried in the bundle (`inter.gen.ts`), the fonts a deck may pick (Lora, Nunito,
 * Barlow Condensed, all OFL: `deck-fonts.gen.ts`), beside the fonts the Typst compiler carries (Libertinus Serif, New
 * Computer Modern and its maths, DejaVu Sans Mono). System fonts are never loaded.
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

/**
 * A deck font's files as base64 by weight (400, 700), for an HTML file to embed. Undefined for others: Inter is large
 * (most of a megabyte), so an HTML file names it with the system's sans as its stand-in.
 */
export function fontData(family: string): Readonly<Record<string, string>> | undefined {
  return DECK_TTF[family];
}
