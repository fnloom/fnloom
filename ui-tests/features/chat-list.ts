/**
 * The chat list (plan 2026-12-08 Phase 4, and the phone review of 2026-12-10): one toolbar row of New chat, the count,
 * the search and filter icons and the sort-and-show menu; the search opens over the row from its icon, focused, and its
 * × closes it; the menu groups by folder, makes a new folder and says when there are none; a chat filed from there or
 * from its row's menu shows under the folder's heading (with its count), which folds; the list hides and comes back
 * (wide screens).
 */
import type { Page } from 'puppeteer';
import { check, feature, find, hasListColumn, isPhone, open, settle, tid } from '../kit.ts';

/** The vertical centres of the toolbar row's controls that show. */
function rowCentres(page: Page): Promise<number[]> {
  return page.$$eval(`${tid('session-toolbar')} .bar button, ${tid('session-toolbar')} .bar .caption`, (els) => els
    .filter((el) => getComputedStyle(el).visibility !== 'hidden' && el.getBoundingClientRect().width > 0)
    .map((el) => Math.round(el.getBoundingClientRect().top + el.getBoundingClientRect().height / 2)));
}

/** The top of the list's first row, to see nothing below the toolbar moves. */
function firstRowTop(page: Page): Promise<number> {
  return page.$eval(`${tid('session-list')} ${tid('session-row')}`, (el) => Math.round(el.getBoundingClientRect().top));
}

/** Wait until nothing matches (a menu or dialog finished closing, so it takes no clicks meant for what is under it). */
async function gone(page: Page, selector: string): Promise<void> {
  await page.waitForFunction((sel) => document.querySelector(sel) === null, { timeout: 5_000 }, selector);
  await settle(page, 250);
}

/** Open the toolbar's sort-and-show menu. */
async function openMenu(page: Page): Promise<void> {
  await page.click(`${tid('session-list')} ${tid('sort')}`);
  await page.waitForSelector('[role="menu"] ::-p-text(Group by folder)', { timeout: 5_000 });
  await settle(page, 250);
}

export default feature({
  id: 'chat-list', ref: 'plan 2026-12-08 Phase 4', title: 'Chat list toolbar, search, hiding the list, folders',
  viewports: ['desktop', 'phone'],
  async run(ctx) {
    const { page, api } = ctx;
    const stamp = Date.now().toString(36);
    const made = await api.hub.call('createSession', { title: `UI list ${stamp}` });
    // a chat nothing happened in is left out of the list: renaming it makes it a real one
    await api.hub.call('updateSession', { session: made.id, title: `UI list ${stamp} renamed` });
    const other = await api.hub.call('createSession', { title: `UI other ${stamp}` });
    await api.hub.call('updateSession', { session: other.id, title: `UI other ${stamp} renamed` });
    await open(ctx, hasListColumn(ctx) ? `/chat/${made.id}` : '/chat', tid('session-list'));
    await find(page, 'new-chat');
    await settle(page);
    const row = `${tid('session-row')}[data-session="${made.id}"]`;
    const otherRow = `${tid('session-row')}[data-session="${other.id}"]`;

    // 1. collapsed, one row: New chat, the count, the search and filter icons and the menu; no box until asked for
    const tops = await rowCentres(page);
    check(tops.length >= 5 && tops.every((top) => Math.abs(top - (tops[0] ?? 0)) <= 2), `the toolbar is one row (centres at ${tops.join(', ')})`);
    const caption = await page.$eval(`${tid('session-list')} ${tid('list-caption')}`, (el) => el.textContent.trim());
    check(/^\d+\+? chats?$/.test(caption), `the toolbar names the count (saw "${caption}")`);
    // New chat reads as words, no icon, and fits its button
    const newChat = await page.$eval(`${tid('session-list')} ${tid('new-chat')}`, (el) => ({ text: el.textContent.trim(), icon: el.querySelector('svg') !== null, clipped: el.scrollWidth > el.clientWidth + 1 }));
    check(newChat.text === 'New chat' && !newChat.icon, `New chat is its words, no icon (saw "${newChat.text}", icon ${String(newChat.icon)})`);
    check(!newChat.clipped, 'New chat fits its button');
    const captionFits = await page.$eval(`${tid('session-list')} ${tid('list-caption')}`, (el) => el.scrollWidth <= el.clientWidth + 1);
    // on a phone the count shows whole beside it (a desktop's narrow list column clips the count)
    if (isPhone(ctx)) { check(captionFits, `the count shows whole beside New chat (saw "${caption}")`); }
    check(await page.$(`${tid('session-list')} ${tid('search-input')}`) === null, 'the search box is closed to start');
    await ctx.shot('toolbar');

    // 2. the search icon opens the box over the row, focused, the list below where it was; × closes it
    const before = await firstRowTop(page);
    await page.click(`${tid('session-list')} ${tid('search-open')}`);
    await page.waitForSelector(`${tid('session-list')} ${tid('search-overlay')} ${tid('search-input')}`, { timeout: 5_000 });
    await settle(page, 300);
    check(await page.evaluate(() => document.activeElement?.getAttribute('data-testid') === 'search-input'), 'the open box has the focus');
    check(Math.abs(await firstRowTop(page) - before) <= 1, 'opening the search moves nothing below the toolbar');
    const placeholder = await page.$eval(`${tid('session-list')} ${tid('search-input')}`, (el) => (el instanceof HTMLInputElement ? el.placeholder : ''));
    check(/^\d+\+? chats?$/.test(placeholder), `the open box names the count (saw "${placeholder}")`);
    await ctx.shot('search-open');
    await page.type(`${tid('session-list')} ${tid('search-input')}`, stamp);
    await page.keyboard.press('Escape');
    await settle(page, 600);
    await ctx.shot('search-typed');
    check(await page.$(`${tid('session-list')} ${tid('search-overlay')}`) !== null, 'a box holding a search stays open');
    await page.click(`${tid('session-list')} ${tid('search-close')}`);
    await page.waitForFunction((sel) => document.querySelector(sel) === null, { timeout: 5_000 }, `${tid('session-list')} ${tid('search-overlay')}`);
    // Escape in an empty box closes it
    await page.click(`${tid('session-list')} ${tid('search-open')}`);
    await find(page, 'search-overlay');
    await page.keyboard.press('Escape');
    await page.waitForFunction((sel) => document.querySelector(sel) === null, { timeout: 5_000 }, `${tid('session-list')} ${tid('search-overlay')}`);
    await settle(page);
    // Ctrl+K opens it too, focused (a desktop's keyboard)
    if (ctx.viewport === 'desktop') {
      await page.keyboard.down('Control');
      await page.keyboard.press('k');
      await page.keyboard.up('Control');
      await page.waitForFunction(() => document.activeElement?.getAttribute('data-testid') === 'search-input', { timeout: 5_000 });
      await page.keyboard.press('Escape');
      await gone(page, `${tid('session-list')} ${tid('search-overlay')}`);
    }

    // 3. the menu's folder actions: group by folder, new folder; a new folder takes the ticked chats
    await openMenu(page);
    await ctx.shot('menu');
    await page.click('[role="menu"] ::-p-text(New folder)');
    await find(page, 'new-folder-dialog');
    await settle(page);
    await page.type(`${tid('new-folder-name')} input`, 'Trips');
    const ticked = await page.$eval(`${tid('new-folder-chat')}[data-session="${made.id}"] input`, (el) => el.checked);
    if (!ticked) { await page.click(`${tid('new-folder-chat')}[data-session="${made.id}"]`); }
    await settle(page, 300);
    await ctx.shot('new-folder');
    await page.click(tid('new-folder-create'));
    await page.waitForSelector(`${tid('session-folder')}[data-folder="Trips"] ${row}`, { timeout: 10_000 });
    await gone(page, tid('new-folder-dialog'));
    check((await api.hub.call('session', { session: made.id })).folder === 'Trips', 'the hub keeps the folder');

    // 4. the other chat moves to a folder from its row's menu (a right-click opens it on a desktop, as a long press does)
    if (ctx.viewport === 'desktop') {
      await page.$eval(`${otherRow} .open`, (el) => el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })));
    } else {
      await page.click(`${otherRow} .menu`);
    }
    await page.click('[role="menu"] ::-p-text(Move to folder)');
    await find(page, 'folder-dialog');
    await settle(page);
    await page.type(`${tid('folder-name')} input`, 'Work');
    await settle(page, 300);
    await ctx.shot('move-dialog');
    await page.click(tid('folder-create'));
    await page.waitForSelector(`${tid('session-folder')}[data-folder="Work"] ${otherRow}`, { timeout: 10_000 });
    await gone(page, tid('folder-dialog'));
    await settle(page);
    const count = await page.$eval(`${tid('session-folder')}[data-folder="Trips"] .folder-count`, (el) => el.textContent.trim());
    check(/^\d+$/.test(count), `a folder's heading counts its chats (saw "${count}")`);
    await ctx.shot('folder');

    // grouping off shows the list flat; back on (it is kept on the device)
    await openMenu(page);
    await ctx.shot('menu-folders');
    await page.click('[role="menu"] ::-p-text(Group by folder)');
    await gone(page, '[role="menu"]');
    await page.waitForFunction(() => document.querySelector('[data-testid="session-folder"]') === null, { timeout: 5_000 });
    check(await page.$(row) !== null, 'flat, the chat is still listed');
    await settle(page);
    await ctx.shot('ungrouped');
    await openMenu(page);
    await page.click('[role="menu"] ::-p-text(Group by folder)');
    await gone(page, '[role="menu"]');
    await page.waitForSelector(`${tid('session-folder')}[data-folder="Trips"] ${row}`, { timeout: 5_000 });

    // the folder folds, and stays folded after a reload
    await page.click(`${tid('session-folder')}[data-folder="Trips"] ${tid('folder-head')}`);
    await page.waitForFunction((sel) => document.querySelector(sel) === null, { timeout: 5_000 }, `${tid('session-folder')}[data-folder="Trips"] ${row}`);
    await page.reload({ waitUntil: 'networkidle0' });
    await find(page, 'session-list');
    await settle(page);
    check(await page.$(`${tid('session-folder')}[data-folder="Trips"] ${row}`) === null, 'the folded folder stays folded after a reload');
    await ctx.shot('folder-folded');
    await page.click(`${tid('session-folder')}[data-folder="Trips"] ${tid('folder-head')}`);
    await api.hub.call('updateSession', { session: made.id, folder: null });
    await api.hub.call('updateSession', { session: other.id, folder: null });

    // 5. the list hides from its own button and comes back from the header's
    if (hasListColumn(ctx)) {
      await page.click(tid('hide-list'));
      await page.waitForFunction(() => document.querySelector('aside [data-testid="session-list"]') === null, { timeout: 5_000 });
      await settle(page);
      await ctx.shot('hidden');
      await page.reload({ waitUntil: 'networkidle0' });
      await find(page, 'open-sessions');
      check(await page.$('aside [data-testid="session-list"]') === null, 'the list stays hidden after a reload');
      await page.click(tid('open-sessions'));
      await page.waitForSelector('aside [data-testid="session-list"]', { timeout: 5_000 });
    }
  },
});
