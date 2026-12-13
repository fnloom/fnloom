import { draftResourceName, draftRunOf, ResourceUri, type RunId } from '@fnloom/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DraftSweeper } from './drafts.ts';
import { ALICE, HUB_ACTOR, bytes, resourcesRig } from './testing.ts';

const who = { actor: ALICE };
const HOUR = 60 * 60_000;

describe('draft names', () => {
  it('names a run\'s drafts and reads the run back, never from uploads or finished pictures', () => {
    expect(draftResourceName('run_abc', 0)).toBe('draft-run_abc-1.png');
    expect(draftRunOf('hub://resources/images/img_1/draft-run_abc-2.png')).toBe('run_abc');
    expect(draftRunOf('hub://resources/images/img_1/draft-run_abc-1-0a1b2c3d.png')).toBe('run_abc');
    expect(draftRunOf('hub://resources/images/img_1/1-0a1b2c3d4e5f.png')).toBeUndefined();
    expect(draftRunOf('hub://resources/uploads/2026-11-07/draft-run_abc-1.png')).toBeUndefined();
    expect(draftRunOf('file://main/images/draft-run_abc-1.png')).toBeUndefined();
  });
});

describe('draft cleanup', () => {
  async function rig(ended: (run: RunId) => boolean = () => true, hours = 24) {
    const r = await resourcesRig();
    const sweeper = new DraftSweeper({
      store: r.store, library: () => r.library, log: r.log, clock: r.clock, hubActor: HUB_ACTOR, hours, runEnded: (run) => Promise.resolve(ended(run)),
    });
    const keep = async (name: string, path: string, text = name) => r.library.import({ content: await r.content.put(bytes(text), 'image/png'), name, path }, who);
    const exists = async (uri: string) => (await r.store.table('resources').get(ResourceUri.parse(uri))) !== undefined;
    return { r, sweeper, keep, exists };
  }

  it('removes drafts a day old once their run has ended, and keeps finished pictures and uploads', async () => {
    const { r, sweeper, keep, exists } = await rig();
    const draft = await keep(draftResourceName('run_done', 0), 'images/img_1');
    const final = await keep('1-0a1b2c3d4e5f.png', 'images/img_1');
    const upload = await keep(draftResourceName('run_done', 1), 'uploads/2026-11-07');
    r.time.now += 23 * HOUR;
    expect(await sweeper.sweep()).toBe(0);
    expect(await exists(draft.uri)).toBe(true);
    r.time.now += 2 * HOUR;
    expect(await sweeper.sweep()).toBe(1);
    expect(await exists(draft.uri)).toBe(false);
    expect(await exists(final.uri)).toBe(true);
    expect(await exists(upload.uri)).toBe(true);
  });

  it('keeps the drafts of a run that still works', async () => {
    const { r, sweeper, keep, exists } = await rig((run) => run !== 'run_busy');
    const busy = await keep(draftResourceName('run_busy', 0), 'images/img_1', 'a');
    const done = await keep(draftResourceName('run_done', 0), 'images/img_2', 'b');
    r.time.now += 48 * HOUR;
    expect(await sweeper.sweep()).toBe(1);
    expect(await exists(busy.uri)).toBe(true);
    expect(await exists(done.uri)).toBe(false);
  });

  it('keeps a draft that context still points at', async () => {
    const { r, sweeper, keep, exists } = await rig();
    const draft = await keep(draftResourceName('run_done', 0), 'images/img_1');
    await r.context.fromResource({ uri: draft.uri, copy: 'live' }, who);
    r.time.now += 48 * HOUR;
    expect(await sweeper.sweep()).toBe(0);
    expect(await exists(draft.uri)).toBe(true);
  });

  it('keeps every draft when the setting is 0', async () => {
    const { r, sweeper, keep, exists } = await rig(() => true, 0);
    const draft = await keep(draftResourceName('run_done', 0), 'images/img_1');
    r.time.now += 1_000 * HOUR;
    expect(await sweeper.sweep()).toBe(0);
    expect(await exists(draft.uri)).toBe(true);
  });

  it('reads the runs table when told nothing else: a run no longer known has ended', async () => {
    const r = await resourcesRig();
    const sweeper = new DraftSweeper({ store: r.store, library: () => r.library, log: r.log, clock: r.clock, hubActor: HUB_ACTOR, hours: 1 });
    const draft = await r.library.import({ content: await r.content.put(bytes('d'), 'image/png'), name: draftResourceName('run_gone', 0), path: 'images/img_1' }, who);
    r.time.now += 2 * HOUR;
    expect(await sweeper.sweep()).toBe(1);
    expect(await r.store.table('resources').get(draft.uri)).toBeUndefined();
  });
});

describe('draft cleanup in the background', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('looks a few minutes after the hub starts and every hour after, logging a draft it could not remove, until stopped', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] });
    const r = await resourcesRig();
    const removals: string[] = [];
    const sweeper = new DraftSweeper({
      store: r.store, log: r.log, clock: r.clock, hubActor: HUB_ACTOR, hours: 1, runEnded: () => Promise.resolve(true),
      library: () => ({ remove: (uri) => { removals.push(uri); return Promise.reject(new Error('the store is busy')); } }),
    });
    const draft = await r.library.import({ content: await r.content.put(bytes('d'), 'image/png'), name: draftResourceName('run_done', 0), path: 'images/img_1' }, who);
    r.time.now += 2 * HOUR;
    const stop = sweeper.start();
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(removals).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(removals).toEqual([draft.uri]);
    expect(r.records.filter((record) => record.msg === 'resources.drafts.unremoved')).toEqual([expect.objectContaining({ uri: draft.uri, problem: 'the store is busy' })]);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(removals).toEqual([draft.uri, draft.uri]);
    stop();
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(removals).toHaveLength(2);
  });

  it('logs a look that fails, and does nothing when drafts are kept', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] });
    const r = await resourcesRig();
    const failing = new DraftSweeper({ store: r.store, library: () => r.library, log: r.log, clock: r.clock, hubActor: HUB_ACTOR, hours: 1, runEnded: () => Promise.reject(new Error('runs unreadable')) });
    await r.library.import({ content: await r.content.put(bytes('d'), 'image/png'), name: draftResourceName('run_done', 0), path: 'images/img_1' }, who);
    r.time.now += 2 * HOUR;
    const stop = failing.start();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(r.records.filter((record) => record.msg === 'resources.drafts.failed')).toEqual([expect.objectContaining({ problem: 'runs unreadable' })]);
    stop();
    const kept = new DraftSweeper({ store: r.store, library: () => r.library, log: r.log, clock: r.clock, hubActor: HUB_ACTOR, hours: 0 });
    kept.start()();
  });
});
