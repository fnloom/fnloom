/**
 * The chat list (plan 2026-12-08 Phase 4): New chat, the search box and the sort-and-show menu in one toolbar row,
 * with the count named in the box; the list hides and comes back (wide screens); a chat moved to a folder from its row's
 * menu shows under the folder's heading, which folds.
 */
import { check, feature, find, hasListColumn, open, settle, tid } from '../kit.ts';

export default feature({
  id: 'chat-list', ref: 'plan 2026-12-08 Phase 4', title: 'Chat list toolbar, hiding the list, folders',
  viewports: ['desktop', 'phone'],
  async run(ctx) {
    const { page, api } = ctx;
    const stamp = Date.now().toString(36);
    const made = await api.hub.call('createSession', { title: `UI list ${stamp}` });
    // a chat nothing happened in is left out of the list: renaming it makes it a real one
    await api.hub.call('updateSession', { session: made.id, title: `UI list ${stamp} renamed` });
    await open(ctx, hasListColumn(ctx) ? `/chat/${made.id}` : '/chat', tid('session-list'));
    await find(page, 'new-chat');
    await settle(page);

    // 1. one row: New chat, the box and the menu share a line; the count is in the box's words
    const tops = await page.$$eval(`${tid('session-toolbar')} ${tid('list-search')} > *:not(p)`, (els) => els.map((el) => Math.round(el.getBoundingClientRect().top + el.getBoundingClientRect().height / 2)));
    check(tops.length >= 3 && tops.every((top) => Math.abs(top - (tops[0] ?? 0)) <= 2), `the toolbar is one row (centres at ${tops.join(', ')})`);
    const placeholder = await page.$eval(`${tid('session-list')} input`, (el) => (el as HTMLInputElement).placeholder);
    check(/^\d+\+? chats?$/.test(placeholder), `the box names the count (saw "${placeholder}")`);
    await ctx.shot('toolbar');

    // 3. move the chat to a new folder from its row's menu; it shows under the folder's heading, which folds
    const row = `${tid('session-row')}[data-session="${made.id}"]`;
    await page.hover(row);
    await page.click(`${row} .menu`);
    await page.click('[role="menu"] ::-p-text(Move to folder)');
    await find(page, 'folder-dialog');
    await page.type(`${tid('folder-name')} input`, 'Trips');
    await settle(page, 300);
    await ctx.shot('move-dialog');
    await page.click(tid('folder-create'));
    await page.waitForSelector(`${tid('session-folder')}[data-folder="Trips"] ${row}`, { timeout: 10_000 });
    check((await api.hub.call('session', { session: made.id })).folder === 'Trips', 'the hub keeps the folder');
    await settle(page);
    await ctx.shot('folder');
    await page.click(`${tid('session-folder')}[data-folder="Trips"] ${tid('folder-head')}`);
    await page.waitForFunction((sel) => document.querySelector(sel) === null, { timeout: 5_000 }, `${tid('session-folder')}[data-folder="Trips"] ${row}`);
    await page.reload({ waitUntil: 'networkidle0' });
    await find(page, 'session-list');
    await settle(page);
    check(await page.$(`${tid('session-folder')}[data-folder="Trips"] ${row}`) === null, 'the folded folder stays folded after a reload');
    await ctx.shot('folder-folded');
    await page.click(`${tid('session-folder')}[data-folder="Trips"] ${tid('folder-head')}`);
    await api.hub.call('updateSession', { session: made.id, folder: null });

    // 2. the list hides from its own button and comes back from the header's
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
