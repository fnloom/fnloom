/** The io the `harness` binary runs commands over: the console, the disk, Vite, a hub over HTTP, and stdin. */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadEnv } from '@ayepi/env/load';
import type { CliIo } from './command.ts';
import { ViteBuilder, VitestRunner } from '@fnloom/build';
import { scrubbedEnv } from '@fnloom/sdk/server';
import { linesOf } from './commands/mcp.ts';
import { NodeFiles } from './files.ts';
import { nodeMachine } from './machine.ts';
import { cliSettings, connectHub, hubTarget, withSavedAdmin } from './hub.ts';
import { dataFolder, isStartScript, isWorkerScript, readAdminFile, START_SCRIPT, WORKER_SCRIPT } from './local.ts';

/** The process's io: lines to stdout, warnings to stderr, settings from `.env` in `cwd` and the environment. */
export function nodeIo(cwd: string, environment: Readonly<Record<string, string | undefined>>): CliIo {
  const settings = cliSettings(cwd, environment);
  const files = new NodeFiles();
  return {
    out: { line: (text) => { process.stdout.write(`${text}\n`); }, warn: (text) => { process.stderr.write(`${text}\n`); } },
    files,
    env: environment,
    cwd,
    builder: new ViteBuilder({ probeTimeout: settings.FNLOOM_CLI_PROBE_TIMEOUT, probeEnv: scrubbedEnv(environment) }),
    tests: new VitestRunner(files),
    settings,
    machine: nodeMachine(environment),
    sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
    stdin: () => linesOf(process.stdin),
    hub: (options) => connectHub(withSavedAdmin(hubTarget(settings, options), readAdminFile(dataFolder(cwd, settings.FNLOOM_DATA, {})))),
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
      const { resetPasswordFrom } = await import('@fnloom/hub/reset-password');
      return resetPasswordFrom({ ...loadEnv({ files: [join(cwd, '.env')] }), ...environment, FNLOOM_DATA: data }, input);
    },
  };
}
