/**
 * The tasks system's pages on the mock hub's sample project (two boards, 26 tasks with parents, dependencies, a
 * critical path, overdue tasks, agents and players): the home (Tasks in the sidebar), each view (list, tree, board,
 * graph, gantt), a task's panel and page (with its executor runs), the new-task form and the setup (with repeats), at desktop and phone, light and dark. It
 * checks that nothing scrolls the page sideways, that the filters live in the URL and go along to another view, and
 * that a move on the board reaches the task (the mock applies it).
 */
import type { Page } from 'puppeteer';
import { check, count, feature, find, inEachScheme, isPhone, open, settle, tid, type FeatureContext } from '../kit.ts';

/** How far the page reaches past the screen's right edge, in pixels. */
function overflow(page: Page): Promise<number> {
  return page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth);
}

async function fits(ctx: FeatureContext, where: string): Promise<void> {
  const past = await overflow(ctx.page);
  check(past <= 1, `${where}: nothing reaches past the screen's edge (it reaches ${String(past)}px past it)`);
}

const WEB = 'rec_board_web';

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
      await open(ctx, '/s/tasks/board?lanes=assignee', tid('tasks-board'));
      await find(page, 'board-card');
      await settle(page, 500);
      await shot('board-lanes');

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
      await settle(page, 600);
      await fits(ctx, 'a task\'s page');
      await shot('task-page');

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
  },
});
