/** The grep card: its matches grouped by file, the matched text marked, and the card drawing them. */
import { mintId } from '@fnloom/core';
import { CODE_HIGHLIGHTER, type CodeHighlighter, type FnViewOf, type SystemClient } from '@fnloom/sdk';
import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import { defineComponent, h, provide } from 'vue';
import type { FsContract, fs } from '../shared/index.ts';
import { fakeFsSystem } from './fakes.ts';
import { commonFolder, groupMatches, grepSummary, hitsIn, languageOf, markTokens, openAtFirst, patternOf } from './grep.ts';
import GrepView from './GrepView.vue';

const ROOT = 'C:/work/app';
const match = (path: string, line: number, text: string) => ({ path: `${ROOT}/${path}`, line, text });

describe('groupMatches', () => {
  it('groups lines by file in the order files came, sorted by line, paths relative to the folder they share', () => {
    const groups = groupMatches([
      match('src/b.ts', 9, 'const total = 2;'),
      match('src/ui/a.vue', 3, 'total'),
      match('src/b.ts', 2, 'let total = 1;'),
    ], { pattern: 'total' });
    expect(groups.base).toBe(`${ROOT}/src`);
    expect(groups.files.map((f) => [f.folder, f.name, f.lines.map((l) => l.line)])).toEqual([['', 'b.ts', [2, 9]], ['ui', 'a.vue', [3]]]);
    expect(groups.files[0]?.lines[0]?.hits).toEqual([[4, 9]]);
    expect(groups.files[0]?.language).toBe('ts');
    expect(groups.total).toBe(3);
    expect(groups.stoppedAt).toBeUndefined();
    expect(grepSummary(groups)).toBe('3 matches in 2 files');
  });

  it('says when it stopped at its limit (its own, else the default), counting hidden lines', () => {
    const three = [match('a.ts', 1, 'x'), match('a.ts', 2, 'x'), match('b.ts', 1, 'x')];
    expect(groupMatches(three, { pattern: 'x', limit: 3 }).stoppedAt).toBe(3);
    expect(groupMatches(three, { pattern: 'x', limit: 5, hidden: 2 }).stoppedAt).toBe(5);
    expect(groupMatches(three, { pattern: 'x', limit: 10 }).stoppedAt).toBeUndefined();
    expect(groupMatches(three, { pattern: 'x' }).stoppedAt).toBeUndefined();
    expect(groupMatches([], { pattern: 'x', limit: 1 })).toMatchObject({ files: [], total: 0, stoppedAt: undefined });
    expect(grepSummary(groupMatches([]))).toBe('No matches');
    expect(grepSummary(groupMatches([match('a.ts', 1, 'x')]))).toBe('1 match in 1 file');
  });

  it('keeps Windows paths and paths with nothing in common', () => {
    expect(commonFolder(['C:\\w\\a\\x.ts', 'C:\\w\\b\\y.ts'])).toBe('C:/w');
    expect(commonFolder(['/a/x.ts', 'D:/b/y.ts'])).toBe('');
    expect(commonFolder(['/a/b/x.ts'])).toBe('/a/b');
    expect(commonFolder([])).toBe('');
    const apart = groupMatches([{ path: '/a/x.ts', line: 1, text: 'x' }, { path: 'D:/b/y.ts', line: 1, text: 'x' }]);
    expect(apart.files.map((f) => `${f.folder}/${f.name}`)).toEqual(['/a/x.ts', 'D:/b/y.ts']);
  });
});

describe('marking the matched text', () => {
  it('finds every match in a line, skipping empty ones', () => {
    expect(hitsIn('a total and a total', patternOf('total'))).toEqual([[2, 7], [14, 19]]);
    expect(hitsIn('abc', patternOf('x*'))).toEqual([]);
    expect(hitsIn('Milk and milk', patternOf('[Mm]ilk'))).toEqual([[0, 4], [9, 13]]);
  });

  it('leaves lines unmarked for a pattern it cannot read or one that could take ages', () => {
    expect(patternOf('(unclosed')).toBeUndefined();
    expect(patternOf('(a+)+$')).toBeUndefined();
    expect(patternOf('')).toBeUndefined();
    expect(hitsIn('text', undefined)).toEqual([]);
  });

  it('lays the marks over the highlighted tokens, splitting where a mark starts or ends', () => {
    const pieces = markTokens([{ kind: 'keyword', text: 'const' }, { kind: 'plain', text: ' total = ' }, { kind: 'number', text: '42' }], [[3, 12], [15, 16]]);
    expect(pieces).toEqual([
      { kind: 'keyword', text: 'con', hit: false },
      { kind: 'keyword', text: 'st', hit: true },
      { kind: 'plain', text: ' total ', hit: true },
      { kind: 'plain', text: '= ', hit: false },
      { kind: 'number', text: '4', hit: false },
      { kind: 'number', text: '2', hit: true },
    ]);
    expect(markTokens([{ kind: 'plain', text: 'abc' }], [])).toEqual([{ kind: 'plain', text: 'abc', hit: false }]);
  });

  it('knows a file\'s language by its name', () => {
    expect(languageOf('a.mjs')).toBe('js');
    expect(languageOf('Dockerfile')).toBe('dockerfile');
    expect(languageOf('README')).toBe('text');
    expect(languageOf('x.py')).toBe('py');
  });

  it('opens every file when the matches are few, else the first few', () => {
    const many = groupMatches(Array.from({ length: 60 }, (_, i) => match(`f${i % 6}.ts`, i, 'x')));
    expect(openAtFirst(many.files).size).toBe(3);
    const few = groupMatches([match('a.ts', 1, 'x'), match('b.ts', 1, 'x')]);
    expect(openAtFirst(few.files).size).toBe(2);
  });
});

type GrepProps = FnViewOf<typeof fs, 'grep'>;
const run = mintId('run');
const grep = (props: Partial<GrepProps>, system: SystemClient<FsContract['defs']>): GrepProps => ({
  run, status: 'done', args: { pattern: 'total' }, state: {}, submit: undefined, system, ...props,
});

describe('GrepView', () => {
  it('shows the matches by file with counts, marks the matched text, and folds a file', async () => {
    const { system } = fakeFsSystem();
    const card = mount(GrepView, { props: grep({ args: { pattern: 'total', glob: '*.ts' }, result: { matches: [match('src/b.ts', 2, 'let total = 1;'), match('src/b.ts', 9, 'total++'), match('src/c.ts', 1, 'x.total')], hidden: 2 } }, system) });
    expect(card.find('[data-testid=grep-summary]').text()).toBe('3 matches in 2 files');
    expect(card.find('.base').text()).toBe(`in ${ROOT}/src`);
    expect(card.find('.glob').text()).toBe('*.ts');
    const files = card.findAll('[data-testid=grep-file]');
    expect(files.map((f) => f.find('.name').text())).toEqual(['b.ts', 'c.ts']);
    expect(files.map((f) => f.find('.count').text())).toEqual(['2', '1']);
    expect(card.findAll('.hit').map((h) => h.text())).toEqual(['total', 'total', 'total']);
    expect(card.find('[data-testid=grep-hidden]').text()).toBe('2 lines in sensitive files left out');
    const head = files[0]?.find('.file-head');
    expect(head?.attributes('aria-expanded')).toBe('true');
    await head?.trigger('click');
    expect(card.findAll('[data-testid=grep-line]')).toHaveLength(1);
    expect(card.find('.file-head').attributes('aria-expanded')).toBe('false');
  });

  it('draws the first lines of a long file until asked, and says when it stopped at its limit', async () => {
    const { system } = fakeFsSystem();
    const matches = Array.from({ length: 12 }, (_, i) => match('a.ts', i + 1, `total ${String(i)}`));
    const card = mount(GrepView, { props: grep({ args: { pattern: 'total', limit: 12 }, result: { matches } }, system) });
    expect(card.findAll('[data-testid=grep-line]')).toHaveLength(8);
    expect(card.find('[data-testid=grep-stopped]').text()).toBe('Stopped at 12 matches; there may be more');
    await card.find('.more').trigger('click');
    expect(card.findAll('[data-testid=grep-line]')).toHaveLength(12);
  });

  it('colours lines with the app\'s highlighter, keeping the marks', () => {
    const { system } = fakeFsSystem();
    const highlighter: CodeHighlighter = {
      tokens: (code) => [{ kind: 'keyword', text: code.slice(0, 3) }, { kind: 'plain', text: code.slice(3) }],
      prepare: () => Promise.resolve(false),
      knows: () => true,
    };
    const props = grep({ args: { pattern: 'tot' }, result: { matches: [match('a.ts', 1, 'let total')] } }, system);
    const Host = defineComponent(() => { provide(CODE_HIGHLIGHTER, highlighter); return () => h(GrepView, props); });
    const card = mount(Host);
    expect(card.find('.tok-keyword').text()).toBe('let');
    expect(card.find('.hit').text()).toBe('tot');
  });

  it('says it is searching while it runs, and why it failed', () => {
    const { system } = fakeFsSystem();
    const busy = mount(GrepView, { props: grep({ status: 'running', progress: { fraction: 0.3, message: '4 matches, searching src/x.ts' } }, system) });
    expect(busy.find('[data-testid=grep-summary]').text()).toBe('Searching…');
    expect(busy.find('.live').text()).toBe('4 matches, searching src/x.ts');
    const failed = mount(GrepView, { props: grep({ status: 'failed', error: { class: 'caller', code: 'bad-pattern', message: 'The pattern is not a valid regular expression.' } }, system) });
    expect(failed.find('[data-testid=grep-summary]').text()).toBe('Search failed');
    expect(failed.find('.problem').text()).toBe('The pattern is not a valid regular expression.');
  });
});
