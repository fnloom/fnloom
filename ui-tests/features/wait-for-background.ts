/**
 * "Wait for these" (2026-12-17): a chat with a plan running in the background offers the switch at the end of the
 * Background strip; sending with it on holds the message (marked waiting, a bar above the message box with Send now
 * and Cancel); Send now sends it and the assistant answers. Against the mock hub.
 */
import { check, compose, feature, find, inEachScheme, newChat, sendComposer, settle, tid } from '../kit.ts';

export default feature({
  id: 'wait-for-background', ref: 'n16 background gate', title: 'Wait for these: a message held for the background runs, then sent',
  mockOnly: 'the mock hub keeps a plan running in the background',
  viewports: ['desktop', 'phone'],
  async run(ctx) {
    const { page } = ctx;
    await inEachScheme(ctx, async (shot) => {
      await newChat(ctx);
      await compose(page, 'Plan the office move in the background');
      await sendComposer(ctx);
      const wait = await find(page, 'background-wait', 20_000);
      await settle(page, 600);
      check(await wait.evaluate((el) => el.textContent.trim()) === 'Wait for these', 'the strip offers Wait for these');
      await shot('strip');
      await wait.click();
      await settle(page, 300);
      check(await page.$eval(tid('background-wait'), (el) => el.getAttribute('aria-pressed')) === 'true', 'the switch is on');
      await shot('switch-on');
      await compose(page, 'Once the plan is ready, book a van for Friday');
      await sendComposer(ctx);
      const bar = await find(page, 'waiting-message');
      await settle(page, 600);
      check((await bar.evaluate((el) => el.textContent)).includes('Waiting for 1 background run, then sending'), 'the bar says what it waits for');
      check(await page.$(tid('message-waiting')) !== null, 'the message is marked waiting');
      await shot('held');
      await page.click(tid('waiting-now'));
      await page.waitForSelector(tid('waiting-message'), { hidden: true, timeout: 10_000 });
      await settle(page, 1_200);
      await shot('sent-now');
    });
  },
});
