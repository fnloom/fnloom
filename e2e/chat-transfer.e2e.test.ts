/**
 * Chats in and out against a real hub: a ChatGPT export uploaded and imported as archived chats in a folder (and
 * skipped when imported again), an imported chat's messages, its export as Markdown and JSON (over the web and through
 * the hub fn `hub/chat_export`), the JSON imported back as a chat of its own, and a zip of a chat downloaded from the
 * link the hub gives. Calls no model.
 */
import JSZip from 'jszip';
import { ChatExport, ChatExportFile, QualifiedName, type SessionId } from '@fnloom/core';
import { z } from 'zod';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { SignedIn } from '../scripts/hub-client.ts';
import { chatgptExport } from '../packages/hub/src/chat/transfer/testing.ts';
import { admin, invoke, settle, upload } from './kit.ts';

let me: SignedIn;
/** Each run's own conversation ids, so a hub that has run this suite before imports them afresh. */
const run = Date.now().toString(36);
let imported: SessionId;

const json = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));

/** The fixture export with this run's ids. */
function exportOfThisRun(): unknown[] {
  return chatgptExport().map((conversation) => {
    const c = z.record(z.string(), z.unknown()).parse(conversation);
    return { ...c, ...(typeof c['conversation_id'] === 'string' ? { conversation_id: `${c['conversation_id']}-${run}` } : {}), ...(typeof c['id'] === 'string' ? { id: `${c['id']}-${run}` } : {}) };
  });
}

beforeAll(async () => {
  me = await admin();
  await settle(me);
});

afterAll(() => { me.close(); });

describe('importing a ChatGPT export', () => {
  it('makes archived chats in a folder, and skips them the second time', async () => {
    const file = await upload(me, 'conversations.json', 'application/json', json(exportOfThisRun()));
    const result = await me.hub.call('chatImport', { file, folder: `Import ${run}` });
    expect(result).toMatchObject({ source: 'chatgpt', found: 2, imported: 2, skipped: 0, archived: true, folder: `Import ${run}` });
    expect(result.newest).toBeDefined();
    const again = await me.hub.call('chatImport', { file });
    expect(again).toMatchObject({ found: 2, imported: 0, skipped: 2 });
    // the newest conversation (the photo one): archived in the folder
    const id = result.newest;
    if (id === undefined) throw new Error('no imported chat');
    imported = id;
    const session = await me.hub.call('session', { session: id });
    expect(session).toMatchObject({ archived: true, folder: `Import ${run}` });
  });

  it('keeps each message, the person\'s and the answers, after a note saying where it came from', async () => {
    const page = await me.hub.call('messages', { session: imported, limit: 50 });
    const oldestFirst = [...page.items].reverse();
    expect(oldestFirst[0]?.role).toBe('note');
    expect(oldestFirst.slice(1).map((m) => m.role).every((role) => role === 'user' || role === 'assistant')).toBe(true);
    expect(oldestFirst.length).toBeGreaterThan(2);
  });
});

describe('exporting', () => {
  it('exports the imported chat as Markdown and as JSON, which imports back', async () => {
    const markdown = await me.hub.call('chatExport', { session: imported });
    expect(markdown.mime).toBe('text/markdown');
    expect(markdown.text).toContain('Imported from ChatGPT.');
    const file = await me.hub.call('chatExport', { session: imported, format: 'json' });
    const exported = ChatExport.parse(JSON.parse(file.text));
    expect(exported.chat.id).toBe(imported);
    const back = await upload(me, file.name, file.mime, new TextEncoder().encode(file.text));
    expect(await me.hub.call('chatImport', { file: back })).toMatchObject({ source: 'fnloom', imported: 1, folder: 'Imported' });
  });

  it('gives an agent the same export through hub/chat_export, once the chat is restored', async () => {
    // an archived chat takes no messages or runs: restoring it is how an imported chat is carried on
    await expect(invoke(me, imported, QualifiedName.parse('hub/chat_export'), { session: imported })).rejects.toThrow('archived');
    await me.hub.call('updateSession', { session: imported, archived: false });
    const done = await invoke(me, imported, QualifiedName.parse('hub/chat_export'), { session: imported });
    expect(done.status).toBe('done');
    const outcome = done.outcome;
    if (outcome?.status !== 'done') throw new Error(`hub/chat_export ended ${outcome?.status ?? 'without an outcome'}`);
    const result = ChatExportFile.parse(outcome.result);
    expect(result.mime).toBe('text/markdown');
    expect(result.text).toContain('# ');
  });

  it('zips a chat, downloaded from the link the hub gives', async () => {
    const made = await me.hub.call('chatsExport', { sessions: [imported], files: true });
    expect(made.chats).toBe(1);
    const got = await fetch(new URL(made.url, inject('e2eHub').url));
    expect(got.ok).toBe(true);
    const zip = await JSZip.loadAsync(new Uint8Array(await got.arrayBuffer()));
    const names = Object.keys(zip.files);
    expect(names.some((n) => n.endsWith('.md'))).toBe(true);
    expect(names.some((n) => n.endsWith('.json'))).toBe(true);
  });
});
