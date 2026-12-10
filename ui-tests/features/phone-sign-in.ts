/**
 * One-tap phone sign-in on the phone's side (plan 1208 phase 5 items 2 and 3): a link that was used already or has
 * expired lands on the sign-in form saying what to do, and the password field shows and hides what is typed.
 */
import { check, feature, find, open, settle, tid } from '../kit.ts';

export default feature({
  id: 'phone-sign-in', ref: 'plan 1208 phase 5', title: 'Phone sign-in link used or expired', signedOut: true, viewports: ['desktop', 'phone'],
  async run(ctx) {
    const { page } = ctx;
    await open(ctx, '/sign-in#phone=used-already', tid('sign-in-form'));
    await find(page, 'sign-in-problem');
    check(!page.url().includes('#phone='), 'the token leaves the address');
    await page.type('input[type="password"]', 'secret words');
    await page.click(tid('reveal-password'));
    await settle(page);
    check(await page.$eval('input[name="password"]', (el) => el.getAttribute('type')) === 'text', 'show password shows it');
    await ctx.shot('link-used');
  },
});
