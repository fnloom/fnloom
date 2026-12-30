/**
 * Streaming (chat-features 2.3, 2.6, 3.1, 5.1): send a message; the answer streams into one assistant row. On the mock
 * hub (whose answer is markdown with a list and a code block) it is drawn whole as it grows: words once a frame,
 * markdown parsed again only from its last block, the code highlighted, nothing drawn twice.
 */
import { check, compose, count, feature, newChat, sendComposer, settle, tid } from '../kit.ts';

export default feature({
  id: 'streaming', ref: 'chat-features 2.3, 2.6, 3.1, 5.1', title: 'Send a message and watch the answer stream',
  async run(ctx) {
    const { page } = ctx;
    await newChat(ctx);
    await compose(page, 'Reply with exactly three words: hello from harness.');
    await ctx.shot('typed');
    await sendComposer(ctx);
    await page.waitForSelector(tid('user-message'), { timeout: 15_000 });
    await page.waitForSelector(`${tid('typing-indicator')}, ${tid('pending-answer')}, ${tid('assistant-answer')}`, { timeout: 60_000 });
    await ctx.shot('waiting');
    if (ctx.mock) {
      // part way: the list has come, the code block not yet
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="answer-text"] li').length >= 2, { timeout: 60_000 });
      await ctx.shot('mid-stream');
    }
    await page.waitForFunction(() => {
      const answers = document.querySelectorAll('[data-testid="answer-text"]');
      return answers.length > 0 && document.querySelector('[data-testid="session-status"]') === null;
    }, { timeout: 240_000 });
    await settle(page, 600);
    check(await count(page, 'assistant-answer') === 1, 'one turn gets one assistant answer');
    if (ctx.mock) {
      const drawn = await page.evaluate(() => {
        const text = document.querySelector('[data-testid="answer-text"]')?.closest('[data-testid="assistant-answer"]');
        return {
          items: text?.querySelectorAll('li').length ?? 0,
          blocks: text?.querySelectorAll('pre').length ?? 0,
          code: text?.querySelector('pre')?.textContent ?? '',
          coloured: text?.querySelectorAll('pre .tok-keyword').length ?? 0,
          endings: (text?.textContent ?? '').split('Want me to open the fs system next?').length - 1,
        };
      });
      check(drawn.items === 3, `the answer's list has its 3 items once (${String(drawn.items)})`);
      check(drawn.blocks === 1 && drawn.code.includes('export const read = fn({'), 'the answer has its one code block, whole');
      check(drawn.coloured > 0, 'the code block is highlighted');
      check(drawn.endings === 1, 'the last words show once');
    }
    await ctx.shot('answered');
  },
});
