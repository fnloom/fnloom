/**
 * What an installed system's process prints, as lines of its output. Its logger prints every line it also sends over the
 * link, so those come marked and numbered (`LOG_MARK`) and are not kept twice: only one the link never brought (the
 * process ended first) is. Everything else it prints is kept as it comes.
 *
 * A system built with an SDK that doesn't mark its lines would have each of them twice, so what it prints isn't kept;
 * until the first sign of which kind it is (a mark, or a line over the link with no number) lines wait, and one that ends
 * before any sign has them kept: that is where a system that can't start says why.
 */
import { LOG_MARK } from '@fnloom/core';

/** Most lines that wait for a sign, and most marked lines remembered until the link brings them. */
const WAITING = 500;
/** The longest printed line kept. */
const LINE_CHARS = 4_000;

/** A marked line's start, with its number. */
const MARKED = new RegExp(`^${LOG_MARK}(\\d*)${LOG_MARK}?`);

type Stream = 'stdout' | 'stderr';
interface Printed { readonly text: string; readonly stream: Stream; readonly at: number }

/** Reads one process's output. */
export class PrintedOutput {
  readonly #keep: (line: Printed) => void;
  readonly #clock: () => number;
  readonly #partial: Record<Stream, string> = { stdout: '', stderr: '' };
  #kind: 'unknown' | 'marks' | 'old' = 'unknown';
  #waiting: Printed[] = [];
  /** The logger's lines the link hasn't brought yet, by number. */
  readonly #logged = new Map<number, Printed>();
  /** Numbers the link brought before the text was read. */
  readonly #early = new Set<number>();

  constructor(options: { keep: (line: Printed) => void; clock: () => number }) {
    this.#keep = options.keep;
    this.#clock = options.clock;
  }

  /** A piece of what it printed. */
  text(piece: string, stream: Stream): void {
    const lines = (this.#partial[stream] + piece).split(/\r?\n/);
    const rest = lines.pop() ?? '';
    for (const line of lines) { this.#line(line, stream); }
    // a line with no end is taken in pieces, so a process that never ends one can't fill the memory
    if (rest.length > LINE_CHARS * 4) { this.#line(rest, stream); this.#partial[stream] = ''; } else { this.#partial[stream] = rest; }
  }

  /** The link brought a line of its log. */
  received(seq: number | undefined): void {
    if (seq === undefined) {
      if (this.#kind === 'unknown') { this.#kind = 'old'; this.#waiting = []; }
      return;
    }
    if (!this.#logged.delete(seq)) { capped(this.#early).add(seq); }
  }

  /** It ended, and the link brought what it could: keep what is left. */
  ended(): void {
    for (const stream of ['stdout', 'stderr'] as const) {
      if (this.#partial[stream] !== '') { this.#line(this.#partial[stream], stream); this.#partial[stream] = ''; }
    }
    const left = [...this.#waiting, ...this.#logged.values()].sort((a, b) => a.at - b.at);
    this.#waiting = [];
    this.#logged.clear();
    for (const line of left) { this.#keep(line); }
  }

  #line(raw: string, stream: Stream): void {
    const mark = MARKED.exec(raw);
    if (mark !== null) {
      if (this.#kind !== 'marks') {
        this.#kind = 'marks';
        for (const line of this.#waiting) { this.#keep(line); }
        this.#waiting = [];
      }
      if (mark[1] === '' || mark[1] === undefined) { return; }
      const seq = Number(mark[1]);
      if (this.#early.has(seq)) { return; }
      const text = raw.slice(mark[0].length).slice(0, LINE_CHARS);
      const before = this.#logged.get(seq);
      capped(this.#logged).set(seq, before === undefined ? { text, stream, at: this.#clock() } : { ...before, text: `${before.text}\n${text}`.slice(0, LINE_CHARS) });
      return;
    }
    if (raw.trim() === '' || this.#kind === 'old') { return; }
    // eslint-disable-next-line no-control-regex
    const line = { text: raw.replace(/\u001b\[[0-9;]*m/g, '').slice(0, LINE_CHARS), stream, at: this.#clock() };
    if (this.#kind === 'marks') { this.#keep(line); return; }
    this.#waiting.push(line);
    if (this.#waiting.length > WAITING) { this.#waiting.shift(); }
  }
}

/** A map or set with room for one more: its oldest goes when it is full. */
function capped<T extends { readonly size: number; keys(): IterableIterator<number>; delete(key: number): boolean }>(all: T): T {
  if (all.size >= WAITING) { const [oldest] = all.keys(); if (oldest !== undefined) { all.delete(oldest); } }
  return all;
}

/** Text without the logger's marks (the end of a process's output, as its exit report keeps it). */
export function withoutMarks(text: string): string {
  return text.replace(new RegExp(`${LOG_MARK}\\d*${LOG_MARK}?`, 'g'), '');
}

/** What a printed line names as a secret, in the shapes programs print them; the vault's own values are masked apart. */
const NAMED = /\b((?:[\w-]*(?:password|passwd|secret|token|api[_-]?key|private[_-]?key)|authorization|cookie)["']?\s*[:=]\s*)(?:(?:bearer|basic)\s+)?("[^"]*"|'[^']*'|[^\s,;&]+)/gi;

/** A printed line with what it names as a secret left out. */
export function withoutNamedSecrets(text: string): string {
  return text.replace(NAMED, '$1[hidden]').replace(/\b(bearer\s+)[\w.~+/-]{12,}=*/gi, '$1[hidden]');
}
