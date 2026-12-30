/**
 * `PageLoader`'s failures: a page picture of a URL that isn't one, a browser that times out or fails taking it, a
 * fetch whose parsing times out or fails, and a crawl's fetch handed something that isn't a web URL.
 */
import { createDefaultResourceRegistry } from '@aeye/resources/default';
import type { ResourceRegistry } from '@aeye/resources';
import { describe, expect, it } from 'vitest';
import type { FetchSettings } from './index.ts';
import { PageLoader } from './loader.ts';
import { WebProblem } from './problem.ts';
import { PageTabs, type Renderers } from './renderer.ts';
import { PUBLIC_DNS, pinnedTo, fakeLauncher, html, scriptedFetch, tableLookup } from './testing.ts';

const settings: FetchSettings = { render: 'never', allowPrivate: false, maxBytes: 1_000_000, timeout: 2_000 };
const shot = { width: 400, height: 300, fullPage: false, scale: 1 };
const timeoutError = () => Object.assign(new Error('timed out'), { name: 'TimeoutError' });

/** A loader whose shots do what `screenshot` says, over `registry`. */
function loaderWith(screenshot: Renderers['screenshot'], registry: ResourceRegistry = createDefaultResourceRegistry()) {
  const tabs = new PageTabs({ launch: fakeLauncher(() => Promise.reject(new Error('no loads'))), concurrency: 1, timeout: 1_000, idle: 0, userAgent: 'test' });
  const renderers: Renderers = { renderer: (guard) => tabs.renderer(guard), draw: (request) => tabs.draw(request), screenshot, close: () => tabs.close() };
  const fetchFn = scriptedFetch({ 'https://example.com/': () => html('<title>T</title><p>hi</p>') });
  return new PageLoader({ registry, connect: pinnedTo(fetchFn), lookup: tableLookup(PUBLIC_DNS), renderers, redirects: 5, userAgent: 'test' });
}

async function problemOf(work: Promise<unknown>): Promise<string> {
  try {
    await work;
    return 'none';
  } catch (error) {
    return error instanceof WebProblem ? `${error.code}: ${error.message}` : `threw ${String(error)}`;
  }
}

describe('PageLoader.screenshot', () => {
  it('refuses a URL that isn\'t one before opening anything', async () => {
    let asked = 0;
    const loader = loaderWith(() => { asked += 1; return Promise.reject(new Error('never')); });
    expect(await problemOf(loader.screenshot('ftp://example.com/x', settings, shot))).toBe('bad-url: "ftp://example.com/x" isn\'t an http or https URL.');
    expect(asked).toBe(0);
  });

  it('names a timeout and any other browser failure, and passes a WebProblem and an abort through', async () => {
    expect(await problemOf(loaderWith(() => Promise.reject(timeoutError())).screenshot('https://example.com/', settings, shot))).toBe('timeout: https://example.com/ took longer than 2000 ms.');
    expect(await problemOf(loaderWith(() => Promise.reject(new Error('crashed'))).screenshot('https://example.com/', settings, shot))).toBe("render-failed: Couldn't take a picture of https://example.com/: crashed");
    expect(await problemOf(loaderWith(() => Promise.reject(new WebProblem('robots', 'refused'))).screenshot('https://example.com/', settings, shot))).toBe('robots: refused');
    const aborted = Object.assign(new Error('stop'), { name: 'AbortError' });
    await expect(loaderWith(() => Promise.reject(aborted)).screenshot('https://example.com/', settings, shot)).rejects.toBe(aborted);
  });
});

describe('PageLoader.fetch', () => {
  /** A registry each of whose methods throws `error`. */
  const throwing = (error: Error): ResourceRegistry => new Proxy(createDefaultResourceRegistry(), { get: () => () => { throw error; } });

  it('names a timeout and any other failure past the fetch itself', async () => {
    const never = loaderWith(() => Promise.reject(new Error('never')), throwing(timeoutError()));
    expect(await problemOf(never.fetch('https://example.com/', settings))).toBe('timeout: https://example.com/ took longer than 2000 ms.');
    const broken = loaderWith(() => Promise.reject(new Error('never')), throwing(new Error('parser broke')));
    expect(await problemOf(broken.fetch('https://example.com/', settings))).toBe("network: Couldn't fetch https://example.com/: parser broke");
  });
});

describe('PageLoader.crawling', () => {
  it('hands a link that isn\'t a web URL to the guarded fetch as it is, without the before hook', async () => {
    const before: string[] = [];
    const { options } = loaderWith(() => Promise.reject(new Error('never'))).crawling(settings, new AbortController().signal, (url) => { before.push(url.href); return Promise.resolve(); }, () => undefined);
    await expect(options.fetch?.('ftp://example.com/x', {})).rejects.toThrow();
    expect(before).toEqual([]);
    const response = await options.fetch?.('https://example.com/#top', {});
    expect(response?.status).toBe(200);
    expect(before).toEqual(['https://example.com/']);
  });
});
