/**
 * `npm run dev`: builds the web app, then runs the hub (serving that build), the fs system (with this repository as
 * its root), the input system, the web system when `TAVILY_API_KEY` is set, the google-calendar and outlook-calendar
 * systems (people sign in through fnloom Connect, or the OAuth clients `GOOGLE_CLIENT_ID` / `MICROSOFT_CLIENT_ID` name), all bound to the LAN and
 * restarting when their source changes, and when they crash or stop answering (after FNLOOM_DEV_RESTART_DELAY,
 * with why in `<FNLOOM_DATA>/logs/crashes.log`). Output is prefixed and coloured per process; Ctrl+C stops them all. Settings
 * come from the environment or `.env`:
 *
 *   FNLOOM_ADMIN_EMAIL / FNLOOM_ADMIN_PASSWORD   the single admin account (required; made on first start)
 *   FNLOOM_PORT       hub and web app port (default 4300)
 *   FNLOOM_DATA       data folder (default .harness)
 *   FNLOOM_DEV_ONLY   comma list of what to run: web (the build), hub, fs, web-system, input, widgets, code, claude, calendar, outlook, ollama, schedule, tasks,
 *                      database (default all but schedule and database, which run only when listed; database is a new SQLite file `dev.db`)
 *   FNLOOM_DEV_ROOT   the folder fs serves (default this repository)
 *   TAVILY_API_KEY     the web system's search key; without it the web system doesn't run
 *   GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET   the hub's own Google OAuth app; without them people sign in through fnloom Connect
 *   MICROSOFT_CLIENT_ID / MICROSOFT_CLIENT_SECRET (/ MICROSOFT_TENANT)   the hub's own Microsoft Entra app; likewise
 *   FNLOOM_DEV_OLLAMA the ollama system's Ollama: an address of one that runs on its own, or managed (its own, installed
 *                      in its data folder once an admin approves); without it the ollama system doesn't run. With it
 *                      the ollama system offers embeddinggemma, which the hub searches by meaning with by default
 *                      (once the model is pulled: Admin › Models › Roles › Search meaning › Set up local search)
 *
 * Dev sign-in links are on (FNLOOM_DEV_LOGIN_LINKS=true unless set): once the stack is up it prints a link that signs
 * the admin in without the password; `npm run dev:link` makes more (`scripts/dev-link.ts`).
 *
 * For a stack that edits to this tree can't restart, see `npm run live` (`scripts/live.ts`).
 *
 * For the web app with hot reload instead of a build, run `npm run dev:web` beside it (Vite on FNLOOM_WEB_PORT).
 */
import { runStack } from './run-stack.ts';

await runStack({ name: 'dev', watch: true });
