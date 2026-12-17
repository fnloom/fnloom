import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import UiDataView from './UiDataView.vue';
import { dataAt, dataRows, firstOpen, openTo, parseData, pathText, scalarLook, searchPaths, tableColumns, type DataRow } from './data-view.ts';

const line = (row: DataRow): string => (row.kind === 'value' ? `${row.depth}:${row.key}:${row.preview}` : `more:${row.hidden}`);

describe('the data viewer', () => {
  const parsed = parseData('{"a":{"b":[1,2,{"c":"find me"}]},"odd key":true}');
  const root = parsed.ok ? parsed.value : null;

  it('shows the open rows, paths to copy and values at paths', () => {
    const rows = dataRows(root, { open: new Set(['', 'a']), shown: new Map(), search: '' });
    expect(rows.map(line)).toEqual(['0::{ 2 keys }', '1:a:{ 1 key }', '2:b:[ 3 items ]', '1:odd key:true']);
    expect(pathText(['a', 'b', 2, 'c'])).toBe('a.b[2].c');
    expect(pathText(['odd key'])).toBe('["odd key"]');
    expect(dataAt(root, ['a', 'b', 2, 'c'])).toBe('find me');
    expect([...openTo(root, 2)]).toEqual(['', 'a']);
    expect([...firstOpen(root)]).toEqual(['', 'a']);
  });

  it('narrows to search matches and the way to them, and pages long branches', () => {
    expect([...searchPaths(root, 'find').matches]).toEqual(['a.b[2].c']);
    const rows = dataRows(root, { open: new Set(['']), shown: new Map(), search: 'find' });
    expect(rows.map((r) => r.id)).toEqual(['', 'a', 'a.b', 'a.b[2]', 'a.b[2].c']);
    expect(rows.filter((r) => r.kind === 'value' && r.match).map((r) => r.id)).toEqual(['a.b[2].c']);
    const long = dataRows(Array.from({ length: 150 }, (_, i) => i), { open: new Set(['']), shown: new Map(), search: '' });
    expect(long.at(-1)).toMatchObject({ kind: 'more', depth: 1, hidden: 50 });
  });

  it('reads each value for what it is', () => {
    expect(scalarLook('https://example.com/a', 'url')).toMatchObject({ look: 'url', href: 'https://example.com/a' });
    expect(scalarLook('ada@example.com', 'to')).toMatchObject({ look: 'email', href: 'mailto:ada@example.com' });
    expect(scalarLook('2026-12-17T10:00:00Z', 'when').look).toBe('date');
    expect(scalarLook(1_766_000_000_000, 'createdAt').look).toBe('date');
    expect(scalarLook(1_766_000_000_000, 'bytes').look).toBe('number');
    expect(scalarLook('run_01JABCDEFGHJK', 'run').look).toBe('id');
    expect(scalarLook('x'.repeat(400), 'text')).toMatchObject({ look: 'long', text: 'x'.repeat(400) });
    expect(scalarLook('one\ntwo', 'text').look).toBe('long');
    expect(scalarLook(null, 'n').look).toBe('null');
  });

  it('draws an array of like objects as a table, unless turned back into a tree', () => {
    const rows = [{ name: 'Ada', age: 36 }, { name: 'Grace', age: 9 }, { name: 'Alan' }];
    expect(tableColumns(rows)).toEqual(['name', 'age']);
    expect(tableColumns([{ a: 1 }, { b: 2 }, { c: 3 }])).toBeUndefined();
    const fields = (path: readonly (string | number)[]): { label: string } | undefined => (path.at(-1) === 'age' ? { label: 'Age in years' } : undefined);
    const shown = dataRows({ people: rows }, { open: new Set(['', 'people']), shown: new Map(), search: '', fields });
    const table = shown.find((row) => row.kind === 'value' && row.table !== undefined);
    expect(table?.kind === 'value' ? table.table?.columns.map((c) => c.label) : []).toEqual(['name', 'Age in years']);
    expect(table?.kind === 'value' ? table.table?.rows[2]?.cells.map((c) => c.text) : []).toEqual(['Alan', '']);
    const tree = dataRows({ people: rows }, { open: new Set(['', 'people']), shown: new Map(), trees: new Set(['people']), search: '' });
    expect(tree.map(line)).toContain('2:0:{ 2 keys }');
  });

  it('reads JSON Lines, and says why text is not JSON', () => {
    expect(parseData('{"a":1}\n{"a":2}\n', true)).toEqual({ ok: true, value: [{ a: 1 }, { a: 2 }] });
    expect(parseData('{oops').ok).toBe(false);
  });
});

describe('UiDataView', () => {
  const people = Array.from({ length: 30 }, (_, i) => ({ name: `Person ${i}`, site: `https://example.com/${i}`, joined: '2026-01-02T10:00:00Z' }));
  const big = { title: 'Team', notes: 'line one\n'.repeat(40), people };

  it('draws like objects as a table, folds long text, links what links, and narrows to a search', async () => {
    const view = mount(UiDataView, { props: { value: big, label: 'Result' }, attachTo: document.body });
    expect(view.get('[data-testid=data-table]').findAll('tbody tr')).toHaveLength(30);
    expect(view.get('[data-testid=data-table] a').attributes('href')).toBe('https://example.com/0');
    const notes = view.get('[data-path="notes"]');
    await notes.get('button.fold').trigger('click');
    expect(notes.get('.value.long').text().split('\n')).toHaveLength(40);
    await view.get('input[type="search"]').setValue('Person 7');
    expect(view.findAll('.row.match').map((row) => row.attributes('data-path'))).toEqual(['people[7].name']);
    expect(view.text()).toContain('1 match');
    view.unmount();
  });

  it('shows the JSON under Source, remembered for its place', async () => {
    const one = mount(UiDataView, { props: { value: { a: 1 }, place: 'here' } });
    await one.findAll('[data-testid=data-mode] [role=radio]')[1]?.trigger('click');
    expect(one.get('[data-testid=data-source]').text()).toContain('"a": 1');
    expect(mount(UiDataView, { props: { value: { b: 2 }, place: 'here' } }).find('[data-testid=data-source]').exists()).toBe(true);
    expect(mount(UiDataView, { props: { value: { b: 2 }, place: 'elsewhere' } }).find('[data-testid=data-source]').exists()).toBe(false);
  });
});
