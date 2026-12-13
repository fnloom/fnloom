/**
 * Save as widget from a chat result (Phil, 2026-12-13: "I should be able to save any in chat widget"): a saved
 * query's run drawn as bars (`hub/data.tasks_per_state`) offers "Save as widget" in its card's 3-dot menu while the
 * widgets system is live; it asks for the widget's name (suggested from the result), saves it as the person's run in
 * the chat (`widgets/save_widget`) and says "Widget saved" with a way to open it. Against the mock hub's samples.
 */
import { check, feature, open, settle, tid } from '../kit.ts';

export default feature({
  id: 'save-widget', ref: 'Phil 2026-12-13 (save any chat result as a widget)', title: 'Save a chat result as a widget', viewports: ['desktop', 'phone'],
  mockOnly: 'it saves into the mock hub\'s sample chat',
  async run(ctx) {
    const { page } = ctx;
    await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
    await open(ctx, '/chat', tid('session-row'));
    const session = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-testid="session-row"]')].find((row) => row.textContent.includes('Tasks per state'))?.dataset['session']);
    check(typeof session === 'string', 'the mock lists the tasks-per-state chat');
    await open(ctx, `/chat/${session}`, tid('result-view'));
    await settle(page, 800);

    // drawn as bars, as Phil had it
    const view = await page.$(tid('result-view'));
    check(view !== null, 'the result is drawn');
    if (await view.evaluate((el) => el.getAttribute('data-visual')) !== 'category') {
      await view.hover();
      await (await view.$(tid('widget-more')))?.click();
      await page.waitForSelector('[role="menu"]', { visible: true });
      await page.click('[role="menu"] [data-value="settings"]');
      await page.waitForSelector(tid('result-settings'), { visible: true });
      await page.evaluate(() => {
        const bars = [...document.querySelectorAll<HTMLElement>('[data-testid="result-settings-visuals"] [role="radio"]')].find((option) => option.textContent.includes('Bars') || option.getAttribute('aria-label') === 'Bars');
        bars?.click();
      });
      await page.click(tid('result-settings-done'));
      await page.waitForSelector(tid('result-settings'), { hidden: true });
      await settle(page, 600);
    }
    check(await view.evaluate((el) => el.getAttribute('data-visual')) === 'category', 'the result shows as bars');

    // the menu offers Save as widget
    await view.evaluate((el) => { el.scrollIntoView({ block: 'center', behavior: 'instant' }); });
    await view.hover();
    await (await view.$(tid('widget-more')))?.click();
    await page.waitForSelector('[role="menu"] [data-value="save-widget"]', { visible: true });
    await settle(page, 300);
    await ctx.shot('menu');

    // its name, suggested from the result
    await page.click('[role="menu"] [data-value="save-widget"]');
    await page.waitForSelector(tid('save-widget-form'), { visible: true });
    await settle(page, 400);
    const suggested = await page.$eval(`${tid('save-widget-name')} input`, (input) => (input instanceof HTMLInputElement ? input.value : ''));
    check(suggested === 'Tasks per state', `the name suggested is the result's ("${suggested}")`);
    await ctx.shot('name');

    // saved as the person's run in the chat, then said so
    await page.click(tid('save-widget-save'));
    await page.waitForFunction(() => [...document.querySelectorAll('.ui-toaster .toast')].some((toast) => toast.textContent.includes('Widget saved')), { timeout: 15_000 });
    await page.waitForSelector(tid('save-widget-form'), { hidden: true });
    await settle(page, 500);
    const action = await page.evaluate(() => [...document.querySelectorAll('.ui-toaster .toast')].find((toast) => toast.textContent.includes('Widget saved'))?.querySelector('button')?.textContent.trim() ?? '');
    check(action.includes('Open'), 'the toast opens the widget');
    await ctx.shot('saved');
  },
});
