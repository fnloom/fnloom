# Contributing to fnloom

Thanks for helping. Bug reports, fixes, new premade systems and docs are all welcome.

## Before you start

- For anything bigger than a small fix, open an issue first so we can agree on the approach.
- Security problems: don't open an issue. See [SECURITY.md](SECURITY.md).
- [`docs/architecture.md`](docs/architecture.md) explains how the code is laid out and the rules every part follows.
  System authors start with [`packages/sdk/AUTHORING.md`](packages/sdk/AUTHORING.md).

## Making a change

1. Node.js 22.21 or newer. `npm ci`, then copy `.env.example` to `.env` and set the admin account.
2. Keep each change focused, with tests. Behavior that can be checked without a browser gets a unit, component or
   API-level test; only layout, focus and real rendering get browser tests.
3. Run `npm run check` (manifest and docs checks, both typechecks, the full lint, every unit test with coverage). It
   must pass.
4. In the product's words (UI, docs, fn descriptions), use plain words a customer would use, US spelling, and call
   the things models call **fns**.

## Checks while working

The everyday scripts are the quick ones: `npm run typecheck`, `npm run lint` and `npm test` answer in seconds once
warm. `npm run check` runs the full versions (and `npm run build`, which releases run, the full typecheck), so run it
before you hand a change in.

| Script | What it checks | Time (8-core Windows machine) |
| --- | --- | --- |
| `npm run typecheck` | Every project, `.vue` files included, by TypeScript 7 (`tsc -b`, the Go compiler, incremental) with Vue's content mapper (Vue Language Tools 4). It reports everything `typecheck:stock` does, and a little more in templates (a `v-model` on a readonly field, an attribute an element or component doesn't have). | ~44 s from nothing; ~1.4 s with nothing changed; ~2 s after a change inside the hub; ~7 s after a change to a web page; ~44 s after a change to core's exports |
| `npm run typecheck:server` | TypeScript 7 over the projects without Vue only (core, sdk, hub, build, updater, cli and the systems without Vue pages; a `.vue` import is the SDK's shim). | ~37 s from nothing; ~2 s after a change inside the hub |
| `npm run typecheck:stock` | `vue-tsc -b` on TypeScript 5.9, every project: the typecheck `npm run check` and `npm run build` run. | ~7 min from nothing; 2.5–6 min after a change |
| `npm run typecheck:bridge` | Every project by the repository's vue-tsc on [typescript-native-bridge](https://www.npmjs.com/package/typescript-native-bridge) (tsgo's checker behind the classic API): the fallback if the content mapper (an alpha) misbehaves. Not incremental yet. | ~2.6 min, every run |
| `npm test` | The unit and web tests whose files import what changed since the last commit (`npm test -- main` for everything since `main`). A change to `package.json`, the lockfile or the Vitest config runs every test, and a change to a file most code imports (core's) runs most of them. | ~22 s for a file of the tasks system's server (6 test files); ~1.5 s with nothing changed |
| `npm run test:related -- <files>` | The tests that import the files given (for agents: the files they touched; it ignores a `package.json` change). | the same |
| `npm run test:full` | Every unit and web test (`npm run coverage`, which `npm run check` runs, is the same with coverage). The load tests (`*.load.test.ts`) run here with a small fixture. | about an hour |
| `npm run test:load` | The load tests at full size (a 50,000-file source listing, 20,000 events, 10,000 context items, the work queue under 16 consumers), one file at a time so each one's timings are its own. A new load test sizes its fixture with `loadSize(full, small)` (`packages/hub/src/testing.ts`). | ~2.5 min |
| `npm run lint` | ESLint with a cache per area (`node_modules/.cache/eslint`, by file content): a rerun lints only the files that changed. Name areas to lint only those: `npm run lint -- packages/hub scripts`. A type-aware rule's answer for an unchanged file isn't redone when a file it imports changes, so `npm run lint:full` stays the check. | First run as `lint:full` (the web app ~13 min, the hub ~3 min); after that ~3 s an area, ~8–10 s for an area with a changed file |
| `npm run lint:full` | ESLint with no cache, every area: the lint `npm run check` runs. | ~20–25 min (the web app ~12.5 min, the hub ~3 min) |

TypeScript 7, its Vue content mapper and the bridge are installed on their own in `tools/native-ts` (the first run
installs them); the repository's TypeScript stays 5.9, which vue-tsc, typescript-eslint and the editor use. Each
TypeScript 7 typecheck builds into a folder of its own (`.types-mapper/`, `.types-server/`, `.types-vue/`), so it never
makes `typecheck:stock` (`.types/`) start over. In a new worktree, the first run copies the main checkout's folder for
the same check when it has one, so it rechecks only what differs.

TypeScript 7 is stricter than 5.9 in a few places, and the code is written to pass both: an `Equal<…>` tells
`a?: T` from `a?: T | undefined` under `exactOptionalPropertyTypes` (assert the type the value really has), a generic
component's prop isn't narrowed by a `v-if` on its tag (use a type guard), and a deep `ref` of a large type can be
too deep to instantiate (use `shallowRef` for a value that is replaced whole). An HTML attribute Vue's element types
don't list is declared beside the code that uses it (`packages/web/src/html-attributes.d.ts`).

## Dev sign-in links

So nobody has to remember a dev hub's passwords, a dev hub takes sign-in links that sign a person in without one.
`npm run dev` prints one for the admin once the stack is up; make more with:

```sh
npm run dev:link                                  # the admin from .env, works 12 hours
npm run dev:link -- --email ada@example.com       # someone else on the hub
npm run dev:link -- --ttl 3d --to /chat/<id>      # works 3 days (7 at most), opens that page
npm run dev:link -- --revoke                      # a new key: every link made before stops working
```

It prints the link on this computer's LAN address (for a phone on the same Wi-Fi), localhost and https. It reads the
data folder (`FNLOOM_DATA`, `--data`) and port (`FNLOOM_PORT`, `--port`) from `.env`, and needs neither the password
nor the hub running.

- **The switch.** `FNLOOM_DEV_LOGIN_LINKS=true` (off by default; `npm run dev` and `npm run live` turn it on, an explicit
  value in `.env` wins; `fnloom start` never does). A release build, `FNLOOM_RUNS_ON=server` or `NODE_ENV=production`
  keeps it off whatever it says, with an error in the hub's log. While off, `/dev-sign-in` doesn't exist (404).
- **The link.** `/sign-in#dev=<token>`: in the fragment, so it never reaches a server log or a Referer, and the page
  removes it from the address bar first. The token is a JWE (`dir`, `A256GCM`) with the person's email, issued and
  expiry times, a unique id and the hub's id, encrypted with a key made once in the data folder (`dev-login.json`),
  so another data folder's link is refused. It works again and again until it expires; each use is a normal sign-in
  session. A person turned off is refused. `--revoke` rotates the key; sign-ins already open stay open.

## Sign your commits (DCO)

fnloom is licensed under the [Apache License 2.0](LICENSE), and contributions come in under the same license
(inbound = outbound). We use the [Developer Certificate of Origin](https://developercertificate.org/) instead of a
contributor license agreement: by adding a `Signed-off-by` line to each commit, you certify that you wrote the change
or otherwise have the right to submit it under the project's license.

```sh
git commit -s -m "Fix the run drawer's scroll on phones"
```

adds `Signed-off-by: Your Name <you@example.com>` using your git `user.name` and `user.email`. Pull requests with
unsigned commits can't be merged; `git commit --amend -s` or `git rebase --signoff main` fixes them.

## Pull requests

- Describe what changed and why, and how you checked it.
- Checks don't run automatically on pull requests from forks. A maintainer runs `npm run check` (and the end-to-end
  suites where the change needs them) before merging.
- Every push to `main` runs the test workflow (`.github/workflows/test.yml`, on the project's own runners): the checks
  `npm run check` runs, the unit and web tests in shards with their coverage merged and its floors checked, the load
  tests, the update tests and the desktop app's tests. A release runs only after it passes on the tagged commit.

## Editions

The public repository is fnloom's Personal edition: everything one person needs. Multi-person features (people and
group administration, single sign-on, seats) are part of fnloom Enterprise, which is sold separately and isn't in this
repository. The public code exposes extension points for them ([`docs/extending.md`](docs/extending.md)); changes to
those points are welcome here.
