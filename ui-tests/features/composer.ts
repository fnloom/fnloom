/**
 * The composer (chat-features 5.1, 5.11, 5.12): it grows with its text, keeps a draft across reloads, and shows its meta
 * row. The text has the box's whole width, with the tools under it, empty and with several lines.
 */
import type { Page } from 'puppeteer';
import { check, clearComposer, compose, feature, find, isTouch, openSession, tid } from '../kit.ts';

/** The text field spans the box, and the tools row sits under it, not beside it. */
export async function textFullWidth(page: Page): Promise<{ ok: boolean; detail: string }> {
  return page.$eval(tid('composer-box'), (box) => {
    const outer = box.getBoundingClientRect();
    const field = box.querySelector('textarea')?.getBoundingClientRect();
    const tools = box.querySelector('.tools')?.getBoundingClientRect();
    if (field === undefined || tools === undefined) { return { ok: false, detail: 'no field or tools' }; }
    const ok = field.width >= outer.width - 40 && tools.top >= field.bottom - 1;
    return { ok, detail: JSON.stringify({ box: outer.width, field: field.width, fieldBottom: field.bottom, toolsTop: tools.top }) };
  });
}

export default feature({
  id: 'composer', ref: 'chat-features 5.1, 5.11, 5.12', title: 'Growing input, drafts and the meta row',
  async run(ctx) {
    const { page } = ctx;
    await openSession(ctx);
    await compose(page, '');
    const before = await page.$eval(tid('composer-input'), (el) => el.getBoundingClientRect().height);
    const empty = await textFullWidth(page);
    check(empty.ok, `the empty box's text spans it, its tools underneath (${empty.detail})`);
    await ctx.shot('empty');
    await page.type(tid('composer-input'), 'line one');
    for (let i = 2; i <= 5; i++) {
      // on touch Enter breaks the line; on a keyboard it sends, so Shift+Enter breaks it
      if (isTouch(ctx)) { await page.keyboard.press('Enter'); } else { await page.keyboard.down('Shift'); await page.keyboard.press('Enter'); await page.keyboard.up('Shift'); }
      await page.keyboard.type(`line ${i}`);
    }
    const after = await page.$eval(tid('composer-input'), (el) => el.getBoundingClientRect().height);
    check(after > before, `the input grows as lines are added (${before}px → ${after}px)`);
    const lines = await textFullWidth(page);
    check(lines.ok, `several lines take the box's whole width, its tools underneath (${lines.detail})`);
    await find(page, 'composer-meta');
    await ctx.shot('draft');
    await page.reload({ waitUntil: 'networkidle0' });
    await find(page, 'composer-input');
    const kept = await page.$eval(tid('composer-input'), (el) => (el instanceof HTMLTextAreaElement ? el.value : ''));
    check(kept.includes('line 5'), 'the draft is back after a reload');
    await ctx.shot('restored');
    await clearComposer(page);
  },
});
