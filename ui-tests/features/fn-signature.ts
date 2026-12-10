/**
 * A fn's signature in the fn window (plan 2026-12-08, Phase 3 item 9): a long signature (`hub/subagent`'s, on the mock's `fs/shell`) reads as a list
 * of its args (name, type, optional, the doc underneath), with "Show as code" giving it as highlighted gin, one arg per
 * line with its doc comment above it. The window's header stays put while its body scrolls under it.
 */
import { check, feature, find, isPhone, openSession, settle, tid } from '../kit.ts';

export default feature({
  id: 'fn-signature', ref: 'plan-2026-12-08 3.9', title: 'Fn signatures read as args, or as highlighted code',
  viewports: ['desktop', 'phone'],
  async run(ctx) {
    const { page } = ctx;
    await openSession(ctx);
    const url = new URL(page.url());
    url.searchParams.set('fn', 'fs/shell');
    await page.goto(url.toString(), { waitUntil: 'networkidle0' });
    await find(page, 'fn-signature');
    await settle(page);
    await ctx.shot('fn-window');
    const args = await page.$$(tid('signature-arg'));
    if (args.length > 0) {
      check(args.length >= 5, `the signature lists each arg (saw ${args.length})`);
      // scroll the window's body down to the signature: the header (its title) stays in view
      await page.$eval(tid('fn-signature'), (el) => { el.scrollIntoView({ block: 'center' }); });
      await settle(page);
      const header = await page.$eval('[role="dialog"] h2', (el) => { const r = el.getBoundingClientRect(); return r.top >= 0 && r.bottom <= window.innerHeight; });
      check(header, "the fn window's title stays in view while its body scrolls");
      await ctx.shot('fn-window-scrolled');
      await page.click(tid('signature-as-code'));
      await settle(page);
      check((await page.$$(tid('signature-code'))).length > 0, 'Show as code draws the signature as gin');
      await page.$eval(tid('signature-code'), (el) => { el.scrollIntoView({ block: 'start' }); });
      await settle(page);
      await ctx.shot(isPhone(ctx) ? 'fn-window-code-phone' : 'fn-window-code');
      // back to the list, so the choice doesn't carry into other features
      await page.click(tid('signature-as-code'));
    }
  },
});
