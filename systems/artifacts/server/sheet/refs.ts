/**
 * References in formulas, rewritten by us: when rows or columns are inserted or deleted, when a sheet is renamed or
 * removed, and when a formula is copied to another cell (fill, sort). IronCalc rewrites references on insert, but on
 * delete it turns a range whose first row goes into `#REF!` (`SUM(B2:B3)` with row 2 deleted becomes
 * `SUM(#REF!:B4)`, where Excel gives `SUM(B2:B2)`), and it leaves named ranges alone; so the workbook's structure is
 * changed here, Excel's way, and IronCalc only evaluates. A reference is found outside string literals at a word
 * boundary: `B2`, `$B$2`, `B2:C9`, `C:C`, `3:5`, each with an optional sheet (`Budget!`, `'My sheet'!`).
 */
import { colName, colNumber, MAX_COL, MAX_ROW, sheetRef, splitSheet } from '../../shared/sheet.ts';

/** One reference as written: its sheet prefix (as written), and its two ends. */
interface Ref {
  readonly prefix: string;
  readonly sheet?: string;
  readonly kind: 'cells' | 'cols' | 'rows';
  readonly ends: [End, End];
  readonly single: boolean;
}

/** One end of a reference: its column and row, each absolute (`$`) or not; a whole-column ref has no row and so on. */
interface End {
  readonly col?: { readonly n: number; readonly fixed: boolean };
  readonly row?: { readonly n: number; readonly fixed: boolean };
}

const REF = /(?:'(?:[^']|'')+'!|[A-Za-z_][A-Za-z0-9_.]*!)?(?:\$?[A-Za-z]{1,3}\$?\d+(?::\$?[A-Za-z]{1,3}\$?\d+)?|\$?[A-Za-z]{1,3}:\$?[A-Za-z]{1,3}|\$?\d+:\$?\d+)/y;
// a brace: a template's {{q1}} is a slot, not a cell
const BEFORE = /[A-Za-z0-9_.$'!{]/;
const AFTER = /[A-Za-z0-9_(!$]/;

/** One end read from text. */
function endOf(text: string): End {
  const match = /^(\$?)([A-Za-z]{1,3})?(\$?)(\d+)?$/.exec(text);
  const col = match?.[2];
  const row = match?.[4];
  // `$3` alone (a row) has its $ in the first group
  const rowFixed = col === undefined ? match?.[1] === '$' : match?.[3] === '$';
  return {
    ...(col === undefined ? {} : { col: { n: colNumber(col), fixed: match?.[1] === '$' } }),
    ...(row === undefined ? {} : { row: { n: Number(row), fixed: rowFixed } }),
  };
}

/** A reference read from its text. */
function readRef(text: string): Ref {
  const { sheet, rest } = splitSheet(text);
  const prefix = sheet === undefined ? '' : text.slice(0, text.length - rest.length);
  const [first = '', second] = rest.split(':');
  const a = endOf(first);
  const b = second === undefined ? a : endOf(second);
  const kind = a.row === undefined ? 'cols' : a.col === undefined ? 'rows' : 'cells';
  return { prefix, ...(sheet === undefined ? {} : { sheet }), kind, ends: [a, b], single: second === undefined };
}

/** One end written back. */
function endText(end: End): string {
  return `${end.col === undefined ? '' : `${end.col.fixed ? '$' : ''}${colName(end.col.n)}`}${end.row === undefined ? '' : `${end.row.fixed ? '$' : ''}${String(end.row.n)}`}`;
}

/** A reference written back (`#REF!` when it is gone). */
function refText(ref: Ref | undefined): string {
  if (ref === undefined) { return '#REF!'; }
  const [a, b] = ref.ends;
  return `${ref.prefix}${endText(a)}${ref.single ? '' : `:${endText(b)}`}`;
}

/**
 * Rewrite every reference in a formula (or a named range's reference) through `change`, which gives the new reference
 * or undefined when it is gone. String literals are left alone.
 */
export function mapRefs(formula: string, change: (ref: Ref) => Ref | undefined): string {
  let out = '';
  let at = 0;
  while (at < formula.length) {
    const char = formula[at] ?? '';
    if (char === '"') {
      // a string literal, with "" as a quote inside it
      let end = at + 1;
      while (end < formula.length) {
        if (formula[end] === '"') {
          if (formula[end + 1] === '"') { end += 2; continue; }
          break;
        }
        end += 1;
      }
      out += formula.slice(at, end + 1);
      at = end + 1;
      continue;
    }
    if (at === 0 || !BEFORE.test(formula[at - 1] ?? '')) {
      REF.lastIndex = at;
      const match = REF.exec(formula);
      const next = match === null ? '' : formula[at + match[0].length] ?? '';
      if (match !== null && !AFTER.test(next)) {
        out += refText(change(readRef(match[0])));
        at += match[0].length;
        continue;
      }
    }
    out += char;
    at += 1;
  }
  return out;
}

/** A change to a sheet's rows or columns: `count` inserted before `at`, or (negative) deleted from `at`. */
export interface Structure {
  readonly sheet: string;
  readonly axis: 'row' | 'col';
  readonly at: number;
  readonly count: number;
}

/** Whether a reference is on a sheet (its own sheet when it names none). */
function onSheet(ref: Ref, own: string, sheet: string): boolean {
  return (ref.sheet ?? own).toLowerCase() === sheet.toLowerCase();
}

/** A coordinate after an insert or delete, or undefined when it was deleted. */
function moved(n: number, change: Structure): number | undefined {
  if (change.count > 0) { return n >= change.at ? n + change.count : n; }
  const last = change.at - change.count - 1;
  if (n < change.at) { return n; }
  return n > last ? n + change.count : undefined;
}

/** One reference after an insert or delete of rows or columns. */
function restructure(ref: Ref, own: string, change: Structure): Ref | undefined {
  if (!onSheet(ref, own, change.sheet)) { return ref; }
  const key = change.axis;
  const [a, b] = ref.ends;
  const first = a[key];
  const second = b[key];
  // a whole-column ref doesn't move with rows, nor a whole-row ref with columns
  if (first === undefined || second === undefined) { return ref; }
  const low = Math.min(first.n, second.n);
  const high = Math.max(first.n, second.n);
  let newLow: number | undefined;
  let newHigh: number | undefined;
  if (change.count > 0) {
    newLow = moved(low, change);
    newHigh = moved(high, change);
  } else {
    const last = change.at - change.count - 1;
    if (low >= change.at && high <= last) { return undefined; }
    newLow = low < change.at ? low : low > last ? low + change.count : change.at;
    newHigh = high < change.at ? high : high > last ? high + change.count : change.at - 1;
  }
  if (newLow === undefined || newHigh === undefined || newHigh < newLow) { return undefined; }
  const aLow = first.n <= second.n;
  const put = (end: End, n: number, fixed: boolean): End => (key === 'row' ? { ...end, row: { n, fixed } } : { ...end, col: { n, fixed } });
  return { ...ref, ends: [put(a, aLow ? newLow : newHigh, first.fixed), put(b, aLow ? newHigh : newLow, second.fixed)] };
}

/** A formula after rows or columns are inserted or deleted on a sheet; `own` is the sheet the formula is on. */
export function shiftFormula(formula: string, own: string, change: Structure): string {
  return mapRefs(formula, (ref) => restructure(ref, own, change));
}

/**
 * A formula after rows were added at the end of a block: a range that ended on the block's last row (`end`) ends `by` rows
 * lower, so a sum over the block takes the new rows. With `fixedOnly`, only a range whose end is fixed (`B$2:B$2`).
 */
export function growRanges(formula: string, own: string, grown: { readonly sheet: string; readonly end: number; readonly by: number }, fixedOnly = false): string {
  return mapRefs(formula, (ref) => {
    const [a, b] = ref.ends;
    if (ref.single || a.row === undefined || b.row === undefined || !onSheet(ref, own, grown.sheet)) { return ref; }
    const last = a.row.n > b.row.n ? a.row : b.row;
    if (last.n !== grown.end || (fixedOnly && !last.fixed)) { return ref; }
    const row = { n: last.n + grown.by, fixed: last.fixed };
    return { ...ref, ends: last === a.row ? [{ ...a, row }, b] : [a, { ...b, row }] };
  });
}

/** A formula after a sheet is renamed: references to it carry its new name. */
export function renameInFormula(formula: string, from: string, to: string): string {
  return mapRefs(formula, (ref) => (ref.sheet !== undefined && ref.sheet.toLowerCase() === from.toLowerCase() ? { ...ref, sheet: to, prefix: `${sheetRef(to)}!` } : ref));
}

/** A formula after a sheet is removed: references to it are `#REF!`. */
export function removeSheetInFormula(formula: string, sheet: string): string {
  return mapRefs(formula, (ref) => (ref.sheet !== undefined && ref.sheet.toLowerCase() === sheet.toLowerCase() ? undefined : ref));
}

/** One end moved by a copy: only its relative parts move; off the sheet is gone. */
function copyEnd(end: End, rows: number, cols: number): End | undefined {
  const row = end.row === undefined || end.row.fixed ? end.row : { n: end.row.n + rows, fixed: false };
  const col = end.col === undefined || end.col.fixed ? end.col : { n: end.col.n + cols, fixed: false };
  if ((row !== undefined && (row.n < 1 || row.n > MAX_ROW)) || (col !== undefined && (col.n < 1 || col.n > MAX_COL))) { return undefined; }
  return { ...(col === undefined ? {} : { col }), ...(row === undefined ? {} : { row }) };
}

/**
 * A formula copied `rows` down and `cols` right (fill, sort): its relative references move with it, its `$` parts
 * stay, the way a spreadsheet copies a formula.
 */
export function copyFormula(formula: string, rows: number, cols: number): string {
  if (rows === 0 && cols === 0) { return formula; }
  return mapRefs(formula, (ref) => {
    // a whole-column ref doesn't move down, nor a whole-row ref right
    const a = copyEnd(ref.ends[0], ref.kind === 'cols' ? 0 : rows, ref.kind === 'rows' ? 0 : cols);
    const b = copyEnd(ref.ends[1], ref.kind === 'cols' ? 0 : rows, ref.kind === 'rows' ? 0 : cols);
    return a === undefined || b === undefined ? undefined : { ...ref, ends: [a, b] };
  });
}

/** The cells and ranges a formula reads, with their sheet (its own when it names none), for dependency checks. */
export function refsOf(formula: string, own: string): Array<{ sheet: string; top: number; left: number; bottom: number; right: number }> {
  const found: Array<{ sheet: string; top: number; left: number; bottom: number; right: number }> = [];
  mapRefs(formula, (ref) => {
    const [a, b] = ref.ends;
    const rowsOf = (end: End, fallback: number) => end.row?.n ?? fallback;
    const colsOf = (end: End, fallback: number) => end.col?.n ?? fallback;
    found.push({
      sheet: ref.sheet ?? own,
      top: Math.min(rowsOf(a, 1), rowsOf(b, 1)), bottom: Math.max(rowsOf(a, MAX_ROW), rowsOf(b, MAX_ROW)),
      left: Math.min(colsOf(a, 1), colsOf(b, 1)), right: Math.max(colsOf(a, MAX_COL), colsOf(b, MAX_COL)),
    });
    return ref;
  });
  return found;
}
