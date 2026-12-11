/**
 * Time zones (plan 2026-12-11, follow-ups): Settings › Hub has the hub's default time zone (the admin's setting over
 * FNLOOM_TIME_ZONE and the machine's), Settings › Account the person's own, and Settings › Updates the quiet hours'
 * zone.
 */
import { check, feature, open, settle, tid } from '../kit.ts';

export default feature({
  id: 'time-zones', ref: 'plan 2026-12-11 time zones', title: 'Time zones: the hub\'s, the person\'s and the quiet hours\'', viewports: ['desktop', 'phone'],
  async run(ctx) {
    const { page } = ctx;
    await open(ctx, '/settings/hub', tid('hub-time-zone-card'));
    await (await page.$(tid('hub-time-zone-card')))?.scrollIntoView();
    await settle(page, 400);
    check(await page.$(`${tid('hub-time-zone')} select`) !== null, 'Settings › Hub has a time zone field');
    check((await page.$eval(tid('hub-time-zone-card'), (el) => el.textContent)).includes('Now there'), 'the card shows the time in the zone chosen');
    await ctx.shot('hub-zone');
    // choosing another zone and saving it says it is set here
    await page.select(`${tid('hub-time-zone')} select`, 'America/Chicago');
    await page.click(tid('hub-time-zone-save'));
    await page.waitForSelector(tid('hub-time-zone-reset'), { timeout: 10_000 });
    await settle(page, 400);
    check((await page.$eval(tid('hub-time-zone-card'), (el) => el.textContent)).includes('Set here.'), 'a saved zone says it is set here');
    await ctx.shot('hub-zone-set');
    await page.click(tid('hub-time-zone-reset'));
    await settle(page, 400);

    await open(ctx, '/settings/account', tid('time-zone-card'));
    await (await page.$(tid('time-zone-card')))?.scrollIntoView();
    await settle(page, 400);
    await ctx.shot('account-zone');
  },
});
