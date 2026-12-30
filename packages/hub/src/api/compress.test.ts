import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { acceptedEncodings, compressBytes, compressedStream, compressible, compressResponse, mayCompress, MIN_COMPRESS, withVary } from './compress.ts';

/** A JSON text over the size worth compressing. */
const BIG = JSON.stringify({ rows: Array.from({ length: 200 }, (_, i) => ({ id: i, name: `row ${String(i)}` })) });

/** A request taking these encodings. */
function asking(acceptEncoding?: string, method = 'GET'): Pick<Request, 'method' | 'headers'> {
  return { method, headers: new Headers(acceptEncoding === undefined ? {} : { 'accept-encoding': acceptEncoding }) };
}

/** A stream of these pieces, one after another. */
function piecesOf(...pieces: string[]): ReadableStream<Uint8Array> {
  const queue = pieces.map((p) => new TextEncoder().encode(p));
  return new ReadableStream({ pull(controller) { const next = queue.shift(); if (next === undefined) controller.close(); else controller.enqueue(next); } });
}

describe('acceptedEncodings', () => {
  it('takes brotli before gzip, honours q values and *, and refuses with q=0', () => {
    expect(acceptedEncodings('gzip, deflate, br')).toEqual(['br', 'gzip']);
    expect(acceptedEncodings('gzip, deflate')).toEqual(['gzip']);
    expect(acceptedEncodings('br;q=0.5, gzip;q=1.0')).toEqual(['gzip', 'br']);
    expect(acceptedEncodings('br;q=0, gzip')).toEqual(['gzip']);
    expect(acceptedEncodings('*')).toEqual(['br', 'gzip']);
    expect(acceptedEncodings('*;q=0, gzip')).toEqual(['gzip']);
    expect(acceptedEncodings('identity')).toEqual([]);
    expect(acceptedEncodings('')).toEqual([]);
    expect(acceptedEncodings(undefined)).toEqual([]);
    expect(acceptedEncodings(['gzip', 'br'])).toEqual(['br', 'gzip']);
    expect(acceptedEncodings('BR ; Q=0.9 , gzip;q=nonsense')).toEqual(['br']);
  });
});

describe('what is compressed', () => {
  it('compresses text, JSON, scripts, styles and SVG, never pictures, archives or fonts', () => {
    for (const type of ['application/json; charset=utf-8', 'text/html', 'text/javascript', 'text/css', 'image/svg+xml', 'application/manifest+json', 'application/problem+json']) {
      expect(compressible(type), type).toBe(true);
    }
    for (const type of ['image/png', 'application/zip', 'font/woff2', 'application/pdf', 'application/octet-stream', 'video/mp4', undefined]) {
      expect(compressible(type), String(type)).toBe(false);
    }
  });

  it('never compresses a partial, encoded, empty, small or no-transform answer, or a HEAD', () => {
    const json = (extra: Record<string, string> = {}) => new Headers({ 'content-type': 'application/json', ...extra });
    expect(mayCompress('GET', 200, json())).toBe(true);
    expect(mayCompress('HEAD', 200, json())).toBe(false);
    for (const status of [204, 206, 304, 101]) expect(mayCompress('GET', status, json()), String(status)).toBe(false);
    expect(mayCompress('GET', 200, json({ 'content-encoding': 'gzip' }))).toBe(false);
    expect(mayCompress('GET', 200, json({ 'content-range': 'bytes 0-9/100' }))).toBe(false);
    expect(mayCompress('GET', 200, json({ 'cache-control': 'private, no-transform' }))).toBe(false);
    expect(mayCompress('GET', 200, json({ 'content-length': String(MIN_COMPRESS - 1) }))).toBe(false);
    expect(mayCompress('GET', 200, json({ 'content-length': String(MIN_COMPRESS) }))).toBe(true);
    expect(mayCompress('GET', 404, json())).toBe(true);
  });

  it('adds Accept-Encoding to Vary once', () => {
    expect(withVary(null)).toBe('Accept-Encoding');
    expect(withVary('Origin')).toBe('Origin, Accept-Encoding');
    expect(withVary('origin, accept-encoding')).toBe('origin, accept-encoding');
    expect(withVary('*')).toBe('*');
  });
});

describe('compressResponse', () => {
  it('compresses a large JSON answer in the best encoding taken, without its length, its tag made weak', async () => {
    const res = await compressResponse(asking('gzip, br'), new Response(BIG, { headers: { 'content-type': 'application/json', etag: '"v1"', vary: 'Origin' } }));
    expect(res.headers.get('content-encoding')).toBe('br');
    expect(res.headers.get('content-length')).toBeNull();
    expect(res.headers.get('vary')).toBe('Origin, Accept-Encoding');
    expect(res.headers.get('etag')).toBe('W/"v1"');
    const bytes = Buffer.from(await res.arrayBuffer());
    expect(brotliDecompressSync(bytes).toString('utf8')).toBe(BIG);
    const gz = await compressResponse(asking('gzip'), new Response(BIG, { headers: { 'content-type': 'application/json' } }));
    expect(gz.headers.get('content-encoding')).toBe('gzip');
    expect(gunzipSync(Buffer.from(await gz.arrayBuffer())).toString('utf8')).toBe(BIG);
  });

  it('sends a small JSON answer of unknown length plain, read whole first, and says it varies', async () => {
    const res = await compressResponse(asking('br'), new Response(piecesOf('{"a":', '1}'), { headers: { 'content-type': 'application/json' } }));
    expect(res.headers.get('content-encoding')).toBeNull();
    expect(res.headers.get('vary')).toBe('Accept-Encoding');
    expect(await res.text()).toBe('{"a":1}');
  });

  it('compresses a JSON answer that arrives in pieces, once they pass the size worth it', async () => {
    const half = BIG.slice(0, 600);
    const res = await compressResponse(asking('gzip'), new Response(piecesOf(half, BIG.slice(600)), { headers: { 'content-type': 'application/json' } }));
    expect(res.headers.get('content-encoding')).toBe('gzip');
    expect(gunzipSync(Buffer.from(await res.arrayBuffer())).toString('utf8')).toBe(BIG);
  });

  it('leaves alone what the browser does not take, pictures, a HEAD and an answer with no body', async () => {
    const plain = new Response(BIG, { headers: { 'content-type': 'application/json' } });
    const kept = await compressResponse(asking(undefined), plain);
    expect(kept.headers.get('content-encoding')).toBeNull();
    expect(await kept.text()).toBe(BIG);
    const picture = new Response(new Uint8Array(5000), { headers: { 'content-type': 'image/png' } });
    expect(await compressResponse(asking('br'), picture)).toBe(picture);
    const head = await compressResponse(asking('br', 'HEAD'), new Response(BIG, { headers: { 'content-type': 'application/json' } }));
    expect(head.headers.get('content-encoding')).toBeNull();
    const empty = new Response(null, { status: 204 });
    expect(await compressResponse(asking('br'), empty)).toBe(empty);
  });
});

describe('compressedStream', () => {
  it('sends each piece as it arrives (flushed), so a stream of events is not held back', async () => {
    let push: ((text: string) => void) | undefined;
    let end: (() => void) | undefined;
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        push = (text) => { controller.enqueue(new TextEncoder().encode(text)); };
        end = () => { controller.close(); };
      },
    });
    const reader = compressedStream(source, 'gzip').getReader();
    push?.('data: first\n\n');
    const first = await reader.read();
    // the first event decodes alone, before the stream ends
    const got = gunzipSync(Buffer.from(first.value ?? new Uint8Array()), { finishFlush: 2 /* Z_SYNC_FLUSH */ }).toString('utf8');
    expect(got).toBe('data: first\n\n');
    end?.();
    for (let read = await reader.read(); !read.done; read = await reader.read()) { /* the rest */ }
  });

  it('cancels the answer\'s own body when the browser goes away', async () => {
    let cancelled: unknown;
    const source = new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(new TextEncoder().encode('x'.repeat(2000))); },
      cancel(reason) { cancelled = reason ?? 'cancelled'; },
    });
    const stream = compressedStream(source, 'br');
    const reader = stream.getReader();
    await reader.read();
    await reader.cancel('gone');
    expect(cancelled).toBe('gone');
  });
});

describe('compressBytes', () => {
  it('compresses a whole answer at once in either encoding', () => {
    const bytes = Buffer.from(BIG);
    expect(brotliDecompressSync(compressBytes(bytes, 'br')).toString('utf8')).toBe(BIG);
    expect(gunzipSync(compressBytes(bytes, 'gzip')).toString('utf8')).toBe(BIG);
  });
});
