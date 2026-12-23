/**
 * `:::table`: a Markdown table with a look, column widths, a caption, header rows, and merged cells, worked out once for
 * every exporter. A cell that holds only `<` is part of the cell on its left, one that holds only `^` of the cell
 * above (`\<` is the character). Merges that don't make a rectangle, or that cross from the header into the body, are
 * not made: those cells are empty, and the check says so.
 */
import type { RootContent, Table, TableCell } from 'mdast';
import type { ContainerDirective } from 'mdast-util-directive';
import { TABLE_LOOKS, type TableLook } from '../../shared/deck-look.ts';
import { attribute, labelled } from './directives.ts';
import { plainText } from './parse.ts';

/** A cell that shows: its content, where it stands, and how many columns and rows it takes. */
export interface GridCell {
  readonly node: TableCell | undefined;
  readonly column: number;
  readonly columns: number;
  readonly rows: number;
}

/** A merge that can't be made. */
export interface MergeProblem {
  readonly line: number | undefined;
  readonly message: string;
}

/** A table with its merges worked out. */
export interface Grid {
  readonly columns: number;
  /** How many of the rows are headers. */
  readonly header: number;
  /** Each row's cells; the places a merge covers have none. */
  readonly rows: ReadonlyArray<readonly GridCell[]>;
  readonly align: ReadonlyArray<'left' | 'center' | 'right' | undefined>;
  readonly problems: readonly MergeProblem[];
}

/** What a `:::table` says. */
export interface TableSpec {
  readonly look?: TableLook;
  /** Each column's part of the width (they add up to 1): what it asks for, else by what the columns hold. */
  readonly widths: readonly number[];
  readonly grid: Grid;
  /** What else stands in the container, after the table. */
  readonly rest: readonly RootContent[];
}

/** Which way a cell's marker merges it, when it is only a marker. */
function markerOf(cell: TableCell | undefined): 'left' | 'up' | undefined {
  const only = cell?.children.length === 1 ? cell.children[0] : undefined;
  if (only?.type !== 'text') { return undefined; }
  // \< takes two characters in the source: it is the character itself
  const { position } = only;
  if ((position?.end.offset ?? 1) - (position?.start.offset ?? 0) !== 1) { return undefined; }
  return only.value === '<' ? 'left' : only.value === '^' ? 'up' : undefined;
}

/** Work out a table's merges; `header` is how many rows are headers. */
export function gridOf(table: Table, header = 1): Grid {
  const columns = Math.max(...table.children.map((row) => row.children.length), 1);
  // a table without a header still has Markdown's header row: left empty, it is no row at all
  const rows = header === 0 && table.children.length > 1 && table.children[0]?.children.every((cell) => cell.children.length === 0) === true ? table.children.slice(1) : table.children;
  const heads = Math.min(header, rows.length);
  const problems: MergeProblem[] = [];
  const at = (row: number, column: number) => row * columns + column;
  /** The place each place belongs to: its own, or the merged cell's first. */
  const owner = Array.from({ length: rows.length * columns }, (_unused, index) => index);
  const say = (cell: TableCell | undefined, message: string) => { problems.push({ line: cell?.position?.start.line, message }); };
  for (const [y, row] of rows.entries()) {
    for (let x = 0; x < columns; x += 1) {
      const cell = row.children[x];
      const marker = markerOf(cell);
      if (marker === 'left') {
        if (x === 0) { say(cell, 'A < in the first column has no cell on its left to merge into.'); } else { owner[at(y, x)] = owner[at(y, x - 1)] ?? at(y, x); }
      } else if (marker === 'up') {
        if (y === 0) { say(cell, 'A ^ in the first row has no cell above to merge into.'); } else if (y === heads) { say(cell, 'A ^ in the first row under the header can\'t merge into the header: headers and rows are apart.'); } else { owner[at(y, x)] = owner[at(y - 1, x)] ?? at(y, x); }
      }
    }
  }
  const spans = new Map<number, { columns: number; rows: number }>();
  for (const first of new Set(owner)) {
    const places = owner.flatMap((one, index) => (one === first ? [index] : []));
    const y = Math.floor(first / columns);
    const x = first % columns;
    const wide = Math.max(...places.map((place) => place % columns)) - x + 1;
    const tall = Math.max(...places.map((place) => Math.floor(place / columns))) - y + 1;
    const whole = places.length === wide * tall && places.every((place) => place % columns >= x);
    if (!whole) {
      say(rows[y]?.children[x], `The cells merged into row ${String(y + 1)}, column ${String(x + 1)} don't make a rectangle: mark every cell it covers with < or ^.`);
      for (const place of places) { owner[place] = place; }
    }
    spans.set(first, whole ? { columns: wide, rows: tall } : { columns: 1, rows: 1 });
  }
  return {
    columns, header: heads, problems, align: Array.from({ length: columns }, (_unused, x) => table.align?.[x] ?? undefined),
    rows: rows.map((row, y) => Array.from({ length: columns }, (_unused, x) => x).filter((x) => owner[at(y, x)] === at(y, x)).map((x): GridCell => {
      const node = row.children[x];
      return { node: markerOf(node) === undefined ? node : undefined, column: x, ...(spans.get(at(y, x)) ?? { columns: 1, rows: 1 }) };
    })),
  };
}

/** Column widths as they are written (3,1,1 or 60%,20%,20%): each one's part, or undefined when they can't be read. */
export function readWidths(value: string | undefined): number[] | undefined {
  if (value === undefined) { return undefined; }
  const parts = value.split(/[\s,]+/).filter((part) => part !== '').map((part) => (/^(?:\d+(?:\.\d+)?|\.\d+)(?:%|fr)?$/.test(part) ? Number.parseFloat(part) : 0));
  return parts.length === 0 || parts.some((part) => part <= 0) ? undefined : parts;
}

/** Widths for as many columns as there are (a missing one is as wide as the others are on average), adding up to 1. */
export function fitWidths(widths: readonly number[] | undefined, columns: number): number[] | undefined {
  if (widths === undefined) { return undefined; }
  const average = widths.reduce((sum, width) => sum + width, 0) / widths.length;
  const all = Array.from({ length: columns }, (_unused, index) => widths[index] ?? average);
  const total = all.reduce((sum, width) => sum + width, 0);
  return all.map((width) => width / total);
}

/** About how many letters a page's line holds, and the most of a cell's text that makes its column wider. */
const LINE_LETTERS = 80;
const CELL_LETTERS = 40;
/** The longest word a column is kept wide enough for. */
const WORD_LETTERS = 24;
/** A cell's own space, in letters. */
const CELL_PAD = 2;

/**
 * Column widths by what the columns hold, for a table that doesn't say: a table with a look, or in a document with a
 * look, spans the text in every format, its columns sharing the width by their longest text (each wide enough for its
 * longest word where there is room), so PDF, Word and HTML draw the same table.
 */
export function contentWidths(grid: Grid): number[] {
  const text = Array.from({ length: grid.columns }, () => ({ wide: 1, word: 1 }));
  for (const cell of grid.rows.flat()) {
    const column = text[cell.column];
    if (cell.node === undefined || cell.columns > 1 || column === undefined) { continue; }
    const words = plainText(cell.node).trim();
    column.wide = Math.max(column.wide, Math.min(CELL_LETTERS, words.length));
    column.word = Math.max(column.word, Math.min(WORD_LETTERS, Math.max(...words.split(/\s+/).map((word) => word.length))));
  }
  const least = text.map(({ word }) => (word + CELL_PAD) / LINE_LETTERS);
  const needed = least.reduce((sum, one) => sum + one, 0);
  if (needed >= 1) { return least.map((one) => one / needed); }
  const wanted = text.map(({ wide }) => wide + CELL_PAD);
  const held = new Set<number>();
  for (;;) {
    const room = 1 - [...held].reduce((sum, index) => sum + (least[index] ?? 0), 0);
    const total = wanted.reduce((sum, one, index) => sum + (held.has(index) ? 0 : one), 0);
    const shares = wanted.map((one, index) => (held.has(index) ? least[index] ?? 0 : (one / total) * room));
    const tight = shares.findIndex((share, index) => !held.has(index) && share < (least[index] ?? 0));
    if (tight === -1) { return shares; }
    held.add(tight);
  }
}

/** How many header rows a table has: 1 unless `header=` says (0 to 5). */
export function headerRows(node: ContainerDirective): number {
  const written = attribute(node, 'header');
  return written !== undefined && /^[0-5]$/.test(written) ? Number(written) : 1;
}

/** Read a `:::table`; undefined when it holds no table. */
export function tableOf(node: ContainerDirective): TableSpec | undefined {
  const { content } = labelled(node);
  const table = content.find((child): child is Table => child.type === 'table');
  if (table === undefined) { return undefined; }
  const grid = gridOf(table, headerRows(node));
  const look = TABLE_LOOKS.find((one) => one === attribute(node, 'look')?.toLowerCase());
  const widths = fitWidths(readWidths(attribute(node, 'widths')), grid.columns);
  return { grid, rest: content.filter((child) => child !== table), widths: widths ?? contentWidths(grid), ...(look === undefined ? {} : { look }) };
}
