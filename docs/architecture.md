# fnloom: code architecture

How the code is laid out, who owns what, what everyone shares, and how to work on it. The guides are
[install.md](install.md), [using.md](using.md) and [extending.md](extending.md); the shapes are the zod schemas in
`packages/core` and the generated `packages/sdk/AUTHORING.md`.

## Rules every lane follows

- **One source of truth.** Wire shapes are zod schemas in `@fnloom/core`; every TypeScript type is `z.infer` of
  one. Fn signatures, payloads and config are gin types made with `g`; their TS types are gin's `Infer`. Where a gin
  type must equal a core schema (the hub's `ContentRef`, `FnError`), a compile-time `Equal` test pins them together.
  Never write a type by hand that a schema already describes.
- **No `any`, no unchecked casts.** ESLint refuses `as` (except `as const`). The few casts that bridge a runtime loop to
  a mapped type carry an `eslint-disable-next-line ... -- why` comment and live in one helper (`sdk/src/util.ts`,
  `system.ts`). Add a new one only with the same justification.
- **Interfaces for anything with more than one implementation.** Every module's `index.ts` is its interface; the
  implementation is a class in a sibling file, and tests use fakes of the other modules' interfaces.
- **Tunables live in `@ayepi/env` slices** (`packages/hub/src/boot/env.ts`, plus a slice beside each tool that needs
  one). Feature code never reads `process.env`. Durations are milliseconds with no unit suffix.
- **Log with structured keys**: `log.info('run.settled', { run, fn, status })`. The key is a stable dotted literal.
- **Fix libraries in the library.** `@aeye/*` and `@ayepi/*` come from npm (link local checkouts over them to work on
  both at once; README, "Prerequisites"). A lane that is not assigned a library records the need in its report (see
  "Library asks" below).
- **Only touch what your lane owns.** Shared files (core, this doc, root config) change through the orchestrator.

## Layout

```
packages/
  core/        @fnloom/core    wire contracts: zod schemas, ayepi specs, records, HUB_TABLES
  sdk/         @fnloom/sdk     the system author SDK (contract builders, refs, ctx types, manifest, client types)
    src/server @fnloom/sdk/server   serve() and the SystemHost the SDK lane implements
    typetests/                  compile-time DX tests (ported from types/examples.ts), checked by `npm run typecheck`
  hub/         @fnloom/hub     the hub: one folder per module, each with an index.ts interface
  web/         @fnloom/web     Vue 3 + Vite + vue-router chat and admin app
  cli/         @fnloom/cli     the `fnloom` CLI (`npx harness` inside this repository): start, update, system new|build|pack|install|list|start|stop|upgrade|uninstall|check|store|export-data|available, test, mcp (build 2, packaging lane); its bin runs under tsx (build 6)
  updater/     @fnloom/updater the program each release ships to install itself (the default workflow, its journal and dry run) and the compatibility checker; it changes nothing itself, only through commands on the hub's update control channel (private: shipped inside releases, not on npm)
  desktop/     fnloom-desktop  the Electron app: runs a hub on this computer, or connects to one elsewhere (its own npm project: `npm run desktop:*`)
  build/       @fnloom/build   building a system folder (build 6): `buildSystem` (typecheck, contract name, `checkContextFolder`, server bundle, client, `dist/context/`), `ViteBuilder`, the bundle scan; build 7: `dist/contract.json` (the manifest and hash, read in a child process with no fs-write, network or child-process permissions); used by the CLI and by fs `install_system`
    e2e/                        reusable puppeteer scenarios (every viewport, light and dark, layout checks)
systems/
  fs/          @fnloom/system-fs        shared/ (contract), server/, client/ (Vue renderers), context/ (the authoring guide as a context graph); build 6: hosting (`hosting.ts`, `builds.ts`, `runner.ts`: `install_system`, `system_status`, `restart_system`, `stop_system`, hosted folders)
  web/         @fnloom/system-web       Tavily search, page reading and rendering (build 2), `web/crawl` into a resource root (build 4)
  template/    the template system `fnloom system new` copies: system.json, shared/, server/, client/ (build 2)
  input/       @fnloom/system-input     the `input/form` kind, `get_input` (reuses a saved form or has an agent write a gin type), the `ask_*` fns, `save_form`, the form renderer (build 4)
  calendar-kit/    @fnloom/calendar-kit  what both calendar systems share: one fn shape (Event, args, words), RRULE ⇄ Graph recurrence, free time and meeting times, the change cards (who will be told), retrying a busy service, zones
  google-calendar/ @fnloom/system-google-calendar  a per-person `connect` system (OAuth): the calendar kit's fns over the Calendar API: events (list, search by words/guest/organizer/calendar, get, create once or repeating, update/delete this, series or following, cancel with a message, guests, answers), calendars, free time, free/busy (`freebusy.query`); every change asks with a card saying who Google emails; 429/5xx retried
  outlook-calendar/ @fnloom/system-outlook-calendar  the same fns over Microsoft Graph (`calendarView` pages, `Prefer: outlook.timezone`, series as `patternedRecurrence`, `/cancel`, `/accept`, `getSchedule`, `findMeetingTimes`, 429 `Retry-After`); `server/fake.ts` is a fake of Graph's endpoints the real client is tested against
  database/    @fnloom/system-database  a fleet, one instance per database (SQLite, Postgres, SQL Server): tables as types, the `database/query` kind, `get_query` / `edit_query`, `create_table` / `alter_table` through approval (build 8)
  artifacts/   @fnloom/system-artifacts bundled, installed on demand: `artifacts/Artifact` records (documents in Markdown, diagrams in Mermaid, sheets as JSON cells, decks as Markdown slides, pages as HTML) and `artifacts/SharedArtifact` (the shared library), the shared fns and each kind's ops; `shared/sheet.ts` (the cell model, A1, its one-row-per-line form, sheet charts as widget specs), `shared/sheet-style.ts` and `shared/sheet-look.ts` (formats, rules, tables, validation, notes and links, merges and protection as kept; each cell's look worked out the same on the server and in the grid), `shared/sandbox.ts` (a page's sandbox and CSP); `server/markdown/` (mdast parse, section keys, ops, Markdown → HTML, Typst, Word), `server/mermaid/` (Mermaid's parser under happy-dom, beautiful-mermaid with a CSS-variable flattener), `server/sheet/` (IronCalc evaluation and XLSX, conditional formatting on its user model, one XLSX post-processor for what IronCalc doesn't write (merges, validation, comments, filter, protection, tab colour, indents) and reads back, our reference rewriting, ops, grids, the check, CSV, a range as a Typst table), `shared/deck-look.ts` (deck themes, colours and contrast, fonts, the slide dialect's picture words, callouts, panels and table looks, read by server and browser alike), `server/deck/` (the slide dialect, each slide's design, ops, overflow measured by Typst, Typst/PPTX (slide masters, native charts through the widgets system's `chartLook`)/HTML), `server/page/` (parse5 check, outline, element edits by CSS selector, render through `web/render`), `server/render/` (Typst's node compiler with bundled fonts, its SVG cut per page, resvg, Inter bundled as `inter.gen.ts`, the deck fonts Lora, Nunito and Barlow Condensed as `deck-fonts.gen.ts`, their licences in the system's NOTICE), `server/pipeline.ts` (embeds: diagrams through `web/render` or the pure renderer, widgets through `widgets/draw`, pictures through `ctx.resources`; each kind's files), files kept as hub resources by key; `client/` the chat card and the Artifacts page (source editor and preview, the sheet grid, deck slides, the page frame)
  widgets/     @fnloom/system-widgets   bundled (widget pass): the `widgets/widget` kind (runs read the source through `hub/read_table`), `make_widget` (an authoring agent that proposes; the chat previews), `save_widget` (the person's Save); since 2026-11-29 every chart: `shared/charts.ts` (14 families, their shapes and styles, contributed to `hub/visuals`) and `client/charts/` (drawn with the ECharts its client bundles)
  mcp/         @fnloom/system-mcp       build 9: a fleet, one instance per MCP server (stdio, HTTP, SSE; `RemoteAuth` none, bearer, headers or OAuth, shared or per person), added from its own admin page (`client/`: `/admin/s/mcp/servers`, the MCP servers list, add dialog and each server's overview, tools, prompts and settings) with `addInstance`; its shapes in `shared/servers.ts` (`McpServerConfig`, `McpServerStatus`, `McpToolSpec`, `mcpRootOf`, also `@fnloom/system-mcp/servers` for the claude system's imports); tools mirrored as `mcp/tool` fns, prompts as `/commands`, resources under `mcp://<instance>/`, elicitations as proposals
  code/        @fnloom/system-code      build 9: the `code/program` kind (gin programs over `@fnloom/sdk/program` that call fns; `CodeFnSpec` in `shared/program.ts`) and `make_code`, its authoring agent; in the stack
  api/         @fnloom/system-api       build 9, one instance since to-do phase 4 (like code: it authors api fns, code that calls an external service): services are `api/Service` records (base URL, sign-in, OpenAPI document; `ApiService`, `ApiFnSpec`, `HttpExchange` in `shared/services.ts`) the authoring agent picks or adds and admins edit on its own admin page (`client/`: `/admin/s/api/services`); the `api/request` kind, `make_api` (with `fn`, it changes an api fn: the agent sees its definition and saves a new version over it), `services`, `operations` (a service's OpenAPI document, paged), `test_request`; connections per service (`connect.scope: 'key'`)
  claude/      @fnloom/system-claude    build 9: a fleet, one instance per machine, on the Claude Agent SDK: sessions mirrored as `claude/Session` records, `start_session`, `send`, `control`, `transcript` (newest page first), permissions and questions as proposals (`permit`, `answer`), imports of skills, agents and MCP servers; in the stack (`FNLOOM_DEV_ONLY` includes `code` and `claude`)
  schedule/    @fnloom/system-schedule  fns that run on a schedule (once or repeating), per-person limits, a firing history
  ollama/      @fnloom/system-ollama    runs (or talks to) Ollama, pulls and removes its models, offers the ones an admin picks as a provider; set up from Admin › Models › Roles › Search meaning
  images/      @fnloom/system-images    bundled, installed on demand: the person's images library (`images/Image` records with versions), generate, edit with marks, variations, transforms with no model
scripts/       start.ts (`fnloom start`) and launcher/ (the launcher's end of the update control channel), dev.ts (npm run dev) and live.ts (npm run live) over run-stack.ts, stack.ts (boots the stack; supervise.ts restarts a crashed dev process), hub-client.ts (the CLI's `@fnloom/cli/hub-client`) and
               session.ts (driving a hub from scripts), web-manifest.ts (generated web manifest), env-example.ts
  docs/        the authoring guide generator (`npm run docs:authoring`, `--check` in `npm run check`): the TypeScript
               compiler over the SDK's entry points (`extract.ts`), the section order every export must have a place in
               (`outline.ts`), the prose (`prose/`), and a compiled example system (`example/`) the guide quotes; it
               writes `packages/sdk/AUTHORING.md` and its parts (`systems/fs/shared/authoring.gen.ts`), which fs serves
               as context: the start item `fs/system-authoring` (`/new-system`) and one item per section (`parts.ts`);
               and the hub surface generator (`npm run docs:hub-surface`, `--check` in `npm run check`): the system link,
               the hub's own fns and the web API, read from the specs and the hub's manifest (`surface.ts`), with its
               prose in `prose/hub-surface/`, into `docs/reference/hub-surface.md`
e2e/           the end-to-end suite over the real stack (npm run e2e)
  release/     packing (`pack.ts`, `contents.ts`, `secrets.ts`), versions, the update manifest's flags and signing (`flags.ts`, `manifest.ts`, `sign.ts`), each release's updater (`updater.ts`)
  no-enterprise.ts  the public tree's check (README, "Checks"); public-tree.test.ts keeps personal names out of it
ui-tests/      a puppeteer script per UI feature against a running hub (npm run ui-tests)
```

Dependencies point one way: `core` ← `sdk` ← `hub`, `systems/*`, `web`. `core` imports only zod, `@ayepi/core`,
`@ayepi/auth` and `@ayepi/otel` defs (frontend-safe), gin's `TypeDef` and `ExprDef` types, and
`@aeye/resources/versions` (zod only), so the browser can import it.

## The shared contracts (`@fnloom/core`)

| File | What it holds |
|---|---|
| `primitives.ts` | `Json`, branded ids (`RunId`, `TurnId`, … all in `IDS`, minted with `mintId`), units, `SystemName`, `QualifiedName`, `Priority`, `page()` |
| `gin.ts` | `GinTypeDef`: a gin type on the wire (outer shape only; `registry.parse` is the full check) |
| `run.ts` | `UserInfo`, `TimeInfo`, `RunInfo`, `ClientInfo`, `Operations`, `ProgressDecl`/`ProgressWire`, `FnError`, `RunStatus`, `RunUpdate`, `OutcomeWire`, `RunSettled`, `UndoOutcome` |
| `resources.ts` | `ResourceUri`, `SectionKey`, `ContentRef`, `ResourceStat`/`Read`/`Link`/`Root`, `Section`, `Link` |
| `llm.ts` | JSON projections of aeye's request/chunk/usage: `LlmMessage`, `LlmRequest`, `LlmChunk`, `LlmForward`, `LlmForwardChunk` |
| `manifest.ts` | `Manifest` and every `*Decl`, `ManifestPatch`, `ImportReport`, `KindDescription`, `HookBlock`, `MentionOption`/`Hover` |
| `system-events.ts` | `SystemEvent` (what systems subscribe to), `MessageView`, `HeardSystemStatus` and its guard |
| `link.ts` | `hubLinkSpec` (system → hub) and `systemLinkSpec` (hub → system), the handshake (`Hello`, `HelloReply`, `Welcome`), `RunRequest`, the `linkSession` middleware def |
| `records/*.ts` | everything the hub stores (systems, actors and policies, spend, runs and turns, chat, content and notifications) |
| `records/tables.ts` | `HUB_TABLES`: every table's row schema and key; `RowOf<T>` types the store |
| `web.ts` | the web API slices (`authSlice`, `chatSlice`, …, one per hub plugin, each under its middleware chains), `hubWebSpec` joining them with `mergeSpecs`, the `tel` / `hubAuth` / `adminOnly` middleware defs, and the `session` / `user` events, scoped per person by the `sessionWatch` / `ownEvents` guards (`user` names the signed-in person; the hub sends each event only to the people it is for, and ends a sign-in's subscriptions when it signs out or the person is turned off). Build 2 adds `resourcesSlice`, `contextSlice`, `contextorSlice`, `modelsSlice`, `metricsSlice`, `mcpsSlice`, `packagingSlice` |
| `modes.ts` | chat modes (`ChatModeConfig`), contextors (`ContextorConfig`), `Detail`, model limits and calibration, `BudgetReport`, `SelectionReport`, `GraphSelection` |
| `context-graph.ts` | `ContextOrigin` (system, memory, resource), `ContextLink` and its relations and targets, the memory and context-from-resource fn shapes |
| `resource-forms.ts` | `FormRecord`, `ConvertedVersion` (the library's schema), `ResourceSource`, format families (`familyOf`), `ResourceQuery`, the resource read and import fn shapes |
| `model-calls.ts` | `ModelCall` (every model call of every modality), `ModelForward` / `ModelForwardResult` (the `model` link endpoint), model roles (`RoleChoice`, `ModelRoleView`) |
| `metrics.ts` | `RunOutcome`, `FnMetricsDay` (daily rollups with duration histograms), `FnMetrics` |
| `package.ts` | `SystemPackageManifest` (`system.json`), `InstanceRecord`, `PairingInfo`, `SystemDataExport` |
| `records/mcps.ts` | `HubMcp`, `McpRules` / `McpSelector`, `McpScopePreview`, `McpSessionView`, `McpTokenClaims`, `McpSessionSecret` (a session secret, kept as its digest), `GrantedHubMcp` / `McpConnectAnswer` (what a grantee system asks over the link) |
| `query.ts` (build 3) | `ListQuery`, `Filter`, field types and operators, `LIST_FIELDS` (every list's fields and default sort), `queryProblems`, the `query` fn shapes |
| `suggestions.ts` (build 3) | `SuggestionRecord` (what was suggested and what was not, with a `SkipReason`), `SuggestDecision` (the decision model setting), `HubOption` |
| `auto-pair.ts` (build 3) | `AutoPairChoice`, `AutoPairGrant` (in `Welcome`), `AutoPairProof` (in `Hello`), `AutoPairSecret` (hashes only), `AutoPairView` |
| `access.ts` (build 4) | `Visibility`, `Sharing`, `ShareRule`, `AccessTarget`, `accessKey`, `AccessRecord`, `AccessView`, `AccessInfo` |
| `connections.ts` (build 4) | per-person systems: `ConnectDecl` (manifest `connect`), `UserConnection`, `ConnectionView`, `ConnectPage`, `RunConnection`, the connect link shapes |
| `system-providers.ts` (build 4) | `SystemProviderDecl` (manifest `providers`), `ProviderChat` / `ProviderChunk` / `ProviderEmbed`, `awsProviderVariant` |
| `validation.ts` (build 4) | `FnValidation` (`FnDecl.validate`), `InputVerdict`, `OutputVerdict`, `ValidateRequest` |
| `pickers.ts` (build 4) | `PickSource`, `PickQuery`, `PickOption` (the `pick` endpoint behind `UiPicker`) |
| `registries.ts` (build 5) | `RegistryDecl`, `ContributionDecl` (manifest `registries` / `contributes`), `VisualShape` (the declarative shape a visual draws; `VisualFit` and the fit helpers are gone since the widget pass), `ResultTable` and its columns (`role`, `key`, `editable`, `write`, `records`) |
| `approvals.ts` (build 5) | `FnApproval` (`FnDecl.approval`; `standing`, 2026-12-11: the preview may name a rule the run's person set at the system that covers the call, `PreviewAnswer.standing`, such as mail to recipients they always allow, and the run then goes ahead without the card where the card would have been the person's own: never past a policy that asks, a connection's owner or chat mode asking, sensitive files, a variant or an admin approver), `ApprovalPreview` and its parts, `PreviewRequest` (system link `preview`), `ProposeRun` (hub link `propose`) |
| `decisions.ts` (build 5) | `DecideRequest` / `DecideAnswer` (hub link `decide`: the decision model for systems) |
| `config-secrets.ts` (build 5) | `ConfigSecrets` (manifest `configSecrets`), `SECRET_KEPT`, `SealedConfigSecret` |
| `fn-facts.ts` (build 5) | `FnSearchQuery` / `FnSearchPage` (the one search), `FnExamplesQuery` / `FnExamplesPatch`, `FnFacts`, `CostEstimate`, `KindEstimateRequest` / `Answer` (system link `estimate`), and the rows of the tables `fnExamples`, `fnFacts`, `fnTypes`, `fnUses`, `fnVersions` and (build 6) `typeVersions` |
| `context-files.ts` (build 6) | `ContextFileHeader` (a context file's YAML header), `contextDeclOf`, `CONTEXT_BODY_REFERENCE`, `ContextFileProblem`, `LoadContextResult` (`hub/ctx_load`) |
| `checks.ts` (build 7) | `ScanReport` (made by `@fnloom/build`), `SystemTestReport`, `PreviewShot`, `InstallChecks` (`ApprovalPreview.checks`) |
| `grants.ts` (build 7) | `SystemGrants` (`Manifest.grants`: hub capabilities, models and spend, secrets, calls, network, files), `ConfigComponentDecl`, `SystemStage` |
| `lifecycle.ts` (build 7) | installed vs live: `ItemRef`/`ItemSwitch`, `LiveContract`, `PendingReview`/`ContractChange`, `RefusalRecord`, `SystemReview`, `GoLiveRequest`, `TestCallRequest` |
| `graph.ts` (build 7) | the system and global graph: `GraphNode`, `GraphEdge`, `GRAPH_EDGE_VERBS`, `GraphQuery`, `GraphPage` (web `graph`, hub fn `hub/graph`) |
| `tables.ts`, `visuals.ts`, `registries.ts` (build 8, widget pass; 2026-11-29) | `HUB_VISUALS` (the one visual registry, hosted by the hub), `VisualShape` (`ContributionDecl.shape`; a style's own `needs`, `columns` and `rules`, judged by `styleProblems`), the built-in visuals (`BUILT_IN_VISUALS`: only the table and value cards; every chart is the widgets system's, `systems/widgets/shared/charts.ts`), column facts, `ShownResult` (a result shown with offered visuals, pager, range args, row actions, drill, live), `PreviewProposal`, `RowAction` / `RowActionOption`, `ReadTableArgs`, `RowActionsQuery`, `ExportQuery`, `confirmOf`, `deriveThen`, `rowsLine`; web `rowActionsSlice` (`rowActions`, the quiet read `readFn`) and `exportSlice`; `widgets-v1.ts` keeps build 8's `WidgetSpecV1` and the migration's `WIDGET_KIND`, `WIDGETS_SYSTEM` and `upgradeWidgetSpec`. The widget contract itself (`WidgetSpec`, `WidgetResult`, `WidgetProposal`, chips, relative dates) is the widgets system's (`systems/widgets/shared/spec.ts`) |
| `data.ts` (build 8) | hub records of stored types: `RecordStorage` (`TypeDecl.records`), `DataRecord`, `RecordVersion`, the query, save, remove and table shapes, `DataSetView`; tables `records`, `recordVersions`; capability `data`; hub link and web `dataSlice` |
| `vault.ts` | the Vault: `VaultEntry`, `VaultValue`, `VaultUse`, `VaultNeed` (`FnDecl.needs`, `KindDescription.needs`, `Manifest.vault`), the placeholder `⟦vault:<name>⟧` (`placeholdersIn`, `withPlaceholders`), scopes and hosts; tables `vaultEntries`, `vaultValues`, `vaultUses`; capability `vault` and `grants.vault`; hub link `vaultRead` and web `vaultSlice` |
| `sensitivity.ts`, `changes.ts` (build 8) | fs safeguards: `SensitivityRule`, `SensitivityFlag`, `FlagsAnswer`, `flagsVerdict`, `flagLine` (`FnDecl.flags`, system link `flags`, preview part `flags`); bash's `ChangeSet` / `FileChange` / `NoDiffReason` |
| `identity.ts`, `versions.ts`, `api-index.ts`, `mention-search.ts` (build 8) | the hub's display name (`hubNameOf`, web `identitySlice`); `ItemVersionRecord` (table `itemVersions`, web `versionsSlice`); `FnDecl.group` / `Manifest.groups`; `MentionRequestId` and hub link `mentionResources` |
| `capabilities.ts`, `license.ts`, `hub-license.ts`, `extension-rows.ts` | what a hub may do (`Capabilities`, `KNOWN_CAPABILITIES`, `PERSONAL_CAPABILITIES`); signed licenses (`fl1.…`, `verifyLicense`, `signLicense`, `LicenseDetails`, the issuer's `ExtensionRelease` and `RevocationList`); Settings › License (the entered license, what it says, the packages installed for it); the `extensionRows` table (docs/extending.md) |
| `updates.ts`, `update-control.ts` | the release manifest and its flags, versions and ranges (`compareVersions`, `satisfiesRange`), data steps (`DataStepHeader`), the handover plan; the update control channel (`CONTROL_COMMANDS`, capability tokens, `DENIED_TABLES`), the checker's report, and an update's records, questions and actions |
| `workers.ts` | the admin's switch (`WORKERS_OPTION`, the `workers` hub option) and Admin › Workers' views (`WorkerView`, `WorkerTasksView`, the event loop's `LoopView`) |
| `subagent.ts` | `hub/subagent`'s args and limits (`SubagentArgs`, `SubagentLimits`), `SubagentScope` (what a subagent may use: never more than its caller), `SUBAGENT_ALWAYS_FNS` |
| `context-owners.ts`, `context-sources.ts`, `context-trace.ts`, `context-costs.ts`, `context-insight.ts` | context groups, owners, levels and proposals; context sources (kinds, file rules, the file ledger `sourceFiles`, syncs, `ListedFile`); search and crawl traces (`hub/ctx_trace`); what context spend was for (`ContextAttribution`, shares, the daily rollup); the Context page's views (costs, activity, usage, feedback, test questions, contributor measures) |
| `zdr.ts`, `model-names.ts`, `people-only.ts`, `stores.ts` | zero data retention for the whole hub; the one name a model sees for a fn (`fs__read`); fields only a person sets (`peopleOnly`); a system's own SQL store and where it lives (`StorePlacement`) |
| `connections.ts`, `approvals.ts`, `package.ts`, `link.ts` (build 9 changes) | instance-scoped connects (`ConnectDecl.scope: "instance"`, `InstanceConnect`, `UserConnection.instance`, hub link `instanceConnect`); `ProposeRun.for` / `chat` / `ask` (`ProposalAsk`, filled on approve as `answer`); `AddInstance` (web `addInstance`, hub fn `hub/add_instance`) |

The web app gets the zod-free manifest of `hubWebSpec` from `packages/web/src/api/manifest.gen.ts`, written by
`npm run web:manifest`. `npm run check` fails when it is stale.

### What a model sees: `@aeye/schema`

zod is ayepi's: the API and link wire, config, stored records. Everything a model is shown or answers in is an
`@aeye/schema` (`a`) schema, rendered per model by aeye's request planning (`prepareRequest`: strict where the model
takes it, records as pairs, recursion as JSON text, past the provider's tool cap a `run_tool` dispatcher) and decoded
back through the same plan, with mistakes told to the model in `@aeye/schema`'s error format (the model's JSON with
markers, "did you mean").

- **gin types → `a`** (`core/src/gin-a.ts`): `ginBundle(type, opts)` is a gin type's value schema over
  `HarnessGrammar` (gin's grammar plus `FnName`), bound per prompt with `(registry, names)`. A fn-name field
  (`g.fnName()`) is `FnName`: a codec over the prompt's `ModelFnNames` (the model writes `fs__read`, code gets
  `fs/read`); the prompt `learn`s cut names before core decodes (the agent's streamer waits on each finished call).
  `checkGinValue(type, value)` is the value check every caller uses (a run's args, a form, a system's value): the
  code shape (`LENIENT`), problems by dotted path. gin has no zod any more (`toValueSchema` is gone).
- **Hub agents**: a fn's signature (`catalog/signature.ts`) has `check(args)`, the model bundle `argsFor(names)` and
  the LENIENT `argsJsonSchema`; tools are `a` bindables, static `run` decodes `args` by the named fn (`.dependent`).
  Core answers bad args itself (`errorFormat` `list`, at most 1,000 characters) and retries in the job; the hub
  records each refused call as an invalid-input run ("Thinking harder") and the repairs core made on the run.
- **Dynamic tool calling** (aeye's `resolveTool`, `execution/agent.ts` `#calledTools`): a native call naming a fn the
  step didn't send (the model read its name in a search hit, a card or a guide) is looked up before core stops it as
  "Tool not found". `calledFnResolver` (`boot/hub-fns.ts`) applies exactly `hub/fns_load`'s checks (`fnRefusal`:
  visibility to models, systems on for the chat, a subagent's or plan agent's scope, the person's access, availability
  and roles) and the chat's fn mode as the turn's tools apply it (`fnModeHides`), then loads it into the chat within the
  agent's `maxTools` (`fitTools`): the tool joins the step (`keep`), or, with no room, runs this step only. Its call
  records and suspends like any (the planner's `calledTool` builds it as the mode would send it), so it runs on the
  normal run path. A fn the person can't see, one not for the model or a subagent's list leaves out reads as not found;
  any other block (offline, another system, the fn mode, an agent the hub runs itself) answers the call with what
  blocks it, running nothing. Each lookup is logged (`agent.tool-resolve`).
- **Systems' calls** (`sdk/src/server/llm-wire.ts`, hub `execution/gateway.ts`): a system sends each schema as its
  LENIENT JSON Schema; the hub rebuilds it (`a.fromJSONSchema`, cached by JSON), its provider plans for the real model,
  and the hub decodes each finished call (and a structured output) through that plan before streaming it back: the
  code shape, or the raw args with `invalid` (the model-facing message, which the system's prompt answers with).
- **Examples**: every example a model reads is written by
  `@aeye/schema`'s encoder for the schema it illustrates, for the plan it is sent with, never as hand-written JSON and
  never through the fn-name guess (`ModelFnNames.text` skips them; it stays for prose). The tool: deferred values
  (`deferEncode`: the code-shape value and the schema that writes it), which core's `prepareRequest` fills once the
  provider has planned the request for its model (`fillRequest`), so they follow the exact plan, adjustments and the
  `run_tool` dispatcher included. Before a plan (estimates, previews, records with no pinned plan) a value reads as its
  fallback, the code shape with the prompt's fn names (`plainDeferred`); token estimates count that. Where each comes
  from (`hub/src/contextor/examples.ts`):
  - a tool's own examples (a fn's native tool, each static tool, `run`'s): deferred values of that tool's args;
  - static mode's fn cards (in the prompt, a result's exposed cards, a suggestion, a page of `hub/fns_examples`):
    `run`'s args for the fn, a deferred value of that part of `run` (`path: 'args'`) with its fn-name fields as the
    model's tools spell them: where the dialect writes records as pairs (OpenAI strict, Anthropic strict, Gemini's
    OpenAPI subset) `run` takes args as ONE string of JSON text, elsewhere as an open object; a fn the prompt decodes
    is read back by core with its own args, any other by the hub (`StaticChatMode#run`: the text parsed, its fn names
    read back, the fn's own check); the text protocol's: the code shape with the prompt's fn names, as the hub reads a
    `<run>` block back;
  - tools mode, a fn that isn't a tool of this request (a suggestion, a page of `hub/fns_examples`): as its tool would
    take them once loaded, planned alone for the model, kept from the speller (`verbatim`);
  - a hub fn's own output (static `inspect`'s card, kept on its run) and anything outside a prompt (an MCP, the web):
    the code shape with the calling prompt's fn names (`writerForRun`), or plain;
  - an example's result: as results reach the model (`ModelFnNames.value` by the fn's result type);
  - a schema's own `.example()` (the program tools' `signature` args): written per profile by `@aeye/schema`.

  Every value must read back as itself through its schema, or it shows its fallback (a stale example; an optional
  nullable field a strict dialect can only write as `null`, where leaving it out is the example's meaning).
  `scripts/examples-encoded.test.ts` writes every fn's examples (hub and systems, plus one with a record, an optional
  field and a fn's name) for OpenAI strict, Anthropic strict, Gemini and a lenient model, in tools mode (a few tools a
  request and all at once, past the dispatcher), static mode (the static tools, `run`, the cards as `run`'s args) and
  for fns that aren't tools here, and reads each back through the schema it was sent with.
- **Systems' prompts: the system sends the code-shape example, the hub's plan writes it.** A system's prompt is
  rendered in the system, but planned on the hub (the gateway rebuilds the request; its provider plans for the real
  model), so a system can't encode for that plan itself. Decision: the system's `HarnessProvider` forwards each request
  through core's `deferRequest`, which renders its templates (`{{encode}}`, `{{schema}}`, an encoder in a
  function-form instruction or input) for a stand-in plan whose encoders write deferred values; they cross the link as
  plain text and the hub's provider fills them through the plan it makes (`prepareRequest`), messages and tool results
  included, every round. No new link field: the values are self-contained text. Authoring prompts write their example
  calls with the SDK's `ShowArgs` (`AuthoringAgentInput.instructions` and `AuthoringToolInput.instructions` may be
  `(show) => text`): `show(tool, args, path?)` is a deferred value of that tool, carrying the tool's lenient schema when
  it isn't offered this round (stage-gated), so it is written as that tool would be sent to this model; a tool that is
  never strict needs none (its dialect writes the code shape). A worked example for another instance than the
  session's (widgets' proposal for another source) can't be written by the session's typed schema and stays as written.
  A hub provider a system serves (`RemoteProvider`) gets the hub's prompts with their deferred values already written,
  through a plan for the declared model (the system re-plans the lenient schemas, which lack the hub's fn-name codec).
  The test kit's fake hub fills them through a lenient plan as the hub would (`filledWire`), keeps what the system
  sent (`sent`), and `examplesChecked(sent)` reads every example call back for each dialect (`DIALECT_MODELS`): the
  code, api, database, input and schedule authoring tests assert it.
- **What stays zod and why**: `zod-gin.ts` (`ginOf` / `ginAs` / `toolArgsOf`) turns ayepi's zod API types into gin
  wire types (a fn's args travel as a gin `TypeDef`; the model sees them through `ginBundle`); `@fnloom/core`'s
  contracts (`llm.ts`, `link.ts`, records, `AgentState`), env slices, and `@ayepi/mcp`'s `define({ args })`.

**Memory** (measured on a prompt-render stack on :4362, 150 planned prompts of `hub/chat` and
`hub/chat_small`, the hub's working set every 10). After the move: 351 MB at start, ~390 ms per planned prompt; the
working set climbs ~6 MB a prompt until V8 collects (round 80–90, ~770 MB) and then ~1.5 MB a prompt, which is the
collector's pace, not the schemas: in process, binding and planning all 135 hub fns' args for a fresh prompt on
OpenAI / Claude / Ollama in turn keeps the heap flat at +35 MB after 150 prompts (4 cached binds per tool × 3
dialects), 25 ms a plan. The old path rebuilt zod per forwarded call (~130 ms) and, on Anthropic, grew the heap per
`toJSONSchema` call (aits `packages/schema/PERFORMANCE.md`, "Step 3").

## The SDK (`@fnloom/sdk`)

Pure builders, implemented now: `g` (gin's registry; `json()` for untyped JSON), `system().with()`, `fn`, `handler`,
`linear`, `steps`, `type`, `setting`, `attachment`, `kind` (and `kinds.x.fn()`), `context`, `arg`, `hook`, `mention`,
`embedder`, `sectioner`, `sectionKeys`, `action`, `agent`, the hub's own contract `hub` (its `llm` kind, its fns,
mentions, sectioners and the `ContentRef` / `LongText` types), `manifestOf` (contract → core `Manifest`, hashed),
`client()` and the renderer prop types (`FnViewOf`, `AttachmentViewOf`, `InputViewOf`, …), `RESOURCE_VIEWER`.

A type ref (`fs.types.Entry`) is a real gin extension registered in `g` under its qualified name, so it is usable as a
field and serializes by name; its methods' args are `self` plus their own args.

**Build 6** adds `ctx.ai()` on every ctx and `hubAi(system)` (an `@aeye/ai` instance over the hub link `models`), `RunningSystem.patch` / `examples()`, the `context/` watch in dev, and `server/supervise.ts` (env allowlist, permission flags, crash backoff), which the hub supervisor and fs hosting share.

**Build 7** adds `authoringAgent()` (`authoring.ts`: a staged agent over `agent()`, find → inspect → draft → check → fix → save, each stage's tools shown once the one before is done, with the `authoredFn` result), `system({ grants, configComponent })`, the test kit `@fnloom/sdk/testing` (`testing/`: `testHub`, `callFn`, `mockModel`, `realModel`, `preview`, `kindProps`, `contextFolder`), and in `server/` the allowlist proxy (`proxy.ts`: `AllowlistProxy`, `proxyEnv`, `guardedEnv`, refusals sent to the hub) with the socket guard every supervised child preloads (`socket-guard.ts`, `hosted-network-guard.ts`: `NETWORK_GUARD`, so raw sockets reach only the proxy and the hub; moved here from fs so fs's hosted systems and the hub supervisor's installed instances share it, each instance with its own proxy of its `grants.network`) and `AccessDeniedReader` (Node permission denials read from the child's stderr) beside `NodeStarter`.

Since the system-pages move (2026-11-29) the SDK also holds what remote-service systems share: `RemoteAuth`, `TypedAuth`, `RecordAuth`, `RemoteCredentials`, `ConnectKeyRecord` and the secret paths (`remote-auth.ts`, moved from core beside the connect helpers), `AppParts` (`app-parts.ts`, `APP_PARTS`: the admin parts, links to the app's places and sizes a page gets beside its host) and `@fnloom/sdk/client-ui` (`src/client-ui/`: the page state helpers the web app re-exports, `Loaded`, `Task`, `problemText`, `checkPaths`, `draftFields`; the remote-service form parts `RemoteAuthFields`, `PairRowsEditor`, `InstanceNameField`, `AddServiceDialog`, `ServiceRows` and their logic; and `client-ui/testing`, the page fakes), bundled into the mcp and api client builds.

**Build 9** adds `@fnloom/sdk/program` (`sdk/src/program/`: the gin program runtime the `code` and `api` systems share: session prefeed, the validation pipeline, the scope-read walk, stoppable execution with `fns.<system>.<name>(…)` over `ctx.call`, and the authoring tools on `authoringAgent()`), `system.instanceConnect`, `propose` with `for` / `chat` / `ask`, and the test kit's recorded proposals (approve with an answer, or decline).

**Built by the SDK lane** (interfaces in `sdk/src/server/index.ts` and `sdk/src/ctx.ts`): `LinkHost implements
SystemHost` (the WebSocket link with ayepi peers, pairing keys via `KeyStore`, `FnCtx` / `ActionCtx` /
`SystemCtx` services, outcome helpers, resume by call key, the outcome journal), the forwarding aeye provider
(`HarnessProvider`), the MCP face, and the chat-side client runtime that provides `SystemClient` and
`RESOURCE_VIEWER`.

## The hub's modules

Each module is a folder in `packages/hub/src` with an `index.ts` of interfaces (TSDoc on every member). Modules talk
through those interfaces, the typed `EventBus` (`bus.ts`) and the `HubServices` container (`boot/index.ts`), never
through each other's implementation files. Each module's handlers are installed as `@ayepi/plugin` plugins over
`hubWebSpec` / `hubLinkSpec` by the api lane's boot code.

| Module | Interfaces to implement | Libraries it uses |
|---|---|---|
| `store/` | `HubStore`, `Table`, `VectorIndex`, `TextIndex`, `AyepiPorts`, `StoreFactory`; `rows.ts`, the one paged-read helper (`rows`, `allRows`, `someRows`, `cappedRows`, `filteredPage` for a filter the database can't run) | better-sqlite3, sqlite-vec (768), Kysely, `@ayepi/sqlite` (work + rate ports) |
| `catalog/` | `Catalog`, `FnSignature`, `KindDescriber` | `@aeye/gin` (`parse`, `compatible`, `typeClosure`), `@aeye/schema` through core's `gin-a.ts` |
| `link/` | `LinkService`, `SystemConnection`, `PairingService`, `ConfigService`, `Supervisor` (build 6: `reads.ts`, the link reads checked as the run's person, and `grantPairing`) | `@ayepi/core` peers, `@ayepi/node`, `@ayepi/updown` |
| `execution/` | `RunService`, `PolicyEngine`, `LimitResolver`, `Ledger`, `LlmGateway`, `AgentLoop` | `@ayepi/work`, `@ayepi/rate`, `@aeye/core` (`Prompt`, `PromptSuspend`), `@aeye/ai`, the provider packages (`@aeye/openai`, `@aeye/anthropic`, `@aeye/google`, `@aeye/openrouter`, `@aeye/aws`, `@aeye/ollama`), `@aeye/models` |
| `chat/` | `SessionService`, `TurnService`, `ReplyRule`, `MessageEnricher`, `StateService`, `DeliveryService`, `UndoService`, `SuggestionDecider` (`suggestions.ts`, build 3: picks the suggested fns and context by score or the decision model, and records the ones not used with a reason) | core records |
| `index/` | `Embedder`, `Embedders` (the embedders connected now, pooled), `EmbedPool` (`pool.ts`: one embedder served by several instances, batched, ordered and failed over; its instances are `models/pool-members.ts`, shared with the model pools), `EmbedderSettings` (`embedder-setting.ts`: the admin's embedder pair, `hubOptions['embedder']`, env as the first default), `Indexer` (builds a new space when the document embedder changes), `Search`, `Suggester` | `@ayepi/work` batches, `@aeye/resources` |
| `api/` | `PasswordHasher`, `Authenticator`, `ContentStore`, `PushService`, `EventRelay` | `@ayepi/auth`, `@ayepi/files`, `@ayepi/otel`, `@ayepi/cache`, `@ayepi/rate` (sign-in), `@ayepi/push` |
| `boot/` | `HubServices`, `RunningHub`, `StartHub`, `COMPONENTS`; env slices in `env.ts`, merged as `HUB_SETTINGS` (`mergeEnvs`; `.env.example` is generated from it by `scripts/env-example.ts`); the hub fns (`hub-fns.ts`) and the admin fns (`admin-fns.ts`), which run the same `AdminOperations` (`api/admin-ops.ts`) as the web admin endpoints | `@ayepi/env`, `@ayepi/log`, `@ayepi/updown`, `@ayepi/codec` |
| `graph/` (build 7) | the system and global graph (`graph.ts`): nodes and edges from stored rows through the hub database's queries, filters, focus with hops, collapse, the cap with `GraphMore`, the asker's visibility; served by `api/web/graph.ts` and the hub fn `hub/graph` | core `graph.ts` |
| `bus.ts` | `EventBus`, `HubEvents` | — |
| `contextor/` (build 2) | `PromptPlanner`, `ChatMode`, `Contextor`, `TokenEstimates`, `ModelLimitsService`, `ContextGraph` (factories typed by `ChatModeFactories` / `ContextorFactories`) (build 6: `brought.ts`, what a context brings every time: its imports and fns, for every contextor and `hub/ctx_load`) | `@aeye/core`, `@aeye/gin` (`toCode`, `toCodeDefinition`), `@aeye/models` |
| `resources/` (build 2) | `ResourceLibrary`, `Converters`, `FormService`, `ResourceReader`, `MessageContent`, `ContextLibrary` | `@aeye/resources` (registry, converters, `sectionVersion`, `fetchResource`), `@ayepi/files`, `@ayepi/work` |
| `mcp/` (build 2) | `McpRegistry` (with session secrets), `McpScopes`, `McpEndpoints`, `McpTokens`, `McpGrants` (a grantee system's MCPs and session tokens over the link) | `@ayepi/mcp` (`McpRouter`, `mcpSourceServer`, authorizers), `@ayepi/auth`, `@ayepi/rate` |
| `query/` (build 3) | `QueryService`, `ListSource`, `FieldAccessors`: one source per list in `LIST_FIELDS`, filters and sorts server side (pushed down where a source can, else the in-memory evaluator in `evaluate.ts`); the `query` and `listValues` endpoints and the `hub/query` fn | core `query.ts` |
| `metrics/` (build 2) | `ModelCallLog`, `FnMetricsService` | core records |
| `models/` (build 2) | `ModelRoles`, `ModelGateway`; `RemoteProvider` (build 4): an aeye `Provider` for each provider a connected system declares, registered as `<system>/<name>` | `@aeye/ai` and its providers, `@aeye/aws` |
| `access/` (build 4) | `AccessService` (`StoreAccessService`), `AccessScope` (`ActorScope`): who may see and use each system, fn, context item, resource root and connection; serves `accessSlice` and the system link's `shareFn` and `usableFns` | core `access.ts` |
| `connections/` (build 4) | `ConnectionService` (`StoreConnectionService`): per-person connections to `connect` systems, their credentials as secrets the person owns, the OAuth redirect `GET /connect/callback`; serves `connectionsSlice` and the system link's `connectionUpdate` | core `connections.ts` |
| `workers/` (2026-12) | `HubTasks` (`tasks.run()`: the hub's heavy work as worker tasks on `@ayepi/work`'s `worker.cpu` queue, falling back to the hub), `WorkerBroker` (the local pool's channel), the tasks themselves (`tasks.ts`), `worker-main.ts` (a worker process), `zips.ts`; `metrics/loop.ts` (`LoopWatch`, `during`); serves `workersSlice` from `api/web/workers.ts` | `@ayepi/work`, `node:net` |
| `sources/` (0.9.1) | `ContextSources` (`service.ts`: syncs, the file ledger, deciding, imports, dry runs, rollback, pause), the source kinds (`kinds.ts`: `zip`, `files`, `local-folder`, and `SourceKindDriver` for an extension's), `pick.ts` (a model picks files by name), `removal.ts` (taking a file out removes everything made from it), `personal.ts` (files that look like they hold personal details wait for a person) | `jszip`, core `context-sources.ts` |
| `context-owners/`, `context-costs/`, `context-insight/`, `questions/` | context groups, owners, levels and proposals; what context spend was for and its daily rollup; the Context page's tabs (`context-insight/trace.ts`: search and crawl traces and the tester, usage, costs, activity, feedback, test questions, contributor measures); context as questions and answers | core `context-*.ts` |
| `updates/` (0.9.1) | `UpdateService` (`service.ts`: finding new versions in the signed feed, the compatibility check run sandboxed, installing through the launcher, the update control channel, questions and actions, rollback), `backup.ts`, `ownership.ts`, `intake.ts` (below); `@fnloom/hub/updates` is what the CLI, the launcher and the desktop app use | core `updates.ts`, `update-control.ts` |
| `extensions/` | the extension contract and loader (`index.ts`, `load.ts`), hub fns from extensions, Settings › License (`hub-license.ts`, `license-api.ts`) | core `capabilities.ts`, `license.ts` |
| `jobs/`, `telemetry/`, `marketplace/` | scheduled jobs once across hubs; `HUB_METRICS` and exporters; marketplace sources (docs/extending.md) | `@ayepi/work` |
| `fns/` (build 5) | `FnSearch` (`StoreFnSearch`: text and semantic fn and context search in the hub database, filtered by kind, system, instance, visibility, types, mode and name), `FnExamples` (the `fnExamples` table, embedded, paged, picked for the prompt), `FnFactsService` (mode, types read and written, freedom, cost estimates by `CostEstimator`, run times; tables `fnFacts`, `fnTypes`, `fnUses`), `FnModeGate` and `AutoModeClassifier` (chat mode), `ClientLogs`; serves the link's `searchFns`, `fnExamples` and (build 6) `examples` (a system's runtime examples); `KindCostEstimator` asks a kind's system (`estimate`); saved fns keep their earlier versions in `fnVersions` | `@aeye/core` (classifier prompt), the store's vector and text indexes |

Build 2's modules are wired into `HubServices` (`contextor`, `resources`, `mcp`, `metrics`, `models`) and built by
their `create.ts` factories (`BUILD_2_MODULES` in `boot/modules.ts`); each serves its own web slice from its plugin in
`api/web/`. Build 4 adds `HubServices.access` and `HubServices.connections` the same way; `api/web/build4.ts` serves
`accessSlice`, `connectionsSlice` and `pickerSlice` (`api/web/pickers.ts`: `pick` per source, filtered by access).

The Vault (2026-12-01) is `vault/`: `VaultService` (`StoreVaultService`: entries, values sealed in `secrets`, the rules, the
audit, the reads systems make for runs), `VaultGuard` (every secret value in memory, masked back into its placeholder by one
Aho-Corasick pass in the logger, the store's writes (`vault/store.ts`), the event relay, model requests and runs), the
hub fns `hub/vault_*` and `api/web/vault.ts`; the code and api systems read entries over `vaultRead` (`ctx.vault`).

Build 8 adds `data/` (`DataService`, `StoreDataService`: records of stored types, filters and sorts pushed into SQL,
text and semantic search through the store's indexes, `recordVersions` history; the hub fns `hub/records_*`,
`hub/record_*`, `hub/data_sets`; served by `api/web/data.ts`) and (widget pass) `tables/` (`hub/read_table`, `hub/visuals`,
`hub/row_actions`, the quiet read `readFn`, the streamed export `GET /api/export` and the start-up migration of build 8's
`hub/widget` fns to the `widgets` system; `api/web/tables.ts`). Widgets themselves are the bundled `systems/widgets`
system (the `widgets/widget` kind, `make_widget`, `save_widget`). `boot/identity.ts`
(`HubIdentityService`) owns the hub's display name; `catalog/versions.ts` writes `itemVersions` for every manifest
section (build 5's `fnVersions` and build 7's `typeVersions` rows are moved in on start); `boot/hub-groups.ts` names the
hub fns' API groups and the catalog writes the `<system>/api` context items; `chat/mention-requests.ts` keeps mention
search requests; the run gate asks a fs-like system's `flags` before the mode gate and policies. In the web app,
`pages/DataPage.vue` and `DataTypePage.vue` (`/data`, `/data/widgets`, `/data/:system/:local/:id?`), `components/tables/`
(the generic `TableView.vue` over `table-state.ts`: pager, drill, row actions, inline edits, live, export, and a
`controls` slot where a system draws its own controls; the widgets system's chips are its client's), `components/results/` (the result view, the table and value cards, and the
registry host `App.vue` provides to every page; no charts and no ECharts since 2026-11-29: the widgets system draws
them) and `state/identity.ts`. In fs, `server/changes.ts` (bash change capture)
and `server/sensitive.ts` (the rule list, which replaced `secrets.ts`).

Build 7 adds to `link/`: `lifecycle.ts` (installed vs live: `goLive`, pending reviews, `approveReview` / `rejectReview`, test calls), `grants.ts` (the one enforcement guard on the link dispatcher and run checks, `RefusalRecord`s and the pause past `FNLOOM_REFUSALS_PAUSE`); `api/web/review.ts` serves the review page (`/admin/systems/:name/review`).

Build 9 adds `add_instance` (`api/admin-ops.ts`: a new hub-run instance from the system's bundled folder, `FNLOOM_BUNDLED_SYSTEMS`, or an installed instance's source; web `addInstance`, hub fn `hub/add_instance`), instance-scoped connections in `connections/service.ts` (rows keyed by system, instance and owner; the hub link `instanceConnect`; to-do phase 4 adds key-scoped ones, keyed by a system's own records: `ConnectDecl.scope: 'key'`, `FnDecl.connectKey`, and `link/migrate-api.ts` moving per-service api instances onto `api/Service` records), and proposals with `for`, `chat` and `ask` (the answer is checked against the ask's type and set at `args[into]` before the run starts). In the web app: `components/approvals/ApprovalAsk.vue` (an approval's form, drawn with the gin value editor) and, since item 9, the Claude pages in the claude system's own client (`systems/claude/client`: `/s/claude/sessions` and `/s/claude/session/<instance>/<session>`, drawn with the chat's own parts; the old `/claude` URLs redirect there with their query). Since 2026-11-29 the MCP servers and API services pages are the mcp and api systems' own admin pages (`area: 'admin'`, drawn by `system-pages/SystemPageHost.vue` under the admin layout at `/admin/s/<system>/<page>`, in the admin nav's Systems group while the system is live); `/admin/mcp-servers/…` and `/admin/api-services/…` redirect there with their tab and query.

The `link/` module also owns installed systems and fleets: `system.json` is checked by `checkManifest`
(`link/package/format.ts`, the zip format beside it), the per-instance facts (key, config, status, install, folders)
are the `instances` table while `systems` keeps the per-system ones (`migrateLegacyInstances` moved build 1's rows on
first start), and `FleetRouter` answers which instance runs a call. The CLI (`packages/cli`) drives all of it over the
web API, and its `hub-client.ts` is what scripts and tests sign in with.

### Workers: heavy work off the hub's loop

The hub's event loop does only quick work. What can hold it for longer (converting a file people add, the pictures of a
scanned PDF's pages, packing and unpacking system zips) is a **worker task** (`workers/tasks.ts`): a pure function from
a little JSON and some bytes to a little JSON and some bytes, run by `HubTasks.run()`.

- **Where it runs.** The launcher (`fnloom start`, `npm run dev`, the desktop app's runner; `scripts/stack.ts`) keeps
  `FNLOOM_WORKERS_LOCAL` worker processes beside the hub (default 2, 1 on a machine with 4 cores or fewer): the hub's
  own entry started with `worker` (`main.ts worker`, `workers/worker-main.ts`), which loads the task code and nothing
  of the web server or store. The launcher owns them, not the hub, so a hub restart doesn't end them: they reconnect.
  `FNLOOM_WORKERS=off` starts none; an admin's switch (Admin › Workers, the `workers` hub option) turns their use off.
  Either way, other work runs in the hub; reading a packed file never does (**Files read apart**).
- **Leasing through the hub.** Workers never open the database. A task is queued on the job queue's ports
  (`worker.cpu`, a named queue in the same store), with the run queue's priority rank and tags (`type:worker`,
  `task:`, `kind:cpu`, `pool:<pool>`, and the caller's `run:` tag); a hub leases it and hands it to an idle worker over
  the local channel (`workers/broker.ts`: a named pipe or Unix socket per data folder and port, `workers/paths.ts`;
  the worker proves itself with a token file in the data folder), with only the bytes it names. Inputs are content by
  hash (any hub on the data can run the task) or bytes in memory (only the hub that has them; another defers it while
  that hub lives). A result reaches its caller in memory on the same hub, or through the content store, where it is
  also kept by the task's key, so the next asker gets it at once.
- **Falling back.** Work under `FNLOOM_WORKER_MIN_BYTES`, with workers off, or with no worker connected runs in the
  hub. A person waiting gives a busy pool `FNLOOM_WORKER_INLINE_AFTER` before the hub runs it itself; background work
  waits for a worker.
- **Files read apart.** A Word, Excel, PDF or other packed file (by its declared type or by its first bytes, so its
  name doesn't matter: `readsApart` in `@fnloom/sdk/server/documents`) is never parsed in the hub's process, whatever
  its size. A free worker reads it, else a process of its own (`workers/apart.ts`, over `FileProcess` in
  `@fnloom/sdk/server/file-process`: memory and time limits, a scrubbed environment, one file and it ends). When
  neither can start, the file is refused with the reason. A file that stopped its reader is remembered by content in the
  work store and not read again until its content changes, fnloom is updated, or an admin chooses **Try again** on
  Admin › Workers. The fs and web systems read such files the same way.
- **Leases, retries, cancelling.** Each task on a worker is under a lease. The hub ends it when the task is cancelled,
  runs past `FNLOOM_WORKER_TASK_TIMEOUT`, or its worker goes away; a result that comes on an ended lease is refused
  (counted, logged, told to the worker). A worker that goes away mid-task means the task is tried again; a task that
  ends its worker twice is poison and isn't tried a third time. A task that can't be done (a damaged zip) answers with
  why at once (`TaskRefused`, its error's name kept). A cancelled run cancels its tasks by its `run:` tag on every hub
  and its running ones on this hub; a worker that can't stop within `FNLOOM_WORKER_CANCEL_GRACE` is ended, and the
  launcher starts another. A worker replaces itself after `FNLOOM_WORKER_RECYCLE` tasks.
- **Handover and resuming.** A held hub (a stop, an update's handover, `standby`) leases no tasks, as it leases no
  runs. A stopping hub lets its workers go first (`WorkerReleased`: the task goes back on the queue without spending
  an attempt), and the workers keep running what they had. Leases are tokens the hub signs with a secret every hub on
  the data shares (`workers/leases.ts`, kept in the work store), naming the queue item: a worker that reconnects says
  which leases it holds (`hello.holding`), and the hub that leases that item takes it over (`WorkerBroker.adopt`, also
  for callers already waiting when the worker joins) instead of running it again. A result that arrives first is kept
  for the item (`HubTasks.keepOrphan`, the work store plus content) and taken when the item is leased. A hub that just
  started waits a few seconds for its workers before running their work itself. A worker resends answers until the hub
  says `took` (or `late`).
- **Remote workers** (`workers/remote.ts`) connect to `/workers` on the hub's port (a WebSocket, one frame per
  message, the same protocol as the local channel). The hub challenges each; it proves itself with a one-time join
  token and the Ed25519 key it will sign with from then on, with that key, or with a reusable token (an admin's, or
  `FNLOOM_WORKER_POOL_TOKENS`). Tokens are stored as their sha-256 in the `workerRemotes` hub option. A remote worker
  that drops keeps its leases for `FNLOOM_WORKER_RECONNECT_GRACE`; a cancelled task that won't stop ends the remote
  worker process (`STUCK_EXIT`), and whoever runs it starts it again.
- **Pools and slots.** A worker serves the pools its token names (`cpu`: the hub's own tasks) and runs up to its
  `slots` tasks at once; the hub leases from the queue only as many tasks as its workers have slots (`cappedDoer`).
  Pausing a pool holds the `pool:<name>` tag on the queue (every hub); a person's task in a paused pool runs in the hub
  (or, for a packed file, in a process of its own).
  Tasks that fail for good (poison, the last attempt, a worker's refusal) go to the `worker.dead` named queue as dead
  letters, listed and tried again from Admin › Workers (only those whose input is content by hash).
- **Data access.** A local worker started under the permission model may read the content folder; the hub hands it
  the path of a content file instead of its bytes (`TaskFile`), and it reads only inside that folder. Remote workers
  get the bytes over their connection (`FNLOOM_WORKER_MAX_INPUT_MB`).
- **Sandbox and lifetime.** The launcher starts each local worker with plain Node (type stripping, no loader) under
  `--permission`, reading only fnloom's code and packages, its data folder's `workers` folder and the content folder
  (`scripts/stack.ts` `workerSandbox`); a remote worker (`fnloom worker --hub`, `scripts/worker.ts`) may also write
  its home (its key). A worker ends when its launcher's process is gone (`FNLOOM_WORKER_PARENT`), and, switched off
  by the admin (`<data>/workers/pool.json`), when it has finished what it runs (`PARKED_EXIT`); the launcher starts
  none until the switch is on again. SIGTERM drains a worker.
- **Progress, hashing, sectioning.** A worker's `progress` reaches the caller (`onProgress`) and a run's progress.
  `hub/hash` hashes content of `FNLOOM_WORKER_HASH_MIN` and more for the content store (`direct`: never queued, so a
  task settling never waits behind the queue); `hub/section` cuts texts of `FNLOOM_WORKER_MIN_BYTES` and more with the
  hub's own sectioners. Reads in the stores the hub keeps for systems (`stores/host.ts`) run on a read-only thread too.
- **Scaling.** `/internal/workers/depth` and `/internal/workers/metrics` (with `FNLOOM_WORKERS_METRICS_TOKEN`) give a
  pool's queued tasks, oldest wait, tasks in flight and workers, for an autoscaler; the hub never scales anything.
- **Vector search** on a SQLite database file runs on a read-only connection in a thread of its own
  (`store/read-thread.ts`, `FNLOOM_VECTOR_THREAD`), not as a task: it needs the database and answers in
  milliseconds. Inside a transaction it stays on the hub's connection. Hub data queries run on another such thread
  (`FNLOOM_READ_THREAD`), answering `timeout` at their deadline even before their first row, and so do the plain
  reads of each store the hub keeps for a system, capped (`STORE_READ_ROWS`) and paged to fit the link (`storeMore`).
  A thread runs its reads one at a time and starts a read's clock when the read starts there, so a read that runs
  too long ends its thread alone: the reads waiting behind it go to a new thread, each within its own deadline.
- **Model pools.** No hub code runs on a GPU: a GPU is a model server, and several of them serving one model are a
  pool. Every connected instance of the same model (one system, the same model id and `version`, Ollama's digest) of
  a chat or decision model is one `ModelPool` (`models/pools.ts`, worked out again from the hub AI's providers on each
  reload). When the provider a call is going to (a role's pinned one, or aeye's pick) is a member, `onModelSelected`
  (`execution/ai.ts`) hands the call to the member that should finish soonest (calls in flight plus one, times its
  measured time per call) and to a routed provider (`routedProvider`) that moves a chat (streamed or not) or decision
  to another member when one fails before anything came back; the `ModelCall` names the member that answered
  (`HubAiHooks.moved`). A failed member is backed off (`FNLOOM_MODEL_POOL_BACKOFF`, doubling to
  `FNLOOM_MODEL_POOL_BACKOFF_MOST`) and probed with one call; the request's own faults and calls their caller stopped
  don't count. The members' bookkeeping (`models/pool-members.ts`) is the embedding pool's (`index/pool.ts`).
  An agent run's queued model call carries `model:<id>`, so `QueueView.byModel` (and `hub.execution.pools.queueDepth()`)
  counts model calls per model on every hub. Admin › Models › Pools reads `modelPools`.
- **Measuring.** `LoopWatch` (`metrics/loop.ts`) keeps the event loop's delay per minute and hour
  (`monitorEventLoopDelay`) and logs every stretch over `FNLOOM_LOOP_HELD` that held the loop as `hub.loop.held`, with
  what was running (code that may hold the loop names itself with `during(label, work)`; link and web calls, jobs, runs,
  model calls and the indexer's queued work are named). With `FNLOOM_LOOP_PROFILE=on` a sampling profiler
  (`metrics/loop-profile.ts`) follows each hold with `hub.loop.profile`: the functions that held it, the fnloom code
  above them, and how long of it the thread ran at all (`ran` far under `ms`: the machine's other processes had the
  CPU). Long runs of store writes are paced (`store/paced.ts`): batches of about 15 ms, each its own transaction, the
  loop let run between them. Work the hub repeats is kept: declarations' canonical text (`catalog/canonical.ts`, so a
  reconnect with an unchanged contract compares almost nothing; a contract whose hash is the one stored is then taken in
  with no write and no `catalog.changed`, logged as `catalog.unchanged`, once one read of the system's fns and context
  shows nothing drifted from it: an origin or `declaredBy` that moved, a missing row, a declared item pending removal,
  a split injected item, an API index item out of step with the fns. A drifted row is logged as `catalog.repair` with
  what drifted, and the import runs in full, writing only what differs; an admin's Reimport writes it all again), each model's view (`AeyeLlm.models`), and the cells of
  rows that parsed to exactly their fields (`store/codec.ts`, so reading them again skips the schema parse). Admin ›
  Workers shows both, the workers, and the queue. `npm run bench:heavy` measures each kind of heavy work in the hub and on a worker.

### Several hubs on one data folder (update foundations)

An update starts the new version beside the old one, and a cluster runs replicas, so the hub never assumes it is the
only process on its data:

- **`_hub`** (`store/hub-meta.ts`, a bookkeeping table beside `_tables`): the data's generation (`HUB_SCHEMA.epoch`,
  only raised; a hub whose code epoch is below the data's `minReader` refuses to start), every version that ran and
  when, and every data step that ran. Data steps (`store/data-steps.ts`, headers from core's `DataStepHeader`:
  `expand`, `data`, `contract`) run once per `rev` and are recorded as `<id>@<rev>`, so a start doesn't rescan tables.
  Add a step to `HUB_DATA_STEPS` with a new id (never reuse one); change one by raising its `rev` (a test compares
  each step's code with `data-steps.lock.json`). The fn-names migration still runs at every start: an older hub on the
  same data may write old names again. Reads of `_hub` never create it, so a refused start changes nothing.
- **Backups** (`updates/backup.ts`): the database is copied to `<data>/backups` before a new version migrates it.
- **Run hosts** (`updates/ownership.ts`): every hub process has a boot id and says it is alive in the key/value store;
  runs carry the boot of the hub running them (`Run.host`). Restart recovery (`agents.recover()`, `runs.resend()`, the
  deadline watch) only touches its own runs and a gone hub's (taken by one hub, `claim`); a sweep every
  `FNLOOM_HUB_LEASE` takes over a gone hub's runs. Runs from before hosts (an older hub never says it is alive) are
  adopted only by an active hub while no other hub runs; a hub started beside another with `FNLOOM_HANDOVER=standby`
  takes no work and runs no recovery until its parent activates it (IPC `activate`), after the other has stopped.
  A hub started active beside a running pre-host hub can't tell it is there: the launcher must use standby. A run queued twice runs once (`take`). A wait on a run
  another hub settles is woken by its relayed event, and checked against the store every 2 s. Anything new that
  resumes work at start must check the host the same way.
- **Holds** (`RunningHub.intake`, `updates/intake.ts`): a held hub claims no job firings and leases no runs or model
  calls (`@ayepi/work`'s `backpressure`), and every stop holds first; a stop lets jobs that finish on hold run for most
  of `FNLOOM_SHUTDOWN_TIMEOUT` and never records a job it cut short as done. A parent process asks over IPC; the
  listener is attached before the hub starts, so a hold sent during start applies before any work.
- **Scheduled jobs** (`jobs/index.ts`) are `@ayepi/work` schedules on the job queue's ports: one firing per occurrence
  across hubs, keyed, with named leases (`NamedLeases`) so one job never runs on two hubs at once.
- **Queue priority and tags** (`execution/queues.ts`, `execution/queue-tags.ts`, `@ayepi/work` 0.8): each queued run and
  model call is pushed with its run's priority rank (urgent 3, interactive 2, normal 1, background 0), so every hub on
  the queue leases chat work before background work; the doers order what a hub holds by the same rank. Priority is
  strict and nothing ages it: chat work is bounded by people (one turn at a time per chat, one queued model call per
  agent), and runs lease without a cap, so background work waits only while chat work is visible. Every item carries
  `type:<work>`; a run's work also `run:`, `root:`, `session:`, `actor:` (ids only) and `cancellable` when the run may
  be cancelled; a job firing `job:<name>`. Cancelling or stopping a run cancels its queued work by its `run:` tag on
  every hub (and its job by id, which also reaches one just leased); its calls are cancelled one by one as before, each
  settling its run and answering its waiters. Deleting a chat first cancels its cancellable queued work by
  `session:` tag (`runs.cancelSessionWork`), then cancels each run. Always `WorkSystem.cancelQueued`, never the queue's
  raw `remove`, which would leave waiters hanging. `execution.queueView` (`QueueView`) counts the queue by type, run
  and chat and lists what is queued or leased, marking this hub's leased items (`here`, by `Run.host`); it also has
  tag holds for a later admin "pause this kind of work" control. Tag holds are cluster-wide: an update's handover
  holds one hub (above), never a tag. Items queued before tags (a 0.9.0 data folder, or a 0.9.0 hub beside this one
  until it stops) get their tags and priority from their envelopes at start (`adoptUntagged`, `classifyEnvelope`).
- **Live events** (`bus/relay.ts`): the events browsers hear (`crossHubEvents()`) are batched onto the store's bus
  channel (`AyepiPorts.bus`) and arrive on the other hubs' remote bus, which only the browser relay and run waits hear:
  nothing acts twice on another hub's work. Streamed text is joined per message in each batch. While a hub is alone
  (no other boot alive in `hub:boots`) it gathers nothing, and SQLite's pub/sub (`store/pubsub.ts`) writes and polls
  nothing; once another hub appears (checked every 2 s) both share it, polling every `FNLOOM_PUBSUB_POLL`.
- **Versions** between the parts: systems say their link protocols and SDK version in `Hello` (`protocols`, `sdk`; the
  hub speaks `LINK_PROTOCOL_MIN..LINK_PROTOCOL` and answers the one agreed; a protocol-1 system, built with an SDK up to
  0.11, refuses a body key it doesn't know, so its connection's peer sends only the keys protocol 1 has and none of the
  endpoints added since, `protocolPeer` over `LINK_V1_BODY_KEYS`; from protocol 2 the SDK drops unknown top-level keys
  (its link server runs with ayepi's `unknownKeys: 'strip'`), and gets every field. The other way round a hub up to 0.11 refuses such keys too: the SDK's
  `protocolHub` sends a hello it refuses for one again with only the protocol-1 keys, and once the welcome says protocol
  1 sends only those, `LINK_V1_HUB_BODY_KEYS`; a hub from protocol 2 drops a newer SDK's unknown keys on its
  `/link` server, `unknownKeys: 'strip'`; a refusal for such a key is told by ayepi's `unrecognized_keys` issue,
  `refusedUnknownKey`), `system.json` names the hub versions it is
  for (`hub`), and the web app sends `x-fnloom-ui` (`<version>;<apiEpoch>;<build>`; the socket's `ui` parameter); a
  window whose API generation the hub doesn't accept gets `409 ui-outdated` (core `uiVerdict`); another version gets
  `x-fnloom-ui-verdict: reload-offered` (a rebuild of the same version, or a `dev` app, is `ok`). Windows from before
  the handshake send nothing (`unknown`) and are let through: the first release that needs windows to reload must plan
  for those it can't tell.
- **Release flags** (`scripts/release/flags.ts`, `manifest.ts`, `sign.ts`): each release's snapshot
  (`release/snapshots/<version>.json`) is diffed against the last to compute the update manifest's flags, which the
  release workflow signs and attaches. `npm run release:flags` shows them before tagging; `npm run test:updates` runs
  two hubs side by side.

### Updates in the app

Settings › Updates and `fnloom update` drive `updates/service.ts` (`UpdateService`):

- **Finding.** The `update.check` job (`FNLOOM_UPDATE_CHECK_EVERY`) reads the channel index and every manifest on the
  path from this version, checks their signatures (`updates/keys.ts`, `updates/feed.ts`) and combines their flags, the
  strictest winning (`combinePath`). Admins get one inbox item per new version.
- **Checking.** The release's own checker (`check-<version>.mjs`, built by `scripts/release/updater.ts`, verified by its
  hash in the signed manifest) runs in a sandboxed child (`updates/sandbox.ts`) over this hub's facts; the hub answers
  its probes itself. `fnloom system check --against <version>` runs the same check for one system.
- **Installing.** The release's updater (`@fnloom/updater`, verified the same way) is handed to the launcher
  (`scripts/launcher/control.ts`, the desktop app's runner) with a capability token naming what it may do. Everything it
  does is a command on the update control channel (`CONTROL_COMMANDS` in core's `update-control.ts`), audited in
  `updateCommands` and keyed, so a command done before answers its stored result; `DENIED_TABLES` are never readable.
  The default workflow (`packages/updater/src/workflow.ts`) is a brief stop: plan (the check), confirm (when the
  update changes data or the check warns), stage (download and verify the runtime), backup, hold (the old hub takes
  no new work and lets what runs finish; holds are leases, `FNLOOM_UPDATE_HOLD`), switch (the launcher stops the old
  hub and starts the new one, and starts the old one again by itself if the new one doesn't get ready), current,
  finish. The side-by-side handover the foundations above allow comes later.
- **People.** Questions an update asks (`updateAsks`, answered with a gin type) and things to do after it
  (`updateActions`) wait on the page and in the inbox. Going back (`rollback`) is refused, with why, when the update
  changed data the version before can't read.

Only `fnloom start` and the desktop app run the hub with a launcher (`FNLOOM_LAUNCHER_CONTROL`, set in
`scripts/stack.ts`); a hub without one (`npm run dev`, `npm run live`, a hub embedded by hand) finds and checks updates
but can't install them, and an installed license package asks to be started again by hand.

### Subagents

`hub/subagent` (`boot/subagent-fns.ts`, `chat/subagents.ts`, core `subagent.ts`) hands a self-contained piece of
work to a fresh chat agent. The agent answers in a hidden chat of its own (never listed, deleted with the chat it came
from), for the same person, with the calling chat's settings and live session state but none of its transcript,
loaded fns or context: it knows its brief and what the context layer finds for it. Its turn sits under the calling
run's turn (`Turn.parentTurn`), so its spend counts as the chat's; its agent run is a child of the `hub/subagent` run,
so the run tree, cost roll-up, cancel and approvals all reach it. What it may use is never more than its caller's:
the person's access, the chat's systems and fn mode, every fn list a caller above it was held to
(`SubagentScope.fns`), and its own `fns` when given; the finding and loading fns (`SUBAGENT_ALWAYS_FNS`) are always
there. Nesting stops at `FNLOOM_SUBAGENT_MAX_DEPTH`.

Its limits are its own (`LimitSettings.subagent` in core `limits.ts`, the hub option `limits`, read in
`execution/limit-settings.ts`): what the caller asked, else the defaults (the admin's, else `FNLOOM_SUBAGENT_TIME` /
`FNLOOM_SUBAGENT_COST`; no step limit unless set). There is no built-in ceiling; one an admin set holds, a lowered limit
reported in the result's `notes`. Every limit in force carries where it came from (`EffectiveLimits` in the settings
view, `SubagentResolvedLimits.from`, `ResolvedLimits.turnFrom`, `LimitHit.from`) so every place that shows one says so.
Settings stored by an older hub (no `version`) have values equal to the old built-in ceilings read as unset, once. Its turn's cap holds its own calls only (the ledger
no longer holds them against the turns above), though its spend still adds to them; the `hub/subagent` call waits on it
with no deadline of its own (`SUBAGENT_WAIT_MAX`: it ends when its subagent does), not its caller's deadline, and goes to the background when its caller's turn runs out, so it
reports back. Steps are rounds of fn calls (`stepsTaken`). It reads a brief with each message (`subagentBrief`), is told
once to wrap up near its time, steps or spend (`<limit_warning>`, and its waits end), reports back when every call
waits on approval for `FNLOOM_SUBAGENT_BLOCKED`, and never answers empty (`partialAnswer`). `resume: <session>` carries
a stopped one on in its chat (`StoreSubagentService.resume`); a person's message in its chat joins its running turn
(`TurnService.send`, `#toSubagent`); `subagentView` shows it (its card and its opened chat).

### Limits that are hit

An error that stops something at a limit carries `FnError.limit` (`LimitHit`, core `limits.ts`): the kind, its value
and unit, its scope, who may change it and where. `LIMIT_KINDS` lists every measure that has a limit and `LIMIT_INFO`
its words, place and actions; `limits.test.ts` fails a kind without an action, and the web's `limits.test.ts` mounts
the shared `LimitNotice` for each. **A new limit doesn't ship without its kind and its action.** Changing one goes
through `changeLimit` (`chat/limit-changes.ts`): a running turn's or subagent's limit is changed in place (its
deadlines re-armed, `RunService.rearmTurn`), a stopped one carries on (`continueTurn`, or a background `hub/subagent`
with `resume`), and "from now on" keeps a turn limit as the chat's own (`Session.turnLimits`, read by the limit
resolver), within `LimitSettings.turn.ceilings` (none unless an admin set them) for anyone but an admin.

### Shared chats

A chat's owner shares it with a person (`shareSession`: `access` `send`, `view` or `none`), kept in the `sessionShares` table
(keyed by chat and person) and in the chat's participants (role `member` to send, `viewer` to read). Sharing with
named people needs `sharing.people` (fnloom Pro and Enterprise). Every list of chats reads the person's own chats and
the ones shared with them in SQL (`chat/sessions.ts`); `sessionPeople` lists who is in it. Each change publishes
`permission.changed` (`change: 'chat'`). Taking someone's send away stops the work they started there (and its
subagents and approvals), and removing them takes the chat from their list and open windows at once. The agent
answers every person's message, told who is asking; `Session.addressedOnly` makes it answer only a reply to it,
Reply all, or `@agent` / `@chat`. A message sent while the chat's agent answers joins that turn (`ChatMessage.joined`,
`TurnService.send`): the agent puts it in its conversation at its next step (`#takeJoined`, after its calls' replies),
closes the answer it had streamed and answers on below it; a final answer written meanwhile stands and the turn carries
on. An answer that ended without one covers every message left unanswered (`ChatMessage.covers`).

### Files the hub keeps, and who sees them

A file the hub keeps (`hub://resources/…`) says who sees it on its own row: `ResourceRecord.owner` and `share`. What a
person uploads or a run makes for them is theirs and `private` until they share it; a web page, a crawl and a context
source's file are nobody's and open (their folder's root sharing still narrows them); a file nobody can be named for (no
source kept, or a run that is gone) is the admins' alone. `resources/ownership.ts` (`FileOwners`) is that one rule, for a
new file and for one kept before files had owners.

Who sees a file is one SQL condition, `resourceVisible` (`store/visibility.ts`): lists filter by it in the database, and
`AccessScope.seesUri` / `seesUris` run it for the URIs asked about, so they can't disagree. Its owner sees it, whoever its
`share` lets in, and whoever sees something its owner used it in now (`fileUses`, written by `resources/uses.ts`):

- a chat its people sent it in, made it in, read it in or showed it in (the chat's owner and those in `sessionShares`);
- a stored record everyone who sees its type sees, whose value holds it (a field, a link or an embed; "kept from <file>" in
  a note doesn't count, so sharing a cropped picture never gives its original), or that it was exported to
  (`<system>/<record id>/…`; for a shared copy, `sharedFrom`, the files made of the original as it was shared);
- a context item that shows it as a picture.

A use names the thing, never the people, so unsharing or deleting the thing takes the file away with nothing to undo, and
a use counts only when the file's owner put it there. A file someone may not see answers 404 everywhere, its content's hash
too (`mayGiveContent`). Seeing it is enough to read, download and make context from it; only its owner or an admin renames,
deletes or shares it (`access` / `setAccess` with a `file` target; 403 for those it is shared with). A system reads files in
a run as the run's person. The data step `store.file-owners` (`store/file-owners.ts`) gives older rows their owners and
writes down what shared things already used.

### Model lists: batch-only variants

Some providers list a copy of a model that runs only in provider batches (aeye's `ModelInfo.batchOnly`, such as
OpenRouter's `:batch` models). The hub leaves them out of every model list (`execution/ai.ts`) and picker, never picks
one for a job or a chat (`isLiveModel` in core's `admin.ts`), and refuses a chat that names one, naming the model it
batches (`batchOf`) to use instead.

### Embedding lanes: a chat message's query first

Every embedding has a lane (core's `EmbedLane`), highest first:

1. **`chat`**: the query embedding for a person's chat message: the turn's suggestions (`IndexSuggester`, also while
   they type) and memory search (`MessageEnricher` recall).
2. **`chat-work`**: any other embedding a person or agent waits on, chiefly while a chat turn runs: fns that search
   (`hub/fns_search`, `searchFns`, record and example search), mentions, the context list's search. A search that
   names no lane gets this one (`SearchQuery.lane`).
3. **`background`**: indexing and re-embedding (`StoreIndexer`), and the context background jobs' searches (the
   duplicate check, the owners' sweep).

The lane decides the order everywhere the embedding waits: the hub's batcher has a queue per lane (`index/batch.ts`);
each embedding pool serves its lanes highest first, with an express slot beyond an instance's concurrency for the chat
lanes and one more for `chat` alone (`index/pool.ts`); the model-call queue takes a `chat` call as `urgent`,
`chat-work` as `interactive`, `background` as `background` (`lanePriority`); and a system's provider is told the lane
(`providerEmbed`'s `lane`, which the SDK puts in the call's metadata: `embedLaneOf(ctx)`), so a system whose service
can order its work takes it; a request with none (an older hub or SDK) is background. A search waits for its query's
embedding at most `FNLOOM_SEARCH_EMBED_WAIT` (1.5 s), then goes by words alone.

**Background work goes in small chunks.** Ollama and the cloud providers serve requests first come, first served, so a
chat query sent while a big indexing batch runs would wait for all of it there. Each pool therefore sends `background`
inputs in chunks of at most `FNLOOM_EMBED_BACKGROUND_CHUNK` (8) and keeps at most `FNLOOM_EMBED_BACKGROUND_IN_FLIGHT`
(1) background chunk in flight per instance; the chat lanes keep their full batches and express slots. A chat query
then waits at the embedder behind one small chunk at most (`pool.test.ts` checks it with a slow fake embedder). One
chunk of 8 is a fraction of a second on EmbeddingGemma on a CPU, and indexing keeps going one chunk after another;
raise the in-flight cap for a provider that serves requests in parallel, at the cost of a chat query waiting behind
that many chunks.

Decided 2026-12-11: the `embedder` system (an adapter for an EmbeddingGemma service fnloom doesn't ship) is gone; local search
is the ollama system's EmbeddingGemma, the hub's default embedder (`FNLOOM_EMBEDDER_DOCUMENT`), and the hub chunks
background work itself for every embedder, as above. A hub whose Search meaning still names an `embedder/…` model gets
an admin notice linking to Admin › Models › Roles (`index/embedder-gone.ts`).

Decided 2026-12-11: "I would do both as well for embed and chat requests. Chat requests should
have highest priority embedding work, then any other chat stuff like fns that use it, then background embedding work
for like ctx background stuff is last". "Both": lower the meaning-search wait to about 1.5 s, and let chat lookups go
before other embedding work.

### Keeping the web app's redraws small

A chat streams many tokens a second and long pages tick; the web app keeps what each one redraws to what changed.

- **Streamed words, once a frame.** `ThreadStore` holds a session's `token` and `reasoning` events and draws them on the
  next animation frame (`ThreadDeps.frame`, a short timer while the page is hidden): one new list of messages per frame.
  Any other session event draws the words before it first, so the order holds. An answer's live segments are read
  through a cell of its own (`liveOf`), so one answer streaming doesn't recompute the others.
- **Rows that didn't change aren't drawn.** `threadItems` takes the calendar day, not the clock. `ThreadPane` makes
  every answer's and question's props in one computed and keeps each as the same object while it holds the same
  (`chat/logic/stable.ts`); `ChatScroller` draws each row under `v-memo` on that object (its `memo` prop), so every
  reactive value a memoized row shows must come through it. Functions rows call are made once, never inline.
- **Markdown and code from where they were.** `MarkdownParser` parses growing text again only from its last unsettled
  block, `UiMarkdown` draws each block as its own component (`MarkdownBlock`), and the Shiki highlighter goes on from
  the grammar state after a growing code block's whole lines.
- **Clocks and polling.** `useNow` is one shared clock per interval, ticking on its boundaries and stopped while the
  page is hidden; `UiNow` gives part of a page its own clock (a running row's elapsed time), so a list doesn't redraw
  each second. Polling goes through `useLive` (`app/live.ts`), which asks nothing while the page is hidden and takes
  an `active` flag for polls that only run in some states. A burst of `capabilities` events is read once
  (`state/coalesce.ts`).

## Lanes and what they own

The lanes, their directories and who owns what:

| Lane | Owns | Builds |
|---|---|---|
| **template-docs** | `systems/template/**`, `scripts/docs/**`, `packages/sdk/AUTHORING.md` (generated), the fs `system-authoring` context | the template system, the authoring docs generator |
| **packaging** | `packages/cli/**`, `packages/hub/src/link/**`, `api/web/packaging.ts`, `systems/*/system.json` | the CLI, packages and zip install, data dirs and export, QR pairing (hub), fleets |
| **contextor** | `packages/hub/src/contextor/**`, `api/web/contextor.ts`, hooks in `execution/agent.ts`, `tools.ts`, `models.ts`, `providers.ts`, `chat/enrich.ts`, `turns.ts`, `catalog/catalog.ts` | chat modes, contextors, budgets, limits, the context graph |
| **resources** | `packages/hub/src/resources/**`, `api/web/resources.ts`, `api/web/context.ts`, hooks in `index/sectioners.ts`, `sectioning.ts`, `indexer.ts`, `link/resources.ts`, `api/files.ts`, fs `server/resources.ts` and `documents.ts` | raw storage, forms, readers, context from resources, memory |
| **web-system** | `systems/web/**` | Tavily search, page reading and rendering |
| **hub-platform** | the rest of `packages/hub/**` (with `mcp/`, `metrics/`, `models/`) | hub MCPs, model calls, fn metrics, invalid input, model roles, the hub fn surface |
| **sdk** | `packages/sdk/**` | the hub contract's new fns, ctx and client extensions, every modality in the forwarding provider, packaging checks, the QR display |
| **web** | `packages/web/**`, `ui-tests/**` | the UI for all of it |

Build 1's lanes (sdk, fs, data, link, execution, chat, api, web) built the first milestone; their files now belong to
the build 2 lanes above. A lane that needs a contract change it doesn't own writes it in its report (the schema, and
why).

## Dev workflow

| Command | What it does |
|---|---|
| `npm run typecheck` | `scripts/typecheck-native.ts mapper`: TypeScript 7 (`tsc -b`, incremental) over every project reference (core, sdk, sdk typetests, hub, web, systems, scripts, types), `.vue` files by Vue's content mapper (Vue Language Tools 4). The quick check while working; `npm run typecheck:server` checks only the projects without Vue. CONTRIBUTING, "Checks while working" |
| `npm run typecheck:stock` | `vue-tsc -b` (TypeScript 5.9) with a 22 GB heap limit (the full build runs out of memory at the default) over the same projects: the typecheck `npm run check` and `npm run build` (so releases) run |
| `npm test` | vitest `unit` (Node) and `web` (happy-dom) projects, only the test files that import what changed since the last commit (`--changed`; `npm test -- main` for everything since `main`); no live network. `npm run test:related -- <files>` for the tests of given files |
| `npm run test:full` | every `unit` and `web` test (`npm run coverage`, which `npm run check` runs, is the same with coverage); `unit` runs each `*.load.test.ts` with a small fixture |
| `npm run test:load` | vitest project `load`: the `*.load.test.ts` files at full size (`FNLOOM_LOAD_TESTS=1`, read by `loadSize` in `packages/hub/src/testing.ts`), one file at a time |
| `.github/workflows/test.yml` | CI on pushes to main (self-hosted runners, never pull requests): the `npm run check` checks, the unit and web tests in shards (`vitest --shard`, blob reports moved to the merging checkout by `scripts/ci/blob-root.ts`, merged with `--merge-reports --coverage` so the coverage floors are checked on the whole), `test:load`, `test:updates` and the desktop app's typecheck and tests. The release workflow calls it first and packs nothing until it passes; a commit main already passed is not run again |
| `npm run test:live` | `*.live.test.ts`: OpenRouter with `OPENROUTER_API_KEY` and a free model (`liveEnv`); the OpenAI, Anthropic and Google providers only for those named in `FNLOOM_LIVE_PROVIDERS` (they spend real money) |
| `npm run coverage` | tests with v8 coverage |
| `npm run lint` | `scripts/lint.ts --cache`: ESLint (strict type-checked, no `any`, no casts, Vue), one area (each workspace, `scripts`, `e2e`, `ui-tests`) per process so the type-aware rules fit in memory, with a cache per area so a rerun lints only changed files; `npm run lint -- packages/hub` for named areas |
| `npm run lint:full` | the same with no cache: the lint `npm run check` runs |
| `npm run web:manifest` | regenerate the web app's manifest from `hubWebSpec` |
| `npm run dev` | `scripts/dev.ts` over `scripts/stack.ts`: builds the web app, starts the hub (serving it) on `FNLOOM_PORT` (4300) bound to `0.0.0.0`, signs in as the admin from `.env`, pairs fs and (with `TAVILY_API_KEY` set) the web system with one-time tokens the first time, configures fs with this repository as its root. Data in `FNLOOM_DATA` (`.harness` for a checkout; `fnloom start` uses `~/.fnloom`). Keeps `FNLOOM_WORKERS_LOCAL` workers beside the hub. `FNLOOM_DEV_ONLY=hub,fs` runs a subset of `web` (the build), `hub`, `fs`, `web-system`, `input`, `widgets`, `artifacts`, `images`, `code`, `calendar`, `claude`, `ollama`, `schedule`, `tasks`, `api` and `database` (schedule, api and database only when listed; `.env.example` says what each needs) |
| `npm run live` | `scripts/live.ts` over the same `scripts/run-stack.ts`: bundles the hub (with the linked libraries) with esbuild and builds the web app into `.live/<commit>/` (`<commit>-<time>` for a tree with changes), then runs them with plain Node and nothing watched, on the same port, data and settings as `npm run dev`. Systems run from source, unwatched. README, "Running a stable stack" |
| `npm run dev:web` | Vite with hot reload on `FNLOOM_WEB_PORT` (4310), proxying the hub |
| `npm run dev:link [-- --email <person>] [--ttl 12h] [--to /chat/...] [--revoke]` | `scripts/dev-link.ts`: prints a dev sign-in link (`/sign-in#dev=<JWE>`, LAN, localhost and https) that signs the person (default the admin in `.env`) in without their password, made with the data folder's `dev-login.json` key; works on a hub with `FNLOOM_DEV_LOGIN_LINKS` on (dev and live stacks), never on a release build, a server or `NODE_ENV=production` (`packages/hub/src/api/dev-sign-in.ts`). CONTRIBUTING, "Dev sign-in links" |
| `npm run e2e` | `e2e/*.e2e.test.ts` (vitest project `e2e`): boots the stack (with the web system when `TAVILY_API_KEY` is set) on `FNLOOM_E2E_PORT` (4330), data `.harness-test/e2e`, and drives it with a free OpenRouter model; the graph contextor suite uses the local Ollama and is skipped without it |
| `npm run ui-tests` | `ui-tests/run.ts`: every UI feature script in `ui-tests/features/` against `FNLOOM_UI_URL`, at each layout (desktop 1440, laptop 1180, tablet 768, phone 390; wide 1920 and phone-landscape 844x390 for the features that ask); shots in `ui-tests/shots/<feature>/` |
| `npm run ui-tests:mock` | `ui-tests/mock.ts`: every UI feature against the web app's mock hub (builds the app and the fs and widgets clients, serves it on 4480 beside the mock on 4481); a feature that needs a live system the mock has no stand-in for (`realHubOnly`) is skipped, saying why |
| `npm run ui-tests:phone-overflow` | `ui-tests/mock.ts --phone-overflow`: the phone sweep (`ui-tests/features/phone-overflow.ts`): every app page, Admin section and tab, Settings tab, each system's admin pages, config page and own pages (`/s/<system>/…`), and Browse systems' details, at 390 and 360 wide, light and dark, on a mock with every system set up. Flags a page that scrolls sideways, a box past the screen's right edge (outside a contained scroller), text or a control cut off by a box that hides overflow, a table or strip that scrolls sideways with no fade or arrows to say so, and a value (address, path, id, number) cut short by an ellipsis with no tooltip. Whole-page shots in `ui-tests/shots/phone-overflow/<viewport>/`, findings (and each page's sideways scrollers) in `ui-tests/shots/phone-overflow/<viewport>-report.json`; fails while any page has one. `FNLOOM_UI_VIEWPORTS=phone` for one width, `FNLOOM_UI_PHONE_PAGES=ollama,admin-models` for pages whose name has a word; `FNLOOM_UI_MOCK_WEB_PORT`/`FNLOOM_UI_MOCK_HUB_PORT` move it off 4480/4481 |
| `npm run aeye:local [-- <aeye checkout>]` | `scripts/aeye-local.ts`: packs each `@aeye/*` package of a built aeye checkout (default `../aeye`) and unpacks it over `node_modules/@aeye/*` as real files (no links), to try an unpublished aeye change; `npm ci` puts the locked versions back |
| `npm run docs:authoring` | regenerate `packages/sdk/AUTHORING.md` from the SDK's sources (`scripts/docs/`); a new SDK export needs a place in `scripts/docs/outline.ts` first |
| `npm run docs:hub-surface` | regenerate `docs/reference/hub-surface.md` (the system link both ways, the hub's own fns, the web API) from the specs, their doc comments and the hub's manifest (`scripts/docs/surface-doc.ts`) |
| `npm run e2e:mock` | the web lane's puppeteer scenarios against its mock hub at phone, tablet and desktop in light and dark; shots in `packages/web/e2e/shots/` |
| `npm run build` | manifest, typecheck, then the web build (`packages/web/dist`, served by the hub) |
| `npm run check` | the web manifest, `.env.example`, authoring guide, hub surface and artifacts fonts staleness checks (`--check`), `no-enterprise --check`, typecheck, lint, tests with coverage |
| `npm run check:full` | `check`, then `test:live` and `e2e`: the gate before a phase commit (needs `OPENROUTER_API_KEY`; search by meaning needs a local Ollama with `embeddinggemma`) |

Tests sit beside the code as `*.test.ts`. Type-level tests use `expectType<Equal<A, B>>(true)` from `@fnloom/sdk`
and `@ts-expect-error` for mistakes that must not compile. Ports for anything started while testing: the given port,
or a free one above 4300, bound to `0.0.0.0`, stopped before finishing.

### Which tests run in a browser

A browser test (puppeteer: `ui-tests/`, `packages/web/e2e/`, the e2e suite's page checks) is only for behaviour that
can only be checked by rendering: layout and overlap at a screen size, focus and keyboard order, scrolling and
following, motion, and the real rendering of components (highlighting, diagrams, pdf pages, a system's renderer in the
built bundle). Everything else is a unit test, a component test (`@vue/test-utils` in the `web` project's happy-dom)
or an API-level test (a hub over its web API, as the e2e suite's API checks do). A browser check costs seconds per
screen size; the same fact checked in a component test costs milliseconds.

`ui-tests` checks that need no browser, to move in a later build (not converted yet):

| Feature scripts | What they check | Move to |
|---|---|---|
| `admin-runs`, `admin-llm`, `admin-models`, `admin-limits`, `admin-policies`, `admin-actor-settings`, `admin-resources`, `admin-system`, `admin-systems` | lists in order, a record's fields, a setting saved and read back | component tests over a fake caller; API tests for the saves |
| `url-state`, `url-reload` | each page and panel comes back from its address | router unit tests (`createMemoryHistory`) |
| `chat-manage`, `chat-modes`, `model-picker`, `model-roles`, `session-settings`, `settings` | a pick (model, mode, contextor, role) is saved and still shown after a reload | store tests plus an API round trip |
| `context-items`, `context-graph`, `fn-metrics`, `model-calls`, `hub-mcps`, `instances` | links and backlinks, the budget's parts, metric numbers, kind filters, a secret shown once, a fleet's instances | component tests over fixtures; API tests for the hub's answers |
| `invalid-input`, `fn-display`, `run-cards`, `turn-tree`, `message-details`, `timestamps`, `people`, `suggestions` | a run's status and words, whether a finished run keeps a card, tree nodes, date separators, participants, chip counts | component tests over fixture records |
| `mentions`, `undo`, `attachments`, `uploads`, `approvals`, `budget`, `commands`, `inbox`, `qr-pairing` (its answered and unknown pages) | search finds a file, an undo reverts a write, an upload becomes a resource, an approval or budget stop, a pairing's state | API tests, plus a component test for each view |
| `reconnect` | a run missed while the socket was down shows after it comes back | a connection-store test with a fake socket |

The rest stay in the browser: `responsive`, `scrolling`, `accessibility`, `motion`, `themes`, `shortcuts`, `header`,
`chat-shell`, `composer`, `streaming`, `live-runs`, `drawer-live`, `run-drawer`, `turn-controls`, `invoke`,
`markdown`, `viewers`, `renderers`, `resource-browser` (grid and thumbnails), `gin-editors`, `message-actions`,
`reasoning`, `states`, `sign-in`, `pairing`.

## Library asks

Still open:

- **@ayepi/core:** binary ws frames.
- **@ayepi/sqlite:** a `FileStore` over SQLite (the resources lane keeps a `SqliteFiles` in the hub until then).
- **@aeye/core:** `forget` counting tool definitions; a provider hook for the served context window.
- **@aeye/gin:** a secret marker for text fields (the web system's Tavily key is plain text today), so exports can carry
  config without its secrets.
- **@aeye/resources:** `CODE_TYPES` from a browser-safe subpath (core lists the code formats itself and the hub checks
  them against the library's at compile time); versioned converter ids (`htmlConverter@2`); `basenameFromLocation`
  for non-local `file://` URLs on Windows.
- **@aeye/resources:** robots.txt (parse a site's rules for a user agent and say whether a URL may be fetched, with its
  crawl delay). The web system parses robots.txt itself for `web/crawl` (`systems/web/server/robots.ts`) until the owner
  decides.
- **@ayepi/log:** a browser transport (batched lines sent to an endpoint, with the same levels and fields as the
  server's). The web app has its own log client (`packages/web/src/state/client-logs.ts`) until the owner decides.

Done in the next `@aeye/*` release (after 0.18.4): `@aeye/resources` pins the checked address in its url loader
(`guardedFetch`, `ResolveOptions.addresses`; the hub's imports use it, and the SDK's `followRedirects` takes its
`pinnedConnect`, which the web and api systems send through); `@aeye/models` says how each image model takes an edit's mask (`ModelInfo.imageMask`; the hub's
`models/image-masks.ts` keeps no table) and fills more embedding sizes and tokenizers; `@aeye/ai` has the
characters-per-token ratios by tokenizer and `estimateTokens` (`@aeye/ai/tokens` for core), which replace the hub's
and core's copies.

Done in `@ayepi/*` 0.11.1 and `@aeye/*` 0.18.4: `@ayepi/node` `perMessageDeflate` (the hub compresses browser
sockets with it, and the systems' link for a system on another computer: `api/http.ts` `isRemoteLink`) and
`heartbeat(ws, options)` (the `/workers` server uses it); `@ayepi/otel` reading a W3C `traceparent`; `@aeye/ai`
`isModelCapability` (the sdk's `server/llm.ts` and the hub's `models/remote.ts` keep no capability list of their own).

Done for build 2: `@ayepi/mcp` caller info, annotations, `McpRouter`, `BearerAuth`, views and `McpToolSet`;
`@ayepi/push` (web push, which the hub sends with); `@aeye/resources` converted versions and converters, the url
loader with page renderers, the folder resolver, sections of a version, `inferType` letting a name's extension beat a generic
`text/*` mime (which the hub's `RegistryConverters.typeOf` calls), and a Node ESM dist; `@ayepi/mcp` HTTP session
lifecycle (`idleTimeout`, `onSessionOpened`, `onSessionEnded`).
Done in the @ayepi/mcp release after 0.11.1: server progress notifications and elicitation (`caller.progress`,
`caller.elicit`; the hub's MCP calls report their runs' progress, a system's MCP face its runs' progress and forms) and
a proxy (`mcpProxy`, which `fnloom mcp` bridges with).

Settled in the libraries (fnloom carries no workaround):

- **gin:** `Type.toJSON()` has no `undefined` keys and `encodeLogical()` leaves absent optional fields out, so the
  SDK's `wireType` / `encodeValue` are plain calls; type names may be qualified (`fs/Entry`); a type reports the
  named types it refers to (`references()`, `typeReferences`, `typeClosure`), which the SDK's `referencesOf`
  and the hub's `TypeRecord.references` and `Catalog.typeClosure` use, so a system can load every type it needs
  from the hub.
- **@ayepi/core:** a handler's `data` is always there when its endpoint declares input, even an empty `{}`.
- **@ayepi/core (build 3):** the client's `unauthorized` hook (a refused call waits for it, then is sent once more over
  HTTP or the socket) and `wsTransport.reconnect()`; the web client passes `unauthorized` and reconnects after a token
  refresh, so `api/client.ts` no longer reads the wire format.
- **@ayepi/log:** `consoleTransport` binds the console's methods when it is made, and a string `error` field
  becomes `{ name: 'Error', message }`.
- **@ayepi/work:** `stop()` wakes its poll loop.
- **@aeye/resources:** structural section keys (`sectionKeys`, `splitMarkdownSections`, `splitCodeBlocks`, which
  the hub's sectioners and the SDK's `sectionKeys` use) and node/TypeScript import resolution (`resolveImportPath`,
  used by the fs system's documents and by its own file resolver).
