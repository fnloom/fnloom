/**
 * Hub MCPs (build 2 design 3.11): the list, making one (its secret shown once, hidden until revealed), its rules
 * (include and exclude editors with the live preview beside or below them), saving, what it exposes, connecting a
 * Claude Code session by hand (the command, the `.mcp.json` and a session secret made for one session, shown once,
 * listed, then revoked), trying it with its secret, and its activity, each tab in the URL. The settings dialog's switch
 * lets the Claude system give its sessions the tools, and the grantees show in words. The MCP made here is deleted
 * afterwards.
 */
import { HubMcpId } from '@fnloom/core';
import { BUILD_2_VIEWPORTS, check, feature, find, inEachScheme, open, pickIn, settle, show, tid } from '../kit.ts';

export default feature({
  id: 'hub-mcps', ref: 'build-2 3.11', title: 'Hub MCPs', viewports: BUILD_2_VIEWPORTS,
  async run(ctx) {
    const { page, api } = ctx;
    const name = `UI ${Date.now().toString(36)}`;
    try {
      await open(ctx, '/admin/mcps', 'main');
      await ctx.shot('list');

      // make one: its route follows its name, and its secret is shown once
      await open(ctx, '/admin/mcps?create=1', tid('mcp-form'));
      await page.type(`${tid('mcp-name')} input`, name);
      await settle(page);
      await ctx.shot('create');
      await page.click(tid('mcp-save'));
      await find(page, 'secret-dialog', 15_000);
      check(!(await page.$eval(tid('secret-value'), (el) => el.textContent)).includes('hmcp_'), 'the secret is hidden until revealed');
      await page.click(tid('secret-reveal'));
      const secret = await page.$eval(tid('secret-value'), (el) => el.textContent.trim());
      check(secret.length > 8, 'the secret shows once revealed');
      await ctx.shot('secret');
      await page.click(tid('secret-done'));
      await settle(page);
      const id = HubMcpId.parse(new URL(page.url()).pathname.split('/')[3]);

      // rules: include the fs system, see the preview, save
      await pickIn(page, 'mcp-include-systems-input', 'fs');
      await find(page, 'rules-changed');
      await page.waitForFunction(() => (document.querySelector('[data-testid="mcp-preview"] [data-group="fns"] .count')?.textContent ?? '0') !== '0', { timeout: 15_000 });
      await ctx.shot('rules');
      // a toast may sit over the bar's sticky place on a phone: bring the bar to the middle first
      await show(page, tid('rules-save'));
      await page.click(tid('rules-save'));
      await page.waitForFunction(() => document.querySelector('[data-testid="rules-changed"]') === null, { timeout: 10_000 });
      const saved = await api.hub.call('mcp', { mcp: id });
      check(saved.rules.include.systems?.some((s) => s === 'fs') === true, 'the rules are saved');

      await inEachScheme(ctx, async (shot) => {
        await open(ctx, `/admin/mcps/${id}`, tid('mcp-rules'));
        await shot('rules-saved');
        await open(ctx, `/admin/mcps/${id}/preview`, tid('mcp-preview'));
        await shot('exposes');
        await open(ctx, `/admin/mcps/${id}/connect`, tid('mcp-connect'));
        check((await page.$eval(tid('mcp-claude'), (el) => el.textContent)).includes('claude mcp add'), 'the connect tab shows the Claude Code command');
        await shot('connect');
        await open(ctx, `/admin/mcps/${id}/activity`, 'main');
        await shot('activity');
      });

      // a session secret for one remote session: made with its label, shown once, listed, then revoked
      await open(ctx, `/admin/mcps/${id}/connect`, tid('mcp-session-secrets'));
      await find(page, 'mcp-secrets-none');
      await page.type(`${tid('mcp-secret-label')} input`, 'laptop');
      await page.click(tid('mcp-secret-new'));
      await find(page, 'secret-dialog', 15_000);
      await ctx.shot('session-secret');
      await page.click(tid('secret-done'));
      await settle(page);
      await find(page, 'mcp-secrets');
      check((await page.$eval(tid('mcp-connect-secret'), (el) => el.textContent)).includes('laptop'), 'the snippets use the session secret just made');
      await show(page, tid('mcp-connect-claude'));
      await ctx.shot('connect-card');
      await show(page, tid('mcp-session-secrets'));
      await ctx.shot('session-secrets');
      check((await api.hub.call('mcpSecrets', { mcp: id })).some((item) => item.label === 'laptop'), 'the session secret is kept');
      await page.click(tid('mcp-secret-revoke-laptop'));
      await find(page, 'confirm');
      await ctx.shot('revoke');
      await page.click(tid('confirm'));
      await find(page, 'mcp-secrets-none', 10_000);
      check((await api.hub.call('mcpSecrets', { mcp: id })).length === 0, 'the session secret is revoked');

      // its settings: the Claude system's switch, and the grantees in words
      await open(ctx, `/admin/mcps/${id}`, tid('mcp-grantees'));
      await page.click(tid('mcp-settings'));
      await find(page, 'mcp-claude-grant');
      await ctx.shot('settings-claude');
      const granted = await page.$eval(`${tid('mcp-claude-grant')} [role="switch"]`, (el) => el.getAttribute('aria-checked'));
      await page.click(`${tid('mcp-claude-grant')} [role="switch"]`);
      await page.click(tid('mcp-save'));
      await page.waitForFunction(() => document.querySelector('[data-testid="mcp-form"]') === null, { timeout: 10_000 });
      const words = await page.$eval(tid('mcp-grantees'), (el) => el.textContent);
      check(granted === 'true' ? words.includes('No system') : words.includes('The Claude system gives its sessions these tools'), 'the grantees show in words');

      // try it as a client, with the secret
      await open(ctx, `/admin/mcps/${id}/connect`, tid('mcp-try-secret'));
      await page.type(`${tid('mcp-try-secret')} input`, secret);
      await page.click(tid('mcp-try'));
      await page.waitForFunction(() => document.querySelector('[data-testid="mcp-tried"]') !== null || document.querySelector('[data-testid="mcp-connect"] [role="alert"]') !== null, { timeout: 20_000 });
      await show(page, tid('mcp-try'));
      await ctx.shot('tried');
    } finally {
      for (const mcp of (await api.hub.call('mcps', {})).filter((m) => m.name === name)) { await api.hub.call('deleteMcp', { mcp: mcp.id }); }
    }
  },
});
