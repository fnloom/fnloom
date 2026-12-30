/**
 * Message actions (chat-features 3.3, 3.4, 3.13): an answer's action bar shows on hover (always on touch) as one short
 * row (copy, retry or continue, the votes, More) that fits a phone on one line; the rest (reply, details, link…) sit in
 * its More menu. Copy copies, and Copy link from the menu copies the message's link and flashes More as a check.
 */
import { check, feature, find, isTouch, menuActions, moreAction, openSession, point, settle } from '../kit.ts';

const BAR = '[data-testid="assistant-answer"] [data-testid="msg-actions"]';

export default feature({
  id: 'message-actions', ref: 'chat-features 3.3, 3.4, 3.13', title: 'Hover actions: copy, link, details',
  async run(ctx) {
    const { page } = ctx;
    const origin = new URL(ctx.url('/')).origin;
    await page.browserContext().setPermission(origin, { permission: { name: 'clipboard-read' }, state: 'granted' }, { permission: { name: 'clipboard-write' }, state: 'granted' });
    await openSession(ctx);
    await find(page, 'assistant-answer');
    if (!isTouch(ctx)) { await point(ctx, '[data-testid="assistant-answer"]'); }
    await page.waitForSelector(BAR, { visible: true });
    const actions = await page.$$eval(`${BAR} [data-action]`, (els) => els.map((el) => el.getAttribute('data-action') ?? ''));
    check(actions.includes('copy') && actions.includes('helpful') && actions.includes('unhelpful'), `the row offers copy and the votes (has ${actions.join(', ')})`);
    check(actions.length <= 4, `the row keeps to at most four actions beside More (has ${actions.join(', ')})`);
    const rows = await page.$$eval(`${BAR} button`, (els) => new Set(els.map((el) => Math.round(el.getBoundingClientRect().top))).size);
    check(rows === 1, `the bar fits on one line (${String(rows)} lines)`);
    await ctx.shot('actions');
    await page.click(`${BAR} [data-action="copy"]`);
    const copied = await page.evaluate(() => navigator.clipboard.readText()).catch(() => '');
    check(copied.length > 20, 'copy puts the answer on the clipboard');

    if (!isTouch(ctx)) { await point(ctx, '[data-testid="assistant-answer"]'); }
    const link = await moreAction(page, BAR, 'link');
    const menu = await menuActions(page);
    check(['reply', 'details', 'tree', 'link'].every((a) => menu.includes(a)), `More holds reply, details, the tree and link (has ${menu.join(', ')})`);
    await settle(page, 200);
    await ctx.shot('menu');
    await page.click(link);
    const linked = await page.evaluate(() => navigator.clipboard.readText()).catch(() => '');
    check(linked.includes('/chat/'), `Copy link puts the message's link on the clipboard (${linked})`);
    const more = await page.$eval(`${BAR} [data-testid="msg-more"]`, (el) => el.getAttribute('aria-label') ?? '');
    check(more === 'Link copied', `More flashes "Link copied" (says ${more})`);
  },
});
