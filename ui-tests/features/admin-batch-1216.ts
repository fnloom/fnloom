/**
 * Admin batch 2026-12-16 at desktop and phone (390 and 360 wide), light and dark:
 * - Admin › Systems on a phone: the top is two rows at most (the admin sections, then one bar of icon actions,
 *   the systems' count, search, filter and sort), and nothing reaches past the screen's edge.
 * - Admin › Models › Roles: the roles with no model are listed first in the warning tone ("No model: … won’t
 *   work", Choose a model), with a count at the top and a Not set filter.
 * - Turning an instance off for the whole hub: the fleet's row switch and the instance page's On card read
 *   "Off (by an admin)", and turning it on again puts it back.
 */
import type { Page } from 'puppeteer';
import { check, count, feature, find, inEachScheme, isPhone, open, settle, show, tid } from '../kit.ts';

/** How far the page reaches past the screen's right edge, in pixels. */
function overflow(page: Page): Promise<number> {
  return page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth);
}

/**
 * How many distinct rows (by their middles, 12px apart) the page's own controls sit in, from the top of the page
 * down to the bottom of its search bar: the admin sections, the page's header and the bar (a pairing waiting is
 * content, not a control row, and is left out), with what each row holds for the message.
 */
function controlRows(page: Page): Promise<{ readonly rows: number; readonly said: string }> {
  return page.evaluate(() => {
    const bar = document.querySelector('[data-testid="list-search"]');
    if (!(bar instanceof HTMLElement)) return { rows: -1, said: 'no search bar' };
    const limit = bar.getBoundingClientRect().bottom + 1;
    const rows: { mid: number; what: string[] }[] = [];
    for (const el of document.querySelectorAll('main button, main input, main a, main [data-testid="list-caption"]')) {
      if (!(el instanceof HTMLElement) || el.closest('.pairings, [role="menu"]') !== null) continue;
      const box = el.getBoundingClientRect();
      if (box.width === 0 || box.height === 0 || box.bottom > limit || getComputedStyle(el).visibility === 'hidden') continue;
      const mid = box.top + box.height / 2;
      const what = el.getAttribute('aria-label') ?? el.getAttribute('data-testid') ?? el.textContent.trim().slice(0, 16);
      const row = rows.find((one) => Math.abs(one.mid - mid) < 12);
      if (row === undefined) rows.push({ mid, what: [what] }); else row.what.push(what);
    }
    return { rows: rows.length, said: rows.map((row) => `${String(Math.round(row.mid))}: ${row.what.join(', ')}`).join(' | ') };
  });
}

export default feature({
  id: 'admin-batch-1216', ref: 'batch 2026-12-16', title: 'Systems on a phone, roles with no model, instances off by an admin',
  viewports: ['desktop', 'phone', 'phoneNarrow'],
  mockOnly: 'the mock hub\'s fleet (fs main and laptop) and its roles',
  async run(ctx) {
    const { page, api } = ctx;
    await inEachScheme(ctx, async (shot) => {
      await open(ctx, '/admin/systems', tid('systems'));
      await settle(page, 400);
      const past = await overflow(page);
      check(past <= 1, `the systems page fits the screen (it reaches ${String(past)}px past it)`);
      await shot('systems');
      if (isPhone(ctx)) {
        const { rows, said } = await controlRows(page);
        check(rows > 0 && rows <= 2, `the systems page has at most two rows of controls above the list on a phone (it has ${String(rows)}: ${said})`);
        // the bar itself, under the pairing waiting
        await show(page, tid('list-search'));
        await settle(page, 200);
        await shot('systems-bar');
        await page.click(tid('systems-more'));
        await settle(page, 300);
        await shot('systems-more');
        await page.keyboard.press('Escape');
      }

      await open(ctx, '/admin/models/roles', tid('roles'));
      await find(page, 'roles-unset');
      await settle(page, 300);
      const unset = await count(page, 'role-unset');
      check(unset > 0, 'the roles with no model are marked');
      const firstUnset = await page.$eval(`${tid('roles')} [data-role]:not(${tid('role-pitch')})`, (row) => row.getAttribute('data-unset'));
      check(firstUnset === 'true', 'the roles with no model are listed first');
      await shot('roles');
      await page.click(tid('roles-unset-show'));
      await settle(page, 300);
      check(await page.$$eval(`${tid('roles')} [data-role]:not(${tid('role-pitch')})`, (rows) => rows.length) === unset, 'Show only these lists only the roles with no model');
      await shot('roles-not-set');
      await page.click(`${tid('roles')} ${tid('role-choose')}`);
      await find(page, 'role-form');
      await settle(page, 300);
      await shot('roles-choose');
      await page.keyboard.press('Escape');
      await settle(page, 200);

      // a fleet instance turned off for the whole hub, from its row
      await open(ctx, '/admin/systems/fs/instances', tid('instances'));
      await page.click(`${tid('instances')} [data-instance="laptop"] ${tid('instance-row-switch')} [role="switch"]`);
      await page.waitForFunction(() => document.querySelector('[data-instance="laptop"]')?.textContent.includes('Off (by an admin)') === true, { timeout: 10_000 });
      await settle(page, 300);
      await shot('instances-off');
      await open(ctx, '/admin/systems/fs/instances/laptop', tid('instance-on'));
      await find(page, 'instance-off-badge');
      await settle(page, 300);
      await shot('instance-off');
      // on again
      await page.click(`${tid('instance-on-switch')} [role="switch"]`);
      await page.waitForFunction(() => document.querySelector('[data-testid="instance-off-badge"]') === null, { timeout: 10_000 });
      const back = (await api.hub.call('instances', { system: 'fs' })).find((i) => i.instance === 'laptop');
      check(back?.off === undefined, 'the instance is on again');
      await settle(page, 300);
      await shot('instance-on');
    });
  },
});
