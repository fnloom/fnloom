import { describe, expect, it } from 'vitest';
import { changeData, plainBlocks, plainDiff, plainStats } from './plain-diff.ts';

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
});
