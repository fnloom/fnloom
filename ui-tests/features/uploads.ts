/**
 * Uploads (chat-features 5.9): attach a file in the composer; it uploads with its progress ring, then sits as a ready
 * chip with its size, and can be removed again. A picture staged opens before sending in the image viewer (full size,
 * with Remove and Replace), and once sent it sits on its own row under the message's words (plan 2026-12-08, Phase 3
 * items 7 and 12).
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { check, compose, count, feature, find, newChat, sendComposer, settle, show, tid } from '../kit.ts';

/** A small picture (a 4×4 blue PNG) to attach. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEklEQVR4nGNgYPiPhBgYGBgYAAAJ9AH/0SZoTgAAAABJRU5ErkJggg==', 'base64');

export default feature({
  id: 'uploads', ref: 'chat-features 5.9', title: 'Attach a file in the composer',
  async run(ctx) {
    const { page } = ctx;
    const folder = mkdtempSync(join(tmpdir(), 'harness-ui-upload-'));
    const file = join(folder, 'notes-for-the-agent.txt');
    writeFileSync(file, 'Things the agent should know.\n'.repeat(200));
    try {
      await newChat(ctx);
      await find(page, 'attach');
      const input = await page.$(`${tid('composer')} input[type="file"]`);
      check(input !== null, 'the composer has a file picker behind its attach button');
      await input.uploadFile(file);
      await find(page, 'staged-files');
      await page.waitForSelector(`${tid('staged-files')} [data-status="ready"]`, { timeout: 30_000 });
      const chip = await page.$eval(tid('staged-files'), (el) => el.textContent);
      check(chip.includes('notes-for-the-agent.txt'), 'the chip names the file');
      check(/\d+(\.\d+)?\s*(B|KB)/.test(chip), `the ready chip shows the file's size (saw "${chip.trim()}")`);
      await show(page, tid('composer'));
      await ctx.shot('staged');
      await page.click(`${tid('staged-files')} [aria-label="Remove notes-for-the-agent.txt"]`);
      await settle(page);
      check(await count(page, 'staged-files') === 0, 'removing the only file clears the chips');

      // a picture: look at it before sending, then send it with words
      const shot = join(folder, 'keyboard-clips.png');
      writeFileSync(shot, PNG);
      const again = await page.$(`${tid('composer')} input[type="file"]`);
      check(again !== null, 'the file picker is still there');
      await again.uploadFile(shot);
      await page.waitForSelector(`${tid('staged-files')} [data-status="ready"]`, { timeout: 30_000 });
      await page.click(`${tid('staged-files')} ${tid('staged-open')}`);
      await find(page, 'image-viewer');
      check(await page.$(tid('staged-replace')) !== null && await page.$(tid('staged-remove')) !== null, 'the preview offers Replace and Remove');
      await settle(page, 400);
      await ctx.shot('preview');
      await page.keyboard.press('Escape');
      await settle(page);
      await compose(page, 'Another, when keyboard is up it clips controls beneath chat input');
      await sendComposer(ctx);
      await find(page, 'message-files', 20_000);
      await settle(page, 600);
      await page.$eval(tid('message-files'), (row) => { row.scrollIntoView({ block: 'center' }); });
      const placed = await page.$eval(tid('message-files'), (row) => {
        const text = row.parentElement?.querySelector('.text')?.getBoundingClientRect();
        return text === undefined ? undefined : { rowTop: row.getBoundingClientRect().top, textBottom: text.bottom };
      });
      check(placed !== undefined && placed.rowTop >= placed.textBottom - 1, `the picture sits under the words, not inside their line (${JSON.stringify(placed)})`);
      await settle(page, 400);
      await ctx.shot('sent-picture');
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  },
});
