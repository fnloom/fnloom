/**
 * Test doubles for the Sources tab: an in-memory sources hub (`SourcesDouble`) the callers answer from the way the
 * hub does (rules applied with core's matcher; every listed file wanted when nobody decides), a `source` event channel
 * a test pushes into, a file sender that keeps what it was sent, and the store built on them. The mock hub answers
 * from the same double.
 */
import {
  ContextSourceAddArgs, ContextSourceUpdateArgs, DEFAULT_SOURCE_RULES, SourceDecide, IDS, NO_COUNTS, QualifiedName, SourceRules, ruledOutBy, type ContextSourceRecord, type ContextSourceView, type SourceAuditRecord, type SourceFileRecord,
  type SourceKindInfo, type SourcePreview, type SourceSyncRecord, ConnectionId, SystemName, type ConnectionView, type SourceChoice, type SourceSignIn,
} from '@fnloom/core';
import type { FileSender } from '../../../chat/api.ts';
import { fakeCaller } from '../../../test/fakes.ts';
import type { SourceEvent, SourceEvents } from '../api.ts';
import { SourcesStore } from '../state/sources.ts';

/** The time the doubles say it is. */
export const T_SOURCES = Date.UTC(2026, 11, 4, 12);
const ADA = IDS.actor.parse('act_ada');
const HASH = 'e'.repeat(64);

/** The kinds a hub offers today: the three built-in ones, and the cloud ones locked. */
export const SAMPLE_KINDS: SourceKindInfo[] = [
  { kind: 'zip', label: 'Zip file', about: 'Upload a .zip; upload it again to sync.', listing: 'hub', schedules: ['manual'], available: true },
  { kind: 'files', label: 'Files', about: 'Pick files on this computer.', listing: 'client', schedules: ['manual'], available: true },
  { kind: 'local-folder', label: 'Folder on this computer', about: 'Pick a folder; keep the tab open while it syncs.', listing: 'client', schedules: ['manual', 'periodic'], available: true },
  { kind: 'google-drive', label: 'Google Drive', about: 'A Drive folder.', listing: 'hub', schedules: ['manual', 'periodic', 'live'], available: false, unavailable: 'Coming later, in Enterprise.' },
  { kind: 'sharepoint', label: 'SharePoint', about: 'A SharePoint library.', listing: 'hub', schedules: ['manual', 'periodic', 'live'], available: false, unavailable: 'Coming later, in Enterprise.' },
  { kind: 'github', label: 'GitHub', about: 'A repository.', listing: 'hub', schedules: ['manual', 'periodic', 'live'], available: false, unavailable: 'Coming later, in Enterprise.' },
  { kind: 'gitlab', label: 'GitLab', about: 'A repository.', listing: 'hub', schedules: ['manual', 'periodic', 'live'], available: false, unavailable: 'Coming later, in Enterprise.' },
  { kind: 'dropbox', label: 'Dropbox', about: 'A Dropbox folder.', listing: 'hub', schedules: ['manual', 'periodic', 'live'], available: false, unavailable: 'Coming later, in Enterprise.' },
];

/** A cloud kind a system brings, that signs in (a pasted token too) and asks where: a repository, a branch, a folder in it. */
export const GITHUB_KIND: SourceKindInfo = {
  kind: 'github', label: 'GitHub', about: 'A repository.', listing: 'hub', schedules: ['manual', 'periodic'], available: true, system: SystemName.parse('github'),
  connect: { provider: 'github', scopes: ['repo'], tokenPaste: true },
  location: [
    { name: 'repo', label: 'Repository', required: true, pick: true },
    { name: 'branch', label: 'Branch', hint: 'Empty: the default branch.' },
    { name: 'folder', label: 'Folder', pick: true },
  ],
};

/** A person's sign-in to GitHub, connected. */
export function githubConnection(id = 'cnx_gh_ada', label = 'ada-codes', change: Partial<ConnectionView> = {}): ConnectionView {
  return {
    id: ConnectionId.parse(id), system: SystemName.parse('github'), provider: 'github', owner: ADA, status: 'connected', account: { label, detail: 'Through fnloom.com' }, settings: {}, fns: {},
    share: { visibility: 'private', with: [] }, createdAt: T_SOURCES, updatedAt: T_SOURCES, ...change,
  };
}

/** Google Drive as a system brings it: signs in to Google (drive.file through fnloom.com) and asks for a folder, if any. */
export const DRIVE_KIND: SourceKindInfo = {
  kind: 'google-drive', label: 'Google Drive', about: 'A Drive folder.', listing: 'hub', schedules: ['manual', 'periodic', 'live'], available: true, system: SystemName.parse('google-drive'),
  connect: { provider: 'google', scopes: ['https://www.googleapis.com/auth/drive.readonly'], fnloomScopes: ['https://www.googleapis.com/auth/drive.file'] },
  location: [{ name: 'folder', label: 'Folder', hint: 'Leave it empty for the whole drive.', pick: true }],
};

/**
 * One of a person's Google accounts as the Drive wizard lists it (one sign-in): by default an account on the
 * calendar's connect page; `change` sets the rest (`missingScopes`: the Drive access it wasn't granted).
 */
export function googleAccount(id: string, email: string, change: Partial<SourceSignIn> = {}): SourceSignIn {
  return {
    id: ConnectionId.parse(id), system: SystemName.parse('google-calendar'), provider: 'google', owner: ADA, status: 'connected', account: { label: email, detail: 'Signed in through fnloom.com' },
    via: 'connect', settings: {}, fns: {}, share: { visibility: 'private', with: [] }, createdAt: T_SOURCES, updatedAt: T_SOURCES, ...change,
  };
}

/** A kind each of a system's instances offers (fs): which instance first, then folders under its roots (several). */
export const FS_KIND: SourceKindInfo = {
  kind: 'fs', label: 'Folders on a computer', about: 'Folders an fs instance shares.', listing: 'hub', schedules: ['manual', 'periodic'], available: true, system: SystemName.parse('fs'),
  location: [
    { name: 'instance', label: 'Instance', hint: 'Which fs instance its files come from.', required: true, pick: true },
    { name: 'folders', label: 'Folders', required: true, pick: true, multiple: true },
  ],
};

/** The values the fake service offers for each location field: repositories, and a folder tree (by parent). */
export const GITHUB_CHOICES: Readonly<Record<string, readonly SourceChoice[]>> = {
  repo: [{ value: 'acme/handbook', label: 'acme/handbook' }, { value: 'acme/site', label: 'acme/site' }],
  'folder:': [{ value: 'docs', label: 'docs', more: true }, { value: 'src', label: 'src' }],
  'folder:docs': [{ value: 'docs/policies', label: 'policies' }, { value: 'docs/old', label: 'old' }],
  // fs: its instances (with where each runs), then folders under the chosen one's roots
  instance: [
    { value: 'main', label: 'main', hint: 'On BagEnd, roots: "GitHub" E:/GitHub (writable).' },
    { value: 'sandbox', label: 'sandbox', hint: 'A scratch folder · Not connected now' },
  ],
  folders: [{ value: 'GitHub', label: 'GitHub', more: true }, { value: 'Notes', label: 'Notes' }],
};

/** A source record with its defaults. */
export function sourceRecord(fields: Partial<ContextSourceRecord> & Pick<ContextSourceRecord, 'id' | 'name'>): ContextSourceRecord {
  return {
    group: 'shared', owner: ADA, kind: 'local-folder', location: {}, schedule: { mode: 'manual' }, rules: DEFAULT_SOURCE_RULES, decide: { by: 'none', logic: '', llmBatch: 256 },
    personalData: 'hold', state: 'idle', version: 0, createdBy: ADA, createdAt: T_SOURCES, updatedAt: T_SOURCES, ...fields,
  };
}

/** An in-memory sources hub. */
export class SourcesDouble {
  sources: ContextSourceRecord[] = [];
  files: SourceFileRecord[] = [];
  syncs: SourceSyncRecord[] = [];
  audit: SourceAuditRecord[] = [];
  /** Who may manage (and sync) each source; every one by default. */
  manage = true;
  /** The person's sign-ins (the fake sign-in callers answer from these). */
  connections: SourceSignIn[] = [];
  /** The kinds the hub offers (the mock hub makes Google Drive one that signs in). */
  kinds: SourceKindInfo[] = SAMPLE_KINDS;
  /** Files ready, in the order they were handed over. */
  readonly ready: string[] = [];
  #id = 0;

  constructor(samples = true) {
    if (!samples) { return; }
    const handbook = sourceRecord({
      id: IDS.contextSource.parse('csr_handbook'), name: 'Team handbook', kind: 'local-folder', location: { label: 'Handbook' }, version: 2, lastSync: T_SOURCES - 3_600_000,
      decide: { by: 'model', logic: 'Only policies and how-tos; skip drafts and old versions.', llmBatch: 256 }, schedule: { mode: 'periodic', every: 'daily' }, budget: { maxCost: 5, period: 'month' },
    });
    const contracts = sourceRecord({ id: IDS.contextSource.parse('csr_contracts'), name: 'Contracts 2026', kind: 'zip', group: 'grp_family', state: 'paused', paused: { why: 'budget', by: ADA, at: T_SOURCES } });
    this.sources = [handbook, contracts];
    this.files = [
      this.#file(handbook.id, 'policies', { dir: true, decision: 'included', decidedBy: 'model:source_pick' }),
      this.#file(handbook.id, 'policies/overtime.md', { decision: 'included', decidedBy: 'model:source_pick', probability: 0.94, import: 'imported', items: [QualifiedName.parse('resource/overtime-1a2b3c4d')] }),
      this.#file(handbook.id, 'policies/holidays.pdf', { decision: 'included', decidedBy: 'user:act_ada', reason: 'We need this one.', import: 'held', personal: '3 email addresses' }),
      this.#file(handbook.id, 'drafts/overtime-v2.md', { decision: 'excluded', decidedBy: 'model:source_pick', probability: 0.12 }),
      this.#file(handbook.id, 'notes/todo.txt', { decision: 'pending' }),
      this.#file(handbook.id, 'logo.png', { decision: 'ruled-out', decidedBy: 'rules', reason: '.png is not a chosen type' }),
    ];
    this.syncs = [
      { id: IDS.sourceSync.parse('ssy_one'), source: handbook.id, number: 1, mode: 'sync', by: ADA, startedAt: T_SOURCES - 86_400_000, finishedAt: T_SOURCES - 86_300_000, status: 'done', listed: true, counts: { ...NO_COUNTS, listed: 6, decided: 4, included: 2, imported: 2 }, cost: { decide: 0.0012, llm: 0, convert: 0, calls: 1 } },
      { id: IDS.sourceSync.parse('ssy_two'), source: handbook.id, number: 2, mode: 'sync', by: ADA, startedAt: T_SOURCES - 3_600_000, finishedAt: T_SOURCES - 3_500_000, status: 'done', listed: true, counts: { ...NO_COUNTS, listed: 6, excluded: 1, removed: 1 }, cost: { decide: 0.0004, llm: 0, convert: 0, calls: 1 } },
    ];
    this.audit = [
      { id: IDS.sourceAudit.parse('sau_one'), source: handbook.id, at: T_SOURCES - 3_500_000, by: ADA, action: 'removed-file', path: 'drafts/overtime-v2.md', note: 'drafts/overtime-v2.md removed: the Source file picker excluded it (0.12).' },
      { id: IDS.sourceAudit.parse('sau_two'), source: handbook.id, at: T_SOURCES - 86_400_000, by: ADA, action: 'created', note: 'Ada made the source.' },
    ];
  }

  #file(source: ContextSourceRecord['id'], path: string, fields: Partial<SourceFileRecord> = {}): SourceFileRecord {
    return { source, path, dir: false, size: 2_048, modified: T_SOURCES, found: 1, seen: 2, seenAt: T_SOURCES, decision: 'pending', versions: [], items: [], ...fields };
  }

  view(source: ContextSourceRecord): ContextSourceView {
    const mine = this.files.filter((file) => file.source === source.id);
    const count = (decision: SourceFileRecord['decision']): number => mine.filter((file) => file.decision === decision).length;
    return {
      source, groupName: source.group === 'shared' ? 'Shared' : 'Family',
      counts: { pending: count('pending'), included: count('included'), excluded: count('excluded'), 'ruled-out': count('ruled-out') },
      held: mine.filter((file) => file.import === 'held').length, failed: mine.filter((file) => file.import === 'failed').length,
      spent: source.budget === undefined ? 0 : 0.42, canManage: this.manage, canSync: this.manage,
    };
  }

  get(id: string): ContextSourceRecord {
    const found = this.sources.find((one) => one.id === id);
    if (found === undefined) { throw new Error('There is no such source.'); }
    return found;
  }

  add(args: unknown): ContextSourceView {
    const parsed = ContextSourceAddArgs.parse(args);
    this.#id += 1;
    const made = sourceRecord({
      id: IDS.contextSource.parse(`csr_new${String(this.#id)}`), name: parsed.name, group: parsed.group, kind: parsed.kind, rules: SourceRules.parse(parsed.rules ?? {}),
      decide: SourceDecide.parse(parsed.decide ?? {}), ...(parsed.schedule === undefined ? {} : { schedule: parsed.schedule }),
      ...(parsed.budget === undefined ? {} : { budget: parsed.budget }), location: parsed.location ?? {}, ...(parsed.connection === undefined ? {} : { connection: parsed.connection }),
    });
    this.sources = [...this.sources, made];
    return this.view(made);
  }

  /** A dry run of names: what the rules drop, and the rest to decide (or included when nobody decides). */
  preview(sourceId: string, listed: ReadonlyArray<{ path: string; dir?: boolean | undefined; size?: number | undefined }>): SourcePreview {
    const source = this.get(sourceId);
    const files = listed.map((file) => ({ ...file, size: file.size ?? 0 }));
    const rows = files.filter((file) => file.dir !== true);
    const out = rows.map((file) => ({ path: file.path, reason: ruledOutBy(file, source.rules) }));
    const ruledOut = out.flatMap((one) => (one.reason === undefined ? [] : [{ path: one.path, reason: one.reason }]));
    const kept = out.filter((one) => one.reason === undefined).map((one) => one.path);
    const deciding = source.decide.by !== 'none';
    return {
      counts: { ...NO_COUNTS, listed: files.length, ruledOut: ruledOut.length, included: deciding ? 0 : kept.length },
      samples: { ruledOut: ruledOut.slice(0, 8), toDecide: deciding ? kept.slice(0, 8) : [], included: deciding ? [] : kept.slice(0, 8), excluded: [], gone: [] },
      toDecide: deciding ? kept.length : 0, calls: 0, batch: 256, ...(deciding ? { costPerCall: 0.001 } : {}),
    };
  }

  /** A page of names: kept as ledger rows; with nobody deciding, every kept file is wanted at once. */
  listPage(sourceId: string, listed: ReadonlyArray<{ path: string; dir?: boolean | undefined; size?: number | undefined }>): string[] {
    const source = this.get(sourceId);
    const files = listed.map((file) => ({ ...file, size: file.size ?? 0 }));
    const wanted: string[] = [];
    for (const file of files) {
      const reason = ruledOutBy(file, source.rules);
      const decision = reason !== undefined ? 'ruled-out' : source.decide.by === 'none' ? 'included' : 'pending';
      this.files = [...this.files.filter((one) => !(one.source === source.id && one.path === file.path)), this.#file(source.id, file.path, { dir: file.dir === true, size: file.size, decision, ...(reason === undefined ? {} : { reason }) })];
      if (decision === 'included' && file.dir !== true) { wanted.push(file.path); }
    }
    return wanted;
  }

  sync(sourceId: string): SourceSyncRecord {
    const source = this.get(sourceId);
    const made: SourceSyncRecord = {
      id: IDS.sourceSync.parse(`ssy_run${String(this.syncs.length + 1)}`), source: source.id, number: source.version + 1, mode: 'sync', by: ADA, startedAt: T_SOURCES, status: 'running', listed: false,
      counts: NO_COUNTS, cost: { decide: 0, llm: 0, convert: 0, calls: 0 },
    };
    this.syncs = [...this.syncs, made];
    return made;
  }
}

/** A `source` event channel a test pushes into. */
export function fakeSourceEvents(): { readonly events: SourceEvents; push(event: SourceEvent): void; readonly listeners: number } {
  const listeners = new Set<(event: SourceEvent) => void>();
  return {
    events: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    push: (event) => { for (const listener of listeners) { listener(event); } },
    get listeners() { return listeners.size; },
  };
}

/** A file sender that keeps what it was sent (and fails the ones a test names). */
export function keepingSender(fail: ReadonlySet<string> = new Set()): FileSender & { readonly sent: string[] } {
  const sent: string[] = [];
  return {
    sent,
    put: (url) => {
      if (fail.has(url)) { return Promise.reject(new Error('The upload failed.')); }
      sent.push(url);
      return Promise.resolve();
    },
  };
}

/** Run `work` as a call would: its answer resolved, its refusal rejected. */
const answer = <R>(work: () => R): Promise<R> => Promise.resolve().then(work);

/** Callers answering from a `SourcesDouble`. */
export function fakeSourcesApi(state = new SourcesDouble()) {
  let uploads = 0;
  return {
    kinds: fakeCaller<'sourceKinds'>(() => answer(() => state.kinds)),
    choices: fakeCaller<'sourceChoices'>((body) => answer(() => [...(GITHUB_CHOICES[body.field === 'folder' ? `folder:${body.parent ?? ''}` : body.field] ?? [])])),
    list: fakeCaller<'contextSources'>((query) => answer(() => state.sources.filter((one) => query?.group === undefined || one.group === query.group).map((one) => state.view(one)))),
    get: fakeCaller<'contextSource'>((body) => answer(() => state.view(state.get(body.id)))),
    add: fakeCaller<'addContextSource'>((args) => answer(() => state.add(args))),
    update: fakeCaller<'updateContextSource'>((input) => answer(() => {
      const args = ContextSourceUpdateArgs.parse(input);
      const before = state.get(args.id);
      const { budget, rules, decide } = args;
      const next: ContextSourceRecord = {
        ...before, name: args.name ?? before.name, schedule: args.schedule ?? before.schedule, personalData: args.personalData ?? before.personalData, location: args.location ?? before.location,
        ...(rules === undefined ? {} : { rules: SourceRules.parse({ ...before.rules, ...rules }) }), ...(decide === undefined ? {} : { decide: SourceDecide.parse({ ...before.decide, ...decide }) }),
      };
      const moved: ContextSourceRecord = args.connection === null ? (({ connection: _gone, ...kept }) => kept)(next) : args.connection === undefined ? next : { ...next, connection: args.connection };
      const withBudget: ContextSourceRecord = budget === null ? (({ budget: _gone, ...kept }) => kept)(moved) : budget === undefined ? moved : { ...moved, budget };
      state.sources = state.sources.map((one) => (one.id === args.id ? withBudget : one));
      return { view: state.view(withBudget) };
    })),
    remove: fakeCaller<'removeContextSource'>((body) => answer(() => { state.sources = state.sources.filter((one) => one.id !== body.id); return { removed: true, files: 0, items: 0 }; })),
    sync: fakeCaller<'syncContextSource'>((args) => answer(() => (args.dryRun === true ? { preview: state.preview(args.source, [{ path: 'a.md', size: 10 }]) } : { sync: state.sync(args.source) }))),
    preview: fakeCaller<'previewSourceList'>((args) => answer(() => state.preview(args.source, args.files))),
    listPage: fakeCaller<'sourceListPage'>((args) => answer(() => ({ wanted: state.listPage(args.source, args.files), counts: NO_COUNTS }))),
    wanted: fakeCaller<'sourceWanted'>(() => answer(() => ({ paths: [], more: false }))),
    ready: fakeCaller<'sourceFileReady'>((args) => answer(() => {
      state.ready.push(args.path);
      const row = state.files.find((one) => one.source === args.source && one.path === args.path);
      if (row === undefined) { throw new Error('not wanted'); }
      return { ...row, import: 'uploaded' as const, content: args.content };
    })),
    files: fakeCaller<'sourceFiles'>((query) => answer(() => {
      const rows = state.files.filter((one) => one.source === query.source && (query.decision === undefined || one.decision === query.decision)
        && (query.text === undefined || one.path.includes(query.text)) && (query.import === undefined || one.import === query.import));
      return { items: rows, total: rows.length };
    })),
    decide: fakeCaller<'decideSourceFiles'>((args) => answer(() => {
      let decided = 0;
      state.files = state.files.map((one) => {
        if (one.source !== args.source || !args.paths.some((path) => one.path === path || one.path.startsWith(`${path}/`))) { return one; }
        decided += 1;
        return { ...one, decision: args.decision, decidedBy: 'user:act_ada', ...(args.reason === undefined ? {} : { reason: args.reason }) };
      });
      return { decided, removed: args.decision === 'excluded' ? decided : 0, wanted: [] };
    })),
    reevaluate: fakeCaller<'reevaluateSource'>((args) => answer(() => ({
      modelDecided: 3, pending: 1, personal: 1, calls: 1, estimate: 0.001,
      ...(args.sample === true ? { flips: [{ path: 'drafts/overtime-v2.md', from: 'excluded' as const, to: 'included' as const, reason: 'Matches policies' }] } : {}),
      ...(args.apply ? { sync: { ...state.sync(args.source), mode: 'reevaluate' as const } } : {}),
    }))),
    pause: fakeCaller<'pauseContextSources'>((args) => answer(() => {
      const hit = state.sources.filter((one) => one.id === args.source || (args.source === undefined && one.group === args.group));
      state.sources = state.sources.map((one) => {
        if (!hit.includes(one)) { return one; }
        if (args.paused) { return { ...one, state: 'paused' as const, paused: { why: 'person' as const, by: ADA, at: T_SOURCES } }; }
        const { paused: _was, ...rest } = one;
        return { ...rest, state: 'idle' as const };
      });
      return { changed: hit.map((one) => one.id) };
    })),
    rollback: fakeCaller<'rollbackSource'>((args) => answer(() => ({ dropped: 2, restored: 1, undecided: 3, lost: 1, ...(args.apply ? { sync: { ...state.sync(args.source), mode: 'rollback' as const, to: args.to } } : {}) }))),
    release: fakeCaller<'releaseSourceFile'>((args) => answer(() => {
      const row = state.files.find((one) => one.source === args.source && one.path === args.path);
      if (row === undefined) { throw new Error('no such file'); }
      const next: SourceFileRecord = args.import ? { ...row, import: 'importing' } : { ...row, decision: 'excluded', decidedBy: 'user:act_ada' };
      state.files = state.files.map((one) => (one === row ? next : one));
      return next;
    })),
    syncs: fakeCaller<'sourceSyncs'>((query) => answer(() => ({ items: state.syncs.filter((one) => one.source === query.source).reverse() }))),
    audit: fakeCaller<'sourceAudit'>((query) => answer(() => ({ items: state.audit.filter((one) => one.source === query.source) }))),
    upload: fakeCaller<'upload'>((body) => answer(() => { uploads += 1; return { url: `https://hub.test/up/${body.name}`, upload: `up${String(uploads)}` }; })),
    uploaded: fakeCaller<'uploaded'>(() => answer(() => ({ hash: HASH, size: 10, mime: 'text/plain' }))),
  };
}

/** The sign-in callers, answering from a `SourcesDouble`'s sign-ins: a new sign-in opens the provider, a pasted token makes one. */
export function fakeSignInApi(state = new SourcesDouble()) {
  let made = 0;
  return {
    sourceConnections: fakeCaller<'sourceConnections'>(() => answer(() => [...state.connections])),
    connectSource: fakeCaller<'connectSource'>(() => answer(() => ({ url: 'https://github.com/login/oauth/authorize?state=fake' }))),
    connectToken: fakeCaller<'connectToken'>((body) => answer(() => {
      made += 1;
      const connection = githubConnection(`cnx_token${String(made)}`, 'ada-codes', { account: { label: 'ada-codes', detail: body.baseUrl === undefined ? 'A pasted token' : `A pasted token for ${body.baseUrl}` } });
      state.connections = [...state.connections, connection];
      return connection;
    })),
    signInWays: fakeCaller<'signInWays'>(() => answer(() => ({ fnloom: true, hub: true }))),
    connectCode: fakeCaller<'connectCode'>(() => answer(() => ({
      id: ConnectionId.parse('cnx_code1'), userCode: 'BCDF-GHJK', verificationUri: 'https://fnloom.com/connect/code', verificationUriComplete: 'https://fnloom.com/connect/code?code=BCDF-GHJK', expiresAt: Date.now() + 600_000,
    }))),
    connectCodeStatus: fakeCaller<'connectCodeStatus'>(() => answer(() => ({ status: 'waiting' as const }))),
    cancelConnectCode: fakeCaller<'cancelConnectCode'>(() => answer(() => ({ ok: true }))),
  };
}

/** The sources store on fakes. */
export function fakeSources(state = new SourcesDouble()) {
  const api = fakeSourcesApi(state);
  const signIn = fakeSignInApi(state);
  const events = fakeSourceEvents();
  const sender = keepingSender();
  const sources = new SourcesStore({ api, events: events.events, sender, signIn, hash: false, settle: 0 });
  return { sources, api, signIn, state, events, sender };
}
