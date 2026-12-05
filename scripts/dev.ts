/**
 * `npm run dev`: builds the web app, then runs the hub (serving that build), the fs system (with this repository as
 * its root), the embedder and input systems, the web system when `TAVILY_API_KEY` is set and the calendar system when
 * `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET` are (outlook-calendar when `MICROSOFT_CLIENT_ID`/`MICROSOFT_CLIENT_SECRET` are), all bound to the LAN and
 * restarting when their source changes, and when they crash or stop answering (after FNLOOM_DEV_RESTART_DELAY,
 * with why in `<FNLOOM_DATA>/logs/crashes.log`). Output is prefixed and coloured per process; Ctrl+C stops them all. Settings
 * come from the environment or `.env`:
 *
 *   FNLOOM_ADMIN_EMAIL / FNLOOM_ADMIN_PASSWORD   the single admin account (required; made on first start)
 *   FNLOOM_PORT       hub and web app port (default 4300)
 *   FNLOOM_DATA       data folder (default .harness)
 *   FNLOOM_DEV_ONLY   comma list of what to run: web (the build), hub, fs, embedder, web-system, input, widgets, code, claude, calendar, outlook, ollama, schedule,
 *                      database (default all but schedule and database, which run only when listed; database is a new SQLite file `dev.db`)
 *   FNLOOM_DEV_ROOT   the folder fs serves (default this repository)
 *   FNLOOM_EMBEDDER_URL  the EmbeddingGemma service (default http://127.0.0.1:8760)
 *   TAVILY_API_KEY     the web system's search key; without it the web system doesn't run
 *   GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET   the calendar's OAuth client; without them it doesn't run
 *   MICROSOFT_CLIENT_ID / MICROSOFT_CLIENT_SECRET (/ MICROSOFT_TENANT)   the Outlook calendar's Entra app; without them it doesn't run
 *   FNLOOM_DEV_OLLAMA the ollama system's Ollama: an address of one that runs on its own, or managed (its own, installed
 *                      in its data folder once an admin approves); without it the ollama system doesn't run
 *
 * For a stack that edits to this tree can't restart, see `npm run live` (`scripts/live.ts`).
 *
 * For the web app with hot reload instead of a build, run `npm run dev:web` beside it (Vite on FNLOOM_WEB_PORT).
 */
import { runStack } from './run-stack.ts';

await runStack({ name: 'dev', watch: true });
