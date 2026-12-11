import { InstanceName, QualifiedName, ResourceUri, SessionId, SystemName, type InstanceRef, type SessionInstances } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { ConversationMedia } from '../chat/shown.ts';
import type { HubStore } from '../store/index.ts';
import { chatInstanceReads, INSTANCE_OFF, offInChat, resourceInstance, type ChatInstanceReadsDeps } from './chat-instances.ts';
import { FormMessageContent } from './content.ts';
import { HubImageQuestions } from './images.ts';
import { ALICE, bytes, resourcesRig, statOf } from './testing.ts';

/** A matcher for text containing `text`. */
const containing = (text: string): unknown => expect.stringContaining(text);

const FS = SystemName.parse('fs');
const LAPTOP = InstanceName.parse('laptop');
const SANDBOX = InstanceName.parse('sandbox');
const CHAT = SessionId.parse('ses_chat');
const OPEN = SessionId.parse('ses_open');
const onLaptop = ResourceUri.parse('file://laptop/notes.md');
const onSandbox = ResourceUri.parse('file://sandbox/notes.md');
const upload = ResourceUri.parse('hub://resources/uploads/2026-12-11/a.md');

/** A chat with an instance choice (none: every instance on). */
function chat(store: HubStore, id: SessionId, instances?: SessionInstances) {
  return store.table('sessions').insert({
    id, title: 'Chat', owner: ALICE, agent: QualifiedName.parse('hub/chat'), participants: [], systems: 'all', tools: [], context: [], status: 'idle', transcript: [], createdAt: 0, updatedAt: 0,
    archived: false, ...(instances === undefined ? {} : { instances }),
  });
}

/** An instance row of `fs`, as the hub keeps one it has seen. */
function instance(store: HubStore, name: InstanceName) {
  return store.table('instances').put({ system: FS, instance: name, description: '', status: 'connected', keyFingerprint: 'k', publicKey: 'p', version: '1', manifestHash: 'm' });
}

/** The resources rig with the chat check, `fs` laptop and sandbox serving their notes, and a chat that turned laptop off. */
async function rig(connected: readonly InstanceName[] = [LAPTOP, SANDBOX]) {
  const holder: { store?: HubStore } = {};
  const deps: ChatInstanceReadsDeps = {
    store: () => { if (holder.store === undefined) throw new Error('no store yet'); return holder.store; },
    route: (uri): InstanceRef | undefined => connected.map((name) => ({ system: FS, instance: name })).find((one) => uri.startsWith(`file://${one.instance}/`)),
  };
  const r = await resourcesRig({ inChat: chatInstanceReads(deps), sectionShape: { minChars: 0, maxChars: 100_000 } });
  holder.store = r.store;
  for (const uri of [onLaptop, onSandbox]) r.raw.serve({ stat: statOf(uri, { format: 'markdown', mime: 'text/markdown' }), bytes: bytes('# Notes\n\nPrivate notes.') });
  await instance(r.store, LAPTOP);
  await instance(r.store, SANDBOX);
  await chat(r.store, CHAT, { [FS]: [SANDBOX] });
  await chat(r.store, OPEN);
  return { ...r, deps };
}

const refusal = { status: 403, code: INSTANCE_OFF, message: containing('fs laptop, which is turned off in this chat') };

describe('the instance a resource is on', () => {
  it('is the connected one serving it, else the one of its system its authority names, never for hub resources', async () => {
    const r = await rig([SANDBOX]);
    expect(await resourceInstance(r.deps, onSandbox)).toEqual({ system: FS, instance: SANDBOX });
    // laptop is away: unknown until the hub has a record of the resource, then told by its authority
    expect(await resourceInstance(r.deps, onLaptop)).toBeUndefined();
    await r.forms.snapshot(onSandbox, { actor: ALICE });
    await r.store.table('resources').put({ uri: onLaptop, system: FS, stat: statOf(onLaptop), links: [], seenAt: 0 });
    expect(await resourceInstance(r.deps, onLaptop)).toEqual({ system: FS, instance: LAPTOP });
    expect(await resourceInstance(r.deps, upload)).toBeUndefined();
  });

  it('is off in a chat only when the chat turned it off', async () => {
    const r = await rig();
    expect(await offInChat(r.deps, onLaptop, CHAT)).toEqual({ system: FS, instance: LAPTOP });
    expect(await offInChat(r.deps, onSandbox, CHAT)).toBeUndefined();
    // a chat that hasn't chosen, no chat at all, and the hub's own resources are never refused
    expect(await offInChat(r.deps, onLaptop, OPEN)).toBeUndefined();
    expect(await offInChat(r.deps, onLaptop, undefined)).toBeUndefined();
    expect(await offInChat(r.deps, upload, CHAT)).toBeUndefined();
  });
});

describe('reads for a chat of a resource on an instance it turned off', () => {
  it('refuses hub/resource_read and hub/resource_outline\'s reads, naming the instance and how to turn it on', async () => {
    const r = await rig();
    const inChat = { actor: ALICE, session: CHAT };
    await expect(r.reader.read({ uri: onLaptop }, inChat)).rejects.toMatchObject(refusal);
    await expect(r.reader.read({ uri: onLaptop }, inChat)).rejects.toMatchObject({ message: containing('turns laptop on in the chat\'s settings or picks it with hub/chat_instances') });
    await expect(r.reader.outline(onLaptop, inChat)).rejects.toMatchObject(refusal);
    await expect(r.forms.ensure(onLaptop, 'markdown', inChat)).rejects.toMatchObject(refusal);
    // the instance the chat uses, and a chat that hasn't chosen, read as before
    expect((await r.reader.read({ uri: onSandbox }, inChat)).text).toContain('Private notes.');
    expect((await r.reader.read({ uri: onLaptop }, { actor: ALICE, session: OPEN })).text).toContain('Private notes.');
  });

  it('refuses even a snapshot the hub already keeps, and leaves the person\'s own views (no chat) alone', async () => {
    const r = await rig();
    // the person opened it in the browser: read, and kept
    expect((await r.reader.read({ uri: onLaptop }, { actor: ALICE })).text).toContain('Private notes.');
    const reads = r.raw.reads;
    await expect(r.reader.read({ uri: onLaptop }, { actor: ALICE, session: CHAT })).rejects.toMatchObject(refusal);
    expect(r.raw.reads).toBe(reads);
  });

  it('shows the model a refusal instead of a shown resource (hub/resource_send, shown messages)', async () => {
    const r = await rig();
    const content = new FormMessageContent({ forms: r.forms, reader: r.reader, content: r.content, log: r.log, answersImages: () => Promise.resolve(true) });
    const parts = await content.parts(onLaptop, { id: 'm', capabilities: ['chat'] }, { actor: ALICE, session: CHAT });
    expect(parts).toHaveLength(1);
    expect(parts[0]?.content).toContain('turned off in this chat');
    expect(parts[0]?.content).not.toContain('Private notes.');
    // a shown resource in the conversation is expanded the same way before each call
    const media = new ConversationMedia({ content: () => content, models: () => Promise.resolve([]), maxChars: 10_000 });
    const [message] = await media.expand([{ role: 'user', content: `<shown uri="${onLaptop}">The resource you asked to see with hub/resource_send.</shown>` }], 'm', { actor: ALICE, session: CHAT });
    const text = JSON.stringify(message?.content);
    expect(text).toContain('turned off in this chat');
    expect(text).not.toContain('Private notes.');
  });

  it('refuses hub/image_read', async () => {
    const r = await rig();
    const images = new HubImageQuestions({ forms: r.forms, content: r.content, models: r.models });
    await expect(images.ask(onLaptop, 'what is it?', { actor: ALICE, session: CHAT })).rejects.toMatchObject(refusal);
  });

  it('refuses making context from it (hub/ctx_from_resource)', async () => {
    const r = await rig();
    await expect(r.context.fromResource({ uri: onLaptop, copy: 'live' }, { actor: ALICE, session: CHAT })).rejects.toMatchObject(refusal);
  });
});
