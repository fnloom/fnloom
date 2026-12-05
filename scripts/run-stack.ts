/**
 * Running the whole stack from the command line, shared by `npm run dev` (from source, watched) and `npm run live`
 * (a pinned build, unwatched): the settings from the environment or `.env`, which processes run, their output
 * prefixed and coloured per process, and Ctrl+C stopping them all.
 */
import { env, mergeEnvs } from '@ayepi/env';
import { loadEnv } from '@ayepi/env/load';
import { HUB_PORT } from '@fnloom/core';
import { HUB_INFO } from '../packages/hub/src/boot/info.ts';
import { z } from 'zod';
import { COMPONENTS, devEnv } from './dev-env.ts';
import { workersEnv } from '../packages/hub/src/workers/env.ts';
import { fsConfig, ROOT, rootNameOf, startStack, type ComponentName, type Stack, type StackOptions } from './stack.ts';

/** What the stack needs of the hub's settings; the admin account is required here, since the script signs in as it. */
const stackEnv = env({
  ...HUB_PORT,
  FNLOOM_DATA: z.string().default('.harness'),
  FNLOOM_ADMIN_EMAIL: z.email(),
  FNLOOM_ADMIN_PASSWORD: z.string().min(8),
});

/** Every setting the scripts read: the stack's and the dev tunables. */
const scriptEnv = mergeEnvs(stackEnv, devEnv, workersEnv);

/** The parsed settings. */
export type StackSettings = ReturnType<typeof scriptEnv.parse>;

/** The stack's settings: the environment over `.env`. */
export function stackSettings(): StackSettings {
  scriptEnv.set({ ...loadEnv({ files: ['.env'] }), ...process.env });
  return scriptEnv.parse();
}

/** The database the stack pairs when asked: a new SQLite file in its data folder, writable, its schema changeable. */
const DEV_DATABASE = {
  label: 'Dev database', connection: { kind: 'sqlite-new', path: 'dev.db' }, data: 'read-write', schema: 'allowed', enrich: { on: false },
  audience: { visibility: 'private', with: [] },
} as const satisfies NonNullable<StackOptions['systems']['databases']>[string];

const COLOURS = { web: 36, hub: 35, worker: 90, fs: 33, embedder: 32, 'web-system': 34, input: 94, widgets: 92, artifacts: 32, images: 95, code: 93, api: 90, calendar: 95, outlook: 94, database: 96, claude: 91, ollama: 97, schedule: 37 } as const satisfies Record<ComponentName, number>;
const isComponent = (name: string): name is ComponentName => COMPONENTS.some((c) => c === name);

/**
 * How this run differs: dev builds the web app and watches the source; live runs a pinned build and watches nothing;
 * start (`harness start`, `scripts/start.ts`) runs the hub from source, unwatched, serving the web build already made.
 */
export interface RunMode {
  /** The name its log lines start with (`dev.ready`, `live.ready`, `start.ready`). */
  readonly name: 'dev' | 'live' | 'start';
  readonly watch: boolean;
  /** The bundled hub and built web app to run (live); absent: the web app is built and the hub runs from source. */
  readonly pinned?: StackOptions['pinned'];
}

/** Start the stack the settings describe, and stop it on Ctrl+C or SIGTERM; resolves with it once it is ready. */
export async function runStack(mode: RunMode, settings: StackSettings = stackSettings()): Promise<Stack> {
  const only = new Set(settings.FNLOOM_DEV_ONLY.split(',').map((s) => s.trim()).filter(isComponent));
  // the web system searches with Tavily; without a key every search would fail, so it isn't started
  if (settings.TAVILY_API_KEY === undefined && only.delete('web-system')) { console.info(`${mode.name}.web-system.skipped`, { reason: 'TAVILY_API_KEY is not set' }); }
  // the calendar connects people through an OAuth client; without one it can't, so it isn't started
  const google = settings.GOOGLE_CLIENT_ID === undefined || settings.GOOGLE_CLIENT_SECRET === undefined ? undefined : { clientId: settings.GOOGLE_CLIENT_ID, clientSecret: settings.GOOGLE_CLIENT_SECRET };
  if (google === undefined && only.delete('calendar')) { console.info(`${mode.name}.calendar.skipped`, { reason: 'GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are not set' }); }
  // the Outlook calendar likewise needs its Microsoft Entra app
  const microsoft = settings.MICROSOFT_CLIENT_ID === undefined || settings.MICROSOFT_CLIENT_SECRET === undefined ? undefined
    : { clientId: settings.MICROSOFT_CLIENT_ID, clientSecret: settings.MICROSOFT_CLIENT_SECRET, ...(settings.MICROSOFT_TENANT === undefined ? {} : { tenant: settings.MICROSOFT_TENANT }) };
  if (microsoft === undefined && only.delete('outlook')) { console.info(`${mode.name}.outlook.skipped`, { reason: 'MICROSOFT_CLIENT_ID and MICROSOFT_CLIENT_SECRET are not set' }); }
  // the ollama system runs an Ollama or talks to one; until one is named it isn't started (never one on this machine by surprise)
  const ollama = settings.FNLOOM_DEV_OLLAMA === undefined ? undefined
    : settings.FNLOOM_DEV_OLLAMA === 'managed' ? { server: { mode: 'managed' as const, autoStart: false } } : { server: { mode: 'url' as const, url: settings.FNLOOM_DEV_OLLAMA } };
  if (ollama === undefined && only.delete('ollama')) { console.info(`${mode.name}.ollama.skipped`, { reason: 'FNLOOM_DEV_OLLAMA is not set' }); }

  // listening from the start, so a stop asked for while the stack starts isn't lost
  const parent = watchParent();
  const stack = await startStack({
    port: settings.FNLOOM_PORT,
    data: settings.FNLOOM_DATA,
    admin: { email: settings.FNLOOM_ADMIN_EMAIL, password: settings.FNLOOM_ADMIN_PASSWORD },
    build: mode.pinned === undefined,
    watch: mode.watch,
    ...(mode.pinned === undefined ? {} : { pinned: mode.pinned }),
    only,
    timeout: settings.FNLOOM_DEV_START_TIMEOUT,
    // fnloom start runs the hub so an update can replace it in place
    ...(mode.name === 'start' ? { updates: { version: HUB_INFO.version } } : {}),
    restart: { delay: settings.FNLOOM_DEV_RESTART_DELAY, every: settings.FNLOOM_DEV_CHECK_EVERY, misses: settings.FNLOOM_DEV_CHECK_MISSES },
    // the hub's local pool: on by default (2 workers, 1 on a machine with 4 cores or fewer); FNLOOM_WORKERS=off runs none
    workers: { count: settings.FNLOOM_WORKERS === 'off' ? 0 : settings.FNLOOM_WORKERS_LOCAL, memoryMb: settings.FNLOOM_WORKER_MEMORY, recycle: settings.FNLOOM_WORKER_RECYCLE },
    systems: {
      // a folder given (`fnloom start` always gives one) names its root; this repository's stays `harness`
      // indexing a person's folder is opt-in (FNLOOM_DEV_INDEX); this repository in development is indexed whole
      fs: settings.FNLOOM_DEV_ROOT === undefined ? fsConfig(ROOT, undefined, settings.FNLOOM_DEV_INDEX ?? 'all') : fsConfig(settings.FNLOOM_DEV_ROOT, rootNameOf(settings.FNLOOM_DEV_ROOT), settings.FNLOOM_DEV_INDEX ?? 'none'), embedder: { url: settings.FNLOOM_EMBEDDER_URL },
      ...(google === undefined ? {} : { calendar: { ...google, hubUrl: `http://127.0.0.1:${settings.FNLOOM_PORT}` } }),
      ...(microsoft === undefined ? {} : { outlook: { ...microsoft, hubUrl: `http://127.0.0.1:${settings.FNLOOM_PORT}` } }),
      ...(ollama === undefined ? {} : { ollama }),
      ...(only.has('database') ? { databases: { main: DEV_DATABASE } } : {}),
    },
    output: (component, line, stream) => {
      (stream === 'err' ? process.stderr : process.stdout).write(`\u001b[${COLOURS[component]}m${component.padEnd(9)}\u001b[0m ${line}\n`);
    },
  });
  console.info(`${mode.name}.ready`, { local: stack.url, network: stack.lanUrls, data: settings.FNLOOM_DATA, admin: settings.FNLOOM_ADMIN_EMAIL });

  let stopping = false;
  const stop = (): void => {
    if (stopping) { return; }
    stopping = true;
    stack.stop().finally(() => { process.exit(0); }).catch(() => undefined);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  parent.whenAsked(stop);
  return stack;
}

/** What the desktop app sends to stop the stack. */
const StopMessage = z.object({ type: z.literal('fnloom.stop') });

/**
 * Started with an IPC channel (the desktop app, `packages/desktop`): the parent stops the stack with a `fnloom.stop`
 * message (Windows has no signal to send), and when the parent goes away the channel closes and the stack stops too,
 * so it is never left running without the app. A stop asked for while the stack starts happens once it is up.
 */
function watchParent(): { whenAsked(stop: () => void): void } {
  let asked = false;
  let stopper: (() => void) | undefined;
  const ask = (): void => { asked = true; stopper?.(); };
  if (process.send !== undefined) {
    process.on('message', (message: unknown) => { if (StopMessage.safeParse(message).success) { ask(); } });
    process.on('disconnect', ask);
  }
  return {
    // asked while the stack was starting: it stops as soon as it is up
    whenAsked: (stop) => { stopper = stop; if (asked) { stop(); } },
  };
}
