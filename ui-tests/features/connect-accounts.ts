/**
 * Several accounts per person: the calendar's connect page with two Google accounts (the default first, one named
 * "work"), an account's menu (make default, rename, disconnect), and Settings › Connections listing every system's
 * accounts in one place. The mock hub's calendar connects Ada's next account at once; a real hub is only shown the
 * settings section (signing in to Google can't be driven here).
 */
import { SystemName } from '@fnloom/core';
import { check, feature, find, inEachScheme, open, settle, tid } from '../kit.ts';

const CALENDAR = SystemName.parse('google-calendar');

export default feature({
  id: 'connect-accounts', ref: 'mail-calendar-sync 2026-12-10 (several accounts)', title: 'Several accounts per person', viewports: ['desktop', 'phone'],
  async run(ctx) {
    const { page, api } = ctx;
    if (ctx.mock) {
      // two of Ada's Google accounts on the calendar, the second named "personal"
      const mine = async () => (await api.hub.call('connectPages', {})).find((p) => p.system === CALENDAR)?.connections ?? [];
      while ((await mine()).length < 2) { await api.hub.call('connect', { system: CALENDAR }); }
      const second = (await mine()).find((c) => c.isDefault !== true);
      check(second !== undefined, 'a second account is connected beside the default');
      await api.hub.call('updateConnection', { connection: second.id, name: 'personal' });

      await inEachScheme(ctx, async (shot) => {
        await open(ctx, `/connect/${CALENDAR}`, tid('connection-accounts'));
        check(await page.$$eval(tid('connection-account-row'), (rows) => rows.length) >= 2, 'every account is listed');
        check(await page.$eval(`${tid('connection-account-row')}:first-child`, (row) => row.querySelector('[data-testid="connection-account-default"]') !== null), 'the default is first');
        await shot('accounts');
        await open(ctx, '/settings/connections', tid('settings-connections'));
        await find(page, 'connection-accounts');
        await shot('settings');
      });

      // an account's actions
      await open(ctx, `/connect/${CALENDAR}`, tid('connection-accounts'));
      await page.click(`[data-account="${second.account?.label ?? ''}"] ${tid('connection-account-menu')}`);
      await page.waitForSelector('[role="menuitem"]');
      await settle(page);
      await ctx.shot('account-menu');
      await page.keyboard.press('Escape');
      return;
    }
    await inEachScheme(ctx, async (shot) => {
      await open(ctx, '/settings/connections', tid('settings-connections'));
      await shot('settings');
    });
  },
});
