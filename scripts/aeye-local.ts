/**
 * `npm run aeye:local [-- <aeye checkout>]`: put a local aeye build (default `../aeye`, built with `npm run build`
 * there) into this repository's `node_modules/@aeye/*`, as npm would install the published packages: each package the
 * repository has is packed (`npm pack`) and unpacked in place of the installed one. Real files, no links, so a
 * worktree removal never follows them into the aeye checkout. For trying an aeye change before it is published;
 * `npm ci` puts the locked versions back.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const aeye = resolve(root, process.argv[2] ?? '../aeye');
const installed = join(root, 'node_modules', '@aeye');
const windows = process.platform === 'win32';

if (!existsSync(join(aeye, 'packages'))) {
  console.error(`No aeye checkout at ${aeye}`);
  process.exit(1);
}
const work = mkdtempSync(join(tmpdir(), 'aeye-local-'));
try {
  for (const name of readdirSync(installed)) {
    const source = join(aeye, 'packages', name);
    if (!existsSync(join(source, 'dist'))) {
      console.warn(`@aeye/${name}: no build in ${source} (run npm run build there): left as installed`);
      continue;
    }
    const out = join(work, name);
    mkdirSync(out);
    const lines = execFileSync(windows ? 'npm.cmd' : 'npm', ['pack', '--silent', '--pack-destination', out], { cwd: source, encoding: 'utf8', shell: windows }).trim().split(/\r?\n/);
    execFileSync('tar', ['-xzf', lines[lines.length - 1] ?? ''], { cwd: out }); // relative: a drive letter reads as a host to GNU tar
    const target = join(installed, name);
    rmSync(target, { recursive: true, force: true });
    cpSync(join(out, 'package'), target, { recursive: true });
    const manifest: unknown = JSON.parse(readFileSync(join(target, 'package.json'), 'utf8'));
    const version = typeof manifest === 'object' && manifest !== null && 'version' in manifest ? String(manifest.version) : '?';
    console.log(`@aeye/${name} ${version} from ${source}`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
