/**
 * "Branch from here" (analysis work 2026-12-29): an answer's action bar offers Branch from here, which opens a new chat
 * (in its More menu) with the chat up to that answer, saying at its top where it came from (linked back); and editing an earlier message
 * there offers Edit in a new branch beside Undo and send, so the old answers can stay where they are.
 */
import { check, feature, find, isTouch, moreAction, openSession, point, settle, textOf, tid } from '../kit.ts';

const ANSWER_BAR = '[data-testid="assistant-answer"] [data-testid="msg-actions"]';
const USER_BAR = '[data-testid="user-message"] [data-testid="msg-actions"]';

export default feature({
  id: 'chat-branch', ref: 'branch from here (2026-12-29)', title: 'Branch from here, and Edit in a new branch',
  viewports: ['desktop', 'phone'],
  async run(ctx) {
    const { page } = ctx;
    await openSession(ctx);
    await find(page, 'assistant-answer');
    if (!isTouch(ctx)) { await point(ctx, '[data-testid="assistant-answer"]'); }
    await page.waitForSelector(ANSWER_BAR, { visible: true });
    const branch = await moreAction(page, ANSWER_BAR, 'branch');
    await settle(page, 200);
    await ctx.shot('branch-action');

    const from = new URL(page.url()).pathname;
    await page.click(branch);
    await page.waitForFunction((was: string) => location.pathname !== was && location.pathname.startsWith('/chat/'), { timeout: 15_000 }, from);
    await find(page, 'branch-of');
    check((await textOf(page, 'branch-of')).includes('Branched from'), 'the branch says which chat it came from');
    const back = await page.$eval(tid('branch-of-link'), (a) => a.getAttribute('href') ?? '');
    check(back.startsWith(from), `the branch links back to the chat it came from (${back})`);
    await find(page, 'assistant-answer');
    await settle(page, 500);
    await ctx.shot('branched');
    // the "Branch made" toast sits over the composer's corner: dismissed, out of the way
    await page.click('.ui-toaster .toast button[aria-label="Dismiss"]');
    await page.waitForFunction(() => document.querySelector('.ui-toaster .toast') === null, { timeout: 5_000 });

    // editing the first message in the branch: the confirm offers Edit in a new branch beside Undo and send
    // (on touch, a message's actions open with its More tap)
    if (isTouch(ctx)) { await page.click('[data-testid="user-message"] .more-tap'); } else { await point(ctx, '[data-testid="user-message"]'); }
    await page.waitForSelector(`${USER_BAR} [data-action="edit"]`, { visible: true });
    await page.click(`${USER_BAR} [data-action="edit"]`);
    await settle(page, 300);
    await ctx.shot('editing');
    await page.click(tid('send'));
    await find(page, 'confirm-alternative');
    check((await textOf(page, 'confirm-alternative')).includes('Edit in a new branch'), 'the edit confirm offers Edit in a new branch');
    await settle(page, 300);
    await ctx.shot('edit-confirm');
    await page.keyboard.press('Escape');
  },
});
