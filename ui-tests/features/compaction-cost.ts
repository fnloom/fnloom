/**
 * Compaction by cost (plan 2026-12-08, compaction tools decision): the compaction settings say how long the prompt
 * cache lasts and offer "Always use compaction model for compaction" (Default, On, Off), which fits its row at every
 * width and can be saved.
 */
import { check, feature, find, hasListColumn, openSession, openSettingsSection, settle, tid, type FeatureContext } from '../kit.ts';

/** Open the chat's settings, as a person does on this screen. */
async function openSettings(ctx: FeatureContext): Promise<void> {
  const { page } = ctx;
  if (!hasListColumn(ctx)) {
    await page.click(tid('chat-menu'));
    await settle(page);
    const items = await page.$$('[role="menuitem"]');
    for (const item of items) { if ((await item.evaluate((n) => n.textContent)).toLowerCase().includes('settings')) { await item.click(); break; } }
  } else {
    await page.click(tid('open-settings'));
  }
  await find(page, 'session-settings');
  await settle(page);
}

export default feature({
  id: 'compaction-cost', ref: 'plan 2026-12-08 compaction tools decision', title: 'Compaction settings: the prompt cache and "Always use compaction model"',
  viewports: ['desktop', 'phone'],
  async run(ctx) {
    const { page } = ctx;
    await openSession(ctx);
    await openSettings(ctx);
    await openSettingsSection(page, 'compaction');
    const always = await find(page, 'session-compaction-settings-always');
    await always.scrollIntoView();
    await settle(page, 400);
    const text = await page.$eval(tid('session-compaction-settings'), (el) => el.textContent);
    check(text.includes('Prompt cache lasts (minutes)'), 'the cache setting is named for what it is');
    check(text.includes('Always use compaction model for compaction'), 'the always setting is there');
    const fits = await page.$eval(tid('session-compaction-settings-always'), (el) => {
      const form = el.closest('[data-testid="session-compaction-settings"]');
      return form === null ? false : el.getBoundingClientRect().right <= form.getBoundingClientRect().right + 1;
    });
    check(fits, 'the Default/On/Off switch fits inside the form');
    const options = await page.$$(`${tid('session-compaction-settings-always')} [role=radio]`);
    check(options.length === 3, 'Default, On and Off');
    await options[1]?.click();
    await settle(page, 300);
    const disabled = await page.$eval(tid('session-compaction-settings-save'), (el) => el.hasAttribute('disabled'));
    check(!disabled, 'choosing On can be saved');
    await ctx.shot('compaction-always');
  },
});
