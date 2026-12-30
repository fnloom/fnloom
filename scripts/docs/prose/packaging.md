### `system.json`

The package manifest, `system.json`, is the one source of a system's name, version and entries. Its contract's name
must equal `name`. Its schema (`SystemPackageManifest` in `@fnloom/core`, as JSON Schema):

<!-- generate: system-json-schema -->

- `format`: the package format, `1`. `protocol`: the link protocol it speaks, `1`; the hub refuses a package it can't
  talk to (a hub speaks a range, so a system built with an older SDK keeps connecting for at least one release after
  the protocol changes). A running system also tells the hub which `@fnloom/sdk` built it (`SDK_VERSION`).
- `hub`: the hub versions it is built for, a range such as `>=0.8.0 <1.0.0`; `harness system build` fills it from the
  SDK's version when you leave it out (never starting below `SHARED_IMPORTS_HUB`, the first hub that shares every
  module a client bundle imports from the chat). Update checks read it; a hub outside the range still runs the
  system's server, but a client bundle built against modules an older hub doesn't share won't load there.
- `server.entry`: `server/main.ts` in source (`server/main.js` once built); `server.external`: npm packages left out of
  the bundle (native addons), by version range, which the installer installs; `server.node`: the Node versions it runs on.
- `client.entry`: `client/index.ts`, when it has renderers.
- `instances`: `one` (a single instance named `main`) or `many` (a fleet).
- `runsOn`: where it belongs. `anywhere` (the default) for a system that works on its own or through the network (an
  API, a model, a store), which any hub can install and run beside itself. `machine` for one that works with the
  computer it runs on (its files, programs or tools, as `fs` and `claude` do): it belongs on a person's own computer.
  A hub that runs on a server (`FNLOOM_RUNS_ON=server`) shows it in the marketplace with the command that runs it on
  your own computer, connected to that hub (`fnloom system run <name> --hub <url>`), and doesn't install it from the
  marketplace; a hub on a person's computer installs it like any other.
- `files`: the sha-256 of every packed file, written by `pack` and checked by install. Never write it by hand.
- For the marketplace listing (all optional): `title` (its friendly name), `icon` (a PNG or SVG in the package, such as
  `marketplace/icon.png`, 256 KB at most), `categories` (up to three of `data`, `code`, `knowledge`, `files`,
  `models`, `time`, `ops`, `business`), `keywords` (words people search for) and `homepage` (its repository or docs).
  A `marketplace/README.md` in the package is the listing page's long description.

### What the marketplace shows about it

Browse systems has a details page for every listing. Most of it comes from the system's contract, so nothing is
written twice: its fns by API group (`groups`, `group`), each with its description and what it can do (reads, changes
or deletes from `effects.mode` or the `read` tag, **Sends** from the `sends` tag (`SENDS_TAG`) on a fn that sends
something to other people or places, **Asks first** from `approval`, and its cost from `effects.free`, `limits.cost`
or the model `roles` it needs), its record types, source kinds and config fields (their `docs`, and which are secret),
and the providers it signs people in to with each scope in words. Give fns and config fields good first sentences:
they are what people read there.

The rest comes from the `marketplace/` folder, which the build copies into the package:

- `marketplace/README.md`: a short, concrete page in markdown: what it is for, what people can ask the chat to do with
  it, what it needs (keys, sign-ins, a machine) and its limits. Plain words and general examples; no HTML (it is drawn
  safely, the way the chat draws markdown). `harness system new` starts one.
- Screenshots, listed in `system.json` `screenshots` (`[{ "path": "marketplace/config-desktop-light.png", "title":
  "Config page" }]`, at most six, PNG, JPEG or WebP, 600 KB at most each). In the fnloom repository `npm run
  marketplace:shots` makes each system's config page screenshot (desktop, light) with the config-page ui-tests, writes
  it to `marketplace/config-desktop-light.png` and lists it first; a system with pages of its own can list shots of
  them in the script's `PAGE_SHOTS` (tasks shows its list, tree, board, graph and gantt), made by the ui-test feature
  that shoots those pages and listed after the config page.

### Publishing to the marketplace

The public marketplace lists systems people publish and hubs install from its **Browse systems** page
(`/admin/browse-systems`).

1. Sign in with GitHub on the marketplace's publish page and make a publisher token.
2. `harness system publish <dir> --dry-run` packs the folder and checks it as the marketplace will: the package (every
   path inside the folder, the manifest, every file's hash), its size (20 MB zipped at most), a description of at
   least ten characters, known categories and the icon. It notes what the listing lacks (a title, categories, a
   homepage, a README). Nothing is sent.
3. `harness system publish <dir>` sends it, with your publisher token in `FNLOOM_MARKETPLACE_TOKEN` (`--token` works
   too but warns: a command line shows in the process list and your shell history). The first publisher of a
   name owns it; each version is published once and never replaced, so publish a newer version to change anything.

The marketplace checks the package again, scans it for secrets left in it, and signs it: an Ed25519 signature over the
system's name, version, the package's SHA-256 and its size. A hub installs a package from the marketplace only when the
download is exactly the listed size, its SHA-256 matches, the signature is the marketplace's, and its `system.json`
names the listed system and version; then its own install checks run as for any package. Installing over an installed
version upgrades it when the listed version is newer. The listing shows **Verified publisher** once the marketplace
has confirmed who you are, and **Reviewed** once its people have looked the system over by hand.

### The `harness` CLI

Every command, read from the CLI itself:

<!-- generate: cli-commands -->

`harness system new` fills the name in everywhere the template has `template`: as is in strings and paths, in camel
case in identifiers (`templateEnv` becomes `notesDbEnv`) and Pascal case in type names (`TemplateDeps` becomes
`NotesDbDeps`). Made outside the repository the template is in, the new folder's `package.json` asks npm for
`@fnloom/sdk` and `@fnloom/core` at the hub's release (`^<version>`), and `npm install` there fetches them. `build`
(and `fs/install_system`) refuses a folder whose packages aren't installed, saying to run `npm install` in it; it
typechecks and bundles with the folder's own `node_modules`, so a system builds the same in any folder.
`build` typechecks, checks the contract's name against `system.json`, bundles `server/main.ts` (all but
`server.external`) and the client into `dist/`, and writes `dist/contract.json`: the manifest the built bundle declares
and its hash, read in a child process with no file writes, network or child processes. Pairing and install bind to that
hash, so the contract an admin approved is the one that runs. `pack` hashes every file into `files` and zips `dist/`;
the hub checks a zip before installing it (format, protocol, every file's hash, no path leaving the folder).

### Installing from the chat, review and Go live

`fs/install_system` builds the folder, runs its tests and shows an admin a card: what the system adds (or the change
from the running version), the bundle scan (the Node built-ins it uses, risky ones as concerns, the hosts and URLs in
its code), the test results, and the grants it declares, which are enforced from the moment it starts. Once the card is
approved, fs starts it and it pairs with the hub. It is then **installed**, not live: the hub knows its contract but
offers nothing of it, and only an admin's test calls run. An admin opens its review page
(`/admin/systems/<name>/review`), looks over what it declares and adds, switches off anything unwanted, and presses
**Go live**. From then on a change to its contract (a new fn, a changed type, other grants) waits as a **pending
review** with a diff: the live version keeps serving and the change stays off until an admin approves it. Additions a
fn declared it makes while running (its registry effects) go live at once.

So after `fs/install_system` says it connected, tell the person what is left: an admin reviews the system at
`/admin/systems/<name>/review` and presses Go live (or approves the pending review, after an update). Don't call its
fns before then; they aren't offered yet.

Commands that talk to a hub take `--hub <url>` and `--token <token>` (or `FNLOOM_URL`, `FNLOOM_TOKEN`, or the admin
account in `.env`). An installed package is code that runs as the hub's user: install only what you trust.

### Running it during development

Start the process by hand against a running hub: `FNLOOM_HUB=ws://127.0.0.1:4300/link npx tsx systems/<name>/server/main.ts`.
The first start waits for pairing (approve it in the hub's admin pages, or start it with `FNLOOM_PAIRING_TOKEN` from a
token an admin made); once paired it is installed and waits for review and Go live, like a system installed from the
chat. A system that runs under the hub (installed) restarts when it exits with `RESTART_CODE`, which
`running.restart(reason)` does for it. The fs system can edit a system's source and restart it, so an agent can add
fns to a system and see them live.

### Adding a new system to this repository

Besides the folder itself: add `{ "path": "systems/<name>" }` to the root `tsconfig.json` references (so
`npm run typecheck` checks it) and the folder to the root `package.json` workspaces (then `npm install`) if other
packages import it.
