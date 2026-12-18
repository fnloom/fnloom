/**
 * Changes to how a sheet looks and behaves beyond its cells' formats: row heights, its layout (merged cells, hidden
 * rows and columns, gridlines, the tab's colour, frozen panes, protection), conditional formatting rules, table looks,
 * data validation, and notes and links. Each gives the new workbook or a problem that says what to do instead.
 */
import { a1, areaSize, areaText, inArea, MAX_COL, MAX_ROW, parseCell, parseRange, type Area, type SheetData, type Workbook } from '../../shared/sheet.ts';
import { hiddenOf, linkTarget, mergeAreas, overlaps, runsOf } from '../../shared/sheet-look.ts';
import type { SheetRule, SheetRuleEntry, SheetTable, SheetValidation, TableLook } from '../../shared/sheet-style.ts';
import { findRange, findSheet, tidyLooks, type Changed } from './ops.ts';
import { MAX_UNLOCKED_CELLS } from './xlsx-extras.ts';

/** A copy of the workbook with one sheet replaced. */
function withSheet(book: Workbook, index: number, sheet: SheetData): Workbook {
  return { ...book, sheets: book.sheets.map((each, at) => (at === index ? sheet : each)) };
}

/** Whether an area is a block of cells (not whole rows or columns). */
function isBlock(area: Area): boolean {
  return area.bottom !== MAX_ROW && area.right !== MAX_COL;
}

/** Set the height of rows (in pixels; a range's rows). */
export function setHeights(book: Workbook, range: string, height: number, sheet?: string): Changed {
  const found = findRange(book, range, sheet);
  if (typeof found === 'string') { return { ok: false, problem: found }; }
  if (found.area.bottom - found.area.top > 1000) { return { ok: false, problem: 'Set heights for at most 1000 rows at a time.' }; }
  const heights = { ...found.sheet.heights };
  for (let row = found.area.top; row <= found.area.bottom; row += 1) { heights[String(row)] = height; }
  return { ok: true, book: withSheet(book, found.index, { ...found.sheet, heights }), changed: found.area.bottom - found.area.top + 1 };
}

/** What sheet_layout changes. */
export interface Layout {
  readonly merge?: readonly string[] | undefined;
  readonly unmerge?: readonly string[] | undefined;
  readonly hide?: readonly string[] | undefined;
  readonly show?: readonly string[] | undefined;
  readonly gridlines?: boolean | undefined;
  readonly tab?: string | null | undefined;
  readonly freeze?: { readonly rows?: number | undefined; readonly cols?: number | undefined } | undefined;
  readonly protect?: boolean | undefined;
  readonly editable?: readonly string[] | undefined;
}

/** The most merged ranges a sheet keeps. */
export const MAX_MERGES = 1000;

/** Change a sheet's layout: merge and unmerge cells, hide and show rows and columns, gridlines, tab colour, frozen panes, protection. */
export function layoutSheet(book: Workbook, sheetName: string | undefined, layout: Layout): Changed {
  const found = findSheet(book, sheetName);
  if (typeof found === 'string') { return { ok: false, problem: found }; }
  let sheet: SheetData = { ...found.sheet };
  const own = (range: string): Area | string => {
    const read = parseRange(range);
    if (read === undefined) { return `"${range}" is not a range: write A1:D1, C:D or 5:7.`; }
    if (read.sheet !== undefined && read.sheet.toLowerCase() !== sheet.name.toLowerCase()) { return `"${range}" is on another sheet: sheet_layout changes one sheet (name it with sheet).`; }
    return read.area;
  };
  const notes: string[] = [];
  let changed = 0;
  // unmerge first, so a merge can be made again in one call
  if (layout.unmerge !== undefined) {
    const merges = mergeAreas(sheet);
    const keep: Area[] = [];
    for (const area of merges) {
      const hit = layout.unmerge.some((range) => { const target = own(range); return typeof target !== 'string' && overlaps(target, area); });
      if (hit) { changed += 1; } else { keep.push(area); }
    }
    for (const range of layout.unmerge) { const target = own(range); if (typeof target === 'string') { return { ok: false, problem: target }; } }
    sheet.merges = keep.map(areaText);
  }
  if (layout.merge !== undefined) {
    const merges = mergeAreas(sheet);
    for (const range of layout.merge) {
      const area = own(range);
      if (typeof area === 'string') { return { ok: false, problem: area }; }
      if (!isBlock(area)) { return { ok: false, problem: `Merge a block of cells (A1:D1), not whole rows or columns: ${range}.` }; }
      if (areaSize(area) < 2) { return { ok: false, problem: `${range} is one cell: a merge covers two cells or more.` }; }
      if (merges.some((each) => areaText(each) === areaText(area))) { continue; }
      const clash = merges.find((each) => overlaps(each, area));
      if (clash !== undefined) { return { ok: false, problem: `${areaText(area)} overlaps the merged ${areaText(clash)}: unmerge it first (unmerge: ["${areaText(clash)}"]).` }; }
      const filled = Object.keys(sheet.cells).filter((key) => { const cell = parseCell(key); return cell !== undefined && inArea(cell, area) && !(cell.row === area.top && cell.col === area.left); });
      if (filled.length > 0) { return { ok: false, problem: `Merging ${areaText(area)} would hide ${filled.slice(0, 6).join(', ')}${filled.length > 6 ? ', …' : ''}: only its first cell (${a1({ row: area.top, col: area.left })}) shows. Clear or move them first.` }; }
      if (merges.length >= MAX_MERGES) { return { ok: false, problem: `A sheet keeps at most ${String(MAX_MERGES)} merged ranges.` }; }
      merges.push(area);
      changed += 1;
    }
    sheet.merges = merges.map(areaText);
  }
  if (layout.hide !== undefined || layout.show !== undefined) {
    const hidden = hiddenOf(sheet);
    const lines = (ranges: readonly string[], on: boolean): string | undefined => {
      for (const range of ranges) {
        const area = own(range);
        if (typeof area === 'string') { return area; }
        if (area.top === 1 && area.bottom === MAX_ROW) {
          if (area.right - area.left > 1000) { return 'Hide or show at most 1000 columns at a time.'; }
          for (let col = area.left; col <= area.right; col += 1) { if (on) { hidden.cols.add(col); } else { hidden.cols.delete(col); } }
        } else if (area.left === 1 && area.right === MAX_COL) {
          if (area.bottom - area.top > 10_000) { return 'Hide or show at most 10000 rows at a time.'; }
          for (let row = area.top; row <= area.bottom; row += 1) { if (on) { hidden.rows.add(row); } else { hidden.rows.delete(row); } }
        } else {
          return `Hide and show whole columns (C:D) or rows (5:7), not ${range}.`;
        }
        changed += 1;
      }
      return undefined;
    };
    const problem = lines(layout.show ?? [], false) ?? lines(layout.hide ?? [], true);
    if (problem !== undefined) { return { ok: false, problem }; }
    sheet.hidden = [...runsOf(hidden.cols, 'col'), ...runsOf(hidden.rows, 'row')];
  }
  if (layout.gridlines !== undefined) {
    if (layout.gridlines) { delete sheet.gridlines; } else { sheet.gridlines = false; }
    changed += 1;
  }
  if (layout.tab !== undefined) {
    if (layout.tab === null) { delete sheet.tab; } else { sheet.tab = layout.tab; }
    changed += 1;
  }
  if (layout.freeze !== undefined) {
    const frozen = { ...sheet.frozen, ...(layout.freeze.rows === undefined ? {} : { rows: layout.freeze.rows }), ...(layout.freeze.cols === undefined ? {} : { cols: layout.freeze.cols }) };
    if ((frozen.rows ?? 0) === 0 && (frozen.cols ?? 0) === 0) { delete sheet.frozen; } else { sheet.frozen = frozen; }
    changed += 1;
  }
  if (layout.protect === false) {
    delete sheet.protect;
    changed += 1;
  } else if (layout.protect === true || layout.editable !== undefined) {
    const editable: string[] = [];
    for (const range of layout.editable ?? sheet.protect?.editable ?? []) {
      const area = own(range);
      if (typeof area === 'string') { return { ok: false, problem: area }; }
      if (!isBlock(area) || areaSize(area) > MAX_UNLOCKED_CELLS) { return { ok: false, problem: `An editable range is a block of at most ${String(MAX_UNLOCKED_CELLS)} cells (B2:B200), not ${range}.` }; }
      editable.push(areaText(area));
    }
    sheet.protect = editable.length === 0 ? {} : { editable };
    changed += 1;
    notes.push(`${sheet.name} is protected in the XLSX: ${editable.length === 0 ? 'every cell is locked' : `only ${editable.join(', ')} can be changed`} (no password; it guards against slips, not people).`);
  }
  if (changed === 0) { return { ok: false, problem: 'Nothing to change: give merge, unmerge, hide, show, gridlines, tab, freeze, protect or editable.' }; }
  sheet = tidyLooks(sheet);
  return { ok: true, book: withSheet(book, found.index, sheet), changed, ...(notes.length === 0 ? {} : { note: notes.join(' ') }) };
}

/** The same rule slot: a scale, bar or icons rule (one of each per range) or a compare rule with its op. */
function sameSlot(x: SheetRule, y: SheetRule): boolean {
  if (x.kind !== y.kind) { return false; }
  if (x.kind === 'compare' && y.kind === 'compare') { return x.op === y.op; }
  if (x.kind === 'text' && y.kind === 'text') { return x.contains === y.contains; }
  if (x.kind === 'formula' && y.kind === 'formula') { return x.formula === y.formula; }
  return true;
}

/** Add a rule to a range (replacing the range's rule of the same kind), or with `remove`, take the range's rules (of that kind) away. */
export function setRule(book: Workbook, range: string, rule: SheetRule | undefined, remove: boolean, sheet?: string): Changed {
  const found = findRange(book, range, sheet);
  if (typeof found === 'string') { return { ok: false, problem: found }; }
  const key = areaText(found.area);
  const rules: SheetRuleEntry[] = [...(found.sheet.rules ?? [])];
  if (remove) {
    const kept = rules.filter((entry) => !(entry.range === key && (rule === undefined || entry.rule.kind === rule.kind)));
    if (kept.length === rules.length) { return { ok: false, problem: `${found.sheet.name} has no ${rule === undefined ? '' : `${rule.kind} `}rule on ${key}${rules.length === 0 ? '' : `: its rules are on ${[...new Set(rules.map((entry) => `${entry.range} (${entry.rule.kind})`))].join(', ')}`}.` }; }
    return { ok: true, book: withSheet(book, found.index, tidyLooks({ ...found.sheet, rules: kept })), changed: rules.length - kept.length };
  }
  if (rule === undefined) { return { ok: false, problem: 'Give the rule: {kind: "scale", colors: ["#f8696b", "#63be7b"]}, {kind: "compare", op: ">", value: 1000, style: {fill: "#fde2e2"}} and so on.' }; }
  if (rule.kind === 'compare' && rule.op === 'between' && rule.value2 === undefined) { return { ok: false, problem: 'A between rule needs value2 (the upper end).' }; }
  if ('style' in rule && Object.keys(rule.style).length === 0) { return { ok: false, problem: 'Give the rule a style: fill, color or bold.' }; }
  const at = rules.findIndex((entry) => entry.range === key && sameSlot(entry.rule, rule));
  if (at >= 0) { rules[at] = { range: key, rule }; } else {
    if (rules.length >= 200) { return { ok: false, problem: 'A sheet keeps at most 200 rules.' }; }
    rules.push({ range: key, rule });
  }
  return { ok: true, book: withSheet(book, found.index, { ...found.sheet, rules }), changed: 1 };
}

/** Give a range a table look (replacing one on the same range); look none without filter or totals takes it away. */
export function setTableStyle(book: Workbook, range: string, table: { look: TableLook; color?: string | undefined; totals?: boolean | undefined; filter?: boolean | undefined }, sheet?: string): Changed {
  const found = findRange(book, range, sheet);
  if (typeof found === 'string') { return { ok: false, problem: found }; }
  if (!isBlock(found.area)) { return { ok: false, problem: 'A table is a block with its header row (A1:D20), not whole rows or columns.' }; }
  if (found.area.bottom === found.area.top) { return { ok: false, problem: 'A table has a header row and at least one row under it.' }; }
  const key = areaText(found.area);
  const tables: SheetTable[] = (found.sheet.tables ?? []).filter((each) => each.range !== key);
  const clash = tables.find((each) => { const area = parseRange(each.range)?.area; return area !== undefined && overlaps(area, found.area); });
  if (clash !== undefined) { return { ok: false, problem: `${key} overlaps the table on ${clash.range}: style that range, or take its look away (look none).` }; }
  const entry: SheetTable = { range: key, look: table.look, ...(table.color === undefined ? {} : { color: table.color }), ...(table.totals === true ? { totals: true } : {}), ...(table.filter === true ? { filter: true } : {}) };
  if (table.look !== 'none' || table.totals === true || table.filter === true) {
    if (tables.length >= 100) { return { ok: false, problem: 'A sheet keeps at most 100 tables.' }; }
    tables.push(entry);
  }
  const filters = tables.filter((each) => each.filter === true);
  const note = filters.length > 1 ? `Excel puts filter buttons on one range per sheet: ${filters[0]?.range ?? ''} has them in the XLSX.` : undefined;
  return { ok: true, book: withSheet(book, found.index, tidyLooks({ ...found.sheet, tables })), changed: 1, ...(note === undefined ? {} : { note }) };
}

/** Set what a range accepts (replacing a validation on the same range), or with `remove`, take it away. */
export function setValidation(book: Workbook, validation: SheetValidation, remove: boolean, sheet?: string): Changed {
  const found = findRange(book, validation.range, sheet);
  if (typeof found === 'string') { return { ok: false, problem: found }; }
  const key = areaText(found.area);
  const list = found.sheet.validations ?? [];
  const kept = list.filter((each) => each.range !== key);
  if (remove) {
    if (kept.length === list.length) { return { ok: false, problem: `${found.sheet.name} has no validation on ${key}.` }; }
    return { ok: true, book: withSheet(book, found.index, tidyLooks({ ...found.sheet, validations: kept })), changed: 1 };
  }
  const kinds = [validation.list, validation.number, validation.date].filter((each) => each !== undefined).length;
  if (kinds !== 1) { return { ok: false, problem: 'Give one of list (items, or a range like Lists!A1:A5), number ({min, max, whole}) or date ({after, before} as yyyy-mm-dd).' }; }
  if (typeof validation.list === 'string') {
    const target = findRange(book, validation.list.replace(/^=/, ''), found.sheet.name);
    if (typeof target === 'string') { return { ok: false, problem: `The list's range: ${target}` }; }
  }
  if (validation.date !== undefined) {
    for (const value of [validation.date.after, validation.date.before]) {
      if (value !== undefined && !/^\d{4}-\d{1,2}-\d{1,2}$/.test(value)) { return { ok: false, problem: `"${value}" is not a date: write yyyy-mm-dd (2026-01-31).` }; }
    }
  }
  if (validation.number?.min !== undefined && validation.number.max !== undefined && validation.number.min > validation.number.max) { return { ok: false, problem: 'number.min is above number.max.' }; }
  if (kept.length >= 200) { return { ok: false, problem: 'A sheet keeps at most 200 validations.' }; }
  const entry: SheetValidation = { ...validation, range: key };
  const note = Array.isArray(entry.list) && entry.list.join(',').length > 255 ? 'The list is over 255 characters, too long for an XLSX dropdown: the app keeps it, the file leaves it out. Keep the items in a range and point list at it.' : undefined;
  return { ok: true, book: withSheet(book, found.index, { ...found.sheet, validations: [...kept, entry] }), changed: areaSize(found.area), ...(note === undefined ? {} : { note }) };
}

/** Set (or with null, remove) a cell's note and link. */
export function annotate(book: Workbook, cell: string, note: string | null | undefined, link: string | null | undefined, sheet?: string): Changed {
  const found = findRange(book, cell, sheet);
  if (typeof found === 'string') { return { ok: false, problem: found }; }
  if (found.area.top !== found.area.bottom || found.area.left !== found.area.right) { return { ok: false, problem: `Annotate one cell (B2), not ${cell}.` }; }
  if (note === undefined && link === undefined) { return { ok: false, problem: 'Give note or link (null removes one).' }; }
  const key = a1({ row: found.area.top, col: found.area.left });
  const next: SheetData = { ...found.sheet };
  if (note !== undefined) {
    const notes = { ...next.notes };
    if (note === null) { Reflect.deleteProperty(notes, key); } else { notes[key] = note; }
    next.notes = notes;
  }
  if (link !== undefined) {
    const links = { ...next.links };
    if (link === null) { Reflect.deleteProperty(links, key); } else {
      const target = linkTarget(link);
      if (target === undefined) { return { ok: false, problem: `"${link}" is not a link: give https://…, mailto:… or a place in the workbook (Summary!A1).` }; }
      const to = target.kind === 'internal' && target.sheet !== undefined ? findSheet(book, target.sheet) : undefined;
      if (typeof to === 'string') { return { ok: false, problem: `The link goes to ${link}, but ${to}` }; }
      links[key] = link.trim();
    }
    next.links = links;
  }
  return { ok: true, book: withSheet(book, found.index, tidyLooks(next)), changed: 1 };
}
