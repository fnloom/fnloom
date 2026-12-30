/**
 * `@fnloom/core`: the wire contracts every part of harness shares. zod schemas come first and every type is derived
 * from them, so changing a schema breaks, at compile time, everything that relies on it.
 *
 * - `primitives`: JSON, ids, units, names, priorities; `model-names`: the one name the model sees for a fn.
 * - `ports`: the port schema, default ports and the shared `FNLOOM_PORT` env field.
 * - `gin`: gin types on the wire; `gin-record`: the harness's own `record<V>` type and the registries that define it.
 * - `run`: who a run is for, progress, outcomes.
 * - `labels`: friendly names for qualified names.
 * - `status`: what a run says it is doing (status templates and their resolution).
 * - `resources`: resources, sections, content refs, links.
 * - `llm`: LLM requests and chunks on the wire.
 * - `manifest`: a system's contract as JSON, hooks and mentions; `inject`: injected context's targets and patterns.
 * - `link`: the system link specs (`hubLinkSpec`, `systemLinkSpec`).
 * - `records/*`: what the hub stores, and `HUB_TABLES`.
 * - `system-events`: the hub events systems subscribe to.
 * - `web`: the web API spec (`hubWebSpec`) and its events.
 * - `modes`: chat modes, contextors, model limits and what a prompt held.
 * - `context-graph`: context origins and weighted links; `context-questions`: context as questions (statuses, duplicate and contradiction flags, metadata, splits); `context-plan`: `hub/plan`'s decision trees (limits, answers, what is ruled out, the markdown export); `provenance`, `plan-research`, `plan-agent`, `plan-approve`, `plan-knobs`: a plan's research (cited sources, staged items and their uniqueness classes, the plan agent's settings and tools) and its approval; `context-notes`: people-only notes on items and an item's role in a plan; `people-only`: fields only a person sets, by hand; `context-owners`: context owners, groups and their levels, proposals, history and the sweep. `context-fit`: whether a piece of context is worth keeping (real content, a title, a source).
 * - `resource-forms`: raw content, converted and made forms, sources, families; `media-types`: what content is, from its bytes then its name.
 * - `model-calls`: every model call of every modality, and model roles.
 * - `action-messages`: status words a model writes for actions that don't come from fns (MCP tools): settings, templates, checks.
 * - `redact`: secrets taken out of what a model or a person reads (secret field names, secret-shaped text).
 * - `markup`: marks on a picture (`hub/Markup`), the mask and marked copy an image edit reads, and the notes a model reads.
 * - `metrics`: fn metrics.
 * - `package`: system packages, instances, pairing info, data exports.
 * - `records/mcps`: hub MCPs.
 * - `query`: the filter and sort standard every list shares, and each list's fields.
 * - `suggestions`: what a message was suggested and not, with reasons; the decision model setting.
 * - `claims`: parallel claims, what a fn's calls operate on so an agent's clashing calls run one after another.
 * - `image-embeddings`: where the index embeds images (a second vector space, or the text one).
 * - `embedders`: the embedder setting, the space being built, and embedding pools.
 * - `model-pools`: pools of instances of one model for chat, decisions and describing pictures.
 * - `auto-pair`: auto-pair secrets.
 * - `access`, `connections`, `system-providers`, `validation`, `pickers`: build 4.
 * - `registries`: registries, contributions, visual fits and result tables.
 * - `calendar`: calendar sources, read fns tagged `calendar` whose entries show on the Schedule page.
 * - `approvals`: fns that always ask, proposed runs and their previews.
 * - `decisions`: the decision model for systems.
 * - `config-secrets`: secret fields in a system's config.
 * - `context-files`: context folders (file headers, check problems) and what loading context did.
 * - `system-parts`: what a system added beyond its fns, context and types, for its admin page.
 * - `checks`: the bundle scan, a system's test report and component previews.
 * - `grants`: what a system may do through the hub, its config component and its stage.
 * - `system-pages`: whole pages a system adds to the web app (`/s/<system>/<page>`).
 * - `lifecycle`: installed vs live, reviews, item switches and refusals; `review-summary`: what a set of contract changes amounts to.
 * - `graph`: the graph of systems' items and their relations.
 * - build 8: `sensitivity` (sensitive files and their rules), `changes` (what a command changed), `identity` (the hub's
 *   display name), `versions` (every item's version history), `data` (the data system's records), `record-refs` (the relations declared refs make, `relationsOf`), widget pass: `visuals` (column facts,
 *   coverage-first ranking, the table and value cards), `tables` (shown results, row actions, table reads, export and
 *   routing; the widgets system's own contract is in `systems/widgets/shared/spec.ts`) and `widgets-v1` (build 8's hub
 *   widget contracts and their upgrade, for the migration), `api-index` (API groups and their index items), `mention-search` (resource
 *   search tied to a mention request).
 * - `vault`: the Vault: named, typed values (secrets or not) any fn can need, their scopes, rules, placeholders and audit.
 * - `capabilities`: what this hub may do, one set every part reads; `license`: signed licenses an extension turns more on with.
 * - `updates`: release manifests and their flags, combining a path of versions, data step headers, version ranges and the
 *   version handshake between the web app and the hub; `update-control`: the update control channel (capabilities,
 *   commands, tokens), the checker's facts and report, and an update's records; `backups`: whole-hub backups
 *   (`fnloom backup` / `fnloom restore`): a backup folder's manifest and Settings › Updates › Backups.
 */
export * from './primitives.ts';
export * from './model-names.ts';
export * from './urls.ts';
export * from './https.ts';
export * from './sandbox-page.ts';
export * from './modes.ts';
export * from './context-graph.ts';
export * from './context-questions.ts';
export * from './context-owners.ts';
export * from './context-costs.ts';
export * from './context-costs-items.ts';
export * from './context-trace.ts';
export * from './context-insight.ts';
export * from './context-fit.ts';
export * from './context-plan.ts';
export * from './provenance.ts';
export * from './plan-research.ts';
export * from './context-notes.ts';
export * from './plan-agent.ts';
export * from './plan-approve.ts';
export * from './plan-knobs.ts';
export * from './context-sources.ts';
export * from './action-messages.ts';
export * from './redact.ts';
export * from './source-kinds.ts';
export * from './source-systems.ts';
export * from './connect-providers.ts';
export * from './people-only.ts';
export * from './objects.ts';
export * from './ports.ts';
export * from './gin.ts';
export * from './gin-record.ts';
export * from './gin-a.ts';
export * from './issues.ts';
export * from './partial.ts';
export * from './run.ts';
export * from './labels.ts';
export * from './status.ts';
export * from './resources.ts';
export * from './resource-forms.ts';
export * from './media-types.ts';
export * from './llm.ts';
export * from './model-calls.ts';
export * from './model-failure.ts';
export * from './money.ts';
export * from './spending.ts';
export * from './model-visibility.ts';
export * from './request-warning.ts';
export * from './records-query.ts';
export * from './query-source.ts';
export * from './tool-costs.ts';
export * from './markup.ts';
export * from './metrics.ts';
export * from './manifest.ts';
export * from './inject.ts';
export * from './context-files.ts';
export * from './system-parts.ts';
export * from './link.ts';
export * from './fn-block.ts';
export * from './records/systems.ts';
export * from './records/actors.ts';
export * from './records/spend.ts';
export * from './records/runs.ts';
export * from './records/chat.ts';
export * from './records/chat-view.ts';
export * from './chat-policy.ts';
export * from './chat-settings.ts';
export * from './reasoning.ts';
export * from './compare.ts';
export * from './records/content.ts';
export * from './owner-runs.ts';
export * from './records/mcps.ts';
export * from './records/injections.ts';
export * from './package.ts';
export * from './records/tables.ts';
export * from './system-events.ts';
export * from './admin.ts';
export * from './query.ts';
export * from './suggestions.ts';
export * from './chat-suggestions.ts';
export * from './model-wait.ts';
export * from './claims.ts';
export * from './image-embeddings.ts';
export * from './embedders.ts';
export * from './model-pools.ts';
export * from './zdr.ts';
export * from './models-sync.ts';
export * from './workers.ts';
export * from './auto-pair.ts';
export * from './web.ts';
export * from './access.ts';
export * from './connections.ts';
export * from './system-providers.ts';
export * from './validation.ts';
export * from './pickers.ts';
export * from './registries.ts';
export * from './approvals.ts';
export * from './decisions.ts';
export * from './config-secrets.ts';
export * from './fn-facts.ts';
export * from './chat-search.ts';
export * from './chat-transfer.ts';
export * from './chat-restore.ts';
export * from './chat-messages.ts';
export * from './notify-me.ts';
export * from './guide.ts';
export * from './model-list.ts';
export * from './fn-renames.ts';
export * from './checks.ts';
export * from './grants.ts';
export * from './system-pages.ts';
export * from './lifecycle.ts';
export * from './review-summary.ts';
export * from './graph.ts';
export * from './sensitivity.ts';
export * from './changes.ts';
export * from './identity.ts';
export * from './versions.ts';
export * from './data.ts';
export * from './record-refs.ts';
export * from './calendar.ts';
export * from './untrusted.ts';
export * from './visuals.ts';
export * from './tables.ts';
export * from './csv.ts';
export * from './widgets-v1.ts';
export * from './api-index.ts';
export * from './mention-search.ts';
export * from './sign-in.ts';
export * from './stores.ts';
export * from './flow.ts';
export * from './llm-fns.ts';
export * from './subagent.ts';
export * from './limits.ts';
export * from './vault.ts';
export * from './capabilities.ts';
export * from './license.ts';
export * from './hub-license.ts';
export * from './chatgpt-plan.ts';
export * from './marketplace.ts';
export * from './marketplace-details.ts';
export * from './updates.ts';
export * from './update-control.ts';
export * from './backups.ts';
export * from './extension-rows.ts';
export * from './events.ts';
export * from './webhooks.ts';
export * from './events/native.ts';
