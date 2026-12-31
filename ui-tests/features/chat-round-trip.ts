/**
 * A chat exported as fnloom JSON and imported back looks the same: the mock hub exports a chat it holds (reasoning, a
 * stretch of fn calls drawn at the chat's Detail level, a file sent to the person, a settings line) with its history,
 * Settings › Account › Your chats imports that file (not archived, so it opens like any chat), and the copy is shot
 * beside the original at desktop and phone width: the original, the copy, and both side by side. The thread's text
 * must read the same in both (but for how long ago things were, as the two are shot a moment apart).
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionId } from '@fnloom/core';
import { check, feature, open, settle, tid, type FeatureContext } from '../kit.ts';

/** The mock chat shot: a turn with reasoning, grouped fn calls and a file sent to the person. */
const ORIGINAL = 'Rename the route helpers';

/** A thread's text with how long ago each thing was ("2m") left out: the two are shot a moment apart. */
function withoutAgo(text: string): string {
  return text.replace(/\b\d+\s?(?:s|m|h|d|min|sec)\b/g, '<ago>').replace(/just now/g, '<ago>');
}

/** Open a chat and let its cards settle; gives the thread's text. */
async function opened(ctx: FeatureContext, session: SessionId): Promise<string> {
  await open(ctx, `/chat/${session}`, tid('thread'));
  await ctx.page.waitForSelector(tid('assistant-answer'), { timeout: 15_000 });
  await settle(ctx.page, 800);
  return withoutAgo(await ctx.page.$eval(tid('thread'), (el) => (el instanceof HTMLElement ? el.innerText : el.textContent)));
}

export default feature({
  id: 'chat-round-trip', ref: 'chat transfer 2026-12-30: an export imports back the same', title: 'A chat exported as fnloom JSON imports back looking the same', viewports: ['desktop', 'phone'],
  mockOnly: 'the mock holds the chat it exports; on a real hub the round trip is the e2e and unit tests\' (chat-transfer)',
  async run(ctx) {
    const { page, api } = ctx;
    const list = await api.hub.call('sessions', { limit: 100 });
    const original = list.items.find((s) => s.title === ORIGINAL);
    check(original !== undefined, `the mock holds “${ORIGINAL}”`);

    // the chat's JSON export, as the chat menu's Export chat… gives it
    const exported = await api.hub.call('chatExport', { session: original.id, format: 'json' });
    check(exported.text.includes('"history"'), 'the export carries the chat\'s history');
    const folder = mkdtempSync(join(tmpdir(), 'fnloom-ui-round-trip-'));
    const file = join(folder, exported.name);
    writeFileSync(file, exported.text);

    // imported in Settings › Account › Your chats, not archived
    await open(ctx, '/settings/account', tid('chat-transfer-card'));
    const input = await page.$('input[data-testid="import-input"]');
    check(input !== null, 'the card takes a file');
    await input.uploadFile(file);
    await page.waitForSelector(tid('import-file'), { timeout: 5_000 });
    await page.click(`${tid('import-archive')} [role="switch"]`);
    await page.click(tid('import-start'));
    await page.waitForSelector(tid('import-result'), { timeout: 15_000 });
    const result = await page.$eval(tid('import-result'), (el) => el.textContent);
    check(result.includes('1'), `the card says it imported the chat: ${result}`);
    const after = await api.hub.call('sessions', { limit: 100 });
    const copy = after.items.find((s) => s.title === ORIGINAL && s.id !== original.id);
    check(copy !== undefined, 'the import made a chat of its own');

    // the original and the copy, shot the same way, read the same
    const before = await opened(ctx, original.id);
    const left = await page.screenshot({ encoding: 'base64' });
    await ctx.shot('original');
    const again = await opened(ctx, copy.id);
    const right = await page.screenshot({ encoding: 'base64' });
    await ctx.shot('imported');
    check(again === before, 'the imported chat\'s thread reads exactly as the original\'s');

    // both side by side
    const viewport = page.viewport();
    check(viewport !== null, 'the page has a viewport');
    const gap = 24;
    await page.setViewport({ ...viewport, width: viewport.width * 2 + gap * 3, height: viewport.height + 72 });
    const figure = (title: string, png: string): string => `<figure><figcaption>${title}</figcaption><img alt="${title}" src="data:image/png;base64,${png}" width="${String(viewport.width)}" height="${String(viewport.height)}"></figure>`;
    await page.setContent(`<!doctype html><html><head><style>
      body { margin: 0; padding: 12px ${String(gap)}px; display: flex; gap: ${String(gap)}px; background: #5b6170; font: 600 15px system-ui, sans-serif; color: #fff; }
      figure { margin: 0; } figcaption { margin: 0 0 8px; } img { display: block; border-radius: 6px; }
    </style></head><body>${figure('Original', left)}${figure('Exported and imported back', right)}</body></html>`);
    await ctx.shot('side-by-side');
    await page.setViewport(viewport);
  },
});
