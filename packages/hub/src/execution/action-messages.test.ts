import {
  ACTION_LIVE_PURPOSE, ACTION_MESSAGES_DEFAULTS, ACTION_TEMPLATES_PURPOSE, ActorId, InstanceName, KindRecord, mintId, type FnRecord, noFnStats, QualifiedName, Run, SystemName,
  type Json, type RunId, type RunUpdate, type StatusTemplates,
} from '@fnloom/core';
import { fn, fnDecl, g } from '@fnloom/sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { memoryLog, RecordingBus, testStore } from '../testing.ts';
import type { HubStore } from '../store/index.ts';
import { ActionMessages, actionBrief, actionHash, actionInfo, LIVE_RESULT_PROMPT, LIVE_RUNNING_PROMPT, runPhase, TEMPLATE_RETRY_MS, TEMPLATES_PROMPT } from './action-messages.ts';
import { RunWording } from './wording.ts';
import { until } from './testing.ts';

const ALICE = ActorId.parse('act_alice');
const KIND = QualifiedName.parse('mcp/tool');
const FN = QualifiedName.parse('mcp/tracker_create_item');
const GENERIC: StatusTemplates = {
  active: { one: 'Calling {fn}…', many: 'Calling {fn}…' },
  retry: { one: 'Calling {fn}… (again)', many: 'Calling {fn}… (again)' },
  done: { one: 'Called {fn}', many: 'Called {fn}' },
  failed: { one: '{fn} failed', many: '{fn} failed' },
};

const INPUT = { type: 'object', properties: { title: { type: 'string' }, apiKey: { type: 'string' }, body: { type: 'string' } }, required: ['title'] };

function toolFn(schema: Json = INPUT, description = 'Create an item in the tracker.', server: Json = { label: 'Tracker', name: 'tracker-mcp', version: '1.2.0', instructions: 'Items live in projects.' }): FnRecord {
  return {
    // the hub versions a fn by its declaration's hash: a changed schema or description is a new version
    name: FN, system: SystemName.parse('mcp'), version: `v-${JSON.stringify(schema)}-${description}-${JSON.stringify(server)}`, origin: 'runtime', available: true, paused: false, disabled: false, stats: noFnStats(), updatedAt: 0,
    decl: {
      ...fnDecl('tracker_create_item', fn({ description: `Tracker: ${description}`, args: g.obj({}), returns: g.text() })),
      kind: KIND,
      payload: { tool: 'create_item', description, inputSchema: schema, server },
      routing: { to: 'instance', instance: InstanceName.parse('tracker') },
    },
  };
}

const outsideKind = KindRecord.parse({ name: KIND, system: 'mcp', decl: { name: 'tool', description: '', applicability: '', payload: { name: 'json' }, approveChanges: false, status: GENERIC, outside: true } });

/** A scripted model: answers by the system prompt, records what it was asked, and can be held back. */
class FakeModel {
  readonly asked: Array<{ system: string; user: string; purpose: string; actor?: ActorId | undefined; signal: AbortSignal }> = [];
  templates: Json | string = {
    active: { one: 'Creating {args.title}…', many: 'Creating {n} items…' },
    retry: { one: 'Creating {args.title} again…', many: 'Retrying {n} items…' },
    done: { one: 'Created {args.title}', many: 'Created {n} items' },
    failed: { one: 'Could not create {args.nope}', many: '{n} items failed' },
  };
  running = 'Creating "Fix login" in Tracker…';
  result = 'Created "Fix login"';
  hold: Promise<void> | undefined;
  failWith: Error | undefined;

  chat = async (input: { request: { messages: ReadonlyArray<{ role: string; content: unknown }> } }, site: { purpose?: string; actor?: ActorId }, signal: AbortSignal) => {
    const text = (content: unknown): string => (typeof content === 'string' ? content : '');
    const system = text(input.request.messages[0]?.content);
    this.asked.push({ system, user: text(input.request.messages[1]?.content), purpose: site.purpose ?? '', actor: site.actor, signal });
    if (this.hold !== undefined) {
      await Promise.race([this.hold, new Promise((_, reject) => { signal.addEventListener('abort', () => { reject(new Error('timed out')); }); })]);
    }
    if (this.failWith !== undefined) throw this.failWith;
    const value = system === TEMPLATES_PROMPT ? (typeof this.templates === 'string' ? this.templates : JSON.stringify(this.templates)) : system === LIVE_RUNNING_PROMPT ? this.running : this.result;
    return { value, call: mintId('modelCall'), cost: 0.0001, model: 'small-model' };
  };
}

interface Rig {
  readonly store: HubStore;
  readonly bus: RecordingBus;
  readonly model: FakeModel;
  readonly actions: ActionMessages;
  readonly wording: RunWording;
  fn: FnRecord;
  noModel: boolean;
  /** Added to the clock, to pass time. */
  later: number;
}

const rigs: HubStore[] = [];
afterEach(async () => { for (const store of rigs.splice(0)) await store.close(); });

async function rig(settings: Partial<typeof ACTION_MESSAGES_DEFAULTS> = {}, live: { readonly delay?: number; readonly concurrency?: number } = {}): Promise<Rig> {
  const store = await testStore();
  rigs.push(store);
  const bus = new RecordingBus();
  const model = new FakeModel();
  const state = { fn: toolFn(), noModel: false, later: 0 };
  const catalog = { fn: (name: QualifiedName) => Promise.resolve(name === state.fn.name ? state.fn : undefined), kind: () => Promise.resolve(outsideKind) };
  const actions = new ActionMessages({
    store, clock: () => Date.now() + state.later, log: memoryLog().log, catalog, liveDelayMs: live.delay ?? 0, liveConcurrency: live.concurrency,
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the fake answers the one method used
    llm: () => ({ chat: model.chat }) as never,
    model: () => Promise.resolve(state.noModel ? undefined : { model: 'small-model', provider: 'openrouter' }),
  });
  await actions.setSettings({ ...ACTION_MESSAGES_DEFAULTS, ...settings }, ALICE);
  const wording = new RunWording(catalog, { store, bus });
  wording.use(actions);
  return Object.assign(state, { store, bus, model, actions, wording });
}

function runOf(r: Rig, patch: Partial<Run> = {}): Run {
  const id = mintId('run');
  return Run.parse({
    id, fn: r.fn.name, fnVersion: 'v1', kind: KIND, system: SystemName.parse('mcp'), root: id, turn: mintId('turn', () => 't1'), key: 'k', actor: ALICE, caller: ALICE,
    args: { title: 'Fix login', apiKey: 'sk-secret-value', body: 'x'.repeat(5000) }, status: 'running', allowed: { cancel: true, pause: false, background: false },
    cost: 0, totalCost: 0, priority: 'interactive', background: false, attempt: 1, errors: [], stateChanges: [], createdAt: 0, ...patch,
  });
}

/** Store a run worded for its status, as the run service does, and let action messages follow. */
async function start(r: Rig, run: Run): Promise<Run> {
  const text = await r.wording.text(run, { status: run.status });
  const stored = text === undefined ? run : { ...run, text };
  await r.store.table('runs').insert(stored);
  r.wording.after(stored, text);
  return stored;
}

/** Move a stored run to a new status, as the run service does. */
async function move(r: Rig, run: Run, patch: Partial<Run> & Pick<Run, 'status'>): Promise<Run> {
  const text = await r.wording.text(run, patch);
  const updated = await r.store.table('runs').update(run.id, text === undefined ? patch : { ...patch, text });
  r.wording.after(updated, text);
  return updated;
}

const textUpdates = (r: Rig, run: RunId): RunUpdate[] => r.bus.of('run.update').filter((event) => event.run === run && event.update.type === 'text').map((event) => event.update);
const textOf = async (r: Rig, run: RunId): Promise<string | undefined> => (await r.store.table('runs').get(run))?.text?.one;

describe('action info', () => {
  it('reads the payload, and hashes only what the templates depend on', () => {
    const info = actionInfo(toolFn(), undefined);
    expect(info).toMatchObject({ action: 'create_item', description: 'Create an item in the tracker.', instance: 'tracker', server: { label: 'Tracker', name: 'tracker-mcp', version: '1.2.0' } });
    expect(actionHash(info)).toBe(actionHash(actionInfo(toolFn(), undefined)));
    expect(actionHash(actionInfo(toolFn({ ...INPUT, properties: { ...INPUT.properties, due: { type: 'string' } } }), undefined))).not.toBe(actionHash(info));
    expect(actionHash(actionInfo(toolFn(INPUT, 'Make an item.'), undefined))).not.toBe(actionHash(info));
    // the server is part of what the model reads, so part of the version too
    for (const server of [{ label: 'Tracker', name: 'tracker-mcp', version: '2.0.0', instructions: 'Items live in projects.' }, { label: 'Other', name: 'tracker-mcp', version: '1.2.0', instructions: 'Items live in projects.' },
      { label: 'Tracker', name: 'other-mcp', version: '1.2.0', instructions: 'Items live in projects.' }, { label: 'Tracker', name: 'tracker-mcp', version: '1.2.0', instructions: 'Items live in boards.' }]) {
      expect(actionHash(actionInfo(toolFn(INPUT, 'Create an item in the tracker.', server), undefined)), JSON.stringify(server)).not.toBe(actionHash(info));
    }
    const brief = actionBrief(info);
    expect(brief).toContain('tracker-mcp 1.2.0');
    expect(brief).toContain('Items live in projects.');
    expect(brief).toContain('args.title, args.apiKey, args.body');
  });

  it('explains the job fully in every prompt', () => {
    for (const phase of ['active.one', 'active.many', 'retry.one', 'done.one', 'failed.many', '{args.FIELD}', '{n}', '{fn}', '{output.FIELD}', 'secret']) expect(TEMPLATES_PROMPT).toContain(phase);
    expect(LIVE_RUNNING_PROMPT).toContain('[redacted]');
    expect(LIVE_RESULT_PROMPT).toContain('shortened');
  });
});

describe('template mode', () => {
  it('shows the generic words first, writes the templates once in the background, then words the run with them', async () => {
    const r = await rig({ templates: true });
    const run = await start(r, runOf(r));
    expect(run.text?.one).toBe('Calling tracker create item…');
    await until(async () => (await textOf(r, run.id)) === 'Creating Fix login…', 'the templates');
    expect(textUpdates(r, run.id)).toEqual([{ type: 'text', text: { phase: 'active', one: 'Creating Fix login…', many: 'Creating {n} items…', written: true } }]);
    const written = await r.actions.current(r.fn);
    expect(written?.model).toBe('small-model');
    // the template naming a field the action does not have is dropped, and the generic words stand in for it
    expect(written?.dropped).toEqual([expect.objectContaining({ phase: 'failed', form: 'one', template: 'Could not create {args.nope}' })]);
    expect(r.model.asked).toHaveLength(1);
    expect(r.model.asked[0]).toMatchObject({ purpose: ACTION_TEMPLATES_PURPOSE, actor: ALICE });

    // later calls use them at once, without asking again
    const next = await start(r, runOf(r, { args: { title: 'Ship it' } }));
    expect(next.text?.one).toBe('Creating Ship it…');
    const failed = await move(r, next, { status: 'failed', outcome: { status: 'failed', error: { code: 'x', message: 'nope', class: 'caller' } } });
    expect(failed.text?.one).toBe('Tracker create item failed');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(r.model.asked).toHaveLength(1);
  });

  it('asks once for a burst of first calls', async () => {
    const r = await rig({ templates: true });
    let release: () => void = () => undefined;
    r.model.hold = new Promise((resolve) => { release = resolve; });
    const runs = await Promise.all([start(r, runOf(r)), start(r, runOf(r)), start(r, runOf(r))]);
    await until(() => r.model.asked.length === 1, 'the first ask');
    release();
    for (const run of runs) await until(async () => (await textOf(r, run.id)) === 'Creating Fix login…', 'each run worded');
    expect(r.model.asked).toHaveLength(1);
  });

  it('writes them again when the action changes, keeping one version', async () => {
    const r = await rig({ templates: true });
    await start(r, runOf(r));
    await until(() => r.model.asked.length === 1);
    await until(async () => (await r.actions.current(r.fn)) !== undefined);
    r.fn = toolFn({ ...INPUT, properties: { ...INPUT.properties, due: { type: 'string' } } });
    expect(await r.actions.current(r.fn)).toBeUndefined();
    const run = await start(r, runOf(r));
    expect(run.text?.one).toBe('Calling tracker create item…');
    await until(() => r.model.asked.length === 2, 'a second write');
    await until(async () => (await r.actions.current(r.fn)) !== undefined);
    expect((await r.store.table('actionTemplates').find({ where: { fn: FN }, limit: 10 })).items).toHaveLength(1);
  });

  it('keeps the generic words when the model answers badly or fails, and tries again later', async () => {
    const r = await rig({ templates: true });
    r.model.templates = 'not json';
    const run = await start(r, runOf(r));
    await until(async () => (await r.actions.current(r.fn))?.problem !== undefined, 'the failed write');
    expect(await textOf(r, run.id)).toBe('Calling tracker create item…');
    expect(textUpdates(r, run.id)).toEqual([]);
    // within the retry wait nothing is asked again
    await start(r, runOf(r));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(r.model.asked).toHaveLength(1);
  });

  it('does nothing while template mode is off, or without a model', async () => {
    const off = await rig();
    await start(off, runOf(off));
    const none = await rig({ templates: true });
    none.noModel = true;
    await start(none, runOf(none));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(off.model.asked).toEqual([]);
    expect(await none.actions.current(none.fn)).toBeUndefined();
  });

  it('lets an admin edit (checked), reset and rewrite them', async () => {
    const r = await rig({ templates: true });
    const refused = await r.actions.edit(r.fn, { active: { one: 'Making {args.missing}…' }, retry: {}, done: {}, failed: {} }, ALICE);
    const why: unknown = expect.stringContaining('missing');
    expect(refused.problems).toEqual([expect.objectContaining({ phase: 'active', form: 'one', problem: why })]);
    expect(await r.actions.current(r.fn)).toBeUndefined();
    await r.actions.edit(r.fn, { active: { one: 'Filing {args.title}…' }, retry: {}, done: {}, failed: {} }, ALICE);
    expect((await start(r, runOf(r))).text?.one).toBe('Filing Fix login…');
    await r.actions.write(r.fn, ALICE, true);
    expect((await r.actions.current(r.fn))?.edited).toBeUndefined();
    await r.actions.edit(r.fn, { active: { one: 'Filing {args.title}…' }, retry: {}, done: {}, failed: {} }, ALICE);
    await r.actions.reset(r.fn);
    expect((await start(r, runOf(r))).text?.one).toBe('Creating Fix login…');
    const view = await r.actions.view(r.fn);
    expect(view.fields).toEqual(['title', 'apiKey', 'body']);
  });
});

describe('admin edits', () => {
  const EDIT = { active: { one: 'Filing {args.title}…' }, retry: {}, done: {}, failed: {} };

  it('win even when the model could not write the templates', async () => {
    const r = await rig({ templates: true });
    r.model.templates = 'not json';
    await start(r, runOf(r));
    await until(async () => (await r.actions.current(r.fn))?.problem !== undefined, 'the failed write');
    await r.actions.edit(r.fn, EDIT, ALICE);
    const run = await start(r, runOf(r));
    expect(run.text).toMatchObject({ one: 'Filing Fix login…', written: true });
  });

  it('are kept when a failed write is tried again, and the edited action is not retried', async () => {
    const r = await rig({ templates: true });
    r.model.templates = 'not json';
    await r.actions.write(r.fn, ALICE);
    await r.actions.edit(r.fn, EDIT, ALICE);
    // an hour on, the next call does not ask again: the edits are in use
    r.later = TEMPLATE_RETRY_MS + 1;
    const asked = r.model.asked.length;
    await start(r, runOf(r));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(r.model.asked).toHaveLength(asked);
    // a retry of the write (as a reset action's next call would make) keeps the edits
    r.model.templates = new FakeModel().templates;
    const again = await r.actions.write(r.fn, ALICE);
    expect(again?.problem).toBeUndefined();
    expect(again?.edited).toEqual(EDIT);
    expect(again?.editedBy).toBe(ALICE);
    expect((await start(r, runOf(r))).text?.one).toBe('Filing Fix login…');
    // only an explicit "Write again" replaces them
    const forced = await r.actions.write(r.fn, ALICE, true);
    expect(forced?.edited).toBeUndefined();
    expect((await start(r, runOf(r))).text?.one).toBe('Creating Fix login…');
  });
});

describe('wording', () => {
  it('marks words as written only when the action\'s own template filled the line', async () => {
    const r = await rig({ templates: true });
    await r.actions.edit(r.fn, { active: { one: 'Filing {args.title}…' }, retry: {}, done: {}, failed: {} }, ALICE);
    const run = await start(r, runOf(r));
    expect(run.text).toMatchObject({ one: 'Filing Fix login…', written: true });
    // no done form: the generic words, not a model's
    const done = await move(r, run, { status: 'done', outcome: { status: 'done', result: 'ok' } });
    expect(done.text?.one).toBe('Called tracker create item');
    expect(done.text?.written).toBeUndefined();
    // a form whose field the call didn't give falls back to the generic words too
    const bare = await start(r, runOf(r, { args: {} }));
    expect(bare.text?.one).toBe('Calling tracker create item…');
    expect(bare.text?.written).toBeUndefined();
  });
});

describe('live mode', () => {
  it('never holds the call: the generic words first, then the live running words, then the result words', async () => {
    const r = await rig({ live: true });
    const run = await start(r, runOf(r));
    expect(run.text?.one).toBe('Calling tracker create item…');
    await until(async () => (await textOf(r, run.id)) === 'Creating "Fix login" in Tracker…', 'the live running words');
    const asked = r.model.asked[0];
    expect(asked?.purpose).toBe(ACTION_LIVE_PURPOSE);
    expect(asked?.actor).toBe(ALICE);
    // secrets out, long values cut
    expect(asked?.user).toContain('[redacted]');
    expect(asked?.user).not.toContain('sk-secret-value');
    expect(asked?.user).toContain('(cut)');

    // the live words stay through the phase's next step, without asking again
    const stored = await r.store.table('runs').get(run.id);
    if (stored === undefined) throw new Error('no run');
    const waiting = await move(r, stored, { status: 'waiting' });
    expect(waiting.text?.one).toBe('Creating "Fix login" in Tracker…');

    const done = await move(r, waiting, { status: 'done', outcome: { status: 'done', result: { text: `${'progress line\n'.repeat(500)}Created item 42` } } });
    expect(done.text?.one).toBe('Called tracker create item');
    // the generic words aren't a model's: the card keeps the input on its line until the live words come
    expect(done.text?.written).toBeUndefined();
    await until(async () => (await textOf(r, run.id)) === 'Created "Fix login"', 'the live result words');
    expect((await r.store.table('runs').get(run.id))?.text).toMatchObject({ phase: 'done', written: true });
    const result = r.model.asked.find((ask) => ask.system === LIVE_RESULT_PROMPT);
    // plain text keeps its end, within the setting
    expect(result?.user).toContain('Created item 42');
    expect(result?.user).not.toContain('progress line\n'.repeat(200));
    expect(r.model.asked).toHaveLength(2);
  });

  it('gives up after the timeout and keeps the words shown', async () => {
    const r = await rig({ live: true, liveTimeoutMs: 1_000 });
    r.model.hold = new Promise(() => undefined);
    const run = await start(r, runOf(r));
    await until(() => r.model.asked[0]?.signal.aborted === true, 'the timeout', 3_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await textOf(r, run.id)).toBe('Calling tracker create item…');
    expect(textUpdates(r, run.id)).toEqual([]);
  });

  it('drops running words that come after the run moved on', async () => {
    const r = await rig({ live: true });
    let release: () => void = () => undefined;
    r.model.hold = new Promise((resolve) => { release = resolve; });
    const run = await start(r, runOf(r));
    await until(() => r.model.asked.length === 1);
    r.model.hold = undefined;
    const done = await move(r, run, { status: 'done', outcome: { status: 'done', result: 'ok' } });
    await until(async () => (await textOf(r, run.id)) === 'Created "Fix login"', 'the result words');
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await textOf(r, done.id)).toBe('Created "Fix login"');
  });

  it('takes secrets out of results and errors before the model reads them', async () => {
    const r = await rig({ live: true });
    const run = await start(r, runOf(r, { status: 'done', outcome: { status: 'done', result: { text: JSON.stringify({ id: 42, access_token: 'tok-value-1', owner: { password: 'pw-value-2' } }), note: 'token=ghp_abcdefghijklmnopqrstuvwxyz0123456789' } } }));
    await until(() => r.model.asked.length === 1, 'the result words');
    const asked = r.model.asked[0]?.user ?? '';
    for (const leaked of ['tok-value-1', 'pw-value-2', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'sk-secret-value']) expect(asked).not.toContain(leaked);
    expect(asked).toContain('42');
    const failed = await start(r, runOf(r, { status: 'failed', outcome: { status: 'failed', error: { code: 'x', message: 'Auth failed for Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJlLXZhbHVl', class: 'caller' } } }));
    await until(() => r.model.asked.length === 2, 'the failed words');
    expect(r.model.asked[1]?.user).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(r.model.asked[1]?.user).toContain('Auth failed');
    expect(LIVE_RESULT_PROMPT).toContain('[redacted]');
    await until(async () => (await textOf(r, failed.id)) === 'Created "Fix login"');
    expect(run.id).not.toBe(failed.id);
  });

  it('never asks for running words when the call finishes within the delay', async () => {
    const r = await rig({ live: true }, { delay: 100 });
    const run = await start(r, runOf(r));
    await move(r, run, { status: 'done', outcome: { status: 'done', result: 'ok' } });
    await until(async () => (await textOf(r, run.id)) === 'Created "Fix login"', 'the result words');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(r.model.asked.map((ask) => ask.system)).toEqual([LIVE_RESULT_PROMPT]);
    // a call still running after the delay does ask
    const slow = await start(r, runOf(r));
    await until(async () => (await textOf(r, slow.id)) === 'Creating "Fix login" in Tracker…', 'the running words');
  });

  it('asks at most a few at once, skipping the rest', async () => {
    const r = await rig({ live: true }, { concurrency: 2 });
    let release: () => void = () => undefined;
    r.model.hold = new Promise((resolve) => { release = resolve; });
    await Promise.all([start(r, runOf(r)), start(r, runOf(r)), start(r, runOf(r)), start(r, runOf(r))]);
    await until(() => r.model.asked.length === 2, 'two asks');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(r.model.asked).toHaveLength(2);
    expect(r.actions.liveState().asking).toBe(2);
    release();
    await until(() => r.actions.liveState().asking === 0, 'the asks to end');
  });

  it('forgets what it asked once runs end, however they end', async () => {
    const r = await rig({ live: true });
    const runs = await Promise.all([start(r, runOf(r)), start(r, runOf(r)), start(r, runOf(r))]);
    for (const run of runs) await until(async () => (await textOf(r, run.id)) === 'Creating "Fix login" in Tracker…');
    expect(r.actions.liveState().kept).toBe(3);
    const [a, b, c] = runs;
    await move(r, a, { status: 'done', outcome: { status: 'done', result: 'ok' } });
    await move(r, b, { status: 'failed', outcome: { status: 'failed', error: { code: 'x', message: 'nope', class: 'caller' } } });
    // a cancelled run has no words of its own
    await move(r, c, { status: 'cancelled' });
    await until(() => r.model.asked.length === 5, 'the result words');
    await until(() => r.actions.liveState().asking === 0);
    expect(r.actions.liveState()).toEqual({ asked: 0, kept: 0, asking: 0 });
  });
});

describe('the brief and the live words for every outcome', () => {
  it('names the output fields a template may use, and says when there are none', () => {
    const info = actionInfo(toolFn(), undefined);
    const withOutput = actionBrief({ ...info, instructions: 'Be quick.', output: { type: 'object', properties: { id: { type: 'number' } } } });
    expect(withOutput).toContain('Instructions: Be quick.');
    expect(withOutput).toContain('Result fields the done.one template may name: output.id');
    const bare = actionBrief({ ...info, server: undefined, input: { type: 'object' } });
    expect(bare).not.toContain('<service>');
    expect(bare).toContain('Input fields a template may name: (none)');
    expect(bare).toContain('no template may name {output...}');
  });

  it('reads the phase of a run from its status and attempt', () => {
    expect(runPhase({ status: 'running', attempt: 1 })).toBe('active');
    expect(runPhase({ status: 'queued', attempt: 2 })).toBe('retry');
    expect(runPhase({ status: 'done', attempt: 1 })).toBe('done');
    expect(runPhase({ status: 'failed', attempt: 1 })).toBe('failed');
  });

  it('tells the model why input was refused, or that a failure said nothing', async () => {
    const r = await rig({ live: true });
    await start(r, runOf(r, { status: 'failed', outcome: { status: 'invalid-input', invalid: { source: 'validation', problems: [{ path: 'title', message: 'title is too long' }] } } }));
    await until(() => r.model.asked.length === 1, 'the refused words');
    expect(r.model.asked[0]?.user).toContain('The input was refused: title is too long');
    await start(r, runOf(r, { status: 'failed' }));
    await until(() => r.model.asked.length === 2, 'the silent failure words');
    expect(r.model.asked[1]?.user).toContain('It failed without saying why.');
    await start(r, runOf(r, { status: 'failed', outcome: { status: 'cancelled' } }));
    await until(() => r.model.asked.length === 3, 'the cancelled words');
    expect(r.model.asked[2]?.user).toContain('It failed without saying why.');
  });

  it('keeps the shown words when there is no model, the model says nothing, or it fails', async () => {
    const r = await rig({ live: true });
    r.noModel = true;
    const first = await start(r, runOf(r, { status: 'done', outcome: { status: 'done', result: 'ok' } }));
    await until(() => r.actions.liveState().asked === 0, 'the ask to end');
    expect(r.model.asked).toEqual([]);
    r.noModel = false;
    r.model.result = '   ';
    const second = await start(r, runOf(r, { status: 'done', outcome: { status: 'done', result: 'ok' } }));
    await until(() => r.model.asked.length === 1 && r.actions.liveState().asked === 0, 'the empty answer');
    r.model.failWith = new Error('model down');
    const third = await start(r, runOf(r, { status: 'done', outcome: { status: 'done', result: 'ok' } }));
    await until(() => r.model.asked.length === 2 && r.actions.liveState().asked === 0, 'the failed answer');
    for (const run of [first, second, third]) expect(await textOf(r, run.id)).toBe('Called tracker create item');
  });

  it('does nothing for a native run or a fn that is no outside action', async () => {
    const r = await rig({ live: true, templates: true });
    await start(r, runOf(r, { kind: 'native', status: 'done', outcome: { status: 'done', result: 'ok' } }));
    await start(r, runOf(r, { fn: QualifiedName.parse('mcp/unknown'), status: 'done', outcome: { status: 'done', result: 'ok' } }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(r.model.asked).toEqual([]);
  });
});
