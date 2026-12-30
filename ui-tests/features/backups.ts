/**
 * Settings › Updates › Backups: the backups kept (sealed or not), sealing the keys with a passphrase (too short, then
 * long enough), a backup being made with its step and progress bar, the new one listed once made, and how to put one
 * back. Desktop and phone, in light and dark. The mock makes a backup over about six seconds.
 */
import { check, feature, inEachScheme, open, settle, show, textOf, tid } from '../kit.ts';

export default feature({
  id: 'backups', ref: 'fnloom backup: Settings › Updates › Backups', title: 'Whole-hub backups', viewports: ['desktop', 'phone'],
  mockOnly: 'the mock makes a backup in a few seconds; a real hub copies all its data',
  async run(ctx) {
    const { page } = ctx;
    await inEachScheme(ctx, async (shot) => {
      await open(ctx, '/settings/updates', tid('backups-card'));
      await show(page, tid('backups-card'));
      await page.waitForSelector(`${tid('backups-list')} li`);
      const before = (await page.$$(`${tid('backups-list')} li`)).length;
      check(before >= 2, 'the backups kept are listed');
      check((await textOf(page, 'backups-list')).includes('Keys sealed'), 'a sealed backup says so');
      await shot('kept');

      await page.click(`${tid('backups-seal')} [role="switch"]`);
      await page.waitForSelector(`${tid('backups-passphrase')} input`);
      await page.type(`${tid('backups-passphrase')} input`, 'short');
      await settle(page);
      check(await page.$eval(tid('backups-make'), (button) => button.hasAttribute('disabled')), 'a short passphrase can\'t start a backup');
      await shot('passphrase-short');
      await page.type(`${tid('backups-passphrase')} input`, ' and long enough');
      await page.click(`${tid('backups-restore-how')} summary`);
      await settle(page);
      await show(page, tid('backups-make'));
      await shot('ready');

      await page.click(tid('backups-make'));
      await page.waitForSelector(tid('backups-current'));
      await settle(page, 1_500);
      check((await textOf(page, 'backups-current')).includes('Backing up'), 'the backup being made shows its step');
      await show(page, tid('backups-current'));
      await shot('making');

      await page.waitForFunction((selector) => document.querySelector(selector) === null, { timeout: 20_000 }, tid('backups-current'));
      await settle(page);
      check((await page.$$(`${tid('backups-list')} li`)).length === Math.min(5, before + 1), 'the new backup is listed once made');
      await show(page, tid('backups-list'));
      await shot('made');
    });
  },
});
