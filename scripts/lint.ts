/**
 * `npm run lint` (cached) and `npm run lint:full`: ESLint over the whole repository, one area at a time (each
 * workspace, then `scripts`, `e2e`, `ui-tests` and the root config), each in a process of its own. Type-aware rules
 * load a TypeScript program per project, and the whole tree in one process runs out of memory; one area at a time
 * keeps each small and lets the memory go between them. Arguments that name areas lint only those
 * (`npm run lint -- packages/hub scripts`); the others go to every run (`npm run lint -- --fix`). Exits 1 when any
 * area has problems.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { ROOT } from './stack.ts';

/** The workspaces, read from the root `package.json` (the one list of them). */
const Workspaces = z.object({ workspaces: z.array(z.string()) });
const workspaces = Workspaces.parse(JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))).workspaces;

/** What is linted, in order: every workspace, then the code outside them. */
export const LINT_AREAS: readonly string[] = [...workspaces, 'scripts', 'e2e', 'ui-tests', 'vitest.config.ts'];

/** The heap each area's ESLint gets, in MB. */
const HEAP_MB = 6_144;

/** Areas whose type-aware run needs more than that: the hub's outgrew 6 GB (out of memory before 0.14.0). */
const AREA_HEAP_MB: Readonly<Record<string, number>> = { 'packages/hub': 12_288 };

const eslint = join(ROOT, 'node_modules', 'eslint', 'bin', 'eslint.js');
const args = process.argv.slice(2);
/** The areas named on the command line (every one when none is), and the arguments for ESLint. */
const named = args.filter((arg) => LINT_AREAS.includes(arg));
const areas = named.length > 0 ? named : LINT_AREAS;
const extra = args.filter((arg) => !LINT_AREAS.includes(arg));
/**
 * `--cache` (`npm run lint`, the default): each area keeps its own ESLint cache under `node_modules/.cache/eslint`,
 * by file content, so a rerun lints only the files that changed. A type-aware rule's result for an unchanged file is
 * not redone when a file it imports changes, so `npm run lint:full` (no cache) is the check `npm run check` runs.
 */
const cached = extra.includes('--cache');
const cacheArgs = (area: string): string[] => cached
  ? ['--cache-strategy', 'content', '--cache-location', join(ROOT, 'node_modules', '.cache', 'eslint', area.replaceAll('/', '-'))]
  : [];
const failed: string[] = [];
for (const area of areas) {
  const started = performance.now();
  const run = spawnSync(process.execPath, [`--max-old-space-size=${AREA_HEAP_MB[area] ?? HEAP_MB}`, eslint, area, ...extra, ...cacheArgs(area)], { cwd: ROOT, stdio: 'inherit' });
  const took = Math.round(performance.now() - started);
  if (run.status !== 0) { failed.push(area); }
  console.info('lint.area', { area, ok: run.status === 0, took });
}
if (failed.length > 0) {
  console.error('lint.failed', { areas: failed });
  process.exit(1);
}
