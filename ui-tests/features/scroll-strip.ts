/**
 * The scrolling pill strips (`UiScrollStrip`): the Settings page's sections as pill tabs, and the admin area's section
 * nav. Each opens with its chosen item in view, clear of the arrows beside it, shows an arrow only at an end with more
 * beyond it, and never makes the page scroll sideways. Desktop and phone, in light and dark.
 */
import type { Page } from 'puppeteer';
import { check, feature, inEachScheme, open, settle, tid } from '../kit.ts';

/** Where a strip's chosen item sits against its list, and which arrows show. */
async function stripState(page: Page, strip: string, chosen: string): Promise<{ inView: boolean; pills: boolean; back: boolean; on: boolean; wide: boolean }> {
  return page.evaluate((stripSelector, chosenSelector) => {
    const root = document.querySelector(stripSelector);
    const list = root?.querySelector('.list');
    const item = list?.querySelector(chosenSelector);
    const box = list?.getBoundingClientRect();
    const rect = item?.getBoundingClientRect();
    return {
      inView: box !== undefined && rect !== undefined && rect.left >= box.left - 1 && rect.right <= box.right + 1,
      pills: item?.classList.contains('ui-pill') ?? false,
      back: (root?.querySelector('.arrow.start') ?? null) !== null,
      on: (root?.querySelector('.arrow.end') ?? null) !== null,
      wide: document.documentElement.scrollWidth > window.innerWidth + 1,
    };
  }, strip, chosen);
}

export default feature({
  id: 'scroll-strip', ref: 'pill strips: settings sections, admin nav', title: 'Settings and admin pill strips', viewports: ['desktop', 'phone'],
  async run(ctx) {
    const { page } = ctx;
    const phone = ctx.viewport === 'phone';
    const settings = '.ui-tabs.look-pills .ui-scroll-strip';
    const admin = '.admin-nav .ui-scroll-strip';
    await inEachScheme(ctx, async (shot) => {
      await open(ctx, '/settings/appearance', `${settings} [role="tab"]`);
      let state = await stripState(page, settings, '[aria-selected="true"]');
      check(state.pills && state.inView && !state.back && !state.wide, 'Settings opens with its first section as a pill in view');
      if (phone) { check(state.on, 'on a phone the Settings strip has an arrow on to more sections'); }
      await shot('settings');

      await open(ctx, '/settings/updates', `${settings} [role="tab"]`);
      state = await stripState(page, settings, '[aria-selected="true"]');
      check(state.inView && !state.wide, 'a later Settings section opens in view');
      await shot('settings-later');

      await open(ctx, '/admin/systems', tid('admin'));
      state = await stripState(page, admin, '[aria-current="page"]');
      check(state.pills && state.inView && !state.wide, 'the admin nav opens with Systems in view');
      await shot('admin');

      await open(ctx, '/admin/workers', tid('admin'));
      await settle(page);
      state = await stripState(page, admin, '[aria-current="page"]');
      check(state.inView && !state.wide, 'the admin nav opens with Workers, near its end, in view');
      if (phone) { check(state.back, 'on a phone the admin nav has an arrow back to its first sections'); }
      await shot('admin-later');
    });
  },
});
