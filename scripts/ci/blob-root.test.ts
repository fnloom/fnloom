/**
 * Moving a CI shard's blob report to the checkout that merges it (`blob-root.ts`): every path under the shard's folder,
 * in both forms a blob writes, and nothing else.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { mark, rebase, rebaseBlob } from './blob-root.ts';

/** A blob's text as Vitest writes one on Windows: escaped backslash paths as keys, forward-slash ids in values. */
function blobText(root: string): string {
  const back = root.replaceAll('/', '\\');
  return JSON.stringify([
    { [`${back}\\packages\\core\\src\\money.ts`]: '1', [`${back}-2\\other.ts`]: '2' },
    { id: `${root}/packages/core/src/money.test.ts`, url: `${root}/packages/core/src/money.ts`, sibling: `${root}-2/x.ts`, bare: root },
  ]);
}

const temps: string[] = [];
afterEach(() => { for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('rebaseBlob', () => {
  it('moves both path forms under the old folder and leaves a longer folder name alone', () => {
    const out = rebaseBlob(blobText('D:/runner-a/_work/fnloom/fnloom'), 'D:\\runner-a\\_work\\fnloom\\fnloom', 'E:\\b\\_work\\fnloom\\fnloom');
    const parsed = z.tuple([z.record(z.string(), z.string()), z.record(z.string(), z.string())]).parse(JSON.parse(out));
    expect(Object.keys(parsed[0])).toEqual(['E:\\b\\_work\\fnloom\\fnloom\\packages\\core\\src\\money.ts', 'D:\\runner-a\\_work\\fnloom\\fnloom-2\\other.ts']);
    expect(parsed[1]).toEqual({
      id: 'E:/b/_work/fnloom/fnloom/packages/core/src/money.test.ts',
      url: 'E:/b/_work/fnloom/fnloom/packages/core/src/money.ts',
      sibling: 'D:/runner-a/_work/fnloom/fnloom-2/x.ts',
      bare: 'E:/b/_work/fnloom/fnloom',
    });
  });

  it('takes either separator and a trailing one in the folders it is given', () => {
    const text = blobText('C:/w/repo');
    expect(rebaseBlob(text, 'C:/w/repo/', 'C:/x/repo\\')).toBe(rebaseBlob(text, 'C:\\w\\repo', 'C:\\x\\repo'));
  });

  it('leaves a blob made in the same folder as it is, and keeps a $ in the new folder literal', () => {
    const text = blobText('C:/w/repo');
    expect(rebaseBlob(text, 'C:\\w\\repo', 'C:/w/repo/')).toBe(text);
    expect(rebaseBlob(text, 'C:/w/repo', 'C:/$&/repo')).toContain('"id":"C:/$&/repo/packages/core/src/money.test.ts"');
  });
});

describe('mark and rebase', () => {
  it('marks each blob with its folder, then moves only marked blobs and removes every mark', () => {
    const dir = mkdtempSync(join(tmpdir(), 'blob-root-'));
    temps.push(dir);
    writeFileSync(join(dir, 'blob-1-2.json'), blobText('D:/a/repo'));
    writeFileSync(join(dir, 'blob-2-2.json'), blobText('D:/a/repo'));
    writeFileSync(join(dir, 'notes.txt'), 'not a blob');
    expect(mark(dir, 'D:\\a\\repo')).toBe(2);
    expect(readFileSync(join(dir, 'blob-1-2.json.root'), 'utf8')).toBe('D:\\a\\repo');
    rmSync(join(dir, 'blob-2-2.json.root'));
    expect(rebase(dir, 'E:\\b\\repo')).toBe(1);
    expect(readdirSync(dir).sort()).toEqual(['blob-1-2.json', 'blob-2-2.json', 'notes.txt']);
    expect(readFileSync(join(dir, 'blob-1-2.json'), 'utf8')).toBe(rebaseBlob(blobText('D:/a/repo'), 'D:/a/repo', 'E:/b/repo'));
    expect(readFileSync(join(dir, 'blob-1-2.json'), 'utf8')).toContain('"id":"E:/b/repo/packages/core/src/money.test.ts"');
    expect(readFileSync(join(dir, 'blob-2-2.json'), 'utf8')).toBe(blobText('D:/a/repo'));
  });

  it('runs as a command: mark fails on a folder with no blob, rebase with nothing to move succeeds', () => {
    const dir = mkdtempSync(join(tmpdir(), 'blob-root-'));
    temps.push(dir);
    mkdirSync(join(dir, 'blob'));
    const tsx = join(import.meta.dirname, '..', '..', 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const script = join(import.meta.dirname, 'blob-root.ts');
    expect(() => execFileSync(process.execPath, [tsx, script, 'mark', join(dir, 'blob')], { stdio: 'pipe' })).toThrow(/no blob report/);
    expect(execFileSync(process.execPath, [tsx, script, 'rebase', join(dir, 'blob')], { encoding: 'utf8' })).toContain('moved 0 blob report(s)');
  });
});
