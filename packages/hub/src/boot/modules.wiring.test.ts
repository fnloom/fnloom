/**
 * What the production modules wire between services (`boot/modules.ts`), over a stand-in hub whose every service is
 * a recording path (`hub.chat.sessions` answers a value that says it is that path; a call records its arguments): each
 * fn group's deps, the link plugins' deps and the shared systems build read the service they name, lazily; the
 * catalog's start runs the data steps, imports the hub's contract (failing the start when it is refused) and follows
 * role changes; the link module starts and stops the systems; the chat module's hooks, prompt room and `decide`
 * handler. The real registrations run; each is wrapped only to keep the deps it was given.
 */
import { ActorId, IDS, InstanceName, McpSlug, mintId, QualifiedName, SystemName } from '@fnloom/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { testSettings } from '../api/testing/rig.ts';
import { MemoryEventBus } from '../bus/memory.ts';
import { makeRun } from '../chat/testing.ts';
import { HubFns } from '../execution/executors.ts';
import { memoryLog, testStore } from '../testing.ts';
import type { HubServices, ModuleContext } from './index.ts';

/** The deps each wrapped function was last given, by a short name. */
const kept = vi.hoisted(() => {
  const deps = new Map<string, unknown>();
  /** `real` with each named function wrapped so the argument at `at` is kept under `key`; the real one still runs. */
  const keep = <M extends object>(real: M, fns: Record<string, readonly [key: string, at: number]>): M => {
    const out: Record<string, unknown> = {};
    Object.assign(out, real);
    for (const [name, [key, at]] of Object.entries(fns)) {
      const original: unknown = Reflect.get(real, name);
      if (typeof original !== 'function') throw new Error(`${name} is not a function`);
      out[name] = (...args: unknown[]): unknown => { deps.set(key, args[at]); const result: unknown = Reflect.apply(original, undefined, args); return result; };
    }
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the same module, its functions wrapped
    return out as M;
  };
  return { deps, keep };
});

vi.mock('./hub-fns.ts', async (real) => kept.keep(await real(), { registerHubFns: ['hub', 1] }));
vi.mock('./chat-fns.ts', async (real) => kept.keep(await real(), { registerChatFns: ['chat', 1] }));
vi.mock('./subagent-fns.ts', async (real) => kept.keep(await real(), { registerSubagentFns: ['subagent', 1] }));
vi.mock('./instance-fns.ts', async (real) => kept.keep(await real(), { registerInstanceFns: ['instance', 1] }));
vi.mock('./chat-message-fns.ts', async (real) => kept.keep(await real(), { registerChatMessageFns: ['chatMessage', 1] }));
vi.mock('./notify-me-fn.ts', async (real) => kept.keep(await real(), { registerNotifyMeFn: ['notifyMe', 1] }));
vi.mock('./admin-fns.ts', async (real) => kept.keep(await real(), { registerAdminFns: ['admin', 1] }));
vi.mock('./read-fns.ts', async (real) => kept.keep(await real(), { registerReadFns: ['read', 1] }));
vi.mock('./person-fns.ts', async (real) => kept.keep(await real(), { registerPersonFns: ['person', 1] }));
vi.mock('./plan-fns.ts', async (real) => kept.keep(await real(), { registerPlanFns: ['plan', 1] }));
vi.mock('../data/fns.ts', async (real) => kept.keep(await real(), { registerDataFns: ['data', 1] }));
vi.mock('../vault/fns.ts', async (real) => kept.keep(await real(), { registerVaultFns: ['vault', 1] }));
vi.mock('../context-owners/fns.ts', async (real) => kept.keep(await real(), { registerContextFns: ['context', 1] }));
vi.mock('../tables/fns.ts', async (real) => kept.keep(await real(), { registerTableFns: ['tables', 1] }));
vi.mock('../mcp/fns.ts', async (real) => kept.keep(await real(), { registerMcpFns: ['mcp', 1] }));
vi.mock('../resources/fns.ts', async (real) => kept.keep(await real(), { registerResourceFns: ['resource', 1] }));
vi.mock('../contextor/fns.ts', async (real) => kept.keep(await real(), { registerContextorFns: ['contextor', 1] }));
vi.mock('../link/services.ts', async (real) => kept.keep(await real(), { linkServicesPlugin: ['linkServices', 0] }));
vi.mock('../link/owner-runs.ts', async (real) => kept.keep(await real(), { ownerRunsPlugin: ['ownerRuns', 0] }));
vi.mock('../link/reads.ts', async (real) => kept.keep(await real(), { linkReadsPlugin: ['linkReads', 0] }));
vi.mock('../resources/chat-instances.ts', async (real) => kept.keep(await real(), { chatInstanceReads: ['chatInstances', 0] }));
vi.mock('../chat/mention-search.ts', async (real) => kept.keep(await real(), { mentionSearchPlugin: ['mentionSearch', 0] }));
// the systems build and the chat are stood in for: their deps are what is checked, and a fake answers what the hooks call
vi.mock('../link/build.ts', async (real) => ({ ...await real<object>(), buildSystems: (options: unknown) => { kept.deps.set('systems', options); return standIn.systems(); } }));
vi.mock('../chat/chat.ts', async (real) => ({ ...await real<object>(), createChat: (deps: unknown) => { kept.deps.set('createChat', deps); return standIn.chat; } }));
vi.mock('../chat/message-index.ts', async (real) => ({
  ...await real<object>(),
  ChatMessageIndex: class { constructor(deps: unknown) { kept.deps.set('messages', deps); } start(): () => void { standIn.events.push('messages.start'); return () => { standIn.events.push('messages.stop'); }; } },
}));

/** What the stood-in systems build and chat answer, and what they were asked. */
const standIn = vi.hoisted(() => {
  const events: string[] = [];
  const refused: Array<{ name: string; problems: string[] }> = [];
  const state = { refused, refreshFails: false, builds: 0 };
  const chat = {
    start: () => { events.push('chat.start'); return () => { events.push('chat.stop'); }; },
    suggestions: { forSystem: (data: unknown) => { events.push('decide'); return Promise.resolve({ asked: data }); } },
    mentionRequests: {},
  };
  const systems = () => {
    state.builds += 1;
    return {
      catalog: {
        indexStoredFns: () => { events.push('catalog.indexStoredFns'); return Promise.resolve(); },
        importManifest: () => Promise.resolve({ added: [], updated: [], removed: [], refused: state.refused }),
        refreshRoles: (roles: unknown) => { events.push(`catalog.refreshRoles:${String(roles)}`); return state.refreshFails ? Promise.reject(new Error('no roles')) : Promise.resolve(); },
      },
      connections: 'connections', pairing: 'pairing', config: 'config', supervisor: 'supervisor', admin: 'admin', resources: 'resources', output: 'output', packages: 'packages',
      router: 'router', autoPairs: 'autoPairs', lifecycle: 'lifecycle', grants: 'grants', gate: 'gate', stores: 'stores', moves: 'moves', storeBackups: 'storeBackups',
      plugin: 'systems.plugin', storesPlugin: 'systems.storesPlugin',
      migrateData: () => { events.push('systems.migrateData'); return Promise.resolve(); },
      migrateClaudeMcp: () => { events.push('systems.migrateClaudeMcp'); return Promise.resolve(); },
      dropClaudeMcpSecrets: () => { events.push('systems.dropClaudeMcpSecrets'); return Promise.resolve(); },
      reconcile: () => { events.push('systems.reconcile'); return Promise.resolve(); },
      start: () => { events.push('systems.start'); },
      stop: () => { events.push('systems.stop'); return Promise.resolve(); },
      index: { embedders: 'embedders', indexer: 'indexer', search: 'search', suggest: 'suggest', images: 'images', choices: 'choices' },
    };
  };
  return { events, state, chat, systems };
});

import { hubModules, registerHubContract } from './modules.ts';

const PATH = Symbol('path');
const ADA = ActorId.parse('act_ada');
const NOTES = SystemName.parse('notes');
const MAIN = InstanceName.parse('main');

/** One call a stand-in service was given. */
interface Call { readonly path: string; readonly args: readonly unknown[] }

/** A value standing for `path` of the hub: reading a key goes deeper, calling it records the call. */
function standInPath(path: string, calls: Call[], real: ReadonlyMap<string, unknown>): unknown {
  return new Proxy(() => undefined, {
    get(_target, key) {
      if (key === PATH) return path;
      if (typeof key === 'symbol' || key === 'then') return undefined;
      const at = path === '' ? key : `${path}.${key}`;
      return real.has(at) ? real.get(at) : standInPath(at, calls, real);
    },
    apply(_target, _self, args: unknown[]) {
      calls.push({ path, args });
      return standInPath(`${path}()`, calls, real);
    },
  });
}

/** The path a stand-in value stands for (undefined for a real value). */
const pathOf = (value: unknown): unknown => (typeof value === 'function' ? Reflect.get(value, PATH) : undefined);

/** A stand-in hub with a real store, bus, clock, log and settings, and anything else given for real. */
async function standInHub(given: Record<string, unknown> = {}) {
  const store = await testStore();
  const logged = memoryLog();
  const bus = new MemoryEventBus(() => undefined);
  const calls: Call[] = [];
  const real = new Map<string, unknown>(Object.entries({ store, bus, log: logged.log, clock: () => 5, settings: testSettings(), ...given }));
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- every service is a recording stand-in, read lazily
  const hub = standInPath('', calls, real) as HubServices;
  /** The arguments of the calls to `path`. */
  const argsOf = (path: string): unknown[][] => calls.filter((call) => call.path === path).map((call) => [...call.args]);
  return { hub, store, bus, logged, calls, argsOf };
}

/** Call a function this test was handed back as unknown. */
function invoke(fn: unknown, ...args: unknown[]): unknown {
  if (typeof fn !== 'function') throw new Error('not a function');
  return Reflect.apply(fn, undefined, args);
}

/** A member of a value handed back as unknown. */
const member = (value: unknown, key: string): unknown => ((typeof value === 'object' && value !== null) || typeof value === 'function' ? Reflect.get(value, key) : undefined);

/** The deps a wrapped function was last given. */
function depsOf(key: string): unknown {
  const deps = kept.deps.get(key);
  if (deps === undefined) throw new Error(`no deps kept for ${key}`);
  return deps;
}

/** Call a dep with these arguments (each dep is checked against the service it should read). */
const call = (deps: unknown, name: string, ...args: unknown[]): unknown => invoke(member(deps, name), ...args);

/** Call a dep that is itself the getter a module was given. */
const got = (key: string): unknown => invoke(depsOf(key));

beforeEach(() => {
  kept.deps.clear();
  standIn.events.length = 0;
  standIn.state.refused = [];
  standIn.state.refreshFails = false;
});

/** The hub contract registered over a stand-in hub, with run services or without. */
async function registered(withRuns = true) {
  const world = await standInHub();
  const sealed: unknown[] = [];
  const extension: unknown[] = [];
  const settledListeners: unknown[] = [];
  const runs = { sealArgsWith: (secrets: unknown) => { sealed.push(secrets); }, onSettled: (listener: unknown) => { settledListeners.push(listener); return () => undefined; } };
  registerHubContract({
    hubFns: new HubFns(), handlers: { askPerson: () => Promise.reject(new Error('not asked')) },
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the contract reads only `sealArgsWith` and `onSettled` (a plan's research starting with it) while registering
    ...(withRuns ? { runs: runs as never } : {}),
  }, world.hub, { decls: () => [], register: (fns, hub) => { extension.push({ fns, hub }); } });
  return { ...world, sealed, extension, runs, settledListeners };
}

describe('the hub contract\'s fn deps', () => {
  it('reads each service the hub fns need from the hub, when a fn runs', async () => {
    const { hub, store, argsOf, extension, sealed, settledListeners } = await registered();
    const deps = depsOf('hub');
    expect(call(deps, 'store')).toBe(store);
    const paths: Record<string, string> = {
      catalog: 'catalog', search: 'index.search', sessions: 'chat.sessions', sharing: 'access', fns: 'fns', facts: 'fns.facts',
      views: 'contextor.views', decider: 'models.decider', insight: 'resources.insight',
    };
    for (const [dep, path] of Object.entries(paths)) expect(pathOf(call(deps, dep)), dep).toBe(path);
    expect(Object.keys(Object.assign({}, call(deps, 'handlers')))).toEqual(['askPerson']);
    expect(pathOf(call(deps, 'access', ADA))).toBe('access.scope()');
    expect(argsOf('access.scope')).toEqual([[ADA]]);
    // the extensions' fns are registered beside the hub's, and the admin fns' secrets are sealed on their runs
    expect(extension).toHaveLength(1);
    expect(member(extension[0], 'fns')).toBeInstanceOf(HubFns);
    expect(member(extension[0], 'hub')).toBe(hub);
    expect(sealed).toHaveLength(1);
    // a plan made with research starts it once the plan's run is done
    expect(settledListeners).toHaveLength(1);
  });

  it('acts as a run\'s hub MCP only when its caller is one', async () => {
    const { store, argsOf } = await registered();
    await expect(call(depsOf('hub'), 'mcpScope', ADA)).resolves.toBeUndefined();
    const id = mintId('mcp');
    await store.table('mcps').insert({
      id, slug: McpSlug.parse('ada-claude'), name: 'Claude', instructions: '', rules: { include: {}, exclude: {} }, toolMode: 'each', user: ADA, actor: ADA,
      secretDigest: 'd', grantees: [], origins: [], enabled: true, createdBy: ADA, createdAt: 1, updatedAt: 1,
    });
    expect(pathOf(await call(depsOf('hub'), 'mcpScope', ADA))).toBe('mcp.scopes.scope()');
    expect(argsOf('mcp.scopes.scope')).toEqual([[id]]);
  });

  it('gives the chat, instance and chat message fns the store, sessions, turns and the chat settings', async () => {
    const { store, hub } = await registered();
    const chat = depsOf('chat');
    expect(call(chat, 'store')).toBe(store);
    expect(pathOf(call(chat, 'search'))).toBe('index.search');
    const instance = depsOf('instance');
    expect(call(instance, 'store')).toBe(store);
    expect(pathOf(call(instance, 'sessions'))).toBe('chat.sessions');
    const messages = depsOf('chatMessage');
    expect(call(messages, 'store')).toBe(store);
    expect(pathOf(call(messages, 'turns'))).toBe('chat.turns');
    expect(call(messages, 'clock')).toBe(5);
    expect(call(messages, 'chainMax')).toBe(hub.settings.chatEnv.FNLOOM_CHAT_SEND_CHAIN_MAX);
    expect(call(messages, 'idleUntick')).toBe(hub.settings.chatEnv.FNLOOM_CHAT_SEND_IDLE_UNTICK);
  });

  it('gives the subagent fn its services, the depth limit, and the run service only when there is one', async () => {
    const { store, hub, argsOf, runs } = await registered();
    const deps = depsOf('subagent');
    expect(call(deps, 'store')).toBe(store);
    expect(call(deps, 'bus')).toBe(hub.bus);
    expect(call(deps, 'clock')).toBe(5);
    expect(call(deps, 'maxDepth')).toBe(hub.settings.executionEnv.FNLOOM_SUBAGENT_MAX_DEPTH);
    for (const [dep, path] of Object.entries({ catalog: 'catalog', subagents: 'chat.subagents', models: 'execution.llm.models()', ledger: 'execution.ledger' })) {
      expect(pathOf(call(deps, dep)), dep).toBe(path);
    }
    expect(pathOf(call(deps, 'access', ADA))).toBe('access.scope()');
    call(deps, 'notify', { title: 'Done' });
    expect(argsOf('chat.notifications.notify')).toEqual([[{ title: 'Done' }]]);
    expect(call(deps, 'runs')).toBe(runs);
    await registered(false);
    expect(() => call(depsOf('subagent'), 'runs')).toThrow('hub/subagent needs the run service');
  });

  it('makes the admin, read and person operations once, on first use', async () => {
    await registered();
    const ops = got('admin');
    expect(got('admin')).toBe(ops);
    const reads = got('read');
    expect(got('read')).toBe(reads);
    const person = depsOf('person');
    for (const dep of ['person', 'explore', 'adminReads']) expect(call(person, dep), dep).toBe(call(person, dep));
    const tables = got('tables');
    expect(got('tables')).toBe(tables);
  });

  it('reads plans, data, the vault, context and resources from their modules', async () => {
    const { store, argsOf } = await registered();
    expect(pathOf(got('plan'))).toBe('resources.questions.plans');
    expect(pathOf(got('context'))).toBe('resources');
    const notifyMe = got('notifyMe');
    expect(notifyMe).toBeDefined();
    const data = depsOf('data');
    expect(pathOf(call(data, 'data'))).toBe('data');
    expect(pathOf(call(data, 'access', ADA))).toBe('access.scope()');
    expect(pathOf(call(depsOf('vault'), 'vault'))).toBe('vault');
    expect(pathOf(call(depsOf('mcp'), 'tokens'))).toBe('mcp.tokens');
    const resource = depsOf('resource');
    expect(pathOf(call(resource, 'resources'))).toBe('resources');
    expect(call(resource, 'store')).toBe(store);
    expect(pathOf(call(resource, 'llm'))).toBe('execution.llm');
    expect(pathOf(call(resource, 'access', ADA))).toBe('access.scope()');
    const contextor = depsOf('contextor');
    expect(call(contextor, 'store')).toBe(store);
    for (const [dep, path] of Object.entries({ catalog: 'catalog', search: 'index.search', sessions: 'chat.sessions', contextor: 'contextor', views: 'contextor.views' })) {
      expect(pathOf(call(contextor, dep)), dep).toBe(path);
    }
    expect(pathOf(call(contextor, 'access', ADA))).toBe('access.scope()');
    const run = mintId('run');
    expect(pathOf(call(contextor, 'writer', run))).toBe('contextor.planner.writerForRun()');
    expect(argsOf('contextor.planner.writerForRun')).toEqual([[run]]);
  });
});

/** The module context over a stand-in hub. */
async function context(given: Record<string, unknown> = {}) {
  const world = await standInHub(given);
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the factories read only the hub and these while building
  const ctx = { hub: world.hub, peers: {}, hubActor: ADA, systemTokens: {} } as unknown as ModuleContext;
  return { ...world, ctx };
}

describe('the catalog, link and index modules', () => {
  it('share one systems build per context, whose deps read the hub\'s services', async () => {
    const { ctx, hub, argsOf } = await context();
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the stood-in build only keeps the installer
    const modules = hubModules({ installer: {} as never });
    const builds = standIn.state.builds;
    const index = modules.index(ctx);
    modules.catalog(ctx);
    modules.link(ctx);
    expect(standIn.state.builds).toBe(builds + 1);
    expect(index.services).toEqual({ embedders: 'embedders', indexer: 'indexer', search: 'search', suggest: 'suggest', images: 'images', choices: 'choices' });
    const deps = depsOf('systems');
    expect(member(deps, 'installer')).toEqual({});
    for (const [dep, path] of Object.entries({ content: 'api.content', secrets: 'api.secrets', ai: 'execution.llm' })) expect(pathOf(call(deps, dep)), dep).toBe(path);
    expect(pathOf(call(deps, 'has', 'pro.sso'))).toBe('capabilities.has()');
    expect(pathOf(call(deps, 'roleSet', 'decide'))).toBe('models.roles.isSet()');
    expect(argsOf('models.roles.isSet')).toEqual([['decide']]);
    expect(pathOf(call(deps, 'vaultNeeds', []))).toBe('vault.needProblems()');
    expect(call(deps, 'zips')).toBeDefined();
    const sections = member(deps, 'sectionTasks');
    expect(pathOf(call(sections, 'tasks'))).toBe('workers.tasks');
    expect(member(sections, 'minChars')).toBe(hub.settings.workersEnv.FNLOOM_WORKER_MIN_BYTES);
  });

  it('lets a store move find and cancel the instance\'s running runs', async () => {
    const { ctx, store, argsOf } = await context();
    hubModules().link(ctx);
    const runs = call(depsOf('systems'), 'runs');
    const mine = mintId('run');
    await store.table('runs').insert(makeRun({ id: mine, fn: QualifiedName.parse('notes/jot'), turn: IDS.turn.parse('trn_1'), actor: ADA, status: 'running', instance: MAIN }));
    await store.table('runs').insert(makeRun({ id: mintId('run'), fn: QualifiedName.parse('notes/jot'), turn: IDS.turn.parse('trn_1'), actor: ADA, status: 'running', instance: InstanceName.parse('other') }));
    await expect(call(runs, 'running', { system: NOTES, instance: MAIN })).resolves.toEqual([mine]);
    call(runs, 'cancel', mine, ADA);
    expect(argsOf('execution.runs.cancel')).toEqual([[mine, ADA]]);
  });

  it('runs the data steps, imports the hub\'s contract and follows role changes as the catalog starts', async () => {
    const { ctx, bus, logged } = await context();
    const built = hubModules().catalog(ctx);
    await built.hooks?.work?.up?.();
    expect(standIn.events).toContain('catalog.indexStoredFns');
    expect(logged.records.some((record) => record.msg === 'catalog.hub.imported')).toBe(true);
    bus.publish('model.role.changed', { role: 'decide' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(standIn.events).toContain('catalog.refreshRoles:decide');
    standIn.state.refreshFails = true;
    bus.publish('model.role.changed', { role: 'chat' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(logged.records.some((record) => record.msg === 'catalog.roles.refresh.failed')).toBe(true);
  });

  it('fails the start when the hub\'s own contract is refused', async () => {
    const { ctx } = await context();
    standIn.state.refused = [{ name: 'hub/chat', problems: ['bad', 'worse'] }];
    const built = hubModules().catalog(ctx);
    await expect(built.hooks?.work?.up?.()).rejects.toThrow("the hub's own contract was refused: hub/chat: bad; worse");
  });

  it('moves old data and reconciles before links, and starts and stops the systems with them', async () => {
    const { ctx } = await context();
    const built = hubModules().link(ctx);
    await built.hooks?.work?.up?.();
    expect(standIn.events).toEqual(['systems.migrateData', 'systems.migrateClaudeMcp', 'systems.dropClaudeMcpSecrets', 'systems.reconcile']);
    await built.hooks?.links?.up?.();
    await built.hooks?.links?.pre?.();
    expect(standIn.events.slice(4)).toEqual(['systems.start', 'systems.stop']);
    expect(built.services).toMatchObject({ connections: 'connections', instances: 'router', storeBackups: 'storeBackups' });
    expect(built.linkPlugins?.slice(0, 2)).toEqual(['systems.plugin', 'systems.storesPlugin']);
  });

  it('gives the link plugins the hub\'s services', async () => {
    const { ctx, store, bus, argsOf } = await context();
    hubModules().link(ctx);
    const services = depsOf('linkServices');
    expect(call(services, 'store')).toBe(store);
    expect(call(services, 'bus')).toBe(bus);
    for (const [dep, path] of Object.entries({ content: 'api.content', state: 'chat.state', turns: 'chat.turns' })) expect(pathOf(call(services, dep)), dep).toBe(path);
    expect(call(services, 'catalog')).toBeDefined();
    expect(pathOf(call(services, 'access', ADA))).toBe('access.scope()');
    const owners = depsOf('ownerRuns');
    expect(call(owners, 'store')).toBe(store);
    expect(call(owners, 'bus')).toBe(bus);
    for (const [dep, path] of Object.entries({ catalog: 'catalog', runs: 'execution.runs', limits: 'execution.limits', notifications: 'chat.notifications', sharing: 'access' })) {
      expect(pathOf(call(owners, dep)), dep).toBe(path);
    }
    const reads = depsOf('linkReads');
    expect(call(reads, 'store')).toBe(store);
    for (const [dep, path] of Object.entries({ router: 'link.resources', reader: 'resources.reader', forms: 'resources.forms', content: 'api.content', pairing: 'link.pairing' })) expect(pathOf(call(reads, dep)), dep).toBe(path);
    expect(pathOf(call(reads, 'access', ADA))).toBe('access.scope()');
    const inChat = depsOf('chatInstances');
    expect(call(inChat, 'store')).toBe(store);
    call(inChat, 'roots');
    expect(argsOf('link.resources.roots')).toEqual([[]]);
  });
});

describe('the chat module', () => {
  const budget = { window: 1000, output: 100, reasoning: 50, margin: 10, fixed: 40 };

  it('gives chat the hub\'s services and sizes a message\'s room from the contextor\'s budget', async () => {
    const { ctx, argsOf, store } = await context({ contextor: { planner: { preview: () => Promise.resolve({ budget }) } } });
    hubModules().chat(ctx);
    const deps = depsOf('createChat');
    const decider = member(deps, 'decider');
    expect(pathOf(call(decider, 'model', 'fast'))).toBe('models.decider.model()');
    expect(pathOf(call(decider, 'ask', { q: 1 }))).toBe('models.decider.ask()');
    expect(pathOf(call(member(deps, 'roles'), 'resolve', 'suggest'))).toBe('models.roles.resolve()');
    expect(pathOf(call(member(deps, 'ledger'), 'remaining', {}, ADA))).toBe('execution.ledger.remaining()');
    expect(argsOf('execution.ledger.remaining')).toEqual([[{}, ADA]]);
    expect(pathOf(call(member(deps, 'access'), 'scope', ADA))).toBe('access.scope()');
    await expect(call(deps, 'promptRoom', { session: 's', text: 'hi', actor: ADA })).resolves.toBe(800);
    const messages = depsOf('messages');
    expect(pathOf(call(messages, 'indexer'))).toBe('index.indexer');
    const mentions = depsOf('mentionSearch');
    expect(call(mentions, 'requests')).toBe(standIn.chat.mentionRequests);
    expect(call(mentions, 'store')).toBe(store);
    for (const [dep, path] of Object.entries({ search: 'index.search', catalog: 'catalog' })) expect(pathOf(call(mentions, dep)), dep).toBe(path);
    expect(pathOf(call(mentions, 'access', ADA))).toBe('access.scope()');
  });

  it('starts chat and its message index with the work, and stops both', async () => {
    const { ctx } = await context();
    const built = hubModules().chat(ctx);
    await built.hooks?.work?.pre?.();
    expect(standIn.events).toEqual([]);
    await built.hooks?.work?.up?.();
    await built.hooks?.work?.pre?.();
    expect(standIn.events).toEqual(['chat.start', 'messages.start', 'chat.stop', 'messages.stop']);
  });

  it('answers a system\'s decide only for one of its own runs', async () => {
    const { ctx, store } = await context();
    const built = hubModules().chat(ctx);
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the plugin's runtime, as `@ayepi/plugin`'s host reads it
    const runtime = built.linkPlugins?.[0] as unknown as { __implement(ctx: unknown): { __bag: { handlers: Map<string, (payload: unknown) => Promise<unknown>> } } };
    const decide = runtime.__implement({}).__bag.handlers.get('decide');
    if (decide === undefined) throw new Error('no decide handler');
    const run = mintId('run');
    await store.table('runs').insert(makeRun({ id: run, fn: QualifiedName.parse('notes/jot'), turn: IDS.turn.parse('trn_1'), actor: ADA, status: 'running' }));
    const link = { system: NOTES, instance: MAIN };
    await expect(decide({ data: { run }, link })).resolves.toEqual({ asked: { run } });
    expect(standIn.events).toEqual(['decide']);
    await expect(decide({ data: { run }, link: { system: SystemName.parse('other'), instance: MAIN } })).rejects.toMatchObject({ status: 403 });
    await expect(decide({ data: { run: mintId('run') }, link })).rejects.toMatchObject({ status: 403 });
  });
});
