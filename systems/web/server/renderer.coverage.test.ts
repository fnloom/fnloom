/**
 * `PageTabs`' less travelled paths: how many pages are busy and waiting, a tab that won't open (its proxy is still
 * closed), a picture that fails or is cancelled, a browser that failed to start being closed, and renders that
 * wait on a browser another render replaced.
 */
import { describe, expect, it } from 'vitest';
import { AddressGuard } from './guard.ts';
import { WebProblem } from './problem.ts';
import { PageTabs, type LaunchBrowser } from './renderer.ts';
import { FakeBrowser, PUBLIC_DNS, fakeLauncher, tableLookup } from './testing.ts';

const guard = new AddressGuard(tableLookup(PUBLIC_DNS), false);
const options = { concurrency: 1, timeout: 1_000, idle: 0, userAgent: 'agent/1' };
const shot = { url: 'https://example.com/', width: 400, height: 300, fullPage: false, scale: 1 };
const draw = { html: '<svg/>', width: 300, height: 200, format: 'svg' as const, scale: 1, timeout: 1_000 };
const noLoads = () => Promise.reject(new Error('no loads'));

/** A launcher whose browsers refuse to open a tab. */
function unopenable(): LaunchBrowser & { opened: number } {
  const launch = Object.assign(() => {
    const browser = new FakeBrowser(noLoads);
    browser.open = () => { launch.opened += 1; return Promise.reject(new Error('no more tabs')); };
    return Promise.resolve(browser);
  }, { opened: 0 });
  return launch;
}

describe('PageTabs', () => {
  it('counts the pages rendering and waiting', async () => {
    let release: () => void = () => undefined;
    const launch = fakeLauncher(noLoads);
    const tabs = new PageTabs({ launch, ...options });
    expect(tabs.load).toEqual({ busy: 0, waiting: 0 });
    const first = tabs.draw(draw);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const browser = launch.browsers[0];
    if (browser === undefined) { throw new Error('no browser'); }
    browser.drawScript = () => new Promise((resolve) => { release = () => { resolve({ svg: '', width: 1, height: 1, console: [] }); }; });
    const second = tabs.draw(draw);
    const third = tabs.draw(draw);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(tabs.load).toEqual({ busy: 1, waiting: 1 });
    release();
    await Promise.all([first, second]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    release();
    await third;
    expect(tabs.load).toEqual({ busy: 0, waiting: 0 });
  });

  it('passes a tab that will not open on, for a render, a draw and a shot alike', async () => {
    const launch = unopenable();
    const tabs = new PageTabs({ launch, ...options });
    await expect(tabs.renderer(guard).render({ url: 'https://example.com/', html: '' })).rejects.toThrow('no more tabs');
    await expect(tabs.draw(draw)).rejects.toThrow('no more tabs');
    await expect(tabs.screenshot(shot, guard)).rejects.toThrow('no more tabs');
    expect(launch.opened).toBe(3);
  });

  it('takes a page\'s picture in its own tab, and names a failed one as render-failed', async () => {
    const launch = fakeLauncher(noLoads);
    const tabs = new PageTabs({ launch, ...options });
    expect(await tabs.screenshot(shot, guard)).toMatchObject({ width: 400, height: 300, title: 'Example' });
    const browser = launch.browsers[0];
    if (browser === undefined) { throw new Error('no browser'); }
    expect(browser.shots[0]).toMatchObject({ url: 'https://example.com/', userAgent: 'agent/1', width: 400, fullPage: false });
    expect(await browser.shots[0]?.allow('https://example.com/movie.mp4', 'media')).toBe(false);
    browser.shotScript = () => Promise.reject(new Error('net::ERR_FAILED'));
    const failed = await tabs.screenshot(shot, guard).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(WebProblem);
    expect(String(failed)).toContain("couldn't take a picture of https://example.com/: net::ERR_FAILED");
    browser.shotScript = () => Promise.reject(new WebProblem('robots', 'refused'));
    await expect(tabs.screenshot(shot, guard)).rejects.toMatchObject({ code: 'robots' });
    expect(browser.openTabs).toBe(0);
  });

  it('closes a picture\'s tab when it is cancelled', async () => {
    const launch = fakeLauncher(noLoads);
    const tabs = new PageTabs({ launch, ...options });
    await tabs.screenshot(shot, guard);
    const browser = launch.browsers[0];
    if (browser === undefined) { throw new Error('no browser'); }
    let fail: (error: Error) => void = () => undefined;
    browser.shotScript = () => new Promise((_resolve, reject) => { fail = reject; });
    const controller = new AbortController();
    const shooting = tabs.screenshot(shot, guard, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    expect(browser.closedTabs).toBe(2);
    fail(new Error('Target closed'));
    await expect(shooting).rejects.toThrow('Target closed');
  });

  it('closes quietly when the browser never started', async () => {
    const tabs = new PageTabs({ launch: () => Promise.reject(new Error('no chrome')), ...options });
    await expect(tabs.draw(draw)).rejects.toMatchObject({ code: 'render-failed' });
    await expect(tabs.close()).resolves.toBeUndefined();
  });

  it('uses the browser another render started while this one waited on the old one', async () => {
    const launch = fakeLauncher(noLoads);
    const tabs = new PageTabs({ launch, ...options, concurrency: 2 });
    await tabs.draw(draw);
    const old = launch.browsers[0];
    if (old === undefined) { throw new Error('no browser'); }
    old.connected = false;
    await Promise.all([tabs.draw(draw), tabs.draw(draw)]);
    expect(launch.browsers).toHaveLength(2);
  });
});
