/**
 * Chats in and out against a real hub: a ChatGPT export uploaded and imported as archived chats in a folder (and
 * skipped when imported again), an imported chat's messages, its export as Markdown and JSON (over the web and through
 * the hub fn `hub/chat_export`), the JSON imported back as a chat of its own, and a zip of a chat downloaded from the
 * link the hub gives; and a chat of the hub's own (a picture sent, the model's answer, fns run by hand) exported as a zip
 * with its files and imported back, which the web app's own thread (`ThreadStore`) shows exactly as it shows the
 * original. Only that last chat calls the model (once).
 */
import JSZip from 'jszip';
import { ChatExport, ChatExportFile, QualifiedName, type SessionId } from '@fnloom/core';
import { waitFor } from '../scripts/hub-client.ts';
import { chatApi, sessionEvents } from '../packages/web/src/chat/api.ts';
import { ThreadStore } from '../packages/web/src/chat/state/thread.ts';
import { z } from 'zod';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { SignedIn } from '../scripts/hub-client.ts';
import { chatgptExport } from '../packages/hub/src/chat/transfer/testing.ts';
import { admin, clientInfo, invoke, settings, settle, upload } from './kit.ts';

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

/** A 1×1 PNG. */
const PNG = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));

/** A value with every id, resource uri and content hash swapped for its place of first appearance (an import's ids are its own). */
function canonical(value: unknown): unknown {
  const seen = new Map<string, string>();
  const swap = (token: string, kind: string): string => {
    let name = seen.get(token);
    if (name === undefined) { name = `<${kind}${String(seen.size)}>`; seen.set(token, name); }
    return name;
  };
  return JSON.parse(JSON.stringify(value)
    .replace(/hub:\/\/[^"\\]+/g, (uri) => swap(uri, 'uri'))
    .replace(/(?<![A-Za-z0-9_])(run|trn|ses|msg|apr|hcl|llm|cmp|dlv|act|mdl)_[a-z0-9]{20}(?![A-Za-z0-9])/g, (id, prefix: string) => swap(id, prefix)));
}

/** The web app's thread of a chat, open and loaded: its record, messages, every run they name, people, cost and models. */
async function shown(session: SessionId): Promise<unknown> {
  const thread = new ThreadStore(session, {
    api: chatApi(me.hub), events: sessionEvents(me.hub), clock: Date.now, client: clientInfo, me: () => undefined, changed: () => undefined,
    looking: { now: () => true, watch: () => () => undefined },
  });
  await thread.open();
  const named = new Set(thread.messages.value.flatMap((m) => m.runs));
  await waitFor(`${session}'s runs`, () => Promise.resolve([...named].every((run) => thread.runs.value.get(run)?.createdAt !== undefined) ? true : undefined), { timeout: 30_000, every: 100 });
  await Promise.all([thread.loadPeople(), thread.loadCost(), thread.loadModels(), thread.loadCompactions()]);
  thread.close();
  const record = thread.session.value;
  if (record === undefined) throw new Error(`${session} didn't load`);
  // what an import sets by design (where it is filed, archived, where it came from) and the index's own bookmark
  const { folder: _f, archived: _a, imported: _i, importedView: _v, messagesIndexed: _m, ...rest } = record;
  return {
    session: rest, messages: thread.messages.value, runs: [...thread.runs.value.values()].sort((x, y) => (x.createdAt ?? 0) - (y.createdAt ?? 0)),
    people: thread.people.value, cost: thread.cost.value, model: thread.model.value, answers: [...thread.answerModels.value.entries()], compactions: thread.compaction.value,
  };
}

describe('a chat exported and imported back', () => {
  it('shows in the web app exactly as the original: its picture, answer, fn cards, people and cost', { timeout: settings.FNLOOM_E2E_TURN_TIMEOUT * 3 }, async () => {
    const session = (await me.hub.call('createSession', { title: `e2e round trip ${run}` })).id;
    const picture = await upload(me, 'dot.png', 'image/png', PNG);
    const sent = await me.hub.call('send', { session, parts: [{ type: 'text', text: 'Reply with the one word: ok.' }, { type: 'file', ref: picture, name: 'dot.png' }], client: clientInfo() });
    await waitFor('the answer', async () => {
      const page = await me.hub.call('messages', { session, limit: 20 });
      const answered = page.items.some((m) => m.turn === sent.turn && m.role === 'assistant' && m.status !== 'streaming');
      return answered && (await me.hub.call('session', { session })).status === 'idle' ? true : undefined;
    }, { timeout: settings.FNLOOM_E2E_TURN_TIMEOUT, every: 300 });
    await invoke(me, session, QualifiedName.parse('hub/chats_list'), { limit: 3 });
    await invoke(me, session, QualifiedName.parse('hub/run_status'), { run: 'run_none' });

    const made = await me.hub.call('chatsExport', { sessions: [session], files: true });
    const got = await fetch(new URL(made.url, inject('e2eHub').url));
    const zip = new Uint8Array(await got.arrayBuffer());
    const file = await upload(me, made.name, 'application/zip', zip);
    const result = await me.hub.call('chatImport', { file });
    expect(result).toMatchObject({ source: 'fnloom', imported: 1, problems: [] });
    const copy = result.newest;
    if (copy === undefined) throw new Error('nothing imported');
    expect(copy).not.toBe(session);
    expect(canonical(await shown(copy))).toEqual(canonical(await shown(session)));
  });
});
