/**
 * Every hub tunable, as `@ayepi/env` slices with defaults in the schema. Feature code reads these slices, never
 * `process.env`. Durations are milliseconds. Each module owns its slice; the boot module parses them all at start
 * so a bad value fails start-up with one aggregated error.
 */
import { env, mergeEnvs } from '@ayepi/env';
import { HUB_PORT, HubRunsOn, PRIORITIES } from '@fnloom/core';
import { z } from 'zod';
import { chatEnv } from '../chat/env.ts';
import { connectionsEnv } from '../connections/env.ts';
import { executionEnv } from '../execution/env.ts';
import { fnsEnv } from '../fns/env.ts';
import { indexEnv } from '../index/env.ts';
import { contextorEnv } from '../contextor/env.ts';
import { dataEnv } from '../data/env.ts';
import { vaultEnv } from '../vault/env.ts';
import { tablesEnv } from '../tables/env.ts';
import { packagingEnv, reviewEnv } from '../link/env.ts';
import { mcpEnv } from '../mcp/env.ts';
import { queryEnv } from '../query/env.ts';
import { resourcesEnv } from '../resources/env.ts';
import { storeEnv } from '../store/env.ts';
import { updatesEnv } from '../updates/env.ts';
import { workersEnv } from '../workers/env.ts';

/** Where the hub listens and keeps its data. */
export const hubEnv = env({
  ...HUB_PORT,
  FNLOOM_HOST: z.string().default('0.0.0.0').describe('The address the hub binds to.'),
  FNLOOM_NAME: z.string().optional().describe('The name people see for this hub (the brand, sign-in page, tab title, install name, notifications). An admin\'s setting in the app wins; unset: "fnloom".'),
  FNLOOM_DATA: z.string().default('.harness').describe('The data folder: database, files, installed systems, logs.'),
  FNLOOM_TIME_ZONE: z.string().default('').describe('The hub\'s default time zone (IANA, `America/Chicago`): for a person whose browser hasn\'t reported theirs yet, and for work with no person behind it (a system\'s own runs). An admin\'s zone in Settings › Hub wins over this one, and a person\'s own zone (their browser\'s, or the one they set in Settings) always wins for their work. Empty: the machine\'s zone (UTC on most servers).'),
  FNLOOM_RUNS_ON: HubRunsOn.default('computer').describe('Where this hub runs: `computer` (someone\'s own computer: a desktop or `fnloom start` hub) or `server`. On a server, the marketplace doesn\'t install systems that work with the computer they run on (`runsOn: "machine"` in their system.json, such as fs and claude): people run those on their own computer with `fnloom system run <name> --hub <this hub\'s URL>`.'),
}).add({
  FNLOOM_URL: (e) => z.string().default(`http://localhost:${e.FNLOOM_PORT}`).describe('The public URL, for pairing links and push. Defaults to this machine on `FNLOOM_PORT`.'),
  FNLOOM_DB_FILE: (e) => z.string().default(`${e.FNLOOM_DATA}/hub.sqlite`).describe('The SQLite database file.'),
  FNLOOM_FILES_DIR: (e) => z.string().default(`${e.FNLOOM_DATA}/files`).describe('Where uploaded and stored files are kept.'),
  FNLOOM_SYSTEMS_DIR: (e) => z.string().default(`${e.FNLOOM_DATA}/systems`).describe('Where installed systems are unpacked.'),
  FNLOOM_STORES_DIR: (e) => z.string().default(`${e.FNLOOM_DATA}/stores`).describe('Where the hub keeps the stores of systems placed on the hub: one SQLite file per instance, `<system>/<instance>.db`.'),
  FNLOOM_STORE_DRIVERS_DIR: (e) => z.string().default(`${e.FNLOOM_DATA}/store-drivers`).describe('Where the hub installs the Postgres and SQL Server drivers (pg; tedious and tarn) when a system\'s store is placed in one of those databases. The base install leaves them out; systems the hub starts load them from here.'),
  FNLOOM_LOG_DIR: (e) => z.string().default(`${e.FNLOOM_DATA}/logs`).describe('Where daily log files are written.'),
  FNLOOM_KEYS_FILE: (e) => z.string().default(`${e.FNLOOM_DATA}/keys.json`).describe('The secrets the hub makes for itself when they aren\'t given (JWT, encryption, files, VAPID keys).'),
});

/** The HTTP front: the built web app, uploads, docs, sockets and load shedding. */
export const httpEnv = env({
  FNLOOM_WEB_DIST: z.string().default('').describe('The built web app the hub serves (`npm run build`). Empty: `packages/web/dist` beside the hub package.'),
  FNLOOM_DOCS: z.boolean().default(false).describe('Serve the API docs (`/docs/swagger`, `/docs/redoc`, `/docs/asyncapi`).'),
  FNLOOM_HTTPS: z.boolean().default(true).describe('Answer https (and wss) on the hub\'s port as well as http, so the app installs and notifications work on other devices. Until an admin switches it in Settings › Hub. The certificate is the hub\'s own (its authority, in `<FNLOOM_DATA>/tls`), unless FNLOOM_TLS_CERT and FNLOOM_TLS_KEY are set.'),
  FNLOOM_TLS_CERT: z.string().optional().describe('A certificate file (PEM, with its chain) to serve https with instead of the hub\'s own: from `tailscale cert`, mkcert or a real authority. Needs FNLOOM_TLS_KEY. Read again when it changes.'),
  FNLOOM_TLS_KEY: z.string().optional().describe('The private key file (PEM) of FNLOOM_TLS_CERT.'),
  FNLOOM_MAX_UPLOAD: z.number().int().min(1).default(100 * 1024 * 1024).describe('The largest upload, in bytes (a multipart /api request too).'),
  FNLOOM_MAX_BODY: z.number().int().min(16_384).default(4_194_304).describe('The largest JSON body an /api request may carry, in bytes; a bigger one is refused (413 TOO_LARGE) before it is read in full.'),
  FNLOOM_PRESIGN_TTL: z.number().int().min(1_000).default(600_000).describe('How long a presigned upload or download URL stays valid.'),
  FNLOOM_WS_HEARTBEAT: z.number().int().min(1_000).default(30_000).describe('The WebSocket ping interval; a connection that misses a pong is dropped.'),
  FNLOOM_WS_MAX_MESSAGE: z.number().int().min(16_384).default(4_194_304).describe('The largest message a browser socket may send, in bytes; a bigger one closes the socket.'),
  FNLOOM_WS_TOKEN_MARGIN: z.number().int().min(0).default(10_000).describe('A browser socket is closed this long before its access token expires, so it reconnects with a fresh one.'),
  FNLOOM_SHED_THRESHOLD: z.number().int().min(1).default(200).describe('Event-loop delay (running average) that counts as overloaded.'),
  FNLOOM_SHED_SUSTAINED: z.number().int().min(0).default(1_000).describe('How long the loop must stay overloaded before requests are refused.'),
  FNLOOM_SHED_RECOVER: z.number().int().min(0).default(2_000).describe('How long it must stay healthy before requests are accepted again.'),
  FNLOOM_SHUTDOWN_TIMEOUT: z.number().int().min(1_000).default(30_000).describe('How long the hub waits for everything to stop on shutdown.'),
});

/** Sign-in and secrets. Secrets are generated and stored in the data folder when not given. */
export const authEnv = env({
  FNLOOM_JWT_SECRET: z.string().min(32).optional().describe('Signs access and refresh tokens (at least 32 characters). Made and stored when not given.'),
  FNLOOM_SECRET_KEY: z.string().min(32).optional().describe('Encrypts stored secrets such as provider keys and vault values (at least 32 characters). Made and stored when not given.'),
  FNLOOM_SECRET_KEY_PREVIOUS: z.string().optional().describe('Earlier FNLOOM_SECRET_KEY values, comma-separated, after changing it: values sealed with them still open, and the hub re-seals every one with the new key when it starts.'),
  FNLOOM_ADMIN_EMAIL: z.email().optional().describe('The single admin account\'s email. Made on the first start.'),
  FNLOOM_ADMIN_PASSWORD: z.string().min(8).optional().describe('The single admin account\'s password (at least 8 characters).'),
  FNLOOM_ACCESS_TTL: z.number().int().min(60_000).default(900_000).describe('How long an access token lasts.'),
  FNLOOM_REFRESH_TTL: z.number().int().min(3_600_000).default(30 * 86_400_000).describe('How long a refresh token lasts.'),
  FNLOOM_PASSWORD_COST: z.number().int().min(10).max(20).default(15).describe('scrypt\'s cost as a power of two (15: 32 768 rounds).'),
  FNLOOM_FILES_SECRET: z.string().min(32).optional().describe('Signs presigned file URLs.'),
  FNLOOM_DEV_LOGIN_LINKS: z.boolean().optional().describe('Development only (off unless set to true): take dev sign-in links (`npm run dev:link`), which sign a person in without their password. `npm run dev` and `npm run live` turn it on. A release build, `FNLOOM_RUNS_ON=server` or `NODE_ENV=production` keep it off whatever this says (the log says so).'),
  NODE_ENV: z.string().optional().describe('Node\'s own mode. `production` keeps dev sign-in links off (FNLOOM_DEV_LOGIN_LINKS).'),
});

/** Queues and timing. */
export const queueEnv = env({
  FNLOOM_LLM_CONCURRENCY: z.number().int().min(1).default(4).describe('How many LLM calls run at once.'),
  FNLOOM_RUN_CONCURRENCY: z.number().int().min(1).default(8).describe('Per system.'),
  FNLOOM_TOOL_TIMEOUT: z.number().int().min(1_000).default(30_000).describe('A tool running longer than this stops blocking the agent, if a user is active in the session.'),
  FNLOOM_ACTIVE_WINDOW: z.number().int().min(1_000).default(120_000).describe('How recently a user must have been active to count as present.'),
  FNLOOM_DEFAULT_PRIORITY: z.enum(PRIORITIES).default('interactive').describe('The priority of work no rule gives one.'),
  FNLOOM_TURN_COST: z.number().min(0).default(0.5).describe('The most one turn may spend, in dollars, unless a budget says otherwise.'),
  FNLOOM_TURN_TIME: z.number().int().min(1_000).default(600_000).describe('The longest one turn may run, unless a budget says otherwise.'),
  FNLOOM_BUDGET_MARGIN: z.number().min(1).default(1.25).describe('Reserve this much more than the estimate before an LLM call.'),
});

/** The system link. */
export const linkEnv = env({
  FNLOOM_MAX_FRAME: z.number().int().min(16_384).default(4_194_304).describe('The largest frame a system link accepts, in bytes; a bigger one closes the link.'),
  FNLOOM_MAX_CHUNK: z.number().int().min(16_384).default(131_072).describe('The largest chunk a stream is cut into on a system link, in bytes.'),
  FNLOOM_HEARTBEAT: z.number().int().min(1_000).default(15_000).describe('How often a system link is pinged; a link that misses a pong is dropped.'),
  FNLOOM_PAIRING_TIMEOUT: z.number().int().min(10_000).default(600_000).describe('How long a pairing request waits for an admin.'),
  FNLOOM_PAIRING_LIMIT: z.number().int().min(1).default(10).describe('Most pairing requests (with a code or auto pair) from one address in FNLOOM_PAIRING_WINDOW.'),
  FNLOOM_PAIRING_LIMIT_TOTAL: z.number().int().min(1).default(60).describe('Most pairing requests from every address together in FNLOOM_PAIRING_WINDOW.'),
  FNLOOM_PAIRING_WINDOW: z.number().int().min(1_000).default(600_000).describe('The window pairing requests are counted in, in milliseconds.'),
  FNLOOM_LINK_HELLO_TIMEOUT: z.number().int().min(1_000).default(15_000).describe('How long a new system link may take to say hello before it is closed.'),
  FNLOOM_LINK_UNLINKED_PER_ADDRESS: z.number().int().min(1).default(32).describe('Most system links from one address that have not finished the handshake (waiting to pair counts) at once.'),
  FNLOOM_LINK_UNLINKED_MAX: z.number().int().min(1).default(128).describe('Most system links from every address that have not finished the handshake at once.'),
  FNLOOM_LINK_MAX_UPLOADS: z.number().int().min(1).default(16).describe('Most uploads one system may have in progress at once.'),
  FNLOOM_PAIRING_GRANT_TTL: z.number().int().min(5_000).default(60_000).describe('How long a pairing token granted to an approved install run stays good.'),
  FNLOOM_STOP_TIMEOUT: z.number().int().min(100).default(10_000).describe('How long an installed system has to stop before it is killed.'),
  FNLOOM_RESTART_BACKOFF: z.number().int().min(100).default(2_000).describe('The first delay before an installed system that exited is started again.'),
  FNLOOM_RESTARTS_PER_HOUR: z.number().int().min(1).default(10).describe('Most restarts of one installed system in an hour before it is left stopped.'),
  FNLOOM_RESTART_BACKOFF_MAX: z.number().int().min(100).default(300_000).describe('The longest wait before an installed system that keeps crashing is started again.'),
  FNLOOM_PROCESS_OUTPUT_TAIL: z.number().int().min(256).default(8_192).describe('How many characters of what an installed system printed are kept for the admin page when it exits.'),
});

/** Models, embeddings and the index. */
export const modelEnv = env({
  OPENAI_API_KEY: z.string().optional().describe('An OpenAI key; configures the openai provider on first start.'),
  ANTHROPIC_API_KEY: z.string().optional().describe('An Anthropic key; configures the anthropic provider (Claude) on first start.'),
  GEMINI_API_KEY: z.string().optional().describe('A Gemini API key (from Google AI Studio); configures the google provider on first start. GOOGLE_API_KEY works too.'),
  GOOGLE_API_KEY: z.string().optional().describe('Another name for GEMINI_API_KEY, used when that is not set.'),
  OPENROUTER_API_KEY: z.string().optional().describe('An OpenRouter key; configures the openrouter provider on first start.'),
  FNLOOM_TRANSCRIBE_MODEL: z.string().default('').describe('The model audio resources and recordings are transcribed with until an admin picks one under Models > Roles: a model with hearing from a configured provider (for example gpt-transcribe on OpenAI). Empty leaves transcription off.'),
  FNLOOM_DICTATION_MODEL: z.string().default('').describe('The model the composer\'s dictation (the mic) uses until an admin picks one under Models > Roles > Dictation: a model with hearing from a configured provider; one that hears live audio (for example gpt-live-transcribe on OpenAI) shows the text while the person speaks. Empty: the browser\'s own speech recognition, with no model call (no mic in a browser without one, such as Firefox).'),
  FNLOOM_DEFAULT_MODEL: z.string().default('openrouter/auto').describe('The model the chat agent uses until an admin picks one.'),
  FNLOOM_PLAN_MODEL: z.string().default('').describe('The model hub/plan plans with until an admin picks one under Models > Roles (for example anthropic/claude-haiku-5.5 on OpenRouter). Empty: plans stay off until a plan model is picked.'),
  FNLOOM_DECIDE_MODEL: z.string().default('').describe('The decision model (typed yes/no and choice answers) until an admin picks one under Models > Roles, for example typesafe/jev-1.14 on OpenRouter. Empty: decisions stay off until one is picked.'),
  FNLOOM_METADATA_MODEL: z.string().default('').describe('The model that writes context metadata (each item as the question it answers, when it applies) until an admin picks one under Models > Roles; it must be able to chat. Empty: it uses the decision model when that model can chat, else the chat model, and stays off while no decision model is set.'),
  FNLOOM_EMBEDDER_DOCUMENT: z.string().default('ollama/embeddinggemma:latest').describe('The embedder that embeds indexed text (documents) until an admin picks one under Models > Roles > Search meaning: a system\'s embedding model, named <system>/<model>, or a configured provider\'s, named <provider>/<model>. The default is EmbeddingGemma on the ollama system, which Search meaning > Set up local search installs; until it is there search is by words alone.'),
  FNLOOM_EMBEDDER_QUERY: z.string().default('ollama/embeddinggemma:latest').describe('The embedder that embeds search text (queries) until an admin picks one, in the same vector space as the document embedder.'),
  FNLOOM_EMBED_BATCH: z.number().int().min(1).default(32).describe('Most texts in one embed batch.'),
  FNLOOM_SUGGESTIONS: z.number().int().min(0).default(6).describe('How many fns and context the composer suggests.'),
  FNLOOM_IMAGE_MAX_INPUT: z.number().int().min(1_024).default(20 * 1024 * 1024).describe('The largest picture, in bytes, the hub sends to an image model (a picture to edit, its mask, a reference); a bigger one is refused with why, so it can be made smaller first.'),
  FNLOOM_MODELS_SYNC: z.enum(['on', 'off']).default('on').describe('Pull the newest model list (prices, limits, new and deprecated models) from fnloom.com once a day, at a time between 4 and 7am Eastern, and on start when the last pull was over a day ago. Admins can turn it off under Models; off here turns it off for good.'),
  FNLOOM_MODELS_URL: z.url().default('https://fnloom.com/api/models/v1').describe('Where the daily model list is pulled from. It must be the signed list fnloom.com serves (or a copy of it): the hub checks its signature.'),
  FNLOOM_DECIDE_PARALLEL: z.number().int().min(1).default(2).describe('How many calls one decision split over several calls (a crawl level, judging a search) makes at once; each still waits its turn on the LLM queue (FNLOOM_LLM_CONCURRENCY). 1 asks them one after another.'),
});

/** Logging. */
export const logEnv = env({
  FNLOOM_LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info').describe('The lowest level that is logged.'),
  FNLOOM_LOG_JSON: z.boolean().default(false).describe('Log JSON lines instead of readable text.'),
  FNLOOM_LOG_FILES: z.boolean().default(true).describe('Also write logs to daily files in the log folder, and each system\'s output to files in its systems folder. Off: a system\'s output is only in memory, and gone when the hub restarts.'),
  FNLOOM_LOG_KEEP: z.number().int().min(1).default(7).describe('How many daily log files to keep, and how many days of each system\'s output.'),
  FNLOOM_SYSTEM_LOG_MAX: z.number().int().min(4 * 1024 * 1024).default(100 * 1024 * 1024).describe('The most bytes of output kept for one system; its oldest go first.'),
});

/** Web push (VAPID). Keys are generated and stored when not given. */
export const pushEnv = env({
  FNLOOM_VAPID_PUBLIC: z.string().optional().describe('The web push public key. Made and stored when not given.'),
  FNLOOM_VAPID_PRIVATE: z.string().optional().describe('The web push private key. Made and stored when not given.'),
  FNLOOM_VAPID_SUBJECT: z.string().default('mailto:admin@localhost').describe('The contact web push services are given.'),
});

/** Extensions and the seams they choose between (`extensions/`, `docs/extending.md`). */
export const extensionsEnv = env({
  FNLOOM_EXTENSIONS: z.string().default('').describe("Extensions to load at start, comma-separated: package names resolved from the hub's node_modules, or absolute paths to a module. Empty: none."),
  FNLOOM_STORE: z.string().regex(/^[a-z][a-z0-9-]*$/).default('sqlite').describe("The store driver the hub's database runs on: `sqlite`, or one an extension adds (it needs its `store.<name>` capability on)."),
  FNLOOM_QUEUE: z.string().regex(/^[a-z][a-z0-9-]*$/).default('store').describe("Where the hub's run and model-call queues keep their jobs: `store` (the hub's own database), or a backend an extension adds (it needs its `queue.<name>` capability on)."),
  FNLOOM_MARKETPLACE_URL: z.url().default('https://fnloom.com/api/marketplace/hub/v1').describe('The public marketplace the Browse systems page searches (its hub feed: `/systems`, `/systems/<name>`, `/updates`).'),
  FNLOOM_MARKETPLACE_KEYS: z.string().default('').describe('More keys to trust for packages from the public marketplace, comma-separated Ed25519 public keys (32 bytes, base64url): a mirror, or a test marketplace. A package installs only when one of these, or fnloom.com\'s own, signed it.'),
  FNLOOM_LICENSE_SERVICE: z.url().default('https://fnloom.com/api/pro').describe('Where a license entered in Settings › License gets its extension (`/releases`, `/download`, asked with the license) and its issuer\'s list of licenses taken back (`/revoked`, which sends nothing).'),
  FNLOOM_LICENSE_KEYS: z.string().default('').describe('More license issuers to trust, comma-separated Ed25519 public keys (32 bytes, base64url): for licenses entered in Settings › License, the packages installed for them (code the hub runs) and the lists of licenses taken back. Add only an issuer you trust as fully as fnloom.com.'),
  FNLOOM_LICENSE_REVOCATIONS: z.boolean().default(true).describe('Check, at most once a day while online, the issuer\'s list of licenses it took back (refunded or revoked); a license on it turns nothing on. Unreachable: the last list stands. False: never check.'),
});

/** Every slice by name, so each module takes its own and an admin page can list them. Module slices live beside their module. */
export const HUB_ENV = { extensionsEnv, hubEnv, httpEnv, authEnv, queueEnv, linkEnv, modelEnv, logEnv, pushEnv, storeEnv, executionEnv, chatEnv, indexEnv, contextorEnv, resourcesEnv, mcpEnv, packagingEnv, queryEnv, connectionsEnv, fnsEnv, reviewEnv, dataEnv, tablesEnv, vaultEnv, updatesEnv, workersEnv } as const;

/**
 * Every slice as one view (`mergeEnvs`): `parse` reports every bad value of every slice in one `EnvError`, `set`
 * reaches every slice, `describe` lists every tunable (the source of `.env.example`), and two slices declaring the
 * same key fail to compile.
 */
export const HUB_SETTINGS = mergeEnvs(extensionsEnv, hubEnv, httpEnv, authEnv, queueEnv, linkEnv, modelEnv, logEnv, pushEnv, storeEnv, executionEnv, chatEnv, indexEnv, contextorEnv, resourcesEnv, mcpEnv, packagingEnv, queryEnv, connectionsEnv, fnsEnv, reviewEnv, dataEnv, tablesEnv, vaultEnv, updatesEnv, workersEnv);

/** The parsed hub settings, by slice, derived from the slices (never written by hand). */
export type HubSettings = { [K in keyof typeof HUB_ENV]: ReturnType<(typeof HUB_ENV)[K]['parse']> };

/** Every key of every slice in `HUB_ENV`. */
type SliceKeys = { [K in keyof HubSettings]: keyof HubSettings[K] }[keyof HubSettings];
/** The merged view covers exactly the slices of `HUB_ENV`: a slice added to one and not the other fails to compile. */
export type HubSettingsCoverSlices = Covers<[SliceKeys] extends [MergedKeys] ? ([MergedKeys] extends [SliceKeys] ? true : false) : false>;
type MergedKeys = keyof ReturnType<typeof HUB_SETTINGS.parse>;
type Covers<T extends true> = T;

/** Parse one slice per name, keeping each slice's own typed result. */
function parseEach<T extends Readonly<Record<string, { parse(): object }>>>(slices: T): { [K in keyof T]: ReturnType<T[K]['parse']> } {
  const parsed = Object.fromEntries(Object.entries(slices).map(([name, slice]) => [name, slice.parse()]));
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- one entry per slice, each its own parse()
  return parsed as { [K in keyof T]: ReturnType<T[K]['parse']> };
}

/**
 * Parse every slice. Values come from the environment, over anything given to `HUB_SETTINGS.set` (boot gives it the
 * `.env` file). Throws one aggregated `EnvError` listing every bad value of every slice.
 */
export function parseHubSettings(): HubSettings {
  HUB_SETTINGS.parse();
  return parseEach(HUB_ENV);
}
