/**
 * Every table the hub stores, by name, with the schema of one row and the column that keys it. The store port
 * (`HubStore` in the hub) is typed by this map, and the SQLite implementation parses every row it reads with the
 * row's schema, so a table that drifts from its record fails loudly.
 */
import { z } from 'zod';
import { Actor, ActorSetting, Approval, AuthSession, Credential, Membership, Policy } from './actors.ts';
import { AgentNotice } from '../notify-me.ts';
import { ChatMessage, Session, SessionShare } from './chat.ts';
import { Compaction } from './compaction.ts';
import { FileUse, IndexEntry, Notification, PushSubscription, ResourceRecord, SectionRule } from './content.ts';
import { DeliveryRecord, HandlerCall, LlmInteraction, Run, StateField, Turn } from './runs.ts';
import { BudgetRule, LedgerEntry, ModelCategory, PriorityRule, ProviderRecord, Reservation, Secret } from './spend.ts';
import { ContextRecord, FnRecord, KindRecord, PairingRequest, PairingToken, SystemManifest, SystemRecord, TypeRecord } from './systems.ts';
import { Section } from '../resources.ts';
import { ContextLink } from '../context-graph.ts';
import { FnMetricsDay } from '../metrics.ts';
import { ModelCall, type ModelRole, ModelRoleRecord } from '../model-calls.ts';
import { ModelCalibration, ModelLimitsRecord } from '../modes.ts';
import { InstanceRecord } from '../package.ts';
import { FormRecord } from '../resource-forms.ts';
import { HubMcp, McpSessionSecret } from './mcps.ts';
import { AutoPairSecret } from '../auto-pair.ts';
import { HubOption } from '../suggestions.ts';
import { AccessRecord } from '../access.ts';
import { ChatGPTPlanRecord } from '../chatgpt-plan.ts';
import { UserConnection } from '../connections.ts';
import { ItemSwitch, RefusalRecord, SystemReviewRecord } from '../lifecycle.ts';
import { FnExampleRecord, FnFactsRecord, FnLink, FnSignatureType, FnTypeUse, FnUse, FnVersionRecord, TypeVersionRecord } from '../fn-facts.ts';
import { DataRecord, RecordVersion } from '../data.ts';
import { ExtensionRow } from '../extension-rows.ts';
import { UpdateActionRecord, UpdateAsk, UpdateCommandRecord, UpdateRecord } from '../update-control.ts';
import { ItemVersionRecord } from '../versions.ts';
import { ResourceUri } from '../resources.ts';
import { ExternalIdentity } from '../sign-in.ts';
import { ModelFnNameHistory, ModelFnNameRow } from '../model-names.ts';
import { InjectionSetting } from './injections.ts';
import { VaultEntry, VaultUse, VaultValue } from '../vault.ts';
import { ContextChangeRecord, ContextGroupGrant, ContextGroupLink, ContextGroupRecord, ContextProposalRecord } from '../context-owners.ts';
import { ContextReceipt, ContextSpendDay, ModelCallShare } from '../context-costs.ts';
import { ToolCostShare } from '../tool-costs.ts';
import { ContextTrace } from '../context-trace.ts';
import { ContextFeedbackItem, ContextFeedbackRecord, ContextTestRecord, ContextUsageDay } from '../context-insight.ts';
import { ContextSourceRecord, SourceAuditRecord, SourceFileRecord, SourceSyncRecord } from '../context-sources.ts';
import { ContextNotesRecord, PlanLinkRecord } from '../context-notes.ts';
import { ActionTemplatesRecord } from '../action-messages.ts';
import { EventConsumerRecord, EventCountRecord, EventDedupeRecord, EventRecord, EventTypeRecord } from '../events.ts';
import { WebhookEndpointRecord } from '../webhooks.ts';

/** A stored section: a resource's section at one version, with the hash of its text. */
export const SectionRow = Section.extend({ uri: ResourceUri, version: z.string(), hash: z.string() });
export type SectionRow = z.infer<typeof SectionRow>;

/** Join parts into one key (`\u0000` between them). Table keys use it; so may in-memory maps keyed by several parts. */
export const compositeKey = (...parts: readonly string[]): string => parts.join('\u0000');

/** The fields of a row whose values are strings: the ones a table can be keyed by. */
export type StringField<Row> = { [P in keyof Row]-?: Row[P] extends string ? P : never }[keyof Row] & string;

/** The parts of a composite key: the row's key fields, by name, so their order is never restated. */
export type KeyParts<Row, F extends keyof Row> = Readonly<Pick<Row, F>>;

/**
 * One table: its row schema, the fields that key it (in order), and the two ways to make the stored key: from a
 * whole row, or from what a reader has (`Key`: the key field's own branded value, or the parts of a composite key).
 * `HUB_TABLES` is the single source of truth for every key, so a reader never joins a key by hand.
 */
export interface TableDef<S extends z.ZodType, Key> {
  readonly row: S;
  /** The key fields, in the order the stored key joins them. */
  readonly fields: readonly string[];
  /** The stored key of a row. */
  readonly rowKey: (row: z.infer<S>) => string;
  /** The stored key from a reader's key. */
  readonly key: (key: Key) => string;
}

/** A table keyed by one string field: readers pass that field's value (a branded id, a name, a uri). */
const byField = <S extends z.ZodType, F extends StringField<z.infer<S>>>(row: S, field: F): TableDef<S, z.infer<S>[F]> => ({
  row,
  fields: [field],
  rowKey: (r) => String(r[field]),
  key: (key) => String(key),
});

/** A table keyed by several string fields: readers pass the parts by name. */
const byFields = <S extends z.ZodType, const F extends readonly [StringField<z.infer<S>>, StringField<z.infer<S>>, ...Array<StringField<z.infer<S>>>]>(
  row: S,
  ...fields: F
): TableDef<S, KeyParts<z.infer<S>, F[number]>> => {
  // a part holding the separator would make two different keys one (`a\0b`+`c` and `a`+`b\0c`): refused, as Postgres
  // refuses the character in text anyway
  const join = (parts: KeyParts<z.infer<S>, F[number]>): string => compositeKey(...fields.map((field) => {
    const part = String(parts[field]);
    if (part.includes('\u0000')) throw new Error(`a key's ${field} can't hold the NUL character`);
    return part;
  }));
  return { row, fields, rowKey: join, key: join };
};

/** Every table, by name. */
export const HUB_TABLES = {
  actors: byField(Actor, 'id'),
  memberships: byFields(Membership, 'group', 'user'),
  credentials: byFields(Credential, 'user', 'kind'),
  authSessions: byField(AuthSession, 'id'),
  actorSettings: byFields(ActorSetting, 'setting', 'actor'),
  policies: byField(Policy, 'id'),
  approvals: byField(Approval, 'id'),
  systems: byField(SystemRecord, 'name'),
  manifests: byField(SystemManifest, 'system'),
  pairings: byField(PairingRequest, 'id'),
  pairingTokens: byField(PairingToken, 'id'),
  types: byField(TypeRecord, 'name'),
  kinds: byField(KindRecord, 'name'),
  fns: byField(FnRecord, 'name'),
  context: byField(ContextRecord, 'name'),
  sessions: byField(Session, 'id'),
  messages: byField(ChatMessage, 'id'),
  turns: byField(Turn, 'id'),
  runs: byField(Run, 'id'),
  handlerCalls: byField(HandlerCall, 'id'),
  stateFields: byFields(StateField, 'session', 'system', 'name', 'type'),
  deliveries: byField(DeliveryRecord, 'id'),
  llmInteractions: byField(LlmInteraction, 'id'),
  resources: byField(ResourceRecord, 'uri'),
  fileUses: byFields(FileUse, 'uri', 'kind', 'holder'),
  sections: byFields(SectionRow, 'uri', 'version', 'key'),
  sectionRules: byField(SectionRule, 'id'),
  index: byFields(IndexEntry, 'embedder', 'kind', 'key'),
  secrets: byField(Secret, 'id'),
  providers: byField(ProviderRecord, 'id'),
  modelCategories: byField(ModelCategory, 'id'),
  budgets: byField(BudgetRule, 'id'),
  priorityRules: byField(PriorityRule, 'id'),
  reservations: byField(Reservation, 'id'),
  ledger: byField(LedgerEntry, 'id'),
  notifications: byField(Notification, 'id'),
  pushSubscriptions: byField(PushSubscription, 'id'),
  // what chats' agents told their people (`hub/notify_me`): one row per person reached, with its answer token's hash
  agentNotices: byField(AgentNotice, 'id'),
  instances: byFields(InstanceRecord, 'system', 'instance'),
  contextLinks: byFields(ContextLink, 'from', 'toKey', 'relation'),
  modelLimits: byField(ModelLimitsRecord, 'model'),
  modelCalibration: byField(ModelCalibration, 'model'),
  forms: byFields(FormRecord, 'hash', 'kind', 'converter'),
  modelCalls: byField(ModelCall, 'id'),
  modelRoles: {
    row: ModelRoleRecord, fields: ['choice.role'], rowKey: (record) => record.choice.role, key: (role) => role,
  } satisfies TableDef<typeof ModelRoleRecord, ModelRole>,
  fnMetrics: byFields(FnMetricsDay, 'fn', 'day'),
  mcps: byField(HubMcp, 'id'),
  mcpSecrets: byField(McpSessionSecret, 'id'),
  autoPairSecrets: byField(AutoPairSecret, 'id'),
  hubOptions: byField(HubOption, 'key'),
  access: byField(AccessRecord, 'key'),
  connections: byField(UserConnection, 'id'),
  // people's ChatGPT plans (`chatgpt-plan.ts`): one per person, its sign-in sealed in `secrets`
  chatgptPlans: byField(ChatGPTPlanRecord, 'actor'),
  fnExamples: byField(FnExampleRecord, 'id'),
  fnFacts: byField(FnFactsRecord, 'fn'),
  fnTypes: byFields(FnTypeUse, 'fn', 'type', 'use'),
  fnUses: byFields(FnUse, 'fn', 'uses'),
  fnVersions: byField(FnVersionRecord, 'id'),
  typeVersions: byField(TypeVersionRecord, 'id'),
  itemSwitches: byFields(ItemSwitch, 'system', 'section', 'name'),
  systemReviews: byField(SystemReviewRecord, 'system'),
  refusals: byField(RefusalRecord, 'id'),
  // build 8
  fnSignatureTypes: byFields(FnSignatureType, 'fn', 'type'),
  fnLinks: byFields(FnLink, 'fn', 'to', 'link'),
  itemVersions: byField(ItemVersionRecord, 'id'),
  records: byField(DataRecord, 'id'),
  recordVersions: byField(RecordVersion, 'id'),
  // SSO: a person's account at an outside provider
  externalIdentities: byFields(ExternalIdentity, 'issuer', 'sub'),
  // the one fn name: model names given out whose fns are gone, so old calls still read back
  modelFnNameHistory: byField(ModelFnNameHistory, 'model'),
  // the one fn name: every fn's model name, kept in its fn's transaction, so names are looked up, never all loaded
  modelFnNames: byField(ModelFnNameRow, 'model'),
  // injected context: an admin's switch and order for one item in one agent (only rows that differ from the default)
  injectionSettings: byFields(InjectionSetting, 'agent', 'context'),
  // the vault: entries by name, their values per scope (a secret's sealed in `secrets`), and every use
  vaultEntries: byField(VaultEntry, 'name'),
  vaultValues: byFields(VaultValue, 'entry', 'scope'),
  vaultUses: byField(VaultUse, 'id'),
  // context owners: the group tree, proposals waiting for a decision, and every change of an item with its last versions
  contextGroups: byField(ContextGroupRecord, 'id'),
  // the group tree as steps up from each group, and who each group's view and manage rules let in, kept with every write
  // of a group, so who sees which group is answered in SQL (`store/context-tree.ts`)
  contextGroupTree: byFields(ContextGroupLink, 'group', 'ancestor'),
  contextGroupGrants: byFields(ContextGroupGrant, 'group', 'rule', 'who'),
  contextProposals: byField(ContextProposalRecord, 'id'),
  contextChanges: byField(ContextChangeRecord, 'id'),
  // context sources: each source, its file ledger (every file seen, by source and path), its syncs and its audit notes
  contextSources: byField(ContextSourceRecord, 'id'),
  sourceFiles: byFields(SourceFileRecord, 'source', 'path'),
  sourceSyncs: byField(SourceSyncRecord, 'id'),
  sourceAudit: byField(SourceAuditRecord, 'id'),
  actionTemplates: byFields(ActionTemplatesRecord, 'fn', 'hash'),
  // chat compaction: every compaction of a chat, kept whether it worked or not, undone or not
  compactions: byField(Compaction, 'id'),
  // what extensions keep in the hub's database (`extension-rows.ts`): rows by extension, collection and id
  extensionRows: byFields(ExtensionRow, 'extension', 'collection', 'id'),
  // updates: each attempt, every control command it sent (the audit), its questions to people, and required actions
  updates: byField(UpdateRecord, 'id'),
  updateCommands: byField(UpdateCommandRecord, 'id'),
  updateAsks: byField(UpdateAsk, 'id'),
  updateActions: byField(UpdateActionRecord, 'id'),
  // chats shared with people (`sharing.people`): one row per chat and person, found by person
  sessionShares: byFields(SessionShare, 'session', 'user'),
  // context costs (`context-costs.ts`): each attributed line's part per item, spend per day, and a receipt per import or sync
  modelCallShares: byField(ModelCallShare, 'id'),
  contextSpendDaily: byFields(ContextSpendDay, 'day', 'group', 'owner', 'source', 'op', 'model', 'actor'),
  contextReceipts: byField(ContextReceipt, 'id'),
  // context insight: saved traces, usage per item per day, answer feedback, and test questions
  contextTraces: byField(ContextTrace, 'id'),
  contextUsageDaily: byFields(ContextUsageDay, 'item', 'day'),
  contextFeedback: byField(ContextFeedbackRecord, 'id'),
  // the items each vote's answer used, a row each, so a scope's votes are picked through the items' groups in the database
  contextFeedbackItems: byFields(ContextFeedbackItem, 'feedback', 'item'),
  contextTests: byField(ContextTestRecord, 'id'),
  // plans and their context (`context-notes.ts`): each item's role in a plan, and people-only notes on items (never
  // indexed, never in a record view)
  planLinks: byFields(PlanLinkRecord, 'plan', 'item'),
  contextNotes: byField(ContextNotesRecord, 'name'),
  // cost and tokens by tool (`tool-costs.ts`): each model call's parts with their share of its cost
  toolCostShares: byField(ToolCostShare, 'id'),
  // hub events (`events.ts`): the log (ordered by its hub-wide seq), the catalog with the admin's switches, durable
  // consumers' cursors, hourly counts per hub (kept after the events are swept), and emitters' dedupe keys
  events: byField(EventRecord, 'id'),
  eventTypes: byField(EventTypeRecord, 'name'),
  eventConsumers: byField(EventConsumerRecord, 'id'),
  eventCounts: byFields(EventCountRecord, 'name', 'hour', 'boot'),
  eventDedupes: byFields(EventDedupeRecord, 'name', 'dedupe'),
  // inbound webhook endpoints (`webhooks.ts`): each a token URL whose calls become `hub/webhook.received` events
  webhookEndpoints: byField(WebhookEndpointRecord, 'id'),
} as const;

/** The table names. */
export type TableName = keyof typeof HUB_TABLES;

/** The row type of a table. */
export type RowOf<T extends TableName> = z.infer<(typeof HUB_TABLES)[T]['row']>;

/** The key a reader passes for a table's rows: the key field's value, or the parts of a composite key, by name. */
export type KeyOf<T extends TableName> = Parameters<(typeof HUB_TABLES)[T]['key']>[0];
