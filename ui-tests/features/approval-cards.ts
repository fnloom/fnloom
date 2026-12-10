/**
 * Approval cards (Phase 1 item 1, s175653): a bash call whose card lists twenty files waits for approval. In the chat
 * and in the inbox the card shows the call's args (the whole command), keeps its height within the screen with its
 * own scroll, and keeps Approve and Deny in sight; the run's details window answers it with its card pinned at the
 * bottom (Phase 1 item 4). Against the mock hub's "Release hitl 0.8.0" chat.
 */
import type { Page } from 'puppeteer';
import { check, feature, open, settle, tid } from '../kit.ts';

const CARD = '[data-approval="apr_release_add"]';

/** Whether an element is wholly inside the window. */
function inWindow(page: Page, selector: string): Promise<boolean> {
  return page.$eval(selector, (el) => {
    const box = el.getBoundingClientRect();
    return box.height > 0 && box.top >= 0 && box.bottom <= window.innerHeight + 1 && box.left >= 0 && box.right <= window.innerWidth + 1;
  });
}

/**
 * The card's long list of files shows that it scrolls (its foot fades), its last file is reached by scrolling the
 * card's middle, and Approve and Deny stay in sight all the while (review 10).
 */
async function reachesLastFile(ctx: Parameters<Parameters<typeof feature>[0]['run']>[0], page: Page, card: string, where: string): Promise<void> {
  const scroll = `${card} ${tid('approval-scroll')}`;
  check(await page.$eval(scroll, (el) => el.getAttribute('data-more')) === 'bottom', `the ${where} card shows it scrolls (its foot fades)`);
  await page.$eval(scroll, (el) => { el.scrollTop = el.scrollHeight; });
  await settle(page, 300);
  const lastShown = await page.$eval(scroll, (el) => {
    const rows = el.querySelectorAll('[data-testid="sensitive-file"]');
    const last = rows[rows.length - 1]?.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    return last !== undefined && last.bottom <= box.bottom + 1 && last.top >= box.top - 1;
  });
  check(lastShown, `the ${where} card's last file is reached by scrolling`);
  check(await page.$eval(scroll, (el) => el.getAttribute('data-more')) === 'top', `the ${where} card's fade moves to the top once scrolled down`);
  check(await inWindow(page, `${card} ${tid('approve')}`) && await inWindow(page, `${card} ${tid('deny')}`), `the ${where} card's buttons stay in sight while it scrolls`);
  await ctx.shot(`${where}-scrolled`);
}

export default feature({
  id: 'approval-cards', ref: 'plan 2026-12-08 phase 1 item 1', title: 'A tall approval card keeps its buttons in sight and shows the command', viewports: ['desktop', 'phone'],
  async run(ctx) {
    const { page } = ctx;
    await open(ctx, '/chat', tid('session-row'));
    const session = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-testid="session-row"]')].find((row) => row.textContent.includes('Release hitl 0.8.0'))?.dataset['session']);
    check(typeof session === 'string', 'the mock lists the chat with the waiting git add');
    await open(ctx, `/chat/${session}`, CARD);
    await settle(page, 600);
    await ctx.shot('chat');
    check((await page.$eval(CARD, (el) => el.textContent)).includes('git add client/src/changes.js'), 'the chat\'s card shows the command');
    check(await inWindow(page, `${CARD} ${tid('approve')}`), 'Approve is in sight on the chat\'s card');
    check(await inWindow(page, `${CARD} ${tid('deny')}`), 'Deny is in sight on the chat\'s card');
    // how long it has waited, on the card and on the call's row (Phase 1 item 7b)
    check(await page.$eval(`${CARD} ${tid('approval-wait')}`, (el) => /Waiting for approval · \d+m/.test(el.textContent)), 'the card says how long the call has waited');
    check(await page.$(`${tid('run-card')} ${tid('approval-wait')}`) !== null, 'the call\'s row says it is waiting for approval');
    await reachesLastFile(ctx, page, CARD, 'chat');

    // the call's details window answers it too, its card pinned at the bottom (Phase 1 item 4)
    await open(ctx, `/chat/${session}?run=run_release_add`, `${tid('run-approval')} ${tid('approve')}`);
    await settle(page, 600);
    await ctx.shot('details');
    check(await inWindow(page, `${tid('run-approval')} ${tid('approve')}`), 'Approve is in sight in the run\'s details');
    check((await page.$eval(tid('run-approval'), (el) => el.textContent)).includes('git add client/src/changes.js'), 'the details\' card shows the command');

    await open(ctx, '/inbox', CARD);
    await (await page.$(CARD))?.scrollIntoView();
    await settle(page, 600);
    await ctx.shot('inbox');
    check((await page.$eval(CARD, (el) => el.textContent)).includes('git add client/src/changes.js'), 'the inbox card shows the command');
    check(await page.$eval(CARD, (el) => el.getBoundingClientRect().height <= window.innerHeight), 'the inbox card fits the screen');
    check(await inWindow(page, `${CARD} ${tid('approve')}`), 'Approve is in sight on the inbox card');
    check(await inWindow(page, `${CARD} ${tid('deny')}`), 'Deny is in sight on the inbox card');
    await reachesLastFile(ctx, page, CARD, 'inbox');
  },
});
