/**
 * Chats talking to chats (`hub/chat_send`), against the mock hub with `FNLOOM_UI_MOCK_CHAT_MESSAGES=true`: the chat a
 * message went to shows it as one collapsed row, "Received message from Planning" (a link to that chat), that opens to
 * the message; the sending chat's call row says "Sent to Launch checklist".
 */
import { check, feature, find, open, settle, show, tid } from '../kit.ts';

export default feature({
  id: 'chat-messages', ref: 'chat messages 2026-12-10', title: 'A message received from another chat', viewports: ['desktop', 'phone'],
  async run(ctx) {
    const { page } = ctx;
    if (!ctx.mock) { return; }
    const sessions = await ctx.api.hub.call('sessions', {});
    const target = sessions.items.find((s) => s.title === 'Launch checklist');
    const sender = sessions.items.find((s) => s.title === 'Planning');
    if (target === undefined || sender === undefined) { return; }
    await open(ctx, `/chat/${target.id}`, tid('thread'));
    const row = await find(page, 'received-row');
    check(await row.evaluate((el) => el.getAttribute('data-collapsed')) === 'true', 'the received row starts collapsed');
    const line = await page.$eval(tid('received-row'), (el) => (el instanceof HTMLElement ? el.innerText : el.textContent).replace(/\s+/g, ' ').trim());
    check(line.startsWith('Received message from Planning'), `the row names the sending chat (${line})`);
    check(await page.$(tid('received-body')) === null, 'collapsed, its text is hidden');
    await show(page, tid('received-row'));
    await settle(page);
    await ctx.shot('received-collapsed');

    await page.click(tid('received-toggle'));
    await find(page, 'received-body');
    check((await page.$eval(tid('received-body'), (el) => el.textContent)).includes('12 March'), 'expanded, it shows the message');
    await show(page, tid('received-row'));
    await settle(page);
    await ctx.shot('received-expanded');
    // put the preference back, so the next run starts collapsed again
    await page.click(tid('received-toggle'));
    await settle(page);

    // the sending chat: its call row says where the message went
    await open(ctx, `/chat/${sender.id}`, tid('thread'));
    await page.waitForSelector(`${tid('run-card')}[data-fn="hub/chat_send"], ${tid('run-group-toggle')}`, { timeout: 10_000 });
    const group = await page.$(`${tid('run-group-toggle')}[aria-expanded="false"]`);
    if (group !== null) { await group.click(); }
    await page.waitForSelector(`${tid('run-card')}[data-fn="hub/chat_send"] ${tid('run-done-words')}`, { timeout: 10_000 });
    const words = await page.$eval(`${tid('run-card')}[data-fn="hub/chat_send"] ${tid('run-done-words')}`, (el) => el.textContent.trim());
    check(words === 'Sent to Launch checklist', `the call row says where it went (${words})`);
    await show(page, `${tid('run-card')}[data-fn="hub/chat_send"]`);
    await settle(page);
    await ctx.shot('sent-to');
  },
});
