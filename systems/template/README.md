# template system

TODO: say what this system offers and who it is for, in a sentence or two.

An fnloom system: a process that connects to the hub over WebSocket and adds fns, types, context and renderers.
`fnloom system new <name> --dir <parent folder>` made this folder from `systems/template`; everything still marked `TODO`
is a placeholder. It builds on its own, in any folder: it depends on `@fnloom/sdk` and `@fnloom/core` from npm, and its
`tsconfig.json` extends nothing.
The guide to every part of a system is `packages/sdk/AUTHORING.md` (in the chat: the `fs/system-authoring` context,
`/new-system`).

## Folder

| Path | What it is |
|---|---|
| `system.json` | the package manifest: name, version, description, link protocol, entries, instances. The one source of the name and version |
| `package.json` | npm dependencies (`@fnloom/sdk` at the hub's release) and scripts, for development only |
| `tsconfig.json` | the compiler options, all in this file, so the folder typechecks wherever it is |
| `shared/index.ts` | the contract: everything the system offers, with no implementation |
| `server/impl.ts` | the implementation of the contract, built from injected dependencies |
| `server/env.ts` | the tunables (`@ayepi/env`): hub URL, state folder, pairing token, and the system's own |
| `server/main.ts` | the process: builds the implementation and serves it to the hub |
| `server/link.test.ts` | tests over an in-memory hub (`FakeHub`) |
| `client/index.ts` | the renderers (Vue), optional |
| `client/ConfigForm.vue`, `client/config.ts` | an example config page on the SDK's config kit, for the example config (an address and a token); make it yours or delete it |

## Run it

```sh
npm install                                        # in this folder: @fnloom/sdk and the rest from npm
npm run typecheck                                  # tsc -b with this folder's tsconfig.json
npm test                                           # its tests (vitest)
FNLOOM_HUB=ws://127.0.0.1:4300/link npx tsx server/main.ts
```

Inside the fnloom repository (a folder under `systems/` listed in the root `package.json` workspaces), the root
`npm install` links the repository's own `@fnloom/sdk` and `@fnloom/core` instead.

The first time it connects, the hub has never seen the name, so the system waits to be paired: it prints a pairing
code and link (and a QR code). An admin opens the link, checks the code, fills in the config and approves. To skip
that, an admin makes a one-time token (Admin, Systems, Pairing token) and the system starts with
`FNLOOM_PAIRING_TOKEN=<token>`. It keeps its key in `FNLOOM_SYSTEM_STATE` (default `.harness/systems/template`, under
the folder it starts in), so later starts sign in on their own.

## Build, pack and install

```sh
fnloom system build .                              # typecheck, name check, bundle server and client into dist/
fnloom system pack .                               # hash every file and zip dist/ to template-<version>.zip
fnloom system install template-<version>.zip       # install on a running hub, which pairs and starts it
```

In the chat, fs/install_system takes this folder's path and builds it the same way. Both need `npm install` run here
first: the build takes `@fnloom/sdk` from this folder's `node_modules`.

Config lives in the hub (an admin sets it, checked against the contract's config type), never in a file here. An
installed system's data goes in the folders the hub gives it, outside this one, so upgrades keep it.
