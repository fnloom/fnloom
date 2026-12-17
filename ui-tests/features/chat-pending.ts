/**
 * Chat polish (batch 2026-12-16): a sent message shows once (the pending copy swaps for the hub's echo); a response
 * still pending keeps one fixed place for the typing dots and what's running, from the start of the turn to its end;
 * a file a run read shows highlighted in its language; and, on a phone, a Dense answer's line opens its calls in a
 * bottom sheet that drags to full screen (inline under the line on a desktop). Against the mock hub.
 */
import { DETAIL_CHAT, READ_CHAT } from '../../packages/web/e2e/mockChat.ts';
import { check, compose, feature, find, inEachScheme, newChat, open, sendComposer, settle, tid, type FeatureContext } from '../kit.ts';

/** A chat by its title. */
async function chatNamed(ctx: FeatureContext, title: string): Promise<string> {
  const sessions = await ctx.api.hub.call('sessions', { limit: 200 });
  const chat = sessions.items.find((s) => s.title === title);
  check(chat !== undefined, `a chat named "${title}" exists`);
  return chat.id;
}

/** Whether this viewport is a phone's (the compact shell, where Dense opens a sheet). */
const isPhone = (ctx: FeatureContext): boolean => ctx.viewport === 'phone' || ctx.viewport === 'phoneNarrow';

export default feature({
  id: 'chat-pending', ref: 'batch 2026-12-16 chat items', title: 'One copy of a sent message, a steady live place, highlighted reads, Dense in a sheet on phones',
  mockOnly: 'reads the mock hub’s seeded chats',
  viewports: ['desktop', 'phone', 'phoneNarrow'],
  async run(ctx) {
    const { page, api } = ctx;
    const readChat = await chatNamed(ctx, READ_CHAT);
    const detailChat = await chatNamed(ctx, DETAIL_CHAT);

    await inEachScheme(ctx, async (shot, scheme) => {
      // a read file, highlighted in its language
      await api.hub.call('setMyChatView', { detail: 'detailed' });
      await open(ctx, `/chat/${readChat}`, tid('thread'));
      const card = await find(page, 'run-card', 20_000);
      if (await page.$(tid('run-file-code')) === null) { await card.$eval(tid('run-line'), (el) => { if (el instanceof HTMLElement) { el.click(); } }); }
      const code = await find(page, 'run-file-code');
      await code.evaluate((el) => { el.scrollIntoView({ block: 'center' }); });
      await settle(page, 800);
      const kinds = await code.$$eval('[class^="tok-"]', (all) => [...new Set(all.map((el) => el.className))]);
      check(kinds.includes('tok-keyword') && kinds.includes('tok-string'), `the read file is highlighted (${JSON.stringify(kinds)})`);
      await shot('read-highlighted');

      // Dense: a sheet on a phone, inline on a desktop
      await api.hub.call('setMyChatView', { detail: 'dense' });
      await open(ctx, `/chat/${detailChat}`, tid('thread'));
      const line = await find(page, 'dense-line', 20_000);
      await line.evaluate((el) => { el.scrollIntoView({ block: 'center' }); });
      if (await line.evaluate((el) => el.getAttribute('aria-expanded') === 'true')) { await line.click(); await settle(page, 300); }
      await line.click();
      await settle(page, 700);
      if (isPhone(ctx)) {
        const sheet = await find(page, 'dense-sheet');
        const cards = await sheet.$$eval(tid('run-card'), (all) => all.map((el) => el.getAttribute('data-fn')));
        check(cards.length === 6 && !cards.includes('fs/send_file'), `the sheet lists the calls, the sent file staying in the answer (${JSON.stringify(cards)})`);
        check(await page.$(`${tid('thread')} ${tid('run-card')}[data-fn="fs/send_file"]`) !== null, 'the never-grouped card still shows in the answer');
        await shot('dense-sheet');
        // a drag up on the handle: the whole screen
        const grab = await find(page, 'sheet-grab');
        const box = await grab.boundingBox();
        check(box !== null, 'the sheet has a handle');
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.down();
        await page.mouse.move(box.x + box.width / 2, box.y - 260, { steps: 8 });
        await page.mouse.up();
        await settle(page, 700);
        const height = await sheet.evaluate((el) => Math.round(el.getBoundingClientRect().height));
        check(height >= (page.viewport()?.height ?? 0) - 2, `dragged up, the sheet takes the whole screen (${String(height)})`);
        await shot('dense-sheet-full');
        await page.keyboard.press('Escape');
        await settle(page, 600);
        check(await page.$(tid('dense-sheet')) === null, 'Escape closes the sheet');
      } else {
        check(await page.$(tid('dense-sheet')) === null && await page.$(tid('run-group')) !== null, 'on a desktop the line opens inline');
        await shot('dense-inline');
        await line.click();
        await settle(page, 300);
      }

      // a new turn: the sent message shows once, and the live place keeps one height from start to end
      await api.hub.call('setMyChatView', { detail: 'detailed' });
      await newChat(ctx);
      const text = `Think step by step about the plan (${scheme}).`;
      await compose(page, text);
      await sendComposer(ctx);
      const copies: number[] = [];
      const slots: number[] = [];
      for (let i = 0; i < 10; i += 1) {
        await settle(page, 350);
        copies.push(await page.$$eval(`${tid('thread')} p, ${tid('thread')} div`, (all, want) => all.filter((el) => el.children.length === 0 && el.textContent.trim() === want).length, text));
        const slot = await page.$$eval(tid('live-slot'), (all) => all.map((el) => Math.round(el.getBoundingClientRect().height)));
        slots.push(...slot);
        if (i === 2) { await shot('live-slot'); }
      }
      check(copies.every((n) => n <= 1), `the sent message never shows twice (${JSON.stringify(copies)})`);
      check(slots.length > 0 && slots.every((h) => h === slots[0]), `the live place kept one height while the turn ran (${JSON.stringify(slots)})`);
    });
    await api.hub.call('setMyChatView', {});
  },
});
