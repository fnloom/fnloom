/**
 * Exporting and importing chats from the browser: a chat saved as Markdown or JSON from the hub's answer, or
 * downloaded as a zip with its files; every chat as a zip; an export uploaded and imported, the chat list read again;
 * what an import did in words; and a refusal said plainly.
 */
import { ApiError } from '@ayepi/core/client';
import { SessionId } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { failingCaller } from '../../test/fakes.ts';
import { fakeChat } from '../test/fakes.ts';
import { importSummary } from './transfer.ts';

const SES = SessionId.parse('ses_1');

describe('exporting', () => {
  it('saves a chat as Markdown or JSON from the hub\'s answer', async () => {
    const { chat, api, downloads } = fakeChat();
    expect(await chat.transfer.exportChat(SES, 'markdown', false)).toEqual({ ok: true, value: 'Plans.md' });
    expect(await chat.transfer.exportChat(SES, 'json', false)).toEqual({ ok: true, value: 'Plans.json' });
    expect(api.chatExport.calls.map((c) => c[0])).toEqual([{ session: SES, format: 'markdown' }, { session: SES, format: 'json' }]);
    expect(downloads.saved.map((s) => [s.name, s.blob.type])).toEqual([['Plans.md', 'text/markdown;charset=utf-8'], ['Plans.json', 'application/json;charset=utf-8']]);
    expect(await downloads.saved[0]?.blob.text()).toBe('# Plans\n');
  });

  it('downloads a chat with its files, and every chat, as zips the hub makes', async () => {
    const { chat, api, downloads } = fakeChat();
    expect(await chat.transfer.exportChat(SES, 'markdown', true)).toEqual({ ok: true, value: 'Plans.zip' });
    expect((await chat.transfer.exportAll(true)).ok).toBe(true);
    await chat.transfer.exportAll(false);
    expect(api.chatsExport.calls.map((c) => c[0])).toEqual([{ sessions: [SES], files: true }, { files: true }, {}]);
    expect(downloads.opened.map((o) => o.name)).toEqual(['Plans.zip', 'fnloom chats 2026-11-07.zip', 'fnloom chats 2026-11-07.zip']);
    expect(downloads.saved).toEqual([]);
  });

  it('says why an export failed', async () => {
    const { chat, api, downloads } = fakeChat();
    api.chatExport = failingCaller<'chatExport'>(new ApiError(404, 'no such session'));
    const done = await chat.transfer.exportChat(SES, 'markdown', false);
    expect(done.ok).toBe(false);
    expect(chat.transfer.exporting.problem.value).not.toBe('');
    expect(downloads.saved).toEqual([]);
  });
});

describe('importing', () => {
  it('uploads the export, imports it into the folder asked, and reads the chat list again', async () => {
    const { chat, api, sender } = fakeChat();
    const listed = api.sessions.calls.length;
    const done = await chat.transfer.importFile(new Blob(['[]'], { type: 'application/json' }), 'conversations.json', { folder: '  Old chats ', archive: false });
    expect(done.ok).toBe(true);
    expect(sender.sent).toHaveLength(1);
    expect(api.chatImport.calls[0]?.[0]).toMatchObject({ archive: false, folder: 'Old chats' });
    expect(api.chatImport.calls[0]?.[0].file.hash).toMatch(/^[a-f0-9]+$/);
    expect(chat.transfer.lastImport.value).toMatchObject({ imported: 2, folder: 'Old chats', newest: 'ses_imported' });
    expect(chat.transfer.uploadProgress.value).toBeUndefined();
    expect(api.sessions.calls.length).toBeGreaterThan(listed);
    // a blank folder is the hub's choice
    await chat.transfer.importFile(new Blob(['[]']), 'c.json', { folder: ' ', archive: true });
    expect(api.chatImport.calls[1]?.[0]).not.toHaveProperty('folder');
  });

  it('says why a file can\'t be imported, keeping the last outcome', async () => {
    const { chat, api } = fakeChat();
    api.chatImport = failingCaller<'chatImport'>(new ApiError(422, 'IMPORT_REFUSED', 'This file isn\'t a chat export fnloom knows.'));
    const done = await chat.transfer.importFile(new Blob(['x']), 'notes.txt', { archive: true });
    expect(done).toMatchObject({ ok: false });
    expect(chat.transfer.importing.problem.value).toContain('isn\'t a chat export');
    expect(chat.transfer.lastImport.value).toBeUndefined();
  });

  it('sums an import up in words', () => {
    const base = { source: 'chatgpt' as const, found: 4, imported: 3, skipped: 0, empty: 0, problems: [], folder: 'From ChatGPT', archived: true };
    expect(importSummary(base)).toBe('3 chats imported into “From ChatGPT” (archived).');
    expect(importSummary({ ...base, imported: 1, archived: false, skipped: 2, empty: 1, problems: ['x'] })).toBe('1 chat imported into “From ChatGPT”; 2 chats imported before, left as they are, 1 with nothing to import, 1 couldn\'t be read.');
    expect(importSummary({ ...base, imported: 0, skipped: 4 })).toBe('No new chats; 4 chats imported before, left as they are.');
  });
});
