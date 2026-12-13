/**
 * Every first-party system's config page, in each state its table row names (`system-configs/table.ts`), at phone
 * and desktop, light and dark: Admin › Systems › <system> › Config, and the review page's Config tab where a row asks.
 * Each state is set on the mock hub first (the saved config, what the config actions answer), then the page is
 * opened, the row's buttons pressed, and the whole page shot to `shots/system-configs/<system>/<viewport>-<state>.png`
 * (`-dark` for dark). A system with no config (widgets) has no config page, so it isn't shot.
 * `FNLOOM_UI_CONFIGS=fs,mcp` shoots only those systems; `FNLOOM_UI_CONFIG_EXTRA` adds systems kept outside this
 * repository (`system-configs/extra.ts`). Runs alone, on a mock set up for it:
 * `npm run ui-tests:configs` (`ui-tests/mock.ts --configs`).
 *
 * `FNLOOM_UI_CONFIG_MARKETPLACE=true` (`npm run marketplace:shots`) shoots only each system's marketplace screenshot:
 * the state `marketplaceShot` picks, at desktop, light, as the screen shows it (from the page's top, or from the section
 * its `marketplaceAt` names), to `desktop-marketplace.png`; the
 * script then copies it into the system's `marketplace/config-desktop-light.png`.
 */
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Page } from 'puppeteer';
import { CONFIG_SYSTEMS, hasConfig } from '../system-configs/systems.ts';
import { marketplaceShot, shotsOf, type ConfigShot } from '../system-configs/table.ts';
import { check, feature, settle, tid, VIEWPORTS, type FeatureContext } from '../kit.ts';

/** Where a state that failed leaves its screen. */
const SHOTS = fileURLToPath(new URL('../shots/system-configs/', import.meta.url));

/** The tallest a whole-page shot is made, in CSS pixels. */
const TALLEST = 7_000;

/** The systems to shoot: `FNLOOM_UI_CONFIGS`, else all; never one with no config (it has no config page to shoot). */
function chosen(): string[] {
  const only = (process.env['FNLOOM_UI_CONFIGS'] ?? '').split(',').map((name) => name.trim()).filter((name) => name !== '');
  return Object.entries(CONFIG_SYSTEMS).filter(([name, contract]) => hasConfig(contract) && (only.length === 0 || only.includes(name))).map(([name]) => name);
}

/** Set a system's state on the mock hub. */
export async function setState(ctx: FeatureContext, system: string, shot: ConfigShot): Promise<void> {
  const response = await fetch(ctx.url('/api/mock-config'), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      system, config: shot.config, actions: shot.actions ?? {}, ...(shot.signInApps === undefined ? {} : { signInApps: shot.signInApps }), ...(shot.ownPage === undefined ? {} : { ownPage: shot.ownPage }),
    }),
  });
  check(response.ok, `the mock hub refused ${system}'s ${shot.state} state: ${await response.text()}`);
}

/** Press a test id, or a `css:` selector. */
async function press(page: Page, target: string): Promise<void> {
  const selector = target.startsWith('css:') ? target.slice(4) : tid(target);
  const found = await page.waitForSelector(selector, { timeout: 15_000, visible: true });
  check(found !== null, `nothing to press at ${target}`);
  await found.evaluate((el) => { el.scrollIntoView({ block: 'center', behavior: 'instant' }); });
  await found.click();
  await settle(page, 400);
}

/** Make the screen as tall as the page's scrolled content, so one shot holds all of it; returns the undo. */
async function wholePage(ctx: FeatureContext): Promise<() => Promise<void>> {
  const { page, viewport } = ctx;
  const base = VIEWPORTS[viewport];
  const extra = await page.evaluate(() => {
    const scrollers = [document.scrollingElement, ...document.querySelectorAll('*')].filter((el): el is Element => el !== null);
    return Math.max(0, ...scrollers.map((el) => {
      const style = getComputedStyle(el);
      const scrolls = el === document.scrollingElement || /(auto|scroll)/u.test(style.overflowY);
      return scrolls ? el.scrollHeight - el.clientHeight : 0;
    }));
  });
  if (extra <= 0) { return () => Promise.resolve(); }
  await page.setViewport({ ...base, height: Math.min(TALLEST, base.height + extra) });
  await settle(page, 300);
  return async () => { await page.setViewport({ ...base }); };
}

/** Open a system's config page (or its review's Config tab) and wait until its config is drawn. */
export async function openConfig(ctx: FeatureContext, system: string, where: 'system' | 'review', ownPage: ConfigShot['ownPage'] = 'approved'): Promise<void> {
  const path = where === 'system' ? `/admin/systems/${system}/config` : `/admin/systems/${system}/review/config`;
  await ctx.page.goto(ctx.url(path), { waitUntil: 'networkidle0' });
  const own = CONFIG_SYSTEMS[system]?.configComponent !== undefined;
  // a system's own page has the kit's footer, or the card saying why it isn't loaded; the hub's form, its form or its empty state
  const held = ownPage === 'waiting' ? tid('config-custom-unapproved') : tid('config-custom-off');
  await ctx.page.waitForSelector(own && ownPage === 'approved' ? tid('config-footer') : own ? held : '.config .ui-card, .config .ui-empty, [data-testid="gin-form"]', { timeout: 20_000 });
  await settle(ctx.page, 500);
}

/** Shoot one state, light then dark, whole or as the screen shows it. */
async function shootState(ctx: FeatureContext, system: string, shot: ConfigShot, where: 'system' | 'review'): Promise<void> {
  // light first, whatever the page before it was left in (a new viewport's first shot once came out dark)
  await ctx.page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
  await openConfig(ctx, system, where, shot.ownPage);
  for (const target of shot.press ?? []) { await press(ctx.page, target); }
  if (shot.waitFor !== undefined) { await ctx.page.waitForSelector(tid(shot.waitFor), { timeout: 15_000 }); await settle(ctx.page, 300); }
  const name = where === 'system' ? shot.state : `review-${shot.state}`;
  const undo = shot.whole === false ? () => Promise.resolve() : await wholePage(ctx);
  try {
    await ctx.shot(name, { folder: system });
    await ctx.page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
    await settle(ctx.page, 300);
    await ctx.shot(`${name}-dark`, { folder: system });
  } finally {
    await ctx.page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
    await undo();
  }
}

export default feature({
  id: 'system-configs', ref: 'system config UI (2026-12-11)', title: 'Every system’s config page, in each of its states',
  viewports: ['phone', 'desktop'],
  keepShots: true,
  mockOnly: 'it sets each system’s saved config and config action answers on the mock hub (npm run ui-tests:configs)',
  alone: 'its mock lists every system with its own config page in place of the samples other features use: npm run ui-tests:configs',
  async run(ctx) {
    // a state that fails is noted and the rest are still shot; the feature fails at the end, naming each
    const failed: string[] = [];
    if (process.env['FNLOOM_UI_CONFIG_MARKETPLACE'] === 'true') {
      if (ctx.viewport !== 'desktop') return;
      for (const system of chosen()) {
        const shot = marketplaceShot(system);
        if (shot === undefined) continue;
        try {
          await setState(ctx, system, shot);
          await ctx.page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
          await openConfig(ctx, system, 'system');
          for (const target of shot.press ?? []) { await press(ctx.page, target); }
          if (shot.waitFor !== undefined) { await ctx.page.waitForSelector(tid(shot.waitFor), { timeout: 15_000 }); await settle(ctx.page, 300); }
          await ctx.page.evaluate(() => { document.scrollingElement?.scrollTo(0, 0); for (const el of document.querySelectorAll('*')) { if (el.scrollTop > 0) el.scrollTop = 0; } });
          // a section further down the page goes to the top of the screen, below the bar that stays there
          if (shot.marketplaceAt !== undefined) { await ctx.page.$eval(tid(shot.marketplaceAt), (el) => { if (el instanceof HTMLElement) el.style.scrollMarginTop = '72px'; el.scrollIntoView({ block: 'start', behavior: 'instant' }); }); }
          await settle(ctx.page, 300);
          await ctx.shot('marketplace', { folder: system });
        } catch (error) {
          failed.push(`${system}/marketplace: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      check(failed.length === 0, `shots that failed: ${failed.join(' | ')}`);
      return;
    }
    for (const system of chosen()) {
      // this viewport's shots of the systems shot now are made again; other systems' stay
      const folder = `${SHOTS}${system}`;
      if (existsSync(folder)) { for (const file of readdirSync(folder).filter((name) => name.startsWith(`${ctx.viewport}-`))) { rmSync(`${folder}/${file}`); } }
      for (const shot of shotsOf(system)) {
        try {
          await setState(ctx, system, shot);
          await shootState(ctx, system, shot, 'system');
          if (shot.review === true) { await shootState(ctx, system, shot, 'review'); }
        } catch (error) {
          failed.push(`${system}/${shot.state}: ${error instanceof Error ? error.message : String(error)}`);
          mkdirSync(`${SHOTS}${system}`, { recursive: true });
          await ctx.page.screenshot({ path: `${SHOTS}${system}/${ctx.viewport}-${shot.state}-failed.png` }).catch(() => undefined);
        }
      }
    }
    check(failed.length === 0, `states that failed: ${failed.join(' | ')}`);
  },
});
