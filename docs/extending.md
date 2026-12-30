# Extending the hub

An **extension** is a package that adds to a fnloom hub without the public code knowing it exists. The hub loads the
packages `FNLOOM_EXTENSIONS` names when it starts; each one plugs into the **extension points** below. The public
code defines the points and reads **capabilities**; it never asks which build it is, and it never imports an extension.

This page is the contract for an extension's author: every point, its interface, where it lives, and an example.

## Loading

- `FNLOOM_EXTENSIONS` is a comma-separated list of package names, resolved from the hub's own `node_modules`, or
  absolute paths to a module. Empty (the default) loads nothing. The operator sets it (an image, a service file); the
  npm package never does.
- Each module's default export, or its `extension` export, is a `HubExtension` (`packages/hub/src/extensions/index.ts`).
- At start, for each extension in order (`extensions/load.ts`):
  1. its settings (`env`) are set from the same sources as the hub's (`.env` under the environment) and parsed; a bad
     value fails the start with every problem listed, like the hub's own; a setting may not reuse a hub setting's name;
  2. its license is checked offline against the public key it carries;
  3. its points are registered (below).

```ts
// an extension package's entry, e.g. node_modules/example-audit/index.ts
import type { HubExtension } from '@fnloom/hub';
import { env } from '@ayepi/env';
import { z } from 'zod';

const settings = env({
  EXAMPLE_AUDIT_LICENSE: z.string().optional().describe('The license for example-audit.'),
  EXAMPLE_AUDIT_URL: z.url().describe('Where audit records are sent.'),
});

const extension: HubExtension = {
  name: 'example-audit',
  version: '1.0.0',
  capabilities: ['audit.export'],
  license: {
    publicKey: 'MCowBQYDK2VwAyEA…',   // the issuer's Ed25519 public key, carried by the extension
    token: (s) => (s.audit as { EXAMPLE_AUDIT_LICENSE?: string }).EXAMPLE_AUDIT_LICENSE,
  },
  env: { audit: settings },
  events: ({ capabilities, settings: parsed }) => ({
    'auth.signed-in': async (event) => {
      if (!capabilities.has('audit.export')) return;
      await fetch((parsed.audit as { EXAMPLE_AUDIT_URL: string }).EXAMPLE_AUDIT_URL, { method: 'POST', body: JSON.stringify(event) });
    },
  }),
};

export default extension;
```

## Capabilities

`Capabilities` (`@fnloom/core`, `capabilities.ts`) is the one set every part reads: `has(name)`, `list()`, `seats`,
`notices()` and `view()`. The hub has it as `hub.capabilities`; the web app reads it at `GET /api/hubCapabilities`
(signed in). What modules and extensions are given is a read-only view: it can't check licenses again, so nothing
but the loader (with the hub's clock) changes what is on.

- **Names** are `<area>.<feature>`, lower case and dot-separated. Families share an area: `store.<dialect>`,
  `files.<backend>`, `queue.<backend>`, `sso.<protocol>`. `KNOWN_CAPABILITIES` lists the ones fnloom itself reads:

  | Capability | Turns on |
  |---|---|
  | `people.manage`, `groups.manage` | more than one person; groups of people |
  | `sharing.people` | sharing with named people and groups |
  | `sso.oidc`, `sso.saml`, `scim.provision` | sign-in protocols; provisioning by a directory |
  | `audit.export` | the audit log and its export |
  | `audit.systems` | what systems record (`ctx.audit`) kept in the audit log; without it `ctx.audit` answers `recorded: false` |
  | `telemetry.export` | metrics and logs exported to a collector |
  | `model.policy`, `redaction.personal`, `retention.policy` | model policy, personal-information redaction, retention |
  | `marketplace.public`, `marketplace.private` | the public index; a private marketplace |
  | `store.sqlite`, `store.postgres`, `store.sqlserver` | store drivers |
  | `files.local`, `files.s3` | files stores |
  | `queue.store`, `queue.shared` | job queue backends |

  Any other well-formed name is allowed, so an extension can define its own.
- **The public build** (`PERSONAL_CAPABILITIES`) is one person (`seats` 1) with `store.sqlite`, `files.local`,
  `queue.store` and `marketplace.public`.
- **Notices** are the licenses' (`extension` names the extension) and the hub's own (no `extension`): a hub for one
  person that has other people says so (below).
- **An extension turns on only what its license grants**: the capabilities it lists (`HubExtension.capabilities`)
  that a valid, unexpired license also lists. The seats are the largest a valid license gives.

## One person or several

The public build is for one person, the hub's **owner** (the first account made at first start). `PeopleRules`
(`access/people.ts`, in `@fnloom/hub/extend`) is what the public code keeps to while the people capabilities are off:

- **The owner** is kept in a hub option (`HUB_OWNER_OPTION`), written as the first account is made; a hub from before
  has it found once by the old rule (the first account given a password, else the first person) and then kept. On a
  one-person hub a turned-off owner is turned back on at start (`keepOwnerOn`).
- **Signing in:** only the owner, until `people.manage` is back on. Another person whose password is right is refused
  with a plain reason (`ONE_PERSON_SIGN_IN`); `signInWith` refuses them too, rolling back whatever its link wrote. Their
  sessions end (`endKeptSessions`: removed, and `access.ended` ends their live events) at start, when the
  `license.check` job finds the capabilities changed (it also publishes `capabilities.changed`), and at their next
  call or refresh. A hub MCP bound to them runs nothing, and none can be bound to them.
- **Naming no one:** what a person or model reads never names the people the hub keeps (`shownActors`): the actors
  and actor settings lists, the people and groups lists (`hub/query`), pickers, and the context group tree show only
  the owner of the people, and groups only with `groups.manage`.
- **Naming others:** a budget's or priority rule's level, a policy's subject or approver, an actor setting, a context
  group's rules or owner, an item's owner, a Vault entry's rules, a connection's or a thing's sharing: naming another
  person needs `people.manage`, a group `groups.manage`, and sharing with them also `sharing.people`. Refused with
  403 `PEOPLE_OFF` and the reason in words. Agents, systems, MCP clients and the hub are always fine. A revert never
  puts back an owner refused now, and undoing a turn keeps the owner an item has. `access/actor-fields.test.ts` keeps
  a reviewed list of every web and link endpoint that takes an actor's id, with how each is gated.
- **Who-can-see controls:** `accessInfo.multiUser` is true only with `people.manage` and more than one person who can
  sign in; `UiVisibility` offers "Me and chosen people" only with `sharing.people` (a `shared` rule it already has still
  shows).
- **A hub that already has other people** (made before, or by an extension that is gone) keeps them and everything
  they made: nothing is removed. It logs `people.one-person` at start, and `GET /api/hubCapabilities` carries a notice
  for the admin's banner. Turning the extension back on (with its license) lets them sign in again.

## Licenses

A license (`@fnloom/core`, `license.ts`) is one line, `fl1.<payload>.<signature>`:

- `payload`: base64url of the JSON `{ customer, seats, capabilities, issued, expires }` (`issued` and `expires` are
  ISO 8601 date-times);
- `signature`: base64url of the Ed25519 signature of the UTF-8 bytes of `fl1.<payload>`.

The public key is the extension's (`HubExtension.license.publicKey`: 32 raw bytes in base64 or base64url, or an SPKI
PEM block); fnloom's public code carries no key. `verifyLicense` checks it with WebCrypto, offline. The issuer signs with
`signLicense(payload, privateKey)`.

- **Issued in the future** (past five minutes of clock drift, `LICENSE_CLOCK_SKEW`): refused.
- **No license, a forged one, another key's:** nothing is turned on; it is logged (`license.problem`) and becomes a
  notice (`capabilities.notices()`) the admin's banner shows.
- **Expired:** the same, with the date: "example-audit's license for Example Co expired on …, so audit.export are off."
  The hub checks licenses again every hour (the `license.check` job), so one that expires while it runs turns its
  capabilities off then.

**The trust model.** Each extension carries its own public key, and a license is checked against that key. So the
signature proves the license came from whoever holds the extension's private key; it doesn't make an extension
trustworthy. The operator trusts what they list in `FNLOOM_EXTENSIONS`: an extension runs in the hub's process with the
hub's rights, can register any point, and could carry a key of its own making. That is the same trust as installing any
package into the hub's `node_modules`. An enterprise build should:

- pin its license key in its own code (a constant in the extension package, never read from a setting or a file a
  customer can change), so a license signed with any other key turns nothing on;
- ship as a signed image (or a lockfile-pinned package with integrity hashes), so the extension package itself, and
  with it the key, can't be swapped;
- keep the private key with the license issuer only.

## Settings › License: a license entered on the hub, and what it comes with

An admin (the owner on a personal hub) can enter a license in **Settings › License** instead of a setting: pasted, or
read from its file (`extensions/hub-license.ts`, the `hubLicense` web API slice). It works the same in the browser
and the desktop app, on a personal hub too.

- **Kept** in the data folder, `<FNLOOM_DATA>/extensions/license.json`, so it outlives restarts and updates. Entering
  one checks it against the issuers this hub trusts (`ISSUER_KEYS` in `hub-license.ts`, plus `FNLOOM_LICENSE_KEYS`:
  a key there is trusted as fully as fnloom.com's, for licenses, for the packages installed, which are code the hub runs,
  and for lists of licenses taken back, so add only an issuer you trust that far);
  text that isn't a license, or one no trusted issuer signed, is refused. The page shows who it is for and, when the
  license carries them (`LicenseDetails` in `@fnloom/core`: fields fnloom shows but never acts on), its edition, people
  limit and the end of its updates, and whether it is good, ended, refused or taken back.
- **Given to extensions**: `license.token(settings, entered)` gets the entered license as its second argument, and
  `ExtensionContext.enteredLicense()` reads it. An extension's own setting should win over it (the page says so when one
  is set). When the license it gives ended, was refused or was taken back, the hub also asks `token({}, entered)` (no
  settings) and uses that license when it is good, so a stale setting never hides a good entered license (read the
  own setting without requiring the others to parse, so no settings gives the entered one). Entering or removing one
  checks the licenses again at once, so a loaded extension follows it.
- **Installing what it comes with.** The page asks the license's issuer, at `FNLOOM_LICENSE_SERVICE`
  (default `https://fnloom.com/api/pro`), what it offers: `GET <service>/releases` with `Authorization: Bearer
  <license>` answers each release's `version`, `released` day, `file`, `sha256`, the fnloom versions it runs on
  (`fnloom`, a range like `>=0.9.0 <0.10.0`), whether the license `covered` it, and the issuer's `signature` over those
  fields (`releaseMessage`, `ExtensionRelease` in `@fnloom/core`). What the license covers the hub works out itself,
  from each release's signed `released` day and the license's `updatesUntil` (the issuer's `covered`, which isn't signed,
  can only take a release away). The hub picks the newest release the license covers
  that runs on this fnloom and that a trusted issuer signed, downloads it from `GET <service>/download/<version>` (the
  license as the bearer again), checks its SHA-256, and unpacks it into
  `<FNLOOM_DATA>/extensions/packages/<name>@<version>`. The package is a `.tgz` whose `package/package.json` names the
  module to load in `fnloom.extension`; it carries its own dependencies, and every library it shares with the hub
  (`zod`, `@ayepi/*`, `@fnloom/*`) resolves to the hub's own copy (a resolve hook for the packages' folder).
  `installed.json` lists what is installed; an install replaces an earlier version of the same package.
- **Loading** at start: after the extensions `FNLOOM_EXTENSIONS` names (which win on a name both load). A package whose
  `fnloom` range doesn't include the running version is skipped, and the page says why: a license's updates cover the
  releases out by their end, so a newer fnloom runs without it until the updates are renewed and the release for it is
  installed. One that fails to load never stops the hub.
- **The release day.** fnloom's release packing writes the release's day into every shipped `package.json`
  (`released`, `YYYY-MM-DD`: the day of the commit packed, or `--released`); `HUB_INFO.released` (in
  `@fnloom/hub/extend`) reads it, and a checkout has none. An extension whose license covers releases until a day
  compares it, and counts a hub without one as covered.
- **Starting again.** After an install the hub asks its launcher (`fnloom start`, the desktop app) for the short stop an
  update uses (`instance.start` with the same runtime: the hub stops, starts again, and is kept once ready). A hub
  without a launcher says to start it again by hand.
- **Licenses taken back.** Licenses are checked offline, so a refunded one would keep working. While online, the hub
  fetches its issuer's signed list of licenses taken back, `GET <service>/revoked` (`{ list: "rv1.<payload>.<signature>" }`,
  `RevocationList` in `@fnloom/core`: the ids the issuer gave them, `licenseId`, and the SHA-256 of their text), at most
  once a day (30 seconds after a start, then with the hourly `license.check` when a day has passed) and when an admin
  presses **Check again**. The request sends nothing: no license, no id, nothing about the hub. The list is checked
  against the trusted issuers and kept in `revocations.json`; a list issued before the one in use is refused, so an
  old copy served again can't bring a license back; a license on it, entered or set, turns nothing on, with a
  notice saying it was taken back. Offline, or the service unreachable, the last list stands and nothing turns off
  (fail open). `FNLOOM_LICENSE_REVOCATIONS=false` turns the check off.

## The points

Each point lives beside the code it extends. Factories that take an `ExtensionContext` get `{ hub, capabilities,
settings, log, enteredLicense, licenseRevoked }`: `hub` is every service, read inside methods (modules are built on
first use), `settings` are the extension's own, parsed, by slice name, `enteredLicense()` is the license entered in
Settings › License (above), and `licenseRevoked(token)` says why its issuer took a license back, if it did.

### Modules (`modules`, `replaceModules`)

- `modules: { [name]: (context: ModuleContext & ExtensionContext) => ModuleBuild }` adds a module, built after the
  hub's own. Its `hooks` (`work`, `links`, `installed`) run with theirs; its `linkPlugins` are served on the system
  link.
- `replaceModules: Partial<HubModules>` replaces a hub module's factory (`boot/modules.ts`), the store's included.
  Two extensions replacing one module: the last wins, with a warning.

```ts
modules: {
  retention: ({ hub }) => ({ services: {}, hooks: { work: { up: async () => { /* start */ } } } }),
},
```

### Store driver (`storeDrivers`)

`StoreDriver` (`store/driver.ts`) is the dialect seam: the store's tables, list and record queries and migrations
are Kysely over the driver's connection (`store/driver-store.ts`); the driver gives what Kysely doesn't translate.
`FNLOOM_STORE` names the driver (default `sqlite`); it needs `store.<name>` on.

```ts
interface StoreDriver {
  readonly name: string;                 // FNLOOM_STORE: 'postgres'
  readonly capability: CapabilityName;   // 'store.postgres'
  readonly sql: StoreSql;                // the SQL the dialect writes its own way
  connect(options: StoreOptions): Promise<StoreConnection>;
}
interface StoreSql {
  readonly columnTypes: Record<ColumnKind, ColumnType>;   // text, integer, real, bool, json: text/integer; text/bigint/jsonb; nvarchar(max)/bigint/bit
  cell(value: FilterValue, json: boolean): FilterCell;    // how a filter value compares with a column, or (json) with a value inside JSON (SQLite: booleans as 1 and 0; Postgres: jsonb)
  jsonValue(column, path): RawBuilder;                    // json_extract; ->> / #>>; JSON_VALUE
  jsonText?(column, path): RawBuilder;                    // optional: the value as plain text, a string unquoted (Postgres: #>>); absent: the JSON value cast to text
  readonly clusterByKey?: RawBuilder;                     // optional: ends a `create table` kept in key order with no row id (SQLite: without rowid)
  anyElement(column, path, match): RawBuilder<SqlBool>;   // exists over json_each; jsonb_array_elements; OPENJSON
  listHas?(column, path, values, 'any' | 'all'): RawBuilder<SqlBool>;  // optional: the JSON array holds any / all of these texts (Postgres: ?| / ?&); absent: anyElement per value
  containsText(value, needle, json): RawBuilder<SqlBool>; // case-insensitive contains: instr(lower(..)); strpos(lower(..)); charindex
  columns(db, table): Promise<Set<string>>;               // pragma_table_info; information_schema.columns
  order(value, 'asc' | 'desc'): RawBuilder;               // absent values first ascending, last descending: nulls first/last; SQL Server's default
  caseless?(value, json): RawBuilder;                     // optional: the value as a list sorts it, text without regard to case, others as they are (SQLite: collate nocase); absent: lower() on a text column
  concat(a, b): RawBuilder;                               // a || b; a + b or concat()
  upsert(db, { table, key, rows, conflict }): Promise<bigint>;  // on conflict do nothing / do update; merge
  generatedKey(column): ColumnDefinitionBuilder;          // integer primary key; generated always as identity; identity(1,1)
  jsonIndexValue?(column, path): RawBuilder;              // optional: jsonValue as an index expression, constants only (SQLite: json_extract("col", '$.path'))
  indexColumn?(value): RawBuilder;                        // optional: one index column as the store's order walks it (Postgres: nulls first)
}
interface StoreConnection {
  readonly root: Scope;                        // the connection and transaction model: its Kysely dialect, transactions,
                                               // savepoints, and `exclusive` (work nothing else may interleave with)
  text(scope): TextIndex;                      // FTS5; tsvector + GIN; full-text catalogs
  vectors(scope): VectorIndex;                 // sqlite-vec; pgvector; SQL Server's vector type or another store
  ports(scope): AyepiPorts;                    // the work queue, key/value, pub/sub and rate store; `bus` too, when several
                                               // hubs can share the database (their live events cross on it)
  migrateIndexes(scope): Promise<{ embedders; rebuiltVectors }>;   // the indexes' own tables (FTS5's virtual table, vec0 tables)
  optimize?(): Promise<void>;                  // optional: the planner's statistics after migrate (SQLite: PRAGMA optimize)
  backup?(file): Promise<void>;                // optional: copy the whole database to a file while it runs (SQLite: VACUUM INTO)
  dataQuery?: DataQueryPort;                   // optional: the hub data query's reads (below); absent: the hub says its store can't run queries yet
  close(): Promise<void>;
}
```

**The hub data query's reads.** `dataQuery` (`DataQueryPort`: `dialect`, `read(statement, limits)`) runs one statement
the hub wrote with `@aeye/query` in the port's `dialect` (`sqlite` or `postgres`) over the `records` table. A driver
runs it read only (a statement that would write is a `StoreError('not-a-read')`), stops it past `limits.deadline`
(`StoreError('timeout')`), keeps at most `limits.maxRows` rows, binds its params, and answers cells as JSON. Inside
`actingAs` it reads as that person, so a database that keeps rows apart by person applies its rules too; a system
outside a run reads as the hub. SQLite: a statement it marks read-only, read row by row against the deadline.
Postgres (Enterprise): a `READ ONLY` transaction with `statement_timeout`, as the person's reader role under
row-level security.

**Who reads.** The hub makes the reads it does for a person (every list, their own records) inside `actingAs`, and a
driver reads `acting()` when it hands out a connection; transactions and writes are always the hub's, and the hub's own
work inside a person's read (working out their access scope, a model call's bookkeeping) leaves it with `actingAsHub`.
A driver that keeps rows apart by person writes its policies from fnloom's own access rules, exported as SQL that
reads the viewer from the connection instead of bound values (`ViewerClaims`): `contextVisible`, `contextGroupVisible`,
`resourceVisible`, `fileUseVisible`, `typeVisible`, `vaultEntryVisible`, `sessionVisible` and `ownSessionsOnly`.

**Several hubs on one database.** An update can start the new version beside the old one, and a cluster runs
replicas, so a driver's ports must work across processes: `setIfNotExists` atomic (scheduled job firings, run
hand-overs and named leases are claims on it), the queue leased, and `ports(scope).bus` a pub/sub every process sharing
the database hears (absent when the database has one process: live events then stay in it). SQLite's are, with
`FNLOOM_PUBSUB_POLL` above 0.

**Backups.** Before a new version's migrations change the database, the hub copies it to `<FNLOOM_DATA>/backups`
when the driver has `backup`. A driver without one (a database the deployment backs up itself, such as Postgres with
its own snapshots) is skipped, and the hub logs `store.backup.skipped`; back the database up before you install a new
version.

Everything else is the store's, written once in Kysely over `StoreSql`: the hub's tables (`store/table.ts`,
`store/query.ts`: filters, `is distinct from`, cursors), list and record queries (`store/lists.ts`, `store/records.ts`),
migrations (`store/migrate.ts`: tables, columns and indexes from the row schemas, the `_tables` meta table) and the
bookkeeping tables' DDL (`store/auxTables.ts`). SQLite's own parts are the driver's: its connection, the
immediate-transaction dialect and the gate (`store/sqlite-connection.ts`), its SQL (`store/sqlite-sql.ts`), FTS5
(`store/text.ts`) and sqlite-vec (`store/vectors.ts`).

**Indexes on values inside JSON.** Some lists filter on a field inside a JSON column (a context item's origin,
`/command`, `inject`). The store declares those paths (`TABLE_JSON_INDEXES` in `store/schema.ts`, and an extension
table's `jsonIndexes`), and `migrate` makes each as a partial index (`where … is not null`) on the expression the driver's
`jsonIndexValue` gives, named with a hash of its definition. The planner uses it only when the filter's expression is
the index's: SQLite writes the path into both as a constant; Postgres matches its bound values when planning. A driver
without `jsonIndexValue` makes none, and those filters read every row. Equality, `in`, bounds and "has a value" use
them; `contains` (any case, anywhere in the text) and a field read with an `absent` value (`coalesce`) can't.

**Filters on lists.** A list field (a context item's tags, a stored type's `categories: text[]`) takes the list
operators beside its type's: `has` one value, `hasAny`, `hasAll`, `hasNone` of several (`LIST_OPS`, `core/query.ts`),
comparing whole values exactly. The store writes them once over `StoreSql` (`listFilterSql`, `store/lists.ts`): with
`listHas` when the driver has it and every value is text, else with `anyElement` (`hasAll` one `exists` per value).
SQLite has no `listHas`. A Postgres driver answers them from a GIN index on the `jsonb` value with
`(column #> path) ?| array[…]` (any) and `?&` (all); it may answer null for a missing array (the store wraps `hasNone`
in `coalesce`). Inside the `anyElement` subquery, refer to the outer column qualified (`records.value`): a bare
`value` is the element's own on SQLite (`json_each`'s column).

SQLite (`store/sqlite.ts`, `sqliteDriver`) is the public driver. The store's tests open their stores through
`openTestStore` (`store/fixtures.ts`), which uses the driver `FNLOOM_TEST_STORE_DRIVER` names among the ones
registered with `registerTestDriver` (SQLite by default), so a driver package runs the same tests against its database;
the hub's shared test store (`testStore`, `testing.ts`) opens on it too. A driver over the network registers it with
`busy` (whether a statement is still waiting for its answer), and the tests' `settle` then waits for its answers as
SQLite's come at once. A driver package imports the seam's types
(`StoreSql`, `StoreConnection`, `Scope`, `Db`, the index and port interfaces) and the helpers it shares with SQLite's
(`queryWords`, `vectorTable`, `similarity`, `chunks`, `WITHIN_CHUNK`, `StoreError`, `PORT_PREFIX`, `DriverStore`) from
`@fnloom/hub/extend`, and `registerTestDriver` and `openTestStore` from `@fnloom/hub/extend/testing`.

### Files store (`filesStores`)

`FilesBackend` (`resources/storage.ts`): `{ name, capability, open(options: ContentFilesOptions): ContentFiles }`,
where `ContentFilesOptions` is `{ at, dir, database, store?, busyTimeout, clock, onError? }` and `ContentFiles` is
`{ files: FileStore, close(): void }`. `FNLOOM_CONTENT_AT` names it: the public `files` (under the data folder) and
`database` (`resources/sqlite-files.ts`, a table in the hub's SQLite file, so it is refused unless `FNLOOM_STORE` is
`sqlite`), both `files.local`. Anything giving an `@ayepi/files` `FileStore` works: S3-compatible storage through `@ayepi/files`.

### Job queue backend (`queueBackends`)

`QueueBackend` (`execution/queue-backends.ts`): `{ name, capability, open({ store, settings, log }): { ports, close? } }`,
where `ports` are the `@ayepi/work` queue, key/value store and pub/sub plus a rate store (`AyepiPorts`).
`FNLOOM_QUEUE` names it; the public `store` (`queue.store`) is the store's own ports. The hub's run and model-call
queues run on it, with the Vault's guard in front of every job, and so do the workers' tasks (`worker.cpu`).

Every item is pushed with its run's priority rank (urgent 3, interactive 2, normal 1, background 0) and tags
(`type:<work>`, and for a run's work `run:`, `root:`, `session:` and `actor:`; `execution/queue-tags.ts`). A backend's
queue should lease by priority, so every hub takes chat work before background work, and remove queued items by tag,
so deleting a chat or stopping a run takes its waiting work off the queue on every hub. A queue that can't remove by
tag still works: those runs are then cancelled one by one.

### Identity providers (`identityProviders`)

`IdentityProviderFactory` (`api/identity-providers.ts`): `(context: IdentityContext) => IdentityProvider`. The public
provider is `password` (local sign-in); OpenID Connect, SAML and SCIM are an extension's.

```ts
interface IdentityContext {
  auth: Pick<Authenticator, 'signInWith'>;   // sign the person in
  handoffs: Pick<SignInHandoffs, 'issue'>;     // hand the session to the browser that started the sign-in
  store; log; clock; settings;                 // the hub's (settings.hubEnv.FNLOOM_URL is where providers send people back)
  capabilities: Capabilities;
  extensionSettings: Record<string, object>;   // the extension's own settings, by slice
}
interface IdentityProvider {
  name: string;                                // unique: 'oidc', 'saml'
  capability?: CapabilityName;                 // left out while it is off
  routes?: FileRoute[];                        // a start and a callback, a SAML consumer, SCIM endpoints
  options?(): SignInOption[];                  // sign-in page buttons: { id, label, href } (setup's signInOptions)
  takesOverPasswords?(): boolean;              // then only the owner signs in with a password (break-glass)
}
```

- **Signing a person in:** `auth.signInWith(link, device)`, where `link(store)` runs in one store transaction and
  answers `{ user }` (found, made or synced as the provider decides) or `{ refused: reason }`. The hub opens the
  session, refusing a person turned off or anyone but the owner on a one-person hub, and publishes `auth.signed-in`
  (`method: 'external'`) or `auth.sign-in-refused`. Any refusal rolls the transaction back, so nothing the link wrote
  is kept. **The hub trusts the link:** it never checks who the person is. The provider must verify the identity
  itself (an ID token's signature, issuer, audience and nonce; a SAML assertion's signature) before its link names
  anyone, and must never sign someone in from what the browser alone says.
- **Handing the session over:** `handoffs.issue(tokens, next)` keeps the tokens under a one-time code and answers the
  redirect (`/sign-in?next=…#signin=<code>`) and a signed httpOnly cookie on the redeem endpoint's path (`setCookie`
  writes it). The sign-in page swaps the code once, within a minute, and only with that cookie (`redeemSignIn`).

A provider answers its own HTTP routes, and its provisioning endpoints go in its routes or an API slice. The list is
`hub.api.signIns`.

### Model-call hooks (`modelCallHooks`)

An ordered chain around every model call of every modality (`execution/model-hooks.ts`). The built-ins have fixed
places: `vault.mask` (100), `budget` (200: the hold before, the settlement after), `records` (300: the model call and
interaction records). An extension's hook:

```ts
interface ModelCallHook {
  readonly name: string;
  readonly order?: number;   // between 100 and 200 (default 150: after the mask, before the hold) or above 300; never before the mask
  before?(call: ModelCallView): undefined | { refuse: string } | Promise<…>;   // change call.request in place, or refuse
  after?(call: ModelCallView, end: ModelCallEnd): void | Promise<void>;       // record
}
```

`ModelCallView` has the modality, the request, the model, the estimate, and the run, person, system, fn, session and
purpose. A refused call fails with `ModelCallRefused` (the reason in it); refused before the hold, nothing is held or
recorded; after the records opened, it is recorded as failed with the reason. After hooks run once the built-ins have
settled the call; one that throws is logged. Example: a policy that allows only some models for a group refuses in
`before`; a redaction hook rewrites `call.request.messages`.

### Default models per person (`modelDefaults`)

`modelDefaults: [(context) => ({ name, choose({ actor }) })]` (`execution/model-defaults.ts`): when a person's chat or
run has no model chosen (none on the chat, none on its agent fn), the hub asks each default in the order they were
added, for the person it is for; the first that answers a `ModelChoice` (a model, a category or automatic selection)
wins, and without one the `chat` role decides as before. A choice made on the chat or the agent fn always wins. A
default that throws is logged (`model.default.failed`) and skipped. Example: a model policy's default model per
group. A default only chooses; a model-call hook still decides whether the call may go out.

### Key sign-ins (`keySignIns`)

`keySignIns: [(context) => ({ name, prefix, capability, verify(key, { endpoint, from }) })]` (`api/key-sign-ins.ts`):
long-lived keys automation calls the web API with (a service account's, say). A bearer token in the `Authorization`
header that starts with a key sign-in's `prefix` (letters and digits ending in `_`, so never a JWT; prefixes may not
overlap) goes to its `verify`, never to the JWT check, and only while its `capability` is on (else 401). `verify`
answers `{ user, scopes, key }` (the account the call runs as, the endpoint names it may call with `*` patterns, the
key's id) or nothing (401). A call outside the scopes is refused (403) before any handler runs, and so is every call
of the sign-in slice (`me`, `signOut`, …): a key is never a sign-in. The account is read again from the hub's records
on every call (turned off, or kept out on a hub for one person: 401; its role as stored, not as `verify` said). A
prefix may not start with `ey` (every JWT does). Keys are never read from a URL, can't make sign-in tokens, and open
no live events. Making, hashing, showing once, revoking, last-used
times and seats are the extension's.

### MCP sign-ins (`mcpSignIns`)

`mcpSignIns: [(context) => ({ name, prefix, capability, verify(token, mcp), resourceMetadata?(mcp) })]`
(`mcp/sign-ins.ts`): a person connects an outside AI app to a hub MCP as themselves (the MCP authorization spec's
OAuth, say) instead of with the MCP's secret. A bearer on `/mcp/<slug>` that starts with a sign-in's `prefix` (letters
and digits ending in `_`, never `ey`, never the hub's own `hmcp_`; prefixes may not overlap) goes to its `verify` alone,
and only while its `capability` is on (else 401). `verify` answers `{ person, label }` or nothing (401); each tool call
then runs as that person (their visibility, budgets, approvals and records), the MCP's actor the caller, `label` (the
app they signed in with) the run's `via`, and the person is read again on every call (turned off, or kept out on a hub
for one person: refused). A missing or refused bearer's 401 challenge names the first `resourceMetadata(mcp)` a sign-in
that is on gives (`resource_metadata`, RFC 9728), so a client finds where to sign in. The MCP's rules still decide what
it offers, and its tool list is the one its own person sees. Issuing tokens, the OAuth endpoints and metadata (with
`routes`), consent and revocation are the extension's.

### Tables of its own (`tables`)

An extension declares its own tables with `extensionTable(extension, table, { row, key, indexes?, jsonIndexes? })`
(`store/extension-tables.ts`, from `@fnloom/hub/extend`) and lists them in `tables`. Each is made like a hub table:
`migrate` makes it on start, adds a column for a new field and makes or drops indexes as the declaration changes, on
every driver (SQLite, or the one `FNLOOM_STORE` names). Its name in the database is `x_<extension>_<table>` (no hub
table starts with `x_`); the load refuses a table named for another extension.

```ts
const WordRow = z.object({ word: z.string(), entry: z.number().int() });
export const WORDS = extensionTable('example-audit', 'words', { row: WordRow, key: ['word', 'entry'], indexes: [['entry']] });
export const extension: HubExtension = { name: 'example-audit', version: '1.0.0', tables: [WORDS] /* … */ };

// in a module or a job: a Table, as `store.table(name)` gives for the hub's tables
await context.hub.store.tx(async (tx) => {
  await tx.extensionTable(WORDS).putAll(words.map((word) => ({ word, entry })));
});
const page = await store.extensionTable(WORDS).find({ where: { entry: { gte: 100 } }, order: [['entry', 'desc']], limit: 50 });
```

`store.extensionTable(table)` is a `Table` with the hub's own semantics: `get` by key (a one-field key's value, or the
key fields by name), `find` with filters, an order and a cursor, `count`, `totals`, `insert`/`put`/`putAll`/`update`,
`remove` and `removeWhere`. Every row is parsed with the row schema on the way in and out. Inside `store.tx` it commits
or rolls back with everything else. Its rows are in the hub's backups and on the database every hub of a cluster shares.
Changing a field's kind (a string to an object) is refused while the table holds rows, as for the hub's tables.

### Rows in the hub's database (`extensionRows`)

For a few rows that need no columns of their own (a state mark, settings) the hub has one table extensions share,
`extensionRows` (core's `extension-rows.ts`): `{ extension, collection, id, at, data }`, keyed by extension, collection
and id and indexed by extension, collection and time (and id), with `data` a JSON object. Read and write it through
`context.hub.store` like any table (`table('extensionRows')`, inside `store.tx` to commit with other changes), and list
it with `store.lists.find` naming fields inside `data` by path (`{ column: 'data', path: '$.event' }`) to filter, sort
and search in the database. Keep to your extension's name in `extension`. A collection that grows large, or that is
filtered on its fields, belongs in a table of its own: each field is a column there, filters and orders use its
indexes, and its rows don't carry the extension's and collection's names in every row and index entry.

### Auditable events (`events`)

`AUDIT_EVENTS` (`bus.ts`) is a stable list; names and fields only grow:

| Event | When | Fields |
|---|---|---|
| `auth.signed-in` | a person signed in (a password, a provider, or making the first admin) | `user`, `method` (`password`, `external`), `device`, `from` (the client's address, when known) |
| `auth.sign-in-refused` | a sign-in was refused | `method`, `reason`, `from` |
| `auth.password-changed` | a person changed their own password (Settings › Account) | `user`, `signedOut` (how many of their other devices it signed out), `from` |
| `admin.action` | an admin-only web API call succeeded, in any slice | `by`, `endpoint`, `read` (it only read; `api/web/admin-actions.ts`), `from` |
| `permission.changed` | who may see or do what changed | `by`, `change`: `sharing` (`target`, `owner`, `visibility`, `with`), `role` (`user`, `role`, `disabled`), `membership` (`group`, `user`, `member`), `context-group` (`group`, `action`) or `chat` (`session`, `owner`, `user`, `access`: `view`, `send` or `none`; `title`, and the person's `name` and `email`) |
| `vault.used` | a Vault entry was used, refused, revealed or changed | `use` (its audit row, no value) |
| `model.call` | a model call ended, or a hook refused it | `call` (absent when refused before its records), `modality`, `provider`, `model`, `status` (`done`, `failed`, `aborted`, `refused`), `cost`, `tokens`, `run`, `purpose`, `refused` |
| `mcp.call` | an MCP client called a fn | `mcp`, `fn`, `actor`, `run` or `refused` |
| `context.decision` | context proposals decided, or items' status set | `by`, `on` (`proposals`, `status`), `decision` (`accept`, `reject`, `approve`, `hide`, `restore`, `confirm_removal`), `items` |
| `worker.joined` | a worker joined: one of the launcher's on this machine (`local`), or another machine (`remote`) with a token or key | `worker` (its name), `id`, `placement`, `identity` (`local`, `key:<fingerprint>`, `token:<id>`, `pool:<name>`), `pools`, `version`, `address` |
| `worker.left` | a worker's connection closed | `worker`, `id`, `placement`, `identity` |
| `worker.refused` | a worker was refused (a wrong token or key, an old protocol, too many tries from its address) | `id`, `placement`, `why`, `address` |
| `worker.task.poisoned` | a task ended its worker twice and is not tried again | `task`, `item`, `pool`, `error`, `run` |
| `worker.task` | a worker task finished (metering) | `task`, `pool`, `ranOn` (`worker`, `hub`), `worker`, `placement`, `wallMs`, `cpuMs` (on a worker), `bytesIn`, `bytesOut`, `run` |
| `record.refs` | a record's removal cleared the declared refs other records held to it, or was refused because records name it (`RecordStorage.refs`) | `type`, `id` (the removed record), `outcome` (`cleared`, `refused`), `refs` (each `type`, `field` and how many `records` it cleared), `reason` (refused), `by`, `bySystem`, `run` |
| `source.audit` | a context source was created, changed, synced, re-evaluated, paused, resumed, rolled back or removed; a person included or excluded files; or files were removed | `id`, `source`, `at`, `by`, `action`, `path`, `note` (one line) |

Pairing a system (a phone scanning its code, an admin approving it) signs no person in: the admin's approval is an
`admin.action`.

`events: (context) => ({ 'auth.signed-in': (data) => … })` subscribes; a listener that throws is logged.

### Telemetry (`telemetry`)

- **Metrics** (`telemetry/index.ts`): `HUB_METRICS` is the contract of names, types and labels dashboards and
  alerts are written against; label values are bounded (never ids, never anything a person authors: runs of the fns
  a person saved share `fn="llm:saved"`).

  | Metric | Type | Labels |
  |---|---|---|
  | `fnloom_info` | gauge | `version` |
  | `fnloom_runs_total` | counter | `system`, `fn`, `status` |
  | `fnloom_run_duration_seconds` | histogram | `system`, `status` |
  | `fnloom_model_calls_total` | counter | `provider`, `model`, `modality`, `status` (`refused` too) |
  | `fnloom_model_cost_usd_total`, `fnloom_model_tokens_total` | counter | `provider`, `model` |
  | `fnloom_queue_depth`, `fnloom_queue_dead_letters` | gauge | `queue` |
  | `fnloom_http_requests_total` | counter | `route`, `method`, `status` (`2xx`…) |
  | `fnloom_http_request_duration_seconds` | histogram | `route`, `method` |
  | `fnloom_systems_connected` | gauge | |
  | `fnloom_event_loop_delay_seconds` | gauge | `quantile` (`0.5`, `0.99`, `1`: the last minute's median, 99th percentile and most) |
  | `fnloom_events_total` | counter | `system`, `status` (`stored`, `dropped`) |
  | `fnloom_events_dropped_total` | counter | `system`, `reason` (`off`, `rate`, `invalid`, `size`, `undeclared`, `duplicate`) |
  | `fnloom_event_consumer_lag` | gauge | `kind` (the furthest-behind durable consumer of each kind, in events) |
  | `fnloom_event_consumers_behind` | gauge | `kind` (consumers behind or paused) |
  | `fnloom_job_runs_total` | counter | `job`, `status` (`done`, `failed`, `handoff`, `stopped`; runs on this hub) |
  | `fnloom_job_duration_seconds` | histogram | `job` |
  | `fnloom_browsers_connected` | gauge | |
  | `fnloom_db_bytes` | gauge | (the database's size as its driver measures it: SQLite's pages, Postgres' schema) |

  `hub.telemetry.registry` keeps them; `render()` gives the Prometheus text format, `families()` the samples. The
  gauges read when scraped (queue depth and dead letters, the event loop, consumers' lag, browsers, the database's size)
  are read only then.
- **Traces** (`telemetry/spans.ts`): `telemetry.spans.subscribe(listener)` hears a `HubSpan` for every run that
  settles, every turn whose root run settles and every model call that ends: an OpenTelemetry trace per turn (its id
  the first 16 bytes of the SHA-256 of the turn's id), a span per run under its parent run (the turn's span for the
  root), and a span per model call under its run (the hub's own calls with no run are traces of their own). Ids come
  from the records, so every hub on the data names them alike and a span can be sent as it ends. A span carries names,
  times, status, cost, tokens, the model (`gen_ai.*` attributes) and the ids of the run, turn, chat and person, never
  args, results, prompts or answers. Nothing is read for spans while no one listens.
- **Exporters**: `exporters: [(context) => ({ name, start(telemetry), stop?() })]`, started once the hub listens and
  stopped before it stops taking requests. A Prometheus or Mimir scrape is a route (below) answering
  `telemetry.registry.render()`; an OpenTelemetry exporter pushes `families()`.
- **The public build exposes no metrics endpoint.** The hub's port is often on a network, and an unauthenticated
  `/metrics` would show what it does to anyone who can reach it; the app's Metrics page already reads the stored
  records. An extension with `telemetry.export` serves or pushes them.
- **Logs** are `@ayepi/log` records with a stable dotted key. `FNLOOM_LOG_JSON=true` writes JSON lines to stdout for a
  collector; `logTransports: [(settings) => Transport]` adds a transport (for example Loki's push API). Every record
  is masked by the Vault's guard before any transport sees it.
- **Each system's output** (what it logs, what a process the hub started prints, and when it connected and exited) is
  apart from the hub's log: JSON lines under `<log folder>/systems/<system>/`, one file a day in parts of 4 MB, masked
  the same way. They are kept `FNLOOM_LOG_KEEP` days and at most `FNLOOM_SYSTEM_LOG_MAX` bytes a system, on the machine
  of the hub that wrote them. Admins read them on the system's **Output** tab and with `hub/system_logs`. Printed output
  is kept only for systems the hub starts itself, built with an SDK that marks its log lines (after 0.15).

### Scheduled jobs (`jobs`)

`ScheduledJob` (`jobs/index.ts`): `{ name, every, runAtStart?, onHold?, run(signal, { key, attempt }) }`. Jobs run
from when the hub listens until it stops taking requests; a run never overlaps the last; one that throws is logged.
The hub's own are `content.uploads.sweep`, `auth.sessions.sweep` (sign-ins that can no longer be refreshed),
`license.check`, `context.sources.sync` (context sources that are due) and `update.check` (new versions,
`FNLOOM_UPDATE_CHECK_EVERY`). The
scheduler is `RunningHub.extensions.jobs`.

Jobs run on the job queue backend's ports, so when several hubs share the data (an update starting the new version
beside the old, replicas) each occurrence runs on one hub only. Occurrences are aligned to the clock (every `every` ms
since the epoch), and each carries a `key` (`<name>:<time>`). Make `run` safe to repeat for the same key: a job
stopped part-way (its hub stopping, or handing the job to another hub) runs again with the same key, `attempt` above
1. A hub asked to hold (`RunningHub.intake.hold()`, and every stop) starts no new occurrence at once; a job running
then finishes (`onHold: 'finish'`, the default; at a stop, for most of `FNLOOM_SHUTDOWN_TIMEOUT`, then it is stopped)
or is stopped through its signal and run again on another hub (`'handoff'`). A job stopped part-way is never
recorded as done for its key. `runNow` runs nothing while the hub holds.

### Context source kinds (`sourceKinds`)

`SourceKindDriver` (`sources/kinds.ts`; the types `SourceKindDriver`, `SourceSession`, `SourceListingPage` and
`SourceOpenInput` from `@fnloom/hub/extend`): a kind of context source, such as a cloud drive. `{ kind, label, about,
listing, schedules, capability?, open?(source, input, signal), watch?(source, changed) }`:

- `listing: 'client'` kinds are listed by the browser, which uploads the files decided in, and need no `open`;
  `listing: 'hub'` kinds open a session the hub lists and reads. A cloud kind is `'hub'`.
- `schedules` are the ones it offers: `manual`, `periodic` and (with `watch`) `live`.
- `open` is given `{ upload?, cursor?, read(ref), maxBytes, maxTotalBytes }` (a zip's upload, the change token kept
  from the last sync, the content store's reader, and the most bytes one file and one session may read) and returns a
  session: `list(signal)` yields pages of `{ files, cursor? }`, each file `{ path, dir?, size, modified?, hash?,
  externalId? }` (`ListedFile`), with the change token to keep; `incremental: true` says the listing holds only
  changes, so nothing unlisted is taken as gone; `read(file, signal)` answers `{ bytes, mime }`, stopping once a file
  passes `maxBytes`; `close?()` ends it.
- `watch` (live sync) subscribes to the service's change feed, calls `changed` on each change, and returns the stop.

The ledger, the rules, deciding, imports, removal and permissions are the hub's: a driver only lists and reads. A kind
with a `capability` is offered only while that capability is on. The built-in kinds are `zip` (listed by the hub),
`files` and `local-folder` (listed by the browser); `google-drive`, `dropbox`, `github`, `gitlab` and `sharepoint`
show in "Add a source" as not available until a driver for them is registered (below, "Context sources by edition").

### Web API slices (`apiSlices`)

`apiSlices: [(context) => plugin({ name, spec }).handlers(…)]`: `@ayepi/plugin` plugins installed after the hub's
own, merged into the same spec (and its docs at `/docs/*` when on), served under `/api`. Use the hub's middleware
(`hubAuth`, `adminOnly`) from `@fnloom/core` in the slice's spec to require a sign-in or an admin.

### HTTP routes (`routes`)

`routes: [(context) => FileRoute]` (`api/serve.ts`: `serve(req, res, path): Promise<boolean>`), tried after the
hub's own routes and before the web app's fallback. A `/metrics` endpoint, a webhook, provisioning endpoints.

### Marketplace sources (`marketplaceSources`)

`MarketplaceSource` (`marketplace/index.ts`): `{ name, capability, search({ text, limit }, signal) }` answering
listings (`MarketplaceListing` in `@fnloom/core`: `name`, `title`, `description`, `version`, `publisher`,
`verifiedPublisher`, `reviewed`, `categories`, `downloads`, `capability`, `edition`, `runsOn`, and `install`). `runsOn`
is the system's `system.json` `runsOn`: `machine` for one that works with the computer it runs on (fs, claude),
`anywhere` (the default) otherwise. `install` says how it installs:

- `package`: a sealed zip at a URL with its `size`, `sha256` and an Ed25519 `signature` over `packageMessage` (name,
  version, SHA-256, size). The hub checks all four, and that the package's `system.json` is the listed system and
  version, against the source's `keys`; a source without keys installs no packages. `fetch` adds the source's
  sign-in to the download.
- `bundled`: the source hands the bytes over itself (`bundled(name, version)`), as a company's private marketplace
  does; the hub checks them against `sha256`.
- `license`: a paid system an installed extension package carries (`systems`); locked while its `capability` is
  off, and once it is on installed by name like any carried system (`installSystem` with `{ carried }`, which checks
  the capability again). Browse systems' Install calls that install; so does the hub's marketplace install.
- `npm` / `git`: listed only; the Browse systems page shows the command line that installs it.

A listing with a `capability` that is off shows locked. On a hub that runs on a server (`FNLOOM_RUNS_ON=server`), a
`machine` listing shows blocked (`ListingBlock` `machine`) with the command that runs it on a person's own computer,
connected to the hub (`fnloom system run <name> --hub <url>`, the URL being `FNLOOM_PUBLIC_URL` or else `FNLOOM_URL`,
which `marketplaceSearch` answers as `hub`), and `marketplaceReview` and `marketplaceInstall` refuse it (409
`RUNS_ON_MACHINE`), as they do a package whose own `system.json` says `machine`; a hub on a computer (the default)
installs it like any other. Installing by name (`installSystem`, `fnloom system install`) is not limited. `exclusive()` answering true makes a source the only one
searched and installed from while it does (a company's "only our own marketplace" policy). The public source asks
the marketplace's hub feed (`FNLOOM_MARKETPLACE_URL`, `/systems?q=&limit=`, and `/systems/<name>` for one listing
by its exact name) and trusts `MARKETPLACE_KEYS` plus `FNLOOM_MARKETPLACE_KEYS`. A source may answer `listing(name)`
itself; without it the hub searches for the name and takes the exact match. `RunningHub.extensions.marketplace.search`
asks every source that is on; the web API's `marketplaceSearch`, `marketplaceReview` and `marketplaceInstall`
(admins) are the Browse systems page and the install dialog's Marketplace choice. A package installs only after its
review (what it is, what it asks for, what its `contract.json` adds, the scan of every script in it, a paired instance
it would replace), and only as the bytes reviewed (`sha256`); taking over a paired instance the hub doesn't run needs
`replace`. Each listing says what the hub has of it: `installed` (its `main` instance's version, else the first
instance's), `instance` (which one), `instances` (how many) and `instanceMode`. A review or install that names the
installed `instance` upgrades the system in place (every instance moves to the new version) when the listed version is
newer in semver order (a prerelease before its release); the same or an older version is refused (409
`ALREADY_INSTALLED`): downgrades aren't supported, since a system's store migrations only go forward.

`marketplaceDetails` (`{ source, name }`, admins) answers one listing with its details (`MarketplaceDetailsView` in
`@fnloom/core`, `marketplace-details.ts`), the Browse systems details page. For a `package` or `bundled` listing the
hub downloads and checks the package as a review does (size, SHA-256, signature, its `system.json`), installs nothing,
and reads the details from it, kept by its SHA-256: from `contract.json` (`marketplaceDetailsOf`) its fns by API group,
each with its mode, whether it sends (`SENDS_TAG`), asks first (`approval`), costs (`effects.free`, `limits.cost`,
`roles`) or acts as the person (`connect.fns`); its record types, source kinds, config fields (secret or not), the
providers it signs in to with each scope in words (`scopeWords`, and the fewer `fnloomScopes` through fnloom Connect),
the systems it requires and the hosts it reaches; from the package, `marketplace/README.md` and the screenshots its
`system.json` lists (`screenshots`, files under `marketplace/`, 600 KB at most each, sent as data URLs). A `license`
listing's details come from the copy the installed extension package carries (`HubExtension.systems`: its
`system.json`, `dist/contract.json`, `marketplace/README.md` and screenshots), else from the contract installed here;
`npm` and `git` listings and a package that can't be read answer the listing with a `note` instead. A system kept
outside this repository gets the same by shipping `marketplace/README.md`, listing its screenshots, and running
`npm run marketplace:shots` with `FNLOOM_UI_CONFIG_EXTRA` naming its config-page module (whose systems give their
`folder`).

### Hub fns (`hubFns`)

Fns of the hub's own `hub` system that chat calls (`extensions/hub-fns.ts`): an admin's People writes, say, done by
asking. Each `ExtensionHubFn` is declared as the hub declares its own and runs on the hub's own executor:

```ts
interface ExtensionHubFn {
  readonly name: string;                    // its local name: it runs as hub/<name>
  readonly def: FnDef;                      // fn({ description, instructions, args, returns, examples, tags, group }) or adminEndpointFn(...)
  readonly capability?: CapabilityName | readonly CapabilityName[];   // all needed: left out while any is off at start, refused while any is off
  implement(context: ExtensionContext): { run(args, call: HubFnCall): Promise<result> };   // made once, on its first run
}
interface HubFnCall { user: UserInfo; run: RunId; session?: SessionId; signal: AbortSignal; progress(report): void }
```

- **Declaring:** `fn()` with gin types, or `adminEndpointFn(description, instructions, endpoint, examples, group?)` for
  an endpoint of the extension's own API slice: its args are the endpoint's body (read them back with
  `toolArgsOf(endpoint.cfg.body).read(args)`), its result the endpoint's response, and it is tagged `admin`, exactly as
  the hub's own admin fns are. It must be native and have at least one example; `group` is one of the hub's API groups
  (`HUB_GROUP_NAMES`: `people`, `rules`, `systems`, …) or none. Write the description and instructions for a model that
  sees only the fn: what it does, what each arg means, where ids come from, what it answers and when it is refused.
- **The same as the hub's own:** its declaration joins the hub's contract where the catalog imports it
  (`boot/hub-manifest.ts`), so it is listed, searched, grouped, described and versioned with the built-in fns, and its
  runs are the hub's runs: the same policies (a fn tagged `read` runs without asking; any other waits for the person's
  approval unless a policy allows it), budgets, run records, metrics, MCP rules and audit events (whatever its
  implementation publishes on the bus, such as `permission.changed`).
- **Edited approvals:** a person answering a hub fn's approval card may change its args first (the card's Edit), and
  the hub checks the changed call again as a new one (args type, checks, sensitive files, the policies, a fresh
  preview) before it goes ahead; declare `editable: false` on a fn whose args must never change on a card, or
  `editable: { lock: [...] }` for args that mustn't (the authoring guide's **Fns**, "Editing a call before approving it").
- **Admins only:** a fn tagged `admin` runs only for an admin (the person whose turn it is); anyone else's run fails
  with "only an admin can change this", as a built-in admin fn's does.
- **Capabilities:** name every capability the fn's work needs (a fn that adds a group needs `people.manage` and
  `groups.manage`). A fn with one off when the hub starts is neither added to the hub's contract nor implemented
  (logged `extension.hub-fn.off`), so no one is offered it and nothing can run it by name; a license that turns it on
  takes effect at the next start. A run while one is off (a license that expired since) fails with code
  `capability-off` and the reason in words.
- **Refused before asking:** both rules are checked before the policies (`RunExecutor.refusal`, which `HubFns` answers
  from `registerRefusal`), so a run that would be refused fails at once and no one is asked to approve it; they are
  checked again as the run starts.
- **No replacing, no shadowing:** a name the hub's own contract has, or one another extension adds, fails the load
  (`prepareExtensions`) with every problem listed, as does a bad name, a missing example or an unknown group; the hub
  checks again as it starts.

```ts
import { adminEndpointFn, toolArgsOf, type ExtensionHubFn, type HubServices } from '@fnloom/hub/extend';
import { mintId, type ActorId } from '@fnloom/core';
import { endpoint, spec } from '@ayepi/core';
import { z } from 'zod';

// an endpoint of the extension's own API slice (`apiSlices`), which the fn is declared from
const teamsSlice = spec({ endpoints: {
  addTeam: endpoint({ body: z.object({ name: z.string() }), response: z.object({ id: z.string() }), ws: 'addTeam' }),
} });
const { addTeam } = teamsSlice.endpoints;

/** What the endpoint's handler and the fn both run. */
async function addTeamFor(hub: HubServices, data: { name: string }, by: ActorId): Promise<{ id: string }> {
  const id = mintId('actor');
  await hub.store.table('actors').insert({ id, kind: 'group', name: data.name, about: '', createdAt: hub.clock(), disabled: false });
  hub.log.info('team.added', { actor: id, by });
  return { id };
}

const addTeamFn: ExtensionHubFn = {
  name: 'add_team', capability: ['people.manage', 'groups.manage'],
  def: adminEndpointFn('Add a team: a group of people with this name. Answers its actor id.', 'Use it when an admin makes a team. …', addTeam,
    [{ args: { name: 'Finance' }, note: 'A team called Finance.' }], 'people'),
  implement: ({ hub }) => ({ run: (args, call) => addTeamFor(hub, toolArgsOf(addTeam.cfg.body).read(args), call.user.id) }),
};
// in the HubExtension: hubFns: [addTeamFn]
```

### Settings (`env`)

`env: { [slice]: env({...}) }`: `@ayepi/env` slices, set from the hub's sources and parsed at start. They are the
extension's own: `.env.example` lists only the public hub's settings, so document them in the extension.

### Web bundle (`web`)

`web: { dir, entry }`: `dir` is an absolute path to a folder holding only what browsers may load (the bundle's build,
never the package root), `entry` the ES module the app imports, a path inside it. The hub serves that folder's files at
`/extensions/<name>/<path>`: never a dotfile, a `..`, or a link that leads out of the folder. It lists every extension at
`GET /api/extensions` (anyone may read it, so the app can load bundles before sign-in; with no extensions it answers
`200 []`, never 404):

```json
[{ "name": "example-audit", "version": "1.0.0", "webBundle": "/extensions/example-audit/bundle.js", "capabilities": ["audit.export"] }]
```

`capabilities` are the ones its license turned on. `ExtensionView` (`@fnloom/core`) is the schema.

## Systems that offer context sources

A kind of context source (a Drive folder, a repository, a SharePoint library) can come from a system, the way fns and
pages do. The hub treats it like a built-in kind: the add-source picker, syncs, the cursor and pausing all work the same.

```ts
export const drive = system('google-drive', { description: '…', capability: 'context.sources' }).with({
  sources: { 'google-drive': {
    label: 'Google Drive', about: 'A Drive folder, kept in step through its change feed.', icon: 'folder',
    schedules: ['manual', 'periodic', 'live'],
    // full Drive through the hub's own Google app; through fnloom.com (no restricted scopes) the files a person picks
    connect: { provider: 'google', scopes: ['https://www.googleapis.com/auth/drive.readonly'], fnloomScopes: ['https://www.googleapis.com/auth/drive.file'] },
    location: [{ name: 'folder', label: 'Folder', pick: true, required: true }],
  } },
});
drive.implement({ sources: { 'google-drive': { list, read, choices, watch } } });   // `SourceImpl` from @fnloom/sdk
```

- `list` answers a page of files (`next` while there are more); with the source's `cursor`, only the changes
  (`incremental`), including removals (`gone: true`; a folder takes everything under it; one with no path goes by its
  `externalId`) and renames (`renamed: true`, with `renamedFrom` when the old path is known, else matched by
  `externalId`; an unmarked file with a known id is a new file, since ids like git blob ids are shared by copies).
  The last page gives the new `cursor`. A file may carry its `sharing` at the service.
- `read` gives one file's bytes, at most `maxBytes`; the hub also stops a sync past its total (`maxTotalBytes`).
- `choices` gives the values of a `pick` location field, one level of a tree at a time (`parent`, `more`). A choice
  with `link` (https) is a page to open instead (a provider's file picker); the wizard asks again when the person is back.
- `watch` (a kind with `live`) watches the service's change feed, calls `ctx.changed()`, and asks `ctx.token()` for a
  fresh token.
- Every call carries the source's sign-in as a fresh `ProviderToken` (`request.connection`), made and refreshed by the
  hub through fnloom Connect or the hub's own app ([connect.md](connect.md)). When the service refuses it, throw
  `ConnectionNeeded`: the source pauses (why `connection`) and its owner is asked to sign in again.
- `capability` (on the system, or on one kind) keeps it to hubs whose edition has it: the hub refuses the system's
  manifest otherwise, and the picker shows the kind as locked. Paid systems ship inside the extension package that the
  license installs, listed in `HubExtension.systems` (`{ name, dir, capability }`); an admin adds them like a bundled
  system.

## Systems on the calendar, record changes, events, list filters and record pickers

Four general parts a system's records and dates can use (the tasks system uses all four).

**Filter a list field.** A stored type's list of texts (`categories: g.list(g.text())`, or a list of a text enum) is
filtered by its values wherever records are found (`ctx.data.find`, `hub/records_find`, the Data page): `has`,
`hasAny`, `hasAll`, `hasNone` (values compared exactly), `contains` (any value holds the text, any case), `empty`,
`notEmpty`. It is never sorted. The query standard's lists take the same operators on their list fields
(`FieldDecl.many`: a context item's tags, a resource's forms).

```ts
await ctx.data.find(Task, { query: { filters: [{ field: 'categories', op: 'hasAll', values: ['home', 'urgent'] }] } });
```

**Hear changes made outside it.** A system with `onRecordChanged` is told when a record of one of its own stored types
is created, changed or removed by anyone else: the Data page, `hub/records_save`, another system. Its manifest says it
takes them (`recordChanges: true`, set by the SDK from the handler), and the hub sends each over the link
(`recordChanged`, link protocol 2 and newer, never to an older SDK), to every connected instance, never for a change the
system made itself. Each `RecordChange` has the type, the record id, `change` (`created`, `updated`, `removed`), the
record's `version` after it, its value `before` and `after` (absent for a creation and a removal), its `owner` (a
person-owned type), who made it (`by`, `bySystem`, `run`) and `at`. Delivery is at most once and not retried: a system
that must not miss one also reconciles from its records when it starts. In tests, `kit.recordChanged(type, change)`
sends one.

```ts
system.implement({
  fns: { … },
  onRecordChanged: async (change, ctx) => { if (change.type === Task.name) await reindex(ctx, change.id, change.after); },
});
```

**Emit events, and listen to them.** A system declares the facts it tells the hub in its contract's `events`
(`event({ description, title, payload, audience, sample, … })`, a gin `g.obj` payload as fn args have) and emits them
with `ctx.emit(contract.events['task.moved'], payload)` (or `ctx.emit('task.moved', payload)`) under the `events`
grant. `ctx.emit` is typed by the system's own contract: only its own events, each payload exactly its type, so a
wrong, missing or extra field, an undeclared name or another system's event is a compile error. The hub checks each payload against
its declared type, stamps the run, its person and chat (never the caller's word), keeps it in its ordered log with a
hub-wide sequence, and hands it to whoever may see it, judged with the hub's rules when it is read or delivered. Admins
turn each event on or off and cap its rate; one that is off is a quiet no-op (`{ stored: false }`), and so is every
emit on a hub from before events (its welcome has no `events` feature) and every emit while its `events` grant waits
for an admin's review (the hub says none are on until it is approved). Kits share one set across systems with
`kitEvents` (a family: `*/mail.received`); sync systems spread `syncEvents` (`@fnloom/sdk/sync`) and the SDK's sync
engine emits them. A system hears hub events by naming them in `listens` and handling them in `on`, keyed by pattern;
a `listens` entry that is another system's event ref or a kit's event types its handler's `event.payload`. Delivery
is at least once, so key what a handler does by `event.id`. `packages/sdk/AUTHORING.md` ("Hub events") has the whole
contract; in tests `kit.hub.emitted(name)` lists what was emitted and `kit.hub.deliver([...])` delivers.

```ts
system('chores', { description: '…', grants: { hub: ['events'] } }).with({
  events: { 'task.moved': event({ description: 'A task moved.', title: 'Task {{task}} is {{to}}', payload: TaskMoved, audience: 'members', sample: { task: 'rec_1', to: 'done' } }) },
  listens: ['hub/run.settled'],
});
```

**Put entries on the calendar.** A read fn tagged `calendar` is a calendar source: the Schedule page
(`/s/schedule/calendar`) asks it, as the person viewing, for the entries in the range it shows, and draws them beside
the schedules' runs, in their colours, with a toggle per source. Spread `calendarSource` (args `{ from, to }`, ms since
the epoch; returns `{ entries }`; the tag; read mode) into the fn:

```ts
calendar: fn({ description: 'Tasks by their scheduled time, else their due date.', ...calendarSource }),
// run: ctx.done({ entries: [{ id: task.id, title: task.title, start: due, due: true, allDay: true, category: 'Work',
//   colour: '#d97706', detail: 'Assigned to Ada', link: { page: { system: 'tasks', page: 'board', path: ['main'], query: { task: task.id } } } }] })
```

An entry (`CalendarEntry`, `core/calendar.ts`) has an `id` unique in its source, a `title`, a `start`, and optionally an
`end` (a span), `allDay`, `due` (a deadline), `colour` (`#rrggbb`, else the source's), `category`, `detail` and `link`
(a page of a system, or `{ run }`). At most 1,000 per range; the hub keeps only those that touch the range. The web
endpoint is `calendarEntries` (`{ from, to, sources? }` → `{ sources, entries, problems }`): a source that fails is
named in `problems` and the rest still show; a range over 100 days is refused.

**Pick records.** The pickers' `record` source picks the records of one stored type (`pick` with `source: 'record'` and
`type: 'tasks/Task'`), searched by their words (and meaning, for an embedded type) as the person sees them, newest
first with nothing typed; the values are record ids, labelled by their titles. A page draws it with
`host.components.RecordPicker` (`RecordPickerProps`: `type`, `label`, `max`, …), a config page with `ConfigRecords`
from `@fnloom/sdk/client-ui`, and the web app with `HubPicker source="record" type="tasks/Task"`.

A page links to another system's page with `host.href({ system, page, path, query })` and `host.go(...)` (`PageLocation.system`).

## Building against fnloom

An extension imports only what fnloom promises it:

- `@fnloom/core`: schemas, `Capabilities`, licenses (`verifyLicense`,
  `signLicense`), the web spec and its middleware (`tel`, `hubAuth`, `adminOnly`).
- `@fnloom/hub/extend`: the contract (`HubExtension` and every point's interface) and the helpers a point needs:
  `PeopleRules`, `hubOwner`, `SignInHandoffs`, `setCookie`, `clearCookie`, `signInPage`, `safeNext`, `SignedPayloads`,
  `cookiesOf`, `proxyTrust`, `findUserByEmail`, `breakGlassAdmin`, `personViews`, `hubReads` (lists searched and paged
  in SQL), `allRows`, `FullHandlers`, `deviceOf`; for hub fns, the SDK's `fn`, `g`, `adminEndpointFn` and `toolArgsOf`,
  and `HUB_GROUP_NAMES`.
- `@fnloom/hub/extend/testing`: a whole hub in a test (`startHub`, `prepareExtensions`, `fakeModules`, `testSettings`,
  `recordingPush`, `memoryLog`, `SETUP_FILE`, `severalPeople`), and for hub fns every real module (`hubModules`) with a
  scripted model whose tool calls drive chat turns (`ScriptedProvider`, `SCRIPTED_AS`, `TEST_MODEL`, `calls`, `says`).
- `@fnloom/web/extensions` (types): `WebExtensionApi` and the contributions. A web bundle keeps `vue` and
  `@fnloom/sdk` external (`sharedModules` and `inlineCss` from `@fnloom/sdk/build`).

The extension runs in the hub's process, so it must share the hub's copy of every library (zod, ayepi, vue): install it
into the hub's `node_modules` beside fnloom, never with its own copies.

## Keeping the public build clean

`npm run no-enterprise -- --check` (part of `npm run check`, and of the release workflow before it publishes) fails
when any tracked code, configuration or Markdown file (tests and `test-fixtures/` included) names an extension
package, when one other than a test or fixture sets `FNLOOM_EXTENSIONS`, and when the npm package's files
(`scripts/release/contents.ts`, and `.release/stage` and `.release/packages` after `npm run release:pack`) hold a test or fixture or name an
extension package. It also fails when a
tracked file is an internal note kept outside this repository, or when a staged package holds one.

## Testing an extension point

`packages/hub/src/extensions/test-fixtures/test-extension.ts` uses every point; `extensions/points.test.ts` starts a
hub with it and proves each is registered and used, `extensions/hub-fns.test.ts` runs its hub fns from chat on a hub
with every real module, and `extensions/load.test.ts` covers loading, settings and licenses. They never ship.

## The web app

The app never names an extension; it loads what the hub lists. The code is in `packages/web/src/extensions/`.

**Loading.** Before it mounts (waiting at most 4 seconds; what loads later still joins), the app reads
`GET /api/extensions`. The hub answers `200 []` when it has none (never 404); the app still reads a 404, as an older hub
would answer, the same way. A 404 or an empty list means no extensions and the public build's capabilities; a 401 is read
again on sign-in. Signed in, it reads `GET /api/hubCapabilities`, whose set wins over the list's union. For each
`webBundle`, in the hub's order, it imports the module (it must be on the hub's own address; the dev server proxies
`/extensions`) and calls its `register(api)` (named, or the default export). Bundles keep `vue` and `@fnloom/sdk`
external, like systems' client builds. One bundle's registrations commit together: a bundle that won't import, has no
`register`, throws, or claims a path the app already answers adds nothing; it is logged and admins see a banner at the
top of the admin area (with the hub's notices). The rest of the app carries on.

**Registering** (`WebExtensionApi`):

| Call | Adds | URL | Route name |
|---|---|---|---|
| `addPage` | a page; `nav: { label, icon }` puts it in the sidebar after the systems' pages; `admin`, `public`, `bare` as the app's routes | its `path` | `extension:<name>:page:<id>` |
| `addAdminPage` | an admin page; `nav: { label, icon, group }` joins an admin nav group (`systems`, `fns`, `models`, `people`, `rules`, `activity`, `mcps`), or none for a group of its own at the end | `/admin/<path>` | `extension:<name>:admin:<id>` |
| `addSettingsSection` | a Settings tab after the app's own (`adminOnly`) | `/settings/<id>` | `extension:<name>:settings:<id>` |
| `addPeopleTab` | a tab on the admin People page | `/admin/people/<id>` | `extension:<name>:people:<id>` |
| `addContextTab` | fills a Context page tab (`tab: 'contributors'` or `'sources'`); its component gets `{ group, scope }` | `/context?tab=<tab>` | |
| `addToSlot(name, entry)` | a component in a named slot | | |

Each takes an `id` (lower case, digits, dashes; unique per kind), an optional `order` (lower first, ties in registration
order) and an optional `capability` (added only while it is on); a page takes `component` or `load` (imported on first
visit). `api.extension` (its name and version as the hub listed it), `api.capabilities`, `api.stores`, `api.hub` and
`api.routeName(kind, id)` are there for the bundle's own code,
and:

- `api.components`: the app's own components, the ones system pages get (`SharedComponents` and `AppPartComponents`
  of `@fnloom/sdk`: `Frame`, `Input`, `Button`, `Select`, `Dialog`, `Card`, `Tabs`, `Switch`, `Banner`, `Badge`,
  `LoadState`, `Facts`, `Confirm`, …), so an extension's pages look and behave like the app's;
- `api.call(endpoint, body?, { method })`: an endpoint of the hub's web API by name (the extension's own slice, which
  `api.hub` doesn't know), over HTTP as the signed-in person; an expired sign-in is renewed once; a refusal throws an
  `ExtensionCallError` with the hub's `status`, `code` and words.

**Context page tabs** (`addContextTab`): the page decides when a tab shows (by the person's level in the group shown;
for every group, admins). The component gets the group shown (`undefined` for every group) and the `scope` its reads
take (`ContextScopeQuery`: the group, and `justThisGroup`); `api.call('contextContributors', { ...scope, days })`
gives the contributor measures. Without an extension's component the open app says what the tab would hold.

**The People page** (`/admin/people`) shows the tabs extensions add (`addPeopleTab`), opening the first. The password
sign-in limits and proxy setting are the hub's own, in Settings › Hub.

**What fnloom Pro and Enterprise add, while missing** (`packages/web/src/pro/catalog.ts`): each feature names where the
app shows it while no extension brings it (a locked People tab, a locked admin page at `/admin/pro/<id>` in the nav
group its real page joins, a note on an existing page, a locked Context tab, locked kinds of source in the Sources
tab's "Add a source", or only the list in Settings › Hub) and what makes it real: a People tab, admin page, Settings
section or Context tab with the same id, a capability that is on, or a bigger hub. Register the real page under that id
(`users`, `service-accounts`, `model-policy`, `audit`, `contributors`, …) and the placeholder goes away on its own; a
page whose capability is off isn't registered, so its placeholder stays.

Context sources by edition: a zip, files and a folder on your computer come with every hub; Google Drive and Dropbox
come with fnloom Pro (`context.sources`); GitHub, GitLab and SharePoint with fnloom Enterprise
(`context.sources-company`). The Contributors tab, chargeback reports (`usage.metering`) and sharing that follows the
source (`connectors.sync`; without it the source's group decides who sees its files) come with Pro and Enterprise. A
kind of source is added by an extension's `sourceKinds` driver; until then "Add a source" shows it locked, naming its
edition with a link.

**Slots** (`<ExtensionSlot name bind>`; nothing registered draws nothing, no wrapper): `admin.top` (under the admin nav),
`people.page` (under the People page's tab, `tab`), `settings.hub` and `settings.account` (the end of those sections),
`settings.license` (Settings › License, under the license entered, for admins: an extension's own view of its
license), `context.group-dialog` (the Context group dialog after its rules, `group` and `parent`).

**Capabilities in the UI:** `useCapabilities()` gives `has(name)`, `all(...)`, `any(...)`, `list()`, `seats`, and
`can(...)`, a computed for a `v-if`. Without extensions (or a provider, as in a component test) it is the public build's set.
