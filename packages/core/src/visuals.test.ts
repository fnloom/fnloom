import { describe, expect, it } from 'vitest';
import {
  BUILT_IN_ENTRIES, BUILT_IN_VISUAL_NAMES, RecordUpdate, VisualShape, WidgetSpecV1, bindingProblems, columnFacts, rankVisuals, styleProblems, toCsv, upgradeWidgetSpec, type ResultTable,
} from './index.ts';

const table = (columns: ResultTable['columns'], rows: ResultTable['rows'], truncated = false): ResultTable => ({ columns, rows, offset: 0, truncated, sort: [] });

/** A test chart with style constraints (the widgets system declares the real ones). */
const BARS = VisualShape.parse({
  channels: [
    { name: 'x', label: 'Category', accepts: ['text'], required: true, many: false, role: 'group' },
    { name: 'y', label: 'Values', accepts: ['integer'], required: true, many: true, role: 'measure' },
    { name: 'series', label: 'Series', accepts: ['text'], required: false, many: false, role: 'group' },
  ],
  rows: { min: 1 }, whole: false,
  styles: [
    { name: 'bar', label: 'Bars' }, { name: 'share', label: 'Share', whole: true }, { name: 'one', label: 'One measure', columns: { y: { max: 1 }, series: { max: 0 } } },
    { name: 'two', label: 'Two measures', columns: { y: { min: 2 } } }, { name: 'radar', label: 'Radar', rules: [{ rule: 'distinct', channel: 'x', min: 3, max: 16 }] },
    { name: 'up', label: 'Rises', rules: [{ rule: 'non-negative', channel: 'y' }] },
  ],
  priority: { band: 'encoded', terms: ['low-cardinality'] },
});
const ENTRIES = [...BUILT_IN_ENTRIES, { name: 'bars', shape: BARS }];

describe('visual ranking (the machinery; every chart is the widgets system\'s)', () => {
  it('has only the table and the value cards built in', () => {
    expect(BUILT_IN_VISUAL_NAMES).toEqual(['table', 'value']);
    const byStage = table([{ name: 'stage', kind: 'text', nullable: false }, { name: 'count', kind: 'integer', nullable: false }], [['todo', 3]]);
    expect(rankVisuals(BUILT_IN_ENTRIES, columnFacts(byStage), byStage).map((rank) => rank.visual)).toEqual(['value', 'table']);
  });

  it('ranks by coverage, then priority, and hides what cannot draw', () => {
    const byStage = table([{ name: 'stage', kind: 'text', nullable: false }, { name: 'count', kind: 'integer', nullable: false }], [['todo', 3], ['doing', 2], ['done', 5]]);
    expect(rankVisuals(ENTRIES, columnFacts(byStage), byStage).map((rank) => rank.visual)).toEqual(['bars', 'value', 'table']);
  });

  it('offers a style only when its whole, column-count and own rules hold', () => {
    const one = table([{ name: 'k', kind: 'text', nullable: false }, { name: 'v', kind: 'integer', nullable: false }], [['a', 1], ['b', -2]]);
    expect(rankVisuals(ENTRIES, columnFacts(one), one).find((rank) => rank.visual === 'bars')?.styles).toEqual(['bar', 'share', 'one']);
    const two = table([{ name: 'k', kind: 'text', nullable: false }, { name: 'v', kind: 'integer', nullable: false }, { name: 'w', kind: 'integer', nullable: false }], [['a', 1, 2], ['b', 2, 1], ['c', 3, 3]], true);
    expect(rankVisuals(ENTRIES, columnFacts(two), two).find((rank) => rank.visual === 'bars')?.styles).toEqual(['bar', 'two', 'radar', 'up']);
    const [, share, , , radar] = BARS.styles;
    expect(share === undefined ? [] : styleProblems(share, { x: ['k'], y: ['v', 'w'] }, columnFacts(two))).toEqual(['style share only draws a whole result.']);
    expect(radar === undefined ? [] : styleProblems(radar, { x: ['k'], y: ['v'] }, columnFacts(one))).toEqual(['style radar: x has fewer than 3 values.']);
  });

  it('says why a binding does not fit the shape: one column where one goes, columns that are there and readable, of kinds it takes', () => {
    const facts = columnFacts(table([
      { name: 'k', kind: 'text', nullable: false }, { name: 'n', kind: 'integer', nullable: false }, { name: 'when', kind: 'datetime', nullable: false },
      { name: 'id', kind: 'uuid', nullable: false },
    ], [['a', 1, '2026-11-28T00:00:00Z', '0b6f9a4e-7f3c-4a55-9c1e-3d2b8f6a1c00']]));
    expect(bindingProblems(BARS, { x: ['k'], y: ['n'] }, facts)).toEqual([]);
    expect(bindingProblems(BARS, { y: ['n'] }, facts)).toEqual(['Category is not bound.']);
    expect(bindingProblems(BARS, { x: ['k', 'k'], y: ['n'] }, facts)).toEqual(['Category takes one column.']);
    expect(bindingProblems(BARS, { x: ['nope'], y: ['n'] }, facts)).toEqual(['Category: there is no column nope.']);
    expect(bindingProblems(BARS, { x: ['k'], y: ['when'] }, facts)).toEqual(['Values: when is datetime, not integer.']);
    expect(bindingProblems(BARS, { x: ['k'], y: ['id'] }, facts)).toEqual(['Values: id holds nothing a person reads.', 'Values: id is uuid, not integer.']);
    // a channel that takes many may want more than one
    const pairs = VisualShape.parse({ ...BARS, channels: [{ name: 'y', label: 'Values', accepts: ['integer'], required: true, many: true, min: 2, role: 'measure' }] });
    expect(bindingProblems(pairs, { y: ['n'] }, facts)).toEqual(['Values needs at least 2 columns.']);
  });

  it('binds a channel with names only to a column so named (case and separators ignored), and a ref channel to an unreadable column', () => {
    const PLAN = VisualShape.parse({
      channels: [
        { name: 'label', label: 'Label', accepts: ['text'], required: true, many: false },
        { name: 'id', label: 'Id', accepts: ['text', 'uuid'], required: false, many: false, ref: true, names: ['id', 'task_id'] },
        { name: 'dependsOn', label: 'Depends on', accepts: ['text', 'json'], required: false, many: false, ref: true, names: ['depends_on'] },
        { name: 'progress', label: 'Progress', accepts: ['integer'], required: false, many: false, names: ['progress'] },
      ],
      rows: { min: 1 }, whole: false, styles: [{ name: 'plan', label: 'Plan' }], priority: { band: 'encoded', terms: [] },
    });
    const uuid = '0b6f9a4e-7f3c-4a55-9c1e-3d2b8f6a1c00';
    const named = table([
      { name: 'name', kind: 'text', nullable: false }, { name: 'cost', kind: 'integer', nullable: false }, { name: 'TaskId', kind: 'uuid', nullable: false },
      { name: 'dependsOn', kind: 'json', nullable: true }, { name: 'note', kind: 'text', nullable: true },
    ], [['a', 3, uuid, [], 'x']]);
    const rank = rankVisuals([{ name: 'plan', shape: PLAN }], columnFacts(named), named)[0];
    // the cost column is a number but not called progress, and the note is text but not called id
    expect(rank?.bind).toEqual({ label: ['name'], id: ['TaskId'], dependsOn: ['dependsOn'] });
    // the unreadable id is bound and checked without a problem, and does not count as drawn
    expect(rank?.coverage).toBe(2);
    expect(bindingProblems(PLAN, { label: ['name'], id: ['TaskId'] }, columnFacts(named))).toEqual([]);
    expect(bindingProblems(PLAN, { label: ['name'], progress: ['cost'] }, columnFacts(named))).toEqual([]);
    const plain = table([{ name: 'name', kind: 'text', nullable: false }, { name: 'other', kind: 'text', nullable: false }], [['a', 'b']]);
    expect(rankVisuals([{ name: 'plan', shape: PLAN }], columnFacts(plain), plain)[0]?.bind).toEqual({ label: ['name'] });
  });

  it('judges a links rule on the values only when it has them: each parent one of the ids, both channels bound', () => {
    const TREE = VisualShape.parse({
      channels: [
        { name: 'id', label: 'Node', accepts: ['text'], required: true, many: false, role: 'group' },
        { name: 'parent', label: 'Parent', accepts: ['text'], required: true, many: false, role: 'group' },
      ],
      rows: { min: 1 }, whole: false, styles: [{ name: 'tree', label: 'Tree' }], rules: [{ rule: 'links', from: 'id', to: 'parent' }], priority: { band: 'encoded', terms: [] },
    });
    const columns: ResultTable['columns'] = [{ name: 'id', kind: 'text', nullable: false }, { name: 'up', kind: 'text', nullable: true }];
    const tree = table(columns, [['root', null], ['leaf', 'root']]);
    const bind = { id: ['id'], parent: ['up'] };
    expect(bindingProblems(TREE, bind, columnFacts(tree), tree)).toEqual([]);
    const broken = table(columns, [['root', null], ['leaf', 'gone']]);
    expect(bindingProblems(TREE, bind, columnFacts(broken), broken)).toEqual(['parent names values that are not id values.']);
    // without the values it is not judged; a column the table hasn't can't be followed
    expect(bindingProblems(TREE, bind, columnFacts(broken))).toEqual([]);
    expect(bindingProblems(TREE, bind, columnFacts(broken), { rows: broken.rows, columns: [columns[0] ?? { name: 'id', kind: 'text', nullable: false }] })).toEqual(['parent must name values of id.']);
  });

  it('upgrades a build 8 spec', () => {
    const old = WidgetSpecV1.parse({ title: 'T', source: 'database/q', visuals: [{ visual: 'bar', bind: { label: ['s'], value: ['n'] } }], controls: [{ arg: 'p', pinned: 'x' }], actions: [{ fn: 'todo/Task.done', bind: {}, then: 'show' }] });
    expect(upgradeWidgetSpec(old)).toEqual({
      title: 'T', source: 'database/q', visuals: [{ visual: 'category', style: 'bar', bind: { x: ['s'], y: ['n'] } }], args: { p: { show: 'pinned', value: { literal: 'x' } } }, presets: [],
      actions: [{ fn: 'todo/Task.done', bind: {}, then: 'open' }],
    });
    const chosen = WidgetSpecV1.parse({ title: 'T', source: 'database/q', visuals: [{ visual: 'bar', bind: { label: ['s'], value: ['n'] } }], controls: [{ arg: 'status', choices: ['open', 3] }, { arg: 'h', hidden: true }] });
    expect(upgradeWidgetSpec(chosen).args).toEqual({
      status: { show: 'control', choices: [{ label: 'open', value: { literal: 'open' } }, { label: '3', value: { literal: 3 } }] }, h: { show: 'hidden' },
    });
  });

  it('writes a table as CSV, the header first, and refuses a record update that sets nothing', () => {
    expect(toCsv([{ name: 'a' }, { name: 'b' }], [[1, 'x,y']]).split('\r\n')).toEqual(['a,b', '1,"x,y"', '']);
    expect(RecordUpdate.safeParse({ type: 'notes/Note', id: 'rec_1', set: {} }).success).toBe(false);
  });
});
