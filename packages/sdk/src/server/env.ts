/**
 * The SDK runtime's tunables, as an `@ayepi/env` slice. Defaults live in the schema; a system process can override any
 * of them through its environment. Durations are milliseconds.
 */
import { join, resolve } from 'node:path';
import { env } from '@ayepi/env';
import { InstanceName, MAIN_INSTANCE, STORE_HOLD } from '@fnloom/core';
import { z } from 'zod';
import { PAIRING_QR_MODES } from './pairing.ts';

/**
 * The variables that tell a system process where its hub is, where to keep its state, and whether the hub supervises
 * it. The hub's supervisor sets them for systems it installs; `npm run dev` sets them for the dev systems. One record,
 * so the names can't drift.
 */
export const SYSTEM_ENV = {
  hub: 'FNLOOM_HUB',
  state: 'FNLOOM_SYSTEM_STATE',
  /** Which copy of the system this process is (`main` when unset); a fleet's instances each have their own. */
  instance: 'FNLOOM_INSTANCE',
  /** The instance's own data folder, outside the package, kept across upgrades and exported with its data. */
  data: 'FNLOOM_SYSTEM_DATA',
  /** The instance's cache folder: rebuildable, never exported. */
  cache: 'FNLOOM_SYSTEM_CACHE',
  name: 'FNLOOM_SYSTEM_NAME',
  pairingToken: 'FNLOOM_PAIRING_TOKEN',
  supervised: 'FNLOOM_SUPERVISED',
  restartCode: 'FNLOOM_RESTART_CODE',
  /** `true`: the hub reads what this process prints, so its logger marks the lines it prints (`LOG_MARK`). */
  logMark: 'FNLOOM_LOG_MARK',
  /**
   * The hub's folder of store drivers: Postgres' and SQL Server's (`pg`, `tedious`, `tarn`), which it installs when
   * a store is placed in one, and SQLite's (`better-sqlite3`, `sqlite-vec`), the hub's own, linked in before it starts
   * a system that has none: a store loads its driver from it when the system has none of its own.
   */
  storeDrivers: 'FNLOOM_STORE_DRIVERS',
  /**
   * `worker`: this process is a worker replica of the system, an extra copy the hub sends only the fns its contract
   * routes to replicas (`routing: { to: 'replicas' }`). Give each replica its own `FNLOOM_INSTANCE`.
   */
  role: 'FNLOOM_SYSTEM_ROLE',
} as const;

/** The exit code a supervised system exits with to ask the hub for a restart, unless the hub sets another. */
export const RESTART_CODE = 75;

/**
 * The instance's folders a hub that runs it names: data (`ctx.dataDir`, kept across upgrades and exported) and cache
 * (`ctx.cacheDir`, rebuildable, never exported). Unset, they are `data` and `cache` in the state folder
 * (`placeFolders`). One schema for both the SDK's slice and each system's (`systemFields`).
 */
const placeFields = {
  [SYSTEM_ENV.data]: z.string().min(1).optional(),
  [SYSTEM_ENV.cache]: z.string().min(1).optional(),
} as const;

/**
 * An instance's data and cache folders, as absolute paths: the ones the hub named, else `data` and `cache` in its
 * state folder. The SDK gives these to `ctx.dataDir` and `ctx.cacheDir`; a system that needs a folder before it
 * serves (to build its renderers into the cache) asks here, so the two never disagree.
 */
export function placeFolders(state: string, named: { readonly [SYSTEM_ENV.data]?: string | undefined; readonly [SYSTEM_ENV.cache]?: string | undefined }): { dataDir: string; cacheDir: string } {
  return {
    dataDir: resolve(named[SYSTEM_ENV.data] ?? join(state, 'data')),
    cacheDir: resolve(named[SYSTEM_ENV.cache] ?? join(state, 'cache')),
  };
}

export const sdkEnv = env({
  /** How often the link pings the hub; a missed pong reconnects. */
  FNLOOM_LINK_HEARTBEAT: z.number().int().min(1_000).default(15_000),
  /**
   * How long to wait for a pong before reconnecting. Long enough to ride out a hub whose loop is held for a while (a
   * loaded machine, a long garbage collection): dropping every link then made every system reconnect and import its
   * contract again at once, holding the hub longer. A hub that is gone closes the socket, which reconnects at once;
   * this only catches a link that went silent (the network dropped), within a heartbeat and this.
   */
  FNLOOM_LINK_HEARTBEAT_TIMEOUT: z.number().int().min(500).default(30_000),
  /** First reconnect delay; it doubles up to the max. */
  FNLOOM_LINK_BACKOFF: z.number().int().min(10).default(500),
  FNLOOM_LINK_BACKOFF_MAX: z.number().int().min(100).default(30_000),
  /** Largest frame and chunk assumed until the hub's welcome sets its own limits. */
  FNLOOM_LINK_MAX_FRAME: z.number().int().min(1_024).default(1_000_000),
  FNLOOM_LINK_MAX_CHUNK: z.number().int().min(1_024).default(256_000),
  /** How long without a connection before the system logs that the hub is unreachable; `ServeOptions.connectTimeout` overrides it. */
  FNLOOM_CONNECT_TIMEOUT: z.number().int().min(100).default(10_000),
  /** How long to wait before saying hello again when the hub is limiting auto-pair attempts (its window is FNLOOM_AUTO_PAIR_WINDOW). */
  FNLOOM_AUTO_PAIR_RETRY: z.number().int().min(1_000).default(60_000),
  /** How long a call through the MCP face may run. */
  FNLOOM_MCP_TIMEOUT: z.number().int().min(1_000).default(600_000),
  /** The largest request body the MCP face accepts over HTTP, in bytes. */
  FNLOOM_MCP_MAX_BODY: z.number().int().min(1_024).default(1_048_576),
  /** Outcomes kept in the journal, so a run the hub sends again after a reconnect isn't run twice. */
  FNLOOM_JOURNAL_SIZE: z.number().int().min(10).default(2_000),
  /** Tries for a session state update when other writes keep getting in first. */
  FNLOOM_STATE_RETRIES: z.number().int().min(1).default(8),
  /** Config versions kept, so a run keeps the value it started with. */
  FNLOOM_CONFIG_VERSIONS: z.number().int().min(1).default(8),
  /** Largest resource text sent inline; longer text is served by content ref. */
  FNLOOM_INLINE_TEXT: z.number().int().min(1_024).default(256_000),
  /** Tokens (about four characters each) of rows a result block shows the model; the person always sees them all. */
  FNLOOM_RESULT_SAMPLE_TOKENS: z.number().int().min(0).default(1_500),
  /** The most characters of one text cell in a result block's sample; longer text is cut. */
  FNLOOM_RESULT_CELL_CHARS: z.number().int().min(20).default(300),
  /** Bytes of content kept for the hub to fetch by ref. */
  FNLOOM_CONTENT_CACHE: z.number().int().min(1_024).default(64_000_000),
  /** Watch the system's context folder and send each change to the hub as it is saved (for development). */
  FNLOOM_CONTEXT_WATCH: z.boolean().default(false),
  /** How long the context folder must be quiet before a change is read and sent. */
  FNLOOM_CONTEXT_DEBOUNCE: z.number().int().min(10).default(250),
  /** For a system that supervises others (fs's hosted systems): the longest wait between restarts after crashes. */
  FNLOOM_SUPERVISE_BACKOFF_MAX: z.number().int().min(100).default(300_000),
  /** For a system that supervises others: how many characters of a child's output are kept for its exit report. */
  FNLOOM_SUPERVISE_OUTPUT_TAIL: z.number().int().min(256).default(8_192),
  /**
   * How long a call waits for the system's store to be open and migrated, and for its `started` lifecycle to finish,
   * before it is refused.
   */
  FNLOOM_STORE_HOLD: z.number().int().min(0).default(STORE_HOLD),
  /** The folder the hub keeps store drivers in (SQLite's, Postgres', SQL Server's), tried when the system has none. */
  [SYSTEM_ENV.storeDrivers]: z.string().min(1).optional(),
  /** Which copy of the system this process is: `main` unless it is one of a fleet. */
  [SYSTEM_ENV.instance]: InstanceName.default(MAIN_INSTANCE),
  /** `worker`: a worker replica, serving only the fns routed to replicas. */
  [SYSTEM_ENV.role]: z.enum(['worker']).optional(),
  ...placeFields,
  /** Set by the hub when it starts an installed system: restarting means exiting, and the hub starts it again. */
  [SYSTEM_ENV.supervised]: z.boolean().default(false),
  /** The exit code that asks a supervising hub for a restart. */
  [SYSTEM_ENV.restartCode]: z.number().int().min(1).max(255).default(RESTART_CODE),
  /** When a waiting system prints its pairing link as a QR code: on a terminal (`auto`), `always`, or `never` (logged only). */
  FNLOOM_PAIRING_QR: z.enum(PAIRING_QR_MODES).default('auto'),
  FNLOOM_LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  FNLOOM_LOG_JSON: z.boolean().default(false),
  FNLOOM_LOG_MARK: z.boolean().default(false),
  FNLOOM_LOG_OFFLINE: z.number().int().min(0).default(2_000),
});

/** The parsed SDK tunables. */
export type SdkEnv = ReturnType<typeof sdkEnv.parse>;

/**
 * The link fields of a system's env slice, for spreading into it, followed by its state folder in a group of its own
 * (`systemState`): `env({ ...systemFields(), FS_SHELL: … }).add(systemState('fs'))`. The hub defaults to this
 * machine's default port, the instance to `main`.
 */
export function systemFields() {
  return {
    /** The hub: its link URL, or its http(s) address (`http://127.0.0.1:4300`), which becomes `ws://…/link`. */
    [SYSTEM_ENV.hub]: z.string().default('ws://127.0.0.1:4300/link'),
    /** Which copy of the system this process is: `main` unless it is one of a fleet. */
    [SYSTEM_ENV.instance]: InstanceName.default(MAIN_INSTANCE),
    /** A one-time pairing token an admin made, if any. */
    [SYSTEM_ENV.pairingToken]: z.string().optional(),
    ...placeFields,
  } as const;
}

/** The state folder an instance gets when none is named: `.harness/systems/<name>` for `main`, else `/<instance>` in it. */
export function defaultStateFolder(name: string, instance: InstanceName): string {
  return instance === MAIN_INSTANCE ? `.harness/systems/${name}` : `.harness/systems/${name}/${instance}`;
}

/**
 * A system's state folder, where it keeps its key pair, outcome journal and anything else it stores: the one named
 * (the hub's supervisor and `npm run dev` always name one), else `defaultStateFolder`, so two instances started by
 * hand on one machine never share a key pair. A group of its own because it reads the instance (`systemFields`).
 */
export function systemState(name: string) {
  return {
    [SYSTEM_ENV.state]: (e: { readonly [SYSTEM_ENV.instance]: InstanceName }) => z.string().default(defaultStateFolder(name, e[SYSTEM_ENV.instance])),
  } as const;
}
