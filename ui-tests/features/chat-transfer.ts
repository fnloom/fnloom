/**
 * Chats in and out: a chat's menu offers Export chat…, whose dialog picks Markdown or JSON and whether to include the
 * attached files (a zip); Settings › Account has "Your chats", which exports every chat and imports a ChatGPT or Claude
 * export into a folder, then says what it did and links to the newest chat it made.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { check, feature, open, settle, tid } from '../kit.ts';

/** A small ChatGPT export to choose (the mock hub answers the import itself). */
function exportFile(): string {
  const folder = mkdtempSync(join(tmpdir(), 'fnloom-ui-import-'));
  const file = join(folder, 'conversations.json');
  writeFileSync(file, JSON.stringify([{ title: 'Tomato garden plan', id: 'c-1', create_time: 1_709_460_000, mapping: {} }]));
  return file;
}

export default feature({
  id: 'chat-transfer', ref: 'analysis 2026-12-29 chat export and import', title: 'Export a chat; export every chat and import ChatGPT or Claude history', viewports: ['desktop', 'phone'],
  async run(ctx) {
    const { page, api } = ctx;
    const made = await api.hub.call('createSession', { title: 'Trip plan' });
    await open(ctx, `/chat/${made.id}`, tid('chat-menu'));

    // the chat's menu offers Export chat…, which opens its dialog
    await page.click(tid('chat-menu'));
    await page.waitForSelector('[role="menuitem"]', { visible: true, timeout: 5_000 });
    await settle(page, 300);
    await ctx.shot('menu');
    await page.click('[role="menu"] ::-p-text(Export chat)');
    await page.waitForSelector(tid('export-chat-dialog'), { visible: true, timeout: 5_000 });
    await settle(page, 400);
    check((await page.$eval(tid('export-confirm'), (el) => el.textContent)).includes('Export Markdown'), 'the dialog starts on Markdown');
    await ctx.shot('export-dialog');
    await page.click(`${tid('export-format')} ::-p-text(JSON)`);
    await page.click(`${tid('export-files')} [role="switch"]`);
    await settle(page, 300);
    check((await page.$eval(tid('export-confirm'), (el) => el.textContent)).includes('Export zip'), 'with files it exports a zip');
    await ctx.shot('export-zip');
    await page.click(tid('export-confirm'));
    await page.waitForSelector(tid('export-chat-dialog'), { hidden: true, timeout: 10_000 });

    // Settings › Account: Your chats
    await open(ctx, '/settings/account', tid('chat-transfer-card'));
    await (await page.$(tid('chat-transfer-card')))?.scrollIntoView();
    await settle(page, 400);
    await ctx.shot('settings');
    const input = await page.$('input[data-testid="import-input"]');
    check(input !== null, 'the card takes a file');
    await input.uploadFile(exportFile());
    await page.waitForSelector(tid('import-file'), { timeout: 5_000 });
    await page.type(`${tid('import-folder')} input`, 'Old ChatGPT');
    await page.click(tid('import-start'));
    await page.waitForSelector(tid('import-result'), { timeout: 15_000 });
    check((await page.$eval(tid('import-result'), (el) => el.textContent)).includes('imported into “Old ChatGPT”'), 'the card says what the import did');
    check(await page.$(tid('import-open')) !== null, 'the card links to the newest imported chat');
    await (await page.$(tid('import-result')))?.scrollIntoView();
    await settle(page, 400);
    await ctx.shot('imported');
  },
});
