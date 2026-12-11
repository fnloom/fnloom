/**
 * One sign-in for the connect page and the sources: Context › Sources › Add source › Google Drive lists the person's
 * Google accounts they already have (the calendar's, the default marked and chosen) instead of a second sign-in; an
 * account that wasn't granted Drive says so and offers "Allow Google Drive access" (signing in to that same account
 * again); "Add another account" shows the usual sign-in buttons. The mock hub's Drive kind signs in and Ada has two
 * Google accounts; a real hub's would need its Enterprise Drive system and a person's Google accounts, so it is mock only.
 */
import { check, feature, find, open, settle, textOf, tid } from '../kit.ts';

export default feature({
  id: 'source-accounts', ref: 'fr-one-signin 2026-12-11 (one sign-in for sources)', title: 'A source reuses your accounts', viewports: ['desktop', 'phone'],
  async run(ctx) {
    const { page, api } = ctx;
    if (!ctx.mock) { return; }
    const { groups } = await api.hub.call('contextGroups', {});
    const group = groups.find((one) => one.level === 'manage');
    check(group !== undefined, 'the admin manages a group to add a source to');
    await open(ctx, `/context?group=${encodeURIComponent(group.id)}&tab=sources`, tid('sources-panel'));
    await page.click(tid('sources-add'));
    await find(page, 'source-kinds');
    await page.click('[data-kind="google-drive"]');
    await page.click(tid('source-next'));
    await find(page, 'source-connections');
    await settle(page);
    check(await page.$eval('[data-testid="source-connections"] input:checked', (input) => (input instanceof HTMLInputElement ? input.value : '')) === 'cnx_mock_work', 'the default account is chosen');
    check(await page.$(tid('source-signin-fnloom')) === null, 'no second sign-in is offered until asked');
    await ctx.shot('accounts');

    // the home account wasn't granted Drive: signing in to it again is offered
    await page.click('[data-connection="cnx_mock_home"]');
    await find(page, 'source-connection-lacks');
    check((await textOf(page, 'source-connection-lacks')).includes('ada@home.example'), 'it names the account that lacks Drive');
    await settle(page);
    await ctx.shot('needs-access');

    // "Add another account": the usual sign-in buttons
    await page.click(tid('source-add-account'));
    await find(page, 'source-signin-fnloom');
    await settle(page);
    await ctx.shot('add-account');
  },
});
