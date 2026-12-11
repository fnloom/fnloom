/**
 * What the npm package's source files are: the tracked files of the shipped workspaces and premade systems (without
 * tests, test fixtures and test-only tooling) and the scripts `harness start` runs. `pack.ts` copies these; the
 * no-enterprise check (`scripts/no-enterprise.ts`) reads the same list, so what it checks is what ships.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { packagedSystems } from '../../packages/cli/src/premade.ts';
import { REPO } from './config.ts';

/** The workspaces whose source ships (the web app ships only its build). */
export const PACKAGES = ['packages/core', 'packages/sdk', 'packages/hub', 'packages/cli', 'packages/build'] as const;
/** The scripts `harness start` runs, and the link step. */
export const SCRIPTS = ['scripts/start.ts', 'scripts/worker.ts', 'scripts/run-stack.ts', 'scripts/dev-links.ts', 'scripts/dev-embedder.ts', 'scripts/stack.ts', 'scripts/supervise.ts', 'scripts/hub-client.ts', 'scripts/dev-env.ts', 'scripts/launcher/control.ts', 'scripts/launcher/front-door.ts', 'scripts/launcher/instances.ts', 'scripts/launcher/updating-page.ts', 'scripts/release/link.cjs'] as const;
/** Tracked files that stay out: tests, test fixtures, and what only tests and the repository's own tooling use. */
export const LEAVE_OUT = [/\.test\.ts$/, /\/e2e\//, /\/typetests\//, /\/__snapshots__\//, /\/test-fixtures\//, /(^|\/)\.gitignore$/];

/** `git ls-files` under some paths, as forward-slash paths from the repository root. */
export function tracked(...paths: string[]): string[] {
  return execFileSync('git', ['ls-files', '-z', '--', ...paths], { cwd: REPO, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\0').filter((path) => path !== '' && existsSync(join(REPO, path)));
}

const Workspaces = z.object({ workspaces: z.array(z.string()).optional() });

/** The workspaces of the repository. */
export function workspaces(): string[] {
  return Workspaces.parse(JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'))).workspaces ?? [];
}

/** The heavy premade systems, which ship as package zips in `premade/` (not as source, nor in the dependencies). */
export function packagedWorkspaces(): string[] {
  const all = workspaces();
  const packaged = packagedSystems().map((name) => `systems/${name}`);
  for (const workspace of packaged) { if (!all.includes(workspace)) { throw new Error(`${workspace} is packaged in premade.ts but is no workspace`); } }
  return packaged;
}

/** The premade systems that ship as source. */
export function sourceSystems(): string[] {
  const packaged = packagedWorkspaces();
  return workspaces().filter((w) => w.startsWith('systems/') && !packaged.includes(w));
}

/** Every source file the package carries from the repository, before the web build and the premade zips are added. */
export function sourceFiles(): string[] {
  const files = tracked(...PACKAGES, ...sourceSystems(), 'tsconfig.base.json', 'LICENSE').filter((path) => !LEAVE_OUT.some((pattern) => pattern.test(path)));
  return [...files, ...SCRIPTS];
}
