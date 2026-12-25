/**
 * Logging for a system process, on `@ayepi/log`. Every line is a stable dotted key plus structured fields. Lines go to
 * the local console and to the hub (`HubLink.log`), which saves them under the system and, when the fields name one, the
 * run. Lines logged while the hub can't be reached are kept (`OfflineLines`) and sent once it can.
 */
import { consoleTransport, createLogger, type Logger, type LogRecord, type Transport } from '@ayepi/log';
import { Json, LOG_MARK, type JsonObject, type LogLine } from '@fnloom/core';
import type { Log } from '../ctx.ts';
import { messageOf } from './wire.ts';

/** Where the hub-bound copy of each line goes. Never throws, and never logs its own failures. */
export type LogSink = (line: LogLine) => void;

const RECORD_KEYS = new Set(['tms', 'level', 'msg', 'error', 'additionalErrors']);

/** Turn arbitrary fields into JSON, dropping what doesn't survive a JSON round trip. */
export function jsonFields(fields: Readonly<Record<string, unknown>>): JsonObject {
  const out: JsonObject = {};
  for (const [key, value] of Object.entries(fields)) {
    const plain = roundTrip(value);
    if (plain === undefined) { continue; }
    const json = Json.safeParse(plain);
    if (json.success) { out[key] = json.data; }
  }
  return out;
}

/** A value after a JSON round trip; `undefined` for what JSON can't hold (functions, symbols), a marker for cycles. */
function roundTrip(value: unknown): unknown {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') { return undefined; }
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return '(not JSON: cyclic or too deep)';
  }
}

/** An `@ayepi/log` transport that forwards each record to the hub. */
class HubTransport implements Transport {
  readonly name = 'harness-hub';
  readonly #sink: LogSink;
  readonly #seq: () => number | undefined;

  constructor(sink: LogSink, seq: () => number | undefined = () => undefined) {
    this.#sink = sink;
    this.#seq = seq;
  }

  write(record: LogRecord): void {
    const fields: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      if (!RECORD_KEYS.has(key)) { fields[key] = value; }
    }
    if (record.error !== undefined) { fields['error'] = record.error.message; }
    const seq = this.#seq();
    this.#sink({ level: record.level, key: record.msg, fields: jsonFields(fields), ...(seq === undefined ? {} : { seq }) });
  }
}

/** Writes every level to stderr, for when stdout carries a protocol (MCP over stdio). */
const stderrConsole = { log: console.error, info: console.error, debug: console.error, warn: console.error, error: console.error };

/**
 * A console transport that puts `LOG_MARK` and the line's number before each line of text it prints, so the hub that
 * started this process tells them from what the process prints itself. It prints an unnumbered mark at once.
 */
class MarkedConsole implements Transport {
  readonly name = 'console';
  readonly #out: Pick<Console, 'log' | 'error'>;
  /** The number of the line printed last. */
  seq = 0;

  constructor(out: Pick<Console, 'log' | 'error'>) {
    this.#out = out;
    out.log(LOG_MARK);
  }

  write(record: LogRecord, text: string): void {
    this.seq += 1;
    const marked = text.split('\n').map((line) => `${LOG_MARK}${String(this.seq)}${LOG_MARK}${line}`).join('\n');
    if (record.level === 'warn' || record.level === 'error') { this.#out.error(marked); } else { this.#out.log(marked); }
  }
}

/** The lines logged while the hub couldn't be reached, oldest dropped first past the most kept. */
export class OfflineLines {
  readonly #max: number;
  readonly #now: () => number;
  #lines: LogLine[] = [];
  #dropped = 0;

  constructor(max: number, now: () => number = Date.now) {
    this.#max = max;
    this.#now = now;
  }

  /** Keep a line, with the time it was logged. */
  keep(line: LogLine): void {
    if (this.#max === 0) { return; }
    this.#lines.push({ ...line, at: line.at ?? this.#now() });
    if (this.#lines.length > this.#max) { this.#lines.shift(); this.#dropped += 1; }
  }

  /** What was kept, oldest first, and forget it; a line first says how many didn't fit. */
  take(): LogLine[] {
    const lines = this.#lines;
    const first = lines[0];
    const dropped = this.#dropped;
    this.#lines = [];
    this.#dropped = 0;
    if (first === undefined || dropped === 0) { return lines; }
    return [{ level: 'warn', key: 'system.log.dropped', fields: { lines: dropped, why: 'logged while the hub could not be reached' }, ...(first.at === undefined ? {} : { at: first.at }) }, ...lines];
  }
}

/**
 * Make the process logger: the console (`stderr` keeps stdout free for MCP over stdio; `none` is for tests), plus the
 * hub (the sink keeps lines while it can't be reached). Secrets in fields are masked. `mark`: the hub started this
 * process and reads what it prints, so each printed line says it is a log line.
 */
export function systemLogger(options: { level: 'debug' | 'info' | 'warn' | 'error'; json: boolean; sink: LogSink; console: 'stdout' | 'stderr' | 'none'; mark?: boolean }): Logger {
  const marked = options.mark === true && options.console !== 'none' ? new MarkedConsole(options.console === 'stderr' ? stderrConsole : console) : undefined;
  const local = marked !== undefined ? [marked] : options.console === 'none' ? [] : [consoleTransport(options.console === 'stderr' ? { console: stderrConsole } : {})];
  return createLogger({
    level: options.level,
    structured: options.json,
    transports: [...local, new HubTransport(options.sink, () => marked?.seq)],
    sanitize: { sensitiveKeys: ['password', 'authorization', 'cookie', /token$/i, /secret/i, /apikey/i, /privatekey/i], maxStringLength: 4_000, maxArrayLength: 50 },
  });
}

/** The `Log` every context gets: the process logger with fixed fields (the system, the run) added to every line. */
export class ScopedLog implements Log {
  readonly #logger: Logger;
  readonly #base: Readonly<Record<string, Json>>;

  constructor(logger: Logger, base: Readonly<Record<string, Json>>) {
    this.#logger = logger;
    this.#base = base;
  }

  /** The same logger with more fixed fields. */
  with(fields: Readonly<Record<string, Json>>): ScopedLog {
    return new ScopedLog(this.#logger, { ...this.#base, ...fields });
  }

  debug(key: string, fields?: Record<string, Json>): void {
    this.#logger.debug(key, { ...this.#base, ...fields });
  }

  info(key: string, fields?: Record<string, Json>): void {
    this.#logger.info(key, { ...this.#base, ...fields });
  }

  warn(key: string, fields?: Record<string, Json>): void {
    this.#logger.warn(key, { ...this.#base, ...fields });
  }

  error(key: string, fields?: Record<string, Json>, error?: unknown): void {
    if (error === undefined) {
      this.#logger.error(key, { ...this.#base, ...fields });
    } else {
      this.#logger.error(key, { ...this.#base, ...fields }, error instanceof Error ? error : new Error(messageOf(error)));
    }
  }
}
