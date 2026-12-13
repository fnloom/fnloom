/**
 * The hub's queue tags and queue priority (`queue-tags.ts`, `queues.ts`): every item says what it is and whose it is,
 * keeps its tags when it is put back, chat work leases before a backlog of background work on another hub, and a
 * chat's queued work is cancelled by tag with each run still settled.
 */
import { memoryBackend, type Queue } from '@ayepi/work';
import { QualifiedName, RunId, TurnId, type LlmJob, type Priority, type RunJob } from '@fnloom/core';
import { agent, fn, g } from '@fnloom/sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { memoryLog } from '../testing.ts';
import { LlmRateLimited } from './errors.ts';
import { classifyEnvelope, readTag, runTags, tag } from './queue-tags.ts';
import { ExecutionQueues, type QueueHandlers } from './queues.ts';
import { QueueView } from './queue-view.ts';
import { AGENT, ALICE, executionRig, says, SESSION, testSettings, until, type ExecutionRig } from './testing.ts';
import { AGENT_KIND } from './index.ts';

const read = fn({ description: 'Read a file.', args: g.obj({ path: g.text() }), returns: g.text(), tags: ['read'] });

/** The tags of every item on a queue, in queue order. */
async function tagsOn(queue: Queue): Promise<Array<readonly string[]>> {
  return (await queue.list?.({ limit: 1_000 }) ?? []).map((item) => item.tags);
}

const runJob = (id: string, priority: Priority): RunJob => ({ run: RunId.parse(id), priority });

describe('queue tags', () => {
  it('names a run\'s work by its run, root, chat and person, and whether it may be cancelled', () => {
    const run = { id: RunId.parse('run_a'), root: RunId.parse('run_root'), session: SESSION, actor: ALICE, allowed: { cancel: true, pause: false, background: false } };
    expect(runTags(run)).toEqual(['run:run_a', 'root:run_root', `actor:${ALICE}`, `session:${SESSION}`, 'cancellable']);
    expect(runTags({ ...run, session: undefined, allowed: { ...run.allowed, cancel: false } })).toEqual(['run:run_a', 'root:run_root', `actor:${ALICE}`]);
    expect(readTag('actor:user:1')).toEqual({ kind: 'actor', id: 'user:1' });
    expect(readTag('cancellable')).toEqual({ kind: 'cancellable' });
  });

  it('classifies an item queued before tags from its envelope', () => {
    const envelope = (type: string, input: object, tags?: string[]): string => JSON.stringify({ id: 'w1', type, groupId: 'g', input: JSON.stringify(input), priority: 2, ...(tags === undefined ? {} : { tags }) });
    expect(classifyEnvelope(envelope('run', { run: 'run_1', priority: 'interactive' }))).toEqual(['type:run', 'run:run_1']);
    expect(classifyEnvelope(envelope('llm', { run: 'run_2', session: 'session_s', turn: 'turn_t', iteration: 0 }))).toEqual(['type:llm', 'run:run_2', 'session:session_s']);
    expect(classifyEnvelope(envelope('hub.job', { job: 'content.uploads.sweep', key: 'k' }, ['x']))).toEqual(['type:hub.job', 'x', 'job:content.uploads.sweep']);
    expect(classifyEnvelope('not json')).toEqual([]);
    expect(classifyEnvelope(JSON.stringify({ type: 'run', input: 'not json' }))).toEqual(['type:run']);
  });
});

describe('the run and model-call queue', () => {
  const stops: Array<() => Promise<void>> = [];
  afterEach(async () => { for (const stop of stops.splice(0)) await stop(); });

  /** A hub's queues on a shared backend, not started. */
  const hubOn = (work: ReturnType<typeof memoryBackend>, handlers: QueueHandlers): ExecutionQueues => {
    const queues = new ExecutionQueues({ settings: testSettings(), log: memoryLog().log }, { work }, handlers);
    stops.push(() => queues.stop());
    return queues;
  };

  it('tags every item with its type and the tags it was queued with, and keeps them when a model call is put back', async () => {
    const work = memoryBackend();
    /** The tags of the model call each attempt was leased with. */
    const attempts: Array<readonly string[]> = [];
    const queues = hubOn(work, {
      run: () => Promise.resolve(),
      llm: async () => {
        const leased = (await work.queue.list?.({ leased: true }) ?? []).find((item) => item.tags.includes('type:llm'));
        attempts.push(leased?.tags ?? []);
        if (attempts.length === 1) throw new LlmRateLimited('test', 30);
      },
    });
    const job: LlmJob = { run: RunId.parse('run_agent'), turn: TurnId.parse('trn_t'), iteration: 0, priority: 'interactive', session: SESSION };
    queues.enqueueLlm(job, { tags: ['run:run_agent', `session:${SESSION}`] });
    queues.enqueueRun(runJob('run_x', 'background'), { tags: ['run:run_x'], delay: 60_000 });
    await until(async () => (await tagsOn(work.queue)).length === 2, 'both items queued');
    expect(await tagsOn(work.queue)).toEqual([['type:llm', 'run:run_agent', `session:${SESSION}`], ['type:run', 'run:run_x']]);
    queues.start();
    // rate-limited once: the engine reschedules it, and the item it puts back carries the same tags
    await until(() => attempts.length === 2, 'the model call run again', 10_000);
    const tagged = ['type:llm', 'run:run_agent', `session:${SESSION}`];
    expect(attempts).toEqual([tagged, tagged]);
  });

  it('leases a chat run queued after a backlog of background runs first, on another hub', async () => {
    const work = memoryBackend();
    const ran: string[] = [];
    const handlers: QueueHandlers = { run: (job) => { ran.push(job.run); return Promise.resolve(); }, llm: () => Promise.resolve() };
    // hub a queues the work but takes none (it isn't started); hub b leases it
    const a = hubOn(work, handlers);
    for (let i = 0; i < 20; i += 1) a.enqueueRun(runJob(`run_bg${String(i)}`, 'background'), { tags: [tag.run(`run_bg${String(i)}`)] });
    a.enqueueRun(runJob('run_chat', 'interactive'), { tags: [tag.run('run_chat')] });
    await until(async () => (await work.queue.count?.()) === 21, 'the backlog and the chat run queued');
    const b = hubOn(work, handlers);
    b.start();
    await until(() => ran.length === 21, 'every run');
    expect(ran[0]).toBe('run_chat');
    // the background backlog still runs, oldest first
    expect(ran.slice(1)).toEqual(Array.from({ length: 20 }, (_, i) => `run_bg${String(i)}`));
  });

  it('cancels queued work by tag on any hub, leaving other work alone', async () => {
    const work = memoryBackend();
    const handlers: QueueHandlers = { run: () => Promise.resolve(), llm: () => Promise.resolve() };
    const a = hubOn(work, handlers);
    const b = hubOn(work, handlers);
    a.enqueueRun(runJob('run_1', 'interactive'), { tags: [tag.run('run_1'), tag.session(SESSION), tag.cancellable], delay: 60_000 });
    a.enqueueRun(runJob('run_2', 'interactive'), { tags: [tag.run('run_2'), tag.session(SESSION)], delay: 60_000 });
    a.enqueueRun(runJob('run_3', 'background'), { tags: [tag.run('run_3')], delay: 60_000 });
    await until(async () => (await work.queue.count?.()) === 3, 'three queued');
    // hub b cancels what hub a queued: the chat's cancellable work, then one run's
    expect(await b.cancelQueued({ tags: [tag.session(SESSION), tag.cancellable] }, 'chat deleted')).toBe(1);
    expect(await b.cancelRun(RunId.parse('run_3'), 'cancel')).toBe(true);
    expect(await tagsOn(work.queue)).toEqual([['type:run', 'run:run_2', `session:${SESSION}`]]);
    expect(await b.cancelRun(RunId.parse('run_3'), 'cancel')).toBe(false);
  });

  it('counts model calls per model by their model tags', async () => {
    const work = memoryBackend();
    const queues = hubOn(work, { run: () => Promise.resolve(), llm: () => Promise.resolve() });
    const view = new QueueView(queues);
    const call = (run: string): LlmJob => ({ run: RunId.parse(run), turn: TurnId.parse('trn_t'), iteration: 0, priority: 'interactive' });
    queues.enqueueLlm(call('run_1'), { tags: [tag.run('run_1'), tag.model('qwen3:8b')] });
    queues.enqueueLlm(call('run_2'), { tags: [tag.run('run_2'), tag.model('qwen3:8b')] });
    queues.enqueueLlm(call('run_3'), { tags: [tag.run('run_3'), tag.model('gpt-4o')] });
    queues.enqueueLlm(call('run_4'), { tags: [tag.run('run_4')] });
    await until(async () => (await view.count()) === 4, 'four queued');
    expect(await view.byModel()).toEqual({ 'qwen3:8b': 2, 'gpt-4o': 1 });
  });

  it('counts and lists the queue by type, run and chat, and holds a tag until released', async () => {
    const work = memoryBackend();
    const ran: string[] = [];
    const queues = hubOn(work, { run: (job) => { ran.push(job.run); return Promise.resolve(); }, llm: () => Promise.resolve() });
    const view = new QueueView(queues);
    queues.enqueueRun(runJob('run_1', 'interactive'), { tags: [tag.run('run_1'), tag.session(SESSION)] });
    queues.enqueueRun(runJob('run_2', 'background'), { tags: [tag.run('run_2')] });
    queues.enqueueLlm({ run: RunId.parse('run_1'), turn: TurnId.parse('trn_t'), iteration: 0, priority: 'interactive' }, { tags: [tag.run('run_1')] });
    await until(async () => (await view.count()) === 3, 'three queued');
    expect(await view.summary()).toEqual({ supported: true, total: 3, leased: 0, waiting: 3, byType: { run: 2, llm: 1 }, holds: [] });
    expect(await view.byRun()).toEqual({ run_1: 2, run_2: 1 });
    expect(await view.bySession()).toEqual({ [SESSION]: 1 });
    expect(await view.count({ run: RunId.parse('run_1'), type: 'run' })).toBe(1);
    expect((await view.list({ session: SESSION })).map((item) => ({ type: item.type, run: item.run, session: item.session, priority: item.priority }))).toEqual([
      { type: 'run', run: 'run_1', session: SESSION, priority: 2 },
    ]);
    // a held tag stays queued until released
    await view.hold('type:run', { why: 'test' });
    queues.start();
    await until(async () => (await view.count({ type: 'llm' })) === 0, 'the model call');
    expect(ran).toEqual([]);
    expect((await view.holds()).map((held) => held.tag)).toEqual(['type:run']);
    await view.release('type:run');
    await until(() => ran.length === 2, 'the runs, once released');
    expect(ran).toEqual(['run_1', 'run_2']);
  });
});

describe('a chat\'s queued runs', () => {
  let rig: ExecutionRig | undefined;
  afterEach(async () => { await rig?.module.stop(); rig = undefined; });

  it("tag an agent's model call with the model it goes to, counted per model on the hub's services", async () => {
    const r = await executionRig();
    rig = r;
    r.catalog.add('tools', 'helper', agent({ description: 'Helps.', args: g.obj({}), returns: g.text(), instructions: 'Be helpful.' }));
    await r.module.start();
    await r.session();
    const turn = await r.turn({ session: SESSION });
    // while the model answers, its call is on the queue (leased): what the queue says of it then
    const seen: { depth?: Record<string, number>; running?: Record<string, number>; tags?: readonly string[] | undefined } = {};
    r.provider.script(async () => {
      seen.depth = await r.module.pools.queueDepth();
      seen.running = await r.module.pools.inFlight();
      seen.tags = (await tagsOn(r.work.queue)).find((tags) => tags.includes('type:llm'));
      return says('Done.');
    });
    const { run } = await r.module.agents.start({
      kind: AGENT_KIND, fn: QualifiedName.parse('tools/helper'), args: {}, turn: turn.id, session: SESSION, key: 'answer', actor: ALICE, caller: AGENT, priority: 'interactive', background: false, handlers: [],
    });
    expect(await r.module.runs.wait(run)).toMatchObject({ status: 'done' });
    expect(seen.depth).toEqual({ 'test-model': 1 });
    expect(seen.running).toEqual({ 'test-model': 1 });
    expect(seen.tags).toContain('model:test-model');
    expect(seen.tags).toContain(`run:${run}`);
    await until(async () => Object.keys(await r.module.pools.queueDepth()).length === 0, 'the answered call off the queue');
    expect(r.module.pools.list()).toEqual([]);
  });

  it('carry its tags, and deleting the chat cancels them on the queue while each run still settles cancelled', async () => {
    const r = await executionRig();
    rig = r;
    r.catalog.add('fs', 'read', read);
    await r.module.start();
    r.connect('fs');
    await r.session();
    const turn = await r.turn({ session: SESSION });
    // the hub holds (as during a handover), so the runs stay queued
    r.module.intake.hold();
    const started = await Promise.all([1, 2].map((n) => r.module.runs.start({
      fn: QualifiedName.parse('fs/read'), args: { path: `x${String(n)}` }, turn: turn.id, session: SESSION, key: `k${String(n)}`, actor: ALICE, caller: ALICE, priority: 'interactive', background: false, handlers: [],
    })));
    await until(async () => (await r.work.queue.count?.()) === 2, 'both runs queued');
    const runs = await Promise.all(started.map(async ({ run }) => r.module.runs.get(run)));
    for (const [i, run] of runs.entries()) {
      expect(run?.status).toBe('queued');
      expect((await tagsOn(r.work.queue))[i]).toEqual(['type:run', `run:${run?.id ?? ''}`, `root:${run?.root ?? ''}`, `actor:${ALICE}`, `session:${SESSION}`, 'cancellable']);
    }
    expect(await r.module.queueView.bySession()).toEqual({ [SESSION]: 2 });
    // what deleting the chat does: its queued work off the queue, then each run cancelled
    expect(await r.module.runs.cancelSessionWork(SESSION)).toBe(2);
    expect(await r.work.queue.count?.()).toBe(0);
    for (const { run } of started) expect(await r.module.runs.cancel(run, ALICE)).toEqual({ accepted: true });
    for (const { settled } of started) expect(await settled).toEqual({ status: 'cancelled' });
  });
});

describe('context work tags', () => {
  it('names a context group, source and kind of work, each read back as its kind and id', () => {
    expect([tag.group('g1'), tag.source('src_1'), tag.op('summarize')]).toEqual(['group:g1', 'source:src_1', 'op:summarize']);
    expect(readTag(tag.source('src_1'))).toEqual({ kind: 'source', id: 'src_1' });
    expect(readTag(tag.op('summarize'))).toEqual({ kind: 'op', id: 'summarize' });
    expect(readTag(tag.cancellable)).toEqual({ kind: 'cancellable' });
  });
});
