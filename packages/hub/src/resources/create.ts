/**
 * The resources module's factory: one shared `@aeye/resources` registry, model-made forms through the hub's model
 * roles, the forms service over the store and the content store, the hub's own resources, reading, message content
 * and context. As the hub starts it gives the indexer its reader (the hub's own resources, and every resource cut in
 * its primary form); forms and context changes reach browsers through the bus (`resource.forms`, `context.changed`).
 */
import { offeredModelChoice } from '../models/offered.ts';
import { PeopleRules } from '../access/people.ts';
import { ApiError } from '@ayepi/core';
import { ConnectionId, type QualifiedName, type ResolvedRole, type ResourceUri } from '@fnloom/core';
import { allRows } from '../store/rows.ts';
import { ContextOwnership } from '../context-owners/service.ts';
import { ContextSweeper } from '../context-owners/sweep.ts';
import { ContextFolders } from '../context-owners/folder.ts';
import { GroupDeletion } from '../context-owners/delete.ts';
import { ContextInsight } from '../context-insight/index.ts';
import { LedgerSpend } from '../execution/spend.ts';
import { roleModel } from '../models/roles.ts';
import { MetadataExtractor } from '../questions/metadata.ts';
import { HUB_SYSTEM } from '../catalog/availability.ts';
import type { IndexReader } from '../index/index.ts';
import { isPicture } from '../index/images.ts';
import type { ModuleFactory } from '../boot/index.ts';
import { createContextQuestions } from '../questions/index.ts';
import { StoreContextLibrary } from './context.ts';
import { chatInstanceReads } from './chat-instances.ts';
import { sourceInstanceChoices } from './source-instances.ts';
import { FormMessageContent } from './content.ts';
import { RegistryConverters } from './converters.ts';
import { LibraryFetcher, WEB, WebSystemFetcher } from './fetch.ts';
import { NO_CONTENT, StoreFormService } from './forms.ts';
import { DraftSweeper } from './drafts.ts';
import { HubResourceLibrary } from './library.ts';
import { FileUses } from './uses.ts';
import { HubImageQuestions } from './images.ts';
import { HubFormModels } from './models.ts';
import { LinkRawReader, linkSource } from './raw.ts';
import { FormReader } from './reader.ts';
import { badges, isHubUri } from './rules.ts';
import { InlineImportQueue } from '../sources/imports.ts';
import { SourceKinds } from '../sources/kinds.ts';
import { SystemSourceKinds } from '../sources/system-kinds.ts';
import { sourcesLinkPlugin, watchLiveSources } from '../sources/system-link.ts';
import { SourcePicker } from '../sources/pick.ts';
import { AbsoluteRemoval } from '../sources/removal.ts';
import { ContextSources } from '../sources/service.ts';

/** Builds the resources module. */
export const resourcesModule: ModuleFactory<'resources'> = ({ hub, hubActor }) => {
  const settings = hub.settings.resourcesEnv;
  const { store, log, clock, bus } = hub;
  const content = hub.api.content;
  const converters = new RegistryConverters({ maxRows: settings.FNLOOM_TABLE_ROWS });
  const models = new HubFormModels({ roles: () => hub.models.roles, llm: () => hub.execution.llm, gateway: () => hub.models.gateway });
  const raw = new LinkRawReader({
    source: (uri) => linkSource(hub.link.resources, hub.link.connections, uri), stat: (uri) => hub.link.resources.stat(uri), content, maxChunk: hub.settings.linkEnv.FNLOOM_MAX_CHUNK,
  });
  const forms = new StoreFormService({
    store, content, raw, converters, models, log, clock, settings, tasks: () => hub.workers.tasks,
    onForms: (record) => {
      const open = !isHubUri(record.uri) || record.share?.visibility === 'public';
      const people = open ? undefined : [...(record.owner === undefined ? [] : [record.owner]), ...(record.share?.visibility === 'shared' ? record.share.with : [])];
      bus.publish('resource.forms', { uri: record.uri, forms: badges(record), ...(people === undefined ? {} : { people }) });
    },
    // a chat's agent never reads what an instance it turned off serves
    inChat: chatInstanceReads({ store: () => store, roots: () => hub.link.resources.roots() }),
  });
  const reader = new FormReader({
    store, content, forms, readChars: settings.FNLOOM_READ_CHARS,
    sectionShape: { minChars: hub.settings.indexEnv.FNLOOM_SECTION_MIN_CHARS, maxChars: hub.settings.indexEnv.FNLOOM_SECTION_MAX_CHARS },
  });
  const fetcher = new WebSystemFetcher({
    webConnected: () => hub.link.connections.connection(WEB) !== undefined, runs: () => hub.execution.runs, content, hubActor,
    fallback: new LibraryFetcher({ converters, settings }),
  });
  const uses = new FileUses(store, clock);
  const library = new HubResourceLibrary({
    access: (actor) => hub.access.scope(actor), uses, store, content, forms: () => forms, fetcher, converters, indexer: () => hub.index.indexer, bus, log, clock, settings, hubActor,
  });
  // draft pictures a model showed while it worked: removed in the background once their run has ended
  const drafts = new DraftSweeper({ store, library: () => library, log, clock, hubActor, hours: settings.FNLOOM_DRAFT_HOURS });
  const onContext = (name: QualifiedName): void => { bus.publish('context.changed', { name }); };
  // context owners and groups: where items live, who may see and change them, proposals and history
  const owners = new ContextOwnership({
    people: new PeopleRules({ store: hub.store, capabilities: hub.capabilities }),
    store, clock, log, hubActor, graph: () => hub.contextor.graph, indexer: () => hub.index.indexer, onContext,
    onDecided: (decided) => { bus.publish('context.decision', decided); },
    onGroupChanged: ({ by, group, action }) => { bus.publish('permission.changed', { by, change: { kind: 'context-group', group, action } }); },
    notify: (input) => hub.chat.notifications.notify(input), proposalDays: settings.FNLOOM_CONTEXT_PROPOSAL_DAYS, contextMinChars: settings.FNLOOM_CONTEXT_MIN_CHARS,
    used: async (name, item, by) => { await uses.context(name, item, by); },
    moveLinks: async (keep, drop, by) => { await questions.review.moveLinks(keep, drop, by); },
  });
  const context = new StoreContextLibrary({
    store, forms: () => forms, reader: () => reader, graph: () => hub.contextor.graph, indexer: () => hub.index.indexer, log, clock, settings, hubActor,
    onContext, dynamic: () => hub.contextor.dynamic, owners: () => owners,
  });
  // context as questions: metadata, splits, duplicates and statuses
  const questions = createContextQuestions({
    store, bus, log, clock, hubActor, graph: () => hub.contextor.graph, indexer: () => hub.index.indexer, search: () => hub.index.search,
    decider: () => hub.models.decider, llm: () => hub.execution.llm, metadataModel: () => hub.models.roles.resolve('metadata'),
    planModel: () => hub.models.roles.resolve('plan'),
    // a model a plan asks for by name: a category, or one the hub offers that zero data retention allows
    pickPlanModel: async (name) => {
      const found = await offeredModelChoice({ store, models: () => hub.execution.llm.models() }, name, 'the Plan role\'s');
      if ('problem' in found) return found;
      const resolved = await hub.models.roles.resolveModel('plan', { model: found.choice });
      return 'model' in resolved ? resolved : { problem: resolved.problem };
    },
    embedderReady: () => hub.index.embedders.active() !== undefined, runs: () => hub.execution.runs,
    // the plan agent's check model, when an admin pinned one; saving its settings declares the agent again
    resolveModel: async (model) => {
      const resolved = await hub.models.roles.resolveModel('plan', { model });
      return 'model' in resolved ? resolved : undefined;
    },
    catalog: () => hub.catalog,
    settings: {
      batch: settings.FNLOOM_CONTEXT_METADATA_BATCH, interval: settings.FNLOOM_CONTEXT_METADATA_INTERVAL,
      maxSplit: settings.FNLOOM_CONTEXT_SPLIT_MAX, nearest: settings.FNLOOM_CONTEXT_DUPLICATE_NEAREST, minChars: settings.FNLOOM_CONTEXT_MIN_CHARS,
    },
    owners: () => owners,
  });
  // the sweep: its checks by the sweep checks role (else Decisions), its texts by the sweep writing role (else metadata)
  const writeModel = (): Promise<ResolvedRole | undefined> => hub.models.roles.resolve('sweep_write');
  const splitter = new MetadataExtractor({ llm: () => hub.execution.llm, model: writeModel, clock });
  const sweep = new ContextSweeper({
    store, clock, log, owners: () => owners, search: () => hub.index.search, decider: () => hub.models.decider, llm: () => hub.execution.llm, writeModel, splitter: () => splitter,
    checkChoice: async () => {
      const view = await hub.models.roles.get('sweep_check');
      return view.from === 'setting' && view.choice !== undefined ? roleModel(view.choice) : undefined;
    },
    settings: { nearest: settings.FNLOOM_CONTEXT_SWEEP_NEAREST, max: settings.FNLOOM_CONTEXT_SWEEP_MAX, minChars: settings.FNLOOM_CONTEXT_MIN_CHARS },
  });
  // context source kinds: built in, extensions' (added at start), and those systems offer (manifest `sources`)
  const sourceKinds = new SourceKinds((capability) => hub.capabilities.has(capability));
  const systemKinds = new SystemSourceKinds({
    systems: async () => {
      const records = (await allRows(store.table('systems'))).filter((record) => record.status !== 'removed');
      return Promise.all(records.map(async (record) => ({ name: record.name, manifest: await hub.catalog.manifest(record.name) })));
    },
    link: (system, instance) => hub.link.connections.connection(system, instance),
    // a per-instance kind (fs) offers the system's instances that aren't removed or turned off by an admin, connected or not
    instances: async (system) => sourceInstanceChoices(
      await allRows(store.table('instances'), { where: { system } }),
      (instance) => hub.link.connections.connection(system, instance) !== undefined,
    ),
    rootUri: (system, instance, root) => hub.link.resources.roots().find((one) => one.system === system && one.instance === instance && one.root.name === root)?.root.uri,
    access: (actor) => hub.access.scope(actor),
    token: (connection, owner) => hub.connections.providerToken(ConnectionId.parse(connection), owner),
    has: (capability) => hub.capabilities.has(capability),
    log,
  });
  sourceKinds.useSystems(systemKinds);
  // absolute removal: what a source does to the files it drops, and removing a group with everything in it
  const removal = new AbsoluteRemoval({ store, graph: () => hub.contextor.graph, indexer: () => hub.index.indexer, content, clock, log, onContext });
  // context sources: their file picker by the Source file picker role (else Decisions), an LLM by the metadata role's model
  const sources = new ContextSources({
    store, clock, log, bus, hubActor, owners: () => owners, library: () => library, forms: () => forms, context: () => context, content,
    picker: new SourcePicker({
      decider: () => hub.models.decider, llm: () => hub.execution.llm, llmModel: () => hub.models.roles.resolve('metadata'),
      pickChoice: async () => {
        const view = await hub.models.roles.get('source_pick');
        return view.from === 'setting' && view.choice !== undefined ? roleModel(view.choice) : undefined;
      },
    }),
    removal,
    queue: new InlineImportQueue(log, settings.FNLOOM_SOURCE_IMPORTS),
    kinds: sourceKinds,
    models: () => hub.execution.llm.models(),
    notify: (input) => hub.chat.notifications.notify(input), ledger: { record: (entry, shares) => hub.execution.ledger.record(entry, shares) },
    settings: { maxFiles: settings.FNLOOM_SOURCE_MAX_FILES, maxBytes: settings.FNLOOM_SOURCE_MAX_BYTES, zipMaxBytes: settings.FNLOOM_SOURCE_ZIP_MAX_BYTES },
  });

  // the Context page's views: traces and the tester, usage counts, costs, activity, feedback, health, tests, contributors
  const ledgerSpend = new LedgerSpend(store);
  const insight = new ContextInsight({
    store, clock, log, bus, catalog: () => hub.catalog, decider: () => hub.models.decider, search: () => hub.fns.search, access: (actor) => hub.access.scope(actor),
    owners: () => owners, llm: () => hub.execution.llm, explainModel: () => hub.models.roles.resolve('metadata'), days: settings.FNLOOM_CONTEXT_TRACE_DAYS, spend: () => ledgerSpend,
    has: (capability) => hub.capabilities.has(capability),
  });

  const indexReader: IndexReader = {
    route: (uri: ResourceUri) => {
      if (isHubUri(uri)) { return { system: HUB_SYSTEM, index: 'all' }; }
      const route = hub.link.resources.route(uri);
      return route === undefined ? undefined : { system: route.system, index: route.root.index };
    },
    primary: async (uri, signal) => {
      try {
        return await forms.primary(uri, { actor: hubActor }, { make: settings.FNLOOM_DESCRIBE_ON_INDEX, ...(signal === undefined ? {} : { signal }) });
      } catch (error) {
        // a system that sends no content for a resource (a file over its text cap) is still indexed, by name, as before
        if (error instanceof ApiError && error.code === NO_CONTENT && !isHubUri(uri)) { return hub.link.resources.text(uri, signal); }
        throw error;
      }
    },
    sectioned: async (diff) => { await context.sectionsChanged(diff.uri, diff.changed, diff.removed); },
    // a picture's raw bytes for the image space, from its snapshot in the content store
    picture: async (uri) => {
      const snapshot = await forms.snapshot(uri, { actor: hubActor });
      if (!isPicture(snapshot.stat)) { return undefined; }
      return { bytes: await content.read(snapshot.raw, 0, snapshot.raw.size), mime: snapshot.raw.mime };
    },
  };
  let stop: (() => void) | undefined;
  let stopUses: (() => void) | undefined;
  let stopQuestions: (() => void) | undefined;
  let stopSweep: (() => void) | undefined;
  let stopDrafts: (() => void) | undefined;
  let pruneTraces: ReturnType<typeof setInterval> | undefined;
  let stopSourceSystems: (() => void) | undefined;
  return {
    services: {
      library, uses, forms, reader, context, questions, owners, sweep, groupDeletion: new GroupDeletion({ store, log, owners: () => owners, sources: () => sources, removal: () => removal }), folders: new ContextFolders({ store, owners: () => owners, clock }), insight, sources,
      // a model that can't see reads an image as a block it can ask about while the describe role has a model
      content: new FormMessageContent({ forms, reader, content, log, answersImages: async () => (await models.model('description')) !== undefined, tasks: () => hub.workers.tasks }),
      images: new HubImageQuestions({ forms, content, models, tasks: () => hub.workers.tasks }),
    },
    linkPlugins: [sourcesLinkPlugin({ kinds: systemKinds, store })],
    hooks: {
      work: {
        up: () => {
          // a finished message's files are used by its chat
          stopUses = bus.subscribe('message', ({ message }) => {
            if (message.status !== 'done') { return; }
            uses.message(message).catch((error: unknown) => { log.warn('resources.uses.message-failed', { message: message.id, error: String(error) }); });
          });
          stop = hub.index.indexer.readWith(indexReader); stopQuestions = questions.worker.start(); stopSweep = sweep.start(); stopDrafts = drafts.start();
          // saved context traces past their keeping, removed every few hours
          pruneTraces = setInterval(() => { void insight.tracer.prune().catch((error: unknown) => { log.warn('context.traces.prune-failed', { error: String(error) }); }); }, 6 * 3_600_000);
          pruneTraces.unref();
          // the kinds systems offer follow the catalog; live sources of those kinds are watched through their system
          stopSourceSystems = watchLiveSources({ kinds: systemKinds, sourceKinds, sources, store, bus, log });
          return Promise.resolve();
        },
        pre: () => { stop?.(); stopUses?.(); stopQuestions?.(); stopSweep?.(); stopDrafts?.(); stopSourceSystems?.(); clearInterval(pruneTraces); return Promise.resolve(); },
      },
    },
  };
};
