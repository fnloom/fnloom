/**
 * The Vault: the admin list (waiting entries first), the person's page, an entry
 * with its masked set form, a secret set (only its last four shown after), the reveal confirm and the revealed value
 * (gone on moving to another entry), and the New entry
 * dialog. Entries it needs are declared through the API first; the value typed is a throwaway, never a real key.
 */
import { check, feature, find, open, settle, tid, visible } from '../kit.ts';

const SAMPLE = 'sk-sample-0000-1111-2222-ui';

export default feature({
  id: 'vault', ref: 'vault pages', title: 'Vault',
  async run(ctx) {
    const { page, api } = ctx;
    for (const entry of [
      { name: 'ui_maps_key', label: 'Maps API key', description: 'The key from the maps provider\'s account page.', hosts: ['api.maps.example.com'] },
      { name: 'ui_region', label: 'Home region', description: 'The region our account lives in.', secret: false, value: 'eu-west-1' },
      { name: 'ui_github_token', label: 'GitHub token', description: 'Your own personal access token.', per: 'person' as const, hosts: ['api.github.com'] },
    ]) {
      await api.hub.call('vaultDeclare', entry).catch(() => undefined);
    }
    await open(ctx, '/admin/vault', 'main');
    await find(page, 'vault-entries');
    await ctx.shot('admin-list');
    await open(ctx, '/vault', 'main');
    await find(page, 'vault-entries');
    await ctx.shot('person-list');
    await open(ctx, '/vault/ui_maps_key?set=shared', 'main');
    await find(page, 'vault-set-form');
    const type = await page.$eval(`${tid('vault-set-value')} input`, (input) => input.getAttribute('type'));
    check(type === 'password', `the secret field is ${String(type)}, not masked`);
    await page.type(`${tid('vault-set-value')} input`, SAMPLE);
    await settle(page);
    await ctx.shot('set-form');
    await page.click(tid('vault-set-save'));
    await settle(page, 800);
    const shown = await page.$eval(tid('vault-shared-state'), (el) => el.textContent);
    check(shown.includes(SAMPLE.slice(-4)) && !(await page.content()).includes(SAMPLE), 'after saving, only its last four may show');
    await ctx.shot('set');
    await page.click(tid('vault-reveal-shared'));
    await find(page, 'confirm');
    await settle(page);
    await ctx.shot('reveal-confirm');
    await page.click(tid('confirm'));
    await find(page, 'vault-revealed');
    await settle(page);
    await ctx.shot('revealed');
    // another entry in the same page (as back and forward move): the revealed value goes with the entry it belongs to
    await page.evaluate(() => {
      const was: unknown = history.state;
      const state = { ...(typeof was === 'object' && was !== null ? was : {}), current: '/vault/ui_region', back: location.pathname };
      history.pushState(state, '', '/vault/ui_region');
      dispatchEvent(new PopStateEvent('popstate', { state }));
    });
    await find(page, 'vault-shared-state');
    await settle(page, 600);
    check(!(await page.content()).includes(SAMPLE) && !(await visible(page, 'vault-revealed')), 'a revealed value stays on screen after moving to another entry');
    await ctx.shot('moved-on');
    await open(ctx, '/vault', 'main');
    await page.click(tid('vault-new'));
    await find(page, 'vault-declare');
    await settle(page);
    await ctx.shot('new-entry');
    await page.keyboard.press('Escape');
    await api.hub.call('vaultRemove', { name: 'ui_maps_key', force: true }).catch(() => undefined);
  },
});
