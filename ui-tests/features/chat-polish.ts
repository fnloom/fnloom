/**
 * Chat polish (plan 2026-12-08, Phase 3 item 5): the row under the composer never cuts a word short (words give way to
 * icons with tooltips when they don't fit), and the compaction form's "% of window | Tokens" switch sits on its
 * field's label line, not beside the hint.
 */
import type { Page } from 'puppeteer';
import { check, feature, find, hasListColumn, openSession, openSettingsSection, settle, tid, type FeatureContext } from '../kit.ts';

/** Words in the composer's meta row that are cut short (their text wider than their box). */
function clipped(page: Page): Promise<string[]> {
  return page.$$eval(`${tid('composer-meta')} .text`, (els) => els.filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent));
}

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
  id: 'chat-polish', ref: 'plan 2026-12-08 Phase 3 item 5', title: 'The status row never cuts words; the size switch lines up',
  viewports: ['desktop', 'laptop', 'tablet', 'phone'],
  async run(ctx) {
    const { page } = ctx;
    await openSession(ctx);
    const meta = await find(page, 'composer-meta');
    await meta.scrollIntoView();
    await settle(page, 600);
    const cut = await clipped(page);
    check(cut.length === 0, `no word in the status row is cut short (${cut.join(', ')})`);
    const overflow = await page.$eval(tid('composer-meta'), (el) => el.scrollWidth - el.clientWidth);
    check(overflow <= 1, `the status row fits its width (${String(overflow)}px over)`);
    await ctx.shot('status-row');

    await openSettings(ctx);
    await openSettingsSection(page, 'compaction');
    const unit = await find(page, 'compaction-size-unit');
    await unit.scrollIntoView();
    await settle(page, 400);
    const placed = await page.$eval(tid('compaction-size-unit'), (el) => {
      const size = el.closest('.size');
      const input = size?.querySelector('input');
      return input === null || input === undefined ? undefined : { switchBottom: el.getBoundingClientRect().bottom, inputTop: input.getBoundingClientRect().top };
    });
    check(placed !== undefined && placed.switchBottom <= placed.inputTop + 1, `the size switch sits above its field, on the label line (${JSON.stringify(placed)})`);
    await ctx.shot('compaction-size');
  },
});
