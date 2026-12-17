/**
 * The admin operations: everything an admin configures (providers, model categories, budgets, priorities, policies,
 * actor settings, removing a rule, pairing, a system's config, switches and process, model roles
 * and limits, hub MCPs, packages and instances). Each is
 * the operation behind one web admin endpoint, given its parsed body and who asks, keyed by the hub fn that offers
 * the same operation in chat (`ADMIN_ENDPOINTS`). The web handlers and the hub's admin fns both call these, so the
 * two can never do different things.
 */
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { reject } from '@ayepi/core';
import {
  compact, dataExportFileName, messageOf, storePlacementProblems, PROXY_TRUST_OPTION, SIGN_IN_LIMITS_OPTION, MAIN_INSTANCE, mintId, qualify, slashedName, splitName, SystemName, type ActorId, type HostedBy, type InstanceName, type Json, type ActorMatch, type PolicyDecision, type ModelInfo, type ProviderConfig, type ProviderInput, type ProviderKind,
  type InstallSource, type InstanceRecord, type ProviderEdit, type ProviderRecord, type ProviderView, type SecretId, type SystemRecord,
} from '@fnloom/core';
import type { ADMIN_ENDPOINTS, AdminFnName } from '@fnloom/sdk';
import type { z } from 'zod';
import type { HubServices } from '../boot/index.ts';
import type { LimitResolver, RunService } from '../execution/index.ts';
import { PeopleRules } from '../access/people.ts';
import { allRows, firstRow } from '../store/rows.ts';
import { userInfo } from './web/access.ts';
import { refusalReply } from './web/review.ts';
import { timeInfo } from '../execution/time.ts';
import { bundledSystemsDir } from '../boot/info.ts';
import { extensionSystems } from '../extensions/systems.ts';
import type { Capabilities, InstallRequestSource } from '@fnloom/core';
import type { Supervisor, SystemAdmin } from '../link/index.ts';
import type { PackagingEnv } from '../link/env.ts';
import { secretRefsRefusal } from '../link/config-secrets.ts';
import { injectionDeps, setInjection } from './injections.ts';
import { storeOps } from './store-ops.ts';
import { fillProviderKeys, ProviderKeyNeeded, providerSettings, sealProviderInput } from '../execution/providers.ts';
import { testProvider } from '../execution/provider-test.ts';

/** What an endpoint answers: its response schema's output, or nothing. */
type ResultOf<E> = E extends { readonly cfg: { readonly response: infer R extends z.ZodType } } ? z.output<R> : void;

/** One admin operation: an endpoint's parsed body and who asks in, the endpoint's response out. */
export type AdminOp<E extends { readonly cfg: { readonly body: z.ZodType } }> = (data: z.output<E['cfg']['body']>, by: ActorId) => Promise<ResultOf<E>>;

/** The longest `hub/ctx_reextract` waits for its metadata model calls, in all (ms). */
const REEXTRACT_WAIT = 10 * 60_000;

/** Every admin operation, by the name of the hub fn that offers it. */
export type AdminOperations = { readonly [N in AdminFnName]: AdminOp<(typeof ADMIN_ENDPOINTS)[N]> };

/** The secrets a provider config holds. */
export function secretsOf(config: ProviderConfig): SecretId[] {
  switch (config.provider) {
    case 'openai': case 'anthropic': case 'google': case 'openrouter': case 'replicate': return [config.apiKey];
    case 'ollama': return [];
    case 'aws': switch (config.auth.kind) {
      case 'environment': return [];
      case 'apiKey': return [config.auth.apiKey];
      case 'keys': return [config.auth.secretAccessKey, ...(config.auth.sessionToken === undefined ? [] : [config.auth.sessionToken])];
    }
  }
}

/** How many of the hub AI's models a provider offers. */
export function modelsOf(models: readonly ModelInfo[], provider: ProviderKind): number {
  return models.filter((model) => model.provider === provider).length;
}

/** Every provider record. */
export function providerRecords(hub: Pick<HubServices, 'store'>): Promise<ProviderRecord[]> {
  return allRows(hub.store.table('providers'));
}

/** Every provider in the admin's list: its kind, how many models it offers, and its settings with each key as its last four characters. */
export async function providerViews(hub: Pick<HubServices, 'store' | 'api' | 'execution'>): Promise<ProviderView[]> {
  const [records, models] = await Promise.all([providerRecords(hub), hub.execution.llm.models()]);
  const reveal = (id: SecretId) => hub.api.secrets.reveal(id);
  return Promise.all(records.map(async (p) => ({ id: p.id, provider: p.config.provider, models: modelsOf(models, p.config.provider), settings: await providerSettings(p.config, reveal) })));
}

/** Store a provider's keys as secrets; the config keeps only their ids (and every other field as typed). */
function sealProvider(hub: Pick<HubServices, 'api'>, input: ProviderInput, owner: ActorId): Promise<ProviderConfig> {
  return sealProviderInput(input, (value) => hub.api.secrets.store({ name: `provider:${input.provider}`, owner, value }));
}

/**
 * Refuse a config that names a stored secret (`{ $secret }`): only the hub seals secrets into a config, so one a caller
 * wrote would reveal some other secret to the system (`secretRefsIn`). A config set later goes through the same check.
 */
function refuseSecretRefs(config: Json | undefined): void {
  const refused = secretRefsRefusal(config);
  if (refused !== undefined) throw reject(422, 'CONFIG_INVALID', refused);
}

/** The people and groups a budget's or priority rule's level names (none for the hub, a session, a fn, ...). */
function scopeActors(target: { readonly scope: string; readonly user?: ActorId; readonly group?: ActorId }): ActorId[] {
  return [...(target.user === undefined ? [] : [target.user]), ...(target.group === undefined ? [] : [target.group])];
}

/** The people and groups a policy names: who it covers, and who answers its ask. */
function policyActors(policy: { readonly subject: ActorMatch; readonly decision: PolicyDecision }): ActorId[] {
  const subject = 'actor' in policy.subject ? [policy.subject.actor] : 'group' in policy.subject ? [policy.subject.group] : [];
  const { decision } = policy;
  if (decision.effect !== 'ask') return subject;
  const { approver } = decision;
  return [...subject, ...(approver.by === 'actor' ? [approver.actor] : approver.by === 'group' ? [approver.group] : [])];
}

/** A system the hub knows, or 404. */
export async function knownSystem(hub: Pick<HubServices, 'store'>, name: SystemName): Promise<SystemRecord> {
  const record = await hub.store.table('systems').get(name);
  if (record === undefined) { throw reject(404, 'SYSTEM_NOT_FOUND', `no system ${name}`); }
  return record;
}

/** Who hosts an instance another system builds and runs (`InstanceRecord.host`), if one does. */
export async function hostOf(hub: Pick<HubServices, 'store'>, system: SystemName, instance: InstanceName | undefined): Promise<HostedBy | undefined> {
  return (await hub.store.table('instances').get({ system, instance: instance ?? MAIN_INSTANCE }))?.host;
}

/**
 * Run one of a host's fns (`fs/restart_system`, `fs/stop_system`) for an admin, in a turn of their own, and wait for
 * it: the host restarts the approved bundle as it is, so no new code runs and no approval card is needed.
 */
/** What `hostCall` uses of the hub. */
export interface HostCallDeps extends Pick<HubServices, 'store' | 'clock'> {
  readonly execution: { readonly limits: Pick<LimitResolver, 'resolve'>; readonly runs: Pick<RunService, 'start'> };
}

export async function hostCall(hub: HostCallDeps, hosted: HostedBy, fn: string, args: Json, by: ActorId): Promise<{ ok: boolean }> {
  const actor = await hub.store.table('actors').get(by);
  if (actor?.kind !== 'user') throw reject(403, 'NOT_A_PERSON', 'only a person can restart or stop a hosted system');
  const user = await userInfo(hub, actor);
  const now = hub.clock();
  const turn = mintId('turn');
  const limits = await hub.execution.limits.resolve({ user, turn });
  await hub.store.table('turns').insert({ id: turn, actor: by, user, time: timeInfo(now, user.timeZone), status: 'running', limits, cost: 0, errors: { max: 1 }, createdAt: now });
  const { run, settled } = await hub.execution.runs.start({
    fn: qualify(hosted.host.system, fn), args, turn, key: `host:${fn}`, actor: by, caller: by, priority: limits.priority, background: false, handlers: [],
    // the host instance that builds and runs it, not whichever instance of the host the hub would pick
    on: hosted.host.instance,
  }).catch(async (error: unknown) => {
    // the turn made for it never gets a run: it ends failed, and a refusal is said as one
    await hub.store.table('turns').update(turn, { status: 'failed', endedAt: hub.clock() });
    throw refusalReply(error);
  });
  await hub.store.table('turns').update(turn, { root: run });
  const outcome = await settled;
  await hub.store.table('turns').update(turn, { status: outcome.status === 'done' ? 'done' : 'failed', endedAt: hub.clock() });
  if (outcome.status === 'failed') throw reject(502, 'HOST_REFUSED', `${hosted.host.system} could not ${fn.replace('_system', '')} it: ${outcome.error.message}`);
  return { ok: outcome.status === 'done' };
}

/**
 * Start, stop or restart an instance another system hosts, through its host's fn, naming the instance (left out for
 * `main`, which the host assumes). `undefined` when no system hosts it, so the hub's supervisor handles it.
 */
export async function viaHost(
  hub: HostCallDeps, target: { system: SystemName; instance?: InstanceName | undefined }, fn: 'restart_system' | 'stop_system', by: ActorId, reason?: string,
): Promise<{ ok: boolean } | undefined> {
  const hosted = await hostOf(hub, target.system, target.instance);
  if (hosted === undefined) return undefined;
  const args = { system: target.system, ...(target.instance === undefined ? {} : { instance: target.instance }), ...(reason === undefined ? {} : { reason }) };
  return hostCall(hub, hosted, fn, args, by);
}

/**
 * Refuse starting an instance an admin turned off: the one named, or, with none named, the system when every one of its
 * instances is off (the supervisor skips the off ones of a fleet). It must be turned on first.
 */
async function refuseOff(hub: Pick<HubServices, 'store'>, system: SystemName, instance: InstanceName | undefined): Promise<void> {
  const rows = (await allRows(hub.store.table('instances'), { where: { system } })).filter((row) => row.status !== 'removed' && (instance === undefined || row.instance === instance));
  if (rows.length === 0 || rows.some((row) => row.off === undefined)) return;
  const which = instance === undefined && rows.length > 1 ? `every instance of ${system} is` : `${system}@${rows[0]?.instance ?? MAIN_INSTANCE} is`;
  throw reject(409, 'INSTANCE_OFF', `${which} turned off by an admin: turn it on first`);
}

/** What `switchInstance` uses of the hub. */
export interface SwitchInstanceDeps extends HostCallDeps {
  readonly link: { readonly admin: Pick<SystemAdmin, 'switchInstance'>; readonly supervisor: Pick<Supervisor, 'list' | 'start' | 'stop'> };
  readonly log: Pick<HubServices['log'], 'warn'>;
}

/**
 * Turn one instance off for the whole hub, or on again (`InstanceRecord.off`): the row first (`SystemAdmin.switchInstance`,
 * which asks one running elsewhere to stop), then its process: the hub's own (and its worker replicas) stopped or
 * started, a hosted one through its host's `stop_system` or `restart_system`. A process that won't start or stop is
 * logged, not refused: the instance is off (or on) either way.
 */
export async function switchInstance(hub: SwitchInstanceDeps, data: { readonly system: SystemName; readonly instance: InstanceName; readonly on: boolean }, by: ActorId): Promise<InstanceRecord> {
  const ref = { system: data.system, instance: data.instance };
  const { record, changed } = await hub.link.admin.switchInstance(ref, data.on, by);
  if (!changed) return record;
  try {
    if (record.host !== undefined) {
      await hostCall(hub, record.host, data.on ? 'restart_system' : 'stop_system', { system: data.system, ...(data.instance === MAIN_INSTANCE ? {} : { instance: data.instance }), ...(data.on ? { reason: 'turned on by an admin' } : {}) }, by);
    } else if (record.installed !== undefined) {
      const replicas = (await hub.link.supervisor.list()).filter((one) => one.name === data.system && one.replicaOf === data.instance).map((one) => one.instance);
      for (const instance of [data.instance, ...replicas]) {
        if (data.on) await hub.link.supervisor.start(data.system, instance); else await hub.link.supervisor.stop(data.system, 'shutdown', instance);
      }
    }
  } catch (error) {
    hub.log.warn('instance.switch.process.failed', { system: data.system, instance: data.instance, on: data.on, error: messageOf(error) });
  }
  return record;
}

/**
 * Build 9: where a new instance of a fleet system comes from: the source an installed instance of it was installed
 * from (so the fleet runs one version), else its folder among the bundled systems (`FNLOOM_BUNDLED_SYSTEMS`).
 */
export async function addSource(
  hub: { readonly settings: { readonly packagingEnv: Pick<PackagingEnv, 'FNLOOM_BUNDLED_SYSTEMS'> }; readonly link: { readonly supervisor: Pick<Supervisor, 'list'> }; readonly capabilities?: Pick<Capabilities, 'has'> },
  system: SystemName,
): Promise<InstallSource> {
  const sibling = (await hub.link.supervisor.list()).find((installed) => installed.name === system);
  if (sibling !== undefined) return sibling.source;
  const folder = join(bundledSystemsDir(hub.settings.packagingEnv.FNLOOM_BUNDLED_SYSTEMS), system);
  const found = await stat(join(folder, 'system.json')).then(() => true, () => false);
  if (found) return { path: folder };
  // one an extension package carries (Pro, Enterprise): only while its capability is on
  const carried = extensionSystems.get(system);
  if (carried === undefined) throw reject(404, 'NOT_BUNDLED', `${system} is not a bundled system, and no instance of it is installed here`);
  if (carried.capability !== undefined && hub.capabilities?.has(carried.capability) !== true) {
    throw reject(403, 'EDITION_NEEDED', `${system} needs ${carried.capability}, which this hub's edition doesn't include. Add the license that turns it on in Settings › License.`);
  }
  return { path: carried.dir };
}

/**
 * The source an install asked for, as the supervisor takes it: a system an extension package carries is looked up by
 * its name and installed from its folder only while its capability is on; a plain path into a carried system's folder
 * is refused (so the capability can't be gone around), every other source passes as given.
 */
export async function installSource(hub: { readonly capabilities?: Pick<Capabilities, 'has'> }, source: InstallRequestSource): Promise<InstallSource> {
  if ('carried' in source) {
    const carried = extensionSystems.get(source.carried);
    if (carried === undefined) throw reject(404, 'NOT_CARRIED', `no installed extension package carries ${source.carried}`);
    if (carried.capability !== undefined && hub.capabilities?.has(carried.capability) !== true) {
      throw reject(403, 'EDITION_NEEDED', `${source.carried} needs ${carried.capability}, which this hub's edition doesn't include. Add the license that turns it on in Settings › License.`);
    }
    return { path: carried.dir };
  }
  if ('path' in source) {
    const asked = await realpath(resolve(source.path)).catch(() => resolve(source.path));
    for (const carried of extensionSystems.list()) {
      const dir = await realpath(carried.dir).catch(() => resolve(carried.dir));
      const inside = relative(dir, asked);
      if (inside === '' || (!inside.startsWith('..') && !isAbsolute(inside))) {
        throw reject(403, 'CARRIED_BY_PATH', `${carried.name} comes with an extension package: install it by name ({ carried: '${carried.name}' }), not by its folder`);
      }
    }
  }
  return source;
}

/**
 * An edit (`ProviderEdit`) with every key left out filled from the provider saved for its kind, in memory only; a key
 * with nothing to keep is refused (422) in words.
 */
async function filledProvider(hub: Pick<HubServices, 'api' | 'store'>, data: ProviderEdit): Promise<{ input: ProviderInput; existing: ProviderRecord | undefined }> {
  const existing = (await providerRecords(hub)).find((p) => p.config.provider === data.provider);
  try {
    return { input: await fillProviderKeys(data, existing?.config, (id) => hub.api.secrets.reveal(id)), existing };
  } catch (error) {
    if (error instanceof ProviderKeyNeeded) throw reject(422, 'PROVIDER_KEY_NEEDED', error.message);
    throw error;
  }
}

/** The admin operations on the hub's services. */
export function adminOperations(hub: HubServices): AdminOperations {
  const { store, catalog, execution, bus, link } = hub;
  const people = new PeopleRules({ store, capabilities: hub.capabilities });

  return {
    configure_provider: async (data, by) => {
      // a key left out keeps the saved one: it is sealed again with the rest, and the old secrets removed
      const { input, existing } = await filledProvider(hub, data);
      const config = await sealProvider(hub, input, by);
      if (existing === undefined) {
        await store.table('providers').insert({ id: mintId('provider'), config, createdAt: hub.clock() });
      } else {
        await store.table('providers').update(existing.id, { config });
        for (const secret of secretsOf(existing.config)) { await hub.api.secrets.remove(secret); }
      }
      await execution.providers.reload();
      bus.publish('capabilities.changed', {});
      hub.log.info('provider.configured', { provider: data.provider, user: by });
      return { models: modelsOf(await execution.llm.models(), data.provider) };
    },
    test_provider: async (data, by) => {
      // a key left out is the saved one, revealed for this test only and never sent back
      const { input } = await filledProvider(hub, data);
      const result = await testProvider(input, { ollamaCap: hub.settings.contextorEnv.FNLOOM_OLLAMA_DEFAULT_CTX });
      hub.log.info('provider.tested', { provider: data.provider, ok: result.ok, problem: result.problem, user: by });
      return result;
    },
    set_model_category: async (data) => {
      const existing = await firstRow(store.table('modelCategories'), { where: { name: data.name } }, () => true);
      const id = data.id ?? existing?.id ?? mintId('modelCategory');
      await store.table('modelCategories').put({ ...data, id });
      return { id };
    },
    set_budget: async (data, by) => {
      await people.onlyOwn(scopeActors(data.target));
      const id = data.id ?? mintId('budget');
      await store.table('budgets').put({ ...compact(data), id, setBy: by });
      hub.log.info('budget.set', { budget: id, scope: data.target.scope, maxCost: data.maxCost, user: by });
      return { id };
    },
    set_priority: async (data, by) => {
      await people.onlyOwn(scopeActors(data.target));
      const id = data.id ?? mintId('priorityRule');
      await store.table('priorityRules').put({ ...compact(data), id, setBy: by });
      return { id };
    },
    set_policy: async (data, by) => {
      await people.onlyOwn(policyActors(data));
      const id = data.id ?? mintId('policy');
      const previous = data.id === undefined ? undefined : await store.table('policies').get(data.id);
      // a fn or glob in the model's tools' spelling (`hub__forget`, `fs__*`) is kept as the hub names fns, so it matches
      const target = data.target.fn === undefined ? data.target : { ...data.target, fn: slashedName(data.target.fn) };
      await store.table('policies').put({ ...compact({ ...data, target }), id, createdBy: previous?.createdBy ?? by, createdAt: previous?.createdAt ?? hub.clock() });
      hub.log.info('policy.set', { policy: id, effect: data.decision.effect, user: by });
      return { id };
    },
    set_actor_setting: async (data, by) => {
      const system = SystemName.parse(splitName(data.setting).system);
      const decl = (await catalog.entries('settings')).find((s) => s.name === data.setting)?.decl;
      if (decl === undefined) { throw reject(404, 'SETTING_NOT_FOUND', `no setting ${data.setting}`); }
      const actor = await store.table('actors').get(data.actor);
      if (actor === undefined || !decl.appliesTo.includes(actor.kind)) { throw reject(422, 'SETTING_NOT_FOR_ACTOR', `${data.setting} doesn't apply to this actor`); }
      await people.onlyOwn([actor.id]);
      const problems = await catalog.check(system, decl.type, data.value);
      if (problems.length > 0) { throw reject(422, 'SETTING_INVALID', problems.join('; ')); }
      await store.table('actorSettings').put({ setting: data.setting, actor: data.actor, value: data.value, setBy: by, updatedAt: hub.clock() });
      return { ok: true };
    },
    set_sign_in_limits: async (data, by) => {
      await store.table('hubOptions').put({ key: SIGN_IN_LIMITS_OPTION, value: data, setBy: by, updatedAt: hub.clock() });
      hub.log.info('sign-in.limits.set', { ...data, by });
      return data;
    },
    set_proxy_trust: async (data, by) => {
      await store.table('hubOptions').put({ key: PROXY_TRUST_OPTION, value: data, setBy: by, updatedAt: hub.clock() });
      hub.log.info('proxy-trust.set', { proxies: data.proxies, by });
      return data;
    },
    remove_rule: async (data, by) => {
      const removed = await (() => {
        switch (data.kind) {
          case 'budget': return store.table('budgets').remove(data.id);
          case 'priority': return store.table('priorityRules').remove(data.id);
          case 'policy': return store.table('policies').remove(data.id);
          case 'category': return store.table('modelCategories').remove(data.id);
          case 'provider': return store.table('providers').remove(data.id);
        }
      })();
      if (removed) { bus.publish('capabilities.changed', {}); }
      hub.log.info('rule.removed', { kind: data.kind, id: data.id, removed, user: by });
      return { ok: removed };
    },
    approve_pairing: async (data, by) => {
      if (!data.approve) {
        await link.pairing.reject(data.pairing, by);
        hub.log.info('pairing.rejected', { pairing: data.pairing, user: by });
        return {};
      }
      // a placement its store doesn't accept is refused before it pairs: by the store it said it keeps while waiting,
      // and by its contract when the hub knows it
      const asked = data.store === undefined ? undefined : await link.pairing.get(data.pairing);
      if (asked !== undefined && data.store !== undefined) {
        const problems = asked.store === undefined ? [] : storePlacementProblems(asked.store, data.store);
        if (problems.length > 0) throw reject(422, 'STORE_PLACEMENT', problems.join(' '));
        await link.stores.check(asked.name, data.store);
      }
      const record = await link.pairing.approve(data.pairing, by, compact({ instance: data.instance, config: data.config, autoPair: data.autoPair }));
      if (data.store !== undefined) await link.stores.place(record, data.store, by);
      hub.log.info('pairing.approved', { pairing: data.pairing, system: record.system, instance: record.instance, user: by });
      return { system: record.system };
    },
    create_pairing_token: (data, by) => link.pairing.createToken({ ...compact(data), by }),
    configure_system: async (data, by) => {
      await knownSystem(hub, data.system);
      const result = await link.config.set(data.system, data.config, by, data.instance);
      hub.log.info('system.configured', { system: data.system, instance: data.instance, user: by, ok: 'version' in result });
      return result;
    },
    enable_system: async ({ system: name, ...change }, by) => {
      await knownSystem(hub, name);
      const enabled = await link.admin.setEnabled(name, compact(change), by);
      bus.publish('capabilities.changed', {});
      hub.log.info('system.enabled', { system: name, ...enabled, user: by });
      return { enabled };
    },
    switch_item: async (data, by) => {
      await knownSystem(hub, SystemName.parse(splitName(data.name).system));
      const switched = await link.admin.switchItem(data, by);
      bus.publish('capabilities.changed', {});
      return switched;
    },
    remove_system: async (data, by) => {
      await knownSystem(hub, data.system);
      const removed = await link.admin.remove(data.system, by, data.keepStore ?? true);
      hub.log.info('system.removed', { system: data.system, fns: removed.fnsUnavailable, user: by });
      return removed;
    },
    install_system: async (data, by) => {
      refuseSecretRefs(data.config);
      const source = await installSource(hub, data.source);
      const installed = await link.supervisor.install({ ...compact(data), source, by });
      hub.log.info('system.installed', { system: installed.name, version: installed.version, user: by });
      return { name: installed.name };
    },
    // a hosted instance (installed from the chat) is started, stopped and restarted by its host's fns, as the admin
    start_system: async (data, by) => {
      await refuseOff(hub, data.system, data.instance);
      const hosted = await viaHost(hub, data, 'restart_system', by, 'started from the Systems page');
      if (hosted !== undefined) return hosted;
      await link.supervisor.start(data.system, data.instance);
      return { ok: true };
    },
    stop_system: async (data, by) => {
      const hosted = await viaHost(hub, data, 'stop_system', by);
      if (hosted !== undefined) return hosted;
      await link.supervisor.stop(data.system, 'shutdown', data.instance);
      return { ok: true };
    },
    restart_system: async (data, by) => {
      await refuseOff(hub, data.system, data.instance);
      const hosted = await viaHost(hub, data, 'restart_system', by, data.reason);
      if (hosted !== undefined) return hosted;
      await link.supervisor.stop(data.system, 'restart', data.instance);
      await link.supervisor.start(data.system, data.instance);
      hub.log.info('system.restarted', { system: data.system, instance: data.instance ?? null, by, reason: data.reason });
      return { ok: true };
    },
    upgrade_system: (data) => link.supervisor.upgrade(data.system, data.version),
    set_model_role: async (data, by) => {
      const view = await hub.models.roles.set(data, by);
      hub.log.info('model.role.chosen', { role: data.role, user: by, usable: view.resolved !== undefined && 'model' in view.resolved });
      return view;
    },
    clear_model_role: (data, by) => hub.models.roles.clear(data.role, by),
    set_model_limits: (data, by) => hub.contextor.limits.set(data.model, data.limits, by),
    create_mcp: (data, by) => hub.mcp.registry.create(data, by),
    update_mcp: async ({ mcp, ...change }, by) => hub.mcp.registry.update(mcp, compact(change), by),
    rotate_mcp_secret: (data, by) => hub.mcp.registry.rotate(data.mcp, by),
    delete_mcp: async (data, by) => ({ ok: await hub.mcp.registry.remove(data.mcp, by) }),
    preview_mcp: (data) => hub.mcp.scopes.preview(data.rules),
    install_package: async (data, by) => {
      refuseSecretRefs(data.config);
      const ref = await link.packages.installZip({ ...compact({ instance: data.instance, config: data.config, data: data.data, autoStart: data.autoStart, store: data.store }), zip: data.zip, by });
      hub.log.info('package.installed', { system: ref.system, instance: ref.instance, user: by });
      return ref;
    },
    add_instance: async (data, by) => {
      const taken = await store.table('instances').get({ system: data.system, instance: data.instance });
      if (taken !== undefined && taken.status !== 'removed') throw reject(409, 'INSTANCE_TAKEN', `${data.system} already has an instance named ${data.instance}`);
      refuseSecretRefs(data.config);
      // the contract is known once any instance has connected: check the config now rather than at its first start
      const manifest = await catalog.manifest(data.system);
      const problems = manifest === undefined ? [] : await catalog.check(data.system, manifest.config, data.config);
      if (problems.length > 0) throw reject(422, 'CONFIG_INVALID', problems.join('; '));
      const installed = await link.supervisor.install({
        source: await addSource(hub, data.system), system: data.system, instance: data.instance, config: data.config, description: data.description, fleet: true, by,
        ...(data.store === undefined ? {} : { store: data.store }),
      });
      hub.log.info('instance.added', { system: installed.name, instance: installed.instance, user: by });
      return { system: installed.name, instance: installed.instance };
    },
    remove_instance: async (data, by) => {
      await link.packages.removeInstance({ system: data.system, instance: data.instance }, by, data.keepStore ?? true);
      return { ok: true };
    },
    suggest_decision_set: (data, by) => hub.chat.suggestions.set(data, by),
    search_decision_set: (data, by) => hub.fns.decisions.set(data.item, data.value, by),
    auto_pair_revoke: async (data, by) => ({ ok: await link.autoPairs.revoke(data.id, by) }),
    system_store_move: (data, by) => storeOps(hub).move(data, by),
    system_store_move_answer: async (data, by) => {
      const move = await storeOps(hub).answer(data);
      hub.log.info('store.move.answered', { system: data.system, answer: data.answer, user: by });
      return move;
    },
    system_store_backup_delete: (data, by) => storeOps(hub).backupDelete(data, by),
    system_reimport: async (data) => {
      await knownSystem(hub, data.system);
      return link.admin.reimport(data.system);
    },
    export_system_data: async (data, by) => {
      const ref = await link.packages.exportData({ ref: { system: data.system, instance: data.instance }, withSecrets: data.withSecrets ?? false, by });
      return { ...ref, url: await hub.api.content.presignDownload(ref, dataExportFileName(data)) };
    },
    // an admin's per-agent switch and order of one injected item, kept until switched back to the default
    ctx_injection_set: async (data, by) => {
      const view = await setInjection(injectionDeps(hub), data, by);
      bus.publish('capabilities.changed', {});
      hub.log.info('injection.set', { agent: data.agent, context: data.context, on: view.on, order: view.order, user: by });
      return view;
    },
    // context as questions: the same operations the Context page's Review runs
    ctx_reextract: (data, by) => hub.resources.questions.review.reextract(data, { actor: by, admin: true }, AbortSignal.timeout(REEXTRACT_WAIT)),
    ctx_new_status_set: (data, by) => hub.resources.questions.review.setNewContextStatus(data.value, { actor: by, admin: true }),
    // the plan agent's settings: saved (or reset), and the agent declared again with them (a new version)
    plan_agent_set: (data, by) => hub.resources.questions.planAgent.set(data, by),

  };
}
