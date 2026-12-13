/**
 * The SDK's published testing kit used the way a system author would: `NO_ASKS` and `NO_STORE` for a hand-made context,
 * `testStore` for a unit test's store, the in-memory link `FakeHub.transport()` opens, the fake hub's scripted defaults
 * (`onModel`, `onModelImage`, `onEstimate`, `onDecide`, `onFleet`, …), and the endpoints a served system reaches through
 * `ctx` (model calls, decisions, the fleet, result updates, fn sharing and search).
 */
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'kysely';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ActorId, AdminNotice, ApprovalPreview, MAIN_INSTANCE, MintMcpTokenArgs, mintId, QualifiedName, RunId, StoreMoveId, SystemName,
  type ContentRef, type ImageForwardEvent,
} from '@fnloom/core';
import { KIND_FN, type KindFn } from '../ctx.ts';
import { kind } from '../declare.ts';
import { fn } from '../fn.ts';
import { g, json, wireType } from '../gin.ts';
import { system } from '../system.ts';
import { serve, type RunningSystem } from './index.ts';
import { migration } from './store/migrations.ts';
import { FakeHub, NO_ASKS, NO_STORE, TEST_USER, testStore, type HubBody } from './testing.ts';

const kit = system('kit', { description: 'Uses what the hub offers a run.' }).with({
  fns: {
    media: fn({ description: 'Call every non-chat model.', args: g.obj({}), returns: json() }),
    asks: fn({ description: 'Ask the hub for decisions, the fleet and fns.', args: g.obj({}), returns: json() }),
    rewrite: fn({ description: 'Replace an earlier run\'s result.', args: g.obj({ run: g.text() }), returns: json() }),
    share: fn({ description: 'Hand fns to the run\'s person.', args: g.obj({}), returns: json() }),
  },
});

/** A system with a kind, for a kind ref `ctx.runs.kindFns` takes. */
const owned = system('owned', { description: 'Runs its kind\'s fns as their owners.' }).with({
  kinds: { tick: kind({ description: 'A timed fn.', applicability: 'Timed work.', payload: g.obj({}) }) },
});

/** A fn of that kind, as `kindFns` would list it. */
const TICK: KindFn<typeof owned.kinds.tick> = {
  [KIND_FN]: 'owned/tick', fn: QualifiedName.parse('owned/daily'), kind: 'owned/tick', owner: TEST_USER.id, title: 'Daily', version: 1, payload: {}, removed: false, updatedAt: 1,
};

describe('NO_ASKS: a hand-made context with no hub', () => {
  it('refuses what only a hub can do, saying to serve against FakeHub', async () => {
    const preview = ApprovalPreview.parse({ title: 'Share it', parts: [], irreversible: false });
    await expect(NO_ASKS.propose(kit.fns.share, {}, { preview })).rejects.toThrow(/proposes no runs.*FakeHub/);
    await expect(NO_ASKS.updateResult(kit.fns.share, RunId.parse('run_a'), 1)).rejects.toThrow(/keeps no runs/);
    await expect(NO_ASKS.runs.start(TICK, { args: {}, key: 'k' })).rejects.toThrow(/starts no runs/);
  });

  it('answers the rest with nothing: no decision model, no fleet, no fns, no MCPs', async () => {
    expect(await NO_ASKS.decide('which?', [{ id: 'a', text: 'A', score: 1 }])).toEqual({ by: 'off' });
    expect(await NO_ASKS.fleet()).toEqual([]);
    expect(await NO_ASKS.searchFns({ text: 'anything' })).toEqual({ items: [] });
    expect(await NO_ASKS.fnExamples({ fn: 'kit/read' })).toEqual({ fn: 'kit/read', items: [], total: 0 });
    expect(await NO_ASKS.hubMcps()).toEqual([]);
    const answer = await NO_ASKS.connectHubMcp(MintMcpTokenArgs.parse({ mcp: mintId('mcp'), label: 'a session' }));
    expect(answer).toMatchObject({ ok: false, reason: 'missing' });
    expect(answer.ok ? '' : answer.problem).toMatch(/no hub MCPs/);
    expect(await NO_ASKS.runs.kindFns(owned.kinds.tick)).toEqual({ items: [] });
    const notice = { title: 'Done', body: 'It ran.' };
    await expect(NO_ASKS.notifyAdmins(AdminNotice.parse(notice))).resolves.toBeUndefined();
    await expect(NO_ASKS.instanceConnect({ title: 'Sign in' })).resolves.toBeUndefined();
    await expect(NO_ASKS.runs.notify(TICK, notice)).resolves.toBeUndefined();
    await expect(NO_ASKS.notify(notice)).resolves.toBeUndefined();
    expect(NO_ASKS.store).toBeUndefined();
  });

  it('gives an aeye AI that answers ok', async () => {
    const ai = await NO_ASKS.ai();
    expect((await ai.chat.get({ messages: [{ role: 'user', content: 'hello?' }] })).content).toBe('ok');
  });
});

describe('NO_STORE and testStore', () => {
  it('NO_STORE refuses every statement, saying how to get a store', async () => {
    await expect(NO_STORE.selectFrom('_store_migrations').selectAll().execute()).rejects.toThrow(/has no store.*testStore/);
  });

  const notes = migration('001-notes', async (db) => {
    await db.schema.createTable('notes').addColumn('id', 'integer', (c) => c.primaryKey()).addColumn('text', 'text').execute();
  });

  it('migrates an in-memory store that reads and writes like ctx.store', async () => {
    const kept = await testStore([notes]);
    try {
      await sql`insert into notes (id, text) values (1, 'hi')`.execute(kept.store);
      expect((await sql<{ id: number; text: string }>`select id, text from notes`.execute(kept.store)).rows).toEqual([{ id: 1, text: 'hi' }]);
      expect(await kept.store.selectFrom('_store_migrations').selectAll().execute()).toHaveLength(1);
    } finally {
      await kept.close();
    }
  });

  it('keeps a real file in dir when asked', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sdk-teststore-'));
    try {
      const kept = await testStore([notes], { dir });
      await kept.close();
      expect((await stat(join(dir, 'store', 'store.db'))).isFile()).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('closes the store and throws when a migration fails', async () => {
    const broken = migration('001-broken', async () => { await Promise.reject(new Error('bad migration')); });
    await expect(testStore([broken])).rejects.toThrow(/bad migration/);
  });
});

describe('the in-memory link a FakeHub opens', () => {
  it('reports its states, and a listener it no longer wants stops hearing them', async () => {
    const socket = new FakeHub().transport().open('ws://hub.test/link');
    const states: string[] = [];
    const off = socket.onState((state) => { states.push(state); });
    expect(socket.state).toBe('closed');
    socket.connect();
    expect(states).toEqual(['connecting']);
    await expect.poll(() => socket.state).toBe('open');
    expect(states).toEqual(['connecting', 'open']);
    off();
    socket.close();
    expect(socket.state).toBe('closed');
    expect(states).toEqual(['connecting', 'open']);
    socket.connect();
    expect(socket.state).toBe('closed');
  });

  it('settles a call still open when the link drops with DISCONNECTED', async () => {
    const socket = new FakeHub().transport().open('ws://hub.test/link');
    socket.connect();
    await expect.poll(() => socket.state).toBe('open');
    // a frame that isn't an object is passed on but opens no call
    socket.send('null');
    socket.send(JSON.stringify({ id: 'c1', type: 'never-answered', data: {} }));
    const frames: unknown[] = [];
    socket.onMessage((frame) => { frames.push(JSON.parse(frame)); });
    socket.close();
    expect(frames).toContainEqual({ id: 'c1', $status: 0, $code: 'DISCONNECTED', $error: 'The link dropped.' });
  });

  it('drops a call silently when nothing listens for frames yet', async () => {
    const socket = new FakeHub().transport().open('ws://hub.test/link');
    socket.connect();
    await expect.poll(() => socket.state).toBe('open');
    socket.send(JSON.stringify({ id: 'c2', type: 'x', data: {} }));
    expect(() => { socket.close(); }).not.toThrow();
  });
});

describe('the fake hub\'s scripted defaults', () => {
  const ref = (hub: FakeHub): ContentRef => hub.put(new Uint8Array([1, 2, 3, 4]), 'audio/wav');
  const RUN = RunId.parse('run_a');

  it('answers every non-chat modality with a small cost and a fresh call id', async () => {
    const hub = new FakeHub();
    const embed = await hub.onModel({ modality: 'embed', texts: ['ab', 'abcd'] });
    expect(embed).toMatchObject({ modality: 'embed', vectors: [[2, 1], [4, 1]], cost: 0.001, model: 'test/embed' });
    const image = await hub.onModel({ modality: 'image', prompt: 'a fox', count: 2 });
    expect(image).toMatchObject({ modality: 'image', mask: 'none', model: 'test/image' });
    expect(image.modality === 'image' ? image.images.map((i) => i.mime) : []).toEqual(['image/png', 'image/png']);
    hub.imageMask = 'described';
    expect(await hub.onModel({ modality: 'image', prompt: 'edit', mask: ref(hub) })).toMatchObject({ mask: 'described' });
    expect(await hub.onModel({ modality: 'transcribe', audio: ref(hub) })).toMatchObject({ modality: 'transcribe', text: 'heard 4 bytes' });
    const speech = await hub.onModel({ modality: 'speech', text: 'hello' });
    expect(speech.modality === 'speech' ? speech.audio.mime : '').toBe('audio/mp3');
    expect(speech.modality === 'speech' ? new TextDecoder().decode(hub.content.get(speech.audio.hash)) : '').toBe('hello');
    const wav = await hub.onModel({ modality: 'speech', text: 'x', format: 'wav' });
    expect(wav.modality === 'speech' ? wav.audio.mime : '').toBe('audio/wav');
    const decide = await hub.onModel({
      modality: 'decide', input: 'Is it raining?',
      questions: { rain: { type: 'predicate', instructions: 'raining?' }, which: { type: 'choice', instructions: 'which', choices: { a: 'A' } } },
    });
    expect(decide).toMatchObject({ modality: 'decide', answers: { rain: { type: 'predicate', probability: 0.5 }, which: { type: 'refusal' } } });
    expect(embed.call).not.toBe(image.call);
  });

  it('streams an image call\'s drafts, stored, then its answer', async () => {
    const hub = new FakeHub();
    const events: ImageForwardEvent[] = [];
    for await (const event of hub.onModelImage({ modality: 'image', prompt: 'a fox', drafts: 2 })) { events.push(event); }
    expect(events.map((e) => e.type)).toEqual(['draft', 'draft', 'done']);
    expect(events.slice(0, 2).map((e) => (e.type === 'draft' ? e.index : -1))).toEqual([0, 1]);
    for (const event of events) { if (event.type === 'draft') { expect(hub.content.has(event.image.hash)).toBe(true); } }
    const none: ImageForwardEvent[] = [];
    for await (const event of hub.onModelImage({ modality: 'image', prompt: 'no drafts' })) { none.push(event); }
    expect(none.map((e) => e.type)).toEqual(['done']);
  });

  it('estimates images at $0.04 each, and answers the rest as no hub would mind', async () => {
    const hub = new FakeHub();
    const three = await hub.onEstimate({ modality: 'image', prompt: 'x', count: 3 });
    expect(three.cost).toBeCloseTo(0.12);
    expect(three).toMatchObject({ model: 'test/image', provider: 'test', mask: 'none' });
    expect(await hub.onEstimate({ modality: 'image', prompt: 'x', mask: ref(hub) })).toMatchObject({ cost: 0.04, mask: 'real' });
    expect(await hub.onDecide({ run: RUN, question: 'q', candidates: [], max: 1 })).toEqual({ by: 'off' });
    expect(await hub.onModels()).toEqual([]);
    expect(await hub.onFleet()).toEqual([]);
    expect(await hub.onControl({ run: RUN, action: 'cancel' })).toEqual({ accepted: true });
    const handle: HubBody<'handle'> = { run: RUN, handler: 'confirm', args: {} };
    expect(await hub.onHandle(handle)).toEqual({ ok: false, error: { class: 'caller', message: 'no one answers handlers here' } });
    expect(await hub.onTypes([QualifiedName.parse('other/T')])).toEqual({ types: [], missing: ['other/T'] });
    expect(await hub.onFnShape(QualifiedName.parse('other/f'))).toEqual({});
    const read: HubBody<'resource'> = { uri: 'fs://repo/a.txt', want: ['text'] };
    await expect(hub.onResource(read)).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
    expect(hub.usable(RUN, 'anything')).toBe(true);
    const progress: HubBody<'storeMoveProgress'> = { move: StoreMoveId.parse('move_abcdefgh'), progress: { tables: { done: 0, total: 1 }, rows: 0, bytes: { done: 0, total: 1 } } };
    // the default hears a move's progress and does nothing more (the endpoint keeps it in storeMoves)
    await expect(Promise.resolve(hub.onStoreMoveProgress(progress))).resolves.toBeUndefined();
  });

  it('refuses every store endpoint until a test sets hub.stores', async () => {
    const hub = new FakeHub();
    for (const call of [hub.stores.open(), hub.stores.begin(), hub.stores.snapshot()]) {
      await expect(call).rejects.toMatchObject({ status: 409, code: 'STORE_NOT_ON_HUB' });
    }
  });
});

let running: RunningSystem<'kit'> | undefined;
afterEach(async () => {
  await running?.stop();
  running = undefined;
});

async function start(hub: FakeHub): Promise<void> {
  running = await serve(kit, {
    fns: {
      media: {
        async run(_args, ctx) {
          const vectors = await ctx.llm.embed(['abc']);
          const drafts: number[] = [];
          const image = await ctx.llm.image({ prompt: 'a fox', drafts: 2 }, { onDraft: (_image, index) => { drafts.push(index); } });
          const estimate = await ctx.llm.estimateImage({ prompt: 'a fox', count: 2 });
          const speech = await ctx.llm.speak({ text: 'hi there' });
          const heard = await ctx.llm.transcribe({ audio: speech.audio });
          return ctx.done({ vectors, drafts, images: image.images.length, estimate: estimate.cost, heard: heard.text });
        },
      },
      asks: {
        async run(_args, ctx) {
          const decided = await ctx.decide('Which one?', [{ id: 'a', text: 'Apple', score: 0.9 }]);
          const fleet = await ctx.fleet();
          const found = await ctx.searchFns({ text: 'nothing kept' });
          const examples = await ctx.fnExamples({ fn: 'kit/media' });
          return ctx.done({ decided: decided.by, fleet: fleet.length, found: found.items.length, examples: examples.total });
        },
      },
      rewrite: {
        async run(args, ctx) {
          const revision = await ctx.updateResult(kit.fns.share, RunId.parse(args.run), { shared: true });
          const again = await ctx.updateResult(kit.fns.share, RunId.parse(args.run), { shared: false });
          return ctx.done([revision, again]);
        },
      },
      share: {
        async run(_args, ctx) {
          await ctx.shareFn('media', { visibility: 'private', with: [] });
          return ctx.done(await ctx.usableFns(['media', 'asks', 'rewrite']));
        },
      },
    },
  }, { hub: 'ws://hub.test/link', state: 'unused', version: '1' }, hub.host());
  await running.ready();
}

describe('a served system reaching the fake hub through ctx', () => {
  it('makes non-chat model calls, each kept in models and estimates', async () => {
    const hub = new FakeHub();
    await start(hub);
    const outcome = await hub.run('kit/media', {});
    expect(outcome).toEqual({ status: 'done', result: { vectors: [[3, 1]], drafts: [0, 1], images: 1, estimate: 0.08, heard: `heard ${'hi there'.length} bytes` } });
    expect(hub.models.map((m) => m.modality)).toEqual(['embed', 'image', 'speech', 'transcribe']);
    expect(hub.estimates).toMatchObject([{ modality: 'image', prompt: 'a fox', count: 2 }]);
  });

  it('asks the decision model, the fleet and the kept fns', async () => {
    const hub = new FakeHub();
    await start(hub);
    const outcome = await hub.run('kit/asks', {});
    expect(outcome).toEqual({ status: 'done', result: { decided: 'off', fleet: 0, found: 0, examples: 0 } });
    expect(hub.decisions).toMatchObject([{ question: 'Which one?', candidates: [{ id: 'a' }], max: 1 }]);
  });

  it('numbers each replacement of a run\'s result', async () => {
    const hub = new FakeHub();
    await start(hub);
    const earlier = mintId('run');
    expect(await hub.run('kit/rewrite', { run: earlier })).toEqual({ status: 'done', result: [1, 2] });
    expect(hub.resultUpdates).toEqual([{ run: earlier, result: { shared: true } }, { run: earlier, result: { shared: false } }]);
  });

  it('keeps shared fns and answers usableFns by hub.usable', async () => {
    const hub = new FakeHub();
    hub.usable = (_run, name) => name !== 'rewrite';
    await start(hub);
    expect(await hub.run('kit/share', {})).toEqual({ status: 'done', result: ['media', 'asks'] });
    expect(hub.shares).toMatchObject([{ fn: 'media', share: { visibility: 'private', with: [] } }]);
  });

  it('refuses to connect a person to a system that is not per-person', async () => {
    const hub = new FakeHub();
    await start(hub);
    const connection = mintId('connection');
    const owner = ActorId.parse(TEST_USER.id);
    await expect(hub.connectStart({ connection, owner, redirect: 'http://hub.test/back', state: 's' })).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
    await expect(hub.disconnect({ id: connection, owner, credentials: {} })).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
  });
});

describe('a running system\'s own hub calls, outside a run', () => {
  it('searches fns and examples as the system', async () => {
    const hub = new FakeHub();
    await start(hub);
    expect(await running?.searchFns({ text: 'nothing kept' })).toEqual({ items: [] });
    expect(await running?.fnExamples({ fn: 'kit/media' })).toMatchObject({ fn: 'kit/media', items: [], total: 0 });
  });

  it('reports what its supervisor refused, kept in hostRefusals', async () => {
    const hub = new FakeHub();
    await start(hub);
    const refusal = { instance: { system: SystemName.parse('kit'), instance: MAIN_INSTANCE }, rule: 'network' as const, attempt: 'evil.example:443', detail: 'Not on the allowlist.' };
    await running?.reportRefusal(refusal);
    expect(hub.hostRefusals).toEqual([refusal]);
  });

  it('patches runtime types into the manifest the hub keeps, and sends nothing for no change', async () => {
    const hub = new FakeHub();
    await start(hub);
    const patches = hub.patches.length;
    await running?.types([], []);
    expect(hub.patches).toHaveLength(patches);
    await running?.types([{ name: 'Row', description: 'A table row.', def: wireType(g.obj({ id: g.num() })), display: { label: 'Row' }, methods: [] }], []);
    expect(hub.patches).toHaveLength(patches + 1);
    expect(hub.patches.at(-1)?.upsert.types?.map((t) => t.name)).toEqual(['Row']);
  });
});
