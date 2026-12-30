/**
 * A chat shared to read only: the read-only note in place of the box, and its messages offering only what reads (copy,
 * details, the votes, link), never reply, edit, Retry, Undo or Continue, even on the latest turn, nor an approval to
 * answer. The chat is the mock hub's (`SHARED_VIEW_CHAT`), shared by Nora.
 */
import { check, feature, find, isTouch, menuActions, moreAction, open, point, tid } from '../kit.ts';
/** The mock hub's chat Nora shared to read only (`SHARED_VIEW_CHAT` in `packages/web/e2e/mockChat.ts`). */
const SHARED_VIEW_CHAT = 'Quarterly numbers, shared to read';

const ACTIONS = '[data-testid="assistant-answer"] [data-testid="msg-actions"]';

export default feature({
  id: 'shared-viewer', ref: 'shared chats: a viewer only reads', title: 'A chat shared to read only',
  viewports: ['desktop', 'phone'],
  async run(ctx) {
    const { page, api } = ctx;
    const sessions = await api.hub.call('sessions', { limit: 200 });
    const chat = sessions.items.find((s) => s.title === SHARED_VIEW_CHAT);
    check(chat !== undefined, `a chat named "${SHARED_VIEW_CHAT}" exists`);
    await open(ctx, `/chat/${chat.id}`, tid('thread'));
    await find(page, 'read-only');
    await find(page, 'assistant-answer');
    if (!isTouch(ctx)) { await point(ctx, '[data-testid="assistant-answer"]'); }
    await page.waitForSelector(ACTIONS, { visible: true });
    const offered = await page.$$eval('[data-action]', (els) => els.map((el) => el.getAttribute('data-action') ?? ''));
    // the rest of an answer's actions sit in its More menu
    await moreAction(page, ACTIONS, 'details');
    offered.push(...await menuActions(page));
    await page.keyboard.press('Escape');
    check(offered.includes('copy'), `a viewer can still copy (offered ${offered.join(', ')})`);
    const changes = offered.filter((action) => ['reply', 'edit', 'retry', 'undo', 'continue', 'branch'].includes(action));
    check(changes.length === 0, `a viewer is offered nothing that changes the chat (offered ${changes.join(', ')})`);
    check((await page.$(tid('composer-input'))) === null, 'a viewer has no message box');
    await ctx.shot('read-only');
  },
});
