/**
 * The template system, copied as an author starts one, with a page drawn by a `.vue` file: it builds with the real
 * builder (`tsc -b`, the contract read in its sandbox, the server bundled, the client built) because the template
 * declares what a `.vue` module is (`client/vue-shim.d.ts`). Without that file `tsc -b` stops at the import (TS2307).
 * The copy sits under the checkout, so the workspaces' packages in its `node_modules` are the ones it builds with; a copy
 * outside any checkout, with its packages from npm, is `standalone.live.test.ts`.
 */
import { cp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { SDK_VERSION } from '@fnloom/sdk';
import { scrubbedEnv } from '@fnloom/sdk/server';
import { z } from 'zod';
import { buildSystem } from './build-system.ts';
import { ViteBuilder } from './builder.ts';
import { NodeFiles } from './files.ts';

const checkout = resolve(import.meta.dirname, '../../..');
const dir = join(checkout, '.harness-test', 'vue-page-template');
/** What a build leaves in the template folder, never copied. */
const BUILD_OUTPUT = new Set(['node_modules', 'dist', '.types']);
/** The part of a `tsconfig.json` the copy changes. */
const TsconfigOut = z.looseObject({ compilerOptions: z.looseObject({}) });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

/** The template copied into `dir`, its build output kept in the copy, with a page component in `client/LogPage.vue`. */
async function copyWithPage(): Promise<void> {
  await rm(dir, { recursive: true, force: true });
  await cp(join(checkout, 'systems', 'template'), dir, { recursive: true, filter: (from) => !relative(join(checkout, 'systems', 'template'), from).split(sep).some((part) => BUILD_OUTPUT.has(part)) });
  const tsconfig = join(dir, 'tsconfig.json');
  const config = TsconfigOut.parse(JSON.parse(await readFile(tsconfig, 'utf8')));
  config.compilerOptions = { ...config.compilerOptions, outDir: '.types/out', tsBuildInfoFile: '.types/build.tsbuildinfo' };
  await writeFile(tsconfig, JSON.stringify(config, null, 2));
  const contract = join(dir, 'shared', 'index.ts');
  const text = await readFile(contract, 'utf8');
  await writeFile(contract, text.replace("grants: { hub: ['ai', 'settings'] },", "grants: { hub: ['ai', 'settings'] },\n  pages: [{ segment: 'log', title: 'Log', component: 'LogPage' }],"));
  await writeFile(join(dir, 'client', 'LogPage.vue'), [
    '<script setup lang="ts">',
    "import { ref } from 'vue';",
    'const count = ref(0);',
    '</script>',
    '',
    '<template>',
    '  <main class="log"><button type="button" @click="count += 1">Seen {{ count }}</button></main>',
    '</template>',
    '',
  ].join('\n'));
  await writeFile(join(dir, 'client', 'index.ts'), [
    "import { client } from '@fnloom/sdk';",
    "import { template } from '../shared/index.ts';",
    "import LogPage from './LogPage.vue';",
    '',
    'export default client(template, { pages: { LogPage } });',
    '',
  ].join('\n'));
}

/** What the template's `package.json` and `tsconfig.json` say about where it gets its packages and options. */
const TemplatePackage = z.object({ dependencies: z.record(z.string(), z.string()) });
const TemplateTsconfig = z.looseObject({ extends: z.string().optional(), references: z.array(z.unknown()).optional(), compilerOptions: z.looseObject({ outDir: z.string(), tsBuildInfoFile: z.string() }) });

describe('the template', () => {
  it('builds on its own in any folder: the SDK from npm at this release, and no options or references from the repository', async () => {
    const template = join(checkout, 'systems', 'template');
    const pkg = TemplatePackage.parse(JSON.parse(await readFile(join(template, 'package.json'), 'utf8')));
    // `^x.y.z` from npm when copied out; `0.0.0`, the workspaces' own, inside the repository (release:version keeps both)
    expect(pkg.dependencies['@fnloom/sdk']).toBe(`^${SDK_VERSION} || 0.0.0`);
    expect(pkg.dependencies['@fnloom/core']).toBe(`^${SDK_VERSION} || 0.0.0`);
    const tsconfig = TemplateTsconfig.parse(JSON.parse(await readFile(join(template, 'tsconfig.json'), 'utf8')));
    expect(tsconfig.extends).toBeUndefined();
    expect(tsconfig.references).toBeUndefined();
    for (const path of [tsconfig.compilerOptions.outDir, tsconfig.compilerOptions.tsBuildInfoFile]) { expect(path.startsWith('..')).toBe(false); }
  });
});

describe('a template copy with a .vue page', () => {
  const builder = new ViteBuilder({ probeTimeout: 60_000, probeEnv: scrubbedEnv(process.env) });

  it('typechecks and builds, client and all, and fails the typecheck without the template\'s .vue declaration', { timeout: 240_000 }, async () => {
    await copyWithPage();
    const built = await buildSystem(dir, { builder, files: new NodeFiles() });
    if (!built.ok) { throw new Error(`${built.stage}: ${built.problems.join('\n')}`); }
    expect(built.manifest.name).toBe('template');
    expect((await stat(join(dir, 'dist', 'client', 'index.js'))).isFile()).toBe(true);

    await rm(join(dir, 'client', 'vue-shim.d.ts'));
    await rm(join(dir, '.types'), { recursive: true, force: true });
    const problems = await builder.typecheck(dir);
    expect(problems.join('\n')).toMatch(/TS2307.*\.vue/);
  });
});
