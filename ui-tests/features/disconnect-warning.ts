/**
 * The warning before disconnecting an account that sources use (fnloom-1211-choices fb-disconnect-warn: "Yes, warn and
 * list them"): on the calendar's connect page and in Settings › Connections, "Disconnect" on an account two Drive
 * sources sign in with opens a confirm that lists them and says they pause until you sign in again. It is cancelled
 * each time (the account stays for the other viewports). The mock hub's calendar connects Ada's accounts at once and its
 * Sources double keeps the sources; a real hub would need real accounts and sources, so it is mock only.
 */
import { SystemName } from '@fnloom/core';
import { check, feature, find, open, settle, textOf, tid } from '../kit.ts';

const CALENDAR = SystemName.parse('google-calendar');

export default feature({
  id: 'disconnect-warning', ref: 'fnloom-1211-choices fb-disconnect-warn 2026-12-11', title: 'Warn before disconnecting an account sources use', viewports: ['desktop', 'phone'],
  async run(ctx) {
    const { page, api } = ctx;
    if (!ctx.mock) { return; }
    // two of Ada's Google accounts on the calendar; two Drive sources sign in with the one that isn't the default
    const mine = async () => (await api.hub.call('connectPages', {})).find((p) => p.system === CALENDAR)?.connections ?? [];
    while ((await mine()).length < 2) { await api.hub.call('connect', { system: CALENDAR }); }
    const second = (await mine()).find((c) => c.isDefault !== true);
    check(second !== undefined, 'a second account is connected beside the default');
    const label = second.account?.label ?? '';
    if ((await api.hub.call('connectionSources', { connection: second.id })).length === 0) {
      const { groups } = await api.hub.call('contextGroups', {});
      const group = groups.find((one) => one.level === 'manage');
      check(group !== undefined, 'the admin manages a group to add a source to');
      for (const name of ['Family photos', 'Receipts and tax papers']) {
        await api.hub.call('addContextSource', { name, group: group.id, kind: 'google-drive', connection: second.id });
      }
    }

    /** Open the account's menu, choose Disconnect, and check the warning lists both sources. */
    const warn = async (): Promise<void> => {
      await page.click(`[data-account="${label}"] ${tid('connection-account-menu')}`);
      await page.waitForSelector('[role="menuitem"]');
      const items = await page.$$('[role="menuitem"]');
      for (const item of items) {
        if ((await item.evaluate((el) => el.textContent)).includes('Disconnect')) { await item.click(); break; }
      }
      await find(page, 'disconnect-warning');
      const words = await textOf(page, 'disconnect-warning');
      check(words.includes('Family photos') && words.includes('Receipts and tax papers'), 'the warning lists the sources');
      check(words.includes('pause until you sign in again'), 'the warning says they pause until you sign in again');
      await settle(page);
    };
    const cancel = async (): Promise<void> => {
      await page.keyboard.press('Escape');
      await page.waitForSelector(tid('disconnect-warning'), { hidden: true });
    };

    await open(ctx, `/connect/${CALENDAR}`, tid('connection-accounts'));
    await warn();
    await ctx.shot('connect-page');
    await cancel();

    await open(ctx, '/settings/connections', tid('settings-connections'));
    await find(page, 'connection-accounts');
    await warn();
    await ctx.shot('settings');
    await cancel();
    check((await mine()).some((c) => c.id === second.id), 'cancelling keeps the account');
  },
});
