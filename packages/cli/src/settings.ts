/**
 * The CLI's settings (`cliEnv`): from the environment and `.env` in the folder it runs in. Kept apart from `hub.ts`
 * (which re-exports them), so making the CLI's io doesn't load the hub's web API contracts.
 */
import { env } from '@ayepi/env';
import { loadEnv } from '@ayepi/env/load';
import { join } from 'node:path';
import { z } from 'zod';

/** Where the CLI finds a hub and how it signs in. */
export const cliEnv = env({
  /** The hub's address (`http://192.168.1.21:4300`). */
  FNLOOM_URL: z.string().default('http://127.0.0.1:4300'),
  /** An admin access token; without one the CLI signs in with the admin account below. */
  FNLOOM_TOKEN: z.string().optional(),
  FNLOOM_ADMIN_EMAIL: z.string().optional(),
  FNLOOM_ADMIN_PASSWORD: z.string().optional(),
  /** The data folder of the hub `harness start` runs here, where it saved its admin account (default `~/.fnloom`). */
  FNLOOM_DATA: z.string().optional(),
  /** A hub MCP's secret, for `harness mcp`. */
  FNLOOM_MCP_SECRET: z.string().optional(),
  /** An external store's connection URL, for `system store move --to external` (rather than `--url` on the command line). */
  FNLOOM_STORE_URL: z.string().optional(),
  /** How long `install` waits for a system to connect, in ms. */
  FNLOOM_CLI_WAIT: z.number().int().min(0).default(30_000),
  /** How long reading a system's contract (in a sandboxed child process) may take, in ms. */
  FNLOOM_CLI_PROBE_TIMEOUT: z.number().int().min(1_000).default(60_000),
});

/** The parsed CLI settings. */
export type CliEnv = ReturnType<typeof cliEnv.parse>;

/** A setting's name. */
export type CliSetting = keyof CliEnv;

/** The CLI settings, and which of them came from `.env` in the folder it runs in rather than the environment. */
export type CliSettings = CliEnv & {
  readonly fromFile: ReadonlySet<CliSetting>;
  /** The settings given at all (in the environment or `.env`), not left to their defaults; unknown when absent. */
  readonly given?: ReadonlySet<CliSetting>;
};

/** The CLI settings from `.env` in `cwd` and the environment (the environment wins). */
export function cliSettings(cwd: string, environment: Readonly<Record<string, string | undefined>>): CliSettings {
  const file = loadEnv({ files: [join(cwd, '.env')] });
  cliEnv.set({ ...file, ...environment });
  const settings = cliEnv.parse();
  const isSetting = (name: string): name is CliSetting => name in settings;
  const fromFile = new Set(Object.keys(settings).filter(isSetting).filter((name) => file[name] !== undefined && environment[name] === undefined));
  const given = new Set(Object.keys(settings).filter(isSetting).filter((name) => file[name] !== undefined || environment[name] !== undefined));
  return { ...settings, fromFile, given };
}
