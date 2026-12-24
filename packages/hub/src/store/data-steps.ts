/**
 * The hub's data steps: changes to stored rows the migrator can't derive from the schemas, each with its header
 * (core's `DataStepHeader`). Each runs once per revision and is recorded in `_hub` (`hub-meta.ts`) as `<id>@<rev>`, so
 * starts stop rescanning whole tables for work that was done long ago. A store that keeps no bookkeeping (a test
 * double) runs them all.
 *
 * Adding one: give it a new, stable id (never reuse one), `rev: 1`, its kind (`expand` adds and never changes what an
 * older hub reads; `data` rewrites rows; `contract` removes, only in a release after its expand) and the version it
 * ships in, add its code to `DATA_STEP_SOURCES`, and add it where it runs. A step must be idempotent: a crash before it
 * is recorded runs it again.
 *
 * Changing one: raise its `rev`, so every hub runs it again. A test fingerprints each step's code
 * (`data-steps.lock.json`) and fails when the code changed and the rev didn't.
 *
 * The fn-names migration (`migrate-fn-names.ts`) runs again whenever another version has started on the data since it
 * last ran (`onVersionChange`): an older hub running on the same data (an update rolled back, two versions side by side)
 * may write the old names again after it ran. Starts of the same version skip it.
 */
import { createHash } from 'node:crypto';
import type { Logger } from '@ayepi/log';
import type { DataStepHeader, DataStepHeaderInput } from '@fnloom/core';
import { migrateOldVersions } from '../catalog/versions.ts';
import { migrateApiServices } from '../link/migrate-api.ts';
import { dropClaudeHubMcpSecrets, pastedHubMcpSecretOf } from '../link/drop-claude-mcp-secrets.ts';
import { migrateClaudeHubMcp, slugOfAddress } from '../link/migrate-claude-mcp.ts';
import { migrateLegacyInstances } from '../link/migrate.ts';
import { migrateWidgets, upgradedWidgetDecl } from '../tables/migrate.ts';
import { HubMeta, type DataStep } from './hub-meta.ts';
import type { HubStore } from './index.ts';
import { migrateFnNames } from './migrate-fn-names.ts';
import { rebuildGroupTree, syncGroupTree } from './context-tree.ts';
import { fillChangeGroups, fillFeedbackItems, fillSyncSpend } from './column-fills.ts';
import { fillFileOwners, fillFileUses } from './file-owners.ts';
import { contextScope, fillContextScope } from './derived.ts';
import { backfillToolCosts, repriceToolCosts } from '../execution/tool-costs.ts';
import { markDefaultAccounts } from '../connections/accounts.ts';
import { catalogStoredEvents } from '../events/catalog.ts';
import { raiseSeqFloor } from '../events/service.ts';
import { legacyQueryName, moveDatabaseQueries, moveOne } from '../data/query/migrate.ts';

/**
 * The headers of the hub's data steps, the one list (the release tooling snapshots it, `scripts/release/flags.ts`).
 * Where each runs: `boot/modules.ts`.
 */
export const HUB_DATA_STEPS = {
  /** Build 5's fn versions and build 7's type versions into the one history table. */
  fnVersions: { id: 'catalog.fn-versions-history', rev: 1, kind: 'data', since: '0.0.0' },
  /** Build 8's hub widgets become the widgets system's. */
  widgets: { id: 'tables.widgets-to-widgets-system', rev: 1, kind: 'data', since: '0.0.0' },
  /** Build 1's single-instance system rows onto instances; per-service api instances onto services. */
  legacyInstances: { id: 'link.legacy-instances', rev: 1, kind: 'data', since: '0.0.0' },
  /**
   * The context-group tree and grants (`context-tree.ts`), made from the groups stored before them; kept with every write
   * after. Rev 2: a write that changes nothing the tree holds leaves it (and the access generation) alone; the tree it
   * makes is the same.
   */
  contextGroupTree: { id: 'store.context-group-tree', rev: 2, kind: 'expand', since: '0.9.0' },
  /** Changes stored before they kept their item's group (`column-fills.ts`), so Activity picks a scope's changes in SQL. */
  changeGroups: { id: 'store.context-change-groups', rev: 1, kind: 'data', since: '0.9.0' },
  /** Votes stored before their items had a row each, so Review and Activity pick a scope's votes in SQL. */
  feedbackItems: { id: 'store.context-feedback-items', rev: 1, kind: 'data', since: '0.9.0' },
  /** Syncs stored before they kept their spend as columns, so a source's budget is added up in SQL. */
  syncSpend: { id: 'store.source-sync-spend', rev: 1, kind: 'data', since: '0.9.0' },
  /**
   * Context stored before its origin and memory scope were columns (`derived.ts`), so who sees an item is SQL on columns.
   * Again after any other version started on the data: an older hub writes items without them.
   */
  contextScope: { id: 'store.context-scope', rev: 1, kind: 'data', since: '0.10.0', onVersionChange: true },
  /**
   * Files the hub keeps get their owner and who may see them (`file-owners.ts`): an upload is its uploader's alone until
   * they share it. Again after any other version started on the data: an older hub keeps files without them. An older
   * hub reads neither, so nothing it shows changes.
   */
  fileOwners: { id: 'store.file-owners', rev: 1, kind: 'data', since: '0.15.0', onVersionChange: true },
  /** Cost and tokens by tool (`execution/tool-costs.ts`) for chat calls recorded before shares were kept, and each fn run's own share. */
  toolCosts: { id: 'store.tool-cost-shares', rev: 1, kind: 'expand', since: '0.12.0' },
  /** Tool cost shares that add up to more than their call cost (token weights once read as dollars), split again. */
  toolCostsRepriced: { id: 'store.tool-cost-shares-repriced', rev: 1, kind: 'data', since: '0.12.0' },
  /**
   * Several accounts per person: every person's connections to a system stored before it (one used, the newest) get
   * their default account, the newest connected one (`connections/accounts.ts`).
   */
  defaultAccounts: { id: 'connections.default-account', rev: 1, kind: 'expand', since: '0.12.0' },
  /**
   * The claude system's config with a hub MCP's address and secret pasted in keeps the MCP's id instead (the address
   * names it), or drops it with a notice to the admins (`link/migrate-claude-mcp.ts`). Destructive: 0.11.0's claude
   * system can't read the moved config, so going back needs the copy made before the update (Restore backup). The
   * pasted secret stays in the hub's secrets either way, for one release: 0.13.0's `claudeHubMcpSecrets` removes it.
   */
  claudeHubMcp: {
    id: 'link.claude-hub-mcp', rev: 2, kind: 'data', since: '0.12.0',
    destructive: {
      what: 'A hub MCP address and secret pasted into the Claude system\'s settings become a hub MCP picked in Admin › Hub MCP. The version before can\'t read the new setting, so going back to it means Restore backup.',
      keepsCopy: 'The pasted secret stays in the hub\'s secrets, and a copy of your data is made before the update.',
    },
  },
  /**
   * Hub events' catalog (`events/catalog.ts`): the hub's own events and those every stored system contract declares,
   * written with their defaults beside the admin's settings. Again after any other version started on the data: a
   * version brings its own native events.
   */
  eventsCatalog: { id: 'events.catalog', rev: 1, kind: 'expand', since: '0.13.0', onVersionChange: true },
  /**
   * The event log's shared seq counter raised to the newest stored event's (`events/service.ts`), at every start: a
   * store restored or moved without its work counters must never hand out a seq the log already has.
   */
  eventsSeqFloor: { id: 'events.seq-floor', rev: 1, kind: 'data', since: '0.13.0', everyStart: true },
  /**
   * The database system's saved queries (`database/query` fns) get hub copies (`hub/records_query`, source
   * `database/<instance>`): the hub writes every query now (`data/query/migrate.ts`). The old fns stay and still run.
   */
  databaseQueries: { id: 'data.database-queries-to-hub', rev: 1, kind: 'data', since: '0.13.0' },
  /**
   * The pasted hub MCP secrets `claudeHubMcp` left in the hub's secrets (`config claude@<instance> hubMcp.secret`),
   * removed once no config references them (`link/drop-claude-mcp-secrets.ts`). Not destructive, and it changes nothing
   * an older hub reads: since 0.12.0 nothing reads them, so going back to 0.12.0 works the same; going back to 0.11.0
   * already means Restore backup of the copy made before 0.12.0, which holds them.
   */
  claudeHubMcpSecrets: { id: 'link.claude-hub-mcp-secrets', rev: 1, kind: 'expand', since: '0.13.0' },
  /**
   * Stored tool calls and renamed fns under their one name: again after any other version started on the data (see above).
   * Rev 2: the plan fns lost their `ctx_` (`hub/ctx_plan` → `hub/plan`, …), and chat messages' run parts are renamed too.
   */
  fnNames: { id: 'store.fn-names', rev: 2, kind: 'data', since: '0.0.0', onVersionChange: true },
} as const satisfies Record<string, DataStepHeader>;

/** The code each recorded step runs, fingerprinted by the test that checks a changed step raised its rev. */
export const DATA_STEP_SOURCES: Readonly<Record<string, ReadonlyArray<(...args: never[]) => unknown>>> = {
  [HUB_DATA_STEPS.fnVersions.id]: [migrateOldVersions],
  [HUB_DATA_STEPS.widgets.id]: [migrateWidgets, upgradedWidgetDecl],
  [HUB_DATA_STEPS.legacyInstances.id]: [migrateLegacyInstances, migrateApiServices],
  [HUB_DATA_STEPS.contextGroupTree.id]: [rebuildGroupTree, syncGroupTree],
  [HUB_DATA_STEPS.changeGroups.id]: [fillChangeGroups],
  [HUB_DATA_STEPS.feedbackItems.id]: [fillFeedbackItems],
  [HUB_DATA_STEPS.syncSpend.id]: [fillSyncSpend],
  [HUB_DATA_STEPS.contextScope.id]: [fillContextScope, contextScope],
  [HUB_DATA_STEPS.fileOwners.id]: [fillFileOwners, fillFileUses],
  [HUB_DATA_STEPS.toolCosts.id]: [backfillToolCosts],
  [HUB_DATA_STEPS.toolCostsRepriced.id]: [repriceToolCosts],
  [HUB_DATA_STEPS.defaultAccounts.id]: [markDefaultAccounts],
  [HUB_DATA_STEPS.claudeHubMcp.id]: [migrateClaudeHubMcp, slugOfAddress],
  [HUB_DATA_STEPS.eventsCatalog.id]: [catalogStoredEvents],
  [HUB_DATA_STEPS.eventsSeqFloor.id]: [raiseSeqFloor],
  [HUB_DATA_STEPS.databaseQueries.id]: [moveDatabaseQueries, moveOne, legacyQueryName],
  [HUB_DATA_STEPS.claudeHubMcpSecrets.id]: [dropClaudeHubMcpSecrets, pastedHubMcpSecretOf],
};

/** A step's code fingerprint: its functions' text, whitespace collapsed (a reformat doesn't count, a change does). */
export function stepFingerprint(fns: ReadonlyArray<(...args: never[]) => unknown>): string {
  return createHash('sha256').update(fns.map((fn) => fn.toString().replace(/\s+/g, ' ').trim()).join('\n')).digest('hex').slice(0, 16);
}

/** Every data step header the hub has. */
export function hubDataStepHeaders(): DataStepHeader[] {
  return [HUB_DATA_STEPS.fnVersions, HUB_DATA_STEPS.widgets, HUB_DATA_STEPS.fnNames, HUB_DATA_STEPS.legacyInstances, HUB_DATA_STEPS.contextGroupTree, HUB_DATA_STEPS.changeGroups, HUB_DATA_STEPS.feedbackItems,
    HUB_DATA_STEPS.syncSpend, HUB_DATA_STEPS.contextScope, HUB_DATA_STEPS.fileOwners, HUB_DATA_STEPS.toolCosts, HUB_DATA_STEPS.toolCostsRepriced, HUB_DATA_STEPS.defaultAccounts, HUB_DATA_STEPS.claudeHubMcp,
    HUB_DATA_STEPS.eventsCatalog, HUB_DATA_STEPS.eventsSeqFloor, HUB_DATA_STEPS.databaseQueries,
    HUB_DATA_STEPS.claudeHubMcpSecrets];
}

/** Run data steps against a store: recorded in its `_hub` when it keeps one, else all of them. */
export async function runDataSteps(store: Pick<HubStore, 'meta'>, log: Logger, steps: readonly DataStep[], options: { readonly version: string; readonly clock: () => number }): Promise<Record<string, number>> {
  if (store.meta === undefined) {
    const ran: Record<string, number> = {};
    for (const step of steps) ran[step.header.id] = await step.run();
    return ran;
  }
  return new HubMeta(store.meta, { ...options, log }).runSteps(steps);
}

/**
 * Data steps a release ships for its installer to run by id (`hub.run_step`) or for later (`later.schedule`): a
 * `data` step a hook runs after asking a person, or the `contract` step that removes what an earlier release stopped
 * using (run only once no older hub can still read it). They never run at start. None yet: a release adds its own here,
 * each with a header (`since` the version it ships in) and an entry in `DATA_STEP_SOURCES`.
 */
export function updateDataSteps(_store: HubStore, _log: Logger): DataStep[] {
  return [];
}

/** A step from a header and its work. */
export function dataStep(header: DataStepHeaderInput, run: () => Promise<number>): DataStep {
  return { header, run };
}

/** The fn-names migration as a data step, run again after any other version started. */
export function fnNamesStep(store: HubStore, log: Logger): DataStep {
  return dataStep(HUB_DATA_STEPS.fnNames, async () => {
    const report = await migrateFnNames(store, log);
    return Object.values(report).reduce((sum, n) => sum + n, 0);
  });
}
