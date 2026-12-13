/**
 * More of the execution module's wiring (`create.ts`): a standby hub that leases nothing until it is activated, a hub
 * beside others on the same data (other hubs' settled runs wake its waits, and a gone hub's runs are taken over), the
 * handover and intake delegates, start-up steps that fail being logged, stored providers that change being reloaded,
 * the action-messages role's model and argument schemas, and the contextor, chat and metrics delegates and the boot
 * factory's lazy reads of other modules.
 */
import { fn, g } from '@fnloom/sdk';
import { ActorId, QualifiedName, RunId, SystemName, TurnId, type Run } from '@fnloom/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fake, fakeServices, rig as apiRig } from '../api/testing/rig.ts';
import type { HubServices, ModuleContext } from '../boot/index.ts';
import { HUB_SYSTEM } from '../catalog/availability.ts';
import { makeRun } from '../chat/testing.ts';
import type { ConversationMediaDeps } from '../chat/shown.ts';
import { RecordingBus } from '../testing.ts';
import type { ActionMessagesDeps } from './action-messages.ts';
import { contextorPorts, chatPorts, executionModule, metricsPorts, type ExecutionInput } from './create.ts';
import type { RunServiceDeps } from './runs.ts';
import { ALICE, executionRig, SCRIPTED_AS, settle, TEST_MODEL, until, type ExecutionRig } from './testing.ts';
import type * as RealCreate from './create.ts';
import type * as RealRuns from './runs.ts';
import type * as RealActionMessages from './action-messages.ts';
import type * as RealShown from '../chat/shown.ts';

/**
 * What the next built module gets on top of the rig's input (several hubs, standby), and the deps its parts were
 * built with, caught as it builds them.
 */
const seams = vi.hoisted(() => ({ extra: new Map<string, unknown>(), runs: new Array<unknown>(), actions: new Array<unknown>(), media: new Array<unknown>() }));

vi.mock('./create.ts', async (original) => {
  const real = await original<typeof RealCreate>();
  return { ...real, createExecution: (input: ExecutionInput) => real.createExecution({ ...input, ...Object.fromEntries(seams.extra) }) };
});
vi.mock('./runs.ts', async (original) => {
  const real = await original<typeof RealRuns>();
  return { ...real, HubRunService: class extends real.HubRunService { constructor(deps: RunServiceDeps) { super(deps); seams.runs.push(deps); } } };
});
vi.mock('./action-messages.ts', async (original) => {
  const real = await original<typeof RealActionMessages>();
  return { ...real, ActionMessages: class extends real.ActionMessages { constructor(deps: ActionMessagesDeps) { super(deps); seams.actions.push(deps); } } };
});
vi.mock('../chat/shown.ts', async (original) => {
  const real = await original<typeof RealShown>();
  return { ...real, ConversationMedia: class extends real.ConversationMedia { constructor(deps: ConversationMediaDeps) { super(deps); seams.media.push(deps); } } };
});

/** The last deps a part was built with, read as its type. */
// eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- each list only ever holds that part's deps
const last = <T>(list: unknown[]): T => list.at(-1) as T;

/** A fake's answer, read as whatever the faked method returns (the fakes answer with markers, not real values). */
// eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- see above
const marker = <T>(value: unknown): T => value as T;

const read = fn({ description: 'Read a file.', args: g.obj({ path: g.text() }), returns: g.text(), tags: ['read'] });

let rig: ExecutionRig | undefined;
afterEach(async () => {
  await rig?.module.stop();
  rig = undefined;
  seams.extra = new Map();
});

/** A rig whose module is built with `extra` (kept for restarts). */
async function rigWith(extra: Record<string, unknown>, options: Parameters<typeof executionRig>[0] = {}): Promise<ExecutionRig> {
  seams.extra = new Map(Object.entries(extra));
  const r = await executionRig(options);
  rig = r;
  return r;
}

/** This hub among several: `gone` names the hubs that went away. */
function hostOf(boot: string, gone: ReadonlySet<string>, lease = 60_000) {
  return {
    boot, lease,
    alive: (other: string) => Promise.resolve(!gone.has(other)),
    claim: () => Promise.resolve(true), mine: () => Promise.resolve(true), take: () => Promise.resolve(true), taken: () => Promise.resolve(),
  };
}

const runOf = (id: string, input: Partial<Run> = {}): Run => makeRun({
  id: RunId.parse(id), fn: QualifiedName.parse('fs/read'), turn: TurnId.parse('trn_x'), actor: ALICE, status: 'running', ...input,
});

describe('a standby hub', () => {
  it('leases nothing and sends nothing again until it is activated, then recovers once', async () => {
    const r = await rigWith({ standby: true });
    const resend = vi.spyOn(r.module.runs, 'resend');
    const recover = vi.spyOn(r.module.agents, 'recover');
    await r.module.start();
    expect(r.records.map((rec) => rec.msg)).toEqual(expect.arrayContaining(['execution.standby', 'execution.started']));
    expect(r.module.intake.held()).toBe(true);
    // a system connecting is the other hub's business while standing by
    r.bus.publish('system.status', { system: SystemName.parse('fs'), status: 'connected' });
    await settle(10);
    expect(resend).not.toHaveBeenCalled();
    // taking over a gone hub's runs waits for recovery too
    await r.module.handover.takeOver();
    expect(recover).not.toHaveBeenCalled();
    await r.module.intake.activate();
    expect(r.module.intake.held()).toBe(false);
    expect(recover).toHaveBeenCalledOnce();
    expect(resend).toHaveBeenCalledWith(HUB_SYSTEM);
    expect(r.records.map((rec) => rec.msg)).toContain('execution.recovered');
    // activating again neither recovers nor sends again
    await r.module.intake.activate();
    expect(recover).toHaveBeenCalledOnce();
  });

  it('holds and resumes its intake on request', async () => {
    const r = await rigWith({});
    await r.module.start();
    expect(r.module.intake.held()).toBe(false);
    r.module.intake.hold();
    expect(r.module.intake.held()).toBe(true);
    r.module.intake.resume();
    expect(r.module.intake.held()).toBe(false);
  });
});

describe('a hub beside others on the same data', () => {
  it('checks a wait when another hub says a run changed, ignoring a check that fails', async () => {
    const remoteBus = new RecordingBus();
    const r = await rigWith({ host: hostOf('here', new Set()), remoteBus });
    const check = vi.spyOn(r.module.runs, 'checkWaiter').mockRejectedValue(new Error('store busy'));
    await r.module.start();
    const run = RunId.parse('run_elsewhere');
    remoteBus.publish('run.update', { run, fn: QualifiedName.parse('fs/read'), update: { type: 'status', status: 'done' } });
    await until(() => check.mock.calls.length === 1, 'the wait to be checked');
    expect(check).toHaveBeenCalledWith(run);
    await settle(5);
    expect(r.records.map((rec) => rec.msg)).toContain('execution.recovered');
  });

  it('takes over a gone hub’s runs: its waiting agents, its hub runs and connected systems’ runs, never a live hub’s', async () => {
    const r = await rigWith({ host: hostOf('here', new Set(['gone'])) });
    r.connect('fs');
    await r.module.start();
    const recover = vi.spyOn(r.module.agents, 'recover').mockResolvedValue();
    const resend = vi.spyOn(r.module.runs, 'resend').mockResolvedValue();
    const adoptOwn = vi.spyOn(r.module.agents, 'adoptOwn').mockResolvedValue();
    const runs = r.store.table('runs');
    await runs.insert(runOf('run_waiting', { host: 'gone', status: 'waiting' }));
    await runs.insert(runOf('run_fs', { host: 'gone', status: 'queued' }));
    await runs.insert(runOf('run_hub', { host: 'gone', status: 'running', fn: QualifiedName.parse('hub/search_fns'), system: HUB_SYSTEM }));
    await runs.insert(runOf('run_off', { host: 'gone', status: 'running', fn: QualifiedName.parse('mail/send'), system: SystemName.parse('mail') }));
    await runs.insert(runOf('run_live', { host: 'live', status: 'running' }));
    await runs.insert(runOf('run_mine', { host: 'here', status: 'running' }));
    await r.module.handover.takeOver();
    expect(recover).toHaveBeenCalledOnce();
    const foreign = recover.mock.calls[0]?.[0];
    expect(foreign?.(runOf('run_a', { host: 'gone' }))).toBe(true);
    expect(foreign?.(runOf('run_b', { host: 'live' }))).toBe(false);
    expect(foreign?.(runOf('run_c', { host: 'here' }))).toBe(false);
    expect(foreign?.(runOf('run_d'))).toBe(false);
    // a system with no connection here is left for the hub it connects to
    expect(resend.mock.calls.map((call) => call[0]).sort()).toEqual([HUB_SYSTEM, 'fs'].sort());
    expect(adoptOwn).toHaveBeenCalledOnce();
  });

  it('sends nothing again when no other hub went away', async () => {
    const r = await rigWith({ host: hostOf('here', new Set()) });
    await r.module.start();
    const recover = vi.spyOn(r.module.agents, 'recover');
    const resend = vi.spyOn(r.module.runs, 'resend');
    await r.store.table('runs').insert(runOf('run_live', { host: 'live', status: 'waiting' }));
    await r.module.handover.takeOver();
    expect(recover).not.toHaveBeenCalled();
    expect(resend).not.toHaveBeenCalled();
  });

  it('sweeps for gone hubs every lease, logging a sweep that fails', async () => {
    const host = { ...hostOf('here', new Set(), 20), alive: () => Promise.reject(new Error('no word')) };
    const r = await rigWith({ host });
    await r.store.table('runs').insert(runOf('run_other', { host: 'other', status: 'running' }));
    await r.module.start();
    await until(() => r.records.some((rec) => rec.msg === 'run.take-over.failed'), 'the sweep to fail');
    // stopping clears the sweep
    await r.module.stop();
    const failures = r.records.filter((rec) => rec.msg === 'run.take-over.failed').length;
    await settle(60);
    expect(r.records.filter((rec) => rec.msg === 'run.take-over.failed').length).toBe(failures);
    rig = undefined;
  });

  it('hands the agent loop’s handover calls through', async () => {
    const r = await rigWith({});
    const awaiting = vi.spyOn(r.module.agents, 'awaitingHere').mockReturnValue([RunId.parse('run_1')]);
    const handOver = vi.spyOn(r.module.agents, 'handOver').mockResolvedValue(true);
    const adopt = vi.spyOn(r.module.agents, 'adopt').mockResolvedValue(false);
    expect(r.module.handover.awaitingHere()).toEqual(['run_1']);
    await expect(r.module.handover.handOver(RunId.parse('run_1'), 'next')).resolves.toBe(true);
    await expect(r.module.handover.adopt(RunId.parse('run_2'))).resolves.toBe(false);
    expect(awaiting).toHaveBeenCalledOnce();
    expect(handOver).toHaveBeenCalledWith('run_1', 'next');
    expect(adopt).toHaveBeenCalledWith('run_2');
  });
});

describe('starting the module', () => {
  it('logs a settled run whose numbers fail, and a system’s runs that fail to send again', async () => {
    const r = await rigWith({});
    await r.store.table('fns').put(r.catalog.add('fs', 'read', read));
    vi.spyOn(r.metrics, 'settled').mockRejectedValue(new Error('metrics down'));
    await r.module.start();
    const resend = vi.spyOn(r.module.runs, 'resend').mockRejectedValue(new Error('link dropped'));
    r.connect('fs');
    const turn = await r.turn();
    const { settled } = await r.module.runs.start({
      fn: 'fs/read', args: { path: 'a' }, turn: turn.id, key: 'k', actor: ALICE, caller: ALICE, priority: 'interactive', background: false, handlers: [],
    });
    await settled;
    await until(() => r.records.some((rec) => rec.msg === 'fn.metrics.failed'), 'the metrics failure');
    r.bus.publish('system.status', { system: SystemName.parse('fs'), status: 'connected' });
    await until(() => r.records.some((rec) => rec.msg === 'run.resend-failed'), 'the resend failure');
    expect(resend).toHaveBeenCalledWith('fs');
  });

  it('reloads stored providers when they change, and logs a reload that fails', async () => {
    const heard: Array<() => void> = [];
    const loads = { count: 0, fail: false };
    const unwatch = vi.fn();
    const providers = (await executionRig()).provider;
    const r = await rigWith({}, {
      llm: {
        stored: {
          load: () => { loads.count += 1; return loads.fail ? Promise.reject(new Error('vault locked')) : Promise.resolve({ [SCRIPTED_AS]: providers }); },
          watch: (changed: () => void) => { heard.push(changed); return unwatch; },
        },
        models: () => [TEST_MODEL],
      },
    });
    await r.module.start();
    expect(loads.count).toBe(1);
    expect(heard).toHaveLength(1);
    await expect(r.module.llm.models()).resolves.toEqual([expect.objectContaining({ id: 'test-model' })]);
    loads.fail = true;
    heard[0]?.();
    await until(() => r.records.some((rec) => rec.msg === 'providers.reload-failed'), 'the reload failure');
    expect(loads.count).toBe(2);
    await r.module.stop();
    expect(unwatch).toHaveBeenCalledOnce();
    rig = undefined;
  });

  it('reloads fixed providers on request, and an engine source has nothing to reload', async () => {
    const r = await rigWith({});
    await expect(r.module.providers.reload()).resolves.toBeUndefined();
    const engineRig = await executionRig({ llm: { engine: () => fake('engine') } });
    await expect(engineRig.module.providers.reload()).resolves.toBeUndefined();
    await engineRig.module.stop();
  });
});

describe('action messages', () => {
  it('reads the fn’s argument schema from the catalog and the model from the Action messages role', async () => {
    const resolve = vi.fn(() => Promise.resolve(undefined));
    const r = await rigWith({}, { roles: { resolve } });
    r.catalog.add('fs', 'read', read);
    const deps = last<ActionMessagesDeps>(seams.actions);
    const schema = await deps.argsSchema?.(QualifiedName.parse('fs/read'));
    expect(schema).toMatchObject({ type: 'object', properties: { path: { type: 'string' } } });
    await expect(deps.model()).resolves.toBeUndefined();
    expect(resolve).toHaveBeenCalledWith('action_messages');
  });
});

describe('the delegates to other modules', () => {
  it('hands the planner and token calls to the contextor, with an endless room when it has no room check', async () => {
    const calls: Array<readonly [string, readonly unknown[]]> = [];
    const recorder = (name: string, answer: unknown) => (...args: unknown[]): never => { calls.push([name, args]); return marker<never>(answer); };
    const make = (room: boolean): Pick<HubServices, 'contextor'> => {
      const planner: HubServices['contextor']['planner'] = {
        plan: recorder('plan', 'planned'), draft: recorder('draft', 'drafted'), interpret: recorder('interpret', 'interpreted'), exposed: recorder('exposed', 'exposed'),
        names: recorder('names', 'named'), writeArgs: recorder('writeArgs', 'written'), settled: recorder('settled', 'settled'),
        preview: recorder('preview', 'previewed'), writer: recorder('writer', 'writer'), writerForRun: recorder('writerForRun', 'writer'),
        ...(room ? { room: recorder('room', Promise.resolve(12)) } : {}),
      };
      return { contextor: { ...fakeServices().contextor, tokens: fake<HubServices['contextor']['tokens']>('tokens', { forModel: recorder('forModel', 'counter') }), planner } };
    };
    const anything = marker<never>({});
    const ports = contextorPorts(make(true));
    const planner = ports.planner;
    expect(ports.tokens?.forModel('m')).toBe('counter');
    expect(planner.plan(anything)).toBe('planned');
    expect(planner.draft(anything)).toBe('drafted');
    expect(planner.interpret(anything, anything)).toBe('interpreted');
    expect(planner.exposed(anything, anything)).toBe('exposed');
    expect(planner.names(anything)).toBe('named');
    expect(planner.writeArgs(anything, anything)).toBe('written');
    expect(planner.settled(anything)).toBe('settled');
    await expect(planner.room?.(anything, 'm')).resolves.toBe(12);
    await expect(contextorPorts(make(false)).planner.room?.(anything, 'm')).resolves.toBe(Number.POSITIVE_INFINITY);
    expect(calls.map(([name]) => name)).toEqual(['forModel', 'plan', 'draft', 'interpret', 'exposed', 'names', 'writeArgs', 'settled', 'room']);
  });

  it('hands a turn’s prep to chat when chat has one, and does nothing when it has none', async () => {
    const turn = TurnId.parse('trn_1');
    const prep = vi.fn(() => undefined);
    const withPrep = chatPorts(fakeServices({ chat: { turns: { prep } } }));
    withPrep.turns.prep?.(turn);
    expect(prep).toHaveBeenCalledWith(turn);
    const without = chatPorts(fakeServices({ chat: { turns: {} } }));
    // the fake names every method it wasn't given: chat without prep is the real shape
    expect(() => without.turns.prep?.(turn)).toThrow('chat.turns.prep is not faked');
  });

  it('hands model-call records and settled runs to the metrics module', async () => {
    const calls: Array<readonly [string, readonly unknown[]]> = [];
    const recorder = (name: string, answer: unknown) => (...args: unknown[]): never => { calls.push([name, args]); return marker<never>(answer); };
    const ports = metricsPorts(fakeServices({
      metrics: { calls: { begin: recorder('begin', 'begun'), get: recorder('get', 'got'), list: recorder('list', 'listed') }, fns: { settled: recorder('settled', Promise.resolve()) } },
    }));
    const site = marker<Parameters<NonNullable<ExecutionInput['calls']>['begin']>[0]>({ system: 'shop' });
    expect(ports.calls.begin(site, 5)).toBe('begun');
    expect(ports.calls.get('mc_1')).toBe('got');
    expect(ports.calls.list({})).toBe('listed');
    const run = runOf('run_1');
    await ports.metrics.settled(run);
    expect(calls).toEqual([['begin', [site, 5]], ['get', ['mc_1']], ['list', [{}]], ['settled', [run]]]);
  });

  it('reads connections, the vault and the model list from their modules when a run needs them', async () => {
    const forRun = vi.fn(() => Promise.reject(new Error('no connection')));
    const unconnected = vi.fn(() => Promise.resolve(undefined));
    const unavailable = vi.fn(() => Promise.resolve('locked'));
    const callProblem = vi.fn(() => Promise.resolve(undefined));
    const r = await apiRig({ connections: { forRun, unconnected }, vault: { unavailable, callProblem }, execution: { llm: { models: () => Promise.resolve([]) } } });
    const context: ModuleContext = { hub: r.hub, hubActor: ActorId.parse('act_hub'), peers: fake('peers'), systemTokens: fake('systemTokens') };
    executionModule({ llm: () => ({ providers: {}, models: [] }) })(context);
    const deps = last<RunServiceDeps>(seams.runs);
    const connection = fake<Parameters<RunServiceDeps['connections']['forRun']>[0]>('connection');
    await expect(deps.connections.forRun(connection, ALICE)).rejects.toThrow('no connection');
    expect(forRun).toHaveBeenCalledWith(connection, ALICE);
    const record = fake<Parameters<RunServiceDeps['connections']['unconnected']>[0]>('record');
    await deps.connections.unconnected(record, { a: 1 });
    expect(unconnected).toHaveBeenCalledWith(record, { a: 1 });
    expect(deps.vault?.guard).toBe(r.hub.vault.guard);
    const fnName = QualifiedName.parse('fs/read');
    const vaultFn = { name: fnName, decl: {} };
    await expect(deps.vault?.unavailable(vaultFn, ALICE)).resolves.toBe('locked');
    expect(unavailable).toHaveBeenCalledWith(vaultFn, ALICE);
    await deps.vault?.callProblem({ a: 1 }, ALICE, fnName);
    expect(callProblem).toHaveBeenCalledWith({ a: 1 }, ALICE, fnName);
    await expect(last<ConversationMediaDeps>(seams.media).models()).resolves.toEqual([]);
  });
});
