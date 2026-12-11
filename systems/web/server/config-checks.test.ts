/**
 * The config page's checks: a test search with the key sent, the saved one (for the kept marker) or the machine's,
 * and none at all; the browser drawing a tiny page, or failing to start; and what the machine sets.
 */
import { SECRET_KEPT } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { checkBrowser, testSearch, webMachine } from './config-checks.ts';
import { webEnv } from './env.ts';
import type { Renderers } from './renderer.ts';
import { FakeSearch } from './testing.ts';

const FOUND = { results: [{ title: 'fnloom', url: 'https://fnloom.com/', snippet: 'An agent harness.', score: 0.9 }] };

describe('web’s test search', () => {
  it('searches once with the key sent, the saved one, or the machine’s', async () => {
    const search = new FakeSearch(FOUND);
    expect(await testSearch('tvly-typed', () => undefined, search, { TAVILY_API_KEY: undefined })).toEqual({ ok: true, source: 'config', results: 1, first: 'fnloom' });
    await testSearch(SECRET_KEPT, () => 'tvly-saved', search, { TAVILY_API_KEY: undefined });
    expect((await testSearch(null, () => undefined, search, { TAVILY_API_KEY: 'tvly-machine' })).source).toBe('machine');
    expect(search.asked.map((asked) => [asked.key, asked.args.limit])).toEqual([['tvly-typed', 1], ['tvly-saved', 1], ['tvly-machine', 1]]);
  });

  it('says when there is no key at all, and what Tavily refused', async () => {
    expect(await testSearch(null, () => undefined, new FakeSearch(FOUND), { TAVILY_API_KEY: undefined })).toMatchObject({ ok: false, source: 'none' });
    expect(await testSearch('tvly-bad', () => undefined, new FakeSearch(new Error('Tavily refused the key (401).')), { TAVILY_API_KEY: undefined }))
      .toEqual({ ok: false, source: 'config', results: 0, problem: 'Tavily refused the key (401).' });
  });
});

describe('web’s browser check', () => {
  /** Renderers whose draw resolves, or throws `error`. */
  const renderers = (error?: Error): Renderers => ({
    renderer: () => { throw new Error('unused'); },
    draw: () => (error === undefined ? Promise.resolve({ width: 200, height: 80, console: [] }) : Promise.reject(error)),
    screenshot: () => Promise.reject(new Error('unused')),
    close: () => Promise.resolve(),
  });

  it('draws a tiny page, timed, or says why the browser didn’t start', async () => {
    let at = 1_000;
    const now = () => { at += 400; return at; };
    expect(await checkBrowser(renderers(), { WEB_CHROME: undefined }, now)).toEqual({ ok: true, took: 400, chrome: 'the Chrome puppeteer installed' });
    expect(await checkBrowser(renderers(new Error('Failed to launch the browser process')), { WEB_CHROME: '/usr/bin/chromium' }, now))
      .toEqual({ ok: false, took: 400, chrome: '/usr/bin/chromium', problem: 'Failed to launch the browser process' });
  });

  it('says what the machine sets', () => {
    expect(webMachine(webEnv.parse())).toMatchObject({ render: 'auto', allowPrivate: false, timeout: 30_000, chrome: null });
  });
});
