/**
 * Small edges of the web server's parts: a refused or oversized response whose body won't cancel cleanly, Tavily
 * answering with something that isn't JSON (refused or not), and a search page's links with spaces and brackets.
 */
import { describe, expect, it } from 'vitest';
import { AddressGuard } from './guard.ts';
import { guardedFetch } from './http.ts';
import { WebProblem } from './problem.ts';
import { searchPage } from './searches.ts';
import { TavilySearch } from './tavily.ts';
import { PUBLIC_DNS, pinnedTo, scriptedFetch, tableLookup } from './testing.ts';

/** A body whose cancel fails, so the fetch's own cleanup has to swallow it. */
function stubbornBody(): ReadableStream<Uint8Array> {
  return new ReadableStream({ cancel: () => { throw new Error('cannot cancel'); } });
}

async function problemOf(work: Promise<unknown>): Promise<string> {
  try {
    await work;
    return 'none';
  } catch (error) {
    return error instanceof WebProblem ? `${error.code}: ${error.message}` : `threw ${String(error)}`;
  }
}

describe('guardedFetch', () => {
  const guard = new AddressGuard(tableLookup(PUBLIC_DNS), false);

  it('still refuses a failed status or an oversized body when cancelling the body fails', async () => {
    const base = scriptedFetch({
      'https://example.com/gone': () => new Response(stubbornBody(), { status: 410, statusText: 'Gone' }),
      'https://example.com/big': () => new Response(stubbornBody(), { status: 200, headers: { 'content-length': '5000' } }),
    });
    const get = guardedFetch({ connect: pinnedTo(base), guard, redirects: 5, maxBytes: 1_000 });
    expect(await problemOf(get('https://example.com/gone', {}))).toBe('http-status: https://example.com/gone answered 410 Gone.');
    expect(await problemOf(get('https://example.com/big', {}))).toBe('too-large: https://example.com/big is 5000 bytes, over the 1000-byte limit.');
  });
});

describe('TavilySearch', () => {
  const options = { url: 'https://api.tavily.test', timeout: 5_000, limit: 5, snippetChars: 120 };
  const answering = (body: string, status: number, statusText = ''): typeof fetch => () => Promise.resolve(new Response(body, { status, statusText }));

  it('names a refusal by its status text when the body isn\'t JSON', async () => {
    const search = new TavilySearch({ ...options, fetch: answering('<html>busy</html>', 503, 'Service Unavailable') });
    expect(await problemOf(search.search({ query: 'x' }, { key: 'k' }))).toBe('search-busy: Tavily answered 503: Service Unavailable');
    const bare = new TavilySearch({ ...options, fetch: answering('nope', 400) });
    expect(await problemOf(bare.search({ query: 'x' }, { key: 'k' }))).toBe('search-invalid: Tavily answered 400');
  });

  it('calls an answer that isn\'t JSON garbled', async () => {
    const search = new TavilySearch({ ...options, fetch: answering('not json', 200) });
    expect(await problemOf(search.search({ query: 'x' }, { key: 'k' }))).toMatch(/^search-garbled: Tavily's answer wasn't a search response: /);
  });
});

describe('searchPage', () => {
  it('escapes the spaces and brackets in a result\'s link, an unbalanced one too, so the markdown link holds', () => {
    const page = searchPage('wiki', { results: [{ title: 'Go (game)', url: 'https://example.com/wiki/Go (game))', snippet: 'A board game.', score: 1 }] }, '2026-12-12T10:00:00.000Z');
    expect(page.markdown).toContain('## 1. [Go (game)](https://example.com/wiki/Go%20%28game%29%29)');
    expect(page.markdown).toContain('Searched 2026-12-12T10:00:00.000Z. 1 result, best first.');
  });
});
