/**
 * The template system copied by hand into a folder outside any fnloom checkout, as an author (or an agent) starts one
 * anywhere: it refuses to build before `npm install`, then installs its packages from npm, typechecks with its own
 * `tsconfig.json` and `tsc`, and builds with the real builder (contract read in its sandbox, server bundled, client
 * built) from its own `node_modules`, never the repository's.
 *
 * `@fnloom/core` and `@fnloom/sdk` are this checkout's, packed with `npm pack` into the temp folder and installed from the
 * tarballs, so the test covers the SDK about to be released; with `FNLOOM_STANDALONE_FROM_NPM=1` the copy keeps the
 * template's ranges and gets the published ones. Everything else comes from the npm registry, so it is a live test
 * (`npm run test:live`), skipped when the registry can't be reached. A few minutes: one `npm install` and two typechecks.
 */
import { execFile } from 'node:child_process';
import { cp, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { scrubbedEnv } from '@fnloom/sdk/server';
import { afterAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { buildSystem } from './build-system.ts';
import { ViteBuilder } from './builder.ts';
import { NodeFiles } from './files.ts';
import { FolderError, NOT_SOURCE } from './folder.ts';

const run = promisify(execFile);
const checkout = resolve(import.meta.dirname, '../../..');
const fromNpm = process.env['FNLOOM_STANDALONE_FROM_NPM'] === '1';

/** Whether the npm registry answers, so the install can run. */
async function registryUp(): Promise<boolean> {
  try {
    const answer = await fetch('https://registry.npmjs.org/@fnloom%2fsdk', { signal: AbortSignal.timeout(10_000), headers: { accept: 'application/vnd.npm.install-v1+json' } });
    return answer.ok;
  } catch {
    return false;
  }
}
const online = await registryUp();

/** npm, as a child process (a `.cmd` on Windows, so through the shell there). */
function npm(args: readonly string[], cwd: string): Promise<{ stdout: string }> {
  return run('npm', [...args], { cwd, shell: process.platform === 'win32', maxBuffer: 64 * 1024 * 1024, timeout: 600_000 });
}

/** `npm pack` a workspace into `dir`; the tarball's file name. */
async function pack(workspace: string, dir: string): Promise<string> {
  // through the Windows shell the arguments are joined as they are, so the folder is quoted there
  const { stdout } = await npm(['pack', '--json', '--pack-destination', process.platform === 'win32' ? `"${dir}"` : dir], join(checkout, workspace));
  const parsed = z.union([z.array(z.object({ filename: z.string() }).loose()), z.record(z.string(), z.object({ filename: z.string() }).loose())]).parse(JSON.parse(stdout));
  const first = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
  if (first === undefined) { throw new Error(`npm pack wrote nothing for ${workspace}`); }
  return first.filename;
}

/** What a copy never takes from the template: build output and installed packages. */
const SKIPPED = new Set<string>(NOT_SOURCE);
const Package = z.looseObject({ dependencies: z.record(z.string(), z.string()) });

let root: string | undefined;
afterAll(async () => { if (root !== undefined) { await rm(root, { recursive: true, force: true }); } });

describe.skipIf(!online)('the template copied outside a checkout', () => {
  const builder = new ViteBuilder({ probeTimeout: 60_000, probeEnv: scrubbedEnv(process.env) });
  const files = new NodeFiles();

  it('asks for npm install, then installs, typechecks and builds from its own node_modules', { timeout: 900_000 }, async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'fnloom-standalone-')));
    expect(relative(checkout, root).startsWith('..') || relative(checkout, root).includes(':')).toBe(true);
    const dir = join(root, 'notes');
    const template = join(checkout, 'systems', 'template');
    await cp(template, dir, { recursive: true, filter: (from) => !relative(template, from).split(sep).some((part) => SKIPPED.has(part)) });

    // nothing installed yet: the build says what to do instead of reaching for the builder's own packages
    await expect(buildSystem(dir, { builder, files })).rejects.toThrow(FolderError);
    await expect(buildSystem(dir, { builder, files })).rejects.toThrow(/run npm install in that folder/);

    if (!fromNpm) {
      const core = await pack('packages/core', root);
      const sdk = await pack('packages/sdk', root);
      const manifest = join(dir, 'package.json');
      const pkg = Package.parse(JSON.parse(await readFile(manifest, 'utf8')));
      pkg.dependencies['@fnloom/core'] = `file:../${core}`;
      pkg.dependencies['@fnloom/sdk'] = `file:../${sdk}`;
      await writeFile(manifest, `${JSON.stringify(pkg, null, 2)}\n`);
    }
    // no install scripts: the native drivers' builds aren't needed to typecheck and bundle
    await npm(['install', '--ignore-scripts', '--no-audit', '--no-fund'], dir);
    expect((await readdir(join(dir, 'node_modules', '@fnloom'))).sort()).toEqual(['core', 'sdk']);

    // its own tsc, with its own tsconfig.json (which extends nothing)
    await run(process.execPath, [join(dir, 'node_modules', 'typescript', 'bin', 'tsc'), '-b'], { cwd: dir, maxBuffer: 16_000_000 })
      .catch((error: unknown) => { throw new Error(`tsc -b failed: ${String(Reflect.get(Object(error), 'stdout') ?? error)}`); });

    const built = await buildSystem(dir, { builder, files });
    if (!built.ok) { throw new Error(`${built.stage}: ${built.problems.join('\n')}`); }
    expect(built.manifest.name).toBe('template');
    expect((await stat(join(dir, 'dist', 'server', 'main.js'))).isFile()).toBe(true);
    expect((await stat(join(dir, 'dist', 'client', 'index.js'))).isFile()).toBe(true);
    // the bundle was made from the copy's SDK, not this checkout's (it names each module it inlines by its path)
    const bundle = await readFile(join(dir, 'dist', 'server', 'main.js'), 'utf8');
    expect(bundle).toContain(`${dir.replaceAll('\\', '/')}/node_modules/@fnloom/sdk/src/`);
    expect(bundle).not.toContain(checkout.replaceAll('\\', '/'));
  });
});
