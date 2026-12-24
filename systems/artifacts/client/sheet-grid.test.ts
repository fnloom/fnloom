/**
 * The sheet grid's looks: formats and table looks (fonts, borders, indents), merged cells spanning, hidden rows and
 * columns left out, row heights, gridlines off, notes as a marked corner with the note on hover, links that open or go
 * to a place in the workbook, the tab's colour and protection, conditional formatting drawn from the looks the hub
 * works out (fills, icons, data bars), and a dropdown cell that offers its items and refuses other input. Also the
 * library's read of those looks.
 */
import type { Json, QualifiedName } from '@fnloom/core';
import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';
import { writeWorkbook, type Workbook } from '../shared/index.ts';
import { Library, type LibraryHub } from './library.ts';
import SheetGrid from './SheetGrid.vue';

const BOOK: Workbook = {
  sheets: [{
    name: 'Tracker',
    cells: { A1: 'Spring budget', A2: 'Item', B2: 'Cost', C2: 'Status', D2: 'Helper', A3: 'Rent', B3: 1200, C3: 'Open', D3: 1, A4: 'Food', B4: 450, C4: 'Done', A5: 'Go', A6: 'Hidden row' },
    styles: { A1: { bold: true, size: 16, font: 'serif', valign: 'middle' }, A4: { indent: 2, strike: true }, 'A2:C4': { border: { sides: 'outer', style: 'thick', color: '#334155' } } },
    heights: { 1: 40 },
    merges: ['A1:C1'],
    hidden: ['D:D', '6:6'],
    gridlines: false,
    tab: '#0f766e',
    tables: [{ range: 'A2:C4', look: 'banded', color: '#0f766e' }],
    rules: [{ range: 'B3:B4', rule: { kind: 'bar' } }],
    validations: [{ range: 'C3:C20', list: ['Open', 'Done'], message: 'Pick a status.' }, { range: 'B3:B20', number: { min: 0 } }],
    notes: { B3: 'From the lease.' },
    links: { A3: 'https://example.com/lease', A5: 'Notes!A1' },
    protect: { editable: ['B3:C4'] },
  }, { name: 'Notes', cells: { A1: 'Read me' } }],
};

const looks = vi.fn((sheet: string) => Promise.resolve(sheet === 'Tracker'
  ? [{ cell: 'B3', bar: { color: '#638ec6', value: 1 }, icon: { glyph: '▲', color: '#2e9e45' } }, { cell: 'B4', fill: '#fde2e2', bar: { color: '#638ec6', value: 0.4 } }]
  : []));

describe('the sheet grid draws a sheet\'s looks', () => {
  it('spans merges, leaves out hidden rows and columns, and draws fonts, borders, indents, heights and table looks', async () => {
    const grid = mount(SheetGrid, { props: { source: writeWorkbook(BOOK), looks } });
    await flushPromises();
    const title = grid.get('[data-cell=A1]');
    expect(title.attributes('colspan')).toBe('3');
    expect(grid.find('[data-cell=B1]').exists()).toBe(false);
    expect(title.attributes('style')).toContain('font-size: 16pt');
    expect(title.attributes('style')).toContain('vertical-align: middle');
    expect(title.attributes('style')).toContain('Georgia');
    expect(grid.find('[data-cell=D3]').exists()).toBe(false);
    expect(grid.find('[data-cell=A6]').exists()).toBe(false);
    expect(grid.findAll('th.gap').length).toBe(0);
    // while editing, the grid runs past them, and a double line marks where they are
    const editing = mount(SheetGrid, { props: { source: writeWorkbook(BOOK), set: vi.fn() } });
    expect(editing.findAll('th.gap').map((th) => th.text())).toEqual(['E', '7']);
    expect(grid.get('table').classes()).toContain('no-grid');
    expect(grid.get('tbody tr').attributes('style')).toContain('height: 40px');
    const food = grid.get('[data-cell=A4]').attributes('style') ?? '';
    expect(food).toContain('padding-left: 24px');
    expect(food).toContain('line-through');
    expect(food).toContain('border-left-width: 3px; border-left-style: solid; border-left-color: #334155');
    // the banded table's header
    expect(grid.get('[data-cell=B2]').attributes('style')).toContain('background-color: #0f766e');
    expect(grid.get('[data-testid=sheet-tab-Tracker]').attributes('style')).toContain('border-top-color: #0f766e');
    expect(grid.get('[data-testid=sheet-tab-Tracker]').attributes('title')).toContain('only B3:C4 can be changed');
  });

  it('draws conditional formatting from the looks the hub works out', async () => {
    looks.mockClear();
    const grid = mount(SheetGrid, { props: { source: writeWorkbook(BOOK), looks } });
    await flushPromises();
    expect(looks).toHaveBeenCalledWith('Tracker');
    expect(grid.get('[data-cell=B3]').attributes('style')).toContain('linear-gradient(to right, #638ec699 0, #638ec699 100%, transparent 100%)');
    expect(grid.get('[data-cell=B3] .icon').text()).toBe('▲');
    expect(grid.get('[data-cell=B4]').attributes('style')).toContain('background-color: #fde2e2');
    // a sheet with no rules asks nothing
    await grid.get('[data-testid=sheet-tab-Notes]').trigger('click');
    await flushPromises();
    expect(looks).toHaveBeenCalledTimes(1);
  });

  it('marks notes, opens links and goes to a place in the workbook', async () => {
    const grid = mount(SheetGrid, { props: { source: writeWorkbook(BOOK), set: vi.fn().mockResolvedValue(undefined) } });
    const noted = grid.get('[data-cell=B3]');
    expect(noted.classes()).toContain('noted');
    expect(noted.attributes('title')).toBe('From the lease.');
    expect(noted.text()).toContain('Note: From the lease.');
    const link = grid.get('[data-testid=sheet-link-A3]');
    expect(link.attributes('href')).toBe('https://example.com/lease');
    expect(link.attributes('target')).toBe('_blank');
    await grid.get('[data-testid=sheet-link-A5]').trigger('click');
    expect(grid.get('[data-testid=sheet-tab-Notes]').classes()).toContain('on');
    expect(grid.get('[data-testid=sheet-cell-name]').text()).toBe('A1');
  });

  it('offers a dropdown cell\'s items and refuses input its validation doesn\'t allow', async () => {
    const set = vi.fn().mockResolvedValue(undefined);
    const grid = mount(SheetGrid, { props: { source: writeWorkbook(BOOK), set } });
    expect(grid.get('[data-cell=C3]').classes()).toContain('listed');
    await grid.get('[data-cell=C3]').trigger('click');
    const select = grid.get<HTMLSelectElement>('[data-testid=sheet-cell-select]');
    expect(select.findAll('option').map((option) => option.text())).toEqual(['(empty)', 'Open', 'Done']);
    await select.setValue('Done');
    await flushPromises();
    expect(set).toHaveBeenCalledWith('Tracker', 'C3', 'Done');
    await grid.get('[data-cell=B3]').trigger('click');
    expect(grid.get('[data-testid=sheet-cell-input]').attributes('placeholder')).toBe('');
    await grid.get('[data-testid=sheet-cell-input]').setValue('-5');
    await grid.get('[data-testid=sheet-cell-input]').trigger('keydown.enter');
    await flushPromises();
    expect(grid.get('[data-testid=sheet-cell-problem]').text()).toContain('Enter a number from 0');
    expect(set).toHaveBeenCalledTimes(1);
    // a formula is the hub's to work out
    await grid.get('[data-testid=sheet-cell-input]').setValue('=B4*2');
    await grid.get('[data-testid=sheet-cell-input]').trigger('keydown.enter');
    await flushPromises();
    expect(set).toHaveBeenLastCalledWith('Tracker', 'B3', '=B4*2');
  });
});

describe('the sheet grid\'s charts', () => {
  it('names each chart above it', () => {
    const book: Workbook = { sheets: [{ name: 'S', cells: { A1: 'Item', B1: 'Cost', A2: 'Rent', B2: 5 }, charts: [{ title: 'Costs', range: 'A1:B2', type: 'bar' }] }] };
    const grid = mount(SheetGrid, { props: { source: writeWorkbook(book), id: 'rec_1', widget: vi.fn(() => new Promise<never>(() => undefined)) } });
    expect(grid.get('.chart-title').text()).toBe('Costs');
  });
});

describe('the library reads a sheet\'s rule looks', () => {
  it('asks artifacts/sheet_looks and gives its cells, or a problem', async () => {
    const readFn = vi.fn((call: { fn: QualifiedName; args: Json }) => Promise.resolve<Json>(JSON.stringify(call.args).includes('Bad') ? { nope: true } : { sheet: 'S', cells: [{ cell: 'A1', fill: '#ffffff' }] }));
    const hub: LibraryHub = {
      records: () => Promise.reject(new Error('unused')), record: () => Promise.reject(new Error('unused')), readFn,
      download: () => Promise.reject(new Error('unused')), run: () => Promise.reject(new Error('unused')),
    };
    const library = new Library(hub);
    expect(await library.looks('rec_1', 'S')).toEqual([{ cell: 'A1', fill: '#ffffff' }]);
    expect(readFn).toHaveBeenCalledWith({ fn: 'artifacts/sheet_looks', args: { id: 'rec_1', sheet: 'S' } });
    expect(await library.looks('rec_1', 'Bad')).toEqual({ problem: 'The sheet\'s looks could not be read.' });
  });
});
