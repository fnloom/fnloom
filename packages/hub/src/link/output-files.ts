/**
 * Systems' output on disk: a folder per system under the log folder (`systems/<system>/<day>-<part>.log`), a JSON line
 * per line of output, so it can be read after a restart. A day's file goes on in a new part once it is full. Files
 * older than the days kept go, and so do a system's oldest files when it has more than its share.
 */
import { appendFile, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate as breathe } from 'node:timers/promises';
import { OutputLine, outputFits, type SystemLogsQuery, type SystemName } from '@fnloom/core';

const DAY = 86_400_000;
/** The most bytes in one file: about what is read and parsed at a time. */
const PART_BYTES = 4 * 1024 * 1024;
/** How long lines wait to be written together. */
const FLUSH_AFTER = 250;

/** What the files are kept with. */
export interface OutputFilesOptions {
  /** The folder the systems' folders go in. */
  readonly dir: string;
  /** Days kept. */
  readonly keep: number;
  /** The most bytes kept for one system. */
  readonly max: number;
  readonly clock: () => number;
  /** A write failed (a full disk, no permission); its lines are lost. */
  readonly failed: (system: SystemName, error: unknown) => void;
  readonly partBytes?: number;
}

interface Writer {
  waiting: string[];
  timer: NodeJS.Timeout | undefined;
  /** The writes so far, one after another. */
  writing: Promise<void>;
  /** The file being written. */
  part: { readonly day: string; readonly number: number; bytes: number } | undefined;
}

/** A file's day and part, from its name. */
function partOf(name: string): { day: string; number: number } | undefined {
  const found = /^(\d{4}-\d{2}-\d{2})-(\d+)\.log$/.exec(name);
  return found === null ? undefined : { day: found[1] ?? '', number: Number(found[2]) };
}

const dayOf = (at: number): string => new Date(at).toISOString().slice(0, 10);

/** Reads and writes them. */
export class OutputFiles {
  readonly #options: OutputFilesOptions;
  readonly #writers = new Map<SystemName, Writer>();

  constructor(options: OutputFilesOptions) {
    this.#options = options;
  }

  /** Write a line, soon. */
  add(system: SystemName, line: OutputLine): void {
    const writer = this.#writer(system);
    writer.waiting.push(`${JSON.stringify(line)}\n`);
    writer.timer ??= setTimeout(() => { void this.flush(system); }, FLUSH_AFTER).unref();
  }

  /** Write what waits, for one system or all. */
  async flush(system?: SystemName): Promise<void> {
    if (system === undefined) { await Promise.all([...this.#writers.keys()].map((one) => this.flush(one))); return; }
    const writer = this.#writers.get(system);
    if (writer === undefined) { return; }
    clearTimeout(writer.timer);
    writer.timer = undefined;
    const lines = writer.waiting;
    writer.waiting = [];
    if (lines.length > 0) {
      writer.writing = writer.writing.then(() => this.#write(system, writer, lines)).catch((error: unknown) => {
        writer.part = undefined;
        this.#options.failed(system, error);
      });
    }
    await writer.writing;
  }

  /** The newest lines that fit, oldest first; every line of the oldest one's time, so the next page misses none. */
  async read(system: SystemName, query: Omit<SystemLogsQuery, 'system' | 'limit'>, limit: number): Promise<OutputLine[]> {
    await this.flush(system);
    let found: OutputLine[] = [];
    for (const name of (await this.#files(system)).reverse()) {
      const day = partOf(name)?.day ?? '';
      // a file holds the lines that came in on its day: never one from later, and one kept offline may be from before
      if (query.since !== undefined && day < dayOf(query.since)) { break; }
      if (query.until !== undefined && day > dayOf(query.until + DAY)) { continue; }
      let text: string;
      try { text = await readFile(join(this.#options.dir, system, name), 'utf8'); } catch { continue; } // pruned meanwhile
      // the whole file, since a line that came late is after ones from later than it
      const fits = text.split('\n').flatMap((one) => { const line = parsed(one); return line === undefined || !outputFits(line, query) ? [] : [line]; });
      found = [...fits, ...found];
      if (found.length > limit) { break; }
      await breathe();
    }
    return newestOf(found, limit);
  }

  /** Remove every system's files past what is kept. */
  async prune(): Promise<void> {
    let systems: string[];
    try { systems = await readdir(this.#options.dir); } catch { return; } // nothing was ever written
    for (const system of systems) { await this.#prune(system); }
  }

  async #write(system: SystemName, writer: Writer, lines: readonly string[]): Promise<void> {
    const dir = join(this.#options.dir, system);
    const most = this.#options.partBytes ?? PART_BYTES;
    const day = dayOf(this.#options.clock());
    let part = writer.part;
    if (part?.day !== day) {
      await mkdir(dir, { recursive: true });
      // go on with the day's last file (a hub that was restarted)
      const last = (await this.#files(system)).map(partOf).filter((one) => one?.day === day).at(-1);
      part = { day, number: last?.number ?? 1, bytes: last === undefined ? 0 : (await stat(join(dir, nameOf(day, last.number)))).size };
      await this.#prune(system);
    }
    let batch = '';
    let bytes = 0;
    const put = async (): Promise<void> => {
      if (batch === '' || part === undefined) { return; }
      await appendFile(join(dir, nameOf(part.day, part.number)), batch);
      part.bytes += bytes;
      batch = '';
      bytes = 0;
    };
    for (const line of lines) {
      const size = Buffer.byteLength(line);
      if (part.bytes + bytes > 0 && part.bytes + bytes + size > most) {
        await put();
        part = { day, number: part.number + 1, bytes: 0 };
        await this.#prune(system);
      }
      batch += line;
      bytes += size;
    }
    await put();
    writer.part = part;
  }

  async #prune(system: string): Promise<void> {
    const { clock, keep, max, dir } = this.#options;
    const first = dayOf(clock() - (keep - 1) * DAY);
    const files = await this.#files(system);
    // the file about to be written needs its room too
    const most = Math.max(1, Math.floor(max / (this.#options.partBytes ?? PART_BYTES)));
    const gone = files.filter((name, i) => (partOf(name)?.day ?? '') < first || i < files.length - most);
    for (const name of gone) { await rm(join(dir, system, name), { force: true }); }
  }

  /** A system's files, oldest first. */
  async #files(system: string): Promise<string[]> {
    let names: string[];
    try { names = await readdir(join(this.#options.dir, system)); } catch { return []; }
    return names.flatMap((name) => { const part = partOf(name); return part === undefined ? [] : [{ name, ...part }]; })
      .sort((a, b) => (a.day === b.day ? a.number - b.number : a.day < b.day ? -1 : 1)).map((one) => one.name);
  }

  #writer(system: SystemName): Writer {
    let writer = this.#writers.get(system);
    if (writer === undefined) {
      writer = { waiting: [], timer: undefined, writing: Promise.resolve(), part: undefined };
      this.#writers.set(system, writer);
    }
    return writer;
  }
}

const nameOf = (day: string, number: number): string => `${day}-${String(number).padStart(3, '0')}.log`;

/** A saved line; undefined for one cut short (the hub was killed while writing it). */
function parsed(text: string): OutputLine | undefined {
  if (text === '') { return undefined; }
  try { return OutputLine.safeParse(JSON.parse(text)).data; } catch { return undefined; }
}

/**
 * The newest `limit` of some lines, oldest first, a line that came late in its place. Every line of the oldest one's
 * time comes too (up to twice the limit), so a next page of lines before that time misses none.
 */
export function newestOf(lines: readonly OutputLine[], limit: number): OutputLine[] {
  const sorted = [...lines].sort((a, b) => a.at - b.at);
  let first = Math.max(0, sorted.length - limit);
  const least = Math.max(0, sorted.length - limit * 2);
  while (first > least && sorted[first - 1]?.at === sorted[first]?.at) { first -= 1; }
  return sorted.slice(first);
}
