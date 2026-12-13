/**
 * The hub data query in the app: on the Data page a question asked in words is answered by a saved query drawn whole
 * as a table (rows open their record, ref cells link to the note they name), kept as a widget; on a type's page,
 * Generate fns lists the fns it made. Layout at desktop and phone width, light and dark, against the mock hub.
 */
import type { Page } from 'puppeteer';
import { check, feature, inEachScheme, open, settle, tid } from '../kit.ts';

/** Whether the page scrolls sideways (it never should). */
function scrollsSideways(page: Page): Promise<boolean> {
  return page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
}

export default feature({
  id: 'records-query', ref: 'records query plan § Widgets', title: 'Ask the Data page in words, and generate a type\'s fns', viewports: ['desktop', 'phone'],
  async run(ctx) {
    const { page } = ctx;
    await inEachScheme(ctx, async (shot) => {
      await open(ctx, '/data', tid('data-ask-input'));
      await settle(page);
      await shot('ask');
    }, { still: true });

    // ask: the saved query's table appears, named, with Save as widget
    await open(ctx, '/data', tid('data-ask-input'));
    await page.type(`${tid('data-ask-input')} textarea`, 'Open tasks for Ada, soonest due first');
    await page.click(tid('data-ask-submit'));
    await page.waitForSelector(tid('data-ask-status'));
    await ctx.shot('asking');
    await page.waitForSelector(`${tid('data-ask-table')} ${tid('result-view')}`, { timeout: 20_000 });
    await settle(page, 800);
    const fn = await page.$eval(tid('data-ask-fn'), (el) => el.textContent.trim());
    check(fn === 'hub/data.open_tasks_for_person', `the saved query is named (${fn})`);
    check(new URL(page.url()).searchParams.get('query') === fn, 'the saved query is in the URL');
    check(!await scrollsSideways(page), 'the Data page with an answer fits the screen');
    await inEachScheme(ctx, async (shot) => {
      await (await page.$(tid('data-ask-answer')))?.scrollIntoView();
      await settle(page);
      await shot('answer');
    }, { still: true });

    // the table: ref cells link to the note they name
    if (await page.$(`${tid('data-ask-table')} ${tid('result-grid')}`) === null) {
      // the best visual for these columns may be another: pick the table in Settings
      await page.click(`${tid('data-ask-table')} ${tid('widget-more')}`);
      await page.click('[role=menuitem][data-value=settings]');
      await page.waitForSelector(`${tid('result-settings-visuals')} [role=radio]`);
      await page.evaluate(() => { [...document.querySelectorAll<HTMLButtonElement>('[data-testid=result-settings-visuals] [role=radio]')].find((b) => b.textContent.trim() === 'Table')?.click(); });
      await page.click(tid('result-settings-done'));
      await page.waitForSelector(`${tid('data-ask-table')} ${tid('result-grid')}`);
    }
    const refs = await page.$$eval(`${tid('data-ask-table')} ${tid('result-ref-link')}`, (all) => all.map((a) => a.getAttribute('href') ?? ''));
    check(refs.includes('/data/notes/Note/rec_note_1'), `ref cells link to their note (${refs.join(', ')})`);

    // save as widget
    await page.click(tid('data-ask-widget'));
    await page.waitForSelector('.ui-toaster .toast ::-p-text(Widget saved)', { timeout: 15_000 });
    await settle(page);
    await ctx.shot('widget-saved');

    // a row opens its record's page
    await page.click(`${tid('data-ask-table')} ${tid('result-row-open')}`);
    await page.click(tid('widget-action-lead'));
    await page.waitForSelector(tid('record-panel'));
    check(new URL(page.url()).pathname === '/data/tasks/Task/rec_task_001', `the row opened its record (${page.url()})`);
    await settle(page);
    await ctx.shot('record');

    // a type's Generate fns lists what it made
    await open(ctx, '/data/tasks/Task', tid('generate-fns'));
    await settle(page);
    check(!await scrollsSideways(page), "a type's page with Generate fns fits the screen");
    await ctx.shot('type-actions');
    await page.click(tid('generate-fns'));
    await page.waitForSelector(tid('generated-fn'), { timeout: 15_000 });
    const made = await page.$$eval(tid('generated-fn'), (all) => all.length);
    check(made === 5, `the fns made are listed (${String(made)})`);
    await inEachScheme(ctx, async (shot) => {
      await settle(page);
      await shot('generated');
    }, { still: true });
  },
});
