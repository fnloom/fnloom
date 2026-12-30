# fnloom

**The self-building agent harness.** A hub for AI agents that you run yourself: any model provider (OpenAI,
Anthropic, Google Gemini, OpenRouter, Amazon Bedrock, a local Ollama), spending limits, approvals and permissions on
everything a model does, and context picked per message. It controls **systems** (plug-ins running on any computer
you own) that connect it to files, databases, Claude Code, web APIs, MCP servers, the web, schedules and more. It
writes new **fns** and systems itself, moving repeated work toward saved, typed fns that run without a model. The same
app on every device: it installs from the browser on computers and phones, with HTTPS set up for you.

- Website and docs: **[fnloom.com](https://fnloom.com)**
- License: [Apache 2.0](LICENSE)
- Contributing: [CONTRIBUTING.md](CONTRIBUTING.md) · Security reports: [SECURITY.md](SECURITY.md)

## Install

You need Node.js 22.21 or newer.

```sh
npm install -g fnloom
fnloom start                     # in the folder the agent should work in
```

It starts the hub, the app and the built-in lightweight systems (fs, input, code, schedule, api), keeps its data in
`~/.fnloom` (a hub made before 0.8.0 keeps its `~/.harness`), and prints the address to open and the admin sign-in it
made. Add a model provider under **Admin › Models › Providers** (or set `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`,
`GEMINI_API_KEY` or `OPENROUTER_API_KEY` before the first start). Search by meaning uses the model chosen under
**Admin › Models › Roles › Search meaning**: a provider's embedding model, or local search with Ollama and
EmbeddingGemma, which that dialog sets up step by step. New versions show under **Settings › Updates**, which installs
them in one click (or `fnloom update`). There is also a desktop app for Windows, macOS and Linux that brings its own
Node.js ([`docs/install.md`](docs/install.md)).

<a id="installing-systems"></a>**The premade systems:**

```sh
fnloom system available          # what ships with it, and which ones start by default
fnloom system install database --config database.json   # brings widgets with it
fnloom system install claude
```

The heavier ones (database, web, claude, artifacts, images) fetch their own dependencies when installed (the SQLite
driver built for the machine, puppeteer and its Chrome, the Claude Agent SDK, the document and picture libraries) into
that system's folder in the hub's data.

The guides:

- [`docs/install.md`](docs/install.md): installing, starting, the phone app, every premade system and its settings.
- [`docs/using.md`](docs/using.md): first steps (models, chat, subagents, shared chats, context and its sources, the
  Vault, limits, updates, Pro and Enterprise).
- [`packages/sdk/AUTHORING.md`](packages/sdk/AUTHORING.md): writing a system of your own.
- [`docs/extending.md`](docs/extending.md): extending the hub itself (extension points and capabilities).

## Editions

This repository is fnloom itself: the whole product for one person, free and open source under Apache 2.0. The hub,
the app, the CLI, the SDK and every premade system are here, and so are context from a zip, from files you pick and
from a folder on your computer.

Two commercial editions add to the same hub, each brought in by a license entered under **Settings › License**:

- **fnloom Pro**, for a small team on one hub (up to 10 people): people and groups, shared chats, service accounts,
  model policy, the audit log, budgets per person and group and the Context page's Contributors tab. Google Drive and
  Dropbox as context sources are coming.
- **fnloom Enterprise**, for companies: single sign-on, audit log forwarding, your own Postgres database, more than 10
  people and a support bundle. GitHub, GitLab and SharePoint as context sources, directory sync and Kubernetes
  are coming.

They are sold separately and aren't part of this repository; the public code only has the extension points they plug
into. Where one of their features would be, the app shows a short locked note, and **Settings › Hub** lists them all.
See [fnloom.com/pro](https://fnloom.com/pro) and [fnloom.com/enterprise](https://fnloom.com/enterprise).

## Packages

| npm package | What it is |
|---|---|
| [`fnloom`](https://www.npmjs.com/package/fnloom) | The app: the `fnloom` command, the hub, the web app and the premade systems, in one install. |
| [`@fnloom/sdk`](https://www.npmjs.com/package/@fnloom/sdk) | The SDK for writing systems: contracts, the serve runtime, client renderers, the test kit. |
| [`@fnloom/core`](https://www.npmjs.com/package/@fnloom/core) | The wire contracts every part shares: schemas, capabilities, licenses. |
| [`@fnloom/hub`](https://www.npmjs.com/package/@fnloom/hub) | The hub, for embedding it and for extensions (`@fnloom/hub/extend`). |
| [`@fnloom/web`](https://www.npmjs.com/package/@fnloom/web) | The web app's extension API types (`@fnloom/web/extensions`). |

The `@fnloom/*` packages ship their TypeScript source, as fnloom runs it: load them with `tsx`, Vite or Vitest (which
the SDK's build and test kit already use). Every package is released together, with the same version.

---

## Developing fnloom

The rest of this README is for working on fnloom itself. Inside the repository the CLI is `npx harness` and the
workspaces are `packages/*` (`@fnloom/core`, `sdk`, `hub`, `cli`, `build`, `updater`, `web`) and `systems/*`. The
desktop app, `packages/desktop`, has its own install (`npm run desktop:install`, then `desktop:dev`, `desktop:dist`).

- [`docs/architecture.md`](docs/architecture.md): the code layout, module interfaces and the rules every part follows.
- [`docs/reference/hub-surface.md`](docs/reference/hub-surface.md): the system link, the hub's fns and the web API (generated).
- The shapes: the zod schemas in `packages/core` and the generated system author's guide, `packages/sdk/AUTHORING.md`.

### Prerequisites

- **Node 22.21 or later.**
- **The @aeye and @ayepi libraries come from npm**, so `git clone` and `npm install` are enough. To work on them at
  the same time, build your checkouts of [aeye](https://github.com/ClickerMonkey/aeye) and
  [ayepi](https://github.com/ClickerMonkey/ayepi) and link them over the installed copies (`npm link …`, or links from
  `node_modules/@aeye/<name>` and `node_modules/@ayepi/<name>` to the checkouts' packages). `npm install` puts the
  published versions back. To try an unpublished aeye build without links, `npm run aeye:local [-- <aeye checkout>]`
  (default `../aeye`) packs each of its packages over `node_modules/@aeye/*`; `npm ci` puts the locked versions back.
- **`OPENROUTER_API_KEY`** in the environment or `.env`. It configures the openrouter provider on the hub's first
  start; the live tests and the e2e suite use it.
- **`TAVILY_API_KEY`** (optional) for the web system's search; without it `npm run dev` and the e2e suite leave the
  web system out.
- **`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`** (optional): the hub's own Google OAuth app (redirect
  `<hub>/connect/callback`). Without them, people sign in to Google through fnloom Connect; the calendar system runs
  either way.
- **`MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET`** (optional, and `MICROSOFT_TENANT`, default `common`): the hub's
  own Microsoft Entra app (a Web redirect URI `<hub>/connect/callback`, delegated Calendars.ReadWrite, offline_access
  and User.Read). Without them, people sign in to Microsoft through fnloom Connect.
- **A local Ollama** (optional) on `http://127.0.0.1:11434` for small local models and for search by meaning. The graph
  contextor e2e suite uses the first of `FNLOOM_E2E_OLLAMA_MODELS` it has (a small tool-capable one such as
  `qwen2.5:3b` first).
- **Search by meaning** (optional) comes from an embedding model. The hub's default (`FNLOOM_EMBEDDER_DOCUMENT` and
  `FNLOOM_EMBEDDER_QUERY`) is EmbeddingGemma on the ollama system (`ollama/embeddinggemma:latest`). Set
  `FNLOOM_DEV_OLLAMA` to an Ollama's address (or `managed`) and `npm run dev` runs the ollama system offering
  `embeddinggemma`; once that model is on that Ollama (`ollama pull embeddinggemma`), search finds things by meaning
  with no other step, and the stack logs `dev.search.ready`. Otherwise the one step is **Admin › Models › Roles ›
  Search meaning › Set up local search**, which installs Ollama, pulls the model and chooses it, each step approved;
  a provider's embedding model chosen there works too. Without one the hub still works, with words-only search and
  no suggestions (`dev.search.words` says why and what to do).

### Running it

1. `npm install`.
2. Copy `.env.example` to `.env` and set the admin account (`FNLOOM_ADMIN_EMAIL`, `FNLOOM_ADMIN_PASSWORD`, at least
   10 characters). The hub makes that account on its first start; there is no sign-up.
   `FNLOOM_DEFAULT_MODEL` picks the chat agent's model until an admin picks one.
3. `npm run dev`. It builds the web app, starts the hub on `FNLOOM_PORT` (4300) bound to `0.0.0.0` with its worker
   processes, pairs the systems in `FNLOOM_DEV_ONLY` (the web system only with `TAVILY_API_KEY`, calendar only with
   the Google client, outlook only with the Microsoft one) with one-time tokens the first time, configures fs with this repository as its root
   (`FNLOOM_DEV_ROOT` to serve another folder), and prints the local and LAN addresses. Open one and sign in with the
   admin account. Ctrl+C stops everything.

For hot reload of the web app, run `npm run dev:web` beside `npm run dev` (Vite on `FNLOOM_WEB_PORT`, 4310, proxying
the hub).

| Setting | Default | What it is |
|---|---|---|
| `FNLOOM_ADMIN_EMAIL`, `FNLOOM_ADMIN_PASSWORD` | (required) | the admin account |
| `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY` (or `GOOGLE_API_KEY`) | (none) | configure the openai, anthropic and google providers on the first start |
| `OPENROUTER_API_KEY` | (none) | the openrouter provider's key |
| `FNLOOM_PORT` | 4300 | the hub and the web app it serves |
| `FNLOOM_DATA` | `.harness` from source (`npm run dev`, `npm run live`); `~/.fnloom` for `fnloom start`, the CLI and the desktop app (`~/.harness` only for a hub made before 0.8.0) | database, files, keys, logs, systems' state |
| `FNLOOM_DEV_ONLY` | `web,hub,fs,web-system,input,widgets,artifacts,images,code,calendar,outlook,claude,ollama` | what `npm run dev` runs (`web` is the build step; `web-system` is the web system, and runs only with `TAVILY_API_KEY`; `calendar` only with the Google client; `outlook` only with the Microsoft one; `ollama` only with `FNLOOM_DEV_OLLAMA`; add `database`, `schedule` or `api` to run them) |
| `TAVILY_API_KEY` | (none) | the web system's search key |
| `FNLOOM_DEV_ROOT` | this repository | the folder fs serves |
| `FNLOOM_DEV_OLLAMA` | (none) | the Ollama the ollama system uses (an address, or `managed`); with it the ollama system runs, offering `embeddinggemma` for search by meaning |
| `FNLOOM_DEFAULT_MODEL` | `openrouter/auto` | the chat agent's model |
| `FNLOOM_WORKERS`, `FNLOOM_WORKERS_LOCAL` | `auto`, 2 (1 on 4 cores or fewer) | the worker processes beside the hub that convert big files and pack systems (`off`: the hub does it itself, reading Word, Excel and PDF files in processes of their own) |

Every other setting is in `.env.example`, generated from the settings schemas (`npm run env:example`).

Ports: 4300 the hub (`npm run dev` or `npm run live`), 4310 Vite (`npm run dev:web`), 4330 and 4331 the e2e suite's
own hubs and 4332–4333 its local services, 4340 `npm run test:stack`, 4421 the package suite's, 4480 and 4481
`npm run ui-tests:mock`, 4490 and 4491 `npm run mock:serve` and `npm run charts:shots`, 4592 and 4593
`npm run app:images`, 4597 `npm run test:browser`, 4611–4614 and 4651–4652 `npm run test:updates`, 11434 Ollama.

### Running a stable stack

`npm run dev` restarts the hub and each system whenever their source changes, so a stack you use while code is being
edited drops its connections at every save. `npm run live` runs one that edits can't touch:

1. It bundles the hub, with every package it imports (the linked `@aeye/*` and `@ayepi/*` libraries too), into one
   file, and builds the web app, both into `.live/<commit>/` (gitignored). A tree with uncommitted changes builds into
   `.live/<commit>-<time>/` instead, so a build in use is never rewritten. A clean tree reuses its commit's build.
2. It runs that bundle with plain Node, watching nothing, on the same port, data folder and settings as
   `npm run dev`. Stop `npm run dev` first, since both use the same port and data.
3. The systems run from this tree's source, also unwatched. An edit reaches a system only when it restarts, either on
   purpose or after a crash.

Library dist rebuilds don't reach the hub either, because the libraries are inside the bundle. Native modules
(better-sqlite3, sqlite-vec) and Vite, which the hub uses at run time to build systems' client renderers, still come
from `node_modules`. To take new code, stop `npm run live` and start it again. Delete old `.live/` folders by hand.

### Systems

| System | Folder | What it adds |
|---|---|---|
| fs | `systems/fs` | files and folders as resources, read/write/search fns, `fs/bash` with approval and the files each call changed (diffs per file), sensitive files (`.env*`, keys, credentials, gitignored, secret-looking content) asking before they are read or written, the system authoring guide as a context graph (`/new-system`), installing and hosting systems (`install_system`, `system_status`, `restart_system`, `stop_system`); many instances can attach (`fs@laptop`) |
| web | `systems/web` | Tavily search, page reading (pages that need it are rendered with puppeteer) and `web/crawl` (a site, up to 3 links deep, into one resource root); pages become hub resources with a markdown form |
| input | `systems/input` | forms the agent asks for: `get_input` (an agent: reuses a saved form fn kept in the hub, or writes a gin type), `ask_text` / `ask_choice` / `ask_confirm` / `ask_number` / `ask_date`, and `save_form` ("Save this form for next time"); answers come back as a hidden `input-answer` part |
| google-calendar | `systems/google-calendar` | each person connects their own calendar at `/connect/google-calendar` and picks which fns are on and which ask first; list, search, get, create, update and delete events |
| outlook-calendar | `systems/outlook-calendar` | the same for Outlook calendars (Microsoft 365, Exchange Online, Outlook.com) over Microsoft Graph, at `/connect/outlook-calendar`: each occurrence of a repeating event listed with its series, times in the person's time zone, Graph's paging and throttling handled |
| database | `systems/database` | a fleet, one instance per database (SQLite, Postgres, SQL Server): tables become hub types and a query source of the hub (the hub's `hub/records_get_query` / `hub/records_edit_query` reuse or write a saved query fn over them, kept in the hub), writes and `create_table` / `alter_table` only after approval with a preview, results drawn through the hub's `hub/visuals` registry (its own visuals were removed in the widget pass; GROUP BY and aggregate columns carry `role`, the primary key `key`, and a write query returning rows marks its result read-only); `table_fns_available` / `table_fns_generate` save CRUD, relation and comparison fns for a table with no model involved |
| widgets | `systems/widgets` | bundled, one instance: the `widgets/widget` kind (a read fn returning a table, with its controls, visual, drill and actions; runs read the source through `hub/read_table`), `make_widget` (an agent that proposes a widget with a preview, under a strict schema built per call) and `save_widget` (the person's Save, never an agent tool) |
| artifacts | `systems/artifacts` | bundled, installed on demand: documents (Markdown), diagrams (Mermaid), sheets (JSON cells evaluated by IronCalc), decks (Markdown slides) and HTML pages kept as the person's `artifacts/Artifact` records with versions; create, edit (exact find and replace), section, range, slide and selector ops, check on every write (formula errors by cell, slides that won't fit, outside references), render to look at, export PDF (Typst), Word, XLSX, CSV, PowerPoint (pptxgenjs), HTML, SVG and PNG as hub resources, import Word, PDF, Markdown, XLSX, CSV and HTML; Share into a shared library; Mermaid and pages drawn by the web system's browser when installed; widgets and sheet charts embedded live and frozen into exports; a card in the chat and the Artifacts page (`/s/artifacts/library`: a grid for sheets, slides for decks, a sandboxed frame for pages) |
| images | `systems/images` | bundled, installed on demand (brings sharp, a native addon): the person's images library (`images/Image` records with versions); generate, edit with marks (a real mask where the model takes one, a marked copy and numbered notes for every model), variations, remove background, transform with no model (crop, resize, rotate, flip, convert, compress), marks from the model, flatten, save, search by words and meaning, Share into a shared library; asks before a call over its `askOver` estimate; needs the `image` model role; a card in the chat, the Images page (`/s/images/library`) and actions on every picture in the app |
| mcp | `systems/mcp` | a fleet, one instance per MCP server added under Admin → MCP servers (stdio, HTTP or SSE; no auth, bearer, headers or OAuth, shared or per person): tools as fns with approvals, prompts as `/commands`, resources under `mcp://<instance>/`, elicitations as approval forms |
| code | `systems/code` | bundled, one instance: the `code/program` kind (gin programs that call other fns) and `make_code`, its authoring agent |
| api | `systems/api` | one instance that authors api fns (code that calls an external service), like code: services are `api/Service` records (Admin → API services, or added by the authoring agent); the `api/request` kind, `make_api` (from a service's OpenAPI document, `operations`; given `fn`, it changes an api fn into a new version), `services`, `test_request`; connections per service |
| claude | `systems/claude` | a fleet, one instance per machine: Claude Code sessions on the Claude Agent SDK, mirrored as `claude/Session` records and managed at `/claude` (start, send, interrupt, stop, mode, transcript); permissions and questions become approval cards; imports skills, agents and MCP servers |
| schedule | `systems/schedule` | fns that run on a schedule (once, or repeating), with per-person limits and a firing history |
| ollama | `systems/ollama` | runs Ollama (or talks to one), lists, pulls and removes its models, and offers the ones an admin picks as a provider, embedding models included (EmbeddingGemma is the hub's default embedder for search and suggestions); not started by default: Admin › Models › Roles › Search meaning adds it to set up local search (install Ollama, pull EmbeddingGemma, choose it), each step approved |
| template | `systems/template` | what `fnloom system new` copies: `system.json`, `shared/`, `server/`, `client/`, placeholder comments only |

Every installed system gets its own data and cache folders (`ctx.dataDir`, `ctx.cacheDir`) that survive upgrades; its
config lives in the hub's database.

### Chat modes and contextors

A chat's settings (or its agent's) pick a **chat mode** and a **contextor**:

- **tools** (the default): each fn is sent to the model as a native tool definition it calls.
- **static**: a fixed small toolset; loaded fns show to the model as cards (instructions, examples, signature) and
  it runs one with `run` and its args. Cheaper than strict tools, and it works on models without native tool calls.
- Contextors: **plain** (the whole conversation), **suggest** (plain, plus fns and context suggested from the
  embedded message) and **graph** (each message starts a fresh prompt from the relevant history and the context graph's
  weighted links, sized to the model's window and its output tokens; meant for small local models).

A chat's **fn mode** says how far its agent goes: `none`, `read`, `write`, `delete` (each allows fns up to that mode,
worked out from what a fn and the fns it uses do; these are limits, not approvals, so a call still asks when the
policies say so), `auto`, where a classifier model (set system-wide in admin, and tried once when it is set) decides
each call and the person decides the rest (a call that touches sensitive files goes to it with those files listed: it
lets one go ahead that uses a secret without showing it, like setting a GitHub secret from `.env`, and asks about one
that could put the secret in front of the model or send it somewhere untrusted, like `cat .env`), or `full` (**Full access**),
where every call goes ahead without asking, sensitive files included; an admin's policy that asks or denies, a fn that
always asks (an install) and a sensitivity rule that refuses still stand. A subagent follows the mode of the chat it
was started from, and its calls are judged with that chat's messages. A fn that needs approval waits once: approving
it runs it, and answers its own "run this?" question too. Time a call waits for a person (its approval, or a question
it asks while it runs) doesn't count against the turn's time limit, or a subagent's: their clocks pause meanwhile. The
card, the call's row, its details and the run tree say how long it has waited, and after `FNLOOM_APPROVAL_NUDGE`
(2 minutes) the person is reminded, "1 call is waiting on you", with a link to the card.

A chat's settings also answer "what would a message get?" with the context and the budget a prompt would use.

### Hub MCPs

An admin makes hub MCPs under **Admin › Hub MCP**: each is an MCP endpoint at `<hub>/mcp/<slug>` with its own secret
(shown once) and include/exclude rules over systems, fns, types, context and resources. Point an MCP client at the
URL with the secret as its bearer token, or, for clients that speak stdio only, run `fnloom mcp <slug>` with the
secret in `FNLOOM_MCP_SECRET` in its environment (`--secret` works too, but other programs can see it). The **Connect**
tab's **Connect a Claude Code session** card gives the `claude mcp add` command and a `.mcp.json`, and makes a
**session secret** for each remote session (labelled, shown once, revoked on its own). An MCP that lets the Claude
system give its sessions its tools is picked on that system's config page; the hub then gives each session it starts
the MCP's address and a short-lived token of its own, renewed while it runs (docs/using.md, "Give Claude Code this
hub's tools").

### The CLI

`fnloom` (from a clone, `npx harness`; the `@fnloom/cli` workspace) starts the hub, updates it, backs it up, and makes,
builds, packs and installs systems (`fnloom --help` lists every command and option):

```sh
fnloom start [--port <n>] [--data <dir>] [--root <dir>] [--systems <list>]   # the hub and default systems (docs/install.md)
fnloom system available             # the premade systems this copy carries, and how to install each
fnloom system new <name>            # a system folder from the template
fnloom system build [dir]           # typecheck, check the contract and context/ folder, then bundle into dist/
fnloom system pack [dir]            # zip dist/ with every file hashed: a package the hub installs
fnloom system install <zip|folder|premade-name|npm-spec> [--instance <name>] [--config <file.json>]
fnloom system list | start | stop | upgrade | uninstall <system>
fnloom system export-data <system>  # an instance's data folder as a zip
fnloom system store <system>        # a system's own store; store move --to hub|system|external moves it
fnloom system check --against <version> [dir]  # check a system against a release, with no hub
fnloom test [dir] [--previews]      # run a system's tests (vitest), optionally shooting the preview gallery
fnloom mcp <slug>                   # bridge a hub MCP to stdio (secret in FNLOOM_MCP_SECRET)
fnloom update [status|check|install|rollback|restore]  # see, check for, install or roll back an fnloom update
fnloom updates mirror --to <dir>    # copy checked update files into a folder hubs can update from
fnloom backup [--to <dir>] [--passphrase -]  # back up the whole hub while it runs (--data <dir>: a stopped one)
fnloom restore <backup folder>      # put a backup back onto a stopped hub (what was there is moved aside)
```

Commands that talk to a hub take `--hub <url>` (or `FNLOOM_URL`) and sign in with `FNLOOM_TOKEN`, `--token -` (the
token read from stdin), or the admin account in `.env`. `--token <token>` works too, but other programs can see it. A
hub address from the folder's `.env` is only used with a sign-in from that same file. A system started without a token
asks to pair: on a terminal it prints a QR code of the hub's pairing link (`FNLOOM_PAIRING_QR`: `auto`, always or
never) that opens the `/pair` page on a phone, where an admin compares the code, fills its config and pairs it. With
none of those, they sign in to the hub `fnloom start` runs on this machine with the admin account it saved
(`<FNLOOM_DATA or ~/.fnloom>/admin.json`), and only to that hub. A bare premade name (`fnloom system install
database`) installs that folder from `systems/`; give an npm package of the same name a version (`database@latest`).

### Releasing

Every package is released together under the root `version`. `npm run release:pack` builds the web app and writes
into `.release/` (`scripts/release/pack.ts`):

- **`fnloom`** (`release.name` and `release.bin` in the root `package.json`): the repository's layout with only
  git-tracked files and no tests (`packages/{core,sdk,hub,cli,build}`, the web app's `dist/`, the lightweight premade
  systems as source, the stack scripts), the heavy premade systems as package zips in `premade/` (the npm packages each
  leaves out are in its `system.json` `server.external`; the hub installs them into that system's own folder when it
  is installed), one `dependencies` list at the lockfile's versions, and a `postinstall`
  (`scripts/release/link.cjs`, run again by the binary) that links `node_modules/@fnloom/*` to those folders as
  workspaces do here. Which premade systems start, ship as source or ship as zips is one table, `PREMADE` in
  `packages/cli/src/premade.ts`.
- **`@fnloom/core`, `@fnloom/sdk`, `@fnloom/hub`, `@fnloom/web`** (`release.packages`): each workspace's tracked
  source without tests, with the release's version and the other `@fnloom/*` packages pinned to it.

It refuses to pack when anything looks like a secret, an internal note or an extension package. To release:
`npm run release:version 0.9.1`, write the notes people see in Settings › Updates (`release/notes/<version>.md`),
check what the update asks of installed hubs with `npm run release:flags`, commit, then push the tag `v0.9.1`.
`.github/workflows/release.yml` checks the tag against the version, packs, and publishes every package that isn't on
npm at that version yet, with npm trusted publishing. It then builds the installer and the checker
(`scripts/release/updater.ts`), writes the signed update manifest and channel index that installed hubs read
(`scripts/release/manifest.ts`, `sign.ts`), and builds the desktop app for Windows, macOS and Linux. Run the
workflow by hand with `dry_run` to pack without publishing. What changed is in [CHANGELOG.md](CHANGELOG.md).

### Checks

```sh
npm run typecheck   # every project: core, sdk (+ compile-time examples), hub, web, systems, scripts, types
npm run lint
npm test            # unit + web tests (no network); npm run coverage for coverage
npm run test:live   # live tests: OpenRouter (OPENROUTER_API_KEY)
npm run test:browser  # in headless Chrome: the installable app on a hub of its own, and what an HTML page may do
npm run test:updates  # updates end to end: two hubs side by side on one data folder, installs and rollbacks
npm run build       # web manifest, typecheck, then the web build the hub serves
npm run e2e         # the whole stack end to end with a real model (boots its own on :4330)
npm run ui-tests    # puppeteer checks of every UI feature against a running hub (FNLOOM_UI_URL)
npm run ui-tests:mock  # the same features against the web app's mock hub (nothing else running)
npm run ui-tests:go-live  # shoot and approve systems waiting for review on the hub at FNLOOM_UI_URL
npm run gallery     # ui-tests shots into the screenshot gallery (ui-tests/gallery/index.html), outdated ones flagged
npm run docs:authoring # regenerate packages/sdk/AUTHORING.md, the system authoring guide (checked in npm run check)
npm run docs:hub-surface # regenerate docs/reference/hub-surface.md (checked in npm run check)
npm run no-enterprise  # the public tree and the packages name no extension package and hold no internal notes
npm run check       # manifest, .env.example, docs, fonts and no-enterprise checks, typecheck, lint, coverage: offline
npm run check:full  # check, then the live tests and the e2e suite (needs OPENROUTER_API_KEY; a local Ollama with embeddinggemma for search by meaning)
```

Only behavior that can only be checked by rendering (layout, focus, scrolling, real rendering of components) gets a
browser test; everything else is a unit, component (happy-dom) or API-level test. See "Which tests run in a browser"
in [`docs/architecture.md`](docs/architecture.md).

### Tests that drive the whole thing

- `npm run e2e` boots its own stack (port `FNLOOM_E2E_PORT`, 4330; data `.harness-test/e2e`, wiped each run) and checks,
  with GPT-6 Luna (`FNLOOM_LIVE_MODEL`): sign-in, systems connected, suggestions from embeddings, file mentions, the agent
  reading and summarising a file with streaming and live run statuses, the fn tree, saved LLM interactions, budgets,
  approval of a shell command, the bash card's rerun, session state through `cd`, and realtime updates in a second
  browser. A second file restarts a hub of its own (`FNLOOM_E2E_RESTART_PORT`, 4331) that installs and supervises
  fs. Build 2's suites: `authoring` (the agent makes a system from the authoring guide; the CLI packs it; the hub
  installs it and its fn runs), `contextor` (the static toolset on a free model; the graph contextor on the local
  Ollama, every request inside the window), `runs` (invalid input versus errors, fn metrics, embedding model calls),
  `resources` (raw and converted forms of a page, a workbook and a pdf; context from a resource), `web` (search, a page
  read into a markdown resource), `mcp` (a hub MCP answering an MCP client), `pairing` (QR pairing a second fs
  instance; two at once), `package` (a packed fs fleet installed on a hub of its own, 4421). Build 3's `build3` suite:
  list queries (filters and sorts on the hub, `hub/query`, a bad field refused), suggestion records and the decision
  model, stopping one run by id, and auto pair (pairing with a secret, re-pairing after the key is lost, rotation). Build 5's `build5` suite runs over two SQLite database instances: tables as hub types, `get_query`
writing, saving and reusing a query fn with the free model, paging and sorting a saved query, a write approved and one
declined, and a table made through approval. Build 6's `install` suite (API-level) writes a small system and calls
`fs/install_system`: an admin approves the card, fs builds, hosts and connects it and its fn runs; runtime additions are
stored with versions; a broken context folder fails the build; `ctx_load` and `fns_search` are checked. Build 9's `build9` suite (local servers on `FNLOOM_E2E_SERVICE_PORT`, 4332 and 4333) adds a stdio MCP server and an HTTP one behind a bearer token from the web API and runs their tools from chat after an approval, writes and runs a code fn, and writes and runs an api fn for a service added the same way; its Claude test starts one real Haiku session and runs only with `FNLOOM_E2E_CLAUDE=true`. Set `FNLOOM_E2E_URL`
  to test a stack that is already running instead.
- `npm run ui-tests` boots nothing. Start a stack (a fresh one is best: `FNLOOM_DATA=.harness/ui npm run dev`), then
  point it there: `FNLOOM_UI_URL=http://127.0.0.1:4300 FNLOOM_UI_EMAIL=… FNLOOM_UI_PASSWORD=… npm run ui-tests`
  (`FNLOOM_UI_ONLY=chat-shell,mentions` for some). One script per feature in `ui-tests/features/`, each run at
  desktop, laptop, tablet and phone sizes (plus wide and phone-landscape where a feature asks;
  `FNLOOM_UI_VIEWPORTS=tablet,phone` for some). Every shot is also checked for horizontal scroll, overlapping
  controls, controls off screen, refusals by the hub's Content-Security-Policy and uncaught script errors. On a hub where
  systems wait for review (a fresh `npm run test:stack`, or after changing a system), run `npm run ui-tests:go-live`
  first: it shoots each waiting review and approves it as an admin would. `FNLOOM_TEST_ALSO=web-system,widgets` adds
  systems to `npm run test:stack`. Shots go to `ui-tests/shots/<feature>/`, a summary to
  `ui-tests/shots/report.json`. A full run (about 220 checks) takes about half an hour.
- `npm run gallery` runs the same features (same `FNLOOM_UI_*` settings; `FNLOOM_GALLERY_MOCK=true` for the mock hub)
  and keeps their shots in `ui-tests/gallery/`: the new shots are staged with the gallery's other features and swapped
  in only when the run completes, a failed feature keeps its previous shots, and `gallery.json` records each feature's
  commit and shot time. `index.html` flags shots older than their feature's code (its ui-test and the web folders it
  covers, uncommitted changes included). Run it for the screens a change touched (`FNLOOM_UI_ONLY=…`);
  `FNLOOM_GALLERY_INDEX_ONLY=true` only re-flags.
- `npm run e2e:mock` runs the web app's own puppeteer scenarios against a mock hub, at phone, tablet and desktop in
  light and dark.
