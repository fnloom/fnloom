/**
 * Load tests (`*.load.test.ts`) run full size in the `load` project only (`npm run test:load`); the `unit` project runs
 * the same files with a small fixture, so a full run and `npm test` never pay for a full one.
 */
import { execFileSync } from 'node:child_process';
import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import config from '../../vitest.config.ts';

const root = join(import.meta.dirname, '..', '..');

/** The part of a project's options this reads. */
const Project = z.object({ test: z.object({ name: z.string(), include: z.array(z.string()).default([]), env: z.record(z.string(), z.string()).default({}) }) });
/** The scripts in package.json. */
const Scripts = z.object({ scripts: z.record(z.string(), z.string()) });

/** A project's globs and environment, by its name. */
function project(name: string): { include: string[]; env: Record<string, string> } {
  for (const entry of config.test?.projects ?? []) {
    const parsed = Project.safeParse(entry);
    if (parsed.success && parsed.data.test.name === name) return parsed.data.test;
  }
  throw new Error(`no project ${name}`);
}

/** The files a project's globs pick (forward slashes, from the root), outside node_modules. */
function picks(globs: readonly string[]): Set<string> {
  return new Set(globs.flatMap((glob) => globSync(glob, { cwd: root, exclude: (path) => path.includes('node_modules') })).map((file) => file.replaceAll('\\', '/')));
}

/** Every load test git tracks. */
const loadTests = execFileSync('git', ['ls-files', '*.load.test.ts'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);

describe('the load project', () => {
  it('runs every load test, full size', () => {
    expect(loadTests.length).toBeGreaterThanOrEqual(4);
    const load = project('load');
    expect([...picks(load.include)].sort()).toEqual([...loadTests].sort());
    expect(load.env).toEqual({ FNLOOM_LOAD_TESTS: '1' });
  });

  it('leaves them in the unit project, which runs each small: every load test sizes its fixture with loadSize', () => {
    const unit = project('unit');
    const unitFiles = picks(unit.include);
    for (const file of loadTests) {
      expect(unitFiles.has(file), file).toBe(true);
      expect(readFileSync(join(root, file), 'utf8'), file).toMatch(/\bloadSize\(/);
    }
    expect(unit.env).toEqual({});
  });

  it('has a script of its own', () => {
    const { scripts } = Scripts.parse(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')));
    expect(scripts['test:load']).toBe('vitest run --project load');
    for (const name of ['test', 'test:full', 'coverage']) expect(scripts[name], name).not.toContain('--project load');
  });
});
