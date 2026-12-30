/**
 * `web/screenshot`: a picture of a real page, taken in a fresh tab whose every request and connection pass the same
 * address guard as a fetch (its pictures and fonts load, video and live connections don't), at the window asked,
 * kept as a hub resource beside the site's pages, and given back with its size, title and final URL.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDefaultResourceRegistry } from '@aeye/resources/default';
import { Json, ResourceRecord, type OutcomeWire, type RunSettled } from '@fnloom/core';
import { NodeFiles, serve, type RunningSystem } from '@fnloom/sdk/server';
import { FakeHub } from '@fnloom/sdk/server/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { web } from '../shared/index.ts';
import { webEnv } from './env.ts';
import { createWebImpl, shotName } from './impl.ts';
import { PageLoader } from './loader.ts';
import { PageTabs, requestFilter, SHOT_BLOCKED_REQUESTS } from './renderer.ts';
import { FakeSearch, PUBLIC_DNS, fakeLauncher, scriptedFetch, tableLookup, pinnedTo } from './testing.ts';
import { AddressGuard } from './guard.ts';

const settings = webEnv.parse();

const ImportArgs = z.object({ path: z.string().optional(), name: z.string().optional() });

function done(outcome: OutcomeWire): Json {
  if (outcome.status !== 'done') { throw new Error(`expected done, got ${JSON.stringify(outcome)}`); }
  return outcome.result;
}

/** The hub's answer to the picture's import: a hub resource under the site's folder. */
function kept(path: string, name: string): RunSettled {
  const uri = `hub://resources/${path}/${name}`;
  return { status: 'done', result: Json.parse(ResourceRecord.parse({ uri, system: 'hub', links: [], seenAt: 1, stat: { uri, name, type: 'file', mime: 'image/png', version: 'v1' } })) };
}

describe('a page picture', () => {
  it('is named for the page and when it was taken', () => {
    const at = Date.UTC(2026, 11, 3, 14, 5);
    expect(shotName(new URL('https://example.com/docs/pricing.html?x=1'), at)).toBe('pricing-20261203-1405.png');
    expect(shotName(new URL('https://example.com/'), at)).toBe('example.com-20261203-1405.png');
    expect(shotName(new URL('https://example.com/a%20b%2Fc'), at)).toBe('a-b-c-20261203-1405.png');
  });

  it('lets the page\'s pictures and fonts load, never video or live connections, each host checked by the guard', async () => {
    const allow = requestFilter(new AddressGuard(tableLookup({ ...PUBLIC_DNS, 'local.test': ['127.0.0.1'] }), false), undefined, SHOT_BLOCKED_REQUESTS);
    expect(await allow('https://cdn.example.com/logo.png', 'image')).toBe(true);
    expect(await allow('https://cdn.example.com/font.woff2', 'font')).toBe(true);
    expect(await allow('https://cdn.example.com/clip.mp4', 'media')).toBe(false);
    expect(await allow('wss://example.com/live', 'websocket')).toBe(false);
    expect(await allow('http://local.test/secret.png', 'image')).toBe(false);
  });
});

describe('web/screenshot over the link', () => {
  let state: string;
  let hub: FakeHub;
  let running: RunningSystem<'web'> | undefined;
  let launch: ReturnType<typeof fakeLauncher>;

  beforeEach(async () => {
    state = await mkdtemp(join(tmpdir(), 'harness-web-shot-'));
    launch = fakeLauncher(() => Promise.reject(new Error('no loads')));
    const renderers = new PageTabs({ launch, concurrency: 1, timeout: 1_000, idle: 0, userAgent: 'test' });
    const server = createWebImpl({
      settings, search: new FakeSearch({ results: [] }), renderers, now: () => Date.UTC(2026, 11, 3, 14, 5),
      pages: new PageLoader({ registry: createDefaultResourceRegistry(), connect: pinnedTo(scriptedFetch({})), lookup: tableLookup({ ...PUBLIC_DNS, 'intranet.test': ['10.0.0.5'] }), renderers, redirects: 5, userAgent: 'test' }),
    });
    hub = new FakeHub({ config: {} });
    hub.onCall = (call): Promise<RunSettled> => {
      const args = ImportArgs.parse(call.args);
      return Promise.resolve(call.fn === 'hub/resource_import' ? kept(args.path ?? 'uploads', args.name ?? 'x.png') : { status: 'failed', error: { class: 'fatal', message: 'no' } });
    };
    running = await serve(web, server.impl, { hub: 'ws://hub.test/link', state, version: '0.0.0', files: NodeFiles.at(state) }, hub.host());
    await running.ready();
  });
  afterEach(async () => {
    await running?.stop();
    running = undefined;
    await rm(state, { recursive: true, force: true });
  });

  it('takes the picture in a guarded tab at the window asked, keeps it beside the site\'s pages, and gives its size and title', async () => {
    const result = done(await hub.run('web/screenshot', { url: 'example.com/pricing', width: 390, height: 844, fullPage: true }));
    expect(result).toEqual({
      uri: 'hub://resources/web/example.com/pictures/pricing-20261203-1405.png', width: 780, height: 1688, title: 'Example', finalUrl: 'https://example.com/pricing',
    });
    const browser = launch.browsers[0];
    expect(browser?.shots[0]).toMatchObject({ url: 'https://example.com/pricing', width: 390, height: 844, fullPage: true, scale: 2 });
    // its every connection goes through the tab's guarded proxy, and the tab is closed after
    expect(browser?.networks[0]?.proxy).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(browser?.openTabs).toBe(0);
    expect(hub.calls.find((call) => call.fn === 'hub/resource_import')?.args).toMatchObject({ name: 'pricing-20261203-1405.png', path: 'web/example.com/pictures', content: { mime: 'image/png' } });
  });

  it('takes a desktop window by default', async () => {
    done(await hub.run('web/screenshot', { url: 'https://example.com/' }));
    expect(launch.browsers[0]?.shots[0]).toMatchObject({ width: 1280, height: 800, fullPage: false });
  });

  it('refuses a private address before the browser opens anything, and a URL that isn\'t one', async () => {
    expect(await hub.run('web/screenshot', { url: 'http://intranet.test/' })).toMatchObject({ status: 'failed' });
    expect(launch.browsers).toHaveLength(0);
    expect(await hub.run('web/screenshot', { url: 'ftp://example.com/x' })).toMatchObject({ status: 'invalid-input' });
  });

  it('fails as the browser failed', async () => {
    done(await hub.run('web/screenshot', { url: 'https://example.com/' }));
    const browser = launch.browsers[0];
    if (browser === undefined) { throw new Error('no browser'); }
    browser.shotScript = () => Promise.reject(new Error('net::ERR_NAME_NOT_RESOLVED'));
    expect(await hub.run('web/screenshot', { url: 'https://example.com/' })).toMatchObject({ status: 'failed', error: { code: 'render-failed' } });
  });
});
