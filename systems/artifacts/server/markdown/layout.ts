/**
 * The containers that lay text out, read once for every exporter: boxes and their tones, columns with where they
 * break, blocks with their own line and paragraph spacing, text alignment, and spaces.
 */
import type { RootContent } from 'mdast';
import type { ContainerDirective, LeafDirective } from 'mdast-util-directive';
import { BOX_TONES, boxColors, hexColor, luminance, resolveLook, type Look } from '../../shared/deck-look.ts';
import { LINE_HEIGHTS, MAX_COLUMNS, readLength, type DocLook } from '../../shared/doc-look.ts';
import { attribute, labelled } from './directives.ts';
import { fitWidths, readWidths } from './tables.ts';

export const TEXT_ALIGNS = ['left', 'center', 'right', 'justify'] as const;
export type TextAlign = (typeof TEXT_ALIGNS)[number];

/** A text alignment by its name. */
export function readAlign(value: string | undefined): TextAlign | undefined {
  return TEXT_ALIGNS.find((one) => one === value?.toLowerCase());
}

/** The colours a document's boxes and tables are drawn in: the decks' light theme with the document's accent. */
export function docColors(look: DocLook): Look {
  return resolveLook({ theme: 'light', accent: look.accent });
}

/** A box's fill, and its text's colour when it isn't the document's own. */
export function boxOf(node: ContainerDirective, look: DocLook): { readonly fill: string; readonly text?: string; readonly dark: boolean } {
  const colors = docColors(look);
  const written = attribute(node, 'tone')?.toLowerCase();
  const { fill, text } = boxColors(BOX_TONES.some((one) => one === written) || hexColor(written) !== undefined ? written ?? 'soft' : 'soft', colors);
  return { fill, dark: luminance(text) > 0.5, ...(text === colors.text ? {} : { text }) };
}

/** The gap between columns when they don't say. */
export const COLUMN_GAP = '2em';

/** A `:::columns` read: the pieces between its breaks (one when it has none: the text then fills the columns evenly). */
export interface Columns {
  readonly count: number;
  readonly pieces: ReadonlyArray<readonly RootContent[]>;
  /** Each column's part of the width (they add up to 1), when they aren't the same. */
  readonly widths?: readonly number[];
  readonly gap: string;
}

/** Read a `:::columns`. Pandoc's `:::column` containers inside it are its pieces too. */
export function columnsOf(node: ContainerDirective): Columns {
  const pieces: RootContent[][] = [[]];
  const { content } = labelled(node);
  const nested = content.some((child) => child.type === 'containerDirective' && child.name === 'column');
  for (const child of content) {
    if (child.type === 'leafDirective' && child.name === 'colbreak') { pieces.push([]); continue; }
    if (child.type === 'containerDirective' && child.name === 'column') { pieces.push([...child.children]); continue; }
    pieces.at(-1)?.push(child);
  }
  const kept = nested ? pieces.filter((piece) => piece.length > 0) : pieces;
  const written = Number(attribute(node, 'count'));
  const widths = readWidths(attribute(node, 'widths'));
  const count = Number.isInteger(written) && written >= 2 && written <= MAX_COLUMNS ? written : Math.min(MAX_COLUMNS, Math.max(2, kept.length, widths?.length ?? 0));
  // a column can only be wider than another when the text says what goes in it
  const parts = kept.length > 1 ? fitWidths(widths, count) : undefined;
  return { count, pieces: kept, gap: readLength(attribute(node, 'gap')) ?? COLUMN_GAP, ...(parts === undefined ? {} : { widths: parts }) };
}

/** The named spaces between a block's paragraphs. */
export const BLOCK_SPACES = { tight: '0.35em', normal: '0.8em', relaxed: '1.3em' } as const;

/** A named value of a table of them. */
function named<T>(table: Readonly<Record<string, T>>, value: string): T | undefined {
  return Object.entries(table).find(([name]) => name === value.toLowerCase())?.[1];
}

/** A line height as `lineHeight` takes it: tight, normal, relaxed, or 1 to 3. */
export function readLineHeight(value: string | undefined): number | undefined {
  if (value === undefined) { return undefined; }
  const height = named(LINE_HEIGHTS, value) ?? Number(value);
  return height >= 1 && height <= 3 ? height : undefined;
}

/** A paragraph space as `space` takes it: tight, normal, relaxed, or a length. */
export function readSpace(value: string | undefined): string | undefined {
  return value === undefined ? undefined : named(BLOCK_SPACES, value) ?? readLength(value);
}

/** How a `:::block`, `:::box` or an alignment sets the text in it. */
export interface TextSetting {
  readonly align?: TextAlign;
  readonly lineHeight?: number;
  readonly space?: string;
}

/** A container's text setting. */
export function settingOf(node: ContainerDirective): TextSetting {
  const align = readAlign(node.name) ?? readAlign(attribute(node, 'align'));
  const lineHeight = readLineHeight(attribute(node, 'lineHeight'));
  const space = readSpace(attribute(node, 'space'));
  return { ...(align === undefined ? {} : { align }), ...(lineHeight === undefined ? {} : { lineHeight }), ...(space === undefined ? {} : { space }) };
}

/** A `::space`'s height. */
export function spaceOf(node: LeafDirective): string {
  return readLength(attribute(node, 'size')) ?? '1em';
}
