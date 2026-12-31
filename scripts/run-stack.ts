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
import { devLinkLines, makeDevLinks } from './dev-links.ts';
import { workersEnv } from '../packages/hub/src/workers/env.ts';
import { fsConfig, ROOT, rootNameOf, startStack, type ComponentName, type Stack, type StackOptions } from './stack.ts';
import type { OllamaConfigInput } from '../systems/ollama/shared/index.ts';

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

/**
 * FNLOOM_DEV_LOGIN_LINKS for the hub a stack starts: on (`true`) for dev and live, unless the environment or `.env` sets
 * it; never set by `fnloom start` (a person's own hub).
 */
export function devLoginLinks(mode: RunMode['name'], values: Readonly<Record<string, unknown>> = { ...loadEnv({ files: ['.env'] }), ...process.env }): string | undefined {
  if (mode === 'start') return undefined;
  const given = values['FNLOOM_DEV_LOGIN_LINKS'];
  return typeof given === 'string' && given !== '' ? given : typeof given === 'boolean' ? String(given) : 'true';
}

/** The database the stack pairs when asked: a new SQLite file in its data folder, writable, its schema changeable. */
const DEV_DATABASE = {
  label: 'Dev database', connection: { kind: 'sqlite-new', path: 'dev.db' }, data: 'read-write', schema: 'allowed', enrich: { on: false },
  audience: { visibility: 'private', with: [] },
} as const satisfies NonNullable<StackOptions['systems']['databases']>[string];

const COLOURS = { web: 36, hub: 35, worker: 90, fs: 33, 'web-system': 34, input: 94, widgets: 92, artifacts: 32, images: 95, code: 93, api: 90, calendar: 95, outlook: 94, database: 96, claude: 91, ollama: 97, schedule: 37, tasks: 92, hooks: 33 } as const satisfies Record<ComponentName, number>;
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
  // the calendars always run: the hub signs people in through fnloom Connect, or through an OAuth client of its own
  // when one is given here (GOOGLE_CLIENT_ID / MICROSOFT_CLIENT_ID become the hub's own app for that provider)
  const google = settings.GOOGLE_CLIENT_ID === undefined || settings.GOOGLE_CLIENT_SECRET === undefined ? undefined : { clientId: settings.GOOGLE_CLIENT_ID, clientSecret: settings.GOOGLE_CLIENT_SECRET };
  const microsoft = settings.MICROSOFT_CLIENT_ID === undefined || settings.MICROSOFT_CLIENT_SECRET === undefined ? undefined
    : { clientId: settings.MICROSOFT_CLIENT_ID, clientSecret: settings.MICROSOFT_CLIENT_SECRET, ...(settings.MICROSOFT_TENANT === undefined ? {} : { tenant: settings.MICROSOFT_TENANT }) };
  const ownApps = ownAppsEnv(google, microsoft);
  // dev sign-in links (`npm run dev:link`) are on for dev and live stacks, never for `fnloom start`; an explicit
  // FNLOOM_DEV_LOGIN_LINKS in the environment or `.env` wins
  const devLinks = devLoginLinks(mode.name);
  if (devLinks !== undefined) ownApps['FNLOOM_DEV_LOGIN_LINKS'] = devLinks;
  // the ollama system runs an Ollama or talks to one; until one is named it isn't started (never one on this machine by surprise)
  const ollama = devOllamaConfig(settings.FNLOOM_DEV_OLLAMA);
  if (ollama === undefined && only.delete('ollama')) { console.info(`${mode.name}.ollama.skipped`, { reason: 'FNLOOM_DEV_OLLAMA is not set' }); }
  // search by meaning comes from the ollama system's EmbeddingGemma (the hub's default embedder): say whether it is there
  if (mode.name !== 'start' && only.has('hub')) {
    const [event, details] = await localSearchLine(mode.name, ollama === undefined || !only.has('ollama') ? undefined : settings.FNLOOM_DEV_OLLAMA);
    (event.endsWith('.ready') ? console.info : console.warn)(event, details);
  }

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
    hubEnv: ownApps,
    timeout: settings.FNLOOM_DEV_START_TIMEOUT,
    // fnloom start runs the hub so an update can replace it in place
    ...(mode.name === 'start' ? { updates: { version: HUB_INFO.version } } : {}),
    // a process starting is given the start timeout to answer first, so a slow start isn't killed mid-boot
    restart: { delay: settings.FNLOOM_DEV_RESTART_DELAY, every: settings.FNLOOM_DEV_CHECK_EVERY, misses: settings.FNLOOM_DEV_CHECK_MISSES, patience: settings.FNLOOM_DEV_START_TIMEOUT },
    // the hub's local pool: on by default (2 workers, 1 on a machine with 4 cores or fewer); FNLOOM_WORKERS=off runs none
    workers: { count: settings.FNLOOM_WORKERS === 'off' ? 0 : settings.FNLOOM_WORKERS_LOCAL, memoryMb: settings.FNLOOM_WORKER_MEMORY, recycle: settings.FNLOOM_WORKER_RECYCLE, sandbox: settings.FNLOOM_WORKER_SANDBOX === 'on' },
    // worker replicas of premade systems (FNLOOM_SYSTEM_REPLICAS, `web=2`)
    replicas: Object.fromEntries(settings.FNLOOM_SYSTEM_REPLICAS.split(',').filter((pair) => pair !== '').map((pair) => { const [name = '', count = '0'] = pair.split('='); return [name, Number(count)]; })),
    systems: {
      // a folder given (`fnloom start` always gives one) names its root; this repository's stays `harness`
      // indexing a person's folder is opt-in (FNLOOM_DEV_INDEX); this repository in development is indexed whole
      fs: settings.FNLOOM_DEV_ROOT === undefined ? fsConfig(ROOT, undefined, settings.FNLOOM_DEV_INDEX ?? 'all') : fsConfig(settings.FNLOOM_DEV_ROOT, rootNameOf(settings.FNLOOM_DEV_ROOT), settings.FNLOOM_DEV_INDEX ?? 'none'),
      // their own config keeps the client only for calendars connected before the hub signed people in itself
      calendar: google ?? {},
      outlook: microsoft ?? {},
      ...(ollama === undefined ? {} : { ollama }),
      ...(only.has('database') ? { databases: { main: DEV_DATABASE } } : {}),
    },
    output: (component, line, stream) => {
      (stream === 'err' ? process.stderr : process.stdout).write(`\u001b[${COLOURS[component]}m${component.padEnd(9)}\u001b[0m ${line}\n`);
    },
  });
  console.info(`${mode.name}.ready`, { local: stack.url, network: stack.lanUrls, data: settings.FNLOOM_DATA, admin: settings.FNLOOM_ADMIN_EMAIL });
  if (only.has('hub') && devLinks !== undefined && !/^(false|0|no|off)$/i.test(devLinks)) {
    try {
      const links = makeDevLinks({ data: settings.FNLOOM_DATA, port: settings.FNLOOM_PORT, email: settings.FNLOOM_ADMIN_EMAIL });
      for (const line of devLinkLines(links)) console.info(line);
    } catch (error) {
      console.warn(`${mode.name}.dev-link.failed`, { error: error instanceof Error ? error.message : String(error) });
    }
  }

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

/**
 * The ollama system's config for a stack, from FNLOOM_DEV_OLLAMA: undefined (not run) without it; else its Ollama (an
 * address, or `managed`: its own, installed once an admin approves, not started on its own) offering EmbeddingGemma,
 * which the hub searches by meaning with by default (`FNLOOM_EMBEDDER_DOCUMENT`), once that model is on that Ollama.
 * It is given when the stack first pairs the instance; an instance paired before keeps its own.
 */
export function devOllamaConfig(setting: string | undefined): OllamaConfigInput | undefined {
  if (setting === undefined) { return undefined; }
  const offered = [{ model: LOCAL_SEARCH_MODEL }];
  return setting === 'managed' ? { server: { mode: 'managed', autoStart: false }, offered } : { server: { mode: 'url', url: setting }, offered };
}

/**
 * The model the ollama system's setup of local search pulls (its `LOCAL_SEARCH_MODEL`; named here so the stack loads no
 * system's code before it runs it).
 */
export const LOCAL_SEARCH_MODEL = 'embeddinggemma';

/** The step that makes search find things by meaning on a dev stack, for its log. */
const LOCAL_SEARCH_STEP = 'Admin > Models > Roles > Search meaning > Set up local search (it installs Ollama and pulls embeddinggemma, each step approved there)';

/**
 * The log line saying whether a dev stack searches by meaning: ready when the Ollama FNLOOM_DEV_OLLAMA names (an
 * address) already has embeddinggemma; otherwise the one step that makes it so. `tags` reads an Ollama's models (tests
 * pass a fake).
 */
export async function localSearchLine(mode: RunMode['name'], ollama: string | undefined, tags: (url: string) => Promise<readonly string[]> = ollamaTags): Promise<[string, Record<string, string>]> {
  if (ollama === undefined) {
    return [`${mode}.search.words`, { reason: 'no embedder: search is by words alone', fix: `set FNLOOM_DEV_OLLAMA (an Ollama address, or managed), then ${LOCAL_SEARCH_STEP}` }];
  }
  if (ollama === 'managed') { return [`${mode}.search.setup`, { reason: 'the ollama system runs its own Ollama once an admin approves', fix: LOCAL_SEARCH_STEP }]; }
  const models = await tags(ollama).catch(() => undefined);
  if (models === undefined) { return [`${mode}.search.words`, { reason: `no Ollama answers at ${ollama}: search is by words alone until one does`, fix: `start Ollama there, then ollama pull ${LOCAL_SEARCH_MODEL}` }]; }
  const found = models.find((name) => name === LOCAL_SEARCH_MODEL || name.startsWith(`${LOCAL_SEARCH_MODEL}:`));
  if (found !== undefined) { return [`${mode}.search.ready`, { embedder: `ollama/${found}`, at: ollama }]; }
  return [`${mode}.search.words`, { reason: `the Ollama at ${ollama} doesn't have ${LOCAL_SEARCH_MODEL}: search is by words alone until it does`, fix: `ollama pull ${LOCAL_SEARCH_MODEL}, or ${LOCAL_SEARCH_STEP}` }];
}

/** The models an Ollama has (`GET /api/tags`). */
async function ollamaTags(url: string): Promise<string[]> {
  const response = await fetch(new URL('/api/tags', url), { signal: AbortSignal.timeout(3_000) });
  if (!response.ok) { throw new Error(`${response.status}`); }
  return OllamaTags.parse(await response.json()).models.map((m) => m.name);
}

const OllamaTags = z.object({ models: z.array(z.object({ name: z.string() })) });

/** What the desktop app sends to stop the stack. */
const StopMessage = z.object({ type: z.literal('fnloom.stop') });

/**
 * Started with an IPC channel (the desktop app, `packages/desktop`): the parent stops the stack with a `fnloom.stop`
 * message (Windows has no signal to send), and when the parent goes away the channel closes and the stack stops too,
 * so it is never left running without the app. A stop asked for while the stack starts happens once it is up.
 */
/**
 * The hub's own OAuth apps from `GOOGLE_CLIENT_ID` / `MICROSOFT_CLIENT_ID` (and their secrets, `MICROSOFT_TENANT`): a
 * developer who sets them signs in through their own client, as before the hub signed people in itself; without them
 * the hub signs in through fnloom Connect. A hub's own `FNLOOM_OAUTH_*` settings, when set, win.
 */
export function ownAppsEnv(google: { clientId: string; clientSecret: string } | undefined, microsoft: { clientId: string; clientSecret: string; tenant?: string } | undefined): Record<string, string> {
  const env = process.env;
  const out: Record<string, string> = {};
  if (google !== undefined && env['FNLOOM_OAUTH_GOOGLE_CLIENT_ID'] === undefined) { out['FNLOOM_OAUTH_GOOGLE_CLIENT_ID'] = google.clientId; out['FNLOOM_OAUTH_GOOGLE_CLIENT_SECRET'] = google.clientSecret; }
  if (microsoft !== undefined && env['FNLOOM_OAUTH_MICROSOFT_CLIENT_ID'] === undefined) {
    out['FNLOOM_OAUTH_MICROSOFT_CLIENT_ID'] = microsoft.clientId;
    out['FNLOOM_OAUTH_MICROSOFT_CLIENT_SECRET'] = microsoft.clientSecret;
    if (microsoft.tenant !== undefined) { out['FNLOOM_OAUTH_MICROSOFT_TENANT'] = microsoft.tenant; }
  }
  return out;
}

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
