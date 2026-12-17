/**
 * Admin systems: fs and ollama are listed; a pairing token can be made for a new system; the install
 * dialog opens on the marketplace, showing what isn't installed first (Updates, with how many on its corner, Installed
 * and All a press away), where each listing says whether it is installed and what its button does (Install,
 * a disabled Installed · vX, Update (vX → vY) through its review, a disabled Install downgrade); Browse systems
 * shows the same cards and filters. On a phone Pairing token is in the search bar's More menu.
 */
import { check, feature, find, isPhone, open, settle, show, tid } from '../kit.ts';

export default feature({
  id: 'admin-systems', ref: 'admin systems', title: 'Systems list and pairing tokens',
  async run(ctx) {
    const { page } = ctx;
    await open(ctx, '/admin/systems', tid('systems'));
    const text = await page.$eval(tid('systems'), (el) => el.textContent);
    check(text.includes('fs') && text.includes('ollama'), 'fs and ollama are listed');
    await ctx.shot('list');
    // on a phone Pairing token is in the search bar's More menu
    if (isPhone(ctx)) {
      await page.click(tid('systems-more'));
      await page.waitForSelector('[role="menuitem"]', { timeout: 5_000 });
      for (const item of await page.$$('[role="menuitem"]')) {
        if ((await item.evaluate((el) => el.textContent)).includes('Pairing token')) { await item.click(); break; }
      }
    } else {
      await page.click(tid('open-token'));
    }
    await find(page, 'token-create');
    await settle(page);
    await ctx.shot('token-form');
    await page.click(tid('token-create'));
    await find(page, 'token-made');
    await settle(page);
    await ctx.shot('token-made');
    await page.keyboard.press('Escape');
    await settle(page);
    // the install dialog opens on the marketplace: what each listing offers on this hub, and why one can't be installed
    await page.click(tid('open-install'));
    await find(page, 'install-listings');
    await settle(page);
    await ctx.shot('install-marketplace');
    check(await page.$(`[data-testid="install-marketplace"] ${tid('listing-web')}`) === null, 'what is installed isn’t listed at first');
    const updates = await page.$eval(`${tid('install-marketplace-filter')} [role="radio"]:nth-child(2)`, (el) => el.getAttribute('aria-label'));
    check(updates === 'Updates (1)', 'Updates says how many are waiting');
    await page.click(`${tid('install-marketplace-filter')} [role="radio"]:nth-child(2)`);
    await settle(page);
    await ctx.shot('install-marketplace-updates');
    await page.click(`${tid('install-marketplace-filter')} [role="radio"]:nth-child(4)`);
    await settle(page);
    // installed listings: the same version (disabled), an upgrade, and an older one (a downgrade, disabled)
    const label = (name: string) => page.$eval(tid(`install-${name}`), (el) => el.textContent.trim());
    const disabled = (name: string) => page.$eval(tid(`install-${name}`), (el) => el instanceof HTMLButtonElement && el.disabled);
    check(await label('notes') === 'Install' && !await disabled('notes'), 'a system not installed says Install');
    check(await label('web') === 'Installed · v0.3.0' && await disabled('web'), 'the version installed is a disabled Installed · v0.3.0');
    check(await label('calendar') === 'Update (v1.4.0-beta.2 → v1.4.0)' && !await disabled('calendar'), 'a newer listing says Update');
    check(await label('weather') === 'Install downgrade (v2.1.0 → v2.0.0)' && await disabled('weather'), 'an older listing is a disabled Install downgrade');
    await show(page, `[data-testid="install-marketplace"] ${tid('listing-web')}`);
    await ctx.shot('install-marketplace-installed');
    await show(page, `[data-testid="install-marketplace"] ${tid('listing-weather')}`);
    await ctx.shot('install-marketplace-upgrade-downgrade');
    // the upgrade goes through its review, which says what is installed and what pressing it does
    await page.click(tid('install-calendar'));
    await find(page, 'marketplace-review');
    await settle(page);
    check((await page.$eval(tid('review-install'), (el) => el.textContent.trim())) === 'Update (v1.4.0-beta.2 → v1.4.0)', 'the review installs the upgrade');
    await ctx.shot('install-upgrade-review');
    await page.click(tid('review-cancel'));
    await settle(page);
    await page.keyboard.press('Escape');
    await settle(page);
    // Browse systems shares the card
    await open(ctx, '/admin/browse-systems', tid('listings'));
    await ctx.shot('browse-not-installed');
    await open(ctx, '/admin/browse-systems?show=all', tid('listings'));
    await show(page, `${tid('listings')} ${tid('listing-web')}`);
    await ctx.shot('browse-installed');
    await show(page, `${tid('listings')} ${tid('listing-calendar')}`);
    await ctx.shot('browse-upgrade');
    await show(page, `${tid('listings')} ${tid('listing-weather')}`);
    await ctx.shot('browse-downgrade');
  },
});
