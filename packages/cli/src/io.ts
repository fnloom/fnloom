/**
 * The io the `harness` binary runs commands over: the console, the disk, Vite, a hub over HTTP, and stdin. Its heavy
 * parts (Vite and vitest, the hub client and its contracts, the stack) are loaded the first time a command uses them.
 */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { CliIo } from './command.ts';
import type * as Build from '@fnloom/build';
import { NodeFiles } from './files.ts';
import { nodeMachine } from './machine.ts';
import { cliSettings } from './settings.ts';
import { dataFolder, isStartScript, isWorkerScript, readAdminFile, START_SCRIPT, WORKER_SCRIPT } from './local.ts';

/** `@fnloom/build` (Vite, its Vue plugin, TypeScript and vitest), loaded the first time a command builds or tests. */
const build = (): Promise<typeof Build> => import('@fnloom/build');

/** The system builder (`ViteBuilder`), made when a command first uses it. */
function lazyBuilder(make: (b: typeof Build) => Promise<Build.SystemBuilder>): Build.SystemBuilder {
  let made: Promise<Build.SystemBuilder> | undefined;
  const builder = (): Promise<Build.SystemBuilder> => (made ??= build().then(make));
  return {
    typecheck: async (dir) => (await builder()).typecheck(dir),
    contracts: async (module) => (await builder()).contracts(module),
    manifests: async (module, options: Build.ManifestsOptions) => (await builder()).manifests(module, options),
    bundleServer: async (input) => { await (await builder()).bundleServer(input); },
    buildClient: async (input) => { await (await builder()).buildClient(input); },
  };
}

/** The system test runner (`VitestRunner`), made when `harness test` first uses it. */
function lazyTests(make: (b: typeof Build) => Build.SystemTestRunner): Build.SystemTestRunner {
  let made: Promise<Build.SystemTestRunner> | undefined;
  return { run: async (dir, options?: Build.TestRunOptions) => (await (made ??= build().then(make))).run(dir, options) };
}

/** Each line of a stream (`linesOf` in the MCP bridge, loaded when stdin is first read). */
async function* stdinLines(): AsyncGenerator<string> {
  const { linesOf } = await import('./commands/mcp.ts');
  yield* linesOf(process.stdin);
}

/** The process's io: lines to stdout, warnings to stderr, settings from `.env` in `cwd` and the environment. */
export function nodeIo(cwd: string, environment: Readonly<Record<string, string | undefined>>): CliIo {
  const settings = cliSettings(cwd, environment);
  const files = new NodeFiles();
  return {
    out: { line: (text) => { process.stdout.write(`${text}\n`); }, warn: (text) => { process.stderr.write(`${text}\n`); } },
    files,
    env: environment,
    cwd,
    builder: lazyBuilder(async (b) => new b.ViteBuilder({ probeTimeout: settings.FNLOOM_CLI_PROBE_TIMEOUT, probeEnv: (await import('@fnloom/sdk/server')).scrubbedEnv(environment) })),
    tests: lazyTests((b) => new b.VitestRunner(files)),
    settings,
    machine: nodeMachine(environment),
    sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
    stdin: stdinLines,
    // the hub's web API contracts are loaded by the commands that talk to a hub
    hub: async (options) => {
      const { connectHub, hubTarget, withSavedAdmin } = await import('./hub.ts');
      return connectHub(withSavedAdmin(hubTarget(settings, options), readAdminFile(dataFolder(cwd, settings.FNLOOM_DATA, {}))));
    },
    // loaded only when asked: the stack's script, beside the CLI in the repository and in the published package
    start: async (options) => {
      const script: unknown = await import(pathToFileURL(START_SCRIPT).href);
      if (!isStartScript(script)) { throw new Error(`${START_SCRIPT} does not export startHarness`); }
      return script.startHarness(options);
    },
    worker: async (options) => {
      const script: unknown = await import(pathToFileURL(WORKER_SCRIPT).href);
      if (!isWorkerScript(script)) { throw new Error(`${WORKER_SCRIPT} does not export runWorkerCommand`); }
      return script.runWorkerCommand(options);
    },
    // the hub's own loading (its settings from .env here and the environment, license and extensions), on the data folder given
    resetPassword: async ({ data, ...input }) => {
      const [{ resetPasswordFrom }, { loadEnv }] = await Promise.all([import('@fnloom/hub/reset-password'), import('@ayepi/env/load')]);
      return resetPasswordFrom({ ...loadEnv({ files: [join(cwd, '.env')] }), ...environment, FNLOOM_DATA: data }, input);
    },
  };
}
