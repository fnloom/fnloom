/**
 * `web/render`: a page of another system's (the artifacts system's Mermaid diagrams) drawn in a fresh tab whose proxy
 * refuses every connection, with Mermaid put in from this system's own copy, stopped at its time limit, and given back
 * as SVG markup or base64 PNG/PDF with what its console said.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDefaultResourceRegistry } from '@aeye/resources/default';
import type { Json, OutcomeWire } from '@fnloom/core';
import { NodeFiles, serve, type RunningSystem } from '@fnloom/sdk/server';
import { FakeHub } from '@fnloom/sdk/server/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { web } from '../shared/index.ts';
import { webEnv } from './env.ts';
import { createWebImpl } from './impl.ts';
import { PageLoader } from './loader.ts';
import { WebProblem } from './problem.ts';
import { PageTabs, drawOn, pageOnly, type DrawPage } from './renderer.ts';
import { scriptOf, withScripts } from './scripts.ts';
import { FakeSearch, PUBLIC_DNS, fakeLauncher, scriptedFetch, tableLookup, pinnedTo } from './testing.ts';

const settings = { ...webEnv.parse(), WEB_DRAW_TIMEOUT: 2_000, WEB_DRAW_TIMEOUT_MAX: 3_000 };

function done(outcome: OutcomeWire): Json {
  if (outcome.status !== 'done') { throw new Error(`expected done, got ${JSON.stringify(outcome)}`); }
  return outcome.result;
}

describe('the libraries a page gets', () => {
  it('puts scripts first in the head, or wraps a fragment, closing them off safely', async () => {
    const read = () => Promise.resolve('var x = "</script>";');
    expect(await withScripts('<p>hi</p>', [], read)).toBe('<p>hi</p>');
    expect(await withScripts('<html><head><title>T</title></head></html>', ['mermaid'], read)).toBe('<html><head><script>var x = "<\\/script>";</script><title>T</title></head></html>');
    expect(await withScripts('<p>hi</p>', ['mermaid', 'mermaid'], read)).toBe('<!doctype html><html><head><meta charset="utf-8"><script>var x = "<\\/script>";</script></head><body><p>hi</p></body></html>');
    expect(await scriptOf('mermaid')).toContain('mermaid');
  });
});

describe('drawing pages in tabs', () => {
  it('draws in a fresh tab whose proxy refuses everything, and closes it', async () => {
    const launch = fakeLauncher(() => Promise.reject(new Error('no loads')));
    const tabs = new PageTabs({ launch, concurrency: 1, timeout: 1_000, idle: 0, userAgent: 'test' });
    const drawn = await tabs.draw({ html: '<svg/>', width: 300, height: 200, format: 'svg', scale: 2, timeout: 1_000 });
    expect(drawn).toEqual({ svg: '<svg/>', width: 300, height: 200, console: [] });
    const browser = launch.browsers[0];
    expect(browser?.networks[0]?.proxy).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(browser?.openTabs).toBe(0);
    await tabs.close();
  });

  it('stops a page at its time limit, and names what went wrong', async () => {
    const launch = fakeLauncher(() => Promise.reject(new Error('no loads')));
    const tabs = new PageTabs({ launch, concurrency: 1, timeout: 1_000, idle: 0, userAgent: 'test' });
    await tabs.draw({ html: 'x', width: 300, height: 200, format: 'png', scale: 1, timeout: 50 });
    const browser = launch.browsers[0];
    if (browser === undefined) { throw new Error('no browser'); }
    browser.drawScript = () => new Promise(() => undefined);
    await expect(tabs.draw({ html: 'x', width: 300, height: 200, format: 'png', scale: 1, timeout: 50 })).rejects.toThrow(/took longer than 0 s/);
    expect(browser.openTabs).toBe(0);
    browser.drawScript = () => Promise.reject(new Error('Nothing on the page matches svg.'));
    const failed = await tabs.draw({ html: 'x', width: 300, height: 200, format: 'svg', scale: 1, timeout: 1_000 }).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(WebProblem);
    expect(String(failed)).toMatch(/couldn't draw the page: Nothing on the page matches svg/);
    const aborted = new AbortController();
    aborted.abort();
    await expect(tabs.draw({ html: 'x', width: 300, height: 200, format: 'svg', scale: 1, timeout: 1_000 }, aborted.signal)).rejects.toThrow();
  });
});

describe('the steps of a draw', () => {
  /** A page that answers each step and records them. */
  function fakePage(over: Partial<DrawPage> = {}): DrawPage & { steps: string[]; say?: (kind: string, text: string) => void } {
    const steps: string[] = [];
    const page: DrawPage & { steps: string[]; say?: (kind: string, text: string) => void } = {
      steps,
      heard: (said) => { page.say = said; },
      shutOff: () => { steps.push('shut off'); return Promise.resolve(); },
      load: (html, viewport) => { steps.push(`load ${html} ${String(viewport.deviceScaleFactor)}`); page.say?.('warning', 'w'); page.say?.('log', 'quiet'); page.say?.('error', 'x'.repeat(600)); return Promise.resolve(); },
      waitFor: (selector) => { steps.push(`wait ${selector}`); return Promise.resolve(); },
      markup: (selector) => Promise.resolve(`<svg id="${selector}"/>`),
      box: (selector) => Promise.resolve(selector === 'none' ? undefined : { width: 120, height: 40 }),
      pdf: () => Promise.resolve(new Uint8Array([37])),
      shot: (selector) => Promise.resolve(selector === 'missing' ? undefined : new Uint8Array([1])),
      size: () => Promise.resolve({ width: 300, height: 900 }),
      ...over,
    };
    return page;
  }
  const base = { html: '<p>x</p>', width: 800, height: 600, scale: 2, timeout: 1_000 };

  it('shuts the network off before loading, waits when asked, and keeps only errors and warnings, cut short', async () => {
    const page = fakePage();
    const svg = await drawOn(page, { ...base, format: 'svg', waitFor: 'body[data-done]' });
    expect(page.steps).toEqual(['shut off', 'load <p>x</p> 1', 'wait body[data-done]']);
    expect(svg).toMatchObject({ svg: '<svg id="svg"/>', width: 120, height: 40 });
    expect(svg.console.map((text) => text.length)).toEqual([1, 500]);
    expect(await drawOn(fakePage(), { ...base, format: 'svg', selector: 'none' })).toMatchObject({ width: 800, height: 600 });
  });

  it('prints a PDF, and shoots an element or the whole page at its scale', async () => {
    expect(await drawOn(fakePage(), { ...base, format: 'pdf' })).toMatchObject({ bytes: new Uint8Array([37]), width: 800 });
    expect(await drawOn(fakePage(), { ...base, format: 'png', selector: 'svg' })).toMatchObject({ width: 240, height: 80 });
    const whole = fakePage();
    expect(await drawOn(whole, { ...base, format: 'png' })).toMatchObject({ width: 600, height: 1800 });
    expect(whole.steps[1]).toBe('load <p>x</p> 2');
    await expect(drawOn(fakePage(), { ...base, format: 'png', selector: 'missing' })).rejects.toThrow(/Nothing on the page matches missing/);
    expect(pageOnly('data:image/png;base64,AA')).toBe(true);
    expect(pageOnly('about:blank')).toBe(true);
    expect(pageOnly('https://example.com/')).toBe(false);
  });
});

describe('web/render over the link', () => {
  let state: string;
  let hub: FakeHub;
  let running: RunningSystem<'web'> | undefined;
  let launch: ReturnType<typeof fakeLauncher>;

  beforeEach(async () => {
    state = await mkdtemp(join(tmpdir(), 'harness-web-render-'));
    launch = fakeLauncher(() => Promise.reject(new Error('no loads')));
    const renderers = new PageTabs({ launch, concurrency: 1, timeout: 1_000, idle: 0, userAgent: 'test' });
    const server = createWebImpl({
      settings, search: new FakeSearch({ results: [] }), renderers, now: () => 1,
      pages: new PageLoader({ registry: createDefaultResourceRegistry(), connect: pinnedTo(scriptedFetch({})), lookup: tableLookup(PUBLIC_DNS), renderers, redirects: 5, userAgent: 'test' }),
    });
    hub = new FakeHub({ config: {} });
    running = await serve(web, server.impl, { hub: 'ws://hub.test/link', state, version: '0.0.0', files: NodeFiles.at(state) }, hub.host());
    await running.ready();
  });
  afterEach(async () => {
    await running?.stop();
    running = undefined;
    await rm(state, { recursive: true, force: true });
  });

  it('draws SVG with Mermaid put in, and PNG as base64 with the console, within the system\'s time limit', async () => {
    const svg = done(await hub.run('web/render', { html: '<pre class="mermaid">flowchart LR</pre>', width: 800, format: 'svg', selector: 'pre svg', waitFor: 'body[data-done]', scripts: ['mermaid'] }));
    expect(svg).toMatchObject({ format: 'svg', width: 800, height: 800, console: [] });
    const asked = launch.browsers[0]?.draws[0];
    expect(asked).toMatchObject({ selector: 'pre svg', waitFor: 'body[data-done]', timeout: 2_000, scale: 2 });
    expect(asked?.html.indexOf('<script>')).toBeGreaterThan(0);
    const browser = launch.browsers[0];
    if (browser === undefined) { throw new Error('no browser'); }
    browser.drawScript = () => Promise.resolve({ bytes: new Uint8Array([1, 2, 3]), width: 10, height: 20, console: ['an error'] });
    const png = done(await hub.run('web/render', { html: '<p>x</p>', width: 400, height: 300, format: 'png', scale: 1, timeout: 60_000 }));
    expect(png).toEqual({ format: 'png', data: 'AQID', width: 10, height: 20, console: ['an error'] });
    expect(browser.draws[1]).toMatchObject({ timeout: 3_000, height: 300, scale: 1 });
  });

  it('fails as the browser failed', async () => {
    await hub.run('web/render', { html: 'x', width: 400, format: 'svg' });
    const browser = launch.browsers[0];
    if (browser === undefined) { throw new Error('no browser'); }
    browser.drawScript = () => Promise.reject(new Error('Nothing on the page matches svg.'));
    expect(await hub.run('web/render', { html: 'x', width: 400, format: 'svg' })).toMatchObject({ status: 'failed', error: { code: 'render-failed' } });
  });
});
