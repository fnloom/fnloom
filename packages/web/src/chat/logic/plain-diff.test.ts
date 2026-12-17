import { describe, expect, it } from 'vitest';
import { changeData, changedLines, changeTitle, plainBlocks, plainDiff, plainStats } from './plain-diff.ts';

describe('plain diff', () => {
  it('reads a change from data with before and after texts only', () => {
    expect(changeData({ path: 'a.md', before: 'x', after: 'y' })).toEqual({ path: 'a.md', before: 'x', after: 'y' });
    expect(changeData({ before: 'x' })).toBeUndefined();
    expect(changeData([1])).toBeUndefined();
    expect(changeData('text')).toBeUndefined();
  });

  it('diffs lines and counts what was added and removed', () => {
    const lines = plainDiff('a\nb\nc\n', 'a\nB\nc\nd\n');
    expect(lines.map((l) => `${l.kind[0]}${l.text}`)).toEqual(['sa', 'rb', 'aB', 'sc', 'ad']);
    expect(plainStats(lines)).toEqual({ added: 2, removed: 1 });
    expect(plainStats(plainDiff('', 'x\ny'))).toEqual({ added: 2, removed: 0 });
    expect(plainDiff('same\r\n', 'same\n')).toEqual([{ kind: 'same', text: 'same' }]);
  });

  it('keeps three lines around each change and counts the rest', () => {
    const before = Array.from({ length: 20 }, (_, i) => `l${i}`).join('\n');
    const after = before.replace('l10', 'L10');
    const blocks = plainBlocks(plainDiff(before, after));
    expect(blocks.map((b) => (b.kind === 'gap' ? b.count : b.lines.length))).toEqual([7, 8, 6]);
  });

  it('finds the lines a change touched in the file as it is now, and none when nothing is left to point at', () => {
    expect(changedLines('a\nb\nc\n', 'a\nB\nc\n')).toEqual({ start: 2, end: 2 });
    expect(changedLines('a\nb\nc\n', 'a\nb\nx\ny\nc\n')).toEqual({ start: 3, end: 4 });
    expect(changedLines('', 'new\nfile\n')).toEqual({ start: 1, end: 2 });
    expect(changedLines('a\nb\nc\n', 'a\nc\n')).toEqual({ start: 2, end: 2 });
    expect(changedLines('a\nb\nc\n', 'a\nb\n')).toEqual({ start: 2, end: 2 });
    expect(changedLines('a\nb\n', '')).toBeUndefined();
    expect(changedLines('a\n', 'a\n')).toBeUndefined();
  });

  it('splits a title into what was done and the file, naming the file after a title that does not', () => {
    expect(changeTitle('Edited src/a.ts', '/home/me/app/src/a.ts')).toEqual({ verb: 'Edited', file: 'src/a.ts' });
    expect(changeTitle('Created docs/n.md', 'C:\\work\\docs\\n.md')).toEqual({ verb: 'Created', file: 'docs/n.md' });
    expect(changeTitle('Edited plan', 'docs/plan.md')).toEqual({ verb: 'Edited plan', file: 'plan.md' });
    expect(changeTitle('A change', undefined)).toEqual({ verb: '', file: 'A change' });
    expect(changeTitle('plan.md', 'docs/plan.md')).toEqual({ verb: '', file: 'plan.md' });
  });
});
