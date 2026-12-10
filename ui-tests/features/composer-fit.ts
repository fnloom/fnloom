/**
 * The message box on a small screen (plan 2026-12-08, Phase 3 items 6 and 8): the `/` and `!` pickers fit the room
 * above the box and scroll, keeping the highlighted option in view with the arrow keys; with the keyboard up (the
 * screen's height cut, as a phone's keyboard does) the box and the row under it stay on screen.
 */
import { check, clearComposer, compose, find, feature, isPhone, openSession, settle, tid } from '../kit.ts';

export default feature({
  id: 'composer-fit', ref: 'plan 2026-12-08 Phase 3 items 6, 8', title: 'Pickers fit and scroll; the keyboard never hides the status row',
  viewports: ['desktop', 'phone', 'landscape'],
  async run(ctx) {
    const { page } = ctx;
    await openSession(ctx);
    for (const trigger of ['/', '!'] as const) {
      await compose(page, trigger);
      await find(page, 'composer-picker');
      await settle(page, 400);
      const fit = await page.$eval(tid('composer-picker'), (el) => {
        const list = el.querySelector('[role="listbox"]');
        const box = el.getBoundingClientRect();
        return { top: box.top, viewportTop: window.visualViewport?.offsetTop ?? 0, scrolls: list !== null && list.scrollHeight > list.clientHeight + 1, options: el.querySelectorAll('[role="option"]').length, listHeight: list?.clientHeight ?? 0 };
      });
      check(fit.top >= fit.viewportTop - 1, `the ${trigger} picker is not cut off at the top (${JSON.stringify(fit)})`);
      check(fit.listHeight > 0, `the ${trigger} picker shows its options (${JSON.stringify(fit)})`);
      for (let i = 0; i < Math.min(fit.options - 1, 12); i += 1) { await page.keyboard.press('ArrowDown'); }
      await settle(page, 300);
      const shown = await page.$eval(`${tid('composer-picker')} [role="option"][aria-selected="true"]`, (el) => {
        const list = el.closest('[role="listbox"]')?.getBoundingClientRect();
        const box = el.getBoundingClientRect();
        return list !== undefined && box.top >= list.top - 1 && box.bottom <= list.bottom + 1;
      });
      check(shown, `the highlighted ${trigger} option stays in view`);
      await ctx.shot(trigger === '/' ? 'commands' : 'invoke');
      await page.keyboard.press('Escape');
      await clearComposer(page);
    }

    // the keyboard up: the screen loses 40% of its height, and the message box and its status row stay on it
    if (isPhone(ctx)) {
      const size = page.viewport();
      check(size !== null, 'the page has a viewport');
      await page.click(tid('composer-input'));
      await page.setViewport({ ...size, height: Math.round(size.height * 0.6) });
      await settle(page, 600);
      const bottom = await page.$eval(tid('composer-meta'), (el) => el.getBoundingClientRect().bottom);
      const height = await page.evaluate(() => window.visualViewport?.height ?? window.innerHeight);
      check(bottom <= height + 1, `the status row stays above the keyboard (${String(bottom)} > ${String(height)})`);
      await ctx.shot('keyboard');
      await page.setViewport(size);
    }
  },
});
