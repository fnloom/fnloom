/**
 * Phone and files (plan 1208 phases 5 and 6), against the mock hub with `FNLOOM_UI_MOCK_FILES=true`:
 * - Settings › App › Use it on your phone: the QR code and links name the hub's own address and port, and an admin's
 *   "Sign in on my phone" turns the QR code into a one-tap sign-in link that works once, for five minutes.
 * - A chat where the person attached a PDF (its chip saves to files) and the agent sent a file back as a download.
 * `FNLOOM_UI_MOCK_LOCAL_ONLY=true` shows the card of a hub kept to this computer ("Let other devices connect").
 */
import { check, feature, find, open, settle, tid } from '../kit.ts';

export default feature({
  id: 'phone', ref: 'plan 1208 phase 5, 6', title: 'Phone sign-in, links and files', viewports: ['desktop', 'phone'],
  async run(ctx) {
    const { page } = ctx;
    await open(ctx, '/settings/app', tid('phone-card'));
    if (await page.$(tid('phone-local-only')) !== null) {
      await page.$eval(tid('phone-card'), (el) => { el.scrollIntoView({ block: 'start' }); });
      await settle(page);
      await ctx.shot('local-only');
      return;
    }
    await find(page, 'phone-address');
    const links = await page.$$eval(tid('https-link'), (els) => els.map((el) => el.textContent.trim()));
    check(links.length > 0 && links.every((link) => link.endsWith(':4420/')), `the links name the hub's port (${links.join(', ')})`);
    await page.$eval(tid('phone-address'), (el) => { el.scrollIntoView({ block: 'start' }); });
    await settle(page);
    await ctx.shot('phone-card');
    await page.click(tid('phone-sign-in-make'));
    await find(page, 'phone-sign-in-live');
    await page.waitForSelector(`${tid('phone-address')} [data-testid="qr-code"]`, { timeout: 10_000 });
    const caption = await page.$eval(`${tid('phone-address')} figcaption`, (el) => el.textContent.trim());
    check(caption === 'https://192.168.1.20:4420/', `the QR code's caption is the plain address, never the token (${caption})`);
    await page.$eval(tid('phone-address'), (el) => { el.scrollIntoView({ block: 'start' }); });
    await settle(page);
    await ctx.shot('one-tap-sign-in');

    // the files chat: an attached PDF saves to files from its chip, the file the agent sent is a download
    const sessions = await ctx.api.hub.call('sessions', {});
    const files = sessions.items.find((s) => s.title === 'Send me the build log');
    if (files === undefined) { return; }
    await open(ctx, `/chat/${files.id}`, tid('thread'));
    await find(page, 'link-card');
    await ctx.shot('sent-file');
    await page.click(tid('file-save'));
    await find(page, 'save-to-files');
    await ctx.shot('save-to-files');

    // the phone's side of the one-tap link: whose account, and Allow
    const made = await ctx.api.hub.call('createPhoneSignIn', {});
    await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
    await open(ctx, `/sign-in#phone=${made.token}`, tid('phone-sign-in-ask'));
    await ctx.shot('phone-allow');
  },
});
