/**
 * The web implementation over the SDK's link runtime (`FakeHub`), for what `link.test.ts` leaves out: a failed hub
 * call with no code, a page source failing for a reason of its own (or because the run ran out of time), the config
 * page's actions (the saved key for the kept marker, the browser check, the machine's settings) and a mention's hover.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SECRET_KEPT, mintId, type Json, type RunSettled } from '@fnloom/core';
import { serve, type RunningSystem } from '@fnloom/sdk/server';
import { FakeHub, TEST_USER } from '@fnloom/sdk/server/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { web } from '../shared/index.ts';
import { webEnv } from './env.ts';
import { createWebImpl, READ_FAILED_NOTE } from './impl.ts';
import type { FetchedPage, PageSource } from './index.ts';
import { PageTabs } from './renderer.ts';
import { FakePages, FakeSearch, fakeLauncher, fetchedPage } from './testing.ts';
import { RunUploads } from './uploads.ts';

const settings = { ...webEnv.parse(), TAVILY_API_KEY: undefined, WEB_CHROME: '/opt/chrome' };

/** A page source whose fetch waits for the run's signal, then fails as a dropped socket would. */
class StalledPages extends FakePages {
  override fetch(_url: string, _settings: unknown, signal?: AbortSignal): Promise<FetchedPage> {
    return new Promise((_resolve, reject) => { signal?.addEventListener('abort', () => { reject(new Error('socket closed')); }); });
  }
}

describe('web over the link, its edges', () => {
  let state: string;
  let hub: FakeHub;
  let search: FakeSearch;
  let launch: ReturnType<typeof fakeLauncher>;
  let running: RunningSystem<'web'> | undefined;

  async function start(pages: PageSource, config: object = {}): Promise<void> {
    const renderers = new PageTabs({ launch, concurrency: 1, timeout: 1_000, idle: 0, userAgent: 'test' });
    const uploads = new RunUploads(state);
    const server = createWebImpl({ settings, search, pages, uploads, renderers, now: () => 1_000 });
    hub = new FakeHub({ config });
    running = await serve(web, server.impl, { hub: 'ws://hub.test/link', state, version: '0.0.0', files: uploads.factory }, hub.host());
    await running.ready();
  }

  const action = async (name: string, input: Json): Promise<unknown> => (await hub.peer().call('configAction', { action: name, input, actor: TEST_USER.id })).result;

  beforeEach(async () => {
    state = await mkdtemp(join(tmpdir(), 'harness-web-edges-'));
    search = new FakeSearch({ results: [{ title: 'fnloom', url: 'https://fnloom.com/', snippet: 'x', score: 1 }] });
    launch = fakeLauncher(() => Promise.reject(new Error('no loads')));
  });
  afterEach(async () => {
    await running?.stop();
    running = undefined;
    await rm(state, { recursive: true, force: true });
  });

  it('fails a read as the hub\'s call failed, with no code when it gave none', async () => {
    await start(new FakePages(fetchedPage()));
    hub.onCall = (): Promise<RunSettled> => Promise.resolve({ status: 'failed', error: { class: 'retry', message: 'The store is down.' } });
    const outcome = await hub.run('web/read', { url: 'https://example.com/' });
    expect(outcome).toMatchObject({ status: 'failed', error: { class: 'retry', message: `The store is down. ${READ_FAILED_NOTE}` } });
    expect(JSON.stringify(outcome)).not.toContain('"code"');
  });

  it('ends a read whose page source failed because the run\'s deadline ended it', async () => {
    await start(new StalledPages(fetchedPage()));
    const outcome = await hub.run('web/read', { url: 'https://example.com/' }, { deadline: Date.now() + 50 });
    // the read gives the abort back as a cancel; the runtime reports the run as past its deadline
    expect(outcome).toMatchObject({ status: 'failed', error: { class: 'retry', code: 'timeout' } });
  });

  it('lets a page source\'s own error through to the runtime rather than calling it a page failure', async () => {
    await start(new FakePages(new Error('a bug')));
    const outcome = await hub.run('web/read', { url: 'https://example.com/' });
    expect(outcome.status).toBe('failed');
    expect(JSON.stringify(outcome)).not.toContain(READ_FAILED_NOTE);
  });

  it('tests a search with the saved key for the kept marker, and says no key without one', async () => {
    await start(new FakePages(fetchedPage()), { tavilyKey: 'tvly-saved' });
    expect(await action('test_search', { key: SECRET_KEPT })).toMatchObject({ ok: true, source: 'config', results: 1, first: 'fnloom' });
    expect(search.asked.map((asked) => asked.key)).toEqual(['tvly-saved']);
    expect(await action('test_search', { key: null })).toMatchObject({ ok: false, source: 'none' });
  });

  it('checks the browser by drawing a tiny page, and says what the machine sets', async () => {
    await start(new FakePages(fetchedPage()));
    expect(await action('check_browser', {})).toEqual({ ok: true, took: 0, chrome: '/opt/chrome' });
    expect(launch.browsers[0]?.draws.map((draw) => draw.html)).toEqual(['<p>fnloom</p>']);
    expect(await action('machine', {})).toMatchObject({ searchKey: false, render: settings.WEB_RENDER, chrome: '/opt/chrome' });
  });

  it('hovers no card for a typed address that isn\'t one', async () => {
    await start(new FakePages(fetchedPage()));
    const time = { now: 0, timeZone: 'UTC', local: '1970-01-01T00:00:00Z' };
    const hover = await hub.peer().call('mentionHover', { session: mintId('session'), actor: TEST_USER.id, user: TEST_USER, time, provider: 'pages', target: { url: 'not a url' } });
    expect(hover.hover).toBeUndefined();
  });
});
