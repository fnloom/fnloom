/**
 * The resources module's wiring (`resourcesModule`): built over the api rig's real base services and fakes of the
 * other modules, what it hands the indexer as its reader (routes, primary text, pictures, cut sections), how it reads
 * a system's resources over the link, what reaches the bus (forms badges, context changes, decisions, group changes),
 * which model roles its services ask, and the work it starts and stops.
 */
import { memoryPubSub, memoryQueue, memoryStore } from '@ayepi/work';
import {
  ActorId, ContextProposalId, ContextTraceArgs, ContributorsQuery, SourceKindDecls, InstanceName, LlmInteractionId, ModelCallId, personGroupId, QualifiedName, ResourceUri, RunId, SectionKey, SessionId, draftResourceName, SystemName, TurnId, type ResolvedRole, type ResourceStat,
} from '@fnloom/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fake, rig, severalPeople, testManifest, type Fakes, type Rig } from '../api/testing/rig.ts';
import type { HubServices, ModuleBuild, ModuleContext } from '../boot/index.ts';
import type { ContextGraph } from '../contextor/index.ts';
import type { IndexReader } from '../index/index.ts';
import { memoryLog } from '../testing.ts';
import { workersEnv } from '../workers/env.ts';
import { HubTasks } from '../workers/hub-tasks.ts';
import { hubUri } from './rules.ts';
import { resourcesModule } from './create.ts';
import { systemRow } from '../catalog/fixtures.ts';
import { bytes, madePdf, memoryContent, MemoryGraph, statOf } from './testing.ts';

const HUB_ACTOR = ActorId.parse('act_hub');
const ALICE = ActorId.parse('act_alice');
const FS = SystemName.parse('fs');
const who = { actor: ALICE };
const admin = { actor: ALICE, admin: true };

/** A PNG's signature and IHDR chunk: 640 by 480. */
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 2, 0x80, 0, 0, 1, 0xe0]);

/** What a connected `fs` instance answers to `read` for a URI: its stat, and its bytes or text inline (base64 for bytes). */
interface Served {
  readonly stat: ResourceStat;
  readonly text?: string;
  readonly bytes?: Uint8Array;
}

/** A notification the chat module keeps. */
type Notification = Awaited<ReturnType<HubServices['chat']['notifications']['notify']>>;

interface Built {
  readonly r: Rig;
  readonly build: ModuleBuild<HubServices['resources']>;
  /** The readers the indexer was given, and how many times one was dropped. */
  readonly readers: IndexReader[];
  readonly dropped: { count: number };
  /** The model roles asked for (`get:` for the role views read), in order. */
  readonly roles: string[];
  /** What the connected `fs` instance serves, and the link calls it was sent. */
  readonly served: Map<string, Served>;
  readonly calls: string[];
  /** The link text asked for (a resource with no content, indexed by name). */
  readonly texts: string[];
}

/** A memory graph as the contextor's graph (its methods bound: the rig's fakes answer through a proxy). */
function graphFake(graph: MemoryGraph): Partial<ContextGraph> {
  return {
    links: (from) => graph.links(from), backlinks: (to) => graph.backlinks(to), derive: (record) => graph.derive(record),
    replaceResourceLinks: (from, links) => graph.replaceResourceLinks(from, links), author: (input) => graph.author(input), remove: (key) => graph.remove(key),
  };
}

/** Worker tasks run here (no pool), as the resources rig makes them. */
function localTasks(): HubTasks {
  const content = memoryContent();
  return new HubTasks({
    ports: { queue: memoryQueue(), store: memoryStore(), pubsub: memoryPubSub() },
    content: { put: (data, mime) => content.put(data, mime), bytes: () => Promise.reject(new Error('no content by hash in tests')) },
    settings: { ...workersEnv.parse(), poll: 50 }, enabled: () => true, log: memoryLog().log, boot: 'test',
  });
}

/**
 * The module over a rig whose indexer keeps its reader, whose model roles answer from `chosen`, and whose link routes
 * `fs://` URIs to one connected `fs` instance serving `served` (a URI it doesn't serve, or `connected: false`, has none).
 */
async function built(options: { chosen?: Record<string, ResolvedRole>; fakes?: Fakes; connected?: boolean; several?: boolean } = {}): Promise<Built> {
  const readers: IndexReader[] = [];
  const dropped = { count: 0 };
  const roles: string[] = [];
  const served = new Map<string, Served>();
  const calls: string[] = [];
  const texts: string[] = [];
  const peer = {
    call: (name: string, ask: { uri?: string; ref?: { hash: string }; offset?: number; length?: number }) => {
      calls.push(`${name} ${ask.uri ?? ask.ref?.hash ?? ''}`);
      if (name === 'read') {
        const found = served.get(ask.uri ?? '');
        if (found === undefined) { return Promise.reject(new Error(`nothing at ${ask.uri}`)); }
        // bytes go by ref, fetched in chunks over `content`
        const ref = found.bytes === undefined ? undefined : { hash: `h-${found.stat.uri}`, size: found.bytes.length, mime: found.stat.mime ?? 'application/octet-stream' };
        return Promise.resolve({ stat: found.stat, links: [], ...(ref === undefined ? {} : { bytes: ref }), ...(found.text === undefined ? {} : { text: { inline: found.text } }) });
      }
      const found = [...served.values()].find((one) => `h-${one.stat.uri}` === ask.ref?.hash);
      const chunk = found?.bytes?.subarray(ask.offset ?? 0, (ask.offset ?? 0) + (ask.length ?? 0)) ?? new Uint8Array();
      return Promise.resolve({ chunk: Buffer.from(chunk).toString('base64') });
    },
  };
  const tasks = localTasks();
  const fakes: Fakes = {
    ...options.fakes,
    index: {
      indexer: { readWith: (reader) => { readers.push(reader); return () => { dropped.count += 1; }; }, upsert: () => Promise.resolve(), remove: () => Promise.resolve() },
      ...options.fakes?.index,
    },
    models: {
      roles: {
        resolve: (role) => { roles.push(role); return Promise.resolve(options.chosen?.[role]); },
        // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a role view with no setting: only `from` is read
        get: (role) => { roles.push(`get:${role}`); return Promise.resolve({ role, from: 'default' } as never); },
      },
      ...options.fakes?.models,
    },
    link: {
      resources: {
        // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- only system, instance and the root's index are read
        route: (uri) => (uri.startsWith('fs://') ? { system: FS, instance: 'main', root: { index: 'all' } } as never : undefined),
        // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- only the system, instance and root's uri are read
        roots: () => [{ system: FS, instance: 'main', root: { uri: 'fs://', index: 'all' } } as never],
        stat: (uri) => Promise.resolve(served.get(uri)?.stat),
        // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the indexer only passes the text on
        text: (uri) => { texts.push(uri); return Promise.resolve({ text: `name of ${uri}`, form: 'name' } as never); },
      },
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a connection's system and peer are all a raw read uses
      connections: { connection: (system) => (system === FS && options.connected !== false ? { system: FS, peer } as never : undefined) },
      ...options.fakes?.link,
    },
    contextor: { graph: graphFake(new MemoryGraph()), ...options.fakes?.contextor },
    workers: { tasks, ...options.fakes?.workers },
  };
  const r = await rig(fakes, undefined, options.several === true ? { capabilities: severalPeople() } : {});
  const context: ModuleContext = { hub: r.hub, hubActor: HUB_ACTOR, peers: fake('peers'), systemTokens: fake('systemTokens') };
  const build = resourcesModule(context);
  return { r, build, readers, dropped, roles, served, calls, texts };
}

/** Import bytes as a hub resource through the module's library. */
async function imported(b: Built, name: string, data: Uint8Array, mime: string, path = 'uploads'): Promise<ResourceUri> {
  const ref = await b.r.hub.api.content.put(data, mime);
  const record = await b.build.services.library.import({ content: ref, name, path }, who);
  return record.uri;
}

/** The module's reader, with work started. */
async function readerOf(b: Built): Promise<IndexReader> {
  await b.build.hooks?.work?.up?.();
  const reader = b.readers[0];
  if (reader === undefined) { throw new Error('the indexer was given no reader'); }
  return reader;
}

/** A bus event's payloads, kept as they are published. */
function heard<E extends 'resource.forms' | 'context.changed' | 'permission.changed' | 'context.decision'>(r: Rig, event: E): unknown[] {
  const seen: unknown[] = [];
  r.bus.subscribe(event, (data) => { seen.push(data); });
  return seen;
}

/** Let the bus's microtask listeners run. */
const tick = (): Promise<void> => new Promise((done) => { setTimeout(done, 0); });

describe('resourcesModule: the indexer’s reader', () => {
  it('gives the indexer its reader as work starts, and drops it (and stops its work) as work stops', async () => {
    const b = await built();
    expect(b.build.linkPlugins).toHaveLength(1);
    expect(b.readers).toEqual([]);
    await b.build.hooks?.work?.up?.();
    expect(b.readers).toHaveLength(1);
    await b.build.hooks?.work?.pre?.();
    expect(b.dropped.count).toBe(1);
  });

  it('routes hub resources to the hub’s own index, a system’s by its route, and nothing for what no system serves', async () => {
    const b = await built();
    const reader = await readerOf(b);
    expect(reader.route(hubUri('uploads', 'a.txt'))).toEqual({ system: 'hub', index: 'all' });
    expect(reader.route(ResourceUri.parse('fs://docs/a.txt'))).toEqual({ system: FS, index: 'all' });
    expect(reader.route(ResourceUri.parse('web://nowhere/a'))).toBeUndefined();
    await b.build.hooks?.work?.pre?.();
  });

  it('reads a hub resource’s primary text, and publishes its forms’ badges as they are made', async () => {
    const b = await built();
    const forms = heard(b.r, 'resource.forms');
    const reader = await readerOf(b);
    const uri = await imported(b, 'notes.html', bytes('<main><h1>Notes</h1><p>Buy milk.</p></main>'), 'text/html');
    const primary = await reader.primary(uri);
    expect(primary).toMatchObject({ form: 'markdown' });
    expect(primary.text).toContain('Buy milk.');
    await tick();
    expect(forms).toContainEqual(expect.objectContaining({ uri }));
    await b.build.hooks?.work?.pre?.();
  });

  it('reads a system’s resource over the link (its text inline, its bytes in chunks)', async () => {
    const b = await built();
    const reader = await readerOf(b);
    const said = ResourceUri.parse('fs://docs/said.txt');
    const sent = ResourceUri.parse('fs://docs/sent.txt');
    b.served.set(said, { stat: statOf(said, { mime: 'text/plain', format: 'text' }), text: 'The system’s own text.' });
    b.served.set(sent, { stat: statOf(sent, { mime: 'text/plain', format: 'text' }), bytes: bytes('Bytes sent by ref.') });
    expect((await reader.primary(said)).text).toContain('The system’s own text.');
    expect((await reader.primary(sent)).text).toContain('Bytes sent by ref.');
    expect(b.calls).toEqual([`read ${said}`, `read ${sent}`, `content h-${sent}`]);
    await b.build.hooks?.work?.pre?.();
  });

  it('indexes a system’s resource that sends no content by its name, and passes on any other failure', async () => {
    const b = await built();
    const reader = await readerOf(b);
    const empty = ResourceUri.parse('fs://docs/huge.bin');
    b.served.set(empty, { stat: statOf(empty, { mime: 'application/octet-stream' }) });
    expect(await reader.primary(empty)).toEqual({ text: `name of ${empty}`, form: 'name' });
    expect(b.texts).toEqual([empty]);
    // nothing serves it: the read's own refusal
    await expect(reader.primary(ResourceUri.parse('fs://docs/missing.txt'))).rejects.toThrow('nothing at fs://docs/missing.txt');
    // a hub resource that isn't there is never read by name
    await expect(reader.primary(hubUri('uploads', 'gone.txt'))).rejects.toMatchObject({ status: 404 });
    expect(b.texts).toEqual([empty]);
    await b.build.hooks?.work?.pre?.();
  });

  it('hands the image space a picture’s bytes and type, and nothing for what isn’t a picture', async () => {
    const b = await built();
    const reader = await readerOf(b);
    const picture = await imported(b, 'cat.png', PNG, 'image/png');
    const text = await imported(b, 'notes.txt', bytes('just words'), 'text/plain');
    expect(await reader.picture?.(picture)).toEqual({ bytes: PNG, mime: 'image/png' });
    expect(await reader.picture?.(text)).toBeUndefined();
    await b.build.hooks?.work?.pre?.();
  });

  it('marks context made from a section that changed stale, and says the context changed', async () => {
    const b = await built();
    const changed = heard(b.r, 'context.changed');
    const reader = await readerOf(b);
    const uri = await imported(b, 'guide.md', bytes('# Setup\n\nInstall the tools first, then run the build.\n\n# Use\n\nOpen the app and sign in.'), 'text/markdown');
    const outline = await b.build.services.reader.outline(uri, who);
    const section = outline[0]?.key;
    if (section === undefined) { throw new Error('no sections'); }
    const made = await b.build.services.context.fromResource({ uri, sections: [section], copy: 'snapshot' }, admin);
    expect(made.created.length).toBeGreaterThan(0);
    await reader.sectioned({ uri, from: 'v1', to: 'v2', added: [], changed: [section], removed: [] });
    const items = await Promise.all(made.created.map((name) => b.r.store.table('context').get(name)));
    const fromSection = items.filter((item) => item?.origin?.type === 'resource' && item.origin.section === section);
    expect(fromSection.length).toBeGreaterThan(0);
    expect(fromSection.map((item) => item?.stale)).toEqual(fromSection.map(() => true));
    await tick();
    expect(changed.length).toBeGreaterThan(0);
    await b.build.hooks?.work?.pre?.();
  });
});

describe('resourcesModule: services over the hub', () => {
  it('asks the describe role whether a model can answer about images a chat model can’t see', async () => {
    const off = await built();
    const image = await imported(off, 'cat.png', PNG, 'image/png');
    const [blind] = await off.build.services.content.parts(image, { id: 'm', capabilities: ['chat'] }, who);
    expect(off.roles).toContain('describe');
    expect(blind?.content).not.toContain('hub/image_read with');
    const on = await built({ chosen: { describe: { model: 'test/vision', provider: 'openrouter' } } });
    const seen = await imported(on, 'cat.png', PNG, 'image/png');
    const [block] = await on.build.services.content.parts(seen, { id: 'm', capabilities: ['chat'] }, who);
    expect(block?.content).toContain('hub/image_read with');
  });

  it('asks about a scan’s pages through the hub’s worker tasks, and refuses a pdf with no picture in it', async () => {
    const b = await built();
    const scan = await imported(b, 'scan.pdf', madePdf([{ kind: 'text', text: 'only words' }]), 'application/pdf');
    await expect(b.build.services.images.ask(scan, 'What does it say?', who)).rejects.toMatchObject({ code: 'NO_PAGE_PICTURE' });
    const grey = await imported(b, 'grey.pdf', madePdf([{ kind: 'bitmap', width: 2, height: 2, channels: 1, samples: new Uint8Array([0, 64, 128, 255]) }]), 'application/pdf');
    // the picture is found; the describe role has no model, so the question itself is refused, saying so
    await expect(b.build.services.images.ask(grey, 'What is it?', who)).rejects.toMatchObject({ code: 'NO_IMAGE_MODEL' });
    expect(b.roles).toContain('describe');
    // a model that sees gets the page's picture, made by the same worker task
    const parts = await b.build.services.content.parts(grey, { id: 'm', capabilities: ['chat', 'vision'] }, who, { section: SectionKey.parse('Page 1') });
    expect(parts.map((part) => part.type)).toEqual(['text', 'image']);
  });

  it('imports a URL through the fallback fetcher when the web system isn’t connected, which refuses private addresses', async () => {
    const parent = { id: RunId.parse('run_1'), turn: TurnId.parse('trn_1'), actor: ALICE, priority: 'interactive' as const, session: SessionId.parse('ses_1') };
    const asked: string[] = [];
    const b = await built({ fakes: { execution: { runs: { // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the fetcher reads only the parent run's id, turn, actor, priority and session
            get: (run) => { asked.push(run); return Promise.resolve(parent as never); } } } } });
    await expect(b.build.services.library.import({ url: 'http://127.0.0.1/secret' }, { actor: ALICE, run: parent.id })).rejects.toMatchObject({ code: 'PRIVATE_ADDRESS' });
    expect(asked).toEqual([parent.id]);
  });

  it('publishes context changes, group changes and decisions on the bus', async () => {
    const b = await built({ several: true });
    const changed = heard(b.r, 'context.changed');
    const groups = heard(b.r, 'permission.changed');
    const decisions = heard(b.r, 'context.decision');
    const { name } = await b.build.services.context.remember({ text: 'Lunch is at noon every day.', scope: 'everyone', title: 'Lunch' }, admin);
    const group = await b.build.services.owners.addGroup({ name: 'Family', parent: 'shared' }, admin);
    const decided = await b.build.services.owners.decide({ ids: [], decision: 'accept' }, admin);
    await tick();
    expect(changed).toContainEqual({ name });
    expect(groups).toEqual([{ by: ALICE, change: { kind: 'context-group', group: group.id, action: 'added' } }]);
    expect(decided.decided).toEqual([]);
    expect(decisions.length).toBeLessThanOrEqual(1);
  });

  it('offers a system’s source kinds once work starts, from the systems the store keeps and their manifests', async () => {
    const manifests: string[] = [];
    const b = await built({
      fakes: {
        catalog: {
          manifest: (system) => {
            manifests.push(system);
            return Promise.resolve(testManifest(system, { sources: SourceKindDecls.parse({ drive: { label: 'Drive', about: 'Files in a drive.', schedules: ['manual'] } }) }));
          },
        },
      },
    });
    await b.r.store.table('systems').put(systemRow('drive', 'connected'));
    await b.r.store.table('systems').put(systemRow('old', 'removed'));
    await b.build.hooks?.work?.up?.();
    await tick();
    expect(manifests).toEqual(['drive']);
    await b.build.hooks?.work?.pre?.();
  });
});

describe('resourcesModule: model roles and gateways', () => {
  it('asks the describe role’s model about a picture through the LLM gateway', async () => {
    const forwarded: unknown[] = [];
    const b = await built({
      chosen: { describe: { model: 'vision-1', provider: 'openrouter' } },
      fakes: {
        execution: {
          llm: {
            forward: async function* (input) {
              forwarded.push(input);
              await Promise.resolve();
              yield { type: 'chunk', chunk: { content: 'A tiny picture.' } };
              yield { type: 'done', usage: { input: 1, output: 1 }, cost: 0, interaction: LlmInteractionId.parse('llm_1'), model: 'vision-1:served' };
            },
          },
        },
      },
    });
    const image = await imported(b, 'cat.png', PNG, 'image/png');
    expect(await b.build.services.images.ask(image, 'What is it?', who)).toEqual({ image: { id: image, name: 'cat.png' }, answer: 'A tiny picture.', model: 'vision-1:served' });
    expect(forwarded).toEqual([expect.objectContaining({ system: 'hub', model: { model: 'vision-1' } })]);
  });

  it('transcribes a recording with the transcribe role’s model through the model gateway', async () => {
    const heard: unknown[] = [];
    const b = await built({
      chosen: { transcribe: { model: 'whisper', provider: 'openrouter' } },
      fakes: {
        models: {
          gateway: {
            forward: (request) => {
              heard.push(request);
              return Promise.resolve({ modality: 'transcribe', text: ' hello there ', call: ModelCallId.parse('mdl_1'), cost: 0.01, model: 'whisper' });
            },
          },
        },
      },
    });
    const recording = await imported(b, 'memo.mp3', new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0]), 'audio/mpeg');
    const form = await b.build.services.forms.ensure(recording, 'transcript', who);
    expect(await b.build.services.forms.text(form)).toBe('hello there');
    expect(heard).toEqual([expect.objectContaining({ modality: 'transcribe', model: { model: 'whisper' } })]);
  });

  it('refuses to read a resource on an instance a chat turned off', async () => {
    const b = await built();
    const uri = ResourceUri.parse('fs://docs/private.md');
    b.served.set(uri, { stat: statOf(uri, { mime: 'text/markdown', format: 'markdown' }), text: '# Private' });
    const session = SessionId.parse('ses_off');
    await b.r.store.table('sessions').insert({
      id: session, title: 'Chat', owner: ALICE, agent: QualifiedName.parse('hub/chat'), participants: [], systems: 'all', tools: [], context: [], status: 'idle', transcript: [], createdAt: 0, updatedAt: 0,
      archived: false, instances: { [FS]: [InstanceName.parse('other')] },
    });
    await expect(b.build.services.forms.snapshot(uri, { actor: ALICE, session })).rejects.toMatchObject({ status: 403, code: 'INSTANCE_OFF' });
    // outside that chat it reads
    expect((await b.build.services.forms.snapshot(uri, who)).stat.uri).toBe(uri);
    // read again, the snapshot is checked against what the system says now
    expect((await b.build.services.forms.snapshot(uri, who)).stat.uri).toBe(uri);
  });
});

describe('resourcesModule: context work over the hub', () => {
  /** Decisions with no model, no embedder, no runs, and a search that finds nothing. */
  const noModels: Fakes = {
    models: { decider: { model: () => Promise.resolve({ problem: 'no decision model is set' }) } },
    index: { embedders: { active: () => undefined } },
    execution: { runs: { get: () => Promise.resolve(undefined) } },
    fns: { search: { search: () => Promise.resolve({ items: [] }) } },
  };

  it('passes over context questions with no models on, and says what planning needs', async () => {
    const b = await built({ fakes: noModels });
    const { questions } = b.build.services;
    expect(await questions.worker.pass(new AbortController().signal)).toEqual({ extracted: [], checked: [], failed: [], more: false });
    expect(b.roles).toContain('metadata');
    await expect(questions.plans.model()).rejects.toThrow(/Planning needs .*embedder.*decision model.*plan model/);
    expect(b.roles).toContain('plan');
    await expect(questions.plans.get({ run: RunId.parse('run_none') }, { actor: ALICE })).rejects.toMatchObject({ status: 404 });
  });

  it('sweeps a group with the sweep checks role’s choice, and says when no decision model can be used', async () => {
    const b = await built({ fakes: noModels });
    await b.build.services.context.remember({ text: 'The office opens at nine on weekdays.', scope: 'everyone', title: 'Opening' }, admin);
    const summary = await b.build.services.sweep.sweep({ groups: ['shared'] }, admin, new AbortController().signal);
    expect(summary.problem).toContain('No decision model can be used for the sweep');
    expect(b.roles).toContain('get:sweep_check');
  });

  it('tests context with the hub’s search and access, and records why a crawl or an explanation could not run', async () => {
    const b = await built({ fakes: noModels });
    const { name } = await b.build.services.context.remember({ text: 'Invoices go out on the first of the month.', scope: 'everyone', title: 'Invoices' }, admin);
    const { tracer } = b.build.services.insight;
    const crawled = await tracer.test(ContextTraceArgs.parse({ text: 'invoices', start: [name], crawl: { maxDepth: 1, maxDecisions: 4, maxTokens: 1000 } }), admin, new AbortController().signal);
    expect(crawled.search?.hits).toEqual([]);
    expect(crawled.error).toContain('no decision model is set');
    const explained = await tracer.test(ContextTraceArgs.parse({ text: 'invoices', explain: true }), admin, new AbortController().signal);
    expect(explained.error).toContain('Explain needs a model');
  });

  it('reads context costs over the ledger, and keeps contributors to the editions that have them', async () => {
    const b = await built();
    const { insight } = b.build.services;
    expect((await insight.costs.view({ group: 'shared', days: 30, bucket: 'day', stack: 'op' }, admin)).total).toBe(0);
    await expect(insight.views.contributors(ContributorsQuery.parse({ group: 'shared' }), admin)).rejects.toMatchObject({ status: 403, code: 'PRO_ONLY' });
  });

  it('exports a group’s context as files, and lists the source kinds the hub offers', async () => {
    const b = await built();
    await b.build.services.context.remember({ text: 'Water the plants on Sundays.', scope: 'user', title: 'Plants' }, admin);
    const exported = await b.build.services.folders.export({ group: personGroupId(ALICE) }, admin);
    expect(exported.files).toHaveLength(1);
    expect(b.build.services.sources.kindsList().length).toBeGreaterThan(0);
  });

  it('asks the person who owns an item to decide another’s edit, and publishes the decision', async () => {
    const BOB = ActorId.parse('act_bob');
    const notices: unknown[] = [];
    const b = await built({ several: true, fakes: { chat: { notifications: { notify: (input) => { notices.push(input); return Promise.resolve(fake<Notification>('notification')); } } } } });
    const decisions = heard(b.r, 'context.decision');
    const shared = await b.build.services.context.remember({ text: 'Lunch is at noon.', scope: 'everyone', title: 'Lunch' }, { actor: ALICE });
    const proposed = await b.build.services.owners.edit({ name: shared.name, text: 'Lunch is at one.' }, { actor: BOB });
    expect(proposed.applied).toBe(false);
    expect(notices.length).toBeGreaterThan(0);
    await b.build.services.owners.decide({ ids: [ContextProposalId.parse(proposed.proposal)], decision: 'accept' }, { actor: ALICE });
    await tick();
    expect(decisions).toEqual([expect.objectContaining({ by: ALICE, decision: 'accept' })]);
  });
});

describe('resourcesModule: background work', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('removes old drafts whose run has ended, and saved traces past their keeping, as time passes', async () => {
    const b = await built({
      fakes: {
        models: { decider: { model: () => Promise.resolve({ problem: 'no decision model is set' }) } },
        index: { embedders: { active: () => undefined } },
      },
    });
    const draft = await imported(b, draftResourceName('run_gone', 0), PNG, 'image/png', 'images');
    const kept = await imported(b, 'final.png', bytes('a finished picture, kept'), 'text/plain', 'images');
    const { tracer } = b.build.services.insight;
    const trace = tracer.builder('search', ALICE).finish();
    await tracer.save(trace);
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] });
    await b.build.hooks?.work?.up?.();
    b.r.now += 400 * 24 * 3_600_000;
    await vi.advanceTimersByTimeAsync(6 * 3_600_000);
    expect(await b.r.store.table('resources').get(draft)).toBeUndefined();
    expect(await b.r.store.table('resources').get(kept)).toBeDefined();
    expect(await b.r.store.table('contextTraces').get(trace.id)).toBeUndefined();
    await b.build.hooks?.work?.pre?.();
  });
});
