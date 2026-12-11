/**
 * The Sources tab's store: the kinds of source, the sources of the chosen group (or every one the person can see),
 * the open source with its ledger, versions and audit, and everything done to them, each answering whether it worked.
 * Syncs: a zip is uploaded and the hub lists it; picked files and a folder on this computer are walked here and their
 * names sent, the wanted files uploaded (`ClientSync`). Live `source` events keep the counters moving, reload what
 * they touch (quietly, a moment later, so a burst of decisions reloads once), and a scheduled sync that needs this
 * browser (`due`) runs here when this tab still has the folder. A cloud kind's source signs in with one of the
 * person's own sign-ins (listed, started in another tab, or a pasted token), its location picked from the service's own
 * values a tree level at a time, and the hub lists its files with nothing picked here (`{ kind: 'hub' }`).
 */
import type {
  ContextSourceAddArgs, ContextSourceId, ContextSourcesQuery, ContextSourceUpdateArgs, ContextSourceUpdated, ContextSourceView, ContextSourceRemoved, SourceAuditPage, SourceCounts, SourceDecideArgs,
  SourceDecideResult, SourceFileRecord, SourceFilesPage, SourceFilesQuery, SourceKindInfo, SourcePauseArgs, SourcePauseResult, SourcePreview, SourceReevaluateResult, SourceRollbackResult,
  SourceDecision, SourceRules, SourceState, SourceSyncId, SourceSyncsPage, SourceSyncStarted, SourcePause, ConnectionView, ConnectProvider, SourceSignIn, SourceChoice, SourceKind,
  SourceLocation, CodeSignIn, CodeSignInStatus,
} from '@fnloom/core';
import { ConnectionId, isConnectionNeeded } from '@fnloom/core';
import type { ConnectionsApi } from '../../../api/connections.ts';
import { problemText } from '../../../state/problems.ts';
import { ref, shallowRef } from 'vue';
import type { FileSender } from '../../../chat/api.ts';
import { Loaded, Task, type Outcome } from '../../../state/loaded.ts';
import type { SourceEvent, SourceEvents, SourcesApi } from '../api.ts';
import { forgetFolder, keepFolder, keptFolder, mayRead, type FolderHandle } from '../logic/handles.ts';
import { ClientSync, uploadBlob } from '../logic/upload.ts';
import { walkDirectory, walkPicked, type Hasher, type PickedFile, type WalkedFile } from '../logic/walk.ts';

/** What the person picked to sync from. */
export type SourcePick =
  | { readonly kind: 'zip'; readonly file: Blob & { readonly name: string } }
  | { readonly kind: 'files'; readonly files: readonly PickedFile[] }
  /** A folder through the File System Access API (kept for later syncs). */
  | { readonly kind: 'folder'; readonly handle: FolderHandle }
  /** A folder's files through `<input webkitdirectory>`. */
  | { readonly kind: 'folder-files'; readonly files: readonly PickedFile[] }
  /** Nothing picked: the hub lists the files itself (a cloud service). */
  | { readonly kind: 'hub' };

/** The sign-in callers a source uses (the connection callers'). */
export type SourceSignInApi = Pick<ConnectionsApi, 'connectSource' | 'connectToken' | 'signInWays' | 'sourceConnections' | 'connectCode' | 'connectCodeStatus' | 'cancelConnectCode'>;

/** How a person can sign in to a provider here. */
export interface SignInWays {
  /** Through fnloom.com (fnloom Connect). */
  readonly fnloom: boolean;
  /** This hub's own app for the provider. */
  readonly hub: boolean;
  /** Why a way isn't offered (fnloom.com can't ask for these scopes), in words. */
  readonly why?: string | undefined;
}

/** What asking for a field's values came to: the values, or why not (`signIn`: the sign-in must be made again). */
export type ChoicesOutcome =
  | { readonly ok: true; readonly value: readonly SourceChoice[] }
  | { readonly ok: false; readonly problem: string; readonly signIn: boolean };

/** A source's live state, from its `progress` events. */
export interface SourceLive {
  readonly state: SourceState;
  readonly sync?: SourceSyncId | undefined;
  readonly counts: SourceCounts;
  readonly cost: number;
  readonly paused?: SourcePause | undefined;
}

/** One live decision, for the "just decided" strip. */
export interface LiveDecision {
  readonly path: string;
  readonly decision: SourceDecision;
  readonly by?: string | undefined;
  readonly reason?: string | undefined;
}

/** What the store needs. */
export interface SourcesDeps {
  readonly api: SourcesApi;
  readonly events: SourceEvents;
  readonly sender: FileSender;
  /** The sign-in callers (a cloud kind's own sign-ins). */
  readonly signIn: SourceSignInApi;
  /** How files are hashed while listing (default SHA-256; tests pass their own or `false`). */
  readonly hash?: Hasher | false;
  /** How long a burst of live changes waits before one quiet reload (ms, default 400). */
  readonly settle?: number;
}

/** How many ledger rows a page holds. */
export const FILES_PAGE = 100;
/** How many live decisions the strip keeps. */
const LIVE_DECISIONS = 30;

/** The ledger's filter, without its source. */
export type FilesFilter = Omit<SourceFilesQuery, 'source' | 'cursor' | 'limit'>;

/** The Sources tab. */
export class SourcesStore {
  readonly #deps: SourcesDeps;
  readonly kinds = new Loaded<SourceKindInfo[]>();
  readonly list = new Loaded<ContextSourceView[]>();
  readonly query = shallowRef<ContextSourcesQuery>({});
  /** The open source. */
  readonly view = new Loaded<ContextSourceView>();
  readonly files = new Loaded<SourceFilesPage>();
  readonly filesFilter = shallowRef<FilesFilter>({});
  readonly loadingMore = ref(false);
  readonly syncs = new Loaded<SourceSyncsPage>();
  readonly audit = new Loaded<SourceAuditPage>();
  /** Each source's live state, by id. */
  readonly live = shallowRef<ReadonlyMap<ContextSourceId, SourceLive>>(new Map());
  /** The open source's latest decisions, newest first. */
  readonly decided = shallowRef<readonly LiveDecision[]>([]);
  /** The last dry run. */
  readonly preview = shallowRef<SourcePreview | undefined>(undefined);
  readonly saving = new Task();
  readonly syncing = new Task();
  readonly previewing = new Task();
  readonly deciding = new Task();
  readonly reevaluating = new Task();
  readonly rolling = new Task();
  readonly pausing = new Task();
  readonly releasing = new Task();
  readonly signingIn = new Task();
  /** The browser's own sync (a folder or picked files), with its progress. */
  readonly client: ClientSync;
  #stop: (() => void) | undefined;
  #following = 0;
  #reload: ReturnType<typeof setTimeout> | undefined;

  constructor(deps: SourcesDeps) {
    this.#deps = deps;
    this.client = new ClientSync({ api: deps.api, sender: deps.sender, events: deps.events });
  }

  /** The open source's id. */
  get openId(): ContextSourceId | undefined {
    return this.view.value.value?.source.id;
  }

  async loadKinds(): Promise<void> {
    if (this.kinds.value.value !== undefined) { return; }
    await this.kinds.load(() => this.#deps.api.kinds.call(), "Couldn't load the kinds of source.");
  }

  /** The sources of a group (with its sub-groups when `sub`), or every one the person can see. */
  async load(query: ContextSourcesQuery = this.query.value, quiet = false): Promise<void> {
    this.query.value = query;
    await this.list.load(() => this.#deps.api.list.call(query), "Couldn't load the sources.", quiet);
  }

  /** Open one source: it, its ledger's first page, its versions and audit. */
  async open(id: ContextSourceId): Promise<void> {
    if (this.openId !== id) { this.decided.value = []; this.files.reset(); this.syncs.reset(); this.audit.reset(); this.filesFilter.value = {}; this.preview.value = undefined; }
    await this.view.load(() => this.#deps.api.get.call({ id }), "Couldn't load the source.");
    await Promise.all([this.loadFiles(), this.loadSyncs(), this.loadAudit()]);
  }

  close(): void {
    this.view.reset();
    this.files.reset();
    this.syncs.reset();
    this.audit.reset();
    this.decided.value = [];
    this.preview.value = undefined;
  }

  async #reloadOpen(quiet = true): Promise<void> {
    const id = this.openId;
    if (id === undefined) { return; }
    await this.view.load(() => this.#deps.api.get.call({ id }), "Couldn't load the source.", quiet);
  }

  /** The ledger's first page for a filter (the current one when left out). */
  async loadFiles(filter: FilesFilter = this.filesFilter.value, quiet = false): Promise<void> {
    const id = this.openId;
    if (id === undefined) { return; }
    this.filesFilter.value = filter;
    await this.files.load(() => this.#deps.api.files.call({ ...filter, source: id, limit: FILES_PAGE }), "Couldn't load the files.", quiet);
  }

  /** The ledger's next page, added to the rows shown. */
  async moreFiles(): Promise<void> {
    const id = this.openId;
    const page = this.files.value.value;
    if (id === undefined || page?.cursor === undefined) { return; }
    this.loadingMore.value = true;
    try {
      const next = await this.#deps.api.files.call({ ...this.filesFilter.value, source: id, limit: FILES_PAGE, cursor: page.cursor });
      this.files.set({ ...next, items: [...page.items, ...next.items] });
    } catch {
      // the rows shown stay; "Show more" can be pressed again
    } finally {
      this.loadingMore.value = false;
    }
  }

  async loadSyncs(quiet = false): Promise<void> {
    const id = this.openId;
    if (id === undefined) { return; }
    await this.syncs.load(() => this.#deps.api.syncs.call({ source: id, limit: 50 }), "Couldn't load the versions.", quiet);
  }

  async loadAudit(quiet = false): Promise<void> {
    const id = this.openId;
    if (id === undefined) { return; }
    await this.audit.load(() => this.#deps.api.audit.call({ source: id, limit: 100 }), "Couldn't load the audit.", quiet);
  }

  // ─── Changing sources ───

  async add(args: ContextSourceAddArgs): Promise<Outcome<ContextSourceView>> {
    const result = await this.saving.run(() => this.#deps.api.add.call(args), "Couldn't add that source.");
    if (result.ok) { void this.load(this.query.value, true); }
    return result;
  }

  async update(args: ContextSourceUpdateArgs): Promise<Outcome<ContextSourceUpdated>> {
    const result = await this.saving.run(() => this.#deps.api.update.call(args), "Couldn't save the source.");
    if (result.ok) {
      if (this.openId === args.id) { this.view.set(result.value.view); void this.loadFiles(this.filesFilter.value, true); void this.loadAudit(true); }
      void this.load(this.query.value, true);
    }
    return result;
  }

  async remove(id: ContextSourceId): Promise<Outcome<ContextSourceRemoved>> {
    const result = await this.saving.run(() => this.#deps.api.remove.call({ id }), "Couldn't remove the source.");
    if (result.ok) {
      void forgetFolder(id);
      if (this.openId === id) { this.close(); }
      void this.load(this.query.value, true);
    }
    return result;
  }

  /** Pause or resume one source or every source of a group (one click). */
  async pause(args: SourcePauseArgs): Promise<Outcome<SourcePauseResult>> {
    const result = await this.pausing.run(() => this.#deps.api.pause.call(args), args.paused ? "Couldn't pause it." : "Couldn't resume it.");
    if (result.ok) { void this.load(this.query.value, true); void this.#reloadOpen(); }
    return result;
  }

  // ─── Sign-ins and locations ───

  /**
   * The person's own accounts a kind can use: their connect pages' accounts and other sources' sign-ins with the
   * kind's provider, each once, the default first, with what each lacks for the kind (one sign-in for both).
   */
  async connections(kind: SourceKind): Promise<Outcome<SourceSignIn[]>> {
    return new Task().run(() => this.#deps.signIn.sourceConnections.call({ kind }), "Couldn't load your sign-ins.");
  }

  /**
   * The ways to sign in to a provider here for the scopes a kind asks (through fnloom.com when it can't tell);
   * `fnloomScopes`: what it asks for through fnloom.com instead (`ProviderConnect.fnloomScopes`).
   */
  async signInWays(provider: ConnectProvider, scopes?: readonly string[], fnloomScopes?: readonly string[]): Promise<SignInWays> {
    try {
      return await this.#deps.signIn.signInWays.call({ provider, ...(scopes === undefined ? {} : { scopes: [...scopes] }), ...(fnloomScopes === undefined ? {} : { fnloomScopes: [...fnloomScopes] }) });
    } catch {
      return { fnloom: true, hub: false };
    }
  }

  /**
   * Start a sign-in for a kind: the provider's address to open, coming back to `returnTo` after. `renew`: one of the
   * person's accounts, signed in to again with what the kind needs too; absent: another account.
   */
  async startSignIn(kind: SourceKind, returnTo: string, via?: 'fnloom' | 'hub', renew?: ConnectionId): Promise<Outcome<string>> {
    return this.signingIn.run(async () => (await this.#deps.signIn.connectSource.call({ kind, returnTo, ...(via === undefined ? {} : { via }), ...(renew === undefined ? {} : { renew }) })).url, "Couldn't start signing in.");
  }

  /** Sign in with a code through fnloom.com for a source kind (`renew`: one of the person's accounts again): the code to show and where to enter it. */
  async startCodeSignIn(kind: SourceKind, renew?: ConnectionId): Promise<Outcome<CodeSignIn>> {
    return this.signingIn.run(() => this.#deps.signIn.connectCode.call({ kind, ...(renew === undefined ? {} : { renew }) }), "Couldn't get a code to sign in with.");
  }

  /** How a code sign-in stands; undefined when the hub couldn't say this time. */
  async codeStatus(id: ConnectionId): Promise<CodeSignInStatus | undefined> {
    try { return await this.#deps.signIn.connectCodeStatus.call({ id }); } catch { return undefined; }
  }

  /** Stop waiting for a code sign-in (best effort: the code runs out on its own). */
  async cancelCode(id: ConnectionId): Promise<void> {
    try { await this.#deps.signIn.cancelConnectCode.call({ id }); } catch { /* it ends on its own */ }
  }

  /** Sign in with a pasted token (with a self-hosted service's address). */
  async pasteToken(kind: SourceKind, token: string, baseUrl?: string): Promise<Outcome<ConnectionView>> {
    return this.signingIn.run(() => this.#deps.signIn.connectToken.call({ kind, token, ...(baseUrl === undefined ? {} : { baseUrl }) }), "Couldn't sign in with that token.");
  }

  /** The values to pick for a location field (inside `parent`, a tree's level), with the sign-in chosen. */
  async choices(kind: SourceKind, field: string, location: SourceLocation, connection?: string, parent?: string): Promise<ChoicesOutcome> {
    const id = connection === undefined ? undefined : ConnectionId.safeParse(connection).data;
    try {
      const value = await this.#deps.api.choices.call({ kind, field, location, ...(id === undefined ? {} : { connection: id }), ...(parent === undefined ? {} : { parent }) });
      return { ok: true, value };
    } catch (error) {
      if (isConnectionNeeded(error)) { return { ok: false, problem: 'The sign-in needs to be made again.', signIn: true }; }
      return { ok: false, problem: problemText(error, "Couldn't load the choices."), signIn: false };
    }
  }

  // ─── Syncing ───

  /** The rows a pick walks to, under the source's rules (none for a zip: the hub lists it). */
  rowsOf(pick: SourcePick, rules: SourceRules): AsyncIterable<WalkedFile> | undefined {
    const hash = this.#deps.hash;
    const options = { rules, ...(hash === undefined ? {} : { hash }) };
    switch (pick.kind) {
      case 'zip': case 'hub': return undefined;
      case 'files': return walkPicked(pick.files, options);
      case 'folder-files': return walkPicked(pick.files, { ...options, folder: true });
      case 'folder': return walkDirectory(pick.handle, options);
    }
  }

  /** A dry run of what was picked: nothing is kept. `sample` also asks the decider about one batch. */
  async dryRun(view: ContextSourceView, pick: SourcePick, sample = false): Promise<Outcome<SourcePreview>> {
    const source = view.source;
    const result = await this.previewing.run(async () => {
      if (pick.kind === 'zip' || pick.kind === 'hub') {
        const upload = pick.kind === 'zip' ? await uploadBlob(this.#deps.api, this.#deps.sender, pick.file, pick.file.name, new AbortController().signal) : undefined;
        const started = await this.#deps.api.sync.call({ source: source.id, dryRun: true, ...(upload === undefined ? {} : { upload }), ...(sample ? { sample: true } : {}) });
        if (started.preview === undefined) { throw new Error('The hub gave no preview.'); }
        return started.preview;
      }
      const rows = this.rowsOf(pick, source.rules);
      if (rows === undefined) { throw new Error('Nothing to preview.'); }
      return this.client.preview(source.id, rows, sample);
    }, "Couldn't preview the files.");
    if (result.ok) { this.preview.value = result.value; }
    return result;
  }

  /**
   * Sync from what was picked: a zip is uploaded and handed to the hub; files and folders are walked here and sent
   * (the tab must stay open while it runs). A folder picked with the File System Access API is kept for next time.
   */
  async sync(view: ContextSourceView, pick: SourcePick): Promise<Outcome<SourceSyncStarted | undefined>> {
    const source = view.source;
    if (pick.kind === 'folder') { void keepFolder(source.id, pick.handle); }
    const result = await this.syncing.run(async (): Promise<SourceSyncStarted | undefined> => {
      if (pick.kind === 'zip') {
        const upload = await uploadBlob(this.#deps.api, this.#deps.sender, pick.file, pick.file.name, new AbortController().signal);
        return this.#deps.api.sync.call({ source: source.id, upload });
      }
      if (pick.kind === 'hub') { return this.#deps.api.sync.call({ source: source.id }); }
      const rows = this.rowsOf(pick, source.rules);
      if (rows === undefined) { return undefined; }
      const done = await this.client.run(source.id, rows);
      if (done.phase === 'failed') { throw new Error(done.problem ?? 'The sync stopped.'); }
      return undefined;
    }, "Couldn't sync the source.");
    void this.#reloadOpen();
    void this.loadSyncs(true);
    void this.load(this.query.value, true);
    return result;
  }

  /** Upload what an earlier sync still wants (the tab was closed part-way), finding the files in what was picked. */
  async resume(view: ContextSourceView, pick: SourcePick): Promise<Outcome<undefined>> {
    const rows = this.rowsOf(pick, view.source.rules);
    return this.syncing.run(async () => {
      if (rows === undefined) { return undefined; }
      const done = await this.client.resume(view.source.id, rows);
      if (done.phase === 'failed') { throw new Error(done.problem ?? 'The upload stopped.'); }
      return undefined;
    }, "Couldn't finish the upload.");
  }

  /** How many files an earlier sync still wants uploaded (0 when none). */
  async stillWanted(id: ContextSourceId): Promise<number> {
    try {
      const wanted = await this.#deps.api.wanted.call({ source: id, limit: 1000 });
      return wanted.paths.length;
    } catch {
      return 0;
    }
  }

  /** This browser's kept folder of a source, readable now (asking once), or undefined. */
  async keptFolder(id: ContextSourceId, ask = true): Promise<FolderHandle | undefined> {
    const handle = await keptFolder(id);
    if (handle === undefined) { return undefined; }
    if (!ask && handle.queryPermission !== undefined && (await handle.queryPermission({ mode: 'read' })) !== 'granted') { return undefined; }
    return (await mayRead(handle)) ? handle : undefined;
  }

  // ─── The ledger and decisions ───

  /** A person's include or exclude (final). */
  async decide(args: SourceDecideArgs): Promise<Outcome<SourceDecideResult>> {
    const result = await this.deciding.run(() => this.#deps.api.decide.call(args), args.decision === 'excluded' ? "Couldn't exclude those." : "Couldn't include those.");
    if (result.ok) { void this.loadFiles(this.filesFilter.value, true); void this.#reloadOpen(); void this.loadAudit(true); }
    return result;
  }

  /** Re-evaluate: a preview (`apply: false`, optionally with a sample's flips), or asking again. */
  async reevaluate(id: ContextSourceId, apply: boolean, sample = false): Promise<Outcome<SourceReevaluateResult>> {
    const result = await this.reevaluating.run(() => this.#deps.api.reevaluate.call({ source: id, apply, ...(sample ? { sample: true } : {}) }), "Couldn't re-evaluate the source.");
    if (result.ok && apply) { void this.#reloadOpen(); void this.loadSyncs(true); void this.loadAudit(true); }
    return result;
  }

  /** Roll back to a version: a preview, or doing it (the source pauses after). */
  async rollback(id: ContextSourceId, to: number, apply: boolean): Promise<Outcome<SourceRollbackResult>> {
    const result = await this.rolling.run(() => this.#deps.api.rollback.call({ source: id, to, apply }), "Couldn't roll the source back.");
    if (result.ok && apply) { void this.#reloadOpen(); void this.loadFiles(this.filesFilter.value, true); void this.loadSyncs(true); void this.loadAudit(true); }
    return result;
  }

  /** Let a file the personal-data check held in, or exclude it. */
  async release(id: ContextSourceId, path: string, letIn: boolean): Promise<Outcome<SourceFileRecord>> {
    const result = await this.releasing.run(() => this.#deps.api.release.call({ source: id, path, import: letIn }), "Couldn't change that file.");
    if (result.ok) { void this.loadFiles(this.filesFilter.value, true); void this.#reloadOpen(); }
    return result;
  }

  // ─── Live ───

  /** Hear sources' live changes while the tab is shown; `due` runs a scheduled sync for a folder this tab still has. */
  follow(): () => void {
    this.#following++;
    this.#stop ??= this.#deps.events((event) => { this.heard(event); });
    let stopped = false;
    return () => {
      if (stopped) { return; }
      stopped = true;
      this.#following--;
      if (this.#following === 0) { this.#stop?.(); this.#stop = undefined; }
    };
  }

  /** A live change of a source. */
  heard(event: SourceEvent): void {
    const change = event.change;
    const open = this.openId === event.source;
    switch (change.type) {
      case 'progress': {
        const live = new Map(this.live.value);
        live.set(event.source, { state: change.state, sync: change.sync, counts: change.counts, cost: change.cost, paused: change.paused });
        this.live.value = live;
        if (open && (change.state === 'idle' || change.state === 'paused' || change.state === 'error')) { this.#later(); }
        return;
      }
      case 'decided':
        if (open) {
          const fresh = change.files.map((file) => ({ path: file.path, decision: file.decision, by: file.by, reason: file.reason }));
          this.decided.value = [...fresh.reverse(), ...this.decided.value].slice(0, LIVE_DECISIONS);
          this.#later();
        }
        return;
      case 'imported':
      case 'changed':
        if (open) { this.#later(); } else { this.#laterList(); }
        return;
      case 'removed':
        if (open) { this.close(); }
        this.#laterList();
        return;
      case 'due':
        void this.#due(event.source);
        return;
      case 'wanted':
        // the running browser sync takes these itself (`ClientSync`)
        return;
    }
  }

  /** A schedule wants a source synced and only a browser can list it: sync it here if this tab has its folder. */
  async #due(id: ContextSourceId): Promise<void> {
    if (this.client.running) { return; }
    const handle = await this.keptFolder(id, false);
    if (handle === undefined) { return; }
    const view = this.list.value.value?.find((one) => one.source.id === id) ?? (this.openId === id ? this.view.value.value : undefined);
    if (view === undefined || view.source.kind !== 'local-folder' || !view.canSync) { return; }
    await this.sync(view, { kind: 'folder', handle });
  }

  /** Reload the open source, its ledger, versions and audit quietly, once for a burst of changes. */
  #later(): void {
    if (this.#reload !== undefined) { return; }
    this.#reload = setTimeout(() => {
      this.#reload = undefined;
      void this.#reloadOpen();
      void this.loadFiles(this.filesFilter.value, true);
      void this.loadSyncs(true);
      void this.loadAudit(true);
      void this.load(this.query.value, true);
    }, this.#deps.settle ?? 400);
  }

  #laterList(): void {
    if (this.list.value.value === undefined) { return; }
    void this.load(this.query.value, true);
  }
}
