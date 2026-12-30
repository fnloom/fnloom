/**
 * HTTP compression: what the hub sends a browser goes compressed when the browser takes it (`Accept-Encoding`), brotli
 * before gzip. The web app's files are compressed once, when the app is built (`index.js.br` and `.gz` beside each
 * file, `packages/web/build/dist.ts`), and served as they are; what is made per request (the API's JSON, the app page
 * with the hub's name, a system's client build) is compressed as it goes out, when it is at least `MIN_COMPRESS`
 * bytes. Every answer that could go either way says `Vary: Accept-Encoding`, so a cache keeps the two apart.
 *
 * Not compressed: a partial answer (`206`, `Content-Range`), one that is already encoded or says `no-transform`, a
 * `HEAD`, an answer with no body, and types that are compressed already (pictures, video, archives, fonts).
 */
import type { IncomingHttpHeaders } from 'node:http';
import type { Transform } from 'node:stream';
import { brotliCompressSync, constants, createBrotliCompress, createGzip, gzipSync } from 'node:zlib';

/** An encoding the hub sends in, best first. */
export type Encoding = 'br' | 'gzip';

/** The encodings in the order the hub prefers them. */
const PREFERRED: readonly Encoding[] = ['br', 'gzip'];

/** The fewest bytes worth compressing: below this the headers and the work cost more than they save. */
export const MIN_COMPRESS = 1024;

/** Content types worth compressing: text, JSON, scripts, styles, SVG, the install manifest. */
const COMPRESSIBLE = /^(?:text\/|application\/(?:json|javascript|ecmascript|manifest\+json|xml|wasm)|image\/svg\+xml)|\+json\b|\+xml\b/i;

/** Whether a content type is worth compressing. */
export function compressible(contentType: string | undefined): boolean {
  return contentType !== undefined && COMPRESSIBLE.test(contentType);
}

/**
 * The encodings a request's `Accept-Encoding` takes, best first: brotli, then gzip, unless it refuses one (`q=0`) or
 * weighs gzip higher; `*` takes any. Empty for the plain bytes only.
 */
export function acceptedEncodings(header: string | readonly string[] | undefined): Encoding[] {
  if (header === undefined) return [];
  const weights = new Map<string, number>();
  for (const part of (typeof header === 'string' ? header : header.join(',')).split(',')) {
    const [raw = '', ...params] = part.toLowerCase().split(';');
    const name = raw.trim();
    if (name === '') continue;
    const q = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
    const weight = q === undefined ? 1 : Number(q.slice(2));
    weights.set(name, Number.isFinite(weight) ? weight : 0);
  }
  const weightOf = (encoding: Encoding): number => weights.get(encoding) ?? weights.get('*') ?? 0;
  // a stable sort: equal weights keep the hub's order (brotli first)
  return PREFERRED.filter((encoding) => weightOf(encoding) > 0).sort((x, y) => weightOf(y) - weightOf(x));
}

/** The encoding to answer in (`acceptedEncodings`' best), or undefined for the plain bytes. */
export function acceptedEncoding(header: string | readonly string[] | undefined): Encoding | undefined {
  return acceptedEncodings(header)[0];
}

/**
 * A stream that compresses in an encoding. `live` flushes after every write, so an answer that arrives in pieces (a
 * long poll, a stream of JSON) reaches the browser as each piece does; otherwise it compresses harder (a file).
 */
export function compressor(encoding: Encoding, live: boolean): Transform {
  if (encoding === 'br') {
    return createBrotliCompress({
      ...(live ? { flush: constants.BROTLI_OPERATION_FLUSH } : {}),
      params: { [constants.BROTLI_PARAM_QUALITY]: live ? 4 : 6, [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT },
    });
  }
  return createGzip({ level: 6, ...(live ? { flush: constants.Z_SYNC_FLUSH } : {}) });
}

/** Whether an answer with these headers may be compressed as it goes out. */
export function mayCompress(method: string | undefined, status: number, headers: { get(name: string): string | null }): boolean {
  if (method === 'HEAD' || status < 200 || status === 204 || status === 206 || status === 304) return false;
  if (headers.get('content-encoding') !== null || headers.get('content-range') !== null) return false;
  if (/\bno-transform\b/i.test(headers.get('cache-control') ?? '')) return false;
  const length = headers.get('content-length');
  if (length !== null && Number(length) < MIN_COMPRESS) return false;
  return compressible(headers.get('content-type') ?? undefined);
}

/** Add `Accept-Encoding` to a `Vary` header's value. */
export function withVary(vary: string | null | undefined): string {
  if (vary === null || vary === undefined || vary.trim() === '') return 'Accept-Encoding';
  if (vary.split(',').some((v) => { const name = v.trim().toLowerCase(); return name === 'accept-encoding' || name === '*'; })) return vary;
  return `${vary}, Accept-Encoding`;
}

/** A fetch handler: the web API's server, the hub MCPs. */
export interface FetchHandler {
  fetch(request: Request): Promise<Response>;
}

/** Resolve when a stream takes more writes, or is closed (cancelled). */
function drained(stream: Transform): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => { stream.off('drain', done); stream.off('close', done); resolve(); };
    stream.once('drain', done);
    stream.once('close', done);
  });
}

/**
 * A body compressed as it streams: each piece is compressed and flushed as it arrives, reading on only as fast as the
 * browser takes the compressed bytes. The browser going away (the stream cancelled) cancels the body too.
 */
export function compressedStream(body: ReadableStream<Uint8Array>, encoding: Encoding): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const out = compressor(encoding, true);
  const pump = async (): Promise<void> => {
    try {
      for (let read = await reader.read(); !read.done; read = await reader.read()) {
        if (!out.write(read.value)) await drained(out);
        if (out.destroyed) return;
      }
      out.end();
    } catch (error) {
      out.destroy(error instanceof Error ? error : new Error(String(error)));
    }
  };
  void pump();
  const pieces: AsyncIterator<unknown> = out[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await pieces.next();
      if (next.done === true) { controller.close(); return; }
      const piece: unknown = next.value;
      if (piece instanceof Uint8Array) controller.enqueue(piece);
    },
    async cancel(reason) {
      out.destroy();
      await reader.cancel(reason);
    },
  });
}

/** A stream of some pieces already read, then the rest of a reader's. */
function rejoined(head: readonly Uint8Array[], reader: ReadableStreamDefaultReader<Uint8Array>): ReadableStream<Uint8Array> {
  const queued = [...head];
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = queued.shift();
      if (next !== undefined) { controller.enqueue(next); return; }
      const read = await reader.read();
      if (read.done) controller.close(); else controller.enqueue(read.value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

/**
 * A fetch `Response` compressed for a request, or the same response when it can't or needn't be. A JSON answer that
 * doesn't give its length is read up to `MIN_COMPRESS` bytes first (a JSON answer is one document, made at once), so a
 * small one goes plain.
 */
export async function compressResponse(request: Pick<Request, 'method' | 'headers'>, response: Response): Promise<Response> {
  const encoding = acceptedEncoding(request.headers.get('accept-encoding') ?? undefined);
  const original = response.body;
  if (original === null) return response;
  let body: ReadableStream<Uint8Array> = original;
  const type = response.headers.get('content-type') ?? undefined;
  const headers = new Headers(response.headers);
  // an answer that could have been compressed says so even when it isn't, so a cache doesn't give it to the other kind
  if (compressible(type)) headers.set('vary', withVary(headers.get('vary')));
  let compressing = encoding !== undefined && mayCompress(request.method, response.status, response.headers);
  if (compressing && headers.get('content-length') === null && /^application\/json\b/i.test(type ?? '')) {
    const reader = body.getReader();
    const head: Uint8Array[] = [];
    let size = 0;
    let done = false;
    while (size < MIN_COMPRESS) {
      const read = await reader.read();
      if (read.done) { done = true; break; }
      head.push(read.value);
      size += read.value.length;
    }
    if (done && size < MIN_COMPRESS) compressing = false;
    body = rejoined(head, reader);
  }
  if (!compressing || encoding === undefined) {
    return body === original && headers.get('vary') === response.headers.get('vary')
      ? response
      : new Response(body, { status: response.status, statusText: response.statusText, headers });
  }
  headers.delete('content-length');
  headers.set('content-encoding', encoding);
  // a strong validator names these bytes, and the compressed ones are others
  const etag = headers.get('etag');
  if (etag !== null && !etag.startsWith('W/')) headers.set('etag', `W/${etag}`);
  return new Response(compressedStream(body, encoding), { status: response.status, statusText: response.statusText, headers });
}

/** A fetch handler whose answers go compressed when the request takes it (`compressResponse`). */
export function compressing<H extends FetchHandler>(handler: H): FetchHandler {
  return { fetch: async (request) => compressResponse(request, await handler.fetch(request)) };
}

/** The encodings a Node request takes, best first (`acceptedEncodings`). */
export function requestEncodings(headers: IncomingHttpHeaders): Encoding[] {
  return acceptedEncodings(headers['accept-encoding']);
}

/** The file extension of a copy compressed in an encoding, as the web app's build writes it. */
export const ENCODED_EXTENSION: Readonly<Record<Encoding, string>> = { br: '.br', gzip: '.gz' };

/** Bytes compressed in an encoding at once (a small answer made per request: the app page, the install manifest). */
export function compressBytes(bytes: Buffer, encoding: Encoding): Buffer {
  return encoding === 'br'
    ? brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 5, [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT, [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length } })
    : gzipSync(bytes, { level: 6 });
}
