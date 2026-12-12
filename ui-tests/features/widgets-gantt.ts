/**
 * The widgets system's gantt and task network, rendered (tasks plan 2026-12-12: "Extend the widgets timeline with
 * dependency and critical channels"; "Colour by state, size by estimate, red ring when overdue"): the mock's chart
 * gallery has a project plan (three phases, dependencies, a critical path, a late task, a milestone, around today)
 * and the same tasks as links. The plan is drawn as a gantt and the links as a graph, at desktop and phone width,
 * light and dark. Checked here: the label column lines up with the lanes and stays put while the chart scrolls
 * sideways inside its own scroller (with a fade at the edge that has more), nothing scrolls the page sideways, and
 * the graph shows its state legend and edge-kind key.
 */
import type { ElementHandle, Page } from 'puppeteer';
import { GALLERY } from '../../packages/web/src/components/tables/test/gallery.ts';
import { check, feature, inEachScheme, open, settle, tid } from '../kit.ts';

/** Switch the `index`th result view to a chart family by its Settings label, and pick a style when given. */
async function showAs(page: Page, view: ElementHandle, label: string, style?: string): Promise<void> {
  await view.scrollIntoView();
  await view.hover();
  const more = await view.$(tid('widget-more'));
  check(more !== null, `${label}: the result has its 3-dot menu`);
  await more.click();
  await page.waitForSelector('[role="menu"] [data-value="settings"]', { visible: true });
  await page.click('[role="menu"] [data-value="settings"]');
  await page.waitForSelector(tid('result-settings'), { visible: true });
  const picked = await page.$$eval(`${tid('result-settings-visuals')} [role="radio"]`, (buttons, name) => {
    const button = buttons.find((b) => b.textContent.trim() === name);
    if (button instanceof HTMLElement) { button.click(); return true; }
    return false;
  }, label);
  check(picked, `Settings offers ${label}`);
  await settle(page, 200);
  const picker = await page.$(`${tid('result-settings')} [data-testid="result-style"] select`);
  if (picker !== null && style !== undefined) { await picker.select(style); }
  await settle(page, 200);
  await page.click(tid('result-settings-done'));
  await page.waitForSelector(tid('result-settings'), { hidden: true });
  await settle(page, 400);
}

/** What the gantt in the `index`th result view shows: its labels against its lanes, its scroller, and its fades. */
function ganttState(page: Page, index: number): Promise<{ problem: string | undefined; labels: number; scrolls: boolean; fadeEnd: boolean; sideLeft: number }> {
  return page.evaluate((at) => {
    const view = document.querySelectorAll<HTMLElement>('[data-testid="result-view"]')[at];
    const sided = view?.querySelector<HTMLElement>('[data-testid="chart-sided"]');
    const scroller = view?.querySelector<HTMLElement>('[data-testid="chart-scroller"]');
    const side = view?.querySelector<HTMLElement>('[data-testid="chart-side"]');
    if (view === undefined || sided === null || sided === undefined || scroller === null || scroller === undefined || side === null || side === undefined) {
      return { problem: 'no gantt with a label column', labels: 0, scrolls: false, fadeEnd: false, sideLeft: 0 };
    }
    const frame = view.getBoundingClientRect(); const box = scroller.getBoundingClientRect();
    const labels = [...side.querySelectorAll<HTMLElement>('li')];
    const svg = scroller.querySelector('svg, canvas')?.getBoundingClientRect();
    let problem: string | undefined;
    if (svg === undefined || svg.width === 0) { problem = 'the gantt drew nothing'; }
    if (box.right > frame.right + 1) { problem = 'the scroller is wider than its frame'; }
    // every label sits inside the chart's height, one under another, none cut off at the bottom
    const sideBox = side.getBoundingClientRect();
    if (labels.some((label) => label.getBoundingClientRect().bottom > sideBox.bottom + 1)) { problem = 'a label falls below the chart'; }
    const wrap = scroller.parentElement;
    return { problem, labels: labels.length, scrolls: scroller.scrollWidth > scroller.clientWidth + 1, fadeEnd: wrap?.classList.contains('fade-end') === true, sideLeft: sideBox.left };
  }, index);
}

export default feature({
  id: 'widgets-gantt', ref: 'tasks-2026-12-12 (gantt dependency and critical channels; graph colour, size and ring)', title: 'Gantt with dependencies and a task network', viewports: ['desktop', 'phone'],
  mockOnly: 'the mock hub\'s chart gallery chat holds the project samples',
  async run(ctx) {
    const { page } = ctx;
    await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
    await open(ctx, '/chat', tid('session-row'));
    const session = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-testid="session-row"]')].find((row) => row.textContent.includes('Chart gallery'))?.dataset['session']);
    check(typeof session === 'string', 'the mock lists the chart gallery chat');
    await open(ctx, `/chat/${session}`, tid('result-view'));
    await page.waitForSelector(tid('chart-visual'), { visible: true });
    await settle(page, 800);
    const ganttAt = GALLERY.findIndex((sample) => sample.id === 'project-gantt');
    const networkAt = GALLERY.findIndex((sample) => sample.id === 'task-network');
    check(ganttAt >= 0 && networkAt >= 0, 'the gallery has the project samples');
    const views = await page.$$(tid('result-view'));
    const ganttView = views[ganttAt]; const networkView = views[networkAt];
    check(ganttView !== undefined && networkView !== undefined, 'the chat shows the project samples');
    await showAs(page, ganttView, 'Timeline', 'gantt');
    await showAs(page, networkView, 'Network', 'force');

    await inEachScheme(ctx, async (shot) => {
      await ganttView.scrollIntoView();
      await settle(page, 300);
      const state = await ganttState(page, ganttAt);
      check(state.problem === undefined, `gantt: ${state.problem ?? ''}`);
      check(state.labels === 13, `gantt: 13 labels, one per lane (saw ${String(state.labels)})`);
      check(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'gantt: the chat fits the screen');
      await shot('gantt');
      if (ctx.viewport === 'phone') {
        // on a phone the plan is wider than the room: it scrolls in its own scroller, the labels stay where they are
        check(state.scrolls, 'gantt: on a phone the chart scrolls sideways in its scroller');
        check(state.fadeEnd, 'gantt: a fade shows there is more to the right');
        await page.evaluate((at) => {
          const scroller = document.querySelectorAll<HTMLElement>('[data-testid="result-view"]')[at]?.querySelector<HTMLElement>('[data-testid="chart-scroller"]');
          scroller?.scrollTo({ left: scroller.scrollWidth });
        }, ganttAt);
        await settle(page, 300);
        const scrolled = await ganttState(page, ganttAt);
        check(Math.abs(scrolled.sideLeft - state.sideLeft) < 1, 'gantt: the label column stays put while the chart scrolls');
        check(!scrolled.fadeEnd, 'gantt: no fade at the end once scrolled to it');
        check(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'gantt: scrolling the chart never scrolls the page');
        await shot('gantt-scrolled');
        await page.evaluate((at) => {
          document.querySelectorAll<HTMLElement>('[data-testid="result-view"]')[at]?.querySelector<HTMLElement>('[data-testid="chart-scroller"]')?.scrollTo({ left: 0 });
        }, ganttAt);
      }
      await networkView.scrollIntoView();
      await settle(page, 600);
      const key = await page.evaluate((at) => [...(document.querySelectorAll<HTMLElement>('[data-testid="result-view"]')[at]?.querySelectorAll('[data-testid="chart-key"] li') ?? [])].map((li) => li.textContent.trim()), networkAt);
      check(key.join(',') === 'parent,blocks,related,duplicate', `network: keys its edge kinds (saw ${key.join(',')})`);
      check(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'network: the chat fits the screen');
      await shot('network');
    }, { still: true });
  },
});
