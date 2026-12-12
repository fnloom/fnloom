/**
 * Loading at its edges: an extension's web folder must be absolute and its entry inside it; an installed package that
 * can't be imported, or whose extension a setting already loads, is skipped with the reason (the hub starts without it).
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { memoryLog } from '../testing.ts';
import { importExtension, loadExtensions } from './load.ts';

const NOW = Date.parse('2026-12-02T00:00:00Z');
const LOADABLE = fileURLToPath(new URL('./test-fixtures/loadable.ts', import.meta.url));

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'fnloom-ext-load-'));
  dirs.push(dir);
  return dir;
}

describe('an extension’s web folder', () => {
  it('is refused unless absolute with its entry inside it, and taken when it is', async () => {
    const dir = tempDir();
    const bad = join(dir, 'bad.mjs');
    writeFileSync(bad, "export default { name: 'web-bad', version: '1.0.0', web: { dir: 'relative/web', entry: '../outside.js' } };\n");
    await expect(importExtension(bad, process.cwd())).rejects.toThrow(/web\.dir: web\.dir is an absolute path; web\.entry: web\.entry is a path inside web\.dir/);
    const good = join(dir, 'good.mjs');
    writeFileSync(good, `export const extension = { name: 'web-good', version: '1.0.0', web: { dir: ${JSON.stringify(dir)}, entry: 'assets/app.js' } };\n`);
    await expect(importExtension(good, process.cwd())).resolves.toMatchObject({ name: 'web-good', web: { dir, entry: 'assets/app.js' } });
  });
});

describe('installed packages', () => {
  it('skips one that can’t be imported and one a setting already loads, saying why, and loads the rest', async () => {
    const root = tempDir();
    const fine = join(root, 'fine.mjs');
    writeFileSync(fine, "export default { name: 'installed-fine', version: '2.0.0' };\n");
    const report: { loaded: string[]; skipped: [string, string][] } = { loaded: [], skipped: [] };
    const { log, records } = memoryLog();
    const extensions = await loadExtensions(LOADABLE, process.cwd(), { env: {}, hubKeys: new Set(), now: NOW, log }, {
      root, version: '0.9.1',
      packages: [
        { name: 'damaged-pro', version: '1.0.0', entry: join(root, 'missing.mjs') },
        { name: 'loadable-test', version: '1.0.1', fnloom: '>=0.9.0', entry: LOADABLE },
        { name: 'installed-fine', version: '2.0.0', entry: fine },
      ],
      report: { loaded: (name, version) => { report.loaded.push(`${name}@${version}`); }, skipped: (name, why) => { report.skipped.push([name, why]); } },
    });
    expect(extensions.loaded.map((one) => one.extension.name)).toEqual(['loadable-test', 'installed-fine']);
    expect(report.loaded).toEqual(['installed-fine@2.0.0']);
    expect(report.skipped.map(([name]) => name)).toEqual(['damaged-pro', 'loadable-test']);
    expect(report.skipped[0]?.[1]).toMatch(/^damaged-pro 1\.0\.0 couldn’t be loaded: /);
    expect(report.skipped[1]?.[1]).toBe('The hub’s settings load loadable-test already, so the installed 1.0.1 isn’t used.');
    expect(records.find((one) => one.msg === 'extension.installed.failed')).toMatchObject({ level: 'error', package: 'damaged-pro' });
  });
});
