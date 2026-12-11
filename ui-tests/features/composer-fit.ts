/**
 * The message box on a small screen (plan 2026-12-08, Phase 3 items 6 and 8): the `/` and `!` pickers fit the room
 * above the box and scroll, keeping the highlighted option in view with the arrow keys; with the keyboard up (the
 * screen's height cut, as a phone's keyboard does) the box and the row under it stay on screen. Typing with the keyboard
 * up, the text keeps the box's whole width above its tools (an upright phone's page is short then, but narrow); on a
 * phone on its side a one-line message sits beside the tools and the box stacks once it wraps.
 */
import { check, clearComposer, compose, find, feature, isPhone, openSession, settle, tid, VIEWPORTS } from '../kit.ts';
import { textFullWidth } from './composer.ts';

const LONG = 'Let\'s create a "random" system and connect it. It has one fn which generates a random number between two numbers';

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

    if (ctx.viewport === 'phone') {
      // the keyboard up with interactive-widget=resizes-content (the app's meta): the page itself gets short
      const { width, height, deviceScaleFactor, isMobile, hasTouch } = VIEWPORTS.phone;
      await page.setViewport({ width, height: 460, deviceScaleFactor, isMobile, hasTouch });
      await settle(page, 300);
      await compose(page, LONG);
      await settle(page, 300);
      const typed = await textFullWidth(page);
      check(typed.ok, `with the keyboard up the text keeps the box's width, its tools underneath (${typed.detail})`);
      await ctx.shot('keyboard-typing');
      await clearComposer(page);
      await page.setViewport({ width, height, deviceScaleFactor, isMobile, hasTouch });
      await settle(page, 300);
    }
    if (ctx.viewport === 'landscape') {
      await compose(page, 'Hi');
      await settle(page, 200);
      const inline = await page.$eval(tid('composer-box'), (box) => {
        const field = box.querySelector('textarea')?.getBoundingClientRect();
        const tools = box.querySelector('.tools')?.getBoundingClientRect();
        return field !== undefined && tools !== undefined && tools.left >= field.right - 1;
      });
      check(inline, 'on a phone on its side a one-line message sits beside its tools');
      await ctx.shot('one-line');
      await page.type(tid('composer-input'), ` ${LONG} ${LONG}`);
      await settle(page, 300);
      const stacked = await textFullWidth(page);
      check(stacked.ok, `once it wraps the text takes the box's width, its tools underneath (${stacked.detail})`);
      const focused = await page.$eval(tid('composer-input'), (el) => el === document.activeElement && el instanceof HTMLTextAreaElement && el.selectionStart === el.value.length);
      check(focused, 'the box keeps focus and the caret at the end as it stacks');
      await ctx.shot('wrapped');
      await clearComposer(page);
    }

    // the keyboard up, as a phone shows it: the page keeps its size and the visual viewport (what is on screen above the
    // keyboard) shrinks by 40%; a keyboard-sized block stands in for the keyboard in the shot
    if (isPhone(ctx)) {
      await page.click(tid('composer-input'));
      const keyboard = await page.evaluate(() => {
        const viewport = window.visualViewport;
        if (viewport === null) { return 0; }
        const height = Math.round(window.innerHeight * 0.6);
        Object.defineProperty(viewport, 'height', { configurable: true, get: () => height });
        viewport.dispatchEvent(new Event('resize'));
        const keys = document.createElement('div');
        keys.dataset['testid'] = 'fake-keyboard';
        keys.textContent = 'keyboard';
        Object.assign(keys.style, { position: 'fixed', left: '0', right: '0', bottom: '0', height: `${String(window.innerHeight - height)}px`, background: '#3a3f4b', color: '#aab', display: 'grid', placeItems: 'center', zIndex: '9999', font: '14px sans-serif' });
        document.body.append(keys);
        return height;
      });
      check(keyboard > 0, 'the page has a visual viewport');
      await settle(page, 600);
      const bottom = await page.$eval(tid('composer-meta'), (el) => el.getBoundingClientRect().bottom);
      check(bottom <= keyboard + 1, `the status row stays above the keyboard (${String(bottom)} > ${String(keyboard)})`);
      const input = await page.$eval(tid('composer-input'), (el) => el.getBoundingClientRect().bottom);
      check(input <= keyboard + 1, `the message box stays above the keyboard (${String(input)} > ${String(keyboard)})`);
      await ctx.shot('keyboard');
    }
  },
});
