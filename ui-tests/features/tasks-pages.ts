/**
 * The tasks system's pages on the mock hub's sample project (two boards, 26 tasks with parents, dependencies, a
 * critical path, overdue tasks, agents and players): the home (Tasks in the sidebar), each view (list, tree, board,
 * graph, gantt), the board with columns and lanes by other fields (a task type's own choice field among them, once
 * the board is filtered to the type; its headers staying at the top and its lane titles
 * at the left as it scrolls), a task's panel and page (its fields as cells, one open to change in place, people by
 * name, its executor runs; the page at 360px wide too), the new-task form and the setup (with repeats), at desktop and
 * phone, light and dark; on a phone, the Filters sheet with the board's columns and lanes. It checks that nothing
 * scrolls the page sideways, that the filters live in the URL and go along to another view, that a move on the board
 * reaches the task (the mock applies it), that a field changed in place does too, and that the board stays live: a
 * move made in another tab shows here without touching this one.
 */
import type { Page } from 'puppeteer';
import { check, count, feature, find, inEachScheme, isPhone, open, settle, tid, VIEWPORTS, type FeatureContext } from '../kit.ts';

/** How far the page reaches past the screen's right edge, in pixels. */
function overflow(page: Page): Promise<number> {
  return page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth);
}

async function fits(ctx: FeatureContext, where: string): Promise<void> {
  const past = await overflow(ctx.page);
  check(past <= 1, `${where}: nothing reaches past the screen's edge (it reaches ${String(past)}px past it)`);
}

const WEB = 'rec_board_web';
const OFFICE = 'rec_board_office';

/** The values the board's columns picker offers (in the bar: on a phone it is in the Filters sheet). */
function groupingOptions(page: Page): Promise<string[]> {
  return page.$$eval('[data-testid="board-columns"] option', (options) => options.map((option) => option.getAttribute('value') ?? ''));
}

export default feature({
  id: 'tasks-pages', ref: 'tasks views (2026-12-12)', title: 'Tasks pages: home, list, tree, board, graph, gantt, a task, setup',
  viewports: ['desktop', 'phone'],
  mockOnly: 'the mock hub\'s sample tasks project (mockTasks.ts)',
  async run(ctx) {
    const { page } = ctx;
    await inEachScheme(ctx, async (shot) => {
      // the home: what is mine, ready, due, overdue, waiting on me
      await open(ctx, '/s/tasks/home', tid('tasks-home-page'));
      await find(page, 'home-overdue');
      await settle(page, 600);
      check(await count(page, 'tile-overdue') === 1, 'the home counts what is overdue');
      await fits(ctx, 'the tasks home');
      await shot('home');

      // the list, filtered in the URL
      await open(ctx, `/s/tasks/list?board=${WEB}`, tid('tasks-list'));
      await find(page, isPhone(ctx) ? 'task-card' : 'task-row');
      await settle(page, 500);
      await fits(ctx, 'the list');
      await shot('list');
      await open(ctx, `/s/tasks/list?board=${WEB}&due=overdue`, tid('tasks-list'));
      await find(page, 'pill-due');
      await settle(page, 400);
      await shot('list-overdue');
      // the filters go along to another view
      await page.click(tid('view-board'));
      await page.waitForSelector(tid('tasks-board'), { timeout: 15_000 });
      check(new URL(page.url()).searchParams.get('due') === 'overdue', 'the filters go along to the board view');

      await open(ctx, `/s/tasks/tree?board=${WEB}`, tid('tasks-tree'));
      await find(page, 'tree-row');
      await settle(page, 500);
      await fits(ctx, 'the tree');
      await shot('tree');

      await open(ctx, `/s/tasks/board?board=${WEB}`, tid('tasks-board'));
      await find(page, 'board-card');
      await settle(page, 500);
      await fits(ctx, 'the board');
      await shot('board');
      if (isPhone(ctx)) {
        // the board's columns and lanes pickers sit in the Filters sheet
        await page.click(tid('tasks-filters'));
        await find(page, 'tasks-view-tools');
        await settle(page, 400);
        check(await count(page, 'board-columns') === 1, 'the Filters sheet has the columns picker on a phone');
        await shot('board-filters');
        await page.keyboard.press('Escape');
        await settle(page, 300);
      }
      await open(ctx, `/s/tasks/board?board=${WEB}&lanes=assignee`, tid('tasks-board'));
      await find(page, 'board-card');
      await settle(page, 500);
      await shot('board-lanes');
      // scrolled down and sideways: the column headers stay at the top, the lane titles at the left
      const stuck = await page.$eval(tid('board-scroller'), (box) => {
        box.scrollTop = 420; box.scrollLeft = 260;
        const heads = box.querySelector('[data-testid="board-heads"]')?.getBoundingClientRect();
        const titles = [...box.querySelectorAll('.lane-title')].map((t) => t.getBoundingClientRect()).filter((r) => r.bottom > box.getBoundingClientRect().top + 60 && r.top < box.getBoundingClientRect().bottom);
        const outer = box.getBoundingClientRect();
        return { head: Math.abs((heads?.top ?? -99) - outer.top), title: titles.length === 0 ? -1 : Math.abs((titles[0]?.left ?? -99) - outer.left), scrolled: box.scrollTop > 0 && box.scrollLeft > 0 };
      });
      check(stuck.scrolled, 'the board scrolls down and sideways in its own box');
      check(stuck.head <= 1, `the column headers stay at the top of the board (${String(stuck.head)}px off)`);
      check(stuck.title >= 0 && stuck.title <= 40, `a lane title stays at the board's left (${String(stuck.title)}px off)`);
      await settle(page, 300);
      await shot('board-lanes-scrolled');
      // any field as the columns, another as the lanes
      await open(ctx, `/s/tasks/board?board=${WEB}&columns=priority&lanes=assignee`, tid('tasks-board'));
      await find(page, 'board-card');
      await settle(page, 500);
      check(await count(page, 'column-urgent') === 1, 'the board has a column per priority');
      await fits(ctx, 'the board by priority');
      await shot('board-priority-by-assignee');
      // sub-statuses as columns: the same words under two states are one column; one no longer listed is muted
      await open(ctx, `/s/tasks/board?board=${WEB}&columns=subStatus`, tid('tasks-board'));
      await find(page, 'board-card');
      await settle(page, 500);
      const heads = await page.$$eval('[data-testid^="column-"]', (els) => els.map((el) => el.textContent.trim()));
      check(heads.filter((h) => h.startsWith('Waiting on vendor')).length === 1, `one "Waiting on vendor" column for open and active tasks (${heads.join(', ')})`);
      await fits(ctx, 'the board by sub-status');
      await shot('board-by-sub-status');
      // a task type's own choice field as columns: offered once the board is filtered to the type (the office board
      // has tasks of no type, so not before), a column per room in the field's order, the jobs with no room last
      await open(ctx, `/s/tasks/board?board=${OFFICE}`, tid('tasks-board'));
      await find(page, 'board-card');
      // (on a phone the pickers are in the Filters sheet: checked on the desktop)
      if (!isPhone(ctx)) { check(!(await groupingOptions(page)).includes('field:room'), 'the board offers no Room columns while some tasks have no type'); }
      await open(ctx, `/s/tasks/board?board=${OFFICE}&type=rec_type_move&columns=field:room`, tid('tasks-board'));
      await find(page, 'board-card');
      await settle(page, 500);
      if (!isPhone(ctx)) { check((await groupingOptions(page)).includes('field:room'), 'the board offers Room columns for the Move job type'); }
      const rooms = await page.$$eval('[data-testid^="column-"]', (els) => els.map((el) => el.querySelector('.head-label')?.textContent.trim() ?? ''));
      check(rooms.join(', ') === 'Kitchen, Desks, Meeting room, Storeroom, No room', `a column per room, in the field's order, then no room (${rooms.join(', ')})`);
      check(await page.$$eval(`${tid('cell-Kitchen')} ${tid('board-card')}`, (cards) => cards.length) === 2, 'both kitchen jobs are in the Kitchen column');
      await fits(ctx, 'the board by a type\'s field');
      await shot('board-by-type-field');

      await open(ctx, `/s/tasks/graph?board=${WEB}`, tid('tasks-graph'));
      await find(page, 'graph-canvas');
      await settle(page, 1_500);
      await fits(ctx, 'the graph');
      await shot('graph');

      await open(ctx, `/s/tasks/gantt?board=${WEB}`, tid('tasks-gantt'));
      await find(page, 'chart-visual');
      await settle(page, 1_500);
      await fits(ctx, 'the gantt');
      await shot('gantt');

      // a task: its panel beside the list, and its own page
      await open(ctx, `/s/tasks/list?board=${WEB}&task=rec_t_design`, tid('task-panel'));
      await find(page, 'detail-history');
      await settle(page, 600);
      await fits(ctx, 'a task\'s panel');
      await shot('task-panel');
      await open(ctx, '/s/tasks/task/rec_t_design', tid('task-detail'));
      await find(page, 'detail-history');
      await settle(page, 800);
      await fits(ctx, 'a task\'s page');
      const facts = await page.$eval(tid('detail-fields'), (el) => el.textContent);
      check(!facts.includes('act_admin'), 'the task page names people, not their ids');
      check(facts.includes('Ada Admin') && facts.includes('You, until'), 'who made it and who claimed it read as names');
      check(facts.includes('Designing'), 'the task page shows its sub-status');
      await shot('task-page');
      // a field opens in place to change
      await page.click(`${tid('cell-categories')} button`);
      await find(page, 'detail-categories-save');
      await settle(page, 300);
      await shot('task-edit-in-place');
      await page.keyboard.press('Escape');
      if (isPhone(ctx)) {
        await page.setViewport({ ...VIEWPORTS.phone, width: 360 });
        await settle(page, 600);
        await fits(ctx, 'a task\'s page at 360px');
        await shot('task-page-360');
        await page.setViewport({ ...VIEWPORTS.phone });
        await settle(page, 300);
      }

      // a task an executor failed on: its executor runs, the Run button
      await open(ctx, '/s/tasks/task/rec_t_redirects', tid('detail-runs'));
      await find(page, 'detail-run');
      await settle(page, 500);
      await fits(ctx, 'a task\'s executor runs');
      await shot('task-runs');

      await open(ctx, `/s/tasks/list?board=${WEB}&new=1`, tid('task-form'));
      await settle(page, 500);
      await shot('new-task');

      for (const tab of ['boards', 'types', 'categories', 'players', 'executors', 'repeats']) {
        await open(ctx, `/s/tasks/setup/${tab}`, tid(`setup-${tab}`));
        await settle(page, 400);
        await fits(ctx, `the setup's ${tab}`);
        if (tab !== 'categories' && tab !== 'players') { await shot(`setup-${tab}`); }
      }
    }, { still: true });

    // a move on the board reaches the task: "Draw a new site icon" is ready; Move to… Active starts it (once: the
    // mock keeps the change, so the desktop run makes it)
    if (isPhone(ctx)) { return; }
    await open(ctx, `/s/tasks/board?board=${WEB}`, tid('tasks-board'));
    await find(page, 'board-card');
    const activeCards = `${tid('cell-active')} ${tid('board-card')}`;
    const before = await page.$$eval(activeCards, (cards) => cards.length);
    let moved = false;
    for (const card of await page.$$(tid('board-card'))) {
      if (!(await card.evaluate((el) => el.textContent)).includes('Draw a new site icon')) { continue; }
      const select = await card.$(`${tid('quick-state')} select`);
      if (select !== null) { await select.select('active'); moved = true; }
      break;
    }
    check(moved, 'the ready task has Move to… on its card');
    await page.waitForFunction((sel: string, n: number) => document.querySelectorAll(sel).length > n, { timeout: 15_000 }, activeCards, before);
    await settle(page, 400);
    await ctx.shot('board-after-move');

    // a field changed in place reaches the task: "Draw a new site icon" goes from low to urgent
    await open(ctx, '/s/tasks/task/rec_t_icon', tid('task-detail'));
    await find(page, 'cell-priority');
    await page.click(`${tid('cell-priority')} button`);
    await find(page, 'priority-urgent');
    await page.click(tid('priority-urgent'));
    await page.waitForFunction(() => document.querySelector('[data-testid="cell-priority"]')?.textContent.includes('Urgent') === true, { timeout: 15_000 });
    await settle(page, 400);
    await ctx.shot('task-after-edit');

    // the board stays live: a move made elsewhere (another tab, as another person or an agent would) shows here without
    // touching this page, at the next live read (it reads at once when the page comes back into view)
    await open(ctx, `/s/tasks/board?board=${WEB}`, tid('tasks-board'));
    await find(page, 'board-card');
    const activeBefore = await page.$$eval(activeCards, (cards) => cards.length);
    const other = await page.browserContext().newPage();
    await other.evaluateOnNewDocument('globalThis.__name = (fn) => fn;');
    await other.setViewport(VIEWPORTS.desktop);
    await other.goto(ctx.url(`/s/tasks/board?board=${WEB}`));
    await other.waitForSelector(tid('board-card'), { timeout: 15_000 });
    let elsewhere = '';
    for (const card of await other.$$(tid('board-card'))) {
      const inActive = await card.evaluate((el) => el.closest('[data-testid="cell-active"]') !== null);
      const select = await card.$(`${tid('quick-state')} select`);
      if (inActive || select === null || !(await select.$$eval('option', (options) => options.some((o) => o.getAttribute('value') === 'active')))) { continue; }
      elsewhere = await card.evaluate((el) => el.textContent.trim().slice(0, 40));
      await select.select('active');
      break;
    }
    check(elsewhere !== '', 'another tab has a task it can start');
    await other.waitForFunction((sel: string, n: number) => document.querySelectorAll(sel).length > n, { timeout: 15_000 }, activeCards, activeBefore);
    await other.close();
    // nothing on this page re-reads unless the page keeps itself live: coming back into view reads at once (the other
    // tab may already have sent this one through hidden and back)
    await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await page.waitForFunction((sel: string, n: number) => document.querySelectorAll(sel).length > n, { timeout: 15_000 }, activeCards, activeBefore);
    await settle(page, 400);
    await ctx.shot('board-live');
  },
});
