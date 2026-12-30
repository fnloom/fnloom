/**
 * Settings › Account: the devices signed in to your account (this one marked, the others by when they were last seen)
 * and signing one out or all the others; and changing your password: a wrong current one is refused plainly, the right
 * one changes it and signs the other devices out. The mock hub only: on a real hub it would sign the run's own API
 * session out. The password goes back to the run's at the end, so the next viewport signs in.
 */
import type { Page } from 'puppeteer';
import { check, count, feature, find, open, settle, textOf, tid, uiEnv } from '../kit.ts';

/** Type into a field found by its test id (the input inside it), replacing what is there. */
async function typeIn(page: Page, id: string, text: string): Promise<void> {
  const input = `${tid(id)} input, input${tid(id)}`;
  await page.$eval(input, (el) => { if (el instanceof HTMLInputElement) { el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); } });
  await page.type(input, text);
}

export default feature({
  id: 'account-security', ref: 'analysis 2026-12-29 account', title: 'Your password and signed-in devices', viewports: ['desktop', 'phone'],
  mockOnly: 'it changes the admin\u2019s password and signs devices out, which on a real hub would end the run\u2019s own API session',
  async run(ctx) {
    const { page } = ctx;
    const settings = uiEnv.parse();
    await open(ctx, '/settings/account', tid('devices-card'));
    await find(page, 'device-current');
    await (await page.$(tid('devices-card')))?.scrollIntoView();
    await settle(page, 400);
    check(await count(page, 'device') === 2, 'the two other devices are listed');
    const listed = await textOf(page, 'devices-list');
    check(listed.includes('This device'), 'this device is marked');
    check(listed.includes('Safari on iPhone') && listed.includes('The command line'), 'the others are named by what they are');
    await ctx.shot('devices');

    // sign the iPhone out: it goes from the list
    await page.click(tid('device-sign-out'));
    await page.waitForFunction((sel) => document.querySelectorAll(sel).length === 1, { timeout: 10_000 }, tid('device'));
    check(!(await textOf(page, 'devices-list')).includes('iPhone'), 'the signed-out device is gone');

    // the password: a wrong current one is refused plainly
    await (await page.$(tid('password-card')))?.scrollIntoView();
    await typeIn(page, 'password-current', 'not my password');
    await typeIn(page, 'password-new', 'a brand new password');
    await typeIn(page, 'password-again', 'a brand new password');
    await page.click(tid('password-change'));
    await find(page, 'password-problem');
    check((await textOf(page, 'password-problem')).includes('isn’t your current password'), 'a wrong current password says so');
    await settle(page, 300);
    await ctx.shot('password-wrong');

    // the right one changes it, and the other devices are signed out
    await typeIn(page, 'password-current', settings.FNLOOM_UI_PASSWORD);
    await page.click(tid('password-change'));
    await find(page, 'devices-alone');
    check(await count(page, 'device') === 0, 'only this device is left');
    await settle(page, 400);
    await ctx.shot('password-changed');

    // back to the run's password, so the next viewport signs in
    await ctx.api.hub.call('changePassword', { current: 'a brand new password', password: settings.FNLOOM_UI_PASSWORD });
  },
});
