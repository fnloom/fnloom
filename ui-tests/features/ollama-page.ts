/**
 * The Ollama page (`/s/ollama/servers`) on the mock's running `desk` (16 GB, three models): it fits a phone with no
 * sideways scroll (facts stacked, buttons wrapped, each model a card); Get a model lists aeye's catalog with what fits
 * and what is installed, filters by words and ability, hints at a slip in a typed name, and one tap pulls a model (a
 * run of ollama/pull); `?pull=` (the config page's Get) starts that pull on arrival.
 */
import type { Page } from 'puppeteer';
import { check, feature, find, open, settle, tid, type FeatureContext } from '../kit.ts';

/** How far the page reaches past the screen's right edge, in pixels (0 when nothing scrolls sideways). */
function overflow(page: Page): Promise<number> {
  return page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth);
}

async function noSidewaysScroll(ctx: FeatureContext, where: string): Promise<void> {
  const past = await overflow(ctx.page);
  check(past <= 1, `${where}: nothing reaches past the screen's edge (it reaches ${String(past)}px past it)`);
}

/** Type into a field found by its test id (the input inside it), replacing what is there. */
async function typeIn(page: Page, id: string, text: string): Promise<void> {
  const input = await find(page, id);
  const field = (await input.$('input')) ?? input;
  await field.click({ count: 3 });
  await page.keyboard.press('Backspace');
  if (text !== '') { await field.type(text); }
}

export default feature({
  id: 'ollama-page', ref: 'ollama catalog (p1208)', title: 'Ollama page: Get a model, on a phone too',
  viewports: ['desktop', 'phone'],
  mockOnly: 'the mock hub\'s running ollama instance (`desk`) and its status and model reads',
  async run(ctx) {
    const { page } = ctx;
    await open(ctx, '/s/ollama/servers', tid('ollama-models'));
    await settle(page, 600);
    await noSidewaysScroll(ctx, 'the Ollama page');
    await ctx.shot('servers');

    // Get a model: the catalog, with what is installed (qwen3:8b, by its digest) and what fits 16 GB
    const picker = await find(page, 'ollama-get');
    await picker.scrollIntoView();
    await find(page, 'ollama-pick-installed-qwen3:8b');
    const fits = await page.$$eval(`${tid('ollama-picker-list')} li`, (items) => items.map((item) => item.textContent));
    check(fits.some((text) => text.includes('Fits this machine')), 'sizes say they fit the 16 GB machine');
    await settle(page, 300);
    await noSidewaysScroll(ctx, 'Get a model');
    await ctx.shot('get-a-model');

    // words and an ability narrow it: search models only
    await typeIn(page, 'ollama-picker-search', 'gemma');
    await page.select(`${tid('ollama-picker-ability')} select`, 'embedding').catch(() => undefined);
    await settle(page, 300);
    const names = await page.$$eval(`${tid('ollama-picker-list')} li code`, (codes) => codes.map((code) => code.textContent));
    check(names.length > 0 && names.every((name) => name.includes('gemma')), `the search shows only gemma models (${names.join(', ')})`);
    await ctx.shot('search');

    // a name typed as a model card writes it: the hint offers Ollama's name
    await typeIn(page, 'ollama-picker-name', 'embeddinggemma-300m');
    await find(page, 'ollama-picker-fix');
    check((await page.$eval(tid('ollama-picker-hint'), (el) => el.textContent)).includes('Did you mean embeddinggemma?'), 'the slip is caught');
    await ctx.shot('typed-slip');

    // one tap pulls: the run starts (Get turns off while it runs)
    await typeIn(page, 'ollama-picker-search', 'gemma3');
    await page.select(`${tid('ollama-picker-ability')} select`, '').catch(() => undefined);
    await settle(page, 300);
    const get = await find(page, 'ollama-get-gemma3:4b');
    await get.click();
    await page.waitForFunction((id: string) => document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)?.disabled !== false, { timeout: 10_000 }, 'ollama-get-gemma3:4b').catch(() => undefined);
    await settle(page, 600);
    await ctx.shot('pulling');

    // the config page's Get: `?pull=` starts the pull on the only instance, then leaves the URL
    await open(ctx, '/s/ollama/servers?pull=llama3.2%3A1b', tid('ollama-models'));
    await page.waitForFunction(() => !location.search.includes('pull='), { timeout: 15_000 });
    await settle(page, 600);
    await noSidewaysScroll(ctx, 'a pull asked for by link');
    await ctx.shot('pull-from-link');
  },
});
