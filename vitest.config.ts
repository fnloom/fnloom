/**
 * Tests, in these projects:
 * - `unit`: every package's `*.test.ts` in Node, with injected seams and no live network. It runs each
 *   `*.load.test.ts` too, with a small fixture (`loadSize` in `packages/hub/src/testing.ts`), so its code path stays covered.
 * - `load`: `*.load.test.ts` at full size (tens of thousands of rows, timed), one file at a time so the timings are
 *   the file's own; `npm run test:load`. CI runs it in a job of its own.
 * - `web`: the Vue app's `*.test.ts` in happy-dom.
 * - `live`: `*.live.test.ts`, which call real services (OpenRouter with `OPENROUTER_API_KEY`, GPT-6 Luna). They are skipped by `npm test`; run them with `npm run test:live`.
 * - `e2e`: `e2e/*.e2e.test.ts`, the whole stack booted by `e2e/global-setup.ts` with GPT-6 Luna; `npm run e2e`.
 * - `browser`: `e2e/*.browser.test.ts`, headless Chrome (the installable app on a hub of its own, a page artifact under the app's policy); `npm run test:browser`.
 * - `updates`: `e2e/updates/*.test.ts`, two hub processes side by side on one data folder; `npm run test:updates`.
 */
import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vitest/config';

const live = '**/*.live.test.ts';
const e2e = 'e2e/**/*.e2e.test.ts';
/** Load tests: in `unit` small, in `load` full size. */
const load = ['packages/*/src/**/*.load.test.ts', 'systems/*/{shared,server}/**/*.load.test.ts'];
/**
 * aeye's published dist imports its own files without extensions, which Node's loader refuses (the hub and systems run
 * under tsx, which allows it), so Vite transforms it instead of handing it to Node, as it did when it was linked.
 */
const server = { deps: { inline: [/[\\/]@aeye[\\/]/] } };
/**
 * A CI shard (`.github/workflows/test.yml`) runs a slice of the tests with coverage and writes a blob report; its
 * coverage is partial, so it checks no floors. The job that merges every shard's blob (`vitest --merge-reports
 * --coverage`, without this) checks them on the whole.
 */
const partialCoverage = process.env['FNLOOM_COVERAGE_PARTIAL'] === '1';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          environment: 'node',
          server,
          include: ['packages/{core,sdk,hub,cli,build,updater}/src/**/*.test.ts', 'packages/web/build/**/*.test.ts', 'systems/*/{shared,server}/**/*.test.ts', 'scripts/**/*.test.ts'],
          // the SDK's page parts draw with Vue, so their tests are the web project's
          exclude: [live, '**/node_modules/**', 'packages/sdk/src/client-ui/**'],
          // a file's first test pays for its imports' transform; under coverage on a full parallel run that can pass 5 s
          testTimeout: 20_000,
        },
      },
      {
        test: {
          name: 'load',
          environment: 'node',
          server,
          include: load,
          exclude: [live, '**/node_modules/**'],
          env: { FNLOOM_LOAD_TESTS: '1' },
          fileParallelism: false,
          testTimeout: 1_800_000,
        },
      },
      {
        plugins: [vue()],
        test: {
          name: 'web',
          environment: 'happy-dom',
          server,
          include: ['packages/web/src/**/*.test.ts', 'systems/*/client/**/*.test.ts', 'packages/sdk/src/client-ui/**/*.test.ts'],
          exclude: [live, '**/node_modules/**'],
          // the first test in a file that mounts App.vue pays for vite's transform of a lazy route's whole tree (and
          // coverage instrumentation under `npm run check`); on a full parallel run that can pass the 5 s default
          testTimeout: 20_000,
        },
      },
      {
        test: {
          name: 'live',
          environment: 'node',
          server,
          include: [live],
          // `.harness-test` and `.claude/worktrees` hold copies of the repo; their tests are not this checkout's (and the
          // live ones would share this checkout's test databases)
          exclude: ['**/node_modules/**', '.harness-test/**', '.claude/**'],
          testTimeout: 120_000,
        },
      },
      {
        test: {
          name: 'browser',
          environment: 'node',
          server,
          include: ['e2e/**/*.browser.test.ts'],
          // one throwaway hub and one Chrome per file, its tests in order
          fileParallelism: false,
          sequence: { concurrent: false },
          testTimeout: 120_000,
          hookTimeout: 400_000,
        },
      },
      {
        test: {
          // two real hubs side by side on one data folder (`e2e/updates/`): no model, no shared stack
          name: 'updates',
          environment: 'node',
          server,
          include: ['e2e/updates/**/*.test.ts'],
          fileParallelism: false,
          sequence: { concurrent: false },
          testTimeout: 300_000,
          hookTimeout: 300_000,
        },
      },
      {
        test: {
          name: 'e2e',
          environment: 'node',
          server,
          include: [e2e],
          globalSetup: ['e2e/global-setup.ts'],
          // one shared stack and session: files and tests run in order
          fileParallelism: false,
          sequence: { concurrent: false },
          testTimeout: 300_000,
          hookTimeout: 180_000,
        },
      },
    ],
    coverage: {
      provider: 'v8',
      include: ['packages/*/src/**/*.{ts,vue}', 'systems/*/{shared,server,client}/**/*.{ts,vue}'],
      // process entry points only wire the real parts together and start them; the e2e suite runs them. The kit's real
      // model and preview shots need OpenRouter and Chrome, so `kit.live.test.ts` runs them; fs's `client/preview` is
      // its screenshot rig (`preview:shots`, `preview:machines`: CLI scripts driving Chrome, and the page they shoot),
      // never part of the system's client.
      exclude: ['**/*.test.ts', '**/manifest.gen.ts', '**/*.d.ts', 'systems/*/server/main.ts', 'systems/fs/server/manifest-probe.ts', 'packages/cli/src/main.ts', 'packages/cli/src/io.ts',
        'packages/sdk/src/testing/openrouter.ts', 'packages/sdk/src/testing/preview.ts', 'systems/fs/client/preview/**'],
      // floors a little under today's numbers, so coverage can't quietly fall; `npm run check` runs with coverage.
      // Each glob counts every file it matches (so `packages/hub/src/**` includes execution); the execution engine, the
      // SDK runtime and build 2's modules (the contextor, hub MCPs, resources, the CLI, the web system) have floors of
      // their own, so a drop there can't hide behind the rest of their package.
      thresholds: partialCoverage ? {} : {
        statements: 84, branches: 73, functions: 78, lines: 88,
        'packages/core/src/**': { statements: 99, branches: 88, functions: 99, lines: 99 },
        'packages/hub/src/**': { statements: 91, branches: 82, functions: 90, lines: 94 },
        'packages/hub/src/execution/**': { statements: 86, branches: 74, functions: 85, lines: 91 },
        'packages/hub/src/contextor/**': { statements: 90, branches: 80, functions: 89, lines: 93 },
        'packages/hub/src/mcp/**': { statements: 88, branches: 78, functions: 88, lines: 94 },
        'packages/hub/src/resources/**': { statements: 90, branches: 78, functions: 88, lines: 92 },
        'packages/cli/src/**': { statements: 87, branches: 76, functions: 79, lines: 90 },
        'packages/sdk/src/**': { statements: 88, branches: 80, functions: 88, lines: 92 },
        'packages/sdk/src/server/**': { statements: 87, branches: 78, functions: 87, lines: 92 },
        'packages/web/src/**': { statements: 76, branches: 65, functions: 67, lines: 80 },
        'systems/fs/**': { statements: 86, branches: 81, functions: 86, lines: 87 },
        'systems/web/**': { statements: 83, branches: 85, functions: 79, lines: 85 },
      },
    },
  },
});
