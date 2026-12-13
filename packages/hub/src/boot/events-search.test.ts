/**
 * Event search end to end on a hub started the real way (`startHub` with every real module, `hubModules`) on a SQLite
 * database file: a system's declared events are emitted through the hub's event service, the events module indexes
 * them as they are stored, and a chat's agent finds them with `hub/events_search`. A person finds the events for
 * everyone and their own personal ones, never another person's; an admin sees every one. The events MCP preset is in
 * the hub's registry, and a system's `basics` item names the events it records.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActorId, EventDecl, HUB_MCP_PRESETS, harnessRegistry, QualifiedName, SystemName, mintId, type EventId, type Manifest, type SessionId, type TurnId } from '@fnloom/core';
import { EVENTS_MCP } from '@fnloom/sdk';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordingPush, testSettings } from '../api/testing/rig.ts';
import { manifestFor, shop } from '../catalog/fixtures.ts';
import { memoryLog } from '../testing.ts';
import { SCRIPTED_AS, ScriptedProvider, TEST_MODEL, calls, says, type ScriptedReply } from '../execution/testing.ts';
import type { RunningHub } from './index.ts';
import { hubModules } from './modules.ts';
import { startHub } from './start.ts';

const r = harnessRegistry();
const dir = mkdtempSync(join(tmpdir(), 'fnloom-events-search-'));
let running: RunningHub;
const provider = new ScriptedProvider();
const ADA = ActorId.parse(mintId('actor'));
const BOB = ActorId.parse(mintId('actor'));
const SHOP = SystemName.parse('shop');

const emits = [
  EventDecl.parse({
    name: 'order.placed', description: 'An order was placed in the shop.', title: 'Order {{order}} placed: {{item}}', payload: r.obj({ order: r.text(), item: r.text() }).toJSON(),
    audience: 'members', search: { text: ['item'], embed: true }, sample: { order: 'o1', item: 'Lamp' },
  }),
  EventDecl.parse({
    name: 'mail.received', description: 'A mail arrived in someone\'s inbox.', title: 'Mail: {{subject}}', payload: r.obj({ owner: r.text(), subject: r.text() }).toJSON(),
    audience: { person: 'owner' }, sensitivity: 'personal', untrusted: ['subject'], search: { text: [], embed: true }, sample: { owner: 'act_x', subject: 'Hi' },
  }),
];

const ids: Record<string, EventId> = {};

beforeAll(async () => {
  const base = testSettings();
  running = await startHub({
    port: 0, log: memoryLog().log, pushSender: recordingPush(), signals: false,
    keyMaker: { secret: () => 'k'.repeat(48), vapid: () => ({ publicKey: 'pub', privateKey: 'priv' }) },
    settings: {
      ...base,
      hubEnv: { ...base.hubEnv, FNLOOM_DATA: dir, FNLOOM_DB_FILE: join(dir, 'hub.db'), FNLOOM_KEYS_FILE: join(dir, 'keys.json'), FNLOOM_FILES_DIR: join(dir, 'files'), FNLOOM_SYSTEMS_DIR: join(dir, 'systems') },
      logEnv: { ...base.logEnv, FNLOOM_LOG_FILES: false },
    },
    modules: hubModules({ llm: () => ({ providers: { [SCRIPTED_AS]: provider }, models: [TEST_MODEL] }) }),
  });
  const { store } = running.services;
  await store.table('actors').insert({ id: ADA, kind: 'user', name: 'Ada', about: '', email: 'ada@example.com', role: 'admin', createdAt: 1, disabled: false });
  await store.table('actors').insert({ id: BOB, kind: 'user', name: 'Bob', about: '', email: 'bob@example.com', role: 'member', createdAt: 1, disabled: false });
  const shopManifest = await manifestFor(shop);
  const manifest: Manifest = {
    ...shopManifest, emits,
    context: [...shopManifest.context, { name: 'basics', description: 'What the shop is.', content: 'The shop sells lamps.', imports: [], fns: [], suggestFns: [], suggest: 'none', visible: 'both', tags: [] }],
  };
  expect((await running.services.catalog.importManifest(manifest)).refused).toEqual([]);
  const { service, search } = running.services.events;
  const emit = async (key: string, name: string, payload: Record<string, string>): Promise<void> => {
    const done = await service.emit({ system: SHOP }, { name, payload });
    if (done.id === undefined) throw new Error(`${name} not stored: ${done.why ?? ''} ${done.problem ?? ''}`);
    ids[key] = done.id;
  };
  await emit('order', 'order.placed', { order: 'o1', item: 'Brass invoice lamp' });
  await emit('adas', 'mail.received', { owner: ADA, subject: 'Your invoice for March' });
  await emit('bobs', 'mail.received', { owner: BOB, subject: 'Your invoice for April' });
  await search.flush();
});

afterAll(async () => {
  await running.stop();
  rmSync(dir, { recursive: true, force: true });
});

/** A chat of `who`'s that runs the scripted replies to the end; gives what each tool call sent back to the model. */
async function chat(who: ActorId, text: string, replies: ScriptedReply[]): Promise<{ session: SessionId; turn: TurnId; results: string[] }> {
  const { chat: service, store } = running.services;
  const id = (await service.sessions.create({ owner: who })).id;
  provider.script(...replies);
  const sent = await service.turns.send({ session: id, author: who, parts: [{ type: 'text', text }], client: { timeZone: 'UTC', locale: 'en', now: 0 } });
  for (let i = 0; i < 1_000; i += 1) {
    if ((await store.table('turns').get(sent.turn))?.status !== 'running') { break; }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect((await store.table('turns').get(sent.turn))?.status).toBe('done');
  expect(provider.replies).toEqual([]);
  const last = provider.requests.at(-1);
  const results = (last?.messages ?? []).filter((message) => message.role === 'tool').map((message) => (typeof message.content === 'string' ? message.content : JSON.stringify(message.content)));
  return { session: id, turn: sent.turn, results };
}

/** Ask `hub/events_search` for some words in `who`'s chat; gives the event ids found. */
async function searched(who: ActorId, query: string): Promise<string[]> {
  const asked = await chat(who, `What happened about ${query}?`, [
    calls([['hub__fns_load', { fns: ['hub/events_search'] }]]),
    calls([['hub__events_search', { query }]]),
    says('Here is what happened.'),
  ]);
  const answer = asked.results[1] ?? '';
  return Object.entries(ids).filter(([, id]) => answer.includes(id)).map(([key]) => key).sort();
}

describe('event search on a real hub', () => {
  it('finds an emitted event with hub/events_search, and a person never finds another person\'s personal event', async () => {
    expect(await searched(BOB, 'invoice')).toEqual(['bobs', 'order']);
    expect(await searched(ADA, 'invoice')).toEqual(['adas', 'bobs', 'order']);
    // Ada is the admin: a member who isn't sees only their own personal events
    await running.services.store.table('actors').update(ADA, { role: 'member' });
    expect(await searched(ADA, 'invoice')).toEqual(['adas', 'order']);
    await running.services.store.table('actors').update(ADA, { role: 'admin' });
  });

  it('offers the events MCP preset and names a system\'s events in its basics item', async () => {
    const manifest = await running.services.catalog.manifest(SystemName.parse('hub'));
    const preset = manifest?.contributes?.find((entry) => entry.registry === HUB_MCP_PRESETS && entry.name === EVENTS_MCP.slug);
    expect(preset?.mcp?.rules.include.fns?.map((one) => one.fn ?? one.system)).toEqual(['hub/events_catalog', 'hub/event_type', 'hub/events_search', 'hub/event_get', 'hub/event_wait', 'triggers']);
    const basics = await running.services.catalog.context(QualifiedName.parse('shop/basics'));
    expect(basics?.decl.content).toContain('The shop sells lamps.');
    expect(basics?.decl.content).toContain('`shop/mail.received`, `shop/order.placed`.');
  });
});
