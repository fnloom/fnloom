/**
 * Session settings (chat-features 9.5, 9.6): the agent, the systems the chat uses, and its priority. A system with
 * several instances lists them under its switch, each with its own switch, what it is and its roots; turning one off
 * leaves the chat on the other.
 */
import { feature, find, hasListColumn, openSession, settle, tid } from '../kit.ts';

export default feature({
  id: 'session-settings', ref: 'chat-features 9.5, 9.6', title: 'Session settings',
  also: ['wide'],
  async run(ctx) {
    const { page } = ctx;
    await openSession(ctx);
    if (!hasListColumn(ctx)) {
      await page.click(tid('chat-menu'));
      await settle(page);
      const items = await page.$$('[role="menuitem"]');
      for (const item of items) { if ((await item.evaluate((n) => n.textContent)).toLowerCase().includes('settings')) { await item.click(); break; } }
    } else {
      await page.click(tid('open-settings'));
    }
    await find(page, 'session-settings');
    await settle(page);
    await ctx.shot('settings');
    // fs's machines under its switch (the mock's fs runs on two; a real stack shows them when its fs has several)
    const fleet = await page.$(tid('instances-fs'));
    if (fleet !== null) {
      await fleet.evaluate((node) => { node.scrollIntoView({ block: 'center' }); });
      await settle(page);
      await ctx.shot('instances');
      await page.click(`${tid('instance-fs-main')} button`);
      await settle(page);
      const on = await page.$eval(`${tid('instance-fs-main')} button`, (node) => node.getAttribute('aria-checked') === 'true');
      if (on) { throw new Error('turning main off in this chat left it on'); }
      await fleet.evaluate((node) => { node.scrollIntoView({ block: 'center' }); });
      await ctx.shot('instances-main-off');
      // back as it was, so the chat's other features see every machine on
      await page.click(`${tid('instance-fs-main')} button`);
      await settle(page);
    }
    await page.keyboard.press('Escape');
  },
});
