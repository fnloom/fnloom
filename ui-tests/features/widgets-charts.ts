/**
 * The widgets system's charts, rendered: the mock's chart gallery chat holds results that together draw every chart
 * family in every style (the mock serves the widgets system's built client, which draws them); each result is switched
 * to its family and drawn in every style its picker offers, at phone and desktop width, light and dark. Only what
 * rendering shows is checked here (the chart fits its frame, the chrome row never covers it, nothing scrolls
 * sideways); which family and series each style draws is covered by the widgets system's component tests.
 */
import { CHART_VISUALS, isChartFamily } from '@fnloom/system-widgets/charts';
import type { Page } from 'puppeteer';
import { GALLERY } from '../../packages/web/src/components/tables/test/gallery.ts';
import { check, feature, inEachScheme, open, settle, tid } from '../kit.ts';

/** What overlaps in the `index`th result view: the chart wider than its frame, or the chrome row over the chart. */
function overlap(page: Page, index: number): Promise<string | undefined> {
  return page.evaluate((at) => {
    const view = document.querySelectorAll<HTMLElement>('[data-testid="result-view"]')[at];
    const chart = view?.querySelector<HTMLElement>('[data-testid="chart-visual"]');
    const tools = view?.querySelector<HTMLElement>('.tools');
    if (view === undefined || chart === null || chart === undefined || tools === null || tools === undefined) { return 'no chart drawn'; }
    const frame = view.getBoundingClientRect(); const box = chart.getBoundingClientRect(); const row = tools.getBoundingClientRect();
    const drawn = chart.querySelector('svg, canvas')?.getBoundingClientRect();
    if (drawn === undefined || drawn.width === 0 || drawn.height === 0) { return 'the chart drew nothing'; }
    // a chart wider than its room (a gantt on a phone) scrolls inside its own scroller, which must fit the frame
    const scroller = chart.querySelector('[data-testid="chart-scroller"]')?.getBoundingClientRect();
    if ((scroller ?? drawn).right > frame.right + 1 || box.right > frame.right + 1) { return 'the chart is wider than its frame'; }
    if (row.bottom > box.top + 1) { return 'the chrome row covers the chart'; }
    return undefined;
  }, index);
}

/** The styles the open Settings dialog's picker offers (none when the family has one style that fits). */
function offeredStyles(page: Page): Promise<string[]> {
  return page.evaluate(() => [...document.querySelectorAll<HTMLOptionElement>('[data-testid="result-settings"] [data-testid="result-style"] select option')].map((option) => option.value));
}

export default feature({
  id: 'widgets-charts', ref: 'widgets-charts-2026-11-29 (widgets owns every chart)', title: 'Every chart family and style', viewports: ['desktop', 'phone'],
  async run(ctx) {
    const { page } = ctx;
    // charts draw without their entry animation, so each shot shows the finished drawing
    await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
    await open(ctx, '/chat', tid('session-row'));
    const session = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-testid="session-row"]')].find((row) => row.textContent.includes('Chart gallery'))?.dataset['session']);
    check(typeof session === 'string', 'the mock lists the chart gallery chat');
    await open(ctx, `/chat/${session}`, tid('result-view'));
    await page.waitForSelector(tid('chart-visual'), { visible: true });
    await settle(page, 800);
    await inEachScheme(ctx, async (shot) => {
      for (const [index, sample] of GALLERY.entries()) {
        check(isChartFamily(sample.family), `${sample.id}: ${sample.family} is a chart family of the widgets system`);
        const view = (await page.$$(tid('result-view')))[index];
        check(view !== undefined, `the gallery has a result for ${sample.id}`);
        await view.scrollIntoView();
        // a plain result offers every visual in its Settings (the 3-dot menu), not in the chrome
        await view.hover();
        const more = await view.$(tid('widget-more'));
        check(more !== null, `${sample.id}: the result has its 3-dot menu`);
        await more.click();
        await page.waitForSelector('[role="menu"] [data-value="settings"]', { visible: true });
        await page.click('[role="menu"] [data-value="settings"]');
        await page.waitForSelector(tid('result-settings'), { visible: true });
        const label = isChartFamily(sample.family) ? CHART_VISUALS[sample.family].label : sample.family;
        const picked = await page.$$eval(`${tid('result-settings-visuals')} [role="radio"]`, (buttons, name) => {
          const button = buttons.find((b) => b.textContent.trim() === name);
          if (button instanceof HTMLElement) { button.click(); return true; }
          return false;
        }, label);
        check(picked, `${sample.id}: Settings offers ${label}`);
        await settle(page, 200);
        const styles = await offeredStyles(page);
        for (const style of styles.length === 0 ? [''] : styles) {
          const picker = await page.$(`${tid('result-settings')} [data-testid="result-style"] select`);
          if (picker !== null && style !== '') { await picker.select(style); }
          await settle(page, 300);
          const problem = await overlap(page, index);
          check(problem === undefined, `${sample.id} ${style}: ${problem ?? ''}`);
        }
        await page.click(tid('result-settings-done'));
        await page.waitForSelector(tid('result-settings'), { hidden: true });
        check(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), `${sample.id}: the chat fits the screen`);
        await shot(sample.id);
      }
    }, { still: true });
  },
});
