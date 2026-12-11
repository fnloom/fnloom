/**
 * The tunables only `npm run dev` reads (beside the hub's own, which the hub process reads itself): what to run, the
 * folder fs serves, the EmbeddingGemma service, the Tavily key the web system needs to run, and the Ollama the ollama
 * system uses (it runs only when one is named).
 * `scripts/env-example.ts` lists them in `.env.example`.
 */
import { env } from '@ayepi/env';
import { z } from 'zod';
import type { ComponentName } from './stack.ts';

/** Every process `npm run dev` can run. */
export const COMPONENTS = ['web', 'hub', 'fs', 'embedder', 'web-system', 'input', 'widgets', 'artifacts', 'images', 'code', 'calendar', 'outlook', 'database', 'claude', 'ollama', 'schedule', 'api'] as const satisfies readonly ComponentName[];

/** What runs when `FNLOOM_DEV_ONLY` isn't set: everything but the database, schedule and api, which run only when asked. */
const DEFAULT_COMPONENTS = COMPONENTS.filter((component) => !['database', 'schedule', 'api'].includes(component));

/** What `npm run dev` runs, and with what. */
export const devEnv = env({
  FNLOOM_DEV_ONLY: z.string().default(DEFAULT_COMPONENTS.join(',')).describe('npm run dev: a comma list of what to run (web, the build; hub; fs; embedder; web-system, which runs only with TAVILY_API_KEY; input; widgets; artifacts, documents and diagrams; images, pictures made and edited with image models; code, fns written as programs; claude, Claude Code sessions in the folders beside this repository; calendar, Google Calendar; outlook, Outlook calendars; ollama, which runs only with FNLOOM_DEV_OLLAMA; schedule, scheduled runs of fns, only when listed; api, fns that call web APIs, only when listed; database, a new SQLite file, only when listed).'),
  FNLOOM_DEV_RESTART_DELAY: z.coerce.number().int().min(0).default(3_000).describe('npm run dev: how long to wait before restarting a crashed hub or system (ms).'),
  FNLOOM_DEV_CHECK_EVERY: z.coerce.number().int().min(500).default(5_000).describe('npm run dev: how often to check that the hub and each system still answer (ms).'),
  FNLOOM_DEV_START_TIMEOUT: z.coerce.number().int().min(1_000).default(60_000).describe('npm run dev: how long to wait for the hub and each system to start and connect (ms); raise it on a busy machine.'),
  FNLOOM_DEV_CHECK_MISSES: z.coerce.number().int().min(1).default(6).describe('npm run dev: restart a process after this many checks in a row it did not answer.'),
  FNLOOM_DEV_ROOT: z.string().optional().describe('npm run dev: the folder the fs system serves; this repository when not given.'),
  FNLOOM_DEV_INDEX: z.enum(['all', 'on-read', 'none']).optional().describe('How much of the fs folder is indexed for search when its fs system is first set up: all (every file, crawled and kept current), on-read (a file once something reads it), none (nothing). Default none for a folder given (fnloom start), all for this repository in development. An admin changes it later in Admin > Systems > fs.'),
  FNLOOM_EMBEDDER_URL: z.string().default('http://127.0.0.1:8760').describe('npm run dev: the EmbeddingGemma service the embedder system wraps.'),
  FNLOOM_DEV_EMBEDDER_START: z.string().min(1).optional().describe('npm run dev and npm run live: the command that starts the EmbeddingGemma service when nothing answers at FNLOOM_EMBEDDER_URL (run detached, so it outlives the stack), e.g. node ../embedder/start.mjs; without it the stack starts anyway and search is by words alone until a service answers.'),
  TAVILY_API_KEY: z.string().min(1).optional().describe('npm run dev: the Tavily key the web system searches with; without it the web system is not started.'),
  FNLOOM_DEV_OLLAMA: z.union([z.literal('managed'), z.string().regex(/^https?:\/\/[^\s/]+\/?$/)]).optional().describe('npm run dev: the Ollama the ollama system uses: an address (http://127.0.0.1:11434) of one that runs on its own, or managed (it installs and runs its own in its data folder, after an admin approves); without it the ollama system is not started.'),
  GOOGLE_CLIENT_ID: z.string().min(1).optional().describe('npm run dev: the hub’s own Google OAuth app (a Web application client, redirect URI <hub>/connect/callback); without it people sign in to Google through fnloom Connect.'),
  GOOGLE_CLIENT_SECRET: z.string().min(1).optional().describe('npm run dev: the secret of that Google OAuth client.'),
  MICROSOFT_CLIENT_ID: z.string().min(1).optional().describe('npm run dev: the hub’s own Microsoft Entra app (client) id (Web redirect URI <hub>/connect/callback); without it people sign in to Microsoft through fnloom Connect.'),
  MICROSOFT_CLIENT_SECRET: z.string().min(1).optional().describe('npm run dev: a client secret of that Microsoft Entra app.'),
  MICROSOFT_TENANT: z.string().min(1).optional().describe('npm run dev: who may connect through that app: common (work, school and personal accounts; the default), organizations, consumers, or a tenant id.'),
});
