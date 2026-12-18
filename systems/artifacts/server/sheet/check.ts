/**
 * A sheet's check: the source read as a workbook (JSON errors with their line), then evaluated, and every cell that
 * shows an error listed with its cell, its formula and what the error means. The root errors come first: a cell that
 * errs only because it reads another erring cell is gathered into one line after them, and a circular reference is
 * one problem naming the cells in the loop. Named ranges, charts and format ranges that don't point anywhere, and an
 * empty workbook, are problems too; so are merges that overlap or hide a value, rule, table, validation and hidden
 * ranges that don't read, notes and links on keys that aren't cells or links that go nowhere, and (as warnings)
 * cells whose values break their range's validation. Assertions (`sheet_check`) are checked against evaluated values.
 */
import type { Problem } from '../../shared/types.ts';
import { a1, areaText, cellLines, inArea, MAX_COL, MAX_ROW, parseCell, parseRange, readWorkbook, usedArea, type SheetData, type Workbook } from '../../shared/sheet.ts';
import { breaks, isCellAddress, linkTarget, listItems, mergeAreas, overlaps } from '../../shared/sheet-look.ts';
import { evaluate, type CellResult, type Evaluated } from './engine.ts';
import { findRange, findSheet } from './ops.ts';
import { refsOf } from './refs.ts';

/** What each error means, in words a model acts on. */
const MEANINGS: Readonly<Record<string, string>> = {
  '#DIV/0!': 'it divides by zero (an empty or 0 cell)',
  '#NAME?': 'it uses a name the engine doesn\'t know: a misspelt function, a named range that isn\'t defined, or text without quotes',
  '#REF!': 'it refers to a cell or sheet that no longer exists',
  '#VALUE!': 'a value has the wrong type (text where a number is needed)',
  '#ERROR!': 'the formula doesn\'t parse (check its brackets, commas and quotes; arguments are separated by commas)',
  '#N/A': 'a lookup found nothing',
  '#NUM!': 'a number is out of range',
  '#NULL!': 'two ranges that don\'t meet',
  '#SPILL!': 'its result needs empty cells to spill into',
  '#CALC!': 'the calculation failed',
  '#N/IMPL!': 'it uses a function IronCalc doesn\'t have yet: write it another way',
};

/** One cell with an error. */
interface Erring {
  readonly sheet: string;
  readonly key: string;
  readonly result: CellResult;
}

/** The check of a sheet's source, and the evaluated workbook when it read. */
export function checkSheet(source: string): { problems: Problem[]; evaluated?: Evaluated } {
  const read = readWorkbook(source);
  if (!read.ok) { return { problems: [{ severity: 'error', message: read.problem, ...(read.line === undefined ? {} : { line: read.line }) }] }; }
  const evaluated = evaluate(read.book);
  return { problems: problemsOf(evaluated, cellLines(source)), evaluated };
}

/** The problems of an evaluated workbook; `lines` places cells in the source. */
export function problemsOf(evaluated: Evaluated, lines: ReadonlyMap<string, number> = new Map()): Problem[] {
  const book = evaluated.book;
  const problems: Problem[] = evaluated.problems.map((problem) => ({ severity: 'error' as const, message: problem.message, ...(problem.where === undefined ? {} : { where: problem.where }) }));
  const at = (sheet: string, key: string) => {
    const line = lines.get(`${sheet}!${key}`);
    return { where: `${sheet}!${key}`, ...(line === undefined ? {} : { line }) };
  };
  const erring: Erring[] = [];
  evaluated.sheets.forEach((sheet) => {
    for (const [key, result] of sheet.cells) {
      if (result.error !== undefined) { erring.push({ sheet: sheet.name, key, result }); }
    }
  });
  const errs = new Set(erring.map((cell) => `${cell.sheet.toLowerCase()}!${cell.key}`));
  const circular = erring.filter((cell) => cell.result.error === '#CIRC!');
  const roots: Erring[] = [];
  const followers: Erring[] = [];
  for (const cell of erring) {
    if (cell.result.error === '#CIRC!') { continue; }
    const formula = typeof cell.result.input === 'string' ? cell.result.input : '';
    const reads = refsOf(formula, cell.sheet).some((ref) => [...errs].some((name) => {
      const [sheet = '', key = ''] = name.split('!');
      const place = parseCell(key);
      return place !== undefined && sheet === ref.sheet.toLowerCase() && place.row >= ref.top && place.row <= ref.bottom && place.col >= ref.left && place.col <= ref.right && name !== `${cell.sheet.toLowerCase()}!${cell.key}`;
    }));
    (reads ? followers : roots).push(cell);
  }
  for (const cell of roots) {
    const error = cell.result.error ?? '';
    const meaning = MEANINGS[error] ?? 'the formula gives an error';
    problems.push({ severity: 'error', message: `${cell.sheet}!${cell.key} (${String(cell.result.input)}) shows ${error}: ${meaning}.`, ...at(cell.sheet, cell.key) });
  }
  if (circular.length > 0) {
    const first = circular[0];
    const names = circular.slice(0, 8).map((cell) => `${cell.sheet}!${cell.key}`).join(', ');
    problems.push({ severity: 'error', message: `Circular reference: ${names}${circular.length > 8 ? ` and ${String(circular.length - 8)} more` : ''} read each other (directly or through other cells), so none can be worked out: break the loop.`, ...(first === undefined ? {} : at(first.sheet, first.key)) });
  }
  if (followers.length > 0) {
    const last = followers[followers.length - 1];
    const names = followers.slice(0, 8).map((cell) => `${cell.sheet}!${cell.key}`).join(', ');
    problems.push({ severity: 'error', message: `${String(followers.length)} more ${followers.length === 1 ? 'cell shows an error' : 'cells show errors'} only because ${followers.length === 1 ? 'it reads' : 'they read'} the cells above: ${names}${followers.length > 8 ? ', …' : ''}. Fixing those fixes these.`, ...(last === undefined ? {} : { ...at(last.sheet, last.key), where: names }) });
  }
  problems.push(...structureProblems(book));
  for (const sheet of book.sheets) { problems.push(...lookProblems(book, sheet, evaluated.sheets.find((each) => each.name === sheet.name)?.cells, at)); }
  return problems;
}

/** Named ranges, charts and formats that don't point anywhere, and an empty workbook. */
function structureProblems(book: Workbook): Problem[] {
  const problems: Problem[] = [];
  for (const [name, ref] of Object.entries(book.names ?? {})) {
    const range = parseRange(ref);
    if (range === undefined) { problems.push({ severity: 'error', message: `The named range ${name} refers to "${ref}", which is not a range.`, where: name }); continue; }
    const sheet = findSheet(book, range.sheet);
    if (typeof sheet === 'string' || range.sheet === undefined) { problems.push({ severity: 'error', message: `The named range ${name} refers to "${ref}": ${typeof sheet === 'string' ? sheet : 'name the sheet (Budget!$B$2).'}`, where: name }); }
  }
  for (const sheet of book.sheets) {
    for (const chart of sheet.charts ?? []) {
      const found = findRange(book, chart.range, sheet.name);
      if (typeof found === 'string') { problems.push({ severity: 'error', message: `The chart "${chart.title}" on ${sheet.name} reads ${chart.range}: ${found}`, where: `${sheet.name}: ${chart.title}` }); }
    }
  }
  if (book.sheets.every((sheet) => Object.keys(sheet.cells).length === 0)) { problems.push({ severity: 'warning', message: 'The workbook is empty: set cells with artifacts/sheet_set.' }); }
  return problems;
}

/** A sheet's merges, looks, validations, notes and links that don't hold together. */
function lookProblems(book: Workbook, sheet: SheetData, results: ReadonlyMap<string, CellResult> | undefined, at: (sheet: string, key: string) => { where: string; line?: number }): Problem[] {
  const problems: Problem[] = [];
  const where = (range: string) => ({ where: `${sheet.name}!${range}` });
  const own = (range: string) => { const read = parseRange(range); return read === undefined || read.sheet !== undefined ? undefined : read.area; };
  const merges = mergeAreas(sheet);
  for (const range of sheet.merges ?? []) {
    if (own(range) === undefined) { problems.push({ severity: 'error', message: `The merged range "${range}" on ${sheet.name} is not a range of this sheet (A1:D1).`, ...where(range) }); }
  }
  merges.forEach((merge, index) => {
    const clash = merges.slice(index + 1).find((other) => overlaps(merge, other));
    if (clash !== undefined) { problems.push({ severity: 'error', message: `The merged ranges ${areaText(merge)} and ${areaText(clash)} on ${sheet.name} overlap: unmerge one (artifacts/sheet_layout).`, ...where(areaText(merge)) }); }
  });
  for (const key of Object.keys(sheet.cells)) {
    const cell = parseCell(key);
    const merge = cell === undefined ? undefined : merges.find((each) => inArea(cell, each));
    if (cell !== undefined && merge !== undefined && !(cell.row === merge.top && cell.col === merge.left)) {
      problems.push({ severity: 'error', message: `${sheet.name}!${key} is inside the merged ${areaText(merge)}, so it never shows: only ${a1({ row: merge.top, col: merge.left })} does. Move the value there (or elsewhere), or unmerge.`, ...at(sheet.name, key) });
    }
  }
  const ranges: Array<[string, string]> = [
    ...(sheet.rules ?? []).map((entry): [string, string] => ['rule', entry.range]),
    ...(sheet.tables ?? []).map((table): [string, string] => ['table', table.range]),
    ...(sheet.validations ?? []).map((validation): [string, string] => ['validation', validation.range]),
    ...(sheet.hidden ?? []).map((range): [string, string] => ['hidden', range]),
    ...(sheet.protect?.editable ?? []).map((range): [string, string] => ['editable', range]),
  ];
  for (const [what, range] of ranges) {
    if (own(range) === undefined) { problems.push({ severity: 'error', message: `The ${what} range "${range}" on ${sheet.name} is not a range of this sheet.`, ...where(range) }); }
  }
  for (const [kind, record] of [['note', sheet.notes], ['link', sheet.links]] as const) {
    for (const key of Object.keys(record ?? {})) {
      if (!isCellAddress(key)) { problems.push({ severity: 'error', message: `The ${kind} on "${key}" on ${sheet.name} is not on a cell (A1, B12).`, ...where(key) }); }
    }
  }
  for (const [key, link] of Object.entries(sheet.links ?? {})) {
    const target = linkTarget(link);
    if (target === undefined) { problems.push({ severity: 'error', message: `The link on ${sheet.name}!${key} ("${link}") goes nowhere: give https://…, mailto:… or a place in the workbook (Summary!A1).`, ...where(key) }); continue; }
    if (target.kind === 'internal' && target.sheet !== undefined && !book.sheets.some((each) => each.name.toLowerCase() === target.sheet?.toLowerCase())) {
      problems.push({ severity: 'error', message: `The link on ${sheet.name}!${key} goes to ${link}, but there is no sheet ${target.sheet}.`, ...where(key) });
    }
  }
  const used = usedArea(sheet);
  for (const validation of sheet.validations ?? []) {
    const area = own(validation.range);
    if (area === undefined) { continue; }
    if (typeof validation.list === 'string') {
      const range = parseRange(validation.list.replace(/^=/, ''));
      const sheetOf = range?.sheet ?? sheet.name;
      if (range === undefined || !book.sheets.some((each) => each.name.toLowerCase() === sheetOf.toLowerCase())) {
        problems.push({ severity: 'error', message: `The dropdown on ${sheet.name}!${validation.range} reads its items from "${validation.list}", which is not a range of the workbook.`, ...where(validation.range) });
        continue;
      }
    }
    const items = listItems(book, sheet.name, validation);
    const broken: string[] = [];
    let message = '';
    for (const [key, result] of results ?? []) {
      const cell = parseCell(key);
      if (cell === undefined || !inArea(cell, area) || (used !== undefined && (area.bottom === MAX_ROW || area.right === MAX_COL) && !inArea(cell, used))) { continue; }
      const value = result.error !== undefined ? result.error : result.value;
      const why = breaks(validation, value, items);
      if (why !== undefined) { broken.push(key); message = why; }
    }
    if (broken.length > 0) {
      const first = broken[0] ?? '';
      problems.push({ severity: 'warning', message: `${broken.length === 1 ? `${sheet.name}!${first} breaks` : `${String(broken.length)} cells of ${sheet.name}!${validation.range} break`} its validation (${message.replace(/\.$/, '')}): ${broken.slice(0, 8).join(', ')}${broken.length > 8 ? ', …' : ''}.`, ...at(sheet.name, first) });
    }
  }
  return problems;
}

/** One assertion a model makes about a cell's value (its own tests of the workbook). */
export interface Assertion {
  readonly cell: string;
  readonly equals?: string | number | boolean | undefined;
  readonly between?: readonly [number, number] | undefined;
  readonly notError?: boolean | undefined;
}

/** Each assertion checked against the evaluated workbook. */
export function checkAssertions(evaluated: Evaluated, assertions: readonly Assertion[]): Array<{ cell: string; ok: boolean; value: string; message?: string }> {
  return assertions.map((assertion) => {
    const found = findRange(evaluated.book, assertion.cell);
    if (typeof found === 'string') { return { cell: assertion.cell, ok: false, value: '', message: found }; }
    const key = a1({ row: found.area.top, col: found.area.left });
    const result = evaluated.sheets[found.index]?.cells.get(key);
    const value = result?.value ?? null;
    const shown = result?.error ?? result?.text ?? '';
    const name = `${found.sheet.name}!${key}`;
    if (result?.error !== undefined) { return { cell: name, ok: false, value: shown, message: `${name} shows ${result.error}.` }; }
    if (assertion.equals !== undefined) {
      const same = typeof assertion.equals === 'number' && typeof value === 'number' ? Math.abs(value - assertion.equals) <= 1e-9 * Math.max(1, Math.abs(assertion.equals)) : value === assertion.equals || String(value) === String(assertion.equals);
      if (!same) { return { cell: name, ok: false, value: shown, message: `${name} is ${shown}, not ${String(assertion.equals)}.` }; }
    }
    if (assertion.between !== undefined) {
      const [low, high] = assertion.between;
      if (typeof value !== 'number' || value < low || value > high) { return { cell: name, ok: false, value: shown, message: `${name} is ${shown}, not between ${String(low)} and ${String(high)}.` }; }
    }
    return { cell: name, ok: true, value: shown };
  });
}

