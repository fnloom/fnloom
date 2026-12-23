/**
 * How sheets look and behave beyond their cells: fuller formats (presets, fonts, borders, indents, heights), layout
 * (merges, hidden rows and columns, gridlines, tab colour, protection), conditional formatting rules evaluated by the
 * engine, table looks, validation, notes and links; each through its op, the source's own form, the check, the Typst
 * picture, and the XLSX both ways (the file's parts opened and looked at, then imported back). Inserting and deleting
 * rows and columns, sorting and renaming move them all.
 */
import type { CfRule } from '@ironcalc/nodejs';
import { describe, expect, it } from 'vitest';
import { readWorkbook, writeWorkbook, type Workbook } from '../../shared/sheet.ts';
import { breaks, dateSerial, formatLayers, hiddenOf, lookAt, mergeAt, mergeAreas, serialDate, sheetLooks, tableLayers, tint } from '../../shared/sheet-look.ts';
import { numberFormat, type SheetRule } from '../../shared/sheet-style.ts';
import type { Outside } from '../pipeline.ts';
import {
  annotate, checkSheet, clearRange, evaluate, fillRange, formatRange, fromXlsx, layoutSheet, makeSheetFile, outlineBook, partsOf, rangeTypst, readExtras, renameSheet,
  restructure, setCells, setHeights, setRule, setTableStyle, setValidation, sheetRuleLooks, sortRange, toXlsx, xlsxNotes,
} from './index.ts';
import { cfRuleOf, excelIconSets, iconGlyph, sheetRuleOf } from './rules.ts';
import { areasOf, placePart, tidySheet, tidyStyles } from './xlsx-extras.ts';

/** A matcher typed as what it stands in for. */
const containing = (text: string): unknown => expect.stringContaining(text);

/** A change that must work. */
function ok(changed: { ok: true; book: Workbook } | { ok: false; problem: string }): Workbook {
  if (!changed.ok) { throw new Error(changed.problem); }
  return changed.book;
}

/** A change that must fail, with its problem. */
function problem(changed: { ok: true } | { ok: false; problem: string }): string {
  return changed.ok ? '' : changed.problem;
}

const outside: Outside = {
  browserMermaid: () => Promise.resolve(undefined),
  widget: () => Promise.resolve({ problem: 'no widgets here' }),
  resource: () => Promise.resolve({ problem: 'none' }),
};

/** A tracker using every look. */
export const TRACKER: Workbook = {
  sheets: [{
    name: 'Tracker',
    cells: {
      A1: 'Spring budget', A2: 'Item', B2: 'Cost', C2: 'Share', D2: 'Status', E2: 'Due', F2: 'Helper',
      A3: 'Rent', B3: 1200, C3: '=B3/B$7', D3: 'Done', E3: '2026-01-05', F3: 1,
      A4: 'Food', B4: 450, C4: '=B4/B$7', D4: 'Open', E4: '2026-02-10', F4: 2,
      A5: 'Travel', B5: 900, C5: '=B5/B$7', D5: 'Late', E5: '2026-03-01', F5: 3,
      A6: 'Gifts', B6: 120, C6: '=B6/B$7', D6: 'Open', E6: '2026-04-20', F6: 4,
      A7: 'Total', B7: '=SUM(B3:B6)', C7: '=SUM(C3:C6)',
    },
    styles: {
      A1: { bold: true, size: 16, align: 'center', valign: 'middle', font: 'serif' },
      'B3:B7': { format: 'currency' }, 'C3:C7': { format: 'percent' }, 'E3:E6': { format: 'date' },
      A4: { indent: 1, italic: true }, A6: { strike: true },
      'A2:E7': { border: { sides: 'outer', style: 'medium', color: '#334155' } },
    },
    widths: { A: 120 },
    heights: { 1: 36 },
    merges: ['A1:E1'],
    hidden: ['F:F'],
    gridlines: false,
    tab: '#0f766e',
    tables: [{ range: 'A2:E7', look: 'banded', color: '#0f766e', totals: true, filter: true }],
    rules: [
      { range: 'B3:B6', rule: { kind: 'bar', color: '#638ec6' } },
      { range: 'C3:C6', rule: { kind: 'scale', colors: ['#f8696b', '#ffeb84', '#63be7b'] } },
      { range: 'B3:B6', rule: { kind: 'compare', op: '>', value: 1000, style: { color: '#b91c1c', bold: true } } },
      { range: 'D3:D6', rule: { kind: 'text', contains: 'Late', style: { fill: '#fde2e2' } } },
    ],
    validations: [
      { range: 'D3:D20', list: ['Open', 'Done', 'Late'], message: 'Pick a status.' },
      { range: 'B3:B20', number: { min: 0, max: 100000 } },
    ],
    notes: { B3: 'From the lease.' },
    links: { A3: 'https://example.com/lease', A7: 'Tracker!B7' },
    protect: { editable: ['B3:B6', 'D3:D6'] },
  }],
};

describe('sheet formats: presets, fonts, borders, indents, heights', () => {
  it('writes presets as codes and lays borders over borders', () => {
    expect(numberFormat('currency')).toBe('$#,##0.00');
    expect(numberFormat('0.0')).toBe('0.0');
    let book = ok(formatRange(TRACKER, 'G1:H2', { format: 'percent', border: { sides: 'outer', style: 'thick' } }, false));
    expect(book.sheets[0]?.styles?.['G1:H2']).toEqual({ format: '0.0%', border: { sides: 'outer', style: 'thick' } });
    book = ok(formatRange(book, 'G1:H2', { border: { sides: 'inner', style: 'thin', color: '#999' } }, false));
    expect(book.sheets[0]?.styles?.['G1:H2']?.border).toEqual([{ sides: 'outer', style: 'thick' }, { sides: 'inner', style: 'thin', color: '#999' }]);
    book = ok(formatRange(book, 'G1:H2', { border: { sides: 'none' } }, false));
    expect(book.sheets[0]?.styles?.['G1:H2']?.border).toEqual({ sides: 'none' });
    const heights = ok(setHeights(book, '3:4', 30));
    expect(heights.sheets[0]?.heights).toEqual({ 1: 36, 3: 30, 4: 30 });
  });

  it('places each border side by where the cell sits in its range', () => {
    const sheet = { styles: { 'A1:C3': { border: [{ sides: 'outer' as const, style: 'thick' as const }, { sides: 'inner' as const }] } } };
    expect(lookAt(sheet, 1, 1)).toMatchObject({ top: { style: 'thick' }, left: { style: 'thick' }, right: { style: 'thin' }, bottom: { style: 'thin' } });
    expect(lookAt(sheet, 2, 2)).toMatchObject({ top: { style: 'thin' }, left: { style: 'thin' }, right: { style: 'thin' }, bottom: { style: 'thin' } });
    expect(lookAt(sheet, 3, 3)).toMatchObject({ bottom: { style: 'thick' }, right: { style: 'thick' }, top: { style: 'thin' } });
    expect(lookAt({ styles: { ...sheet.styles, B2: { border: { sides: 'none' } } } }, 2, 2)).toEqual({});
  });

  it('keeps fonts, borders, indents and heights in the XLSX and reads them back', () => {
    const bytes = toXlsx(TRACKER);
    const back = fromXlsx(bytes).book.sheets[0];
    expect(back?.styles?.['A1']).toMatchObject({ bold: true, size: 16, font: 'serif', align: 'center', valign: 'middle' });
    expect(back?.styles?.['A4']).toMatchObject({ indent: 1, italic: true });
    expect(back?.styles?.['A6']).toMatchObject({ strike: true });
    // the banded table's header and the outer medium line come back as cell borders
    const edges = Object.entries(back?.styles ?? {}).filter(([, format]) => format.border !== undefined);
    expect(edges.length).toBeGreaterThan(0);
    expect(JSON.stringify(back?.styles)).toContain('"medium"');
    expect(back?.heights?.['1']).toBe(36);
    expect(partsOf(bytes).styles).toMatch(/indent="1"/);
  });
});

describe('sheet layout: merges, hidden rows and columns, gridlines, tab, freeze, protection', () => {
  it('writes the file as Excel reads it: its units, named fonts, dashed lines, links and the edges of a merged cell', () => {
    const book: Workbook = { sheets: [{
      name: 'S', cells: { A1: 'Block', D1: 'https', E1: 'Own' }, widths: { D: 140 }, heights: { 1: 36 }, merges: ['A1:B2'],
      styles: { A1: { font: 'serif', border: { sides: 'all', style: 'thin' } }, D5: { border: { sides: 'all', style: 'dashed' } }, E1: { color: '#ff0000' } },
      links: { D1: 'https://example.com', E1: 'https://example.com' },
    }, { name: 'Plain', cells: { A1: 1 } }] };
    const bytes = toXlsx(book);
    const { sheet, styles } = partsOf(bytes);
    // 140 pixels are 20 digits of 7 pixels, 36 pixels are 27 points, and a column nobody sized is as wide as the app's
    expect(sheet).toMatch(/<col min="4" max="4" width="20" /);
    expect(sheet).toMatch(/<row r="1"[^>]* ht="27"/);
    expect(sheet).toContain('<sheetFormatPr defaultColWidth="12.8571"');
    expect(partsOf(bytes, 1).sheet).toContain('<sheetFormatPr defaultColWidth="12.8571"');
    // the theme's font is only the workbook's own font's, so Cambria is Cambria
    const fonts = [...styles.matchAll(/<font>.*?<\/font>/g)].map((match) => match[0]);
    expect(fonts.find((font) => font.includes('Cambria'))).not.toContain('<scheme');
    expect(fonts[0]).toContain('<scheme');
    expect(styles).toContain('style="mediumDashed"');
    expect(styles).not.toContain('mediumdashed');
    const back = fromXlsx(bytes).book.sheets[0];
    expect(back).toMatchObject({ widths: { D: 140 }, heights: { 1: 36 }, links: { D1: 'https://example.com' } });
    const looks = sheetLooks(back ?? {});
    expect(looks(1, 2)).toMatchObject({ top: { style: 'thin' }, right: { style: 'thin' } });
    expect(looks(2, 1)).toMatchObject({ left: { style: 'thin' }, bottom: { style: 'thin' } });
    expect(looks(2, 1).top).toBeUndefined();
    // a link looks like one in the file and is only a link here; one with its own colour keeps it
    expect(styles).toContain('FF1D4ED8');
    expect(looks(1, 4)).toEqual({});
    expect(looks(1, 5)).toEqual({ color: '#FF0000' });
  });

  it('leaves the parts of a file it has nothing to put right in', () => {
    expect(tidyStyles('<fonts/>')).toBe('<fonts/>');
    expect(tidySheet('<worksheet><sheetData><row r="1"/></sheetData></worksheet>', 70)).toBe('<worksheet><sheetFormatPr defaultColWidth="10" defaultRowHeight="15"/><sheetData><row r="1"/></sheetData></worksheet>');
  });

  it('merges and unmerges, refusing a merge that would hide a value or overlap another', () => {
    const base: Workbook = { sheets: [{ name: 'S', cells: { A1: 'Title', B2: 5 } }] };
    let book = ok(layoutSheet(base, undefined, { merge: ['A1:C1'] }));
    expect(book.sheets[0]?.merges).toEqual(['A1:C1']);
    expect(problem(layoutSheet(base, undefined, { merge: ['A1:B2'] }))).toContain('would hide B2');
    expect(problem(layoutSheet(book, undefined, { merge: ['B1:D1'] }))).toContain('overlaps the merged A1:C1');
    expect(problem(layoutSheet(book, undefined, { merge: ['A:A'] }))).toContain('block of cells');
    book = ok(layoutSheet(book, undefined, { unmerge: ['B1'], merge: ['A1:D1'] }));
    expect(book.sheets[0]?.merges).toEqual(['A1:D1']);
    expect(mergeAt(mergeAreas(book.sheets[0] ?? { merges: [] }), 1, 1)).toMatchObject({ first: true });
    // a write inside a merge (not its first cell) is a check error
    const written = ok(setCells(book, 'B1', [['hidden']]));
    const checked = checkSheet(writeWorkbook(written));
    expect(checked.problems.find((each) => each.where === 'S!B1')).toMatchObject({ severity: 'error', message: containing('inside the merged A1:D1') });
  });

  it('hides and shows whole rows and columns as runs, and sets gridlines, tab, freeze and protection', () => {
    const base: Workbook = { sheets: [{ name: 'S', cells: { A1: 1 } }] };
    let book = ok(layoutSheet(base, undefined, { hide: ['C:D', 'F:F', '5:7'], gridlines: false, tab: '#ff8800', freeze: { rows: 1 } }));
    expect(book.sheets[0]).toMatchObject({ hidden: ['C:D', 'F:F', '5:7'], gridlines: false, tab: '#ff8800', frozen: { rows: 1 } });
    book = ok(layoutSheet(book, undefined, { show: ['D:D', '6:6'], gridlines: true, tab: null }));
    expect(book.sheets[0]?.hidden).toEqual(['C:C', 'F:F', '5:5', '7:7']);
    expect(book.sheets[0]?.gridlines).toBeUndefined();
    expect(book.sheets[0]?.tab).toBeUndefined();
    expect(hiddenOf(book.sheets[0] ?? { hidden: [] }).cols.has(6)).toBe(true);
    expect(problem(layoutSheet(book, undefined, { hide: ['A1:B2'] }))).toContain('whole columns');
    const locked = layoutSheet(book, undefined, { protect: true, editable: ['B2:B9'] });
    expect(locked.ok && locked.note).toContain('only B2:B9 can be changed');
    expect(ok(locked).sheets[0]?.protect).toEqual({ editable: ['B2:B9'] });
    expect(problem(layoutSheet(book, undefined, { protect: true, editable: ['B:B'] }))).toContain('block');
    expect(ok(layoutSheet(ok(locked), undefined, { protect: false })).sheets[0]?.protect).toBeUndefined();
    expect(problem(layoutSheet(book, undefined, {}))).toContain('Nothing to change');
  });

  it('writes merges, hidden rows and columns, gridlines, the tab colour and protection into the XLSX in schema order, and reads them back', () => {
    const bytes = toXlsx(TRACKER);
    const { sheet, styles } = partsOf(bytes);
    expect(sheet).toContain('<mergeCells count="1"><mergeCell ref="A1:E1"/></mergeCells>');
    expect(sheet).toContain('<tabColor rgb="FF0F766E"/>');
    expect(sheet).toContain('showGridLines="0"');
    expect(sheet).toMatch(/<col min="6" max="6"[^>]*hidden="1"/);
    expect(sheet).toContain('<sheetProtection sheet="1"');
    // the editable cells' styles are unlocked copies
    expect(styles).toContain('<protection locked="0"/>');
    const order = ['<sheetPr', '<sheetData', '<sheetProtection', '<autoFilter', '<mergeCells', '<conditionalFormatting', '<dataValidations', '<hyperlinks', '<legacyDrawing'].map((tag) => sheet.indexOf(tag));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((x, y) => x - y)).toEqual(order);
    const back = fromXlsx(bytes).book.sheets[0];
    expect(back).toMatchObject({ merges: ['A1:E1'], hidden: ['F:F'], gridlines: false, tab: '#0f766e', protect: { editable: ['B3:B6', 'D3:D6'] } });
  });

  it('puts a part after the last part before it in the schema, replacing one already there', () => {
    const doc = '<worksheet><sheetData/><hyperlinks/></worksheet>';
    expect(placePart(doc, 'mergeCells', '<mergeCells/>')).toBe('<worksheet><sheetData/><mergeCells/><hyperlinks/></worksheet>');
    expect(placePart('<worksheet><sheetPr/><sheetData/></worksheet>', 'sheetPr', '<sheetPr><tabColor/></sheetPr>')).toBe('<worksheet><sheetPr><tabColor/></sheetPr><sheetData/></worksheet>');
    expect(areasOf(['B2', 'C2', 'B3', 'C3', 'E5'])).toEqual(['B2:C3', 'E5']);
  });
});

describe('sheet rules: conditional formatting evaluated by the engine', () => {
  it('adds, replaces and removes rules by range and kind', () => {
    const base: Workbook = { sheets: [{ name: 'S', cells: { A1: 1, A2: 5, A3: 9 } }] };
    const scale: SheetRule = { kind: 'scale', colors: ['#ffffff', '#00aa00'] };
    let book = ok(setRule(base, 'A1:A3', scale, false));
    book = ok(setRule(book, 'A1:A3', { kind: 'scale', colors: ['#ffffff', '#0000aa'] }, false));
    book = ok(setRule(book, 'A1:A3', { kind: 'compare', op: '>', value: 4, style: { bold: true } }, false));
    book = ok(setRule(book, 'A1:A3', { kind: 'compare', op: '<', value: 2, style: { color: '#ff0000' } }, false));
    expect(book.sheets[0]?.rules?.map((entry) => entry.rule.kind)).toEqual(['scale', 'compare', 'compare']);
    expect(problem(setRule(base, 'A1:A3', { kind: 'compare', op: 'between', value: 1, style: { bold: true } }, false))).toContain('value2');
    expect(problem(setRule(base, 'A1:A3', { kind: 'text', contains: 'x', style: {} }, false))).toContain('style');
    book = ok(setRule(book, 'A1:A3', { kind: 'compare', op: '>', value: 0, style: { bold: true } }, true));
    expect(book.sheets[0]?.rules?.map((entry) => entry.rule.kind)).toEqual(['scale']);
    expect(problem(setRule(base, 'A1:A3', undefined, true))).toContain('no rule');
    expect(book.sheets[0]?.rules).toBeDefined();
    expect(ok(setRule(book, 'A1:A3', undefined, true)).sheets[0]?.rules).toBeUndefined();
  });

  it('works out each cell\'s look: scales, bars, icons, compares, text, top, duplicates and formulas', () => {
    const book: Workbook = {
      sheets: [{
        name: 'S',
        cells: { A1: 10, A2: 20, A3: 30, A4: 40, B1: 'apple', B2: 'pear', B3: 'apple', C1: 1, C2: 2 },
        rules: [
          { range: 'A1:A4', rule: { kind: 'compare', op: '>=', value: 30, style: { fill: '#ffcccc', bold: true } } },
          { range: 'A1:A4', rule: { kind: 'bar' } },
          { range: 'A1:A4', rule: { kind: 'icons', set: 'arrows' } },
          { range: 'B1:B3', rule: { kind: 'duplicates', style: { fill: '#ffff00' } } },
          { range: 'B1:B3', rule: { kind: 'text', contains: 'pe', style: { color: '#ff0000' } } },
          { range: 'C1:C2', rule: { kind: 'formula', formula: '=$C1>1', style: { fill: '#00ff00' } } },
        ],
      }],
    };
    const looks = sheetRuleLooks(book, 0);
    expect(looks.get('A4')).toMatchObject({ fill: '#ffcccc', bold: true, bar: { value: 1 }, icon: { glyph: '▲' } });
    expect(looks.get('A1')?.fill).toBeUndefined();
    expect(looks.get('A1')?.icon?.glyph).toBe('▼');
    expect(looks.get('B1')?.fill).toBe('#ffff00');
    expect(looks.get('B2')?.color).toBe('#ff0000');
    expect(looks.get('C2')?.fill).toBe('#00ff00');
    expect(looks.get('C1')).toBeUndefined();
    const scaled = sheetRuleLooks({ sheets: [{ name: 'S', cells: { A1: 0, A2: 10 }, rules: [{ range: 'A1:A2', rule: { kind: 'scale', colors: ['#ffffff', '#00aa00'] } }] }] }, 0);
    expect(scaled.get('A2')?.fill).toBe('#00aa00');
    expect(iconGlyph('Star')).toBe('★');
  });

  it('compares with text and formulas as Excel does', () => {
    const matches = (op: '=' | '!=' | '>' | 'between', value: string, value2?: string) => [...sheetRuleLooks({ sheets: [{
      name: 'S', cells: { A1: 'Open', A2: 'Done', A3: 'open', B1: 2, C1: 1, C2: 2, C3: 3 },
      rules: [{ range: value.startsWith('=') ? 'C1:C3' : 'A1:A3', rule: { kind: 'compare', op, value, ...(value2 === undefined ? {} : { value2 }), style: { fill: '#dbeafe' } } }],
    }] }, 0).keys()];
    expect(matches('=', 'Open')).toEqual(['A1', 'A3']);
    expect(matches('!=', 'Open')).toEqual(['A2']);
    expect(matches('>', '=$B$1')).toEqual(['C3']);
    expect(matches('between', '=$B$1', '=$B$1+1')).toEqual(['C2', 'C3']);
  });

  it('maps each rule to the engine\'s and back', () => {
    const rules: SheetRule[] = [
      { kind: 'scale', colors: ['#ffffff', '#ff0000', '#00ff00'] }, { kind: 'bar', color: '#123456' }, { kind: 'icons', set: 'flags' },
      { kind: 'compare', op: 'between', value: 1, value2: 5, style: { fill: '#eeeeee' } }, { kind: 'compare', op: '=', value: 'Done', style: { bold: true } },
      { kind: 'text', contains: 'x', style: { color: '#ff0000' } }, { kind: 'top', count: 3, style: { bold: true } }, { kind: 'bottom', count: 10, percent: true, style: { bold: true } },
      { kind: 'duplicates', style: { bold: true } }, { kind: 'blanks', style: { bold: true } }, { kind: 'errors', style: { bold: true } },
      { kind: 'above-average', style: { bold: true } }, { kind: 'below-average', style: { bold: true } }, { kind: 'formula', formula: '=$A1>2', style: { bold: true } },
    ];
    for (const rule of rules) {
      const engine = cfRuleOf(rule);
      const dxf = 'format' in engine ? engine.format : {};
      const stored: CfRule = engine.type === 'ColorScale' || engine.type === 'DataBar' || engine.type === 'IconSet' || engine.type === 'IconRating' ? engine : (({ format: _format, ...rest }) => rest)(engine);
      expect(sheetRuleOf(stored, dxf)?.kind).toBe(rule.kind);
    }
    expect(cfRuleOf({ kind: 'compare', op: '=', value: 'Done', style: {} })).toMatchObject({ formula: '"Done"' });
    expect(excelIconSets([{ range: 'A1', rule: { kind: 'icons', set: 'traffic' } }, { range: 'A1', rule: { kind: 'icons', set: 'stars' } }])).toEqual(['3Symbols2', '3TrafficLights1']);
  });

  it('gives the lowest value its icon in Excel, and keeps a text compare a compare', () => {
    const { sheet } = partsOf(toXlsx({ sheets: [{ name: 'S', cells: { A1: 1, A2: 2, A3: 3, B1: 'Open' }, rules: [{ range: 'A1:A3', rule: { kind: 'icons', set: 'arrows' } }, { range: 'B1:B3', rule: { kind: 'compare', op: '=', value: 'Open', style: { bold: true } } }] }] }));
    expect(sheet).toContain('<iconSet iconSet="3Arrows"><cfvo type="percent" val="0"/>');
    expect(sheet).not.toContain('gte="0"');
    expect(sheet).toMatch(/type="cellIs"[^>]* operator="equal"/);
  });

  it('writes rules into the XLSX (icon sets by name, the first rule on top) and imports them back in order', () => {
    const book: Workbook = { sheets: [{ name: 'S', cells: { A1: 1, A2: 2, A3: 3 }, rules: [{ range: 'A1:A3', rule: { kind: 'compare', op: '>', value: 1, style: { fill: '#ffcccc' } } }, { range: 'A1:A3', rule: { kind: 'icons', set: 'traffic' } }] }] };
    const bytes = toXlsx(book);
    const { sheet } = partsOf(bytes);
    expect(sheet.match(/<conditionalFormatting/g)?.length).toBe(2);
    expect(sheet).toContain('iconSet="3TrafficLights1"');
    expect(sheet).toMatch(/type="cellIs"[^>]*priority="1"/);
    const back = fromXlsx(bytes).book.sheets[0]?.rules;
    expect(back?.map((entry) => entry.rule.kind)).toEqual(['compare', 'icons']);
    expect(back?.[0]).toEqual({ range: 'A1:A3', rule: { kind: 'compare', op: '>', value: 1, style: { fill: '#ffcccc' } } });
    expect(back?.[1]?.rule).toEqual({ kind: 'icons', set: 'traffic' });
  });
});

describe('sheet tables: one look kept and laid out on build', () => {
  it('lays a look over its range: header, bands, totals', () => {
    const layers = tableLayers({ range: 'A1:C5', look: 'banded', color: '#0f766e', totals: true });
    expect(layers[0]).toEqual({ area: { top: 1, bottom: 1, left: 1, right: 3 }, format: { bold: true, fill: '#0f766e', color: '#ffffff' } });
    expect(layers.some((layer) => layer.area.top === 3 && layer.format.fill === tint('#0f766e', 0.85))).toBe(true);
    expect(layers[layers.length - 1]?.format).toMatchObject({ bold: true, border: { sides: 'top' } });
    for (const look of ['plain', 'header', 'ledger', 'accent'] as const) { expect(tableLayers({ range: 'A1:C5', look }).length).toBeGreaterThan(0); }
    expect(tableLayers({ range: 'A1:C5', look: 'none' })).toEqual([]);
    // formats lie over the table's look
    const sheet = { tables: [{ range: 'A1:C5', look: 'banded' as const }], styles: { A1: { fill: '#000000' } } };
    expect(formatLayers(sheet)).toHaveLength(tableLayers(sheet.tables[0] ?? { range: 'A1', look: 'none' }).length + 1);
    expect(sheetLooks(sheet)(1, 1).fill).toBe('#000000');
    expect(sheetLooks(sheet)(1, 2).fill).toBe('#2563eb');
  });

  it('keeps one table per range, refuses overlaps, and notes that only one filter goes in the XLSX', () => {
    const base: Workbook = { sheets: [{ name: 'S', cells: {} }] };
    let book = ok(setTableStyle(base, 'A1:C9', { look: 'banded', filter: true }));
    book = ok(setTableStyle(book, 'A1:C9', { look: 'ledger', color: '#123456', filter: true }));
    expect(book.sheets[0]?.tables).toEqual([{ range: 'A1:C9', look: 'ledger', color: '#123456', filter: true }]);
    expect(problem(setTableStyle(book, 'B5:D12', { look: 'plain' }))).toContain('overlaps');
    expect(problem(setTableStyle(book, 'A1:C1', { look: 'plain' }))).toContain('header row');
    const second = setTableStyle(book, 'E1:F9', { look: 'plain', filter: true });
    expect(second.ok && second.note).toContain('one range per sheet');
    expect(xlsxNotes(ok(second))[0]).toContain('first table with filter');
    expect(ok(setTableStyle(book, 'A1:C9', { look: 'none' })).sheets[0]?.tables).toBeUndefined();
    expect(partsOf(toXlsx(book)).sheet).toContain('<autoFilter ref="A1:C9"/>');
  });
});

describe('sheet validation: lists, numbers and dates', () => {
  it('says what breaks a validation', () => {
    expect(breaks({ range: 'A1', list: ['Open', 'Done'] }, 'open', ['Open', 'Done'])).toBeUndefined();
    expect(breaks({ range: 'A1', list: ['Open', 'Done'] }, 'Late', ['Open', 'Done'])).toContain('Pick one of: Open, Done');
    expect(breaks({ range: 'A1', number: { min: 0, max: 10, whole: true } }, 2.5, [])).toContain('a whole number from 0 to 10');
    expect(breaks({ range: 'A1', number: { min: 0 } }, 'x', [])).toContain('Enter a number from 0');
    expect(breaks({ range: 'A1', number: { min: 0 }, message: 'No refunds.' }, -1, [])).toBe('No refunds.');
    expect(breaks({ range: 'A1', date: { after: '2026-01-01' } }, '2025-12-31', [])).toContain('on or after 2026-01-01');
    expect(breaks({ range: 'A1', date: { after: '2026-01-01' } }, dateSerial('2026-02-01') ?? 0, [])).toBeUndefined();
    expect(breaks({ range: 'A1', number: {} }, null, [])).toBeUndefined();
    expect(serialDate(dateSerial('2026-12-18') ?? 0)).toBe('2026-12-18');
  });

  it('sets, replaces and removes a validation, checks the list\'s range, and the check warns of cells that break it', () => {
    const base: Workbook = { sheets: [{ name: 'S', cells: { A1: 'Open', A2: 'Nope', B1: 5, B2: -3 } }, { name: 'Lists', cells: { A1: 'Open', A2: 'Done' } }] };
    let book = ok(setValidation(base, { range: 'A1:A9', list: 'Lists!A1:A2' }, false));
    book = ok(setValidation(book, { range: 'B1:B9', number: { min: 0 } }, false));
    expect(problem(setValidation(book, { range: 'C1', list: 'Nope!A1:A2' }, false))).toContain('There is no sheet');
    expect(problem(setValidation(book, { range: 'C1' }, false))).toContain('Give one of');
    expect(problem(setValidation(book, { range: 'C1', date: { after: 'soon' } }, false))).toContain('yyyy-mm-dd');
    const checked = checkSheet(writeWorkbook(book));
    expect(checked.problems.filter((each) => each.severity === 'warning').map((each) => each.where)).toEqual(['S!A2', 'S!B2']);
    expect(ok(setValidation(book, { range: 'B1:B9' }, true)).sheets[0]?.validations).toHaveLength(1);
    const long = setValidation(base, { range: 'C1', list: Array.from({ length: 60 }, (_, at) => `Option ${String(at)}`) }, false);
    expect(long.ok && long.note).toContain('255');
  });

  it('writes validations into the XLSX and reads them back', () => {
    const book: Workbook = { sheets: [{ name: 'S', cells: { A1: 1 }, validations: [
      { range: 'A1:A9', list: ['Open', 'Done'], message: 'Pick one.' }, { range: 'B1:B9', number: { min: 1, whole: true } },
      { range: 'C1:C9', date: { after: '2026-01-01', before: '2026-12-31' } }, { range: 'D1:D9', list: 'S!F1:F3' },
    ] }] };
    const bytes = toXlsx(book);
    const { sheet } = partsOf(bytes);
    expect(sheet).toContain('<dataValidations count="4">');
    expect(sheet).toContain('<formula1>&quot;Open,Done&quot;</formula1>');
    expect(sheet).toContain('<formula1>S!$F$1:$F$3</formula1>');
    expect(sheet).toMatch(/type="whole" operator="greaterThanOrEqual"/);
    expect(fromXlsx(bytes).book.sheets[0]?.validations).toEqual(book.sheets[0]?.validations);
  });
});

describe('sheet notes and links', () => {
  it('sets and removes a cell\'s note and link', () => {
    const base: Workbook = { sheets: [{ name: 'S', cells: { A1: 'Go' } }, { name: 'Summary', cells: {} }] };
    let book = ok(annotate(base, 'A1', 'Read me', 'Summary!A1'));
    expect(book.sheets[0]).toMatchObject({ notes: { A1: 'Read me' }, links: { A1: 'Summary!A1' } });
    expect(problem(annotate(base, 'A1', undefined, 'not a link'))).toContain('not a link');
    expect(problem(annotate(base, 'A1', undefined, 'Nope!A1'))).toContain('There is no sheet');
    expect(problem(annotate(base, 'A1:B2', 'x', undefined))).toContain('one cell');
    book = ok(annotate(book, 'A1', null, null));
    expect(book.sheets[0]?.notes).toBeUndefined();
    expect(book.sheets[0]?.links).toBeUndefined();
  });

  it('writes notes as comments with their VML drawing, and links as hyperlinks, and reads both back', () => {
    const bytes = toXlsx(TRACKER);
    const { sheet, files } = partsOf(bytes);
    expect(files).toEqual(expect.arrayContaining(['xl/comments1.xml', 'xl/drawings/vmlDrawing1.vml']));
    expect(sheet).toMatch(/<legacyDrawing r:id="rIdX\d"\/>/);
    expect(sheet).toContain('<hyperlink ref="A7" location="Tracker!B7"/>');
    const extras = readExtras(bytes)[0];
    expect(extras?.notes).toEqual({ B3: 'From the lease.' });
    const back = fromXlsx(bytes).book.sheets[0];
    expect(back?.notes).toEqual({ B3: 'From the lease.' });
    expect(back?.links).toEqual({ A3: 'https://example.com/lease', A7: 'Tracker!B7' });
  });
});

describe('the whole tracker: source, check, outline, picture, XLSX and structure', () => {
  it('writes every look into the source and reads it back the same', () => {
    const text = writeWorkbook(TRACKER);
    expect(text).toContain('"merges": ["A1:E1"]');
    expect(text).toContain('"rules": [\n');
    const read = readWorkbook(text);
    expect(read.ok && read.book).toEqual(TRACKER);
    const checked = checkSheet(text);
    expect(checked.problems.filter((each) => each.severity === 'error')).toEqual([]);
    const outline = outlineBook(evaluate(TRACKER)).sheets[0];
    expect(outline?.looks).toContain('merged A1:E1');
    expect(outline?.looks).toContain('a banded table on A2:E7 with filters');
    expect(outline?.looks).toContain('protected (editable B3:B6, D3:D6)');
  });

  it('draws merges, borders, fonts, hidden columns, rule looks, notes and links in the Typst picture', async () => {
    const evaluated = evaluate(TRACKER);
    const typst = rangeTypst(evaluated, 0, { top: 1, left: 1, bottom: 7, right: 6 }, sheetRuleLooks(TRACKER, 0));
    expect(typst).toContain('colspan: 5');
    expect(typst).not.toContain('[F]');
    expect(typst).toContain('stroke: none');
    expect(typst).toContain('font: "Libertinus Serif"');
    expect(typst).toContain('#strike[');
    expect(typst).toContain('#pad(left: 7.5pt)');
    expect(typst).toContain('polygon(fill: rgb("#d97706")');
    expect(typst).toContain('rect(width: 100%');
    expect(typst).toContain('rows: (auto, 27pt');
    const png = await makeSheetFile({ id: 'x', title: 'T', source: writeWorkbook(TRACKER), format: 'png' }, outside);
    expect('bytes' in png && png.width).toBeGreaterThan(200);
  });

  it('moves merges, rules, tables, validations, notes, links, heights and hidden rows with inserted and deleted rows and columns', () => {
    const moved = ok(restructure(TRACKER, undefined, 'row', 4, 2)).sheets[0];
    expect(moved).toMatchObject({
      merges: ['A1:E1'], heights: { 1: 36 }, notes: { B3: 'From the lease.' }, links: { A3: 'https://example.com/lease', A9: 'Tracker!B9' },
      tables: [{ range: 'A2:E9' }], protect: { editable: ['B3:B8', 'D3:D8'] },
    });
    expect(moved?.rules?.map((entry) => entry.range)).toEqual(['B3:B8', 'C3:C8', 'B3:B8', 'D3:D8']);
    expect(moved?.validations?.map((each) => each.range)).toEqual(['D3:D22', 'B3:B22']);
    const cols = ok(restructure(TRACKER, undefined, 'col', 1, 1)).sheets[0];
    expect(cols).toMatchObject({ merges: ['B1:F1'], hidden: ['G:G'], notes: { C3: 'From the lease.' } });
    const gone = ok(restructure(TRACKER, undefined, 'row', 1, -1)).sheets[0];
    expect(gone?.merges).toBeUndefined();
    expect(gone?.heights).toBeUndefined();
    const formulaRule: Workbook = { sheets: [{ name: 'S', cells: { A1: 1 }, rules: [{ range: 'A1:A9', rule: { kind: 'formula', formula: '=$B1>2', style: { bold: true } } }] }] };
    expect(ok(restructure(formulaRule, undefined, 'col', 2, 1)).sheets[0]?.rules?.[0]?.rule).toMatchObject({ formula: '=$C1>2' });
  });

  it('sorts notes and links with their rows, refuses to sort across a merge, renames lists and links, and clears looks with formats', () => {
    const book: Workbook = { sheets: [{ name: 'S', cells: { A1: 'n', A2: 3, A3: 1, A4: 2 }, notes: { A2: 'three' }, links: { A3: 'https://one.example' }, validations: [{ range: 'B1', list: 'S!A2:A4' }] }] };
    const sorted = ok(sortRange(book, evaluate(book), 'A1:A4', [{ column: 'A' }], true)).sheets[0];
    expect(sorted).toMatchObject({ cells: { A2: 1, A3: 2, A4: 3 }, notes: { A4: 'three' }, links: { A2: 'https://one.example' } });
    const merged = ok(layoutSheet({ sheets: [{ name: 'S', cells: { A1: 'n', A2: 3, A3: 1 } }] }, undefined, { merge: ['B2:B3'] }));
    expect(problem(sortRange(merged, evaluate(merged), 'A1:B3', [{ column: 'A' }], true))).toContain('unmerge it first');
    const renamed = ok(renameSheet(book, 'S', 'Data')).sheets[0];
    expect(renamed?.validations?.[0]?.list).toBe('Data!A2:A4');
    const cleared = ok(clearRange(TRACKER, 'A1:F20', true, undefined)).sheets[0];
    expect(cleared).not.toHaveProperty('merges');
    expect(cleared).not.toHaveProperty('notes');
    expect(cleared).not.toHaveProperty('rules');
    // fill copies cells, not looks: a fill into a merge's hidden cells is a check error
    const filled = ok(fillRange(ok(layoutSheet({ sheets: [{ name: 'S', cells: { A1: 1 } }] }, undefined, { merge: ['B1:C1'] })), 'A1', 'A1:C1'));
    expect(checkSheet(writeWorkbook(filled)).problems.some((each) => each.where === 'S!C1')).toBe(true);
  });
});
