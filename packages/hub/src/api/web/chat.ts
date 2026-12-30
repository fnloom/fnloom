/**
 * The chat slice: sessions, messages, sending and `!` invocations, session controls, presence, the budget meter and
 * what the composer may offer (`capabilities`). Each handler checks the person may see the session, then hands the
 * work to the chat and execution modules.
 */
import { plugin } from '@ayepi/plugin';
import { chatSlice, compact, instanceDescription, listedInChat, onChatGPTPlan, qualify, type ActorId, type ChatCapabilities, type ChatInstance, type InstanceRecord, type QualifiedName, type Session, type SessionId, type SystemName, type UserView } from '@fnloom/core';
import type { HubServices } from '../../boot/index.ts';
import { personOperations, updateSessionAs } from '../person-ops.ts';
import { refuseLockedPatch } from '../../chat/setting-policy.ts';
import { HUB_SYSTEM, systemAvailability } from '../../catalog/availability.ts';
import { AGENT_KIND } from '../../execution/index.ts';
import type { EngineModel } from '../../execution/ports.ts';
import { allRows } from '../../store/rows.ts';
import { CLIENTS_PATH } from '../serve.ts';
import { userInfo, visibleSession, type FullHandlers } from './access.ts';
import { PeopleRules } from '../../access/people.ts';
import type { authPlugin } from './auth.ts';
import { dictationOf } from '../../models/roles.ts';
import { visibleMade } from '../../resources/context.ts';
import type { HubReads } from '../reads.ts';
import { readingFor } from '../../store/acting.ts';
import { LlmPayloadType, parseValue } from '@fnloom/sdk';

/** An agent fn's own step limit (its payload's \`maxIterations\`), or undefined when it can't be read. */
async function agentSteps(hub: HubServices, agent: QualifiedName): Promise<number | undefined> {
  try {
    const fn = await hub.catalog.fn(agent);
    return fn === undefined ? undefined : parseValue(LlmPayloadType, fn.decl.payload).maxIterations;
  } catch {
    return undefined;
  }
}

/** Whether a session lets a system's contributions in. */
const allows = (systems: readonly SystemName[] | 'all', system: SystemName): boolean => systems === 'all' || systems.includes(system);

/**
 * A fleet's instances as a chat's settings list them (a system with more than one): each with what it is, its roots,
 * whether it is connected and whether this chat uses it. None for a system with one instance.
 */
export function chatInstancesOf(rows: readonly InstanceRecord[], system: SystemName, connectedNow: () => readonly string[], chat: Pick<Session, 'instances'> | undefined): ChatInstance[] | undefined {
  // an instance an admin turned off is no choice in any chat (`InstanceRecord.off`)
  const present = rows.filter((row) => row.system === system && row.status !== 'removed' && row.off === undefined).sort((a, b) => a.instance.localeCompare(b.instance));
  if (present.length < 2) return undefined;
  const chosen = chat?.instances?.[system];
  const connected = connectedNow();
  return present.map((row) => ({
    name: row.instance, description: instanceDescription(row), ...(row.machine === undefined ? {} : { machine: row.machine }), roots: row.roots ?? [],
    connected: connected.includes(row.instance), on: chosen === undefined || chosen.includes(row.instance),
  }));
}

/** What the composer may offer now: every input is offered only when something can serve it. */
export async function capabilities(hub: HubServices, user: UserView, session?: SessionId): Promise<ChatCapabilities> {
  const chat = session === undefined ? undefined : await visibleSession(hub, session, user);
  const scope = chat === undefined ? 'all' : chat.systems;
  const instanceRows = await allRows(hub.store.table('instances'));
  const systems = (await allRows(hub.store.table('systems'), { order: [['name', 'asc']] }))
    .filter((s) => s.status !== 'removed');
  const access = await hub.access.scope(user.id);
  // a system shared with someone else is as good as absent here
  const seen = systems.filter((s) => access.seesSystem(s.name));
  // an installed system (not yet live) offers nothing, like one that is not connected
  const live = seen.filter((s) => systemAvailability(s.name, s) === true && s.enabled.functions).map((s) => s.name);
  const usable = new Set(live.filter((name) => allows(scope, name)));
  const [commandsOff, mentionsOff] = await Promise.all([hub.link.lifecycle.off('commands'), hub.link.lifecycle.off('mentions')]);
  const seenNames = new Set(seen.map((s) => s.name));
  /** Why a seen system's commands can't run in this session now. */
  const unusableReason = (name: SystemName): string => {
    const record = seen.find((s) => s.name === name);
    if (!allows(scope, name)) { return `the ${name} system is not enabled in this session`; }
    const available = systemAvailability(name, record);
    return available === true ? `the ${name} system has its functions switched off` : available.detail;
  };
  const rendering = seen.filter((s) => s.enabled.renderers && allows(scope, s.name));
  const [mentions, declared, madeAll, fnsAll, models, manifests, types, dictate, reviews] = await Promise.all([
    hub.catalog.entries('mentions'),
    hub.catalog.entries('context'),
    // memory and context made from resources aren't in any manifest; a person sees the ones in their reach
    // only their `/commands` are offered, so only those are read
    visibleMade(hub.store, { actor: user.id, session }, { commands: true }),
    // only a live system's fns can be available: the database keeps to those, not every fn of every system
    hub.catalog.fns({ systems: [HUB_SYSTEM, ...live], available: true }),
    modelsFor(hub, user.id),
    // only a client build an admin approved is loaded: none of a system still installed, waiting for review or switched off
    Promise.all(rendering.map(async (s) => ({ system: s.name, client: await hub.link.lifecycle.approvedClient(s.name), kept: await hub.link.lifecycle.instanceClients(s.name) }))),
    hub.catalog.entries('types'),
    hub.models.roles.get('dictate'),
    allRows(hub.store.table('systemReviews')),
  ]);
  // a system whose install or changes wait for an admin's review: the chat's "waiting for review" banners stay up only while it does
  const pending = new Map(reviews.flatMap((r) => (r.pending?.changes.some((c) => c.change !== 'removed') === true ? [[r.system, r.pending.hash] as const] : [])));
  /** What a held system waits on: its install (until it goes live) or its pending change; undefined while nothing waits. */
  const heldKey = (s: (typeof seen)[number]): string | undefined => {
    if ((s.stage ?? 'live') === 'installed') { return `install:${s.manifestHash}`; }
    const hash = pending.get(s.name);
    return hash === undefined ? undefined : `pending:${hash}`;
  };
  const withHeld = (key: string | undefined): { held: boolean; heldKey?: string } => (key === undefined ? { held: false } : { held: true, heldKey: key });
  const fns = fnsAll.filter((f) => access.mayUse(f));
  const ungroupedKinds = new Set<string>((await hub.catalog.entries('kinds')).filter((k) => k.decl.ungrouped === true).map((k) => k.name));
  const contexts = declared.filter((c) => access.seesContext({ name: c.name, system: c.system }));
  const made = madeAll.filter((c) => access.seesContext(c));
  const dictation = dictationOf(dictate, models);
  // a type's methods run on a value, from its mention's hover card, so they aren't offered as free `!` fns
  const methods = new Set(types.flatMap((t) => t.decl.methods.map((method) => `${t.name}.${method}`)));
  const byName = new Map(fns.map((f) => [f.name, f]));
  /** Whether a person may run a fn by hand: its system is usable here and its visibility lets people see it. */
  const byHand = (f: (typeof fns)[number]): boolean => usable.has(f.system) && f.decl.visibility !== 'llm' && f.decl.visibility !== 'none';
  return {
    voiceInput: dictation !== undefined,
    ...(dictation === undefined ? {} : { dictation }),
    voiceOutput: false,
    uploads: true,
    meaning: hub.index.embedders.active() !== undefined,
    mentions: mentions.filter((m) => usable.has(m.system) && !mentionsOff.has(m.name)).map((m) => ({ provider: m.name, title: m.decl.title, ...(m.decl.of === undefined ? {} : { of: m.decl.of }) })),
    // hub-made context (memories, context from resources) is always usable; a system's says why it can't run now
    commands: [...contexts.filter((c) => seenNames.has(c.system)), ...made].flatMap((c) => {
      if (c.decl.command === undefined) { return []; }
      const why = commandsOff.has(`/${c.decl.command.name}`) ? `/${c.decl.command.name} is switched off`
        : c.system === HUB_SYSTEM || usable.has(c.system) ? undefined : unusableReason(c.system);
      return [{ name: c.decl.command.name, context: c.name, args: c.decl.command.args, description: c.decl.description, ...(why === undefined ? {} : { unavailable: why }) }];
    }),
    // an agent only the hub runs (visibility none: the plan agent, for a plan's research) is no chat's agent to pick
    agents: fns.filter((f) => (f.system === HUB_SYSTEM || usable.has(f.system)) && f.decl.kind === AGENT_KIND && f.decl.visibility !== 'none').map((f) => ({ fn: f.name, description: f.decl.description })),
    display: Object.fromEntries(fns.filter((f) => f.decl.display !== 'card').map((f) => [f.name, f.decl.display])),
    // the fns whose runs are always their own card: declared on the fn, or on its kind
    ungrouped: fns.filter((f) => f.decl.ungrouped === true || ungroupedKinds.has(f.decl.kind)).map((f) => f.name),
    invocations: fns.filter((f) => byHand(f) && !methods.has(f.name)).map((f) => ({ fn: f.name, description: f.decl.description, args: f.decl.args })),
    methods: types.flatMap((t) => t.decl.methods.flatMap((method) => {
      const f = byName.get(qualify(t.system, `${t.decl.name}.${method}`));
      return f === undefined || !byHand(f) ? [] : [{ type: t.name, method, fn: f.name, description: f.decl.description, args: f.decl.args }];
    })),
    // the system's build, then the older approved builds instances keep for what they made (`instanceClients`)
    clients: manifests.flatMap(({ system, client, kept }) => [
      ...(client === undefined ? [] : [{ system, url: clientUrl(system, client.hash, client.entry), hash: client.hash }]),
      ...kept.map((entry) => ({ system, url: clientUrl(system, entry.client.hash, entry.client.entry), hash: entry.client.hash, instances: entry.instances })),
    ]),
    systems: seen.filter((s) => allows(scope, s.name)).map((s) => {
      const instances = chatInstancesOf(instanceRows, s.name, () => hub.link.instances.connected(s.name), chat);
      return { name: s.name, status: s.status, enabled: s.enabled.functions, ...withHeld(heldKey(s)), ...(instances === undefined ? {} : { instances }) };
    }),
    // the picker lists models that chat (an embedding or rerank model can't answer); one zero data retention rules out shows greyed out
    models: models.filter(listedInChat),
  };
}

/** The models a person can use: the hub's, and those on their own ChatGPT plan. */
async function modelsFor(hub: HubServices, person: ActorId): Promise<readonly EngineModel[]> {
  const [models, own] = await Promise.all([hub.execution.llm.models(), hub.models.chatgpt.modelsOf(person)]);
  return models.filter((model) => !onChatGPTPlan(model) || own.has(model.id));
}

/** Where the hub serves a file of a system's client build (`ClientBuildRoute` in `api/serve.ts`). */
export function clientUrl(system: SystemName, hash: string, path: string): string {
  return `${CLIENTS_PATH}${encodeURIComponent(system)}/${hash}/${path.split('/').map(encodeURIComponent).join('/')}`;
}

/** The chat plugin. */
export function chatPlugin(hub: HubServices, auth: ReturnType<typeof authPlugin>, reads: HubReads) {
  const person = personOperations(hub);
  const { chat, execution } = hub;
  return plugin({ name: 'web.chat', spec: chatSlice, requires: [auth] })
    .handlers((): FullHandlers<typeof chatSlice> => ({
      capabilities: (io) => capabilities(hub, io.user, io.data.session),
      // every category's name, what it is for and its models, for everyone: no keys, no costs
      modelCategoryList: async () => (await allRows(hub.store.table('modelCategories'))).map(({ name, description, models }) => ({ name, description, models })),
      types: ({ data, user }) => reads.types_get(data, user),
      sessions: ({ data, user }) => reads.sessions_list(data, user),
      // read as the person (`store/acting.ts`): a plain read of the chat row
      session: ({ data, user }) => readingFor(user, () => visibleSession(hub, data.session, user)),
      createSession: ({ data, user }) => person.session_create(data, user),
      // the person's own change in the chat settings: a change to what the model gets leaves its line in the chat
      updateSession: ({ data: { session, ...patch }, user }) => updateSessionAs(hub, session, compact(patch), user, true),
      branchSession: async ({ data, user }) => {
        await visibleSession(hub, data.session, user);
        return chat.sessions.branch({ ...data, by: user.id });
      },
      deleteSession: ({ data, user }) => person.session_delete(data, user),
      shareSession: async ({ data, user }) => {
        await visibleSession(hub, data.session, user);
        // naming another person needs the hub to share with people (`sharing.people`); taking someone out never does
        if (data.access !== 'none') { await new PeopleRules({ store: hub.store, capabilities: hub.capabilities }).onlyOwn([data.user], { sharing: true }); }
        return chat.sessions.share(data.session, data.user, data.access, user.id);
      },
      sessionPeople: async ({ data, user }) => {
        const session = await visibleSession(hub, data.session, user);
        const actors = await Promise.all(session.participants.map(async (p) => ({ p, actor: await hub.store.table('actors').get(p.actor) })));
        // an imported chat's people who aren't on this hub, by the names they had where it came from
        const imported = new Map((session.importedView?.people ?? []).map((person) => [person.actor, person]));
        return actors.map(({ p, actor }) => ({
          actor: p.actor, role: p.role, name: actor?.name ?? imported.get(p.actor)?.name ?? (p.role === 'agent' ? 'Agent' : 'Someone'),
          ...(actor?.kind === 'user' ? { email: actor.email } : actor === undefined && imported.get(p.actor)?.email !== undefined ? { email: imported.get(p.actor)?.email } : {}),
        }));
      },
      limits: async ({ data, user }) => {
        const session = await visibleSession(hub, data.session, user);
        const resolved = await execution.limits.resolve({ user: await userInfo(hub, user), session: data.session });
        // a subagent's chat: its own limits (what its status bar shows and raises)
        if (session.subagent !== undefined) {
          const own = session.subagent.limits;
          return { ...resolved, turn: { cost: own.maxSpend, time: own.timeout, ...(own.maxSteps === undefined ? {} : { steps: own.maxSteps }), ...(own.maxTokens === undefined ? {} : { tokens: own.maxTokens }), ...(own.maxCalls === undefined ? {} : { calls: own.maxCalls }) } };
        }
        if (resolved.turn.steps !== undefined) return resolved;
        // the step limit a turn here gets when the chat sets none: its agent's own
        const steps = await agentSteps(hub, session.agent);
        return steps === undefined ? resolved : { ...resolved, turn: { ...resolved.turn, steps } };
      },
      messages: ({ data, user }) => reads.session_messages(data, user),
      send: async ({ data, user }) => {
        await visibleSession(hub, data.session, user);
        return chat.turns.send({ ...compact(data), author: user.id });
      },
      invoke: async ({ data, user }) => {
        await visibleSession(hub, data.session, user);
        return chat.turns.invoke({ ...data, author: user.id });
      },
      hold: async ({ data, user }) => {
        await visibleSession(hub, data.session, user);
        return { released: await chat.turns.hold({ ...data, by: user.id }) };
      },
      compare: async ({ data, user }) => {
        const session = await visibleSession(hub, data.session, user);
        // a variant can't try a setting the person's admin locked
        for (const variant of data.variants) { await refuseLockedPatch(hub.store, user.id, session, variant.settings); }
        return chat.turns.send({ ...compact(data), author: user.id });
      },
      compareView: ({ data, user }) => chat.compare.view(data.turn, user.id),
      chooseVariant: ({ data, user }) => chat.compare.choose({ ...data, by: user.id }),
      control: async ({ data, user }) => {
        await visibleSession(hub, data.session, user);
        return chat.sessions.control(data.session, data.action, user.id, data.runs);
      },
      controls: async ({ data, user }) => {
        await visibleSession(hub, data.session, user);
        return chat.sessions.controls(data.session);
      },
      presence: async ({ data, user }) => {
        await visibleSession(hub, data.session, user);
        await chat.sessions.presence({ ...data, user: user.id });
      },
    }));
}
