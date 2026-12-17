/**
 * Context sources (`ContextSources`): sets of files imported as context into a group and kept in step with where they
 * come from. See `@fnloom/core`'s `context-sources.ts` for the model; this is the hub's side:
 *
 * - **Who may do what**: seeing a source needs `view` on its group, syncing it `add`, changing it, deciding its files,
 *   re-evaluating, rolling back or removing it `manage` (admins may do everything).
 * - **A sync** lists the source (the browser sends a local folder's or picked files' names page by page; the hub reads a
 *   zip), records every file in the ledger (rules first: a file they drop is `ruled-out` and costs nothing), then, once
 *   listing is done, decides what is still undecided (folders with many undecided files first, so one "no" rules out a
 *   subtree), then imports what is in: the browser uploads the wanted files, the hub reads a zip's. A file that went away
 *   at the source, or that anyone excludes, is removed absolutely (`removal.ts`) with a one-line audit note.
 * - **Never asked twice**: a decided file is never asked about again; a changed included file is imported again, not
 *   decided again; a person's decision is final. "Re-evaluate" asks again about what a model decided and what is still
 *   undecided, after a preview.
 * - **Safety**: a dry run lists and applies the rules and says what deciding would cost, keeping nothing; the
 *   personal-data check holds files before import; a source can be paused (one, a group's, or all) and rolled back to a
 *   version; a budget pauses it and asks its owner.
 * - **Live**: every change is told to the people who may see the source's group as a `source` event (progress,
 *   decisions, imports, files to upload), across hubs through the bus relay.
 * - **Schedules**: one hub job (`context.sources.sync`, once across hubs) looks every minute for sources that are due:
 *   a hub-listed kind syncs, a browser-listed one is told it is due (a tab that has its folder walks it).
 */
import { reject } from '@ayepi/core';
import type { Logger } from '@ayepi/log';
import {
  formatCost,
  CONNECTION_NEEDED, isConnectionNeeded,
  byModel, byPerson, ContextReceiptId, ContextSourceAddArgs, ContextSourceUpdateArgs, contextLevels, DEFAULT_SOURCE_RULES, extensionOf, fileFamilyOf, groupLineage, levelReaches, LISTING_PAGE_MAX, mintId,
  NO_COUNTS, normalSourcePath, sourceCostColumns, SOURCE_LLM_BATCH, parentDirs, ruledOutBy, scheduleMinutes, SOURCE_FILE_VERSIONS, SOURCE_KINDS, SourceDecide, SourceRules, type SourceSyncId, type SourceRulesPatch, underDir, defaultGroup,
  type ActorId, type ContentRef, type ContextGroupId, type ContextGroupRecord, type ContextSourceId, type ContextSourceRecord, type ContextSourceRemoved, type ContextSourcesQuery,
  type ContextSourceUpdated, type ContextSourceView, type IdRandom, type ListedFile, type ModelInfo, type QualifiedName, type ResourceUri, type SourceAuditPage, type SourceAuditRecord,
  type SourceChange, type SourceCounts, type SourceDecideArgs, type SourceDecideResult, type SourceDecision, type SourceFileReadyArgs, type SourceFileRecord, type SourceFilesPage,
  type SourceFilesQuery, type SourceKindInfo, type SourceListPageArgs, type SourceListPageResult, type SourceListPreviewArgs, type SourcePauseArgs, type SourcePauseResult,
  type SourcePreview, type SourceReevaluateArgs, type SourceReevaluateResult, type SourceReleaseArgs, type SourceRollbackArgs, type SourceRollbackResult, type SourceRulesEffect,
  type SourceSyncArgs, type SourceSyncRecord, type SourceSyncStarted, type SourceSyncsPage, type SourceWanted, type Usd, spendDay,
} from '@fnloom/core';
import type { ContentStore } from '../api/index.ts';
import type { EventBus } from '../bus.ts';
import type { Ledger } from '../execution/index.ts';
import type { NotificationInput } from '../chat/index.ts';
import type { ContextOwnership } from '../context-owners/service.ts';
import type { OwnerAsker } from '../context-owners/rights.ts';
import type { Asking, ContextLibrary, FormService, ResourceLibrary } from '../resources/index.ts';
import type { HubStore } from '../store/index.ts';
import { allRows, filteredPage, rows } from '../store/rows.ts';
import { importTags, type ImportQueue } from './imports.ts';
import type { SourceKinds, SourceSession } from './kinds.ts';
import { findPersonalData } from './personal.ts';
import { folderOf, type PickerChoice, type SourcePicker } from './pick.ts';
import { itemsFrom, type AbsoluteRemoval } from './removal.ts';

/** How long the viewers of a group are remembered for live events (ms). */
const AUDIENCE_TTL = 30_000;
/** A folder is asked about first when at least this many undecided files wait under it. */
export const DIR_FIRST_MIN = 8;
/** How many paths of each outcome a preview shows. */
const SAMPLES = 8;
/** How many ledger rows one ledger page holds when the browser doesn't say. */
const FILES_PAGE = 100;
/** How many paths one `decided` or `imported` event carries. */
const EVENT_PATHS = 200;
const DAY = 86_400_000;
/** The most one zip unpacks to in all when the hub doesn't say (4 GiB). */
export const ZIP_MAX_BYTES = 4 * 1024 ** 3;

/** What the sources service uses. */
export interface SourcesDeps {
  readonly store: HubStore;
  readonly clock: () => number;
  readonly log: Logger;
  readonly bus: EventBus;
  readonly hubActor: ActorId;
  readonly owners: () => ContextOwnership;
  readonly library: () => Pick<ResourceLibrary, 'keepMade' | 'rename'>;
  readonly forms: () => Pick<FormService, 'primary'>;
  readonly context: () => Pick<ContextLibrary, 'fromResource'>;
  readonly content: Pick<ContentStore, 'put' | 'has' | 'read' | 'uploadedBy' | 'size'>;
  readonly picker: SourcePicker;
  readonly removal: AbsoluteRemoval;
  readonly queue: ImportQueue;
  readonly kinds: SourceKinds;
  /** The models providers offer, for a cost estimate (none: estimates come from the source's own past calls only). */
  readonly models?: () => Promise<readonly ModelInfo[]>;
  readonly notify?: (input: NotificationInput) => Promise<unknown>;
  /** Where computer time spent converting files is recorded (`computeMs`, attributed to the source); none: not recorded. */
  readonly ledger?: Pick<Ledger, 'record'>;
  /** `zipMaxBytes`: the most one zip may unpack to in all (`FNLOOM_SOURCE_ZIP_MAX_BYTES`). */
  readonly settings: { readonly maxFiles: number; readonly maxBytes: number; readonly zipMaxBytes?: number };
  readonly random?: IdRandom;
}

/**
 * What a source spent in its budget's period (checked before every batch it decides): the syncs started in the period,
 * added up by the database, and what the one sync started before the period's start spent after it (a source runs one
 * sync at a time, so at most one sync crosses the start; its spend is kept by day).
 */
export async function sourceSpent(store: HubStore, source: Pick<ContextSourceRecord, 'id' | 'budget'>, now: number): Promise<Usd> {
  const from = periodStart(source.budget?.period ?? 'total', now);
  const table = store.table('sourceSyncs');
  const [total] = await table.totals({ where: { source: source.id, startedAt: { gte: from } }, sum: ['spent'] });
  const within = total?.sums['spent'] ?? 0;
  if (from === 0) return within;
  const [before] = (await table.find({ where: { source: source.id, startedAt: { lt: from } }, order: [['startedAt', 'desc']], limit: 1 })).items;
  const day = spendDay(from);
  const carried = Object.entries(before?.spentByDay ?? {}).reduce((sum, [on, usd]) => (on >= day ? sum + usd : sum), 0);
  return within + carried;
}

/** The start of a budget's period: UTC days, weeks from Monday UTC, UTC months (the rollup is kept by UTC day; the UI says so). */
export function periodStart(period: 'day' | 'week' | 'month' | 'total', now: number): number {
  const date = new Date(now);
  switch (period) {
    case 'total': return 0;
    case 'day': return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
    case 'week': {
      const day = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
      // weeks start on Monday
      return day - ((date.getUTCDay() + 6) % 7) * DAY;
    }
    case 'month': return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
  }
}

/** The next time a schedule syncs after `now` (none for one by hand). */
export function nextSyncAt(source: Pick<ContextSourceRecord, 'schedule'>, now: number): number | undefined {
  const minutes = scheduleMinutes(source.schedule);
  return minutes === undefined ? undefined : now + minutes * 60_000;
}

/** A sync's counts with some added. */
function added(counts: SourceCounts, more: Partial<SourceCounts>): SourceCounts {
  const out: SourceCounts = { ...counts };
  for (const key of COUNT_KEYS) out[key] += more[key] ?? 0;
  return out;
}

/** Every count a sync keeps. */
const COUNT_KEYS: ReadonlyArray<keyof SourceCounts> = ['listed', 'ruledOut', 'decided', 'included', 'excluded', 'uploaded', 'imported', 'removed', 'held', 'failed', 'renamed', 'gone'];

/** A person, as the ledger names them. */
const userBy = (actor: ActorId): string => `user:${actor}`;

/** The sources service. */
export class ContextSources {
  readonly #deps: SourcesDeps;
  /** Each group's viewers, remembered for a little while. */
  readonly #audience = new Map<ContextGroupId, { readonly at: number; readonly people: Promise<ActorId[]> }>();
  /** Sources whose deciding runs on this hub now. */
  readonly #deciding = new Map<ContextSourceId, Promise<void>>();
  /** Hub-listed sources' open sessions, by sync. */
  readonly #sessions = new Map<string, SourceSession>();

  constructor(deps: SourcesDeps) {
    this.#deps = deps;
  }

  get kinds(): SourceKinds {
    return this.#deps.kinds;
  }

  // ─── Reading ────────────────────────────────────────────────────────────────

  kindsList(): SourceKindInfo[] {
    return this.#deps.kinds.list(SOURCE_KINDS);
  }

  /** The sources the person may see: of a group (and its sub-groups with `sub`), or all. */
  async list(query: ContextSourcesQuery, who: Asking): Promise<ContextSourceView[]> {
    const asker = await this.#deps.owners().asker(who);
    const all = await allRows(this.#deps.store.table('contextSources'));
    const groupOf = (id: ContextGroupId): ContextGroupRecord | undefined => asker.group(id);
    const wanted = all.filter((source) => {
      if (!this.#may(asker, source.group, 'view')) return false;
      if (query.group === undefined) return true;
      if (source.group === query.group) return true;
      return query.sub === true && groupLineage(source.group, groupOf).includes(query.group);
    });
    wanted.sort((a, b) => a.name.localeCompare(b.name));
    return Promise.all(wanted.map((source) => this.#view(source, asker)));
  }

  /** One source the person may see. */
  async get(id: ContextSourceId, who: Asking): Promise<ContextSourceView> {
    const asker = await this.#deps.owners().asker(who);
    return this.#view(await this.#seen(id, asker, 'view'), asker);
  }

  async files(query: SourceFilesQuery, who: Asking): Promise<SourceFilesPage> {
    const asker = await this.#deps.owners().asker(who);
    const source = await this.#seen(query.source, asker, 'view');
    const table = this.#deps.store.table('sourceFiles');
    const where = { source: source.id, ...(query.decision === undefined ? {} : { decision: query.decision }), ...(query.import === undefined ? {} : { import: query.import }) };
    const text = query.text?.trim().toLowerCase();
    const keep = (row: SourceFileRecord): boolean => {
      if (query.by !== undefined && !(query.by === 'rules' ? row.decidedBy === 'rules' : row.decidedBy?.startsWith(`${query.by}:`) === true)) return false;
      if (query.type !== undefined) {
        const type = query.type.startsWith('.') ? extensionOf(row.path) : fileFamilyOf(row.path);
        if (query.type === 'folder' ? !row.dir : type !== query.type) return false;
      }
      if (query.under !== undefined && query.under !== '' && !underDir(row.path, query.under)) return false;
      if (text !== undefined && text !== '' && !row.path.toLowerCase().includes(text)) return false;
      if (query.gone !== undefined && (row.goneAt !== undefined) !== query.gone) return false;
      return true;
    };
    const filtered = query.by !== undefined || query.type !== undefined || (query.under ?? '') !== '' || (text ?? '') !== '' || query.gone !== undefined;
    const page = await filteredPage(table, { where, order: [['path', 'asc']], limit: query.limit ?? FILES_PAGE, ...(query.cursor === undefined ? {} : { cursor: query.cursor }) }, keep);
    const total = filtered ? (await allRows(table, { where })).filter(keep).length : await table.count(where);
    return { ...page, total };
  }

  async syncs(query: { readonly source: ContextSourceId; readonly cursor?: string | undefined; readonly limit?: number | undefined }, who: Asking): Promise<SourceSyncsPage> {
    const asker = await this.#deps.owners().asker(who);
    const source = await this.#seen(query.source, asker, 'view');
    return this.#deps.store.table('sourceSyncs').find({
      where: { source: source.id }, order: [['number', 'desc']], limit: query.limit ?? 50, ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
    });
  }

  async audit(query: { readonly source: ContextSourceId; readonly cursor?: string | undefined; readonly limit?: number | undefined }, who: Asking): Promise<SourceAuditPage> {
    const asker = await this.#deps.owners().asker(who);
    // the audit stays after a source is removed: who may see its group may read it
    const source = await this.#deps.store.table('contextSources').get(query.source);
    if (source !== undefined && !this.#may(asker, source.group, 'view')) throw reject(404, 'NO_SOURCE', `there is no source ${query.source}`);
    if (source === undefined && !asker.admin) throw reject(404, 'NO_SOURCE', `there is no source ${query.source}`);
    return this.#deps.store.table('sourceAudit').find({
      where: { source: query.source }, order: [['at', 'desc']], limit: query.limit ?? 100, ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
    });
  }

  // ─── Adding, changing, removing ─────────────────────────────────────────────

  async add(input: ContextSourceAddArgs, who: Asking): Promise<ContextSourceView> {
    const args = ContextSourceAddArgs.parse(input);
    const asker = await this.#deps.owners().asker(who);
    if (who.run !== undefined) throw reject(403, 'BY_HAND', 'a source is added by a person, on the Context page');
    if (!this.#may(asker, args.group, 'manage')) throw reject(403, 'NOT_A_MANAGER', 'adding a source needs manage on its group');
    const driver = this.#deps.kinds.get(args.kind);
    if (driver === undefined) throw reject(422, 'KIND_UNAVAILABLE', this.#deps.kinds.list([args.kind])[0]?.unavailable ?? `${args.kind} sources can't be added on this hub`);
    const schedule = args.schedule ?? { mode: 'manual' };
    if (!driver.schedules.includes(schedule.mode)) throw reject(422, 'SCHEDULE_UNSUPPORTED', `a ${driver.label} source can't sync ${schedule.mode === 'live' ? 'live' : 'on a schedule'}`);
    // the kind's own check of where it points (an instance the person may use, folders under roots they may see)
    const refused = await driver.allows?.(args.location ?? {}, who);
    if (refused !== undefined) throw reject(403, 'LOCATION_REFUSED', refused);
    await this.#deps.owners().ensureGroup(args.group);
    const now = this.#deps.clock();
    const record: ContextSourceRecord = {
      id: mintId('contextSource', this.#deps.random), name: args.name, group: args.group, owner: who.actor, kind: args.kind, location: args.location ?? {}, schedule,
      ...(args.connection === undefined ? {} : { connection: args.connection }),
      rules: this.#rules(args.rules), decide: SourceDecide.parse(args.decide ?? {}), ...(args.newStatus === undefined ? {} : { newStatus: args.newStatus }),
      ...(args.budget === undefined ? {} : { budget: args.budget }), personalData: args.personalData ?? 'hold', state: 'idle', version: 0, createdBy: who.actor, createdAt: now, updatedAt: now,
    };
    const next = nextSyncAt(record, now);
    const stored = await this.#deps.store.table('contextSources').put(next === undefined ? record : { ...record, nextSync: next });
    await this.#audit(stored, who.actor, 'created', `Added "${stored.name}" (${driver.label}) in ${stored.group}.`);
    await this.#tell(stored, { type: 'changed' });
    return this.#view(stored, asker);
  }

  async update(input: ContextSourceUpdateArgs, who: Asking): Promise<ContextSourceUpdated> {
    const args = ContextSourceUpdateArgs.parse(input);
    const asker = await this.#deps.owners().asker(who);
    const source = await this.#seen(args.id, asker, 'manage');
    const driver = this.#deps.kinds.get(source.kind);
    if (args.schedule !== undefined && driver !== undefined && !driver.schedules.includes(args.schedule.mode)) {
      throw reject(422, 'SCHEDULE_UNSUPPORTED', `a ${driver.label} source can't sync ${args.schedule.mode === 'live' ? 'live' : 'on a schedule'}`);
    }
    if (args.location !== undefined) {
      const refused = await driver?.allows?.(args.location, who);
      if (refused !== undefined) throw reject(403, 'LOCATION_REFUSED', refused);
    }
    const rules = args.rules === undefined ? source.rules : this.#rules({ ...source.rules, ...args.rules });
    const decide = args.decide === undefined ? source.decide : SourceDecide.parse({ ...source.decide, ...args.decide });
    const { newStatus: _status, budget: _budget, connection: _connection, ...rest } = source;
    const connection = args.connection === null ? undefined : args.connection ?? source.connection;
    const updated: ContextSourceRecord = {
      ...rest, ...(connection === undefined ? {} : { connection }), name: args.name ?? source.name, schedule: args.schedule ?? source.schedule, rules, decide, personalData: args.personalData ?? source.personalData,
      location: args.location ?? source.location,
      ...(args.newStatus === null ? {} : args.newStatus !== undefined ? { newStatus: args.newStatus } : source.newStatus === undefined ? {} : { newStatus: source.newStatus }),
      ...(args.budget === null ? {} : args.budget !== undefined ? { budget: args.budget } : source.budget === undefined ? {} : { budget: source.budget }),
      updatedAt: this.#deps.clock(),
    };
    const next = args.schedule === undefined ? source.nextSync : nextSyncAt(updated, this.#deps.clock());
    const { nextSync: _next, ...withoutNext } = updated;
    const stored = await this.#deps.store.table('contextSources').put(next === undefined ? withoutNext : { ...withoutNext, nextSync: next });
    const logicChanged = JSON.stringify(decide) !== JSON.stringify(source.decide);
    await this.#audit(stored, who.actor, logicChanged ? 'logic-changed' : 'changed', logicChanged
      ? `Decision instructions changed (${decide.by}${decide.by === 'llm' ? `, ${String(decide.llmBatch)} names per call` : ''}): "${decide.logic.slice(0, 200)}". Nothing is asked again until someone presses Re-evaluate.`
      : `Settings changed: ${Object.keys(args).filter((key) => key !== 'id').join(', ')}.`);
    let effect: SourceRulesEffect | undefined;
    if (args.rules !== undefined && JSON.stringify(rules) !== JSON.stringify(source.rules)) effect = await this.#reapplyRules(stored, who.actor);
    await this.#tell(stored, { type: 'changed' });
    return { view: await this.#view(stored, asker), ...(effect === undefined ? {} : { rules: effect }) };
  }

  /** Remove a source and everything it imported, absolutely; its audit notes stay. */
  async remove(id: ContextSourceId, who: Asking): Promise<ContextSourceRemoved> {
    const asker = await this.#deps.owners().asker(who);
    const source = await this.#seen(id, asker, 'manage');
    this.#deps.queue.cancel(source.id);
    const files = await allRows(this.#deps.store.table('sourceFiles'), { where: { source: source.id } });
    const removed = await this.#deps.removal.remove({ ...(await this.#madeFrom(files)), by: who.actor, why: `the source "${source.name}" was removed` });
    await this.#deps.store.table('sourceFiles').removeWhere({ source: source.id });
    await this.#deps.store.table('sourceSyncs').removeWhere({ source: source.id });
    await this.#deps.store.table('contextSources').remove(source.id);
    await this.#audit(source, who.actor, 'removed', `Removed "${source.name}" with its ${String(files.length)} files' ledger: ${String(removed.items)} context items and ${String(removed.resources)} files' content deleted.`);
    await this.#tell(source, { type: 'removed' });
    return { removed: true, files: files.length, items: removed.items };
  }

  // ─── Syncing ────────────────────────────────────────────────────────────────

  /** Start a sync, or a dry run (which keeps nothing). */
  async sync(input: SourceSyncArgs, who: Asking, options: { readonly scheduled?: boolean } = {}): Promise<SourceSyncStarted> {
    const asker = await this.#deps.owners().asker(who);
    const source = await this.#seen(input.source, asker, 'add');
    const driver = this.#deps.kinds.get(source.kind);
    if (driver === undefined) throw reject(422, 'KIND_UNAVAILABLE', `${source.kind} sources can't sync on this hub`);
    // an uploaded zip: bytes this person uploaded, at the size the store holds
    const upload = input.upload === undefined ? undefined : await this.#handedOver(input.upload, who);
    if (input.dryRun === true) {
      if (driver.listing === 'client') return { preview: { ...this.#emptyPreview(source), problem: 'The browser lists this source: send its names to previewSourceList.' } };
      const session = await this.#open(source, upload).catch((error: unknown) => {
        if (isConnectionNeeded(error)) throw reject(409, CONNECTION_NEEDED, error instanceof Error ? error.message : 'Sign in again.');
        throw error;
      });
      try {
        const files: ListedFile[] = [];
        for await (const page of session.list(AbortSignal.timeout(10 * 60_000))) files.push(...page.files);
        return { preview: await this.#preview(source, files, { gone: true, sample: input.sample === true }) };
      } finally {
        await session.close?.();
      }
    }
    if (source.paused !== undefined) throw reject(409, 'SOURCE_PAUSED', `"${source.name}" is paused${source.paused.why === 'budget' ? ' at its budget' : ''}; resume it first`);
    const running = source.syncing === undefined ? undefined : await this.#deps.store.table('sourceSyncs').get(source.syncing);
    if (running?.status === 'running') {
      // the browser came back to a sync it started: it resumes (a zip's must finish first)
      if (driver.listing === 'client') return { sync: running };
      throw reject(409, 'SYNC_RUNNING', `"${source.name}" is syncing already`);
    }
    if (driver.listing === 'hub' && driver.kind === 'zip' && upload === undefined) throw reject(422, 'NO_UPLOAD', 'upload the .zip to sync from');
    const sync = await this.#startSync(source, who.actor, 'sync', upload);
    if (driver.listing === 'hub') {
      const work = this.#hubSync(sync, options.scheduled === true ? 0 : 1).catch(async (error: unknown) => { await this.#fail(sync, error); });
      this.#track(source.id, work);
    }
    return { sync };
  }

  /** A dry run of names the browser listed: nothing kept. */
  async previewList(args: SourceListPreviewArgs, who: Asking): Promise<SourcePreview> {
    const asker = await this.#deps.owners().asker(who);
    const source = await this.#seen(args.source, asker, 'add');
    return this.#preview(source, args.files, { gone: false, sample: args.sample === true });
  }

  /** A page of names from the browser: recorded in the ledger; the files wanted now come back. */
  async listPage(args: SourceListPageArgs, who: Asking): Promise<SourceListPageResult> {
    const asker = await this.#deps.owners().asker(who);
    const source = await this.#seen(args.source, asker, 'add');
    const sync = await this.#running(source, args.sync);
    const { wanted } = await this.#applyListing(source, sync, args.files);
    let after = await this.#deps.store.table('sourceSyncs').get(sync.id) ?? sync;
    if (args.done === true) {
      after = await this.#finishListing(source, after);
      this.#kickDeciding(source.id, after.id, 1);
    }
    await this.#progress(source.id);
    return { wanted, counts: after.counts };
  }

  /** The files a sync still needs uploaded (the newest running one when none is named). */
  async wanted(args: { readonly source: ContextSourceId; readonly sync?: string | undefined; readonly limit?: number | undefined }, who: Asking): Promise<SourceWanted> {
    const asker = await this.#deps.owners().asker(who);
    const source = await this.#seen(args.source, asker, 'add');
    const limit = args.limit ?? 500;
    const page = await this.#deps.store.table('sourceFiles').find({ where: { source: source.id, import: 'wanted' }, order: [['path', 'asc']], limit: limit + 1 });
    const paths = page.items.filter((row) => row.decision === 'included' && row.goneAt === undefined).map((row) => row.path);
    const sync = source.syncing;
    return { ...(sync === undefined ? {} : { sync }), paths: paths.slice(0, limit), more: page.items.length > limit };
  }

  /** A file the browser uploaded: queued for import (once per content). */
  async fileReady(args: SourceFileReadyArgs, who: Asking): Promise<SourceFileRecord> {
    const asker = await this.#deps.owners().asker(who);
    const source = await this.#seen(args.source, asker, 'add');
    const path = normalSourcePath(args.path);
    const row = path === undefined ? undefined : await this.#deps.store.table('sourceFiles').get({ source: source.id, path });
    if (row === undefined) throw reject(404, 'NO_FILE', `the source has no file ${args.path}`);
    if (row.decision !== 'included') throw reject(409, 'NOT_INCLUDED', `${row.path} is ${row.decision}, not included`);
    const content = await this.#handedOver(args.content, who);
    if (content.size > Math.min(source.rules.maxBytes, this.#deps.settings.maxBytes)) throw reject(413, 'TOO_LARGE', `${row.path} is larger than the source takes`);
    // the same bytes already imported: nothing to do
    if (row.import === 'imported' && row.content?.hash === content.hash) return row;
    const ready = await this.#deps.store.table('sourceFiles').put({ ...row, import: 'uploaded', hash: content.hash });
    const sync = await this.#deps.store.table('sourceSyncs').get(args.sync);
    if (sync !== undefined) await this.#count(sync.id, { uploaded: 1 });
    this.#enqueue(source, ready, content, sync?.number ?? source.version, 1);
    return ready;
  }

  /** The schedule's turn: every due source syncs (hub-listed) or is told it is due (browser-listed). Returns how many. */
  async tick(): Promise<number> {
    const now = this.#deps.clock();
    let due = 0;
    for await (const source of rows(this.#deps.store.table('contextSources'), { where: { nextSync: { lte: now } } })) {
      if (source.paused !== undefined || source.schedule.mode === 'manual') continue;
      // claim the turn: the next one is set before anything starts, so a second tick in the same turn does nothing
      const fresh = await this.#deps.store.table('contextSources').get(source.id);
      if (fresh?.nextSync === undefined || fresh.nextSync > now) continue;
      const next = nextSyncAt(fresh, now);
      const claimed = await this.#deps.store.table('contextSources').put(next === undefined ? fresh : { ...fresh, nextSync: next });
      const driver = this.#deps.kinds.get(claimed.kind);
      if (driver === undefined) continue;
      // its work runs as its owner: an owner who can no longer add to the group stops it
      if (!(await this.#ownerMayAdd(claimed))) { await this.#ownerLost(claimed); continue; }
      due += 1;
      if (driver.listing === 'client') { await this.#tell(claimed, { type: 'due' }); continue; }
      const running = claimed.syncing === undefined ? undefined : await this.#deps.store.table('sourceSyncs').get(claimed.syncing);
      if (running?.status === 'running') continue;
      await this.sync({ source: claimed.id }, { actor: claimed.owner }, { scheduled: true }).catch((error: unknown) => {
        this.#deps.log.warn('sources.scheduled.failed', { source: claimed.id, error: error instanceof Error ? error.message : String(error) });
      });
    }
    // what was uploaded but never imported (a hub stopped part-way) is queued again
    for await (const row of rows(this.#deps.store.table('sourceFiles'), { where: { import: 'uploaded' } })) {
      const source = await this.#deps.store.table('contextSources').get(row.source);
      if (source === undefined || source.paused !== undefined || row.hash === undefined) continue;
      if (!(await this.#ownerMayAdd(source))) { await this.#ownerLost(source); continue; }
      const content = await this.#contentOf(row);
      if (content !== undefined) this.#enqueue(source, row, content, source.version, 0);
    }
    return due;
  }

  /** Resolves when a source's work on this hub (deciding, imports) has settled. Tests, and a stop. */
  async settled(source?: ContextSourceId): Promise<void> {
    for (let round = 0; round < 50; round++) {
      const deciding = source === undefined ? [...this.#deciding.values()] : [this.#deciding.get(source)].filter((one) => one !== undefined);
      await Promise.all(deciding);
      await this.#deps.queue.idle(source);
      const still = source === undefined ? this.#deciding.size > 0 : this.#deciding.has(source);
      if (!still) return;
    }
  }

  // ─── Deciding by hand ───────────────────────────────────────────────────────

  /** A person's include or exclude: final. A folder decides everything under it. */
  async decide(args: SourceDecideArgs, who: Asking): Promise<SourceDecideResult> {
    const asker = await this.#deps.owners().asker(who);
    const source = await this.#seen(args.source, asker, 'manage');
    if (who.run !== undefined) throw reject(403, 'BY_HAND', 'only a person, by hand, decides a source\'s files');
    const table = this.#deps.store.table('sourceFiles');
    const now = this.#deps.clock();
    const touched = new Map<string, SourceFileRecord>();
    for (const asked of args.paths) {
      const path = normalSourcePath(asked);
      const row = path === undefined ? undefined : await table.get({ source: source.id, path });
      if (row === undefined) throw reject(404, 'NO_FILE', `the source has no file ${asked}`);
      touched.set(row.path, row);
      if (row.dir) for await (const under of rows(table, { where: { source: source.id } })) if (underDir(under.path, row.path)) touched.set(under.path, under);
    }
    const reason = args.reason ?? (args.decision === 'included' ? 'Included by hand.' : 'Excluded by hand.');
    const changed: SourceFileRecord[] = [];
    let removed = 0;
    const wanted: string[] = [];
    for (const row of touched.values()) {
      const decided: SourceFileRecord = { ...row, decision: args.decision, decidedBy: userBy(who.actor), decidedAt: now, decidedIn: source.version, reason };
      if (args.decision === 'excluded') {
        removed += await this.#removeFile(source, decided, who.actor, reason);
      } else if (!row.dir && row.goneAt === undefined && row.import !== 'imported') {
        await table.put({ ...decided, import: 'wanted' });
        wanted.push(row.path);
      } else {
        await table.put(decided);
      }
      changed.push(decided);
    }
    await this.#audit(source, who.actor, 'decided', `${args.decision === 'included' ? 'Included' : 'Excluded'} ${String(changed.length)} ${changed.length === 1 ? 'file' : 'files'} by hand${args.paths.length === 1 ? `: ${args.paths[0] ?? ''}` : ''}${args.reason === undefined ? '' : ` (${args.reason})`}.`);
    await this.#tellDecided(source, changed);
    if (wanted.length > 0) await this.#wantedNow(source, wanted);
    await this.#progress(source.id);
    return { decided: changed.length, removed, wanted };
  }

  /** Let a file the personal-data check held in, or exclude it. */
  async release(args: SourceReleaseArgs, who: Asking): Promise<SourceFileRecord> {
    const asker = await this.#deps.owners().asker(who);
    const source = await this.#seen(args.source, asker, 'manage');
    const path = normalSourcePath(args.path);
    const row = path === undefined ? undefined : await this.#deps.store.table('sourceFiles').get({ source: source.id, path });
    if (row?.import !== 'held') throw reject(404, 'NOT_HELD', `${args.path} isn't held`);
    if (!args.import) {
      await this.decide({ source: source.id, paths: [row.path], decision: 'excluded', reason: `Held for personal data (${row.personal ?? 'found'}); excluded.` }, who);
      return await this.#deps.store.table('sourceFiles').get({ source: source.id, path: row.path }) ?? row;
    }
    const released = await this.#deps.store.table('sourceFiles').put({ ...row, import: 'uploaded', decidedBy: userBy(who.actor), decidedAt: this.#deps.clock(), reason: `Let in by hand despite personal data (${row.personal ?? 'found'}).` });
    await this.#audit(source, who.actor, 'released', `Let ${row.path} in despite the personal-data check (${row.personal ?? 'found'}).`, row.path);
    const content = await this.#contentOf(released);
    if (content !== undefined) this.#enqueue(source, released, content, source.version, 1, { skipCheck: true });
    return released;
  }

  // ─── Re-evaluating ──────────────────────────────────────────────────────────

  /**
   * Re-evaluate: everything a model or an LLM decided, and everything undecided, is asked again (a person's decisions
   * never are). Without `apply` it only says what would be asked and what it would cost (`sample`: one batch's answers
   * against the decisions now, nothing kept).
   */
  async reevaluate(args: SourceReevaluateArgs, who: Asking): Promise<SourceReevaluateResult> {
    const asker = await this.#deps.owners().asker(who);
    const source = await this.#seen(args.source, asker, 'manage');
    const all = (await allRows(this.#deps.store.table('sourceFiles'), { where: { source: source.id } })).filter((row) => row.goneAt === undefined);
    const modelDecided = all.filter((row) => (row.decision === 'included' || row.decision === 'excluded') && byModel(row.decidedBy));
    const pending = all.filter((row) => row.decision === 'pending');
    const personal = all.filter((row) => byPerson(row.decidedBy)).length;
    const choice = await this.#deps.picker.choose(source);
    if ('problem' in choice) return { modelDecided: modelDecided.length, pending: pending.length, personal, calls: 0, problem: choice.problem };
    const asked = [...modelDecided, ...pending];
    const calls = Math.ceil(asked.filter((row) => !row.dir).length / choice.batch);
    const perCall = await this.#costPerCall(source, choice);
    const base = { modelDecided: modelDecided.length, pending: pending.length, personal, calls, ...(perCall === undefined ? {} : { estimate: perCall * calls }) };
    if (!args.apply) {
      if (args.sample !== true) return base;
      const batch = asked.filter((row) => !row.dir).slice(0, choice.batch);
      const picked = await this.#deps.picker.ask(source, choice, batch, this.#siblingsOf(all), AbortSignal.timeout(5 * 60_000));
      const flips = batch.flatMap((row) => {
        const answer = picked.answers.get(row.path);
        if (answer === undefined) return [];
        const to: SourceDecision = answer.include ? 'included' : 'excluded';
        const reason = answer.reason ?? (answer.probability === undefined ? undefined : `The Source file picker said ${answer.include ? 'yes' : 'no'} (${String(Math.round(answer.probability * 100))}% yes).`);
        return to === row.decision ? [] : [{ path: row.path, from: row.decision, to, ...(reason === undefined ? {} : { reason }) }];
      });
      return { ...base, flips };
    }
    if (source.paused !== undefined) throw reject(409, 'SOURCE_PAUSED', `"${source.name}" is paused; resume it first`);
    const running = source.syncing === undefined ? undefined : await this.#deps.store.table('sourceSyncs').get(source.syncing);
    if (running?.status === 'running') throw reject(409, 'SYNC_RUNNING', `"${source.name}" is syncing; re-evaluate when it is done`);
    const sync = await this.#startSync(source, who.actor, 'reevaluate');
    await this.#deps.store.table('sourceSyncs').put({ ...sync, listed: true });
    await this.#audit(source, who.actor, 'reevaluated', `Re-evaluating ${String(modelDecided.length)} files a model decided and ${String(pending.length)} undecided ones (about ${String(calls)} calls); ${String(personal)} decided by a person stay as they are.`);
    // asked again: they go back to undecided, keeping what they had until the new answer
    for (const row of modelDecided) await this.#deps.store.table('sourceFiles').put({ ...row, decision: 'pending', reason: `Asked again (was ${row.decision}).` });
    this.#kickDeciding(source.id, sync.id, 1, new Map(modelDecided.map((row) => [row.path, row.decision])));
    return { ...base, sync };
  }

  // ─── Pausing ────────────────────────────────────────────────────────────────

  /** Pause or resume one source, every source of a group (and under it), or every source of the hub (admins). */
  async pause(args: SourcePauseArgs, who: Asking): Promise<SourcePauseResult> {
    const asker = await this.#deps.owners().asker(who);
    let targets: ContextSourceRecord[];
    if (args.source !== undefined) {
      targets = [await this.#seen(args.source, asker, 'add')];
    } else if (args.group !== undefined) {
      const group = args.group;
      if (!this.#may(asker, group, 'add')) throw reject(403, 'NOT_ALLOWED', 'pausing a group\'s sources needs add on it');
      targets = (await allRows(this.#deps.store.table('contextSources'))).filter((source) => groupLineage(source.group, (id) => asker.group(id)).includes(group) && this.#may(asker, source.group, 'add'));
    } else {
      if (!asker.admin) throw reject(403, 'ADMIN_ONLY', 'only an admin pauses every source of the hub');
      targets = await allRows(this.#deps.store.table('contextSources'));
    }
    const changed: ContextSourceId[] = [];
    for (const source of targets) {
      if (args.paused === (source.paused !== undefined)) continue;
      if (args.paused) {
        await this.#pauseOne(source, { why: 'person', by: who.actor, at: this.#deps.clock(), ...(args.note === undefined ? {} : { note: args.note }) });
      } else {
        if (source.paused?.why === 'budget' && source.budget !== undefined && (await this.#spent(source)) >= source.budget.maxCost) {
          if (args.source !== undefined) throw reject(409, 'OVER_BUDGET', `"${source.name}" has spent its budget for this ${source.budget.period === 'total' ? 'source' : `${source.budget.period} (UTC)`}; raise it first`);
          continue;
        }
        await this.#resume(source, who.actor);
      }
      changed.push(source.id);
    }
    return { changed };
  }

  // ─── Rollback ───────────────────────────────────────────────────────────────

  /**
   * Roll back to version `to`: files imported after it lose their items (they come back at the next sync unless
   * someone excludes them), files changed after it get their earlier content back, model decisions made after it are
   * undecided again, and the source is paused so nothing is redone at once. Removed files stay removed.
   */
  async rollback(args: SourceRollbackArgs, who: Asking): Promise<SourceRollbackResult> {
    const asker = await this.#deps.owners().asker(who);
    const source = await this.#seen(args.source, asker, 'manage');
    if (args.to >= source.version) throw reject(422, 'NOTHING_LATER', `version ${String(args.to)} is the latest or later`);
    const target = args.to === 0 ? undefined : (await allRows(this.#deps.store.table('sourceSyncs'), { where: { source: source.id, number: args.to } }))[0];
    if (args.to > 0 && target === undefined) throw reject(404, 'NO_VERSION', `the source has no version ${String(args.to)}`);
    const since = target?.finishedAt ?? target?.startedAt ?? 0;
    const files = await allRows(this.#deps.store.table('sourceFiles'), { where: { source: source.id } });
    const dropped = files.filter((row) => row.importedIn !== undefined && row.importedIn > args.to && !row.versions.some((version) => version.sync <= args.to));
    const restored = files.filter((row) => row.importedIn !== undefined && row.importedIn > args.to && row.versions.some((version) => version.sync <= args.to));
    const undecided = files.filter((row) => byModel(row.decidedBy) && (row.decidedIn ?? 0) > args.to);
    const lost = (await allRows(this.#deps.store.table('sourceAudit'), { where: { source: source.id } }))
      .filter((line) => (line.action === 'removed-file' || line.action === 'gone') && line.at > since).length;
    const result = { dropped: dropped.length, restored: restored.length, undecided: undecided.length, lost };
    if (!args.apply) return result;
    const running = source.syncing === undefined ? undefined : await this.#deps.store.table('sourceSyncs').get(source.syncing);
    if (running?.status === 'running') throw reject(409, 'SYNC_RUNNING', `"${source.name}" is syncing; roll back when it is done`);
    this.#deps.queue.cancel(source.id);
    const sync = await this.#startSync(source, who.actor, 'rollback');
    const table = this.#deps.store.table('sourceFiles');
    for (const row of dropped) {
      await this.#deps.removal.remove({ ...(await this.#madeFrom([row])), by: who.actor, why: `rolled back to version ${String(args.to)}` });
      const { content: _content, importedIn: _in, importedAt: _at, resource: _resource, import: _import, ...rest } = row;
      await table.put({ ...rest, items: [], versions: [], ...(row.decision === 'included' ? { import: 'wanted' as const } : {}) });
    }
    const back: SourceFileRecord[] = [];
    for (const row of restored) {
      const version = row.versions.find((one) => one.sync <= args.to);
      if (version === undefined) continue;
      const updated = await table.put({ ...row, import: 'uploaded', hash: version.content.hash, versions: row.versions.filter((one) => one.sync < version.sync) });
      back.push(updated);
      // checked again: the personal-data check may be on now when it wasn't then
      this.#enqueue(source, updated, version.content, version.sync, 1, { version: version.sync });
    }
    for (const row of undecided) {
      const fresh = await table.get({ source: source.id, path: row.path });
      if (fresh === undefined || !byModel(fresh.decidedBy)) continue;
      if (fresh.items.length > 0 || fresh.resource !== undefined || fresh.versions.length > 0) {
        await this.#deps.removal.remove({ ...(await this.#madeFrom([fresh])), by: who.actor, why: `rolled back to version ${String(args.to)}` });
      }
      const { decidedBy: _by, decidedAt: _at, decidedIn: _in, probability: _p, call: _call, content: _content, importedIn: _imp, importedAt: _impAt, resource: _res, import: _import, ...rest } = fresh;
      await table.put({ ...rest, decision: 'pending', items: [], versions: [], reason: `Undecided again by the rollback to version ${String(args.to)}.` });
    }
    await this.#deps.queue.idle(source.id);
    const done = await this.#deps.store.table('sourceSyncs').put({ ...sync, status: 'done', listed: true, to: args.to, finishedAt: this.#deps.clock(), counts: { ...sync.counts, removed: dropped.length, imported: back.length } });
    await this.#closeReceipt(done, 'done');
    const after = await this.#deps.store.table('contextSources').get(source.id) ?? source;
    const { syncing: _syncing, ...rest } = after;
    await this.#deps.store.table('contextSources').put({ ...rest, state: 'paused', paused: { why: 'rollback', by: who.actor, at: this.#deps.clock(), note: `Rolled back to version ${String(args.to)}; resume to sync again.` }, updatedAt: this.#deps.clock() });
    await this.#audit(source, who.actor, 'rolled-back', `Rolled back to version ${String(args.to)}: ${String(dropped.length)} files' items removed, ${String(back.length)} restored, ${String(undecided.length)} model decisions undecided; ${String(lost)} removed files can't come back. Paused.`);
    await this.#progress(source.id);
    return { ...result, sync: done };
  }

  // ─── The work ───────────────────────────────────────────────────────────────

  /** Open a hub-listed source for a sync. */
  async #open(source: ContextSourceRecord, upload: ContentRef | undefined): Promise<SourceSession> {
    const driver = this.#deps.kinds.get(source.kind);
    if (driver?.open === undefined) throw reject(422, 'KIND_UNAVAILABLE', `${source.kind} sources are listed by the browser`);
    return driver.open(source, {
      upload, cursor: source.cursor, read: (ref) => this.#deps.content.read(ref, 0, ref.size),
      maxBytes: Math.min(source.rules.maxBytes, this.#deps.settings.maxBytes), maxTotalBytes: this.#deps.settings.zipMaxBytes ?? ZIP_MAX_BYTES,
    }, AbortSignal.timeout(10 * 60_000));
  }

  /** A new sync (a version): the source is busy with it. */
  async #startSync(source: ContextSourceRecord, by: ActorId, mode: SourceSyncRecord['mode'], upload?: ContentRef): Promise<SourceSyncRecord> {
    const now = this.#deps.clock();
    const number = source.version + 1;
    // its receipt: what it cost by kind of work, added as its calls settle (`context-costs`)
    const receipt = mintId('contextReceipt', this.#deps.random);
    await this.#deps.store.table('contextReceipts').put({
      id: receipt, kind: mode === 'reevaluate' ? 'reevaluate' : 'sync', group: source.group, source: source.id, by, status: 'running', startedAt: now,
      files: { seen: 0, decided: 0, imported: 0, removed: 0 }, cost: 0, calls: 0, computeMs: 0, byOp: {}, note: `${source.name}: ${mode === 'sync' ? 'sync' : mode} ${String(number)}`.slice(0, 500),
    });
    const sync: SourceSyncRecord = {
      id: mintId('sourceSync', this.#deps.random), source: source.id, number, mode, by, startedAt: now, status: 'running', counts: NO_COUNTS, cost: { decide: 0, llm: 0, convert: 0, calls: 0 },
      spent: 0, askSpent: 0, calls: 0, listed: false, receipt, ...(upload === undefined ? {} : { upload }),
    };
    await this.#deps.store.table('sourceSyncs').put(sync);
    const { error: _error, ...rest } = source;
    await this.#deps.store.table('contextSources').put({ ...rest, version: number, syncing: sync.id, state: mode === 'sync' ? 'listing' : 'deciding', updatedAt: now });
    if (mode === 'sync') await this.#audit(source, by, 'sync-started', `Sync ${String(number)} started${upload === undefined ? '' : ' from an uploaded zip'}.`);
    await this.#progress(source.id);
    return sync;
  }

  /** A running sync of a source, or 409. */
  async #running(source: ContextSourceRecord, id: SourceSyncId): Promise<SourceSyncRecord> {
    const sync = await this.#deps.store.table('sourceSyncs').get(id);
    if (sync?.source !== source.id || sync.status !== 'running') throw reject(409, 'SYNC_ENDED', 'that sync has ended; start another');
    return sync;
  }

  /** A hub-listed sync: list, finish listing, decide, import, all on this hub. */
  async #hubSync(sync: SourceSyncRecord, priority: 0 | 1): Promise<void> {
    const source = await this.#source(sync.source);
    const session = await this.#open(source, sync.upload);
    this.#sessions.set(sync.id, session);
    try {
      let cursor: string | undefined;
      for await (const page of session.list(AbortSignal.timeout(30 * 60_000))) {
        await this.#applyListing(await this.#source(sync.source), await this.#syncOf(sync.id), page.files, session.incremental === true);
        cursor = page.cursor ?? cursor;
      }
      if (cursor !== undefined) await this.#deps.store.table('contextSources').update(source.id, { cursor });
      const listed = session.incremental === true ? await this.#markListed(sync.id) : await this.#finishListing(await this.#source(sync.source), await this.#syncOf(sync.id));
      await this.#decideAll(source.id, listed.id, priority);
      await this.#importWanted(await this.#source(sync.source), listed, priority);
      await this.#deps.queue.idle(source.id);
      await this.#maybeFinish(source.id, sync.id);
    } finally {
      this.#sessions.delete(sync.id);
      await session.close?.();
    }
  }

  /** A hub-listed source's wanted files: read and queued for import. */
  async #importWanted(source: ContextSourceRecord, sync: SourceSyncRecord, priority: 0 | 1): Promise<void> {
    const session = this.#sessions.get(sync.id);
    if (session === undefined) return;
    for await (const row of rows(this.#deps.store.table('sourceFiles'), { where: { source: source.id, import: 'wanted' } })) {
      if (row.decision !== 'included' || row.goneAt !== undefined) continue;
      if ((await this.#source(source.id)).paused !== undefined) return;
      try {
        const { bytes, mime } = await session.read(row, AbortSignal.timeout(5 * 60_000));
        if (bytes.length > Math.min(source.rules.maxBytes, this.#deps.settings.maxBytes)) {
          await this.#deps.store.table('sourceFiles').put({ ...row, import: 'failed', failure: 'Larger than the source takes.' });
          continue;
        }
        const content = await this.#deps.content.put(bytes, mime);
        if (row.import === 'imported' && row.content?.hash === content.hash) continue;
        const ready = await this.#deps.store.table('sourceFiles').put({ ...row, import: 'uploaded', hash: content.hash });
        await this.#count(sync.id, { uploaded: 1 });
        this.#enqueue(source, ready, content, sync.number, priority);
      } catch (error) {
        await this.#deps.store.table('sourceFiles').put({ ...row, import: 'failed', failure: error instanceof Error ? error.message.slice(0, 1000) : String(error) });
        await this.#count(sync.id, { failed: 1 });
      }
    }
  }

  /** Record a page of listed files in the ledger; the files wanted now (included, new or changed) come back. */
  async #applyListing(source: ContextSourceRecord, sync: SourceSyncRecord, listed: readonly ListedFile[], incremental = false): Promise<{ wanted: string[] }> {
    if (listed.length > LISTING_PAGE_MAX) throw reject(413, 'PAGE_TOO_LARGE', `send at most ${String(LISTING_PAGE_MAX)} names a page`);
    const table = this.#deps.store.table('sourceFiles');
    const now = this.#deps.clock();
    const maxFiles = Math.min(source.rules.maxFiles, this.#deps.settings.maxFiles);
    let kept = sync.counts.listed - sync.counts.ruledOut;
    const counts: Partial<SourceCounts> = { listed: 0, ruledOut: 0, included: 0, excluded: 0 };
    const wanted: string[] = [];
    const out: SourceFileRecord[] = [];
    const dropping: SourceFileRecord[] = [];
    // folders decided out (by anyone) rule out what is under them without asking
    const outDirs = await allRows(table, { where: { source: source.id, decision: 'excluded', dir: true } });
    let goneCount = 0;
    let goneRemoved = 0;
    let renamed = 0;
    for (const file of listed) {
      const path = normalSourcePath(file.path);
      if (file.gone === true) {
        // an incremental listing's removal: the file (or a folder and all under it) went away at the source; one with no
        // usable path (a delete the service names only by its id) goes by its id alone
        if (path === undefined && file.externalId === undefined) continue;
        const went = await this.#gone(source, file.externalId, path);
        goneCount += went.gone;
        goneRemoved += went.removed;
        continue;
      }
      if (path === undefined) continue;
      counts.listed = (counts.listed ?? 0) + 1;
      let existing = await table.get({ source: source.id, path });
      if (existing === undefined && incremental && file.renamed === true) {
        // an incremental listing's file the service says was renamed or moved: the file it had at `renamedFrom` (else the
        // one with its id) keeps its decision, content and items. Only a marked file: ids like git blob ids are shared by
        // copies, so a new file with a known id may be a copy (a full listing finds renames by content once it is done)
        const from = file.renamedFrom === undefined ? undefined : normalSourcePath(file.renamedFrom);
        const [was] = file.renamedFrom !== undefined
          ? (from === undefined ? [] : [await table.get({ source: source.id, path: from })].filter((row) => row !== undefined))
          : file.externalId === undefined ? [] : await allRows(table, { where: { source: source.id, externalId: file.externalId } });
        if (was !== undefined && was.path !== path) {
          existing = { ...was, path, reason: `${was.reason ?? ''} Renamed from ${was.path}.`.trim() };
          await table.remove(was);
          if (was.resource !== undefined) await this.#deps.library().rename(was.resource, path.slice(path.lastIndexOf('/') + 1), { actor: source.owner }).catch(() => undefined);
          renamed += 1;
        }
      }
      const seen = {
        path, source: source.id, dir: file.dir === true, size: file.size, ...(file.modified === undefined ? {} : { modified: file.modified }), ...(file.hash === undefined ? {} : { hash: file.hash }),
        ...(file.externalId === undefined ? {} : { externalId: file.externalId }), ...(file.sharing === undefined ? {} : { sharing: file.sharing }), seen: sync.number, seenAt: now,
      };
      let rule = ruledOutBy({ path, dir: file.dir === true, size: file.size }, source.rules);
      if (rule === undefined && file.dir !== true && kept >= maxFiles && existing === undefined) rule = `over the source's limit of ${String(maxFiles)} files`;
      if (existing === undefined) {
        const base: SourceFileRecord = { ...seen, found: sync.number, items: [], versions: [], decision: 'pending' };
        const under = outDirs.find((dir) => underDir(path, dir.path));
        const decided = { decidedAt: now, decidedIn: sync.number };
        let row = base;
        if (rule !== undefined) {
          row = { ...base, ...decided, decision: 'ruled-out', decidedBy: 'rules', reason: rule };
          counts.ruledOut = (counts.ruledOut ?? 0) + 1;
        } else if (under !== undefined) {
          row = { ...base, ...decided, decision: 'excluded', ...(under.decidedBy === undefined ? {} : { decidedBy: under.decidedBy }), reason: `In the folder ${under.path}, which is excluded.` };
          counts.excluded = (counts.excluded ?? 0) + 1;
        } else if (source.decide.by === 'none') {
          row = { ...base, ...decided, decision: 'included', decidedBy: 'rules', reason: 'The rules let it through; this source imports all such files.', ...(file.dir === true ? {} : { import: 'wanted' as const }) };
          if (file.dir !== true) { counts.included = (counts.included ?? 0) + 1; wanted.push(path); }
        }
        if (rule === undefined && file.dir !== true) kept += 1;
        out.push(row);
        continue;
      }
      // a known file: never asked again; its content changed means importing it again
      const { goneAt: _gone, ...was } = existing;
      let row: SourceFileRecord = { ...was, ...seen };
      if (existing.goneAt !== undefined && !byPerson(existing.decidedBy) && existing.decision !== 'ruled-out') {
        // it came back: undecided again, unless a person decided it
        const { decidedBy: _by, decidedAt: _at, probability: _p, call: _call, import: _import, ...rest } = row;
        row = { ...rest, decision: source.decide.by === 'none' && rule === undefined ? 'included' : 'pending', reason: 'It came back at the source.', ...(source.decide.by === 'none' && rule === undefined && !row.dir ? { decidedBy: 'rules', import: 'wanted' as const } : {}) };
        if (row.import === 'wanted') wanted.push(path);
      } else if (existing.decision === 'ruled-out' && rule === undefined && existing.decidedBy === 'rules') {
        // the rules let it through now
        row = { ...row, decision: source.decide.by === 'none' ? 'included' : 'pending', reason: 'The rules let it through now.', ...(source.decide.by === 'none' && !row.dir ? { decidedBy: 'rules', import: 'wanted' as const } : {}) };
        if (row.import === 'wanted') wanted.push(path);
      } else if (existing.decision === 'included' && !existing.dir) {
        // with no hash and no time (a git tree's blob ids), the service's id says whether the bytes changed
        const byId = file.hash === undefined && file.modified === undefined && file.externalId !== undefined && existing.externalId !== undefined;
        const changed = file.hash !== undefined ? existing.content?.hash !== file.hash
          : byId ? existing.externalId !== file.externalId || existing.content === undefined
            : existing.size !== file.size || existing.modified !== file.modified || existing.content === undefined;
        if (changed && existing.import !== 'uploaded' && existing.import !== 'importing') { row = { ...row, import: 'wanted' }; wanted.push(path); }
        if (!changed && existing.import === 'wanted') wanted.push(path);
      }
      // the rules drop it now (it grew, say): ruled out, and removed if it was imported
      if (rule !== undefined && row.decision !== 'ruled-out' && !byPerson(row.decidedBy)) {
        row = { ...row, decision: 'ruled-out', decidedBy: 'rules', decidedAt: now, decidedIn: sync.number, reason: rule };
        if (row.items.length > 0 || row.resource !== undefined) dropping.push(row);
      }
      if (row.decision === 'ruled-out') counts.ruledOut = (counts.ruledOut ?? 0) + 1;
      out.push(row);
    }
    if (out.length > 0) await table.putAll(out);
    let removed = 0;
    for (const row of dropping) removed += await this.#removeFile(source, row, this.#deps.hubActor, `the rules drop it now: ${row.reason ?? ''}`);
    await this.#count(sync.id, { ...counts, removed: removed + goneRemoved, ...(goneCount === 0 ? {} : { gone: goneCount }), ...(renamed === 0 ? {} : { renamed }) });
    const decided = out.filter((row) => row.found === sync.number && row.decision !== 'pending');
    if (decided.length > 0) await this.#tellDecided(source, decided);
    if (wanted.length > 0) await this.#tell(source, { type: 'wanted', sync: sync.id, paths: wanted.slice(0, LISTING_PAGE_MAX) });
    return { wanted };
  }

  /**
   * A file an incremental listing says went away (by its path, else the service's id; a folder takes everything under
   * it): marked gone, and its context and content removed, as a full listing that missed it would.
   */
  async #gone(source: ContextSourceRecord, externalId: string | undefined, path: string | undefined): Promise<{ gone: number; removed: number }> {
    const table = this.#deps.store.table('sourceFiles');
    // the path first (ids like git blob ids can name several files with the same bytes), else the service's id
    const top = (path === undefined ? undefined : await table.get({ source: source.id, path })) ?? (externalId === undefined ? undefined : (await allRows(table, { where: { source: source.id, externalId } }))[0]);
    // the folder whose contents go too: a found folder's own path, else the path sent; never an empty one (it would be
    // under every path)
    const at = top?.path ?? path;
    const under = at !== undefined && at !== '' && (top?.dir === true || top === undefined) ? (await allRows(table, { where: { source: source.id } })).filter((row) => underDir(row.path, at)) : [];
    const rows = [...(top === undefined ? [] : [top]), ...under.filter((row) => row.path !== top?.path)].filter((row) => row.goneAt === undefined);
    const now = this.#deps.clock();
    let removed = 0;
    for (const row of rows) {
      const { import: importing, ...rest } = row;
      const marked: SourceFileRecord = { ...rest, goneAt: now, ...(importing === undefined || importing === 'wanted' ? {} : { import: importing }) };
      if (row.items.length > 0 || row.resource !== undefined) {
        removed += await this.#removeFile(source, marked, this.#deps.hubActor, 'It went away at the source.', 'gone');
      } else {
        await table.put(marked);
      }
    }
    return { gone: rows.length, removed };
  }

  /**
   * Listing is done: renames are recognized (a path gone and a new one with the same content keep the decision and
   * the items), and what the ledger has but this sync didn't list is gone and removed.
   */
  async #finishListing(source: ContextSourceRecord, sync: SourceSyncRecord): Promise<SourceSyncRecord> {
    const table = this.#deps.store.table('sourceFiles');
    // one pass over the ledger, a page at a time, keeping only the rows this sync didn't see and its new files by hash
    // (each old file then finds its match at once, however many files the source has)
    const unseen: SourceFileRecord[] = [];
    const fresh = new Map<string, SourceFileRecord[]>();
    for await (const row of rows(table, { where: { source: source.id } })) {
      if (row.seen < sync.number && row.goneAt === undefined) unseen.push(row);
      if (row.found === sync.number && !row.dir && row.hash !== undefined && !byPerson(row.decidedBy)) {
        const same = fresh.get(row.hash);
        if (same === undefined) fresh.set(row.hash, [row]);
        else same.push(row);
      }
    }
    let renamed = 0;
    /** The old paths that moved: not gone. */
    const movedFrom = new Set<string>();
    for (const old of unseen) {
      if (old.dir || old.hash === undefined || (old.decision !== 'included' && old.decision !== 'excluded')) continue;
      // each new file takes one old one
      const match = fresh.get(old.hash)?.shift();
      if (match === undefined) continue;
      movedFrom.add(old.path);
      // the new path takes the old row's decision, content and items; its resource keeps its address, under the new name
      await table.put({ ...old, path: match.path, size: match.size, ...(match.modified === undefined ? {} : { modified: match.modified }), seen: sync.number, seenAt: match.seenAt, reason: `${old.reason ?? ''} Renamed from ${old.path}.`.trim() });
      await table.remove(old);
      if (old.resource !== undefined) await this.#deps.library().rename(old.resource, match.path.slice(match.path.lastIndexOf('/') + 1), { actor: source.owner }).catch(() => undefined);
      renamed += 1;
    }
    const gone = unseen.filter((row) => !movedFrom.has(row.path));
    let removed = 0;
    const now = this.#deps.clock();
    for (const row of gone) {
      const still = await table.get({ source: source.id, path: row.path });
      if (still === undefined) continue;
      const { import: importing, ...rest } = still;
      const marked: SourceFileRecord = { ...rest, goneAt: now, ...(importing === undefined || importing === 'wanted' ? {} : { import: importing }) };
      if (still.items.length > 0 || still.resource !== undefined) {
        removed += await this.#removeFile(source, marked, this.#deps.hubActor, 'It went away at the source.', 'gone');
      } else {
        await table.put(marked);
      }
    }
    await this.#count(sync.id, { renamed, gone: gone.length, removed });
    return this.#markListed(sync.id);
  }

  async #markListed(id: SourceSyncId): Promise<SourceSyncRecord> {
    const sync = await this.#syncOf(id);
    const stored = await this.#deps.store.table('sourceSyncs').put({ ...sync, listed: true });
    const source = await this.#deps.store.table('contextSources').get(sync.source);
    if (source !== undefined && source.paused === undefined) await this.#deps.store.table('contextSources').put({ ...source, state: 'deciding' });
    return stored;
  }

  /** Run deciding for a source on this hub (once at a time), then see whether its sync is done. */
  #kickDeciding(source: ContextSourceId, sync: SourceSyncId, priority: 0 | 1, before?: ReadonlyMap<string, SourceDecision>): void {
    const previous = this.#deciding.get(source) ?? Promise.resolve();
    const work = previous.then(async () => {
      await this.#decideAll(source, sync, priority, before);
      await this.#maybeFinish(source, sync);
    }).catch(async (error: unknown) => { await this.#fail(await this.#syncOf(sync), error); });
    this.#track(source, work);
  }

  #track(source: ContextSourceId, work: Promise<void>): void {
    const tracked = work.finally(() => { if (this.#deciding.get(source) === tracked) this.#deciding.delete(source); });
    this.#deciding.set(source, tracked);
  }

  /**
   * Decide every undecided file of a source: folders with many undecided files under them first, then files, in
   * batches the picker takes; the budget and a pause are checked before every batch. `before` (a re-evaluation) holds
   * what each file was, so one that flips from included to excluded is removed and one that flips in is imported.
   */
  async #decideAll(sourceId: ContextSourceId, syncId: SourceSyncId, priority: 0 | 1, before?: ReadonlyMap<string, SourceDecision>): Promise<void> {
    let source = await this.#source(sourceId);
    const sync = await this.#syncOf(syncId);
    const table = this.#deps.store.table('sourceFiles');
    const pending = (await allRows(table, { where: { source: source.id, decision: 'pending' } })).filter((row) => row.goneAt === undefined);
    if (pending.length === 0) return;
    const choice = await this.#deps.picker.choose(source);
    if ('problem' in choice) {
      if (source.decide.by === 'none') {
        // a source without deciding includes what waits (a folder under an older setting, a file that came back)
        const now = this.#deps.clock();
        const included = pending.map((row): SourceFileRecord => ({ ...row, decision: 'included', decidedBy: 'rules', decidedAt: now, decidedIn: sync.number, reason: 'This source imports every file its rules let through.', ...(row.dir ? {} : { import: 'wanted' as const }) }));
        await table.putAll(included);
        await this.#afterDecided(source, sync, included, priority);
        return;
      }
      await this.#deps.store.table('contextSources').put({ ...source, error: choice.problem });
      await this.#progress(source.id);
      return;
    }
    const all = await allRows(table, { where: { source: source.id } });
    const siblings = this.#siblingsOf(all);
    // folders first: one with many undecided files under it is asked about once, shallowest first
    const files = pending.filter((row) => !row.dir);
    const dirs = pending.filter((row) => row.dir).sort((a, b) => a.path.split('/').length - b.path.split('/').length);
    const worth = dirs.filter((dir) => files.filter((file) => underDir(file.path, dir.path)).length >= DIR_FIRST_MIN);
    const skipped = dirs.filter((dir) => !worth.includes(dir));
    if (skipped.length > 0) {
      const now = this.#deps.clock();
      await table.putAll(skipped.map((dir) => ({ ...dir, decision: 'included' as const, decidedBy: 'rules', decidedAt: now, decidedIn: sync.number, reason: 'Its files are decided one by one.' })));
    }
    const ruledOutDirs: string[] = [];
    for (let i = 0; i < worth.length; i += choice.batch) {
      const batch = worth.slice(i, i + choice.batch).filter((dir) => !ruledOutDirs.some((out) => underDir(dir.path, out)));
      if (batch.length === 0) continue;
      if (!(await this.#mayGoOn(source))) return;
      const decided = await this.#batch(source, sync, choice, batch, siblings, before, priority);
      for (const row of decided) if (row.decision === 'excluded') ruledOutDirs.push(row.path);
      source = await this.#source(sourceId);
    }
    // what folders ruled out
    if (ruledOutDirs.length > 0) {
      const now = this.#deps.clock();
      const under: SourceFileRecord[] = [];
      for (const file of files) {
        const dir = ruledOutDirs.find((path) => underDir(file.path, path));
        if (dir === undefined) continue;
        const dirRow = await table.get({ source: source.id, path: dir });
        under.push({ ...file, decision: 'excluded', decidedBy: dirRow?.decidedBy ?? 'model:source_pick', decidedAt: now, decidedIn: sync.number, reason: `In the folder ${dir}, decided out.` });
      }
      if (under.length > 0) {
        await this.#write(source, sync, under, before);
        await this.#afterDecided(source, sync, under, priority);
      }
    }
    const left = files.filter((file) => !ruledOutDirs.some((dir) => underDir(file.path, dir)));
    for (let i = 0; i < left.length; i += choice.batch) {
      if (!(await this.#mayGoOn(source))) return;
      await this.#batch(source, sync, choice, left.slice(i, i + choice.batch), siblings, before, priority);
      source = await this.#source(sourceId);
    }
  }

  /** Ask about one batch and write the answers (a row a person decided meanwhile keeps theirs). */
  async #batch(
    source: ContextSourceRecord, sync: SourceSyncRecord, choice: Exclude<PickerChoice, { problem: string }>, batch: readonly SourceFileRecord[], siblings: (folder: string) => readonly string[],
    before: ReadonlyMap<string, SourceDecision> | undefined, priority: 0 | 1,
  ): Promise<SourceFileRecord[]> {
    const picked = await this.#deps.picker.ask(source, choice, batch, siblings, AbortSignal.timeout(10 * 60_000), ContextReceiptId.safeParse(sync.receipt).data);
    await this.#cost(sync.id, picked.by.startsWith('llm:') ? { llm: picked.cost } : { decide: picked.cost }, picked.calls);
    const now = this.#deps.clock();
    const decided: SourceFileRecord[] = [];
    for (const row of batch) {
      const answer = picked.answers.get(row.path);
      if (answer === undefined) continue;
      decided.push({
        ...row, decision: answer.include ? 'included' : 'excluded', decidedBy: picked.by, decidedAt: now, decidedIn: sync.number,
        reason: answer.reason ?? `The Source file picker said ${answer.include ? 'yes' : 'no'} (${String(Math.round((answer.probability ?? 0) * 100))}% yes).`,
        ...(answer.probability === undefined ? {} : { probability: answer.probability }), ...(answer.call === undefined ? {} : { call: answer.call }),
      });
    }
    const written = await this.#write(source, sync, decided, before);
    await this.#afterDecided(source, sync, written, priority);
    return written;
  }

  /** Write model decisions, skipping rows a person decided meanwhile. */
  async #write(source: ContextSourceRecord, sync: SourceSyncRecord, decided: readonly SourceFileRecord[], before: ReadonlyMap<string, SourceDecision> | undefined): Promise<SourceFileRecord[]> {
    const table = this.#deps.store.table('sourceFiles');
    const out: SourceFileRecord[] = [];
    for (const row of decided) {
      const now = await table.get({ source: source.id, path: row.path });
      if (now === undefined || now.decision !== 'pending' || byPerson(now.decidedBy)) continue;
      const was = before?.get(row.path);
      // included before and still in, with its content imported: nothing to do but keep it
      const keep = row.decision === 'included' && was === 'included' && now.import === 'imported';
      const next: SourceFileRecord = { ...now, ...row, items: now.items, ...(row.decision === 'included' && !row.dir && !keep ? { import: 'wanted' as const } : {}) };
      out.push(next);
    }
    if (out.length > 0) await table.putAll(out);
    await this.#count(sync.id, {
      decided: out.length, included: out.filter((row) => row.decision === 'included' && !row.dir).length, excluded: out.filter((row) => row.decision === 'excluded' && !row.dir).length,
    });
    return out;
  }

  /** After decisions: tell viewers, remove what flipped out, ask for what is wanted. */
  async #afterDecided(source: ContextSourceRecord, sync: SourceSyncRecord, decided: readonly SourceFileRecord[], priority: 0 | 1): Promise<void> {
    let removed = 0;
    for (const row of decided) {
      if (row.decision === 'excluded' && (row.items.length > 0 || row.resource !== undefined)) {
        removed += await this.#removeFile(source, row, this.#deps.hubActor, row.reason ?? `Excluded by ${row.decidedBy ?? 'a model'}.`);
      }
    }
    if (removed > 0) await this.#count(sync.id, { removed });
    await this.#tellDecided(source, decided);
    const wanted = decided.filter((row) => row.import === 'wanted').map((row) => row.path);
    if (wanted.length > 0) {
      const driver = this.#deps.kinds.get(source.kind);
      if (driver?.listing === 'client') await this.#tell(source, { type: 'wanted', sync: sync.id, paths: wanted.slice(0, LISTING_PAGE_MAX) });
      else if (this.#sessions.has(sync.id)) await this.#importWanted(source, sync, priority);
    }
    await this.#progress(source.id);
  }

  /** Whether deciding may go on: not paused, and within the budget (reaching it pauses the source and asks its owner). */
  async #mayGoOn(source: ContextSourceRecord): Promise<boolean> {
    const fresh = await this.#source(source.id);
    if (fresh.paused !== undefined) return false;
    // deciding is charged to the owner too
    if (!(await this.#ownerMayAdd(fresh))) { await this.#ownerLost(fresh); return false; }
    if (fresh.budget === undefined) return true;
    const spent = await this.#spent(fresh);
    if (spent < fresh.budget.maxCost) return true;
    await this.#pauseOne(fresh, { why: 'budget', by: this.#deps.hubActor, at: this.#deps.clock(), note: `Spent ${formatCost(spent)} of ${formatCost(fresh.budget.maxCost)} this ${fresh.budget.period === 'total' ? 'source' : `${fresh.budget.period} (UTC)`}.` });
    await this.#deps.notify?.({
      user: fresh.owner, reason: 'spend-limit', tone: 'info', title: `"${fresh.name}" reached its budget`,
      body: `It is paused with files still undecided. Raise its budget or resume it on the Sources tab.`, link: { source: fresh.id }, key: `source-budget:${fresh.id}`,
    }).catch((error: unknown) => { this.#deps.log.warn('sources.budget.notify-failed', { source: fresh.id, error: error instanceof Error ? error.message : String(error) }); });
    return false;
  }

  /** What a source spent in its budget's period. */
  async #spent(source: ContextSourceRecord): Promise<Usd> {
    return sourceSpent(this.#deps.store, source, this.#deps.clock());
  }

  /** One file's import: kept as a hub resource, checked for personal data, made into context in the source's group. */
  #enqueue(source: ContextSourceRecord, row: SourceFileRecord, content: ContentRef, sync: number, priority: 0 | 1, options: { readonly skipCheck?: boolean; readonly version?: number } = {}): void {
    this.#deps.queue.enqueue({
      key: `${source.id}\u0000${row.path}\u0000${content.hash}`, source: source.id, group: source.group, path: row.path, tags: importTags(source.id, source.group), priority,
      run: async (signal) => { await this.#import(source.id, row.path, content, sync, options, signal); },
    });
  }

  async #import(sourceId: ContextSourceId, path: string, content: ContentRef, syncNumber: number, options: { readonly skipCheck?: boolean; readonly version?: number }, signal: AbortSignal): Promise<void> {
    const table = this.#deps.store.table('sourceFiles');
    const source = await this.#deps.store.table('contextSources').get(sourceId);
    const row = await table.get({ source: sourceId, path });
    if (source === undefined || row?.decision !== 'included' || source.paused !== undefined) return;
    // checked at every import, not only when the sync started: the owner may have lost access since
    if (!(await this.#ownerMayAdd(source))) { await this.#ownerLost(source); return; }
    const syncs = await allRows(this.#deps.store.table('sourceSyncs'), { where: { source: sourceId, number: syncNumber } });
    const sync = syncs[0];
    await table.put({ ...row, import: 'importing' });
    const who: Asking = { actor: source.owner };
    const started = performance.now();
    try {
      const folder = folderOf(path);
      const name = path.slice(path.lastIndexOf('/') + 1);
      const resource = await this.#deps.library().keepMade({ content, path: `sources/${source.id}${folder === '' ? '' : `/${folder}`}`, name, source: { from: 'source', source: source.id, by: source.owner } }, who);
      signal.throwIfAborted();
      let personal: string | undefined;
      if (source.personalData !== 'off' && options.skipCheck !== true) {
        // a file whose text can't be read (conversion failed or timed out, a scan with no text) isn't let through unchecked
        const read = await this.#deps.forms().primary(resource.uri, who, { make: true, signal }).then(
          (primary): { text: string } | { problem: string } => (primary.text.trim() === '' && content.size > 0 ? { problem: 'no text could be read from it to check' } : { text: primary.text }),
          (error: unknown): { problem: string } => {
            signal.throwIfAborted();
            return { problem: `its text couldn't be read to check (${(error instanceof Error ? error.message : String(error)).slice(0, 200)})` };
          },
        );
        personal = 'problem' in read ? `not checked: ${read.problem}` : findPersonalData(read.text).summary;
        if (personal !== undefined && source.personalData === 'hold') {
          await table.put({ ...row, import: 'held', personal, resource: resource.uri, hash: content.hash, content });
          if (sync !== undefined) await this.#count(sync.id, { held: 1 });
          await this.#deps.notify?.({
            user: source.owner, reason: 'context', tone: 'info', title: `"${source.name}" holds files for you`,
            body: `${'problem' in read ? `${path} couldn't be checked for personal data: ${read.problem}.` : `${path} looks like it has personal data (${personal}).`} Let it in or exclude it on the Sources tab.`, link: { source: source.id }, key: `source-held:${source.id}`,
          }).catch(() => undefined);
          await this.#tell(source, { type: 'imported', files: [{ path, import: 'held', items: 0 }] });
          return;
        }
      }
      const made = await this.#deps.context().fromResource({ uri: resource.uri, copy: 'live' }, who, { group: source.group, owner: source.owner, source: source.id, newStatus: source.newStatus });
      const items = [...made.created, ...made.updated];
      const stale = row.items.filter((item) => !items.includes(item));
      if (stale.length > 0) await this.#deps.removal.remove({ items: stale, resources: [], by: this.#deps.hubActor, why: `${path} changed` });
      const now = this.#deps.clock();
      const fresh = await table.get({ source: sourceId, path }) ?? row;
      // the earlier content stays for rollback, newest first
      const versions = fresh.content !== undefined && fresh.content.hash !== content.hash && fresh.importedIn !== undefined
        ? [{ sync: fresh.importedIn, content: fresh.content, at: fresh.importedAt ?? now }, ...fresh.versions].slice(0, SOURCE_FILE_VERSIONS)
        : fresh.versions;
      const { failure: _failure, ...rest } = fresh;
      await table.put({
        ...rest, import: 'imported', resource: resource.uri, content, hash: content.hash, importedIn: options.version ?? syncNumber, importedAt: now, versions, items,
        ...(personal === undefined ? {} : { personal }),
      });
      if (sync !== undefined) await this.#count(sync.id, { imported: 1 });
      // the computer time converting and sectioning it took, as the source's (no model: a compute line)
      const receipt = ContextReceiptId.safeParse(sync?.receipt).data;
      await this.#deps.ledger?.record({
        cost: 0, tokens: 0, actor: source.owner, purpose: 'compute', computeMs: Math.round(performance.now() - started),
        attribution: { op: 'convert', group: source.group, owner: source.owner, source: source.id, sourceFile: path, ...(receipt === undefined ? {} : { receipt }) },
      }).catch((error: unknown) => { this.#deps.log.warn('sources.compute.record-failed', { source: sourceId, error: error instanceof Error ? error.message : String(error) }); });
      await this.#tell(source, { type: 'imported', files: [{ path, import: 'imported', items: items.length }] });
    } catch (error) {
      const fresh = await table.get({ source: sourceId, path }) ?? row;
      await table.put({ ...fresh, import: signal.aborted ? 'uploaded' : 'failed', failure: error instanceof Error ? error.message.slice(0, 1000) : String(error) });
      if (sync !== undefined && !signal.aborted) await this.#count(sync.id, { failed: 1 });
      if (!signal.aborted) await this.#tell(source, { type: 'imported', files: [{ path, import: 'failed', items: 0 }] });
    } finally {
      if (sync !== undefined) await this.#maybeFinish(sourceId, sync.id);
    }
  }

  /** A sync is done once it is listed, nothing waits for a decision, and nothing waits to be uploaded or imported. */
  async #maybeFinish(sourceId: ContextSourceId, syncId: SourceSyncId): Promise<void> {
    const sync = await this.#deps.store.table('sourceSyncs').get(syncId);
    if (sync?.status !== 'running' || !sync.listed) return;
    const source = await this.#deps.store.table('contextSources').get(sourceId);
    if (source === undefined || source.paused !== undefined) return;
    const table = this.#deps.store.table('sourceFiles');
    const waiting = await table.count({ source: sourceId, decision: 'pending' });
    const choice = waiting > 0 ? await this.#deps.picker.choose(source) : undefined;
    // undecided files that no picker can decide now (none set) don't hold the sync open
    if (waiting > 0 && choice !== undefined && !('problem' in choice)) return;
    for (const state of ['wanted', 'uploaded', 'importing'] as const) {
      const open = (await allRows(table, { where: { source: sourceId, import: state } })).filter((row) => row.goneAt === undefined && row.decision === 'included');
      if (open.length > 0) {
        if (source.state !== 'importing') await this.#deps.store.table('contextSources').put({ ...source, state: 'importing' });
        await this.#progress(sourceId);
        return;
      }
    }
    const now = this.#deps.clock();
    const done = await this.#deps.store.table('sourceSyncs').put({ ...sync, status: 'done', finishedAt: now });
    await this.#closeReceipt(done, 'done');
    const { syncing: _syncing, ...rest } = source;
    const next = nextSyncAt(source, now);
    await this.#deps.store.table('contextSources').put({ ...rest, state: 'idle', lastSync: now, ...(next === undefined ? {} : { nextSync: next }), updatedAt: now, ...(choice !== undefined && 'problem' in choice && source.decide.by !== 'none' ? { error: choice.problem } : {}) });
    const c = done.counts;
    const cost = done.cost.decide + done.cost.llm + done.cost.convert;
    await this.#audit(source, done.by, 'sync-finished', `Sync ${String(done.number)} done: ${String(c.listed)} listed, ${String(c.ruledOut)} ruled out, ${String(c.decided)} decided (${String(c.included)} in, ${String(c.excluded)} out), ${String(c.imported)} imported, ${String(c.removed)} removed, ${String(c.held)} held; ${formatCost(cost)} in ${String(done.cost.calls)} calls.`);
    await this.#progress(sourceId);
  }

  async #fail(sync: SourceSyncRecord, error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    this.#deps.log.warn('sources.sync.failed', { source: sync.source, sync: sync.id, error: message });
    const failed = await this.#deps.store.table('sourceSyncs').put({ ...sync, status: 'failed', finishedAt: this.#deps.clock(), error: message.slice(0, 2000) });
    await this.#closeReceipt(failed, 'failed');
    const source = await this.#deps.store.table('contextSources').get(sync.source);
    if (source === undefined) return;
    const { syncing: _syncing, ...rest } = source;
    const stored = await this.#deps.store.table('contextSources').put({ ...rest, state: source.paused === undefined ? 'error' : 'paused', error: message.slice(0, 2000), updatedAt: this.#deps.clock() });
    // the person must sign in again: the source pauses (why `connection`) and its owner is asked to reconnect
    if (isConnectionNeeded(error) && stored.paused === undefined) await this.#needsConnection(stored, message);
    await this.#progress(sync.source);
  }

  /** A source whose sign-in ran out or was refused: paused with why `connection`, and its owner told. */
  async #needsConnection(source: ContextSourceRecord, message: string): Promise<void> {
    await this.#pauseOne(source, { why: 'connection', by: this.#deps.hubActor, at: this.#deps.clock(), note: message.slice(0, 500) });
    await this.#deps.notify?.({
      user: source.owner, reason: 'input-needed', tone: 'info', title: `"${source.name}" needs you to sign in again`,
      body: `${message} Connect it again on the Sources tab, then resume it.`, link: { source: source.id }, key: `source-connection:${source.id}`,
    }).catch((error: unknown) => { this.#deps.log.warn('sources.connection.notify-failed', { source: source.id, error: error instanceof Error ? error.message : String(error) }); });
  }

  /** Remove a file's context and content absolutely, keep the one-line note, and record the file without them. */
  async #removeFile(source: ContextSourceRecord, row: SourceFileRecord, by: ActorId, why: string, action: 'removed-file' | 'gone' = 'removed-file'): Promise<number> {
    const had = row.items.length > 0 || row.resource !== undefined || row.versions.length > 0;
    if (had) await this.#deps.removal.remove({ ...(await this.#madeFrom([row])), by, why: `${row.path}: ${why}` });
    const { content: _content, importedIn: _in, importedAt: _at, resource: _resource, import: _import, personal: _personal, failure: _failure, ...rest } = row;
    await this.#deps.store.table('sourceFiles').put({ ...rest, items: [], versions: [] });
    if (had) {
      const whom = by === this.#deps.hubActor ? (row.decidedBy ?? 'the hub') : `user:${by}`;
      await this.#audit(source, by, action, `${row.path}: removed (${String(row.items.length)} context items and its content), by ${whom}: ${why}`, row.path);
    }
    return had ? 1 : 0;
  }

  /**
   * What removing files takes away: their items (the ledger's, and any other item made from their resource), their
   * resources, and the bytes of their earlier versions (those no other source file still keeps).
   */
  async #madeFrom(files: readonly SourceFileRecord[]): Promise<{ items: QualifiedName[]; resources: ResourceUri[]; contents: string[]; files: Array<{ source: string; path: string }> }> {
    const items = new Set<QualifiedName>();
    const resources: ResourceUri[] = [];
    const contents = new Set<string>();
    for (const row of files) {
      for (const item of row.items) items.add(item);
      if (row.resource !== undefined) {
        resources.push(row.resource);
        for (const record of await itemsFrom(this.#deps.store, row.resource)) items.add(record.name);
      }
      for (const version of row.versions) contents.add(version.content.hash);
    }
    // these files' own content and versions go with them, so they keep no bytes; any other file's still do
    return { items: [...items], resources, contents: [...contents], files: files.map((row) => ({ source: row.source, path: row.path })) };
  }

  /** The rules changed: what they drop now is ruled out (and removed when it was imported); what they let through now waits for a decision. */
  async #reapplyRules(source: ContextSourceRecord, by: ActorId): Promise<SourceRulesEffect> {
    const table = this.#deps.store.table('sourceFiles');
    const now = this.#deps.clock();
    let ruledOut = 0;
    let back = 0;
    let removed = 0;
    for (const row of await allRows(table, { where: { source: source.id } })) {
      if (byPerson(row.decidedBy)) continue;
      const rule = ruledOutBy(row, source.rules);
      if (rule !== undefined && row.decision !== 'ruled-out') {
        const out: SourceFileRecord = { ...row, decision: 'ruled-out', decidedBy: 'rules', decidedAt: now, decidedIn: source.version, reason: rule };
        if (row.items.length > 0 || row.resource !== undefined) removed += await this.#removeFile(source, out, by, `the rules changed: ${rule}`);
        else await table.put(out);
        ruledOut += 1;
      } else if (rule === undefined && row.decision === 'ruled-out') {
        const { decidedBy: _by, decidedAt: _at, decidedIn: _in, ...rest } = row;
        await table.put({ ...rest, decision: 'pending', reason: 'The rules let it through now.' });
        back += 1;
      }
    }
    // what waits for a decision now is asked at the next sync (or re-evaluate); nothing is asked on its own
    return { ruledOut, back, removed };
  }

  /** A preview of what listing these files would do: nothing kept. */
  async #preview(source: ContextSourceRecord, files: readonly ListedFile[], options: { readonly gone: boolean; readonly sample: boolean }): Promise<SourcePreview> {
    const table = this.#deps.store.table('sourceFiles');
    const preview = this.#emptyPreview(source);
    const counts: SourceCounts = { ...preview.counts };
    const samples = preview.samples;
    const toDecide: SourceFileRecord[] = [];
    const listed = new Set<string>();
    const now = this.#deps.clock();
    for (const file of files) {
      const path = normalSourcePath(file.path);
      if (path === undefined) continue;
      listed.add(path);
      counts.listed += 1;
      const existing = await table.get({ source: source.id, path });
      const rule = ruledOutBy({ path, dir: file.dir === true, size: file.size }, source.rules);
      if (existing !== undefined && existing.decision !== 'pending' && existing.decision !== 'ruled-out') {
        if (existing.decision === 'included') { counts.included += 1; if (samples.included.length < SAMPLES) samples.included.push(path); }
        else { counts.excluded += 1; if (samples.excluded.length < SAMPLES) samples.excluded.push(path); }
        continue;
      }
      if (rule !== undefined) { counts.ruledOut += 1; if (samples.ruledOut.length < SAMPLES) samples.ruledOut.push({ path, reason: rule }); continue; }
      if (file.dir === true) continue;
      if (source.decide.by === 'none') { counts.included += 1; if (samples.included.length < SAMPLES) samples.included.push(path); continue; }
      toDecide.push({ source: source.id, path, dir: false, size: file.size, ...(file.modified === undefined ? {} : { modified: file.modified }), found: 0, seen: 0, seenAt: now, decision: 'pending', items: [], versions: [] });
      if (samples.toDecide.length < SAMPLES) samples.toDecide.push(path);
    }
    if (options.gone) {
      for await (const row of rows(table, { where: { source: source.id } })) {
        if (listed.has(row.path) || row.goneAt !== undefined) continue;
        counts.gone += 1;
        if (samples.gone.length < SAMPLES) samples.gone.push(row.path);
      }
    }
    const choice = source.decide.by === 'none' ? undefined : await this.#deps.picker.choose(source);
    const problem = choice !== undefined && 'problem' in choice ? choice.problem : undefined;
    const batch = choice === undefined || 'problem' in choice ? preview.batch : choice.batch;
    const perCall = choice === undefined || 'problem' in choice ? undefined : await this.#costPerCall(source, choice);
    const calls = toDecide.length === 0 ? 0 : Math.ceil(toDecide.length / batch);
    let sampled: SourcePreview['sampled'];
    if (options.sample && choice !== undefined && !('problem' in choice) && toDecide.length > 0) {
      const batchRows = toDecide.slice(0, batch);
      const names = [...listed];
      const picked = await this.#deps.picker.ask(source, choice, batchRows, (folder) => names.filter((name) => folderOf(name) === folder), AbortSignal.timeout(5 * 60_000));
      sampled = batchRows.flatMap((row) => {
        const answer = picked.answers.get(row.path);
        return answer === undefined ? [] : [{ path: row.path, include: answer.include, ...(answer.reason === undefined ? {} : { reason: answer.reason }), ...(answer.probability === undefined ? {} : { probability: answer.probability }) }];
      });
    }
    return {
      counts, samples, toDecide: toDecide.length, calls, batch, ...(perCall === undefined ? {} : { costPerCall: perCall, estimate: perCall * calls }),
      ...(sampled === undefined ? {} : { sampled }), ...(problem === undefined ? {} : { problem }),
    };
  }

  #emptyPreview(source: ContextSourceRecord): SourcePreview {
    const batch = source.decide.by === 'llm' ? source.decide.llmBatch : SOURCE_LLM_BATCH;
    return { counts: NO_COUNTS, samples: { ruledOut: [], toDecide: [], included: [], excluded: [], gone: [] }, toDecide: 0, calls: 0, batch };
  }

  /** What one decision call costs this source, about: its own calls so far, else the model's price for a call's words. */
  async #costPerCall(source: ContextSourceRecord, choice: Exclude<PickerChoice, { problem: string }>): Promise<Usd | undefined> {
    // its syncs' calls and what they spent, added up by the database
    const [total] = await this.#deps.store.table('sourceSyncs').totals({ where: { source: source.id }, sum: ['askSpent', 'calls'] });
    const calls = total?.sums['calls'] ?? 0;
    if (calls > 0) return (total?.sums['askSpent'] ?? 0) / calls;
    const models = await this.#deps.models?.().catch(() => []) ?? [];
    const model = models.find((one) => one.id === choice.model.model);
    if (model?.pricing === undefined) return undefined;
    // about 30 tokens a file in, 8 out, plus the instructions
    const tokensIn = choice.batch * 30 + 300 + Math.ceil(source.decide.logic.length / 4);
    const tokensOut = choice.batch * (choice.by === 'llm' ? 30 : 8);
    return (tokensIn * model.pricing.input + tokensOut * model.pricing.output) / 1_000_000;
  }

  /** The names in each folder, from the ledger. */
  #siblingsOf(all: readonly SourceFileRecord[]): (folder: string) => readonly string[] {
    const byFolder = new Map<string, string[]>();
    for (const row of all) {
      const folder = folderOf(row.path);
      const list = byFolder.get(folder) ?? [];
      if (list.length < 40) list.push(row.path);
      byFolder.set(folder, list);
    }
    return (folder) => byFolder.get(folder) ?? [];
  }

  /** Whether a source's owner, whose rights its imports run with, may still add to its group (and is still on the hub). */
  async #ownerMayAdd(source: ContextSourceRecord): Promise<boolean> {
    const owner = await this.#deps.store.table('actors').get(source.owner);
    if (owner === undefined || owner.disabled) return false;
    return this.#may(await this.#deps.owners().asker({ actor: source.owner }), source.group, 'add');
  }

  /** The owner lost access: the source pauses (once) with why, and tells its viewers. */
  async #ownerLost(source: ContextSourceRecord): Promise<void> {
    const fresh = await this.#deps.store.table('contextSources').get(source.id);
    if (fresh === undefined || fresh.paused !== undefined) return;
    await this.#pauseOne(fresh, {
      why: 'person', by: this.#deps.hubActor, at: this.#deps.clock(),
      note: 'Its owner can no longer add to this group, and its files are imported as them. Give them access again, or add the source again as someone who can.',
    });
  }

  async #pauseOne(source: ContextSourceRecord, paused: NonNullable<ContextSourceRecord['paused']>): Promise<void> {
    this.#deps.queue.cancel(source.id);
    await this.#deps.store.table('contextSources').put({ ...source, paused, state: 'paused', updatedAt: this.#deps.clock() });
    await this.#audit(source, paused.by, 'paused', `Paused${paused.why === 'budget' ? ' at its budget' : paused.why === 'person' ? '' : ` (${paused.why})`}${paused.note === undefined ? '' : `: ${paused.note}`}.`);
    await this.#progress(source.id);
  }

  async #resume(source: ContextSourceRecord, by: ActorId): Promise<void> {
    const { paused: _paused, ...rest } = source;
    const running = source.syncing === undefined ? undefined : await this.#deps.store.table('sourceSyncs').get(source.syncing);
    const state = running?.status === 'running' ? (running.listed ? 'deciding' : 'listing') : 'idle';
    const resumed = await this.#deps.store.table('contextSources').put({ ...rest, state, updatedAt: this.#deps.clock() });
    await this.#audit(resumed, by, 'resumed', 'Resumed.');
    await this.#progress(source.id);
    if (running?.status === 'running' && running.listed) this.#kickDeciding(source.id, running.id, 1);
    // what was uploaded before the pause is imported now, and what the pause stopped part-way (its import may still be
    // winding down: the queue runs it again once it has)
    for (const state of ['uploaded', 'importing'] as const) {
      for await (const row of rows(this.#deps.store.table('sourceFiles'), { where: { source: source.id, import: state } })) {
        const content = await this.#contentOf(row);
        if (content !== undefined) this.#enqueue(resumed, row, content, resumed.version, 1);
      }
    }
    const wanted = await allRows(this.#deps.store.table('sourceFiles'), { where: { source: source.id, import: 'wanted' } });
    if (wanted.length > 0) await this.#wantedNow(resumed, wanted.map((row) => row.path));
  }

  /** Files wanted outside a listing (a person included them, a resume): the browser uploads them, or the hub reads the last zip. */
  async #wantedNow(source: ContextSourceRecord, paths: readonly string[]): Promise<void> {
    const driver = this.#deps.kinds.get(source.kind);
    if (driver?.listing === 'client') {
      if (source.syncing !== undefined) await this.#tell(source, { type: 'wanted', sync: source.syncing, paths: paths.slice(0, LISTING_PAGE_MAX) });
      return;
    }
    // a zip: the last upload holds them
    const last = (await this.#deps.store.table('sourceSyncs').find({ where: { source: source.id }, order: [['number', 'desc']], limit: 20 })).items.find((sync) => sync.upload !== undefined);
    if (last?.upload === undefined) return;
    const session = await this.#open(source, last.upload);
    this.#sessions.set(last.id, session);
    try {
      await this.#importWanted(source, { ...last, number: source.version }, 1);
      await this.#deps.queue.idle(source.id);
    } finally {
      this.#sessions.delete(last.id);
      await session.close?.();
    }
  }

  /**
   * Bytes a person hands over (a file the browser uploaded, a zip): they must be stored and uploaded by this person, so
   * nobody imports content they only know the hash of; the size is the stored one, never the one sent.
   */
  async #handedOver(ref: ContentRef, who: Asking): Promise<ContentRef> {
    const { content } = this.#deps;
    const size = content.size === undefined ? ((await content.has(ref)) ? ref.size : undefined) : await content.size(ref.hash);
    const theirs = content.uploadedBy === undefined || (await content.uploadedBy(ref.hash, who.actor));
    // the same answer either way: whether someone else's bytes exist is not told
    if (size === undefined || !theirs) throw reject(404, 'CONTENT_NOT_FOUND', 'upload the file first');
    return { ...ref, size };
  }

  /** The content a ledger row was uploaded as. */
  async #contentOf(row: SourceFileRecord): Promise<ContentRef | undefined> {
    if (row.content !== undefined && row.content.hash === row.hash) return row.content;
    if (row.hash === undefined) return undefined;
    const ref: ContentRef = { hash: row.hash, size: row.size, mime: 'application/octet-stream' };
    return (await this.#deps.content.has(ref)) ? ref : undefined;
  }

  // ─── Bookkeeping ────────────────────────────────────────────────────────────

  /** A sync's receipt, closed with what the sync saw and did. */
  async #closeReceipt(sync: SourceSyncRecord, status: 'done' | 'failed'): Promise<void> {
    const id = ContextReceiptId.safeParse(sync.receipt).data;
    if (id === undefined) return;
    const was = await this.#deps.store.table('contextReceipts').get(id);
    if (was === undefined) return;
    const c = sync.counts;
    await this.#deps.store.table('contextReceipts').put({
      ...was, status, endedAt: sync.finishedAt ?? this.#deps.clock(), files: { seen: c.listed, decided: c.decided, imported: c.imported, removed: c.removed + c.gone },
    });
  }

  async #count(id: SourceSyncId, more: Partial<SourceCounts>): Promise<void> {
    if (Object.values(more).every((value) => value === 0)) return;
    const sync = await this.#deps.store.table('sourceSyncs').get(id);
    if (sync === undefined) return;
    await this.#deps.store.table('sourceSyncs').put({ ...sync, counts: added(sync.counts, more) });
  }

  async #cost(id: SourceSyncId, cost: { decide?: Usd; llm?: Usd; convert?: Usd }, calls: number): Promise<void> {
    const sync = await this.#deps.store.table('sourceSyncs').get(id);
    if (sync === undefined) return;
    const next = { decide: sync.cost.decide + (cost.decide ?? 0), llm: sync.cost.llm + (cost.llm ?? 0), convert: sync.cost.convert + (cost.convert ?? 0), calls: sync.cost.calls + calls };
    // what it spent today too, so a budget period starting while it runs counts what it spends after the start
    const spent = (cost.decide ?? 0) + (cost.llm ?? 0) + (cost.convert ?? 0);
    const day = spendDay(this.#deps.clock());
    const spentByDay = spent === 0 ? sync.spentByDay : { ...sync.spentByDay, [day]: (sync.spentByDay?.[day] ?? 0) + spent };
    // the totals a budget and a cost per call add up in the database, kept with the cost
    await this.#deps.store.table('sourceSyncs').put({ ...sync, cost: next, ...sourceCostColumns(next), ...(spentByDay === undefined ? {} : { spentByDay }) });
  }

  async #audit(source: Pick<ContextSourceRecord, 'id'>, by: ActorId, action: SourceAuditRecord['action'], note: string, path?: string): Promise<void> {
    const line: SourceAuditRecord = { id: mintId('sourceAudit', this.#deps.random), source: source.id, at: this.#deps.clock(), by, action, note: note.slice(0, 1000), ...(path === undefined ? {} : { path: path.slice(0, 2000) }) };
    await this.#deps.store.table('sourceAudit').put(line);
    this.#deps.bus.publish('source.audit', line);
  }

  /** The source's state and counts, to its viewers. */
  async #progress(id: ContextSourceId): Promise<void> {
    const source = await this.#deps.store.table('contextSources').get(id);
    if (source === undefined) return;
    const sync = source.syncing === undefined ? undefined : await this.#deps.store.table('sourceSyncs').get(source.syncing);
    const cost = sync === undefined ? 0 : sync.cost.decide + sync.cost.llm + sync.cost.convert;
    await this.#tell(source, { type: 'progress', state: source.state, ...(sync === undefined ? {} : { sync: sync.id }), counts: sync?.counts ?? NO_COUNTS, cost, ...(source.paused === undefined ? {} : { paused: source.paused }) });
  }

  async #tellDecided(source: ContextSourceRecord, decided: readonly SourceFileRecord[]): Promise<void> {
    for (let i = 0; i < decided.length; i += EVENT_PATHS) {
      const files = decided.slice(i, i + EVENT_PATHS).map((row) => ({ path: row.path, decision: row.decision, ...(row.decidedBy === undefined ? {} : { by: row.decidedBy }), ...(row.reason === undefined ? {} : { reason: row.reason.slice(0, 300) }) }));
      await this.#tell(source, { type: 'decided', files });
    }
  }

  /** Tell a source's change to the people who may see its group. */
  async #tell(source: Pick<ContextSourceRecord, 'id' | 'group'>, change: SourceChange): Promise<void> {
    const to = await this.#viewers(source.group);
    this.#deps.bus.publish('context.source', { source: source.id, group: source.group, change, to });
  }

  /** The people who may see a group (remembered for a little while). */
  #viewers(group: ContextGroupId): Promise<ActorId[]> {
    const now = this.#deps.clock();
    const known = this.#audience.get(group);
    if (known !== undefined && now - known.at < AUDIENCE_TTL) return known.people;
    const people = this.#readViewers(group);
    this.#audience.set(group, { at: now, people });
    return people;
  }

  async #readViewers(group: ContextGroupId): Promise<ActorId[]> {
    const { store, hubActor } = this.#deps;
    const rowsById = await this.#deps.owners().rows();
    const users = (await allRows(store.table('actors'), { where: { kind: 'user' } })).filter((actor) => actor.kind === 'user' && !actor.disabled);
    const out: ActorId[] = [];
    for (const user of users) {
      const admin = user.kind === 'user' && user.role === 'admin';
      if (admin) { out.push(user.id); continue; }
      const memberships = await allRows(store.table('memberships'), { where: { user: user.id } });
      const level = contextLevels(rowsById, { actor: user.id, admin: false, groups: new Set(memberships.map((m) => m.group)) }, hubActor)(group);
      if (levelReaches(level, 'view')) out.push(user.id);
    }
    return out;
  }

  /** Whether the person's level in a group reaches `level` (admins always). */
  #may(asker: OwnerAsker, group: ContextGroupId, level: 'view' | 'add' | 'manage'): boolean {
    return asker.admin || levelReaches(asker.level(group), level);
  }

  /** A source the person may act on at `level`, or 404 (403 when they may see it but not do that). */
  async #seen(id: ContextSourceId, asker: OwnerAsker, level: 'view' | 'add' | 'manage'): Promise<ContextSourceRecord> {
    const source = await this.#deps.store.table('contextSources').get(id);
    if (source === undefined || !this.#may(asker, source.group, 'view')) throw reject(404, 'NO_SOURCE', `there is no source ${id}`);
    if (!this.#may(asker, source.group, level)) throw reject(403, 'NOT_ALLOWED', level === 'manage' ? 'changing a source needs manage on its group' : 'syncing a source needs add on its group');
    return source;
  }

  async #source(id: ContextSourceId): Promise<ContextSourceRecord> {
    const source = await this.#deps.store.table('contextSources').get(id);
    if (source === undefined) throw reject(404, 'NO_SOURCE', `there is no source ${id}`);
    return source;
  }

  async #syncOf(id: SourceSyncId): Promise<SourceSyncRecord> {
    const sync = await this.#deps.store.table('sourceSyncs').get(id);
    if (sync === undefined) throw reject(404, 'NO_SYNC', `there is no sync ${id}`);
    return sync;
  }

  #rules(input: SourceRulesPatch | undefined): SourceRules {
    const rules = SourceRules.parse({ ...DEFAULT_SOURCE_RULES, ...input });
    return { ...rules, maxBytes: Math.min(rules.maxBytes, this.#deps.settings.maxBytes), maxFiles: Math.min(rules.maxFiles, this.#deps.settings.maxFiles) };
  }

  async #view(source: ContextSourceRecord, asker: OwnerAsker): Promise<ContextSourceView> {
    const table = this.#deps.store.table('sourceFiles');
    const [pending, included, excluded, ruledOut, held, failed, spent] = await Promise.all([
      table.count({ source: source.id, decision: 'pending' }), table.count({ source: source.id, decision: 'included' }), table.count({ source: source.id, decision: 'excluded' }),
      table.count({ source: source.id, decision: 'ruled-out' }), table.count({ source: source.id, import: 'held' }), table.count({ source: source.id, import: 'failed' }), this.#spent(source),
    ]);
    const sync = source.syncing === undefined
      ? (await this.#deps.store.table('sourceSyncs').find({ where: { source: source.id }, order: [['number', 'desc']], limit: 1 })).items[0]
      : await this.#deps.store.table('sourceSyncs').get(source.syncing);
    const group = asker.group(source.group) ?? defaultGroup(source.group, this.#deps.hubActor);
    return {
      source, groupName: group?.name ?? source.group, counts: { pending, included, excluded, 'ruled-out': ruledOut }, held, failed, spent,
      canManage: this.#may(asker, source.group, 'manage'), canSync: this.#may(asker, source.group, 'add'), ...(sync === undefined ? {} : { sync }),
    };
  }
}

/** Every folder above the listed files, so a listing that sent only files still has its folders. */
export function withFolders(files: readonly ListedFile[]): ListedFile[] {
  const seen = new Set(files.filter((file) => file.dir === true).map((file) => file.path));
  const out = [...files];
  for (const file of files) {
    for (const dir of parentDirs(file.path)) {
      if (seen.has(dir)) continue;
      seen.add(dir);
      out.push({ path: dir, dir: true, size: 0 });
    }
  }
  return out;
}

export type { QualifiedName };
