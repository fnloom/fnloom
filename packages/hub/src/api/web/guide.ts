/**
 * The Setup guide and the topic tours (`core/guide.ts`): what the hub is set up with now, worked out on each ask so the
 * guide's steps follow the hub rather than clicks, and each person's own progress, kept as their actor setting
 * `hub/guide`. Everyone signed in reads the facts; the fields only an admin may see (each system, the providers, the
 * embedder's problem, how many people) are left out for everyone else.
 */
import { plugin } from '@ayepi/plugin';
import { GUIDE_SETTING, GuideProgress, guideSlice, Json, MAX_GUIDE_TOURS, withoutDeprecated, type ActorId, type GuideFacts, type GuideSystem, type HubRunsOn, type InstanceRecord } from '@fnloom/core';
import type { HubServices } from '../../boot/index.ts';
import type { HubStore } from '../../store/index.ts';
import { allRows } from '../../store/rows.ts';
import type { FullHandlers, Viewer } from './access.ts';
import type { authPlugin } from './auth.ts';
import { myFnsOf } from './build5.ts';

/** What the facts are read from. */
export type GuideHub = Pick<HubServices, 'store' | 'access' | 'catalog' | 'connections' | 'models'> & {
  readonly settings: { readonly hubEnv: { readonly FNLOOM_RUNS_ON: HubRunsOn } };
  readonly execution: { readonly llm: Pick<HubServices['execution']['llm'], 'models'> };
  readonly index: { readonly choices: Pick<HubServices['index']['choices'], 'view'> };
};

/** The system that runs Ollama on a machine (`systems/ollama`), for search by meaning there. */
const OLLAMA_SYSTEM = 'ollama';

/**
 * Whether a machine can run Ollama for this hub, for the Search by meaning step: the hub's own computer (a hub that runs
 * on a person's computer, `FNLOOM_RUNS_ON=computer`); an Ollama system it already has, wherever it runs; or a person's
 * computer paired with it, which said what machine it is (an instance the hub doesn't run itself, such as fs started with
 * `fnloom system run fs --hub <url>`: Ollama can run there the same way). A hub on a server with none of these (a cloud
 * hub used from phones) has no machine, and the step offers only a provider's embedding model.
 */
export function canRunOllama(runsOn: HubRunsOn, instances: ReadonlyArray<Pick<InstanceRecord, 'system' | 'status' | 'machine'> & { readonly installed?: unknown }>): boolean {
  if (runsOn === 'computer') { return true; }
  return instances.some((instance) => instance.status !== 'removed'
    && (instance.system === OLLAMA_SYSTEM || (instance.installed === undefined && instance.machine !== undefined && instance.machine !== '')));
}

/** A step reads as not set up when the part behind it can't be read (a service still starting): never a failed page. */
async function orElse<T>(read: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await read();
  } catch {
    return fallback;
  }
}

/** What the hub is set up with now, as `viewer` may see it. */
export async function guideFacts(hub: GuideHub, viewer: Viewer): Promise<GuideFacts> {
  const admin = viewer.role === 'admin';
  const { store } = hub;
  const [models, providers, roles, embedder, systems, pairing, sources, mine, fns, myFns, pages, connected, chats, people, instances] = await Promise.all([
    orElse(() => hub.execution.llm.models(), []),
    store.table('providers').count(),
    admin ? orElse(() => hub.models.roles.list(), []) : Promise.resolve([]),
    orElse(() => hub.index.choices.view(), undefined),
    allRows(store.table('systems')),
    admin ? store.table('pairings').count({ status: 'pending' }) : Promise.resolve(0),
    store.table('contextSources').count(),
    store.table('context').count({ owner: viewer.id }),
    store.table('fns').count(),
    orElse(() => myFnsOf(hub, viewer), []),
    orElse(() => hub.connections.pages(viewer.id), []),
    store.table('connections').count({ owner: viewer.id }),
    store.table('sessions').count({ owner: viewer.id }),
    admin ? store.table('actors').count({ kind: 'user', disabled: false }) : Promise.resolve(0),
    admin ? allRows(store.table('instances')) : Promise.resolve([]),
  ]);
  const installed = systems.filter((system) => system.status !== 'removed');
  const shown: GuideSystem[] = installed.map((system) => ({
    name: system.name, description: system.description, status: system.status, needsConfig: system.status === 'needs-config', version: system.version,
    ...(system.stage === undefined ? {} : { stage: system.stage }),
  }));
  const meaningProblem = embedder?.problem;
  // the models step counts the models people can choose: a deprecated one may stop working, so pickers leave it out
  const choosable = withoutDeprecated(models).length;
  return {
    admin,
    models: {
      ready: providers > 0 && choosable > 0,
      ...(admin ? { providers, models: choosable, chatRole: roles.some((role) => role.role === 'chat' && role.from !== 'none') } : {}),
    },
    meaning: {
      ready: embedder?.meaning ?? false,
      building: embedder?.building !== undefined,
      ...(admin && meaningProblem !== undefined ? { problem: meaningProblem } : {}),
      ...(admin ? { options: embedder?.options.length ?? 0, machine: canRunOllama(hub.settings.hubEnv.FNLOOM_RUNS_ON, instances) } : {}),
    },
    systems: {
      live: installed.filter((system) => system.status === 'connected' && system.stage !== 'installed').length,
      ...(admin ? { installed: shown, pairing } : {}),
    },
    context: { sources, mine },
    fns: { total: fns, mine: myFns.length },
    connections: { offered: pages.length, connected },
    chats,
    ...(admin ? { people } : {}),
  };
}

/** A person's progress as kept; a stored value that no longer fits reads as none. */
export async function readGuide(store: HubStore, actor: ActorId): Promise<GuideProgress> {
  const row = await store.table('actorSettings').get({ setting: GUIDE_SETTING, actor });
  const parsed = GuideProgress.safeParse(row?.value);
  return parsed.success ? parsed.data : {};
}

/** Keep a person's progress, replacing what they had; past `MAX_GUIDE_TOURS` tours, the oldest go. */
export async function setGuide(store: HubStore, actor: ActorId, value: GuideProgress, now: number): Promise<GuideProgress> {
  const clean = GuideProgress.parse(value);
  const tours = Object.entries(clean.tours ?? {}).sort(([, a], [, b]) => b.at - a.at).slice(0, MAX_GUIDE_TOURS);
  const kept: GuideProgress = { ...clean, ...(clean.tours === undefined ? {} : { tours: Object.fromEntries(tours) }) };
  await store.table('actorSettings').put({ setting: GUIDE_SETTING, actor, value: Json.parse(JSON.parse(JSON.stringify(kept))), setBy: actor, updatedAt: now });
  return readGuide(store, actor);
}

/** The guide plugin: everyone signed in, each person their own progress. */
export function guidePlugin(hub: HubServices, auth: ReturnType<typeof authPlugin>) {
  return plugin({ name: 'web.guide', spec: guideSlice, requires: [auth] })
    .handlers((): FullHandlers<typeof guideSlice> => ({
      guideFacts: ({ user }) => guideFacts(hub, user),
      myGuide: ({ user }) => readGuide(hub.store, user.id),
      setMyGuide: ({ data, user }) => setGuide(hub.store, user.id, data, hub.clock()),
    }));
}
