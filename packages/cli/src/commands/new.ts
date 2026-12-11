/**
 * `harness system new <name> [--dir <parent>] [--from <template>] [--instances one|many]`: copy the template system
 * (placeholders and comments, no example code) into `<parent>/<name>` and give it the name: `'template'` and paths become the name,
 * identifiers become its camel and Pascal case (`templateEnv` → `notesDbEnv`, `TemplateConfig` → `NotesDbConfig`).
 * Relative paths in `tsconfig.json` and `package.json` that lead out of the template (the base config, the project
 * references, the build info, `file:` packages) are rewritten to reach the same places from the new folder. The
 * template itself has none: it builds on its own, with `@fnloom/sdk` and `@fnloom/core` from npm. Made outside the
 * repository the template is in (where npm workspaces can't link them), its `@fnloom/*` packages are asked for at this
 * SDK's release (`^<SDK_VERSION>`), so `npm install` there fetches them. Its `system.json` always says how many
 * instances it runs (`--instances`, else the template's, else `one`), so the hub and the admin pages know.
 */
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InstanceMode, PACKAGE_MANIFEST_FILE, SystemName } from '@fnloom/core';
import { SDK_VERSION } from '@fnloom/sdk';
import { z } from 'zod';
import { command } from '../command.ts';
import { CLI_NAME } from '../local.ts';
import { NOT_SOURCE } from '@fnloom/build';

/** Where the template system is in this repository. */
export const TEMPLATE_DIR = fileURLToPath(new URL('../../../../systems/template', import.meta.url));
/** The name the template is written with. */
const TEMPLATE = 'template';

/** A system name in camel, Pascal and constant case: `notes-db` → `notesDb`, `NotesDb`, `NOTES_DB`. */
export function cases(name: SystemName): { camel: string; pascal: string; constant: string } {
  const camel = name.replace(/-([a-z0-9])/g, (_, letter: string) => letter.toUpperCase());
  return { camel, pascal: camel.charAt(0).toUpperCase() + camel.slice(1), constant: name.replace(/-/g, '_').toUpperCase() };
}

/**
 * Put a system's name into a template file: the name where the template's name is a string, a path or part of a
 * dashed name; its camel case for identifiers and prose (`template`, `templateEnv`); its Pascal case for type names;
 * its constant case for env names and constants (`TEMPLATE_TIMEOUT`). A Vue file's `<template>` tags stay as they are.
 */
export function rename(text: string, name: SystemName): string {
  const { camel, pascal, constant } = cases(name);
  return text
    .replace(/(?<=['"/-]|^# )(?<!<\/)template\b|(?<!<\/?)\btemplate(?=-)/gm, name)
    .replace(/(?<!<\/?)\btemplate(?=[A-Z]|\b)/g, camel)
    .replace(/\bTemplate(?=[A-Z]|\b)/g, pascal)
    .replace(/\bTEMPLATE(?=_|\b)/g, constant);
}

/** A relative path that leads out of `from`, made to reach the same place from `to`; any other value as it is. */
export function rebased(value: string, from: string, to: string): string {
  if (value !== '..' && !value.startsWith('../')) { return value; }
  return relative(to, resolve(from, value)).split(sep).join('/');
}

/** The parts of a `tsconfig.json` that hold paths; everything else is kept as it is. */
const TsconfigPaths = z.looseObject({
  extends: z.string().optional(),
  compilerOptions: z.looseObject({ outDir: z.string().optional(), tsBuildInfoFile: z.string().optional() }).optional(),
  references: z.array(z.looseObject({ path: z.string() })).optional(),
});

/** The parts of a `package.json` that hold paths: `file:` dependencies. */
const PackagePaths = z.looseObject({
  dependencies: z.record(z.string(), z.string()).optional(),
  devDependencies: z.record(z.string(), z.string()).optional(),
});

/** An object with the named string fields passed through `move` (those it has). */
function moved<T extends Record<string, unknown>>(object: T, keys: readonly (keyof T & string)[], move: (value: string) => string): T {
  const changes = Object.fromEntries(keys.flatMap((key) => { const value = object[key]; return typeof value === 'string' ? [[key, move(value)]] : []; }));
  return { ...object, ...changes };
}

/** `file:` dependencies passed through `move`; other versions as they are. */
function movedDeps(deps: Readonly<Record<string, string>> | undefined, move: (value: string) => string): Record<string, string> | undefined {
  if (deps === undefined) { return undefined; }
  return Object.fromEntries(Object.entries(deps).map(([dep, version]) => [dep, version.startsWith('file:') ? `file:${move(version.slice('file:'.length))}` : version]));
}

/** JSON as the repository writes it. */
const jsonText = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

/**
 * A copied file's text with its outward paths rebased from the template folder to the new one (`tsconfig.json` and
 * `package.json` at any depth); other files as they are.
 */
export function relocate(path: string, text: string, from: string, to: string): string {
  const move = (value: string): string => rebased(value, dirname(join(from, path)), dirname(join(to, path)));
  const file = basename(path);
  if (file === 'tsconfig.json') {
    const config = TsconfigPaths.parse(JSON.parse(text));
    return jsonText({
      ...moved(config, ['extends'], move),
      ...(config.compilerOptions === undefined ? {} : { compilerOptions: moved(config.compilerOptions, ['outDir', 'tsBuildInfoFile'], move) }),
      ...(config.references === undefined ? {} : { references: config.references.map((reference) => moved(reference, ['path'], move)) }),
    });
  }
  if (file === 'package.json') {
    const pkg = PackagePaths.parse(JSON.parse(text));
    const dependencies = movedDeps(pkg.dependencies, move);
    const devDependencies = movedDeps(pkg.devDependencies, move);
    return jsonText({ ...pkg, ...(dependencies === undefined ? {} : { dependencies }), ...(devDependencies === undefined ? {} : { devDependencies }) });
  }
  return text;
}

/** The range a system made outside a fnloom repository asks for the `@fnloom/*` packages with: this SDK's release. */
export const SDK_RANGE = `^${SDK_VERSION}`;

/** A `package.json`'s text with its `@fnloom/*` packages asked for from npm at `SDK_RANGE` (`file:` ones kept). */
export function fromNpm(text: string): string {
  const pkg = PackagePaths.parse(JSON.parse(text));
  const pin = (deps: Readonly<Record<string, string>> | undefined): Record<string, string> | undefined => (deps === undefined ? undefined
    : Object.fromEntries(Object.entries(deps).map(([dep, version]) => [dep, dep.startsWith('@fnloom/') && !version.startsWith('file:') ? SDK_RANGE : version])));
  const dependencies = pin(pkg.dependencies);
  const devDependencies = pin(pkg.devDependencies);
  return jsonText({ ...pkg, ...(dependencies === undefined ? {} : { dependencies }), ...(devDependencies === undefined ? {} : { devDependencies }) });
}

/** Whether `path` is `folder` or inside it. */
export function within(folder: string, path: string): boolean {
  const rel = relative(folder, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** The part of a `system.json` this command writes: how many instances it runs; everything else is kept as it is. */
const PackageInstances = z.looseObject({ instances: InstanceMode.optional() });

/** A `system.json`'s text with `instances` written out: the one asked for, else the template's, else `one`. */
export function withInstances(text: string, asked: InstanceMode | undefined): string {
  const manifest = PackageInstances.parse(JSON.parse(text));
  return jsonText({ ...manifest, instances: asked ?? manifest.instances ?? 'one' });
}

/** Files read as text and renamed; anything else is copied as it is. */
const TEXT = /\.(?:ts|vue|json|md|txt|css|html|js|mjs|cjs)$/;

export const newCommand = command({
  path: ['system', 'new'],
  summary: 'Make a system folder from the template, with its name filled in.',
  usage: '<name> [--dir <parent folder>] [--from <template folder>] [--instances one|many]',
  args: z.object({
    positionals: z.tuple([SystemName]),
    values: z.object({ dir: z.string().default('systems'), from: z.string().optional(), instances: InstanceMode.optional() }),
  }),
  async run({ positionals: [name], values }, io) {
    if (name === TEMPLATE) { io.out.warn('pick a name of your own: "template" is the template'); return 1; }
    const from = values.from === undefined ? TEMPLATE_DIR : resolve(io.cwd, values.from);
    const target = resolve(io.cwd, values.dir, name);
    if (await io.files.stat(target) !== undefined) { io.out.warn(`${target} already exists`); return 1; }
    if (await io.files.stat(join(from, 'system.json')) === undefined) { io.out.warn(`${from} is not a system folder (no system.json)`); return 1; }
    // the repository (or install) the template is in: `systems/template` two folders down
    const standalone = !within(resolve(from, '..', '..'), target);
    const sources = await io.files.walk(from, NOT_SOURCE);
    for (const source of sources) {
      const path = relative(from, source);
      const bytes = await io.files.read(source);
      const text = TEXT.test(path) ? relocate(path, rename(new TextDecoder().decode(bytes), name), from, target) : undefined;
      const written = text === undefined ? bytes
        : path === PACKAGE_MANIFEST_FILE ? withInstances(text, values.instances)
          : path === 'package.json' && standalone ? fromNpm(text) : text;
      await io.files.write(join(target, path), written);
    }
    const shown = relative(io.cwd, target) || '.';
    io.out.line(`made ${shown} (${sources.length} files) from ${relative(io.cwd, from) || from}`);
    if (standalone) {
      io.out.line(`next: fill in each TODO, then run npm install in ${shown} (it fetches @fnloom/sdk ${SDK_RANGE} from npm),`);
    } else {
      io.out.line('next: fill in each TODO, add the folder to the root package.json workspaces and tsconfig.json references, run npm install,');
    }
    io.out.line(`then: ${CLI_NAME} system build ${shown}`);
    return 0;
  },
});
