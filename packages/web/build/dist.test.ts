import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { firstPageScripts, measureDist, overBudget, packDist, workerScripts } from './dist.ts';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** A build folder with these files. */
function distOf(files: Record<string, string | Buffer>): string {
  const root = mkdtempSync(join(tmpdir(), 'fnloom-dist-'));
  dirs.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

const PAGE = '<!doctype html><script type="module" crossorigin src="/assets/index-1.js"></script><link rel="modulepreload" crossorigin href="/assets/vue-2.js"><link rel="stylesheet" href="/assets/index-3.css"><link rel="icon" href="/icon.svg">';

describe('the size budget', () => {
  it('counts the scripts the page loads and preloads, and the worker with every chunk it imports', async () => {
    const worker = {
      'sw.js': 'import{a as e}from"./assets/push-5.js";import("./assets/lazy-4.js");e();',
      'assets/push-5.js': 'export*from"./leaf-6.js";export const a=1;',
      'assets/leaf-6.js': 'export const b=2;',
    };
    const workerBytes = Object.values(worker).reduce((sum, code) => sum + code.length, 0);
    const root = distOf({
      'index.html': PAGE, 'assets/index-1.js': 'a'.repeat(100), 'assets/vue-2.js': 'b'.repeat(50), 'assets/index-3.css': 'c'.repeat(1000), 'assets/lazy-4.js': 'd'.repeat(5000), ...worker,
    });
    expect((await firstPageScripts(root)).map((f) => [f.path, f.bytes])).toEqual([['assets/index-1.js', 100], ['assets/vue-2.js', 50]]);
    expect((await workerScripts(root)).map((f) => f.path).sort()).toEqual(['assets/leaf-6.js', 'assets/push-5.js', 'sw.js']);
    const lines = await measureDist(root, { firstPage: 150, worker: 60 });
    expect(lines.map((l) => [l.part, l.bytes])).toEqual([['firstPage', 150], ['worker', workerBytes]]);
    const over = overBudget(lines);
    expect(over).toHaveLength(1);
    expect(over[0]).toContain(`worker is ${String(workerBytes)} bytes, ${String(workerBytes - 60)} over its budget of 60`);
    expect(over[0]).toContain(`sw.js ${String(worker['sw.js'].length)}`);
    expect(overBudget(await measureDist(root, { firstPage: 150, worker: 200 }))).toEqual([]);
  });
});

describe('packDist', () => {
  it('writes brotli and gzip copies of text files worth it, and leaves maps, pictures and small files alone', async () => {
    const script = `export const list = [${Array.from({ length: 300 }, (_, i) => String(i)).join(',')}];`;
    const root = distOf({ 'index.html': PAGE, 'assets/big.js': script, 'assets/big.js.map': script, 'assets/tiny.js': 'x()', 'assets/style.css': `.a{color:red}\n`.repeat(100), 'icon.png': Buffer.alloc(5000) });
    const result = await packDist(root);
    expect(result.files).toBe(2);
    expect(brotliDecompressSync(readFileSync(join(root, 'assets/big.js.br'))).toString('utf8')).toBe(script);
    expect(gunzipSync(readFileSync(join(root, 'assets/big.js.gz'))).toString('utf8')).toBe(script);
    expect(existsSync(join(root, 'assets/style.css.br'))).toBe(true);
    for (const left of ['assets/big.js.map.br', 'assets/tiny.js.br', 'icon.png.br', 'index.html.br']) expect(existsSync(join(root, left)), left).toBe(false);
    expect(result.br).toBeLessThan(result.bytes / 3);
  });
});
