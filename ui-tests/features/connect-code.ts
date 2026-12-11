/**
 * Sign in with a code (fnloom Connect's device flow): the Outlook calendar's connect page offers "Sign in with a code"
 * beside the usual sign-in; its dialog shows the code, a copy button, the link and a QR code, and "Waiting…" turns into
 * "Connected as …" once the person has signed in on fnloom.com. The mock hub connects after a few seconds; a real hub
 * needs a person at fnloom.com, so it is mock only.
 */
import { SystemName } from '@fnloom/core';
import { check, feature, find, open, settle, textOf, tid } from '../kit.ts';

const OUTLOOK = SystemName.parse('outlook-calendar');

export default feature({
  id: 'connect-code', ref: 'fnloom Connect device-code sign-in 2026-12-11', title: 'Sign in with a code', viewports: ['desktop', 'phone'],
  async run(ctx) {
    const { page, api } = ctx;
    // a real hub needs a person on fnloom.com to finish; the mock's Outlook calendar connects on its own
    if (!ctx.mock) { return; }
    // from not connected each run
    for (const c of (await api.hub.call('connectPages', {})).find((p) => p.system === OUTLOOK)?.connections ?? []) {
      await api.hub.call('disconnect', { connection: c.id });
    }
    await open(ctx, `/connect/${OUTLOOK}`, tid('connection-account'));
    await find(page, 'connect-code');
    await settle(page);
    await ctx.shot('page');

    await page.click(tid('connect-code'));
    await find(page, 'code-waiting');
    check((await textOf(page, 'code-value')) === 'BCDF-GHJK', 'the code is shown');
    check((await page.$eval(tid('code-link'), (a) => a.getAttribute('href'))) === 'https://fnloom.com/connect/code?code=BCDF-GHJK', 'the link carries the code');
    await find(page, 'qr-code');
    await settle(page);
    await ctx.shot('waiting');

    await find(page, 'code-connected', 20_000);
    check((await textOf(page, 'code-connected')).includes('ada@outlook.example'), 'it says which account connected');
    await settle(page);
    await ctx.shot('connected');
    await page.click(tid('code-done'));
    await find(page, 'connection-account');
  },
});
