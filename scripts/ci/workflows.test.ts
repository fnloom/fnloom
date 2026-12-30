/**
 * The GitHub workflows keep the repository's CI rules, and the test workflow gates every release:
 *
 * - no workflow runs on a pull request (a fork's code must never reach a self-hosted runner);
 * - every job runs on a self-hosted runner, but the few approved exceptions (npm's trusted publishing, the Mac builds);
 * - the test workflow runs on pushes to main only (plus by hand, and when a release calls it), runs every check
 *   `npm run check` runs, and its `gate` waits for every job;
 * - the release calls it first, and packs, publishes and builds installers only after it.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { z } from 'zod';

const root = join(import.meta.dirname, '..', '..');
const dir = join(root, '.github', 'workflows');

/** The part of a workflow this reads. */
const Step = z.object({ run: z.string().optional(), uses: z.string().optional(), env: z.record(z.string(), z.string()).optional() });
const Job = z.object({
  'runs-on': z.union([z.string(), z.array(z.string())]).optional(),
  uses: z.string().optional(),
  needs: z.union([z.string(), z.array(z.string())]).optional(),
  if: z.string().optional(),
  with: z.record(z.string(), z.unknown()).optional(),
  strategy: z.object({ matrix: z.object({ shard: z.array(z.number()).optional() }).optional() }).optional(),
  steps: z.array(Step).optional(),
});
type Job = z.infer<typeof Job>;
const Trigger = z.object({ branches: z.array(z.string()).optional(), inputs: z.record(z.string(), z.unknown()).optional() }).nullable();
const Workflow = z.object({ on: z.record(z.string(), Trigger), jobs: z.record(z.string(), Job) });
type Workflow = z.infer<typeof Workflow>;
/** The scripts in package.json. */
const Scripts = z.object({ scripts: z.record(z.string(), z.string()) });

/** Every workflow file, parsed. */
const workflows: ReadonlyMap<string, Workflow> = new Map(readdirSync(dir).filter((name) => /\.ya?ml$/.test(name))
  .map((name) => [name, Workflow.parse(parse(readFileSync(join(dir, name), 'utf8')))]));

/** A workflow by file name. */
function workflow(name: string): Workflow {
  const found = workflows.get(name);
  if (found === undefined) throw new Error(`no workflow ${name}`);
  return found;
}

/** A job's `needs`, as a list. */
const needs = (job: Job | undefined): string[] => job?.needs === undefined ? [] : typeof job.needs === 'string' ? [job.needs] : [...job.needs];

/** Every shell line a job runs. */
const commands = (job: Job | undefined): string => (job?.steps ?? []).map((step) => step.run ?? '').join('\n');

/**
 * Jobs approved to run on a GitHub-hosted runner: `workflow/job`. npm's trusted publishing accepts only cloud-hosted
 * runners, and there is no self-hosted Mac, so the macOS builds run on GitHub's. Add a job here only once it is approved.
 */
const HOSTED = new Set(['release.yml/publish', 'release.yml/desktop-macos', 'desktop-check.yml/mac']);

describe('every workflow', () => {
  it('never runs on a pull request', () => {
    for (const [name, flow] of workflows) {
      expect(Object.keys(flow.on), name).not.toContain('pull_request');
      expect(Object.keys(flow.on), name).not.toContain('pull_request_target');
    }
  });

  it('runs each job on a self-hosted runner, but the approved exceptions', () => {
    const hosted: string[] = [];
    for (const [name, flow] of workflows) {
      for (const [id, job] of Object.entries(flow.jobs)) {
        if (job.uses !== undefined) continue; // a call of another workflow, whose own jobs are checked
        const labels = typeof job['runs-on'] === 'string' ? [job['runs-on']] : job['runs-on'] ?? [];
        if (!labels.includes('self-hosted')) hosted.push(`${name}/${id}`);
      }
    }
    expect(hosted.sort()).toEqual([...HOSTED].sort());
  });
});

describe('the test workflow', () => {
  const test = workflow('test.yml');

  it('runs on pushes to main, by hand, and when a release calls it', () => {
    expect(Object.keys(test.on).sort()).toEqual(['push', 'workflow_call', 'workflow_dispatch']);
    expect(test.on['push']).toEqual({ branches: ['main'] });
    expect(Object.keys(test.on['workflow_call']?.inputs ?? {})).toEqual(['reuse']);
  });

  it('gates on every other job, and every job but the gate and the lookup waits for the lookup', () => {
    const others = Object.keys(test.jobs).filter((id) => id !== 'gate');
    expect(needs(test.jobs['gate']).sort()).toEqual(others.sort());
    expect(test.jobs['gate']?.if).toContain('always()');
    for (const id of others.filter((other) => other !== 'tested')) {
      expect(needs(test.jobs[id]), id).toContain('tested');
      expect(test.jobs[id]?.if, id).toContain("needs.tested.outputs.passed != 'true'");
    }
  });

  it('shards the unit and web tests with partial coverage, and merges every shard with the floors checked', () => {
    const tests = test.jobs['tests'];
    const shards = tests?.strategy?.matrix?.shard ?? [];
    expect(shards.length).toBeGreaterThan(1);
    expect(shards).toEqual(shards.map((_, i) => i + 1));
    const run = tests?.steps?.find((step) => step.run?.includes('vitest run') === true);
    expect(run?.run).toContain('--project unit --project web --shard=${{ matrix.shard }}/${{ strategy.job-total }} --coverage');
    expect(run?.run).toContain('--reporter=blob');
    expect(run?.env).toEqual({ FNLOOM_COVERAGE_PARTIAL: '1' });
    expect(commands(tests)).toContain('scripts/ci/blob-root.ts mark');
    const coverage = test.jobs['coverage'];
    expect(needs(coverage)).toContain('tests');
    expect(commands(coverage)).toContain('scripts/ci/blob-root.ts rebase');
    expect(commands(coverage)).toMatch(/vitest run --merge-reports --coverage/);
    expect(JSON.stringify(coverage?.steps)).not.toContain('FNLOOM_COVERAGE_PARTIAL');
  });

  it('runs every check `npm run check` runs, the load tests, the update tests and the desktop app', () => {
    const { scripts } = Scripts.parse(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')));
    const checks = [...(scripts['check'] ?? '').matchAll(/tsx (scripts\/\S+\.ts) --check/g)].map((match) => match[1] ?? '');
    expect(checks.length).toBeGreaterThan(5);
    const all = Object.values(test.jobs).map(commands).join('\n');
    for (const check of checks) expect(all, check).toContain(`${check} --check`);
    for (const command of ['npm run typecheck', 'npm run lint:full', 'node scripts/check-nul.mjs', 'npm run test:load', 'npm run test:updates', 'npm run desktop:typecheck', 'npm run desktop:test']) {
      expect(all, command).toContain(command);
    }
  });
});

describe('the release', () => {
  const release = workflow('release.yml');

  it('calls the test workflow first, reusing a passed run on the same commit', () => {
    expect(release.jobs['test']?.uses).toBe('./.github/workflows/test.yml');
    expect(release.jobs['test']?.with).toEqual({ reuse: true });
  });

  it('packs, publishes, signs and builds installers only after the tests pass', () => {
    for (const id of ['pack', 'desktop-windows', 'desktop-linux', 'desktop-macos']) expect(needs(release.jobs[id]), id).toContain('test');
    expect(needs(release.jobs['publish'])).toContain('pack');
    expect(needs(release.jobs['manifest'])).toContain('pack');
    expect(release.jobs['manifest']?.if).toContain("needs.pack.result == 'success'");
  });
});
