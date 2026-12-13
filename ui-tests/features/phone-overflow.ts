/**
 * The phone sweep: every page of the app and of every system at phone width (390 and 360 wide), light and dark,
 * checked for what runs off the side of a phone. For each page it records
 * - `page-scroll`: the page (or the app's page scroller) scrolls sideways;
 * - `offscreen`: an element whose right edge goes past the screen, unless it sits in a horizontal scroller of its own
 *   (`overflow-x: auto|scroll` on a box that fits), reported at the outermost box that sticks out;
 * - `cut`: text or a control cut off at the side by a box that hides its overflow (not a scroller, not an ellipsis);
 * - `unmarked-scroll`: a box of its own that scrolls sideways (a wide table, a strip of chips) with no fade or arrows to
 *   say so (code blocks may simply scroll);
 * - `clipped`: text cut short with an ellipsis (`overflow: hidden` + `text-overflow`) that looks like a value one needs
 *   whole (an address, a path, an id, a number) and has no title to read it from;
 * and saves the whole page to `ui-tests/shots/phone-overflow/<viewport>/<page>-<scheme>.png`, with the findings in
 * `ui-tests/shots/phone-overflow/<viewport>-report.json` (with each page's sideways scrollers that scroll, and whether
 * they fade or have arrows to say so). The feature fails while any page has a finding.
 *
 * Runs alone, on a mock with every system's config page and every system's own pages:
 *
 *   npm run ui-tests:phone-overflow                                    # both widths
 *   FNLOOM_UI_VIEWPORTS=phone npm run ui-tests:phone-overflow          # 390 wide only
 *   FNLOOM_UI_PHONE_PAGES=ollama,admin-models npm run ui-tests:phone-overflow   # pages whose name has one of these
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { systemPagePath, type SystemPageArea } from '@fnloom/core';
import type { Page } from 'puppeteer';
import { CLAUDE_WAITING } from '../../packages/web/e2e/mockBuild9.ts';
import { DesignSection, SettingsSection } from '../../packages/web/src/app/routes.ts';
import { InstanceTab, LimitsTab, McpTab, ModelsTab, ReviewTab, SystemTab } from '../../packages/web/src/admin/sections.ts';
import { CONFIG_SYSTEMS, hasConfig } from '../system-configs/systems.ts';
import { marketplaceShot } from '../system-configs/table.ts';
import { check, feature, settle, tid, VIEWPORTS, type FeatureContext } from '../kit.ts';
import { openConfig, setState } from './system-configs.ts';

const SHOTS = fileURLToPath(new URL('../shots/phone-overflow/', import.meta.url));

/** The tallest a whole-page shot is made, in CSS pixels. */
const TALLEST = 9_000;

/** The systems whose admin pages are swept tab by tab (every other system: its overview and config). */
const EVERY_TAB = ['fs', 'ollama', 'claude', 'mcp'];

/** One page to sweep: its name in the shots, its path, and what to do once it is open (open a panel). */
interface SweepPage {
  readonly name: string;
  readonly path: string;
  /** A selector to wait for besides `main`. */
  readonly ready?: string;
  readonly then?: (page: Page) => Promise<void>;
  /** Open it as a config page (`openConfig`), for a system's config. */
  readonly config?: string;
}

/** One finding on a page. */
interface Finding {
  readonly rule: 'page-scroll' | 'offscreen' | 'cut' | 'unmarked-scroll' | 'clipped';
  readonly detail: string;
}

/** What the sweep found on one page. */
interface PageReport {
  readonly name: string;
  readonly path: string;
  readonly findings: readonly Finding[];
  readonly truncated: readonly string[];
  /** Its sideways scrollers that scroll (a wide table's, a strip's), and whether they fade or have arrows to show it. */
  readonly scrollers: readonly string[];
  readonly shots: readonly string[];
  readonly error?: string;
}

/** The pages whose name has one of `FNLOOM_UI_PHONE_PAGES`' words, else all. */
function wanted(name: string): boolean {
  const only = (process.env['FNLOOM_UI_PHONE_PAGES'] ?? '').split(',').map((s) => s.trim()).filter((s) => s !== '');
  return only.length === 0 || only.some((word) => name.includes(word));
}

/** The links on a page whose path matches `pattern`, each once, at most `limit`. */
async function linksOn(ctx: FeatureContext, path: string, pattern: RegExp, limit: number): Promise<string[]> {
  try {
    await ctx.page.goto(ctx.url(path), { waitUntil: 'networkidle2' });
    await ctx.page.waitForSelector('main', { timeout: 20_000 });
    await settle(ctx.page, 600);
    const hrefs = await ctx.page.$$eval('a[href]', (els) => els.map((el) => new URL(el.getAttribute('href') ?? '', location.href).pathname));
    return [...new Set(hrefs.filter((href) => pattern.test(href)))].slice(0, limit);
  } catch {
    return [];
  }
}

/** A path's name in the shots (`/admin/models/roles` → `admin-models-roles`). */
const slug = (path: string): string => path.replace(/^\//u, '').replace(/[^a-z0-9]+/giu, '-').replace(/-+$/u, '').slice(0, 90) || 'home';

/** Open the chat's settings (the chat menu on a phone). */
async function chatSettings(page: Page): Promise<void> {
  await page.click(tid('chat-menu'));
  await settle(page);
  for (const item of await page.$$('[role="menuitem"]')) {
    if ((await item.evaluate((n) => n.textContent)).toLowerCase().includes('settings')) { await item.click(); break; }
  }
  await page.waitForSelector(tid('session-settings'), { timeout: 10_000 });
  await settle(page, 500);
}

/** Every page to sweep. */
async function pagesOf(ctx: FeatureContext): Promise<SweepPage[]> {
  const out: SweepPage[] = [];
  const add = (path: string, more: Partial<SweepPage> = {}): void => { out.push({ name: slug(path), path, ...more }); };
  // the app's own pages
  add('/chat', { ready: tid('session-list') });
  add(`/chat/${ctx.fixtures.session}`, { ready: tid('thread') });
  out.push({ name: 'chat-settings-panel', path: `/chat/${ctx.fixtures.session}`, ready: tid('thread'), then: chatSettings });
  for (const path of ['/inbox', '/resources', '/context', '/data', '/my-fns', '/vault', '/llm-fns/new']) { add(path); }
  for (const section of SettingsSection.options) { add(`/settings/${section}`); }
  for (const section of DesignSection.options) { add(`/design/${section}`); }
  // what those pages lead to: a context item, a data type, a vault entry, a run
  for (const path of await linksOn(ctx, '/context', /^\/context\/[^/]+\/.+/u, 1)) { add(path); }
  for (const path of await linksOn(ctx, '/data', /^\/data\/[^/]+\/[^/]+$/u, 2)) { add(path); }
  for (const path of await linksOn(ctx, '/vault', /^\/vault\/.+/u, 1)) { add(path); }
  // the admin area
  for (const path of ['/admin/systems', '/admin/browse-systems', '/admin/fns', '/admin/graph', '/admin/policies', '/admin/people', '/admin/actor-settings', '/admin/chat-settings', '/admin/runs', '/admin/llm', '/admin/model-calls', '/admin/workers', '/admin/vault', '/admin/mcps', '/admin/events', '/admin/events/log', '/admin/events/listeners', '/admin/events/settings']) { add(path); }
  for (const tab of ModelsTab.options) { add(`/admin/models/${tab}`); }
  for (const tab of LimitsTab.options) { add(`/admin/limits/${tab}`); }
  for (const path of await linksOn(ctx, '/admin/mcps', /^\/admin\/mcps\/[^/]+$/u, 1)) { for (const tab of McpTab.options) { add(`${path}/${tab}`); } }
  for (const path of await linksOn(ctx, '/admin/fns', /^\/admin\/systems\/[^/]+\/fns\/.+/u, 1)) { add(path); }
  for (const path of await linksOn(ctx, '/admin/runs', /^\/run\/.+|^\/admin\/runs\/.+/u, 1)) { add(path); }
  for (const path of await linksOn(ctx, '/admin/vault', /^\/admin\/vault\/.+/u, 1)) { add(path); }
  // every listing's details on Browse systems
  for (const path of await linksOn(ctx, '/admin/browse-systems', /^\/admin\/browse-systems\/[^/]+\/[^/]+$/u, 40)) { add(path); }
  // each system: its overview and config page; some tab by tab, with their review and an instance
  const systems = (await ctx.api.hub.call('systems', {})).map((s) => s.name).sort();
  for (const system of systems) {
    const tabs = EVERY_TAB.includes(system) ? SystemTab.options.filter((tab) => tab !== 'config') : ['overview'];
    for (const tab of tabs) { add(`/admin/systems/${system}/${tab}`); }
    const contract = CONFIG_SYSTEMS[system];
    if (contract !== undefined && hasConfig(contract)) { out.push({ name: `admin-systems-${system}-config`, path: `/admin/systems/${system}/config`, config: system }); }
  }
  for (const tab of ReviewTab.options) { add(`/admin/systems/fs/review/${tab}`); }
  for (const path of await linksOn(ctx, '/admin/systems/fs/instances', /^\/admin\/systems\/fs\/instances\/[^/]+$/u, 1)) { for (const tab of InstanceTab.options) { add(`${path}/${tab}`); } }
  // every system's own pages, and the claude fleet's session
  for (const one of await ctx.api.hub.call('systemPages', {})) {
    if (one.nav === 'hidden') { continue; }
    const area: SystemPageArea = one.area ?? 'app';
    add(systemPagePath(one.system, one.segment, [], area), { ready: 'main' });
  }
  add(systemPagePath('claude', 'session', [CLAUDE_WAITING.instance, CLAUDE_WAITING.session]));
  add('/s/schedule/all');
  // the tasks system's views, a task and its setup (the home is the sidebar's)
  for (const view of ['list', 'tree', 'board', 'graph', 'gantt']) { add(`/s/tasks/${view}`, { ready: 'main' }); }
  add('/s/tasks/task/rec_t_design', { ready: 'main' });
  for (const tab of ['boards', 'types', 'executors']) { add(`/s/tasks/setup/${tab}`, { ready: 'main' }); }
  // hub events: one event (for everyone and in the admin area), the trigger builder at each step, a trigger's page
  for (const path of await linksOn(ctx, '/admin/events/log', /^\/admin\/events\/log\/evt_.+/u, 1)) { add(path, { ready: tid('event-detail') }); add(path.replace('/admin/events/log/', '/event/'), { ready: tid('event-detail') }); }
  for (const step of ['1', '2', '3', '4']) { add(`/s/triggers/new?edit=notify_done_tasks&step=${step}`, { ready: tid('trigger-builder') }); }
  add('/s/triggers/item/notify_done_tasks', { ready: tid('trigger-firings') });
  return out.filter((one) => wanted(one.name));
}

/** What runs off the side of the screen, and values cut short, as the page is drawn now. */
async function measure(page: Page): Promise<{ findings: Finding[]; truncated: string[]; scrollers: string[] }> {
  return page.evaluate(() => {
    const findings: Array<{ rule: 'page-scroll' | 'offscreen' | 'cut' | 'unmarked-scroll' | 'clipped'; detail: string }> = [];
    const truncated: string[] = [];
    const W = document.documentElement.clientWidth;
    const H = window.innerHeight;
    const describe = (el: Element): string => {
      const id = el.getAttribute('data-testid');
      const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/u).filter((c) => c !== '' && !c.startsWith('data-v')).slice(0, 2).join('.') : '';
      return `${el.tagName.toLowerCase()}${cls === '' ? '' : `.${cls}`}${id === null ? '' : `[${id}]`} "${el.textContent.trim().replace(/\s+/gu, ' ').slice(0, 40)}"`;
    };
    const shown = (el: Element): boolean => {
      for (let at: Element | null = el; at !== null; at = at.parentElement) {
        const style = getComputedStyle(at);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0' || at.hasAttribute('inert') || at.getAttribute('aria-hidden') === 'true') { return false; }
      }
      return true;
    };
    const scrollsY = (style: CSSStyleDeclaration): boolean => /(auto|scroll)/u.test(style.overflowY);
    const scrollsX = (style: CSSStyleDeclaration): boolean => /(auto|scroll)/u.test(style.overflowX);
    /**
     * The page's own scrollers: the document, and boxes as wide as the screen that scroll a tall page up and down. A
     * box marked as scrolling its own content both ways (`data-scroll="both"`: a board whose headers stick to its top
     * while its columns scroll sideways) is the content's scroller, not the page's.
     */
    const pageScroller = (el: Element): boolean => {
      if (el === document.scrollingElement || el === document.body || el === document.documentElement) { return true; }
      if (el.getAttribute('data-scroll') === 'both') { return false; }
      const style = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return scrollsY(style) && r.width >= W * 0.9 && r.height >= H * 0.4;
    };
    const scroller = document.scrollingElement ?? document.documentElement;
    if (scroller.scrollWidth > scroller.clientWidth + 1) { findings.push({ rule: 'page-scroll', detail: `the page is ${scroller.scrollWidth}px wide in ${scroller.clientWidth}px` }); }
    const all = Array.from(document.body.querySelectorAll('*'));
    for (const el of all) {
      const style = getComputedStyle(el);
      if (pageScroller(el) && el !== document.body && el.scrollWidth > el.clientWidth + 1 && scrollsX(style) && shown(el)) {
        findings.push({ rule: 'page-scroll', detail: `${describe(el)} scrolls sideways: ${el.scrollWidth}px in ${el.clientWidth}px` });
      }
    }
    /** Whether a box of its own scrolls it sideways (a table's scroller, a tab strip), not the page. */
    const contained = (el: Element): boolean => {
      for (let at = el.parentElement; at !== null && at !== document.body; at = at.parentElement) {
        const style = getComputedStyle(at);
        if (scrollsX(style) && !pageScroller(at)) { return at.getBoundingClientRect().right <= W + 1; }
      }
      return false;
    };
    const sticksOut = (el: Element): boolean => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.right > W + 1 && r.left < W - 1;
    };
    const out = all.filter((el) => !(el instanceof SVGElement && !(el instanceof SVGSVGElement)) && sticksOut(el) && shown(el) && !contained(el));
    const marked = new Set(out);
    for (const el of out) {
      // the outermost box that sticks out: its parent fits (the box to fix)
      if (el.parentElement !== null && marked.has(el.parentElement)) { continue; }
      const r = el.getBoundingClientRect();
      findings.push({ rule: 'offscreen', detail: `${describe(el)} ends at ${Math.round(r.right)}px (${Math.round(r.width)}px wide) in ${W}px` });
    }
    // the page's own sideways scrollers that scroll now (a table's, a strip's), and whether they show it
    const scrollers: string[] = [];
    for (const el of all) {
      const style = getComputedStyle(el);
      if (!scrollsX(style) || pageScroller(el) || el.scrollWidth <= el.clientWidth + 1 || el.clientWidth < 40 || !shown(el)) { continue; }
      const faded = el.closest('.edge-fade, [data-more]') !== null || el.querySelector(':scope > .edge-fade') !== null;
      // a strip with arrows beside it (the tabs' and the admin nav's)
      const arrows = (el.parentElement?.querySelector(':scope > button') ?? null) !== null;
      scrollers.push(`${describe(el)} ${el.scrollWidth}px in ${el.clientWidth}px${faded ? ' (fades)' : arrows ? ' (arrows)' : ''}`);
      // a table (or a strip of chips) cut at the screen's edge with nothing to say it scrolls; code may simply scroll
      if (!faded && !arrows && el.tagName !== 'PRE' && el.closest('pre') === null) {
        findings.push({ rule: 'unmarked-scroll', detail: `${describe(el)} scrolls sideways (${el.scrollWidth}px in ${el.clientWidth}px) with no fade or arrows to show it` });
      }
    }
    // text or a control cut off at the side by a box that hides what overflows it (not a scroller, not an ellipsis)
    const hasText = (el: Element): boolean => Array.from(el.childNodes).some((n) => n.nodeType === Node.TEXT_NODE && (n.textContent ?? '').trim() !== '');
    const cut = new Set<Element>();
    for (const el of all) {
      if (!(hasText(el) || el.matches('button, input, select, textarea, a[href]'))) { continue; }
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) { continue; }
      for (let at = el.parentElement; at !== null && at !== document.body; at = at.parentElement) {
        const style = getComputedStyle(at);
        if (style.overflowX === 'visible') { continue; }
        if (scrollsX(style) || style.textOverflow === 'ellipsis' || pageScroller(at)) { break; }
        const box = at.getBoundingClientRect();
        if (box.width > 2 && r.right > box.right + 2 && r.left < box.right - 1 && shown(el) && ![...cut].some((c) => c.contains(el))) {
          cut.add(el);
          findings.push({ rule: 'cut', detail: `${describe(el)} is cut off at the side of ${describe(at)} (${Math.round(r.right - box.right)}px hidden)` });
        }
        break;
      }
    }
    // values cut short with an ellipsis: an address, a path, an id or a number, with no title to read it whole
    for (const el of all) {
      const style = getComputedStyle(el);
      if (style.textOverflow !== 'ellipsis' || !/(hidden|clip)/u.test(style.overflowX) || el.scrollWidth <= el.clientWidth + 1 || !shown(el)) { continue; }
      const text = el.textContent.trim().replace(/\s+/gu, ' ');
      if (text === '') { continue; }
      const titled = el.closest('[title]') !== null;
      truncated.push(`${describe(el)}${titled ? ' (titled)' : ''}`);
      const value = /(https?:\/\/|[/\\][\w.-]+[/\\]|\b[\w-]+\.[a-z]{2,}\b|@|\b\d[\d.,:]*\s?(ms|s|kb|mb|gb|b|%|tokens)?\b|\b[a-f0-9]{8,}\b|\b[a-z]+_[a-z0-9]{4,}\b)/iu.test(text);
      if (value && !titled) { findings.push({ rule: 'clipped', detail: `${describe(el)} is cut short (${el.scrollWidth}px in ${el.clientWidth}px)` }); }
    }
    return { findings, truncated, scrollers };
  });
}

/** Make the screen as tall as the page's longest scroller, so one shot holds all of it; returns the undo. */
async function wholePage(ctx: FeatureContext): Promise<() => Promise<void>> {
  const { page, viewport } = ctx;
  const base = VIEWPORTS[viewport];
  const extra = await page.evaluate(() => {
    const scrollers = [document.scrollingElement, ...document.querySelectorAll('*')].filter((el): el is Element => el !== null);
    return Math.max(0, ...scrollers.map((el) => {
      const style = getComputedStyle(el);
      const scrolls = el === document.scrollingElement || /(auto|scroll)/u.test(style.overflowY);
      return scrolls && el.getBoundingClientRect().width >= document.documentElement.clientWidth * 0.9 ? el.scrollHeight - el.clientHeight : 0;
    }));
  });
  if (extra <= 0) { return () => Promise.resolve(); }
  await page.setViewport({ ...base, height: Math.min(TALLEST, base.height + extra) });
  await settle(page, 300);
  return async () => { await page.setViewport({ ...base }); };
}

/** Open one page and wait for it to be drawn. */
async function openPage(ctx: FeatureContext, one: SweepPage): Promise<void> {
  if (one.config !== undefined) {
    const shot = marketplaceShot(one.config);
    if (shot !== undefined) { await setState(ctx, one.config, shot); }
    await openConfig(ctx, one.config, 'system', shot?.ownPage);
  } else {
    // some pages keep a request open (a live list), so the network is never quite idle
    await ctx.page.goto(ctx.url(one.path), { waitUntil: 'networkidle2' });
    await ctx.page.waitForSelector(one.ready ?? 'main', { timeout: 20_000 });
    // a system's page loads its client first
    await settle(ctx.page, one.path.includes('/s/') ? 1_200 : 600);
  }
  if (one.then !== undefined) { await one.then(ctx.page); }
}

/** Sweep one page: measure it light and dark, and shoot it whole in each. */
async function sweep(ctx: FeatureContext, one: SweepPage, dir: string): Promise<PageReport> {
  const { page } = ctx;
  const shots: string[] = [];
  const findings = new Map<string, Finding>();
  const truncated = new Set<string>();
  const scrollers = new Set<string>();
  try {
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
    await openPage(ctx, one);
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: scheme }]);
      await settle(page, 250);
      const measured = await measure(page);
      for (const f of measured.findings) { findings.set(`${f.rule} ${f.detail}`, f); }
      for (const t of measured.truncated) { truncated.add(t); }
      for (const t of measured.scrollers) { scrollers.add(t); }
      const undo = await wholePage(ctx);
      try {
        const file = join(dir, `${one.name}-${scheme}.png`);
        await page.screenshot({ path: file });
        shots.push(file);
      } finally {
        await undo();
      }
    }
    return { name: one.name, path: one.path, findings: [...findings.values()], truncated: [...truncated], scrollers: [...scrollers], shots };
  } catch (error) {
    await page.screenshot({ path: join(dir, `${one.name}-failed.png`) }).catch(() => undefined);
    return { name: one.name, path: one.path, findings: [...findings.values()], truncated: [...truncated], scrollers: [...scrollers], shots, error: error instanceof Error ? error.message : String(error) };
  } finally {
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
  }
}

export default feature({
  id: 'phone-overflow', ref: 'plan 1208 phone sweep', title: 'Every page at phone width: nothing runs off the side',
  viewports: ['phone', 'phoneNarrow'],
  keepShots: true,
  mockOnly: 'it sets each system’s config on the mock hub (npm run ui-tests:phone-overflow)',
  alone: 'its mock lists every system with its config and its own pages: npm run ui-tests:phone-overflow',
  async run(ctx) {
    const dir = join(SHOTS, ctx.viewport);
    if (process.env['FNLOOM_UI_PHONE_PAGES'] === undefined) { rmSync(dir, { recursive: true, force: true }); }
    mkdirSync(dir, { recursive: true });
    // every system set up as its config page's filled state, so the app looks as a hub in use does
    for (const [system, contract] of Object.entries(CONFIG_SYSTEMS)) {
      const shot = marketplaceShot(system);
      if (hasConfig(contract) && shot !== undefined && shot.config !== null) { await setState(ctx, system, shot); }
    }
    const reports: PageReport[] = [];
    for (const one of await pagesOf(ctx)) {
      const report = await sweep(ctx, one, dir);
      reports.push(report);
      const status = report.error !== undefined ? 'FAIL' : report.findings.length > 0 ? `${report.findings.length}` : 'ok';
      console.info(`  phone ${ctx.viewport.padEnd(11)} ${status.padEnd(4)} ${one.name}${report.error === undefined ? '' : ` ${report.error}`}`);
      for (const f of report.findings) { console.info(`        ${f.rule}: ${f.detail}`); }
    }
    writeFileSync(join(SHOTS, `${ctx.viewport}-report.json`), JSON.stringify(reports, null, 2));
    const flagged = reports.filter((r) => r.findings.length > 0 || r.error !== undefined);
    console.info(`  phone ${ctx.viewport}: ${reports.length} pages, ${flagged.length} flagged, ${reports.reduce((n, r) => n + r.findings.length, 0)} findings`);
    check(flagged.length === 0, `pages with something off the side at ${ctx.viewport}: ${flagged.map((r) => r.name).join(', ')}`);
  },
});
