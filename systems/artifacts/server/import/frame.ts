/**
 * How a file and what was read of it cross between the system and the process that reads it: one frame each way, its
 * plain data as JSON and its bytes (a file, pictures) as they are behind it. The reader of a frame says how much it
 * takes, so an answer made to fill the memory is stopped before it is parsed.
 */

/** A frame that is larger than its reader takes. */
export class FrameTooBig extends Error {
  constructor() {
    super('The answer is larger than may be taken.');
    this.name = 'FrameTooBig';
  }
}

export interface FrameLimits {
  /** Its JSON, in bytes. */
  readonly json: number;
  /** All the bytes behind it. */
  readonly bytes: number;
}

/** What stands in the JSON for bytes: their place behind it. */
const BYTES = '$bytes';

/** A value as a frame's parts, to be written in order. */
export function frameOf(value: unknown): Uint8Array[] {
  const files: Uint8Array[] = [];
  const text = JSON.stringify(value, function replace(this: unknown, key: string, plain: unknown): unknown {
    // a Buffer has made itself plain by now, so look at what stands there
    const own: unknown = Reflect.get(Object(this), key);
    return own instanceof Uint8Array ? { [BYTES]: files.push(own) - 1 } : plain;
  });
  const json = Buffer.from(JSON.stringify(files.map((file) => file.length)) + '\n' + text, 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32BE(json.length);
  return [head, json, ...files];
}

/** Reads one frame out of the chunks it comes in. */
export class FrameReader {
  readonly #limits: FrameLimits;
  #chunks: Uint8Array[] = [];
  #have = 0;
  /** The frame's outline once its JSON is there: where its bytes start, their sizes, and the text of its value. */
  #outline: { readonly start: number; readonly sizes: readonly number[]; readonly end: number; readonly text: string } | undefined;

  constructor(limits: FrameLimits) {
    this.#limits = limits;
  }

  /** Take a chunk; gives the value in a box once the frame is whole. A frame over the limits throws `FrameTooBig`. */
  push(chunk: Uint8Array): { readonly value: unknown } | undefined {
    this.#chunks.push(chunk);
    this.#have += chunk.length;
    if (this.#outline === undefined) {
      if (this.#have < 4) { return undefined; }
      const length = Buffer.from(this.#first(4)).readUInt32BE(0);
      if (length > this.#limits.json) { throw new FrameTooBig(); }
      if (this.#have < 4 + length) { return undefined; }
      const json = Buffer.from(this.#first(4 + length)).toString('utf8', 4, 4 + length);
      const line = json.indexOf('\n');
      const parsed: unknown = JSON.parse(json.slice(0, line));
      const sizes = Array.isArray(parsed) ? parsed.map(Number) : [];
      const total = sizes.reduce((sum, size) => sum + size, 0);
      if (!(total <= this.#limits.bytes)) { throw new FrameTooBig(); }
      this.#outline = { start: 4 + length, sizes, end: 4 + length + total, text: json.slice(line + 1) };
    }
    const { start, sizes, end, text } = this.#outline;
    if (this.#have < end) { return undefined; }
    const all = this.#first(end);
    let at = start;
    const files = sizes.map((size) => { at += size; return new Uint8Array(all.slice(at - size, at)); });
    return { value: JSON.parse(text, (_key, value: unknown) => {
      const place: unknown = typeof value === 'object' && value !== null ? Reflect.get(value, BYTES) : undefined;
      return typeof place === 'number' ? files[place] : value;
    }) };
  }

  /** At least the first `length` bytes, in one piece. */
  #first(length: number): Uint8Array {
    if ((this.#chunks[0]?.length ?? 0) < length) { this.#chunks = [Buffer.concat(this.#chunks)]; }
    return this.#chunks[0] ?? new Uint8Array();
  }
}
