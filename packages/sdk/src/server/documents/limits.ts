/**
 * What reading one untrusted document may cost: how much it unpacks to, how much text it gives and how long it may
 * take. A document over a limit is refused (`DocumentError`) with what the person can do about it; it is never cut
 * short without saying so.
 */

/** A document that can't be read, in words for the person who added it. */
export class DocumentError extends Error {
  override readonly name = 'DocumentError';
}

/** The most one document may cost to read. */
export interface DocumentLimits {
  /** Bytes a workbook's or a Word document's parts may unpack to, in all (a small zip can hold gigabytes). */
  readonly unpacked: number;
  /** Tags in a Word document's parts, in all: each becomes an object while it is read. */
  readonly tags: number;
  /** Cells of a workbook, in all. */
  readonly cells: number;
  /** Characters of text, in all (one shared string can be repeated in a million cells). */
  readonly chars: number;
  /** Pages of a pdf. */
  readonly pages: number;
  /** Milliseconds. */
  readonly time: number;
}

/** The limits documents are read under: far past any real document, and well inside one process's memory. */
export const DOCUMENT_LIMITS: DocumentLimits = { unpacked: 512 * 1024 * 1024, tags: 2_000_000, cells: 10_000_000, chars: 100_000_000, pages: 20_000, time: 120_000 };

/** How many cells are read between looks at the clock. */
const CLOCK_EVERY = 4_096;

/** What one document has cost so far: each count throws once it is past its limit. */
export class DocumentBudget {
  readonly limits: DocumentLimits;
  readonly #signal: AbortSignal | undefined;
  readonly #end: number;
  #unpacked = 0;
  #tags = 0;
  #cells = 0;
  #chars = 0;
  #sinceTick = 0;

  constructor(limits: DocumentLimits, signal?: AbortSignal) {
    this.limits = limits;
    this.#signal = signal;
    this.#end = performance.now() + limits.time;
  }

  /** Milliseconds left. */
  get left(): number {
    return Math.max(0, this.#end - performance.now());
  }

  /** Refuse to go on once the time is up or the caller stopped waiting. */
  tick(): void {
    this.#signal?.throwIfAborted();
    if (performance.now() >= this.#end) { throw this.late(); }
  }

  /** The refusal of a document that takes too long. */
  late(): DocumentError {
    return new DocumentError(`It takes longer than ${Math.round(this.limits.time / 1_000)} seconds to read: split it into smaller files.`);
  }

  /** `bytes` more unpacked. */
  unpack(bytes: number): void {
    this.#unpacked += bytes;
    if (this.#unpacked > this.limits.unpacked) { throw new DocumentError(`It unpacks to more than ${Math.round(this.limits.unpacked / 1_048_576)} MB: split it into smaller files.`); }
  }

  /** `count` more tags. */
  tags(count: number): void {
    this.#tags += count;
    if (this.#tags > this.limits.tags) { throw new DocumentError('It is too long or too heavily formatted to read in one piece: split it into smaller files.'); }
  }

  /** One more cell, of `chars` characters. */
  cell(chars: number): void {
    this.cells(1);
    this.text(chars);
    this.#sinceTick += 1;
    if (this.#sinceTick >= CLOCK_EVERY) { this.#sinceTick = 0; this.tick(); }
  }

  /** `count` more cells (none when it isn't more). */
  cells(count: number): void {
    this.#cells += Math.max(0, count);
    if (this.#cells > this.limits.cells) { throw new DocumentError(`It has more than ${this.limits.cells.toLocaleString('en-US')} cells: split it into smaller files.`); }
  }

  /** `chars` more characters of text. */
  text(chars: number): void {
    this.#chars += chars;
    if (this.#chars > this.limits.chars) { throw new DocumentError(`It holds more than ${this.limits.chars.toLocaleString('en-US')} characters of text: split it into smaller files.`); }
  }
}
