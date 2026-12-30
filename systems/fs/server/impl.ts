/**
 * The fs system's implementation: every fn, method, action, hook, mention, context and resource the contract
 * declares, wired to the server's parts. `createFsImpl` takes every seam (shell, git, snapshots, documents, the
 * file manager, the restarter, the watcher, hosting and the clock), so tests run it against a temp folder with fakes.
 */
import { stat } from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename } from 'node:path';
import { ResourceUri, flagsVerdict, limitHit, type PairingGrant, type PairingGrantRequest, type PreviewAnswer, type SensitivityFlag } from '@fnloom/core';
import { EVENT_SHORT_TEXT_MAX, eventText, type ClaimsCtx, type FnCtx, type FnTypes, type HookContribution, type Log, type Outcome, type PreviewCtx, type SystemImpl, type ToolClaims } from '@fnloom/sdk';
import type { StoreSource } from '@fnloom/sdk/server';
import { COMMAND_TIMEOUT_MIN, fs, type FsContract } from '../shared/index.ts';
import { commandTimeout, CommandRunner, outputOf, timeoutStop, type CommandOutcome } from './commands.ts';
import { checkFolder, commandLimitsOf, listFolders, MACHINE, type FolderProbe } from './config-checks.ts';
import { authoringStart, PackagedAuthoring, type AuthoringSource } from './authoring.ts';
import type { FsSettings } from './env.ts';
import { FileService } from './files.ts';
import { FilesPage } from './files-page/browse.ts';
import type { CommentStore } from './files-page/comments.ts';
import { filesPageFns } from './files-page/fns.ts';
import { GitView } from './files-page/git-view.ts';
import { InstallRefused, type Hosting } from './hosting.ts';
import { describeStatus } from './git.ts';
import type { ChangeCapture, Documents, FsConfig, Git, IgnoreCheck, Located, Opener, PathGuard, Restarter, Shell, Snapshots, WatchFolder } from './index.ts';
import { FileMentions, PathIndex } from './mentions.ts';
import { RootGuard } from './paths.ts';
import { FsProblem } from './problem.ts';
import { FsResources } from './resources.ts';
import { FsSources } from './sources.ts';
import { compilePattern, globPaths, grepFiles, searchBases, type SearchLimits } from './search.ts';
import { commandFlags, rulesOf, Sensitivity, shownOn, type Judged } from './sensitive.ts';
import { commandEnv, NodeExec } from './shell.ts';
import { renderTree } from './tree.ts';
import { NotRecording, type MachineMetrics } from './metrics/index.ts';
import { FsEvents } from './events.ts';

/** Everything the implementation is built from. */
export interface FsDeps {
  readonly settings: FsSettings;
  readonly shell: Shell;
  readonly git: Git;
  readonly opener: Opener;
  readonly snapshots: Snapshots;
  /**
   * Where the snapshots' index lives, handed fs's store once it is open (`started`, `configured`): the store index in
   * `main`. Absent when the snapshots keep their index elsewhere (a test's, in memory).
   */
  readonly snapshotIndex?: { attach(store: StoreSource, log: Log): Promise<void> };
  readonly documents: Documents;
  /** This machine's metrics (`server/metrics/`): recorded while the config's `metrics.record` is ticked. */
  readonly metrics?: MachineMetrics;
  readonly restarter: Restarter;
  readonly watch: WatchFolder;
  /** Finds the files each `bash` call changed. */
  readonly changes: ChangeCapture;
  /** Which files git ignores, for the `gitignored` sensitivity rule. */
  readonly ignores: IgnoreCheck;
  readonly now: () => number;
  /** The environment fs started with: `bash` commands get only its basics and what the config allows (`commandEnv`). */
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  /** What the config page's folder picker reads of the machine (`config-checks.ts`); this machine when left out. */
  readonly folders?: FolderProbe;
  /**
   * Building, starting and supervising systems written here (`install_system` and the rest); absent when this fs
   * can't build systems (a packed fs without `@fnloom/build`), and those fns say so.
   */
  readonly hosting?: Hosting;
  /** The hub's one-time pairing token for an approved install run (`grantPairing` on the link). */
  readonly grantPairing?: (request: PairingGrantRequest) => Promise<PairingGrant>;
  /** Where the authoring start item finds the template. Default: beside the installed SDK. */
  readonly authoring?: AuthoringSource;
  /**
   * The comments of the Machines page's Files tab, in fs's store (handed it once it is open, as the snapshot index is).
   * Absent: the comment fns say this fs keeps none.
   */
  readonly comments?: CommentStore;
  /** Git for the Files tab (histories, diffs, commits). Default: fs's hardened git through its own exec. */
  readonly filesGit?: GitView;
  /** How often changes made outside fs are gathered into `file.changed_outside` (ms; default 5 s). */
  readonly eventsFold?: number;
}

/** The implementation and the parts tests and `main` reach into. */
export interface FsServer {
  readonly impl: SystemImpl<FsContract['defs']>;
  readonly resources: FsResources;
  /** The config the system last started or was configured with. */
  config(): FsConfig;
  /** Its events: the hosting runner tells hosted state changes and crashes through `hosted`. */
  readonly events: FsEvents;
  /** Folders as a context source (`sources.fs`). */
  readonly sources: FsSources;
}

/** Run fn code, turning a problem the caller can fix into a `caller` failure with its code. */
async function attempt<T extends FnTypes>(ctx: Pick<FnCtx<T, FsConfig>, 'fail'>, work: () => Promise<Outcome<T>>): Promise<Outcome<T>> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof FsProblem) { return ctx.fail('caller', error.message, { code: error.code }); }
    throw error;
  }
}

/** What the hosting fns say on an fs that can't build systems. */
const NO_HOSTING = 'This fs can\x27t build systems (it runs without @fnloom/build). Install the system with the harness CLI, or from an fs that runs from the harness repository.';

/** Hosting work, turning a refused install into invalid input the model can fix. */
async function hosted<T extends FnTypes>(ctx: Pick<FnCtx<T, FsConfig>, 'fail' | 'invalid'>, hosting: Hosting | undefined, work: (hosting: Hosting) => Promise<Outcome<T>>): Promise<Outcome<T>> {
  if (hosting === undefined) { return ctx.fail('caller', NO_HOSTING, { code: 'no-hosting' }); }
  try {
    return await work(hosting);
  } catch (error) {
    if (error instanceof InstallRefused) { return ctx.invalid(error.message); }
    if (error instanceof FsProblem) { return ctx.fail('caller', error.message, { code: error.code }); }
    throw error;
  }
}

/** Flags for a call, or none when its path can't be placed (the run then fails with the reason). */
async function flagsOf(work: () => Promise<SensitivityFlag[]>): Promise<SensitivityFlag[]> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof FsProblem) { return []; }
    throw error;
  }
}

/** `make` memoized per config value. */
function perConfig<T>(make: (config: FsConfig) => T): (config: FsConfig) => T {
  const made = new WeakMap<FsConfig, T>();
  return (config) => {
    const known = made.get(config);
    if (known !== undefined) { return known; }
    const value = make(config);
    made.set(config, value);
    return value;
  };
}

/** A command line that may make a git commit (`git commit`, `git -C x commit`, `git merge`, `git cherry-pick`, `git revert`). */
const COMMITS = /\bgit\b[^\n;&|]*\b(?:commit|merge|cherry-pick|revert)\b/;

/** What the metrics fns say on an fs built without metrics (a test's). */
const NO_METRICS = 'This fs keeps no machine metrics.';

/** Build the fs implementation. */
export function createFsImpl(deps: FsDeps): FsServer {
  const s = deps.settings;
  const authoring = deps.authoring ?? new PackagedAuthoring();
  const files = new FileService(deps.snapshots, { readLines: s.FS_READ_LINES, fileMax: s.FS_FILE_MAX, listLimit: s.FS_LIST_LIMIT, ignore: s.FS_IGNORE });
  const commands = new CommandRunner(deps.shell, files, { timeout: s.FS_COMMAND_TIMEOUT, maxTimeout: s.FS_COMMAND_TIMEOUT_MAX, safe: s.FS_SAFE_COMMANDS });
  const index = new PathIndex({ ttl: s.FS_INDEX_TTL, max: s.FS_INDEX_MAX, ignore: s.FS_IGNORE }, deps.now);
  const mentions = new FileMentions({ index, files, documents: deps.documents, limits: { results: s.FS_MENTION_LIMIT, previewLines: s.FS_PREVIEW_LINES } });
  const search: SearchLimits = { scanMax: s.FS_SCAN_MAX, lineMax: s.FS_LINE_MAX, ignore: s.FS_IGNORE, grepTimeout: s.FS_GREP_TIMEOUT, testMax: s.FS_GREP_TEST_MAX };
  const filesGit = deps.filesGit ?? new GitView({ exec: new NodeExec({ outputMax: s.FS_GIT_OUTPUT_MAX, progressEvery: s.FS_PROGRESS_EVERY }), timeout: s.FS_GIT_WORK_TIMEOUT });
  const page = new FilesPage({
    files, git: filesGit, comments: deps.comments,
    limits: { ...search, folderMax: s.FS_LIST_LIMIT, pathsMax: s.FS_INDEX_MAX, diffMax: s.FS_DIFF_MAX, zipReadMax: s.FS_RESOURCE_BYTES_MAX },
  });

  // one guard (and rule list) per config value: runs keep the config they started with, so each gets its own
  const guard = perConfig<PathGuard>((config) => new RootGuard(config.roots));
  const sensitivity = perConfig((config) => new Sensitivity(rulesOf(config), deps.ignores));
  let current: FsConfig = { roots: [] };
  const events = new FsEvents({ watch: deps.watch, now: deps.now, ignore: s.FS_IGNORE, ...(deps.eventsFold === undefined ? {} : { fold: deps.eventsFold }) });
  const machine = hostname();
  deps.metrics?.listen((values) => { events.sample(machine, values); });
  /** Follow a config with the events: the roots watched for outside changes, and the metric thresholds. */
  const followEvents = (config: FsConfig): void => {
    const g = guard(config);
    events.follow(g.roots.map((root) => ({ name: root.name, folder: root.folder })), async (paths) => {
      const located = paths.flatMap((path) => { const at = g.locate(path); return at === undefined ? [] : [at]; });
      return sensitivity(config).hidden(located, { content: true });
    });
    events.thresholds(config.metrics?.thresholds);
  };
  /** A file an fs fn wrote: not a change from outside, and `file.written` when it is on. */
  const written = async (ctx: Pick<FnCtx<FnTypes, FsConfig>, 'emit' | 'events' | 'run'>, at: Located, size: number, created: boolean, how: 'write' | 'edit' | 'save_resource'): Promise<void> => {
    events.wrote(at.path);
    const ref = fs.events['file.written'];
    if (ctx.events.on(ref)) { await ctx.emit(ref, { root: at.root.name, path: at.relative, size, created, how, by: ctx.run.user.id }); }
  };
  const resources = new FsResources({
    guard: () => guard(current),
    secrets: () => sensitivity(current),
    files,
    documents: deps.documents,
    limits: { page: s.FS_RESOURCE_PAGE, textMax: s.FS_RESOURCE_TEXT_MAX, bytesMax: s.FS_RESOURCE_BYTES_MAX, ignore: s.FS_IGNORE, debounce: s.FS_WATCH_DEBOUNCE },
    watch: deps.watch,
  });

  // folders under the roots kept as context by the hub (`sources.fs`), with the same guard and rules as every read
  const sources = new FsSources({
    guard, sensitivity, files, watch: deps.watch, now: deps.now,
    limits: { page: 1_000, ignore: s.FS_IGNORE, debounce: Math.max(s.FS_WATCH_DEBOUNCE, 1_000), keep: 10 * 60_000 },
  });

  /** Attach a diff when it is small enough to draw. */
  const attachDiff = (ctx: Pick<FnCtx<FnTypes, FsConfig>, 'attach'>, path: string, before: string, after: string, title: string) => {
    if (before.length + after.length <= s.FS_DIFF_MAX) { ctx.attach(fs.attachments.diff, { path, before, after }, title); }
  };
  const logRun = (ctx: Pick<FnCtx<FnTypes, FsConfig>, 'log'>, key: string, run: CommandOutcome) => {
    ctx.log.info(key, { cwd: run.cwd, exitCode: run.exitCode, ended: run.ended, timeout: run.timeout });
  };


  /** The flags of one file a call names. */
  const fileFlags = (ctx: PreviewCtx<FsConfig>, path: string, access: 'read' | 'write', text?: string) => flagsOf(async () => {
    const at = guard(ctx.config).resolve(path, { write: false });
    return sensitivity(ctx.config).flags([{ at, access, certain: true, ...(text === undefined ? {} : { text }) }], ctx.signal);
  });
  /**
   * What a call that changes one file claims: the file by its full path, so two spellings of it (`./a.ts`, `app/a.ts`)
   * still clash. A path outside the roots claims nothing: its run is refused before it touches anything.
   */
  const fileClaims = (ctx: ClaimsCtx<FsConfig>, path: string): ToolClaims => {
    try {
      return [`file:${guard(ctx.config).resolve(path, { write: false }).path}`];
    } catch {
      return [];
    }
  };
  /** The flags of a search: its base folder, and the glob when it names sensitive files itself (`.env*`, `*.pem`). */
  const searchFlags = (ctx: PreviewCtx<FsConfig>, root: string | undefined, glob: string | undefined) => flagsOf(async () => {
    const rules = sensitivity(ctx.config);
    const bases = searchBases(guard(ctx.config), root).filter((at) => at.relative !== '');
    const named = glob === undefined ? [] : rules.named(glob, 'read');
    return [...await rules.flags(bases.map((at) => ({ at, access: 'read', certain: true })), ctx.signal), ...named];
  });
  /** The sensitivity flags of a command line run in a folder (`undefined`: the first root). */
  const bashFlags = (config: FsConfig, command: string, cwd: string | undefined, signal: AbortSignal | undefined) => commandFlags({
    guard: guard(config), rules: sensitivity(config), cwd, globLimit: s.FS_GLOB_LIMIT,
    isFile: async (path) => (await files.target(path))?.type === 'file', ...(signal === undefined ? {} : { signal }),
  }, command);
  /** The folder the flags hook judges a command in: its `cwd` alone, since a preview has no session state. */
  const previewFolder = (config: FsConfig, cwd: string | undefined) => (cwd === undefined ? undefined : guard(config).resolve(cwd, { write: false }).path);
  /**
   * The flags a run finds that its preview could not: the preview judged the command in the folder its `cwd` names
   * (else the first root), the run happens in the session's folder from `cd`. Flags on the preview were the hub's to
   * ask about; these are the run's, matched by path and access.
   */
  const unseenFlags = async (config: FsConfig, args: { command: string; cwd?: string | undefined }, sessionCwd: string | undefined, signal: AbortSignal): Promise<SensitivityFlag[]> => {
    const preview = await flagsOf(() => bashFlags(config, args.command, previewFolder(config, args.cwd), signal));
    const folder = await commands.workingFolder(guard(config), args.cwd, sessionCwd);
    if (folder === (previewFolder(config, args.cwd) ?? guard(config).resolve('', { write: false }).root.folder)) { return []; }
    const now = await bashFlags(config, args.command, folder, signal);
    return now.filter((flag) => !preview.some((seen) => seen.path === flag.path && seen.access === flag.access));
  };
  /** Refuse a run a refusing rule covers, for a hub that didn't ask first (asks are the hub's: it holds the person). */
  const refused = async (config: FsConfig, items: readonly Judged[], signal: AbortSignal): Promise<string | undefined> => {
    const rules = sensitivity(config);
    if (!rules.rules.some((rule) => rule.read === 'refuse' || rule.write === 'refuse')) { return undefined; }
    const verdict = flagsVerdict(await rules.flags(items, signal));
    return verdict.effect === 'refuse' ? verdict.reason : undefined;
  };
  /**
   * Leave sensitive files out of a listing or search, except those the person saw on the card they approved this run
   * on (its `flags` parts). An approval for another reason (auto mode asking about the fn) unhides nothing.
   */
  const visible = async <T>(ctx: Pick<FnCtx<FnTypes, FsConfig>, 'config' | 'approved' | 'signal'>, items: readonly T[], pathOf: (item: T) => string, content: boolean): Promise<{ kept: T[]; hidden: number }> => {
    const shown = (ctx.approved?.preview.parts ?? []).flatMap((part) => (part.type === 'flags' ? part.flags : []));
    const g = guard(ctx.config);
    const located = new Map<string, Located>();
    for (const path of new Set(items.map(pathOf))) { const at = g.locate(path); if (at !== undefined) { located.set(path, at); } }
    const hide = await sensitivity(ctx.config).hidden([...located.values()], { content }, ctx.signal);
    const kept = items.filter((item) => { const at = located.get(pathOf(item)); return at === undefined || !hide.has(at.path) || shownOn(shown, at.relative); });
    return { kept, hidden: items.length - kept.length };
  };
  /** Do file work while telling change capture a command in the same tree may see it. */
  const busy = async <T>(at: Located, work: () => Promise<T>): Promise<T> => {
    const done = deps.changes.busy(at.path);
    try { return await work(); } finally { done(); }
  };

  /** Why a file is too big to send or save (`FS_TRANSFER_MAX`). */
  const tooBig = (size: number): string => `The file is ${String(Math.ceil(size / 1_000_000))} MB; files up to ${String(Math.floor(s.FS_TRANSFER_MAX / 1_000_000))} MB can be sent or saved (FS_TRANSFER_MAX).`;

  /** The commit a root's repository is at (its short hash), for a command that may commit; `undefined` outside git. */
  const headOf = async (ctx: Pick<FnCtx<FnTypes, FsConfig>, 'config' | 'signal'>, root: string): Promise<string | undefined> => {
    try {
      return await page.headOf({ guard: guard(ctx.config), rules: sensitivity(ctx.config), signal: ctx.signal }, root);
    } catch (error) {
      if (error instanceof FsProblem) { return undefined; }
      throw error;
    }
  };
  /** After a command: `git.committed` when HEAD moved to a new commit, and `command.finished` (when on). */
  const commandEvents = async (
    ctx: Pick<FnCtx<FnTypes, FsConfig>, 'config' | 'signal' | 'emit' | 'events' | 'run' | 'log'>,
    after: { readonly command: string; readonly root: string | undefined; readonly run: CommandOutcome; readonly commit: { readonly before: string | undefined } | undefined },
  ): Promise<void> => {
    const { command, root, run } = after;
    const by = ctx.run.user.id;
    if (root !== undefined && after.commit !== undefined) {
      const now = await headOf(ctx, root);
      if (now !== undefined && now !== after.commit.before) {
        try {
          const view = await page.commit({ guard: guard(ctx.config), rules: sensitivity(ctx.config), signal: ctx.signal }, root, now);
          await ctx.emit(fs.events['git.committed'], { root, sha: view.commit.hash, short: view.commit.short, message: view.commit.subject, files: view.files.length + view.hidden, by });
        } catch (error) {
          if (!(error instanceof FsProblem)) { throw error; }
          ctx.log.warn('fs.git.commit-unread', { root, problem: error.message });
        }
      }
    }
    const ref = fs.events['command.finished'];
    if (!ctx.events.on(ref)) { return; }
    const changed = (run.changes?.files.length ?? 0) + (run.changes?.ignored ?? 0);
    await ctx.emit(ref, {
      ...(root === undefined ? {} : { root }), cwd: run.cwd, command: eventText(command, { max: EVENT_SHORT_TEXT_MAX }), ended: run.ended,
      ...(typeof run.exitCode === 'number' ? { exit: run.exitCode } : {}), changedFiles: changed, by,
    });
  };

  const impl: SystemImpl<FsContract['defs']> = {
    fns: {
      read: {
        flags: (args, ctx) => fileFlags(ctx, args.path, 'read'),
        run: (args, ctx) => attempt(ctx, async () => {
          const at = guard(ctx.config).resolve(args.path, { write: false });
          const refusal = await refused(ctx.config, [{ at, access: 'read', certain: true }], ctx.signal);
          if (refusal !== undefined) { return ctx.invalid(refusal); }
          return ctx.done(await files.read(at, args.offset, args.limit));
        }),
      },
      write: {
        flags: (args, ctx) => fileFlags(ctx, args.path, 'write', args.text),
        claims: (args, ctx) => fileClaims(ctx, args.path),
        run: (args, ctx) => attempt(ctx, async () => {
          const at = guard(ctx.config).resolve(args.path, { write: true });
          const refusal = await refused(ctx.config, [{ at, access: 'write', certain: true, text: args.text }], ctx.signal);
          if (refusal !== undefined) { return ctx.invalid(refusal); }
          const change = await busy(at, () => files.write(at, args.text));
          index.clear();
          attachDiff(ctx, at.path, change.before, change.after, change.created ? `Created ${at.relative}` : `Wrote ${at.relative}`);
          await written(ctx, at, Buffer.byteLength(args.text), change.created, 'write');
          return ctx.done({ created: change.created }, { undo: { path: at.path, previous: change.previous } });
        }),
        undo: (payload, ctx) => files.restore(payload, guard(ctx.config)),
      },
      save_resource: {
        flags: (args, ctx) => fileFlags(ctx, args.path, 'write'),
        claims: (args, ctx) => fileClaims(ctx, args.path),
        run: (args, ctx) => attempt(ctx, async () => {
          const at = guard(ctx.config).resolve(args.path, { write: true });
          const refusal = await refused(ctx.config, [{ at, access: 'write', certain: true }], ctx.signal);
          if (refusal !== undefined) { return ctx.invalid(refusal); }
          const uri = ResourceUri.safeParse(args.uri);
          if (!uri.success) { return ctx.invalid([{ path: 'uri', message: `"${args.uri}" is not a resource uri (hub://resources/…).` }]); }
          // create only: a file that is there stays, and the person is asked
          if (args.replace === false && await stat(at.path).then(() => true, () => false)) { return ctx.invalid([{ path: 'path', message: `${at.relative} already exists.` }]); }
          // read whole into memory: refuse what is too big before reading it, and after, when its size wasn't known
          const known = (await ctx.resources.stat(uri.data))?.size;
          if (known !== undefined && known > s.FS_TRANSFER_MAX) { return ctx.invalid(tooBig(known)); }
          const bytes = await ctx.resources.bytes(uri.data);
          if (bytes.byteLength > s.FS_TRANSFER_MAX) { return ctx.invalid(tooBig(bytes.byteLength)); }
          const change = await busy(at, () => files.write(at, bytes));
          index.clear();
          attachDiff(ctx, at.path, change.before, change.after, change.created ? `Created ${at.relative}` : `Wrote ${at.relative}`);
          await written(ctx, at, bytes.byteLength, change.created, 'save_resource');
          return ctx.done({ created: change.created, size: bytes.byteLength }, { undo: { path: at.path, previous: change.previous } });
        }),
        undo: (payload, ctx) => files.restore(payload, guard(ctx.config)),
      },
      send_file: {
        flags: (args, ctx) => fileFlags(ctx, args.path, 'read'),
        run: (args, ctx) => attempt(ctx, async () => {
          const at = guard(ctx.config).resolve(args.path, { write: false });
          const refusal = await refused(ctx.config, [{ at, access: 'read', certain: true }], ctx.signal);
          if (refusal !== undefined) { return ctx.invalid(refusal); }
          // the bytes go to the hub and on to the person as a download; the model gets only these details
          const size = (await stat(at.path)).size;
          if (size > s.FS_TRANSFER_MAX) { return ctx.invalid(tooBig(size)); }
          const ref = await ctx.files.share(at.path);
          const name = args.name ?? basename(at.path);
          ctx.link({ file: ref, title: name });
          return ctx.done({ name, mime: ref.mime, size: ref.size });
        }),
      },
      edit: {
        flags: (args, ctx) => fileFlags(ctx, args.path, 'write', args.replace),
        claims: (args, ctx) => fileClaims(ctx, args.path),
        run: (args, ctx) => attempt(ctx, async () => {
          const at = guard(ctx.config).resolve(args.path, { write: true });
          const refusal = await refused(ctx.config, [{ at, access: 'write', certain: true, text: args.replace }], ctx.signal);
          if (refusal !== undefined) { return ctx.invalid(refusal); }
          const change = await busy(at, () => files.edit(at, args.find, args.replace, args.all ?? false));
          attachDiff(ctx, at.path, change.before, change.after, `Edited ${at.relative}`);
          await written(ctx, at, Buffer.byteLength(change.after), false, 'edit');
          return ctx.done({ replacements: change.replacements }, { undo: { path: at.path, previous: change.previous } });
        }),
        undo: (payload, ctx) => files.restore(payload, guard(ctx.config)),
      },
      remove: {
        flags: (args, ctx) => fileFlags(ctx, args.path, 'write'),
        claims: (args, ctx) => fileClaims(ctx, args.path),
        run: (args, ctx) => attempt(ctx, async () => {
          const at = guard(ctx.config).resolve(args.path, { write: true });
          const refusal = await refused(ctx.config, [{ at, access: 'write', certain: true }], ctx.signal);
          if (refusal !== undefined) { return ctx.invalid(refusal); }
          const change = await busy(at, () => files.remove(at));
          index.clear();
          attachDiff(ctx, at.path, change.before, change.after, `Deleted ${at.relative}`);
          events.wrote(at.path);
          if (ctx.events.on(fs.events['file.removed'])) { await ctx.emit('file.removed', { root: at.root.name, path: at.relative, by: ctx.run.user.id }); }
          return ctx.done({ removed: true }, { undo: { path: at.path, previous: change.previous } });
        }),
        undo: (payload, ctx) => files.restore(payload, guard(ctx.config)),
      },
      list: {
        flags: (args, ctx) => fileFlags(ctx, args.path, 'read'),
        run: (args, ctx) => attempt(ctx, async () => {
          const at = guard(ctx.config).resolve(args.path, { write: false });
          const { kept, hidden } = await visible(ctx, await files.list(at, args.depth ?? 1), (entry) => entry.path, false);
          return ctx.done({ entries: kept, ...(hidden === 0 ? {} : { hidden }) });
        }),
      },
      glob: {
        flags: (args, ctx) => searchFlags(ctx, args.root, args.pattern),
        run: (args, ctx) => attempt(ctx, async () => {
          const bases = searchBases(guard(ctx.config), args.root);
          const found = await globPaths(bases, args.pattern, s.FS_GLOB_LIMIT, search, ctx.signal);
          const { kept, hidden } = await visible(ctx, found, (path) => path, false);
          // stopped at the most a search gives: say so, and where that is set
          const limit = found.length >= s.FS_GLOB_LIMIT ? limitHit('glob-limit', s.FS_GLOB_LIMIT, { fn: 'fs/glob', where: { place: 'system-config', system: 'fs', setting: 'FS_GLOB_LIMIT' } }) : undefined;
          return ctx.done({ paths: kept, ...(hidden === 0 ? {} : { hidden }), ...(limit === undefined ? {} : { limit }) });
        }),
      },
      grep: {
        flags: (args, ctx) => searchFlags(ctx, args.root, args.glob),
        run: (args, ctx) => attempt(ctx, async () => {
          const pattern = compilePattern(args.pattern);
          const bases = searchBases(guard(ctx.config), args.root);
          const query = { pattern, glob: args.glob, limit: args.limit ?? s.FS_GREP_LIMIT };
          const matches = await grepFiles(files, bases, query, search, ctx.signal, (fraction, message) => { ctx.progress.set(fraction, message); });
          // `hidden` counts matching lines left out, as `matches` counts lines
          const { kept, hidden } = await visible(ctx, matches, (match) => match.path, true);
          return ctx.done({ matches: kept, ...(hidden === 0 ? {} : { hidden }) });
        }),
      },
      cd: {
        run: (args, ctx) => attempt(ctx, async () => {
          const { cwd } = await ctx.state.get();
          const folder = await commands.folder(guard(ctx.config), args.path, cwd);
          await ctx.state.set({ cwd: folder });
          return ctx.done({ cwd: folder });
        }),
      },
      bash: {
        flags: (args, ctx) => flagsOf(() => bashFlags(ctx.config, args.command, previewFolder(ctx.config, args.cwd), ctx.signal)),
        run: (args, ctx) => attempt(ctx, async () => {
          if (args.timeout !== undefined && args.timeout < COMMAND_TIMEOUT_MIN) {
            return ctx.invalid([{ path: 'timeout', message: `The timeout is in milliseconds and must be at least ${String(COMMAND_TIMEOUT_MIN)} (30000 is 30 seconds); ${String(args.timeout)} was given.` }]);
          }
          const state = await ctx.state.get();
          const unseen = await unseenFlags(ctx.config, args, state.cwd, ctx.signal);
          const verdict = flagsVerdict(unseen);
          if (verdict.effect === 'refuse') { return ctx.invalid(verdict.reason); }
          if (verdict.effect === 'ask') {
            const confirm = ctx.handlers.confirm;
            if (confirm === undefined) { return ctx.invalid(`It runs where sensitive files are, and this call has no way to ask the person: ${verdict.reason}`); }
            if (!await confirm({ command: args.command, reason: verdict.reason })) { return ctx.invalid(`"${args.command}" was not confirmed, so it didn't run.`); }
          }
          // a timeout over the most a command may have is lowered to it; one longer than the turn has left, to that
          const limits = commandLimitsOf(ctx.config, commands.timeouts);
          const plan = commandTimeout(args.timeout, limits, ctx.budget.remaining().time);
          // what the command changes is its own, not a change from outside; a commit it makes is `git.committed`
          const folder = await commands.workingFolder(guard(ctx.config), args.cwd, state.cwd);
          const root = guard(ctx.config).locate(folder)?.root.name;
          const commit = root !== undefined && COMMITS.test(args.command) && ctx.events.on(fs.events['git.committed']) ? { before: await headOf(ctx, root) } : undefined;
          const done = events.commandIn(folder);
          const run = await commands.run({ command: args.command, cwd: args.cwd, timeout: plan.timeout, maxTimeout: limits.maxTimeout }, {
            guard: guard(ctx.config),
            policy: await ctx.setting(fs.settings.shell),
            sessionCwd: state.cwd,
            signal: ctx.signal,
            confirm: ctx.handlers.confirm,
            env: commandEnv(deps.baseEnv, ctx.config.commandEnv ?? []),
            onOutput: (fraction, line) => { ctx.progress.set(fraction, line); },
            capture: (cwd) => deps.changes.start({ cwd, guard: guard(ctx.config), sensitivity: sensitivity(ctx.config) }, ctx.signal),
          }).finally(done);
          logRun(ctx, 'fs.bash.ran', run);
          await commandEvents(ctx, { command: args.command, root, run, commit });
          if (run.captureProblem !== undefined) { ctx.log.warn('fs.bash.changes.failed', { cwd: run.cwd, problem: run.captureProblem }); }
          const changed = run.changes !== undefined && (run.changes.files.length > 0 || run.changes.ignored > 0);
          const result = { ...outputOf(run), ...(changed ? { changes: run.changes } : {}), ...(plan.note === undefined ? {} : { note: plan.note }) };
          switch (run.ended) {
            case 'cancelled': return ctx.cancelled({ partial: result });
            case 'timeout': {
              const stopped = timeoutStop(plan, limits, { turn: ctx.run.turn, session: ctx.run.session });
              return ctx.fail('caller', stopped.message, { code: 'timeout', data: outputOf(run), limit: stopped.limit });
            }
            case 'exit': return ctx.done(result);
          }
        }),
      },
      restart: {
        run: (args, ctx) => {
          ctx.log.info('fs.restart.scheduled', { reason: args.reason, delay: s.FS_RESTART_DELAY });
          deps.restarter.schedule(args.reason);
          void events.emit(fs.events['fs.restarted'], { machine, reason: args.reason, by: ctx.run.user.id });
          return Promise.resolve(ctx.done({ restarting: true }));
        },
      },
      install_system: {
        preview: async (args, ctx): Promise<PreviewAnswer> => {
          const hosting = deps.hosting;
          if (hosting === undefined) { return { refused: NO_HOSTING }; }
          try {
            const at = guard(ctx.config).resolve(args.path, { write: false });
            // `replace` is the hub's to check: only it sees which instances are paired (`checkedInstall`)
            return await hosting.card(at.path, { instance: args.instance }, ctx.signal);
          } catch (error) {
            if (error instanceof InstallRefused || error instanceof FsProblem) { return { refused: error.message }; }
            throw error;
          }
        },
        run: (args, ctx) => hosted(ctx, deps.hosting, async (hosting) => {
          const subject = ctx.approved?.preview.subject;
          const grant = deps.grantPairing;
          if (subject === undefined) { return ctx.fail('fatal', 'install_system runs only once an admin approves its card, and this run carries no approval.', { code: 'not-approved' }); }
          if (grant === undefined) { return ctx.fail('fatal', 'This fs can\x27t ask the hub for a pairing token.', { code: 'no-grant' }); }
          const at = guard(ctx.config).resolve(args.path, { write: false });
          let result: Awaited<ReturnType<Hosting['install']>>;
          try {
            result = await hosting.install(at.path, subject, (bound) => grant({ run: ctx.run.id, subject: bound }), ctx.signal);
          } catch (error) {
            if (!ctx.signal.aborted) {
              const problem = error instanceof Error ? error.message : String(error);
              await ctx.emit('hosted.install_failed', { system: subject.system, folder: at.path, error: eventText(problem), by: ctx.run.user.id });
            }
            throw error;
          }
          ctx.log.info('fs.hosted.installed', { system: result.system, instance: result.instance, version: result.version, status: result.status });
          await ctx.emit('hosted.installed', { system: result.system, instance: result.instance, version: result.version, status: result.status, folder: result.folder, by: ctx.run.user.id });
          return ctx.done(result);
        }),
      },
      system_status: {
        run: (args, ctx) => hosted(ctx, deps.hosting, async (hosting) => ctx.done(await hosting.status(args.system))),
      },
      restart_system: {
        run: (args, ctx) => hosted(ctx, deps.hosting, async (hosting) => {
          ctx.log.info('fs.hosted.restart', { system: args.system, reason: args.reason });
          return ctx.done({ state: await hosting.restart(args.system, args.instance) });
        }),
      },
      stop_system: {
        run: (args, ctx) => hosted(ctx, deps.hosting, async (hosting) => {
          const remove = args.remove === true;
          if (remove) {
            const folders = await hosting.removes(args.system, args.instance);
            const confirm = ctx.handlers.confirm;
            if (confirm === undefined) { return ctx.invalid('Removing a hosted system deletes its data, so the person must confirm it, and this call has no way to ask. Stop it without remove, or ask the person to remove it from its page.'); }
            if (!await confirm({ system: args.system, folders })) { return ctx.cancelled(); }
          }
          return ctx.done(await hosting.stop(args.system, args.instance, remove));
        }),
      },
      // the Machines page's Files tab: browsing, git and comments
      ...filesPageFns({ page, comments: deps.comments, guard, sensitivity }),
      metrics_list: {
        run: async (_args, ctx) => (deps.metrics === undefined ? ctx.fail('caller', NO_METRICS, { code: 'no-metrics' }) : ctx.done(await deps.metrics.list())),
      },
      metrics_read: {
        run: async (args, ctx) => (deps.metrics === undefined ? ctx.fail('caller', NO_METRICS, { code: 'no-metrics' }) : ctx.done(await deps.metrics.read(args))),
      },
      machine_now: {
        run: (args, ctx) => Promise.resolve(deps.metrics === undefined ? ctx.fail('caller', NO_METRICS, { code: 'no-metrics' }) : ctx.done(deps.metrics.now(args))),
      },
      processes: {
        run: (_args, ctx) => {
          const metrics = deps.metrics;
          if (metrics === undefined) { return Promise.resolve(ctx.fail('caller', NO_METRICS, { code: 'no-metrics' })); }
          try {
            const top = metrics.processes();
            if (top === undefined) { return Promise.resolve(ctx.fail('retry', 'The processes are being counted for the first time: ask again in a few seconds.', { code: 'not-yet' })); }
            return Promise.resolve(ctx.done(top));
          } catch (error) {
            if (error instanceof NotRecording) { return Promise.resolve(ctx.fail('caller', error.message, { code: error.code })); }
            throw error;
          }
        },
      },
    },
    types: {
      Entry: {
        reveal: {
          run: (self, _args, ctx) => attempt(ctx, async () => {
            const at = guard(ctx.config).resolve(self.path, { write: false });
            return ctx.done(await deps.opener.reveal(at.path, self.type));
          }),
        },
      },
    },
    context: {
      'system-authoring': () => Promise.resolve(authoringStart(authoring)),
      tree: async (args, ctx) => {
        const g = guard(ctx.config);
        if (g.roots.length === 0) { return 'No folders are configured yet.'; }
        const named = args.root === undefined ? undefined : g.root(args.root);
        if (args.root !== undefined && named === undefined) {
          return `There is no root named "${args.root}". The roots are: ${g.roots.map((r) => r.name).join(', ')}.`;
        }
        const roots = named === undefined ? g.roots : [named];
        const limits = { depth: s.FS_TREE_DEPTH, entries: s.FS_TREE_ENTRIES, ignore: s.FS_IGNORE };
        return (await Promise.all(roots.map((root) => renderTree(root, limits, ctx.signal)))).join('\n\n');
      },
    },
    hooks: {
      git: async (_input, ctx) => {
        const roots = guard(ctx.config).roots;
        const statuses = await Promise.all(roots.map(async (root) => ({ root, status: await deps.git.status(root.folder, ctx.signal) })));
        const lines = statuses.flatMap(({ root, status }) => (status === undefined ? [] : [describeStatus(root.name, status, s.FS_GIT_FILES)]));
        const blocks: HookContribution[] = lines.length === 0 ? [] : [{ type: 'text', tag: 'git', text: lines.join('\n') }];
        return blocks;
      },
    },
    mentions: {
      files: {
        search: (query, ctx) => mentions.search(guard(ctx.config), query, sensitivity(ctx.config), ctx.signal),
        hover: (target, ctx) => mentions.hover(guard(ctx.config), target, ctx.user, sensitivity(ctx.config), ctx.signal),
        llm: (target, ctx) => mentions.llm(guard(ctx.config), target),
      },
    },
    // the config page's folder picker (`configComponent.actions`): sent before fs has a valid config, so they never read it
    actions: {
      folders: (input) => listFolders(input.path, deps.folders ?? MACHINE),
      check_folder: (input) => checkFolder(input.path, deps.folders ?? MACHINE),
    },
    resources,
    sources: { fs: sources.impl() },
    lifecycle: {
      started: async (ctx) => {
        current = ctx.config;
        events.attach(ctx);
        followEvents(ctx.config);
        ctx.log.info('fs.started', { roots: ctx.config.roots.length });
        await deps.snapshotIndex?.attach(ctx.store, ctx.log);
        deps.comments?.attach(ctx.store);
        deps.metrics?.attach(ctx.store, ctx.log);
        deps.metrics?.configure(ctx.config.metrics, ctx.log);
        // the systems this machine hosts start with it, without holding up fs's own start
        deps.hosting?.startAll().then((started) => {
          for (const { system, outcome } of started) {
            ctx.log.info('fs.hosted.started', { system, outcome: 'state' in outcome ? outcome.state : 'refused' in outcome ? 'refused' : 'exited' in outcome ? 'exited' : 'timed-out' });
          }
        }).catch((error: unknown) => { ctx.log.error('fs.hosted.start.failed', {}, error); });
      },
      configured: async (ctx) => {
        current = ctx.config;
        events.attach(ctx);
        followEvents(ctx.config);
        index.clear();
        ctx.log.info('fs.configured', { roots: ctx.config.roots.length, before: ctx.previous?.roots.length ?? 0 });
        await deps.snapshotIndex?.attach(ctx.store, ctx.log);
        deps.comments?.attach(ctx.store);
        deps.metrics?.attach(ctx.store, ctx.log);
        deps.metrics?.configure(ctx.config.metrics, ctx.log);
      },
      stopping: async (ctx) => {
        ctx.log.info('fs.stopping', { reason: ctx.reason });
        events.stop();
        await Promise.all([deps.hosting?.stopAll(), deps.metrics?.stop()]);
      },
    },
  };
  return { impl, resources, config: () => current, events, sources };
}
