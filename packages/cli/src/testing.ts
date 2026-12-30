/**
 * Test seams for the CLI: files in memory, a builder that records what it was asked, a hub whose endpoints are
 * functions over the real web API client (requests go through `fetchImpl`, so bodies and answers are checked by the
 * spec), and io over all three. Tests only.
 */
import { join, resolve, sep } from 'node:path';
import { client } from '@ayepi/core/client';
import type { CallReturn, ClientData } from '@ayepi/core';
import { hubWebSpec, Manifest, type SystemTestReport, type ContentRef, type HubWebSpec } from '@fnloom/core';
import { PackageError, checkManifest, sha256, unzip } from '@fnloom/hub/package';
import type { SystemPackage } from '@fnloom/hub/installer';
import type { CliIo, ResetPasswordOptions } from './command.ts';
import { summaryOfManifest, type ContractSummary, type SystemBuilder, type SystemTestRunner, type TestRunOptions } from '@fnloom/build';
import type { CliFiles, FileStat } from './files.ts';
import type { StartOptions, WorkerOptions } from './local.ts';
import type { MachineIo, RunCommand, RunningChild, StopSignal } from './machine.ts';
import { linesOf } from './commands/mcp.ts';
import { cliEnv, type HubSession } from './hub.ts';

/** Files kept in a map, by absolute path, with a clock for modification times. */
export class MemoryFiles implements CliFiles {
  readonly files = new Map<string, { bytes: Uint8Array; modified: number }>();
  now = 1_000;

  /** Put a file (text or bytes), at the current time. */
  put(path: string, body: string | Uint8Array): void {
    this.files.set(path, { bytes: typeof body === 'string' ? new TextEncoder().encode(body) : body, modified: this.now });
  }

  /** A file's text, or a failure. */
  text(path: string): string {
    const found = this.files.get(path);
    if (found === undefined) { throw new Error(`no file ${path}`); }
    return new TextDecoder().decode(found.bytes);
  }

  read(path: string): Promise<Uint8Array> {
    const found = this.files.get(path);
    return found === undefined ? Promise.reject(new Error(`ENOENT: ${path}`)) : Promise.resolve(found.bytes);
  }

  async readText(path: string): Promise<string> {
    return new TextDecoder().decode(await this.read(path));
  }

  write(path: string, bytes: Uint8Array | string): Promise<void> {
    this.put(path, bytes);
    return Promise.resolve();
  }

  stat(path: string): Promise<FileStat | undefined> {
    const file = this.files.get(path);
    if (file !== undefined) { return Promise.resolve({ kind: 'file', modified: file.modified }); }
    const inside = [...this.files.entries()].filter(([p]) => p.startsWith(`${path}${sep}`));
    return Promise.resolve(inside.length === 0 ? undefined : { kind: 'folder', modified: Math.max(...inside.map(([, f]) => f.modified)) });
  }

  walk(folder: string, skip: readonly string[] = []): Promise<string[]> {
    return Promise.resolve([...this.files.keys()].filter((path) => {
      if (!path.startsWith(`${folder}${sep}`)) { return false; }
      const parts = path.slice(folder.length + 1).split(sep);
      return !parts.slice(0, -1).some((part) => skip.includes(part));
    }).sort());
  }

  remove(path: string): Promise<void> {
    for (const key of [...this.files.keys()]) { if (key === path || key.startsWith(`${path}${sep}`)) { this.files.delete(key); } }
    return Promise.resolve();
  }

  copy(from: string, to: string): Promise<void> {
    for (const [key, file] of [...this.files]) { if (key.startsWith(`${from}${sep}`)) { this.files.set(`${to}${key.slice(from.length)}`, file); } }
    return Promise.resolve();
  }
}

/** A builder that writes stand-in output and records each call. */
export class FakeBuilder implements SystemBuilder {
  readonly calls: string[] = [];
  problems: string[] = [];
  names: string[] = [];
  /** What a bundled server file says after its first line (none by default). */
  bundleBody = '';
  readonly #files: MemoryFiles;

  constructor(files: MemoryFiles) {
    this.#files = files;
  }

  typecheck(dir: string): Promise<string[]> {
    this.calls.push(`typecheck ${dir}`);
    return Promise.resolve(this.problems);
  }

  async contracts(module: string): Promise<ContractSummary[]> {
    return (await this.manifests(module)).map(summaryOfManifest);
  }

  /** An empty contract per name in `names`. */
  manifests(module: string): Promise<Manifest[]> {
    this.calls.push(`contract ${module}`);
    return Promise.resolve(this.names.map((name) => Manifest.parse({
      name, version: '0.0.0', description: '', hash: 'h', types: [], settings: [], attachments: [], kinds: [], fns: [], context: [], hooks: [],
      mentions: [], sectioners: [], actions: [], events: [], resources: false, config: { name: 'object', props: {} }, requires: [],
    })));
  }

  bundleServer(input: { entry: string; outDir: string; fileName: string; external: readonly string[] }): Promise<void> {
    this.calls.push(`server ${input.entry} -> ${join(input.outDir, input.fileName)} external=${input.external.join(',')}`);
    this.#files.put(join(input.outDir, input.fileName), `// bundled ${input.entry}\n${this.bundleBody}`);
    return Promise.resolve();
  }

  buildClient(input: { entry: string; outDir: string }): Promise<void> {
    this.calls.push(`client ${input.entry} -> ${input.outDir}`);
    this.#files.put(join(input.outDir, 'index.js'), '// client');
    return Promise.resolve();
  }
}

type Endpoints = HubWebSpec['endpoints'];
type EndpointName = Extract<keyof Endpoints, string>;

/** Fake endpoints, by name: what a test's hub answers, given what the client sent (both typed by the spec). */
export type FakeEndpoints = { [K in EndpointName]?: (body: ClientData<Endpoints[K]>) => Awaited<CallReturn<Endpoints[K]>> | CallReturn<Endpoints[K]> };

/** A hub whose endpoints a test gives, with uploads and downloads kept in memory. */
export class FakeHub implements HubSession {
  readonly api: HubSession['api'];
  readonly uploads: Array<{ name: string; mime: string; bytes: Uint8Array }> = [];
  readonly downloads = new Map<string, Uint8Array>();
  readonly called: string[] = [];
  closed = 0;

  constructor(endpoints: FakeEndpoints) {
    this.api = client<HubWebSpec>({
      baseUrl: 'http://hub.test/api', manifest: hubWebSpec,
      fetchImpl: async (request) => {
        const name = new URL(request.url).pathname.split('/').filter((part) => part !== '').at(-1) ?? '';
        this.called.push(name);
        const handler: unknown = Reflect.get(endpoints, name);
        if (typeof handler !== 'function') { return Response.json({ error: { code: 'NOT_FAKED', message: `the fake hub has no ${name}` } }, { status: 501 }); }
        const text = await request.text();
        const body: unknown = text === '' ? undefined : JSON.parse(text);
        try {
          const answer: unknown = await Reflect.apply(handler, endpoints, [body]);
          return Response.json(answer ?? {});
        } catch (error) {
          return Response.json({ error: { code: 'FAILED', message: error instanceof Error ? error.message : String(error) } }, { status: 422 });
        }
      },
    });
  }

  upload(bytes: Uint8Array, name: string, mime: string): Promise<ContentRef> {
    this.uploads.push({ name, mime, bytes });
    return Promise.resolve({ hash: sha256(bytes), size: bytes.length, mime });
  }

  download(url: string): Promise<Uint8Array> {
    const found = this.downloads.get(url);
    return found === undefined ? Promise.reject(new Error(`no download at ${url}`)) : Promise.resolve(found);
  }

  close(): void {
    this.closed += 1;
  }
}

/**
 * How a fake process that runs until stopped ends: with `onStop` when a stop is passed on (`'ignore'`: it keeps
 * running), and with `killed` (137 by default) when it is ended outright.
 */
export interface FakeRun {
  readonly onStop: number | 'ignore';
  readonly killed?: number;
}

/**
 * A machine with no processes: systems are read from memory files, a zip is unpacked into them, and each launch records
 * its command and exits with the next of `exits`: a number at once (0 when there are none left), or a `FakeRun` (or
 * `'hold'`, which exits 0 when stopped) once stopped or killed. Timers (`later`) fire at once, their waits recorded.
 */
export class FakeMachine implements MachineIo {
  readonly launched: RunCommand[] = [];
  readonly stops: StopSignal[] = [];
  readonly folders: string[] = [];
  readonly unpacked: string[] = [];
  readonly waits: number[] = [];
  kills = 0;
  exits: Array<number | 'hold' | FakeRun> = [];
  /** Timers never fire (a test that sends a second signal before the grace period ends). */
  timersHeld = false;
  /** Called with each command as it is launched, before it runs. */
  onLaunch: ((command: RunCommand) => void) | undefined;
  readonly #files: MemoryFiles;
  #handler: ((signal: StopSignal) => void) | undefined;

  constructor(files: MemoryFiles) {
    this.#files = files;
  }

  async describe(dir: string): Promise<SystemPackage> {
    const { manifest, problems } = checkManifest(await this.#files.read(join(dir, 'system.json')));
    if (manifest === undefined || problems.length > 0) { throw new PackageError(problems); }
    return { manifest, entry: join(dir, ...manifest.server.entry.split('/')), dir };
  }

  unpack(zip: Uint8Array, dir: string): Promise<SystemPackage> {
    this.unpacked.push(dir);
    for (const entry of unzip(zip, 1_000_000)) { this.#files.put(join(dir, ...entry.path.split('/')), entry.bytes); }
    return this.describe(dir);
  }

  makeFolders(paths: readonly string[]): Promise<void> {
    this.folders.push(...paths);
    return Promise.resolve();
  }

  launch(command: RunCommand): RunningChild {
    this.launched.push(command);
    this.onLaunch?.(command);
    const next = this.exits.shift() ?? 0;
    const kill = () => { this.kills += 1; };
    if (typeof next === 'number') { return { exited: Promise.resolve(next), stop: (signal) => { this.stops.push(signal); }, kill }; }
    const run = next === 'hold' ? { onStop: 0 } : next;
    let done: (code: number) => void = () => undefined;
    const exited = new Promise<number>((resolve) => { done = resolve; });
    return {
      exited,
      stop: (signal) => { this.stops.push(signal); if (run.onStop !== 'ignore') { done(run.onStop); } },
      kill: () => { kill(); done(run.killed ?? 137); },
    };
  }

  onStop(handler: (signal: StopSignal) => void): () => void {
    this.#handler = handler;
    return () => { this.#handler = undefined; };
  }

  /** Runs `fn` at once (on a microtask), recording `ms` in `waits`, unless cancelled first. */
  later(ms: number, fn: () => void): () => void {
    this.waits.push(ms);
    let cancelled = false;
    if (!this.timersHeld) { void Promise.resolve().then(() => { if (!cancelled) { fn(); } }); }
    return () => { cancelled = true; };
  }

  /** Ctrl+C or SIGTERM, as the process would get it; false when nothing listens. */
  signal(signal: StopSignal): boolean {
    this.#handler?.(signal);
    return this.#handler !== undefined;
  }
}

/** What a test's io recorded. */
export interface TestIo extends CliIo {
  readonly lines: string[];
  readonly warnings: string[];
  readonly memory: MemoryFiles;
  readonly built: FakeBuilder;
  readonly tests: FakeTests;
  readonly machine: FakeMachine;
  /** What `harness start` was asked, in order. */
  readonly started: Array<Omit<StartOptions, 'out'>>;
  /** What `harness worker` was asked, in order. */
  readonly workers: Array<Omit<WorkerOptions, 'out'>>;
  /** What `harness reset-password` asked, in order. */
  readonly resets: ResetPasswordOptions[];
}

/** A test runner that answers with a set report and records each folder it was asked to test. */
export class FakeTests implements SystemTestRunner {
  readonly runs: Array<{ dir: string; options: TestRunOptions }> = [];
  report: SystemTestReport | undefined;

  run(dir: string, options: TestRunOptions = {}): Promise<SystemTestReport | undefined> {
    this.runs.push({ dir, options });
    return Promise.resolve(this.report);
  }
}

/** Io over memory files, a fake builder and the given hub; `cwd` is a made-up absolute folder. */
export function testIo(options: {
  hub?: FakeHub; cwd?: string; stdin?: readonly string[]; env?: Readonly<Record<string, string | undefined>>;
  /** What a reset answers (a refusal when not given). */
  reset?: (asked: ResetPasswordOptions) => { exit: number; result: Record<string, unknown> };
} = {}): TestIo {
  const memory = new MemoryFiles();
  const lines: string[] = [];
  const warnings: string[] = [];
  const cwd = options.cwd ?? resolve(sep, 'work');
  cliEnv.set({});
  const settings = { ...cliEnv.parse(), fromFile: new Set<never>() };
  const built = new FakeBuilder(memory);
  const machine = new FakeMachine(memory);
  const started: Array<Omit<StartOptions, 'out'>> = [];
  const workers: Array<Omit<WorkerOptions, 'out'>> = [];
  const resets: ResetPasswordOptions[] = [];
  return {
    lines, warnings, memory, built, builder: built, tests: new FakeTests(), started, workers, machine, resets,
    resetPassword: (asked) => { resets.push(asked); return Promise.resolve(options.reset?.(asked) ?? { exit: 1, result: { refused: 'this test has no hub data' } }); },
    start: ({ out: _out, ...options }) => { started.push(options); return Promise.resolve(0); },
    worker: ({ out: _out, ...options }) => { workers.push(options); return Promise.resolve(0); },
    out: { line: (text) => { lines.push(text); }, warn: (text) => { warnings.push(text); } },
    files: memory,
    env: options.env ?? {},
    cwd,
    settings,
    sleep: () => Promise.resolve(),
    stdin: () => linesOf((options.stdin ?? []).map((line) => `${line}\n`)),
    hub: () => (options.hub === undefined ? Promise.reject(new Error('this test has no hub')) : Promise.resolve(options.hub)),
  };
}

/** Put a folder's files into memory: `{ 'system.json': '…', 'server/main.ts': '…' }` under `dir`. */
export function putFolder(files: MemoryFiles, dir: string, contents: Readonly<Record<string, string>>): void {
  for (const [path, body] of Object.entries(contents)) { files.put(join(dir, ...path.split('/')), body); }
}
