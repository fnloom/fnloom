/**
 * Each system's output, for the admin page and `hub/system_logs`: the lines it logs over the link, what an installed
 * one's process prints itself (`printed.ts`), and the hub's notes about it (connected, disconnected, exited). Secret
 * values the vault holds are masked in every line. Lines are saved to files (`output-files.ts`), so they are there after
 * a restart; the newest are also in memory, which is all there is when the hub writes no log files. Every new line is
 * published as `system.output`, which the web API relays to admins watching that system.
 */
import { outputFits, type InstanceRef, type JsonObject, type LogLine, type OutputLine, type SystemLogsQuery, type SystemName } from '@fnloom/core';
import type { EventBus } from '../bus.ts';
import { newestOf, type OutputFiles } from './output-files.ts';
import { PrintedOutput, withoutNamedSecrets } from './printed.ts';

/** How many lines are kept in memory per system. */
export const OUTPUT_LINES = 2_000;
/** How long after a process ends its last lines may still come over the link. */
const LAST_LINES = 1_000;

/** What one process prints, on its way into its system's output. */
export interface ProcessOutput {
  text(piece: string, stream: 'stdout' | 'stderr'): void;
  exited(code: number): void;
}

/** Systems' output. */
export interface SystemOutput {
  /** The newest `limit` lines that fit the query, oldest first. */
  read(query: SystemLogsQuery, limit: number): Promise<OutputLine[]>;
  /** A line an instance logged over the link. */
  logged(ref: InstanceRef, line: LogLine): void;
  /** A note the hub writes about the system, or one instance of it. */
  note(system: SystemName, text: string, instance?: InstanceRef['instance']): void;
  /** An instance's process started: where what it prints goes. */
  process(ref: InstanceRef): ProcessOutput;
}

/** A structured log line as one line of text: `level key k=v, k=v`. */
export function renderLogLine(line: LogLine): string {
  const fields: JsonObject = line.fields;
  const rendered = Object.entries(fields).map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`);
  return [line.level, line.key, rendered.join(', ')].filter((part) => part !== '').join(' ');
}

/** What it is kept with. */
export interface KeptOutputOptions {
  readonly bus: EventBus;
  readonly clock: () => number;
  /** Lines kept in memory per system (default `OUTPUT_LINES`). */
  readonly max?: number;
  /** Where lines are saved. Absent: in memory only. */
  readonly files?: OutputFiles | undefined;
  /** Masks the secret values the hub knows. */
  readonly mask?: ((text: string) => string) | undefined;
}

/** Output kept in memory, and in files when it has them. */
export class KeptSystemOutput implements SystemOutput {
  readonly #lines = new Map<SystemName, OutputLine[]>();
  readonly #printed = new Map<string, PrintedOutput>();
  readonly #options: KeptOutputOptions;

  constructor(options: KeptOutputOptions) {
    this.#options = options;
  }

  /** Note connects and disconnects as they happen, and clear old files out; returns the stop, which writes what waits. */
  start(): () => Promise<void> {
    void this.#options.files?.prune();
    const stop = this.#options.bus.subscribe('system.status', ({ system, status }) => { this.note(system, `status ${status}`); });
    return async () => {
      stop();
      for (const printed of this.#printed.values()) { printed.ended(); }
      this.#printed.clear();
      await this.#options.files?.flush();
    };
  }

  async read(query: SystemLogsQuery, limit: number): Promise<OutputLine[]> {
    const { files } = this.#options;
    if (files !== undefined) { return files.read(query.system, query, limit); }
    return newestOf((this.#lines.get(query.system) ?? []).filter((line) => outputFits(line, query)), limit);
  }

  logged(ref: InstanceRef, line: LogLine): void {
    this.#printed.get(keyOf(ref))?.received(line.seq);
    const now = this.#options.clock();
    const run = line.fields['run'];
    this.#add(ref.system, {
      // never from the future: another machine's clock may be ahead
      at: Math.min(line.at ?? now, now), stream: line.level === 'warn' || line.level === 'error' ? 'stderr' : 'stdout', text: renderLogLine(line),
      level: line.level, instance: ref.instance, ...(typeof run === 'string' ? { run } : {}),
    });
  }

  note(system: SystemName, text: string, instance?: InstanceRef['instance']): void {
    this.#add(system, { at: this.#options.clock(), stream: 'hub', text, level: 'info', ...(instance === undefined ? {} : { instance }) });
  }

  process(ref: InstanceRef): ProcessOutput {
    const key = keyOf(ref);
    this.#printed.get(key)?.ended();
    const printed = new PrintedOutput({
      clock: this.#options.clock,
      keep: ({ at, stream, text }) => { this.#add(ref.system, { at, stream, text: withoutNamedSecrets(text), level: stream === 'stderr' ? 'warn' : 'info', instance: ref.instance }); },
    });
    this.#printed.set(key, printed);
    return {
      text: (piece, stream) => { printed.text(piece, stream); },
      exited: (code) => {
        this.note(ref.system, `exited with code ${String(code)}`, ref.instance);
        setTimeout(() => {
          // a restart (or the stop) already took what was left
          if (this.#printed.get(key) !== printed) { return; }
          this.#printed.delete(key);
          printed.ended();
        }, LAST_LINES).unref();
      },
    };
  }

  #add(system: SystemName, raw: OutputLine): void {
    const { bus, files, mask, max = OUTPUT_LINES } = this.#options;
    const line = mask === undefined ? raw : { ...raw, text: mask(raw.text) };
    const lines = this.#lines.get(system) ?? [];
    lines.push(line);
    if (lines.length > max) { lines.splice(0, lines.length - max); }
    this.#lines.set(system, lines);
    files?.add(system, line);
    bus.publish('system.output', { system, line });
  }
}

const keyOf = (ref: InstanceRef): string => `${ref.system}@${ref.instance}`;
