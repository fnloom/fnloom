/**
 * Build 9's fleet pages, which only rendering can check: the mcp system's MCP servers admin page (the list with a
 * server's state, the add dialog switched to a command, a server's overview and settings), the api system's API
 * services admin page (the list, and a service's settings: how it signs in, never the secret), both drawn from their
 * systems' client builds inside the admin area, the old admin links leading there, and the MCP connect page's
 * instance cards.
 */
import type { Scenario } from '../harness.ts';
import { adminPage, check, settle, signedIn, tracked } from './steps.ts';

export const build9: Scenario = {
  name: 'build9',
  description: 'MCP servers and API services: list, add, overview, settings, old links, and connecting to one instance.',
  async run(ctx) {
    const { page } = ctx;
    await tracked(ctx, async (shot) => {
      await adminPage(ctx, '/admin/s/mcp/servers', '[data-testid="mcp-servers"] [data-testid="status"]');
      check(await page.$('[data-testid="admin-nav-mcp-servers"][aria-current="page"]') !== null, 'the admin nav should mark MCP servers');
      await shot('mcp-servers');

      await page.click('[data-testid="add-mcp-server"]');
      await page.waitForSelector('[data-testid="mcp-server-form"]');
      await page.click('[data-testid="server-transport"] button:last-child');
      await page.waitForSelector('[data-testid="server-command"]');
      await page.type('[data-testid="server-label"] input', 'Git Hub');
      check(await page.$eval('[data-testid="instance-name"] input', (el) => (el instanceof HTMLInputElement ? el.value : '')) === 'git-hub', 'the instance name should follow the label');
      await settle(page);
      await shot('mcp-add-command');
      await page.keyboard.press('Escape');

      await adminPage(ctx, '/admin/s/mcp/servers/linear', '[data-testid="server-needs-auth"]');
      await shot('mcp-server');
      await adminPage(ctx, '/admin/s/mcp/servers/linear/settings', '[data-testid="server-settings"] [data-testid="remote-auth"]');
      await shot('mcp-server-settings');

      // action messages: the switches under the list, a server's Messages tab and its editor, and a chat's MCP calls in the words a model wrote
      await adminPage(ctx, '/admin/s/mcp/servers', '[data-testid="action-messages"] [data-testid="action-messages-save"]');
      await page.$eval('[data-testid="action-messages"]', (el) => { el.scrollIntoView({ block: 'start' }); });
      await settle(page, 300);
      await shot('mcp-action-messages');
      await adminPage(ctx, '/admin/s/mcp/servers/linear/messages', '[data-testid="action-text-create_issue-active-one"]');
      check((await page.$eval('[data-testid="action-text-create_issue-active-one"]', (el) => el.textContent)).includes('{args.title}'), 'the Messages tab should show the written messages');
      await shot('mcp-messages');
      await page.click('[data-testid="action-edit-create_issue"]');
      await page.waitForSelector('[data-testid="action-field-active-one"] input');
      await settle(page, 300);
      await shot('mcp-messages-edit');
      await signedIn(ctx, '/chat');
      await page.waitForSelector('[data-testid="session-row"] .open');
      for (const row of await page.$$('[data-testid="session-row"] .open')) {
        if ((await row.evaluate((el) => el.textContent)).includes('File the login bug')) { await row.click(); break; }
      }
      await page.waitForSelector('[data-testid="run-card"][data-fn="mcp/linear_update_issue"] [data-testid="run-status"]');
      check((await page.$eval('[data-testid="run-card"][data-fn="mcp/linear_update_issue"] [data-testid="run-status"]', (el) => el.textContent)).includes('Assigning WEB-142 to you'), 'a running MCP call should show the words a model wrote');
      // a finished MCP call shows its done words on the card's line; its input is the line's tooltip and description
      const filed = '[data-testid="run-card"][data-fn="mcp/linear_create_issue"]';
      check((await page.$eval(`${filed} [data-testid="run-done-words"]`, (el) => el.textContent)).includes('Filed “Login fails on Safari” as WEB-142'), 'a finished MCP call should show its done words on its line');
      check((await page.$eval(`${filed} [data-testid="run-done-words"]`, (el) => el.getAttribute('title') ?? '')).includes('Login fails on Safari'), 'its input should be the line\'s tooltip');
      check(await page.$eval(`${filed} .summary`, (el) => { const id = el.getAttribute('aria-describedby'); return id !== null && (document.getElementById(id)?.textContent ?? '').includes('Login fails on Safari'); }), 'its input should be the line\'s description');
      await settle(page, 400);
      await shot('mcp-action-chat');
      if (ctx.viewport === 'desktop') {
        // keyboard focus on the line shows the input as a tooltip
        await page.focus(`${filed} [data-testid="fn-pill"]`);
        await page.keyboard.press('Tab');
        check(await page.$eval(`${filed} .summary`, (el) => el === document.activeElement), 'Tab from the pill should reach the line');
        check(await page.$eval(`${filed} [data-testid="run-input-hint"]`, (el) => el.getBoundingClientRect().width > 20), 'keyboard focus on the line should show its input');
        await shot('mcp-action-focus');
      } else {
        // no hover on a touch device: the input is in the card's expanded details
        // (open already when an earlier viewport opened it: the chat keeps a card's open state)
        if (await page.$(`${filed} [aria-label="Expand"]`) !== null) await page.click(`${filed} [aria-label="Expand"]`);
        await page.waitForSelector(`${filed} [data-testid="run-input"]`);
        check((await page.$eval(`${filed} [data-testid="run-input"]`, (el) => el.textContent)).includes('Login fails on Safari'), 'a touch device should show the input in the expanded card');
        await shot('mcp-action-details');
      }
      // an old link leads to the same place
      await adminPage(ctx, '/admin/mcp-servers/linear/settings', '[data-testid="server-settings"]');
      check(new URL(page.url()).pathname === '/admin/s/mcp/servers/linear/settings', 'the old MCP server link should lead to its new page');

      await adminPage(ctx, '/admin/s/api/services', '[data-testid="api-services"] [data-testid="status"]');
      check(await page.$('[data-testid="admin-nav-api-services"][aria-current="page"]') !== null, 'the admin nav should mark API services');
      await shot('api-services');
      await adminPage(ctx, '/admin/s/api/services/github/settings', '[data-testid="service-settings"] [data-testid="remote-auth"]');
      check(await page.$('[data-testid="auth-token"]') === null, 'a service never asks for its token: it is set on the sign-ins page');
      await shot('api-service-settings');
      await adminPage(ctx, '/admin/api-services/github', '[data-testid="service-facts"]');
      check(new URL(page.url()).pathname === '/admin/s/api/services/github', 'the old API service link should lead to its new page');
      await shot('api-service');

      await signedIn(ctx, '/connect/mcp');
      await page.waitForSelector('[data-testid="instance-connect"]');
      await settle(page);
      await shot('connect-instances');
    });
  },
};
