/**
 * The vault on the hub store (`vault/index.ts`): entries in `vaultEntries`, values per scope in `vaultValues` (a
 * secret's sealed in `secrets` by the hub's `SecretBox`), the audit in `vaultUses`, and every secret value held in the
 * guard from the moment the hub starts (`load`) and on every set, rotate, clear and remove.
 *
 * The rules:
 * - **use** (a `ShareRule`): whose runs may use the entry without seeing it; admins always may.
 * - **change**: who may set the shared and group values. A shared secret's value is set by an admin only; a person
 *   always sets their own value when `per` allows one.
 * - **see**: who may read a non-secret's value. A secret is never read on the web except through the audited reveal:
 *   an admin (not while acting as someone) for any value, a person for their own.
 * - An entry's owner (whoever declared it) or an admin changes its rules and words; widening `hosts`, or `use` to
 *   everyone, is an admin's change.
 * - A run's value is the person's own, else a group's they are in, else the shared one, as `per` allows.
 */
import { reject } from '@ayepi/core';
import type { Logger } from '@ayepi/log';
import {
  hostAllowed, mintId, placeholdersIn, vaultLast4, vaultPlaceholder, vaultScopeKey, vaultScopeOf, VaultEntry as VaultEntrySchema, Json,
  type ActorId, type GinTypeDef, type SecretId, type IdRandom, type NotificationLink, type QualifiedName, type Run, type ShareRule, type VaultClear,
  type VaultDeclare, type VaultEntry, type VaultEntryView, type VaultHostDecide, type VaultHostRequest, type VaultList, type VaultListQuery, type VaultName, type VaultNeed, type VaultNeedState, type VaultReadAnswer,
  type VaultScope, type VaultSet, type VaultShare, type VaultTarget, type VaultUse, type VaultUseAction, type VaultUsesPage, type VaultUsesQuery, type VaultValue, type VaultValueState,
} from '@fnloom/core';
import type { SecretVault } from '../api/index.ts';
import type { Resealed } from '../api/secrets.ts';
import { letsIn } from '../access/scope.ts';
import type { NotificationInput } from '../chat/index.ts';
import type { EventBus, HubEvents } from '../bus.ts';
import type { HubStore } from '../store/index.ts';
import type { PeopleRules } from '../access/people.ts';
import { activeAdmins } from '../api/events.ts';
import { allRows, rows } from '../store/rows.ts';
import { actingAs } from '../store/acting.ts';
import type { VaultEnv } from './env.ts';
import type { VaultGuard } from './guard.ts';
import { VaultRefused, type VaultAsker, type VaultDeclarer, type VaultFn, type VaultRead, type VaultService } from './index.ts';

/** One day. */
const DAY = 86_400_000;
/** How many old audit rows one delete of the sweep takes at most. */
const SWEEP_STEP = 10_000;
/** The text type a need without one has. */
const TEXT: GinTypeDef = { name: 'text' };
/** Nobody beyond the owner (and admins). */
const PRIVATE: ShareRule = { visibility: 'private', with: [] };
const PUBLIC: ShareRule = { visibility: 'public', with: [] };

/** What the vault uses. */
export interface VaultDeps {
  readonly store: HubStore;
  /**
   * One person or several (`access/people.ts`): naming anyone but the owner, or a group, needs its capability. Absent
   * (a test), no such rule.
   */
  readonly people?: Pick<PeopleRules, 'onlyOwn' | 'severalPeople'>;

  readonly secrets: () => SecretVault & { reseal?: () => Promise<Resealed> };
  readonly guard: VaultGuard;
  readonly clock: () => number;
  readonly log: Logger;
  readonly bus: EventBus;
  readonly settings: VaultEnv;
  /** The hub's own actor: the owner of entries systems declare. */
  readonly hubActor: ActorId;
  /** Check a value against a gin type; the problems, empty when it fits. */
  readonly check: (type: GinTypeDef, value: unknown) => Promise<string[]>;
  /** Tell someone something (the inbox). */
  readonly notify: (input: NotificationInput) => Promise<unknown>;
  /** Mark the open inbox items with this key answered (`Allowed`, `Refused`), for everyone who got one. */
  readonly resolveNotices?: (key: string, outcome: string) => Promise<void>;
  readonly random?: IdRandom;
}

/** The inbox key of the question whether a host may have an entry's value. */
function hostKey(entry: string, host: string): string {
  return `vault:${entry}:host:${host}`;
}

/** A stable text for a gin type, to compare two needs' types. */
function typeKey(type: GinTypeDef): string {
  const sorted = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sorted);
    if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, sorted(item)]));
    return value;
  };
  return JSON.stringify(sorted(type));
}

/** The props an obj type names. */
function propsOf(type: GinTypeDef): string[] {
  const props: unknown = Reflect.get(type, 'props');
  return props !== null && typeof props === 'object' ? Object.keys(props) : [];
}

/** A type in words, for a problem ("a text", "an obj"). */
function typeWords(type: GinTypeDef): string {
  return type.name === 'text' ? 'a text' : type.name === 'obj' ? `an object { ${propsOf(type).join(', ')} }` : `a ${type.name}`;
}

/** The claim a stored value holds in the guard. */
function claimOf(entry: string, scope: string): string {
  return `${entry}@${scope}`;
}

/** The guard's claim on a value being set, until its transaction commits and it takes the claim's place. */
function nextClaim(claim: string): string {
  return `${claim}#next`;
}

/** What the auditable event `vault.used` carries: an audit row without a value's last four. */
type VaultUseTold = HubEvents['vault.used']['use'];

/** Whether a rule widens another (lets more people in). */
function widens(next: ShareRule, before: ShareRule): boolean {
  if (next.visibility === 'public') return before.visibility !== 'public';
  if (next.visibility === 'shared') return before.visibility === 'private' || (before.visibility === 'shared' && next.with.some((who) => !before.with.includes(who)));
  return false;
}

/** The vault on the store. */
export class StoreVaultService implements VaultService {
  readonly guard: VaultGuard;
  readonly #deps: VaultDeps;
  /** Runs that already wrote a `use` row per entry, so a run's many reads write one. */
  readonly #used = new Set<string>();
  /** People already told a fn waits for their own value, per entry. */
  readonly #told = new Set<string>();

  constructor(deps: VaultDeps) {
    this.#deps = deps;
    this.guard = deps.guard;
  }

  // ─── Start ──────────────────────────────────────────────────────────────────

  async load(): Promise<void> {
    const { store, log } = this.#deps;
    const secrets = this.#deps.secrets();
    if (secrets.reseal !== undefined) {
      const done = await secrets.reseal();
      if (done.resealed > 0 || done.unopened > 0) log.info('vault.keys.resealed', { resealed: done.resealed, unopened: done.unopened });
    }
    let held = 0;
    // every sealed value is held by the guard, by design; read page by page so the rows themselves aren't all held too
    for await (const value of rows(store.table('vaultValues'))) {
      if (value.sealed === undefined) continue;
      const plain = await this.#open(value);
      if (plain === undefined) { log.warn('vault.value.unopened', { entry: value.entry, scope: value.scope }); continue; }
      this.#hold(value.entry, value.scope, plain);
      held++;
    }
    log.info('vault.loaded', { values: held, held: this.guard.size });
  }

  async asker(actor: ActorId, options: { readonly actingAs?: boolean } = {}): Promise<VaultAsker> {
    const { store } = this.#deps;
    const [person, memberships] = await Promise.all([store.table('actors').get(actor), allRows(store.table('memberships'), { where: { user: actor } })]);
    return { actor, admin: person?.kind === 'user' && person.role === 'admin', groups: new Set(memberships.map((m) => m.group)), ...(options.actingAs === true ? { actingAs: true } : {}) };
  }

  // ─── Rules ──────────────────────────────────────────────────────────────────

  #mayUse(entry: VaultEntry, asker: VaultAsker): boolean {
    return asker.admin || letsIn({ owner: entry.owner, ...entry.use }, asker.actor, asker.groups);
  }

  #mayChange(entry: VaultEntry, asker: VaultAsker): boolean {
    if (asker.admin) return true;
    // a shared secret's value is an admin's to set
    if (entry.secret) return false;
    return letsIn({ owner: entry.owner, ...entry.change }, asker.actor, asker.groups);
  }

  #mayManage(entry: VaultEntry, asker: VaultAsker): boolean {
    return asker.admin || entry.owner === asker.actor;
  }

  #maySee(entry: VaultEntry, asker: VaultAsker): boolean {
    if (entry.secret) return false;
    return asker.admin || letsIn({ owner: entry.owner, ...entry.see }, asker.actor, asker.groups);
  }

  /** Whether the asker sees the entry at all: they may use, change, manage it, or it is public to use. */
  #visible(entry: VaultEntry, asker: VaultAsker): boolean {
    return asker.admin || entry.owner === asker.actor || this.#mayUse(entry, asker) || letsIn({ owner: entry.owner, ...entry.change }, asker.actor, asker.groups);
  }

  // ─── Reading ────────────────────────────────────────────────────────────────

  async entry(name: VaultName): Promise<VaultEntry | undefined> {
    return this.#deps.store.table('vaultEntries').get(name);
  }

  async #entryOr404(name: VaultName): Promise<VaultEntry> {
    const entry = await this.entry(name);
    if (entry === undefined) throw reject(404, 'VAULT_NOT_FOUND', `There is no vault entry ${name}.`);
    return entry;
  }

  async #values(entry: string): Promise<VaultValue[]> {
    return allRows(this.#deps.store.table('vaultValues'), { where: { entry } });
  }

  /** The value a person's runs would use, and where it came from. */
  #resolve(entry: VaultEntry, values: readonly VaultValue[], person: VaultAsker | undefined): { value: VaultValue; from: 'person' | 'group' | 'hub' } | undefined {
    const byScope = new Map(values.map((value) => [value.scope, value]));
    if (person !== undefined && entry.per !== 'shared') {
      const own = byScope.get(vaultScopeKey({ kind: 'person', person: person.actor }));
      if (own !== undefined) return { value: own, from: 'person' };
    }
    if (person !== undefined) {
      const group = [...person.groups].sort().map((id) => byScope.get(vaultScopeKey({ kind: 'group', group: id }))).find((value) => value !== undefined);
      if (group !== undefined) return { value: group, from: 'group' };
    }
    if (entry.per !== 'person') {
      const hub = byScope.get('hub');
      if (hub !== undefined) return { value: hub, from: 'hub' };
    }
    return undefined;
  }

  #state(entry: VaultEntry, value: VaultValue | undefined, showValue: boolean): VaultValueState {
    if (value === undefined) return { set: false };
    return {
      set: true, setAt: value.setAt, setBy: value.setBy, version: value.version,
      ...(entry.secret && value.last4 !== undefined ? { last4: value.last4 } : {}),
      ...(!entry.secret && showValue && value.value !== undefined ? { value: value.value } : {}),
    };
  }

  async #view(entry: VaultEntry, asker: VaultAsker, values?: readonly VaultValue[]): Promise<VaultEntryView> {
    const { store, clock } = this.#deps;
    const all = values ?? await this.#values(entry.name);
    const hub = all.find((value) => value.scope === 'hub');
    const mineKey = vaultScopeKey({ kind: 'person', person: asker.actor });
    const mine = all.find((value) => value.scope === mineKey);
    const mayUse = this.#mayUse(entry, asker);
    const mayManage = this.#mayManage(entry, asker);
    const resolved = this.#resolve(entry, all, asker);
    const owner = await store.table('actors').get(entry.owner);
    const lastUse = (await store.table('vaultUses').find({ where: { entry: entry.name, action: 'use' }, order: [['at', 'desc']], limit: 1 })).items[0];
    const due = entry.rotateEvery !== undefined && all.some((value) => value.setAt + (entry.rotateEvery ?? 0) * DAY < clock());
    // last4 of the shared value: those who may use or change it
    const shownShared = mayUse || mayManage || asker.admin;
    const sharedState = this.#state(entry, hub, this.#maySee(entry, asker));
    const { createdAt: _created, ...rest } = entry;
    return {
      ...rest,
      ...(owner === undefined ? {} : { ownerName: owner.name }),
      shared: shownShared ? sharedState : { set: sharedState.set },
      ...(entry.per === 'shared' ? {} : { mine: this.#state(entry, mine, true) }),
      groups: mayManage ? all.filter((value) => value.scope.startsWith('group:')).length : 0,
      people: mayManage ? all.filter((value) => value.scope.startsWith('person:')).length : 0,
      resolves: resolved?.from ?? 'none',
      pending: resolved === undefined,
      mayUse,
      mayChange: this.#mayChange(entry, asker),
      mayManage,
      mayReveal: asker.admin && asker.actingAs !== true,
      ...(lastUse === undefined || !(mayManage || asker.admin) ? {} : { lastUsed: lastUse.at }),
      rotationDue: due,
      placeholder: vaultPlaceholder(entry.name),
      // who may see and change it is the manager's business; others see only that they may use it
      ...(mayManage ? {} : { see: PRIVATE, change: PRIVATE, use: mayUse ? entry.use : PRIVATE, origin: { fns: entry.origin.fns, systems: entry.origin.systems, people: [] } }),
    };
  }

  async list(query: VaultListQuery, asker: VaultAsker): Promise<VaultList> {
    const { store } = this.#deps;
    // read for the asker (`store/acting.ts`): a database that keeps rows apart by person returns only theirs
    let entries = (await actingAs({ actor: asker.actor, admin: asker.admin }, () => allRows(store.table('vaultEntries')))).filter((entry) => this.#visible(entry, asker));
    if (query.fn !== undefined) {
      const fn = query.fn;
      entries = entries.filter((entry) => entry.origin.fns.includes(fn));
    }
    if (query.text !== undefined && query.text.trim() !== '') {
      const words = query.text.toLowerCase();
      entries = entries.filter((entry) => `${entry.name} ${entry.label} ${entry.description}`.toLowerCase().includes(words));
    }
    const views = await Promise.all(entries.map((entry) => this.#view(entry, asker)));
    // waiting: no value their runs would use, and they are the one who can give it one
    const waits = (view: VaultEntryView): boolean => view.pending && (view.mayChange || view.per !== 'shared');
    let shown = views;
    if (query.filter === 'pending') shown = views.filter(waits);
    if (query.filter === 'mine') shown = views.filter((view) => view.owner === asker.actor || view.mine?.set === true);
    shown.sort((a, b) => Number(waits(b)) - Number(waits(a)) || a.name.localeCompare(b.name));
    return { entries: shown, waiting: views.filter(waits).length };
  }

  async get(name: VaultName, asker: VaultAsker): Promise<VaultEntryView> {
    const entry = await this.#entryOr404(name);
    if (!this.#visible(entry, asker)) throw reject(404, 'VAULT_NOT_FOUND', `There is no vault entry ${name}.`);
    return this.#view(entry, asker);
  }

  // ─── Declaring ──────────────────────────────────────────────────────────────

  async needProblems(needs: readonly VaultNeed[]): Promise<string[]> {
    const problems: string[] = [];
    for (const need of needs) {
      const entry = await this.entry(need.name);
      if (entry === undefined) continue;
      const type = need.type ?? TEXT;
      if (typeKey(type) !== typeKey(entry.type)) problems.push(`The vault entry \`${need.name}\` is ${typeWords(entry.type)}, but this reads it as ${typeWords(type)}: use its type, or another name.`);
      if ((need.secret ?? true) !== entry.secret) problems.push(`The vault entry \`${need.name}\` is ${entry.secret ? 'a secret' : 'not a secret'}; declare it the same way.`);
    }
    return problems;
  }

  async declare(input: VaultDeclare, asker: VaultAsker, by: VaultDeclarer = { person: asker.actor }): Promise<VaultEntryView> {
    const problems = await this.needProblems([input]);
    if (problems.length > 0) throw reject(400, 'VAULT_TYPE_CLASH', problems.join(' '));
    const secret = input.secret ?? true;
    if (secret && input.value !== undefined) throw reject(400, 'VAULT_SECRET_VALUE', `A secret's value is never declared with it: set ${input.name} on its set form, where it is sealed.`);
    const entry = await this.#ensure(input, by, asker);
    if (input.value !== undefined && (await this.#values(entry.name)).every((value) => value.scope !== 'hub')) {
      return this.set({ name: entry.name, target: 'shared', value: input.value }, asker);
    }
    return this.#view(entry, asker);
  }

  async ensureNeeds(needs: readonly VaultNeed[], by: VaultDeclarer): Promise<void> {
    const owner = 'person' in by ? by.person : by.owner;
    const asker = await this.asker(owner);
    for (const need of needs) {
      if ((await this.needProblems([need])).length > 0) continue;
      await this.#ensure(need, by, asker);
    }
  }

  /** Make an entry (pending) or add the declarer to an existing one's origin; new hosts on an existing secret need an admin. */
  async #ensure(need: VaultNeed, by: VaultDeclarer, asker: VaultAsker): Promise<VaultEntry> {
    const { store, clock, hubActor } = this.#deps;
    const table = store.table('vaultEntries');
    const existing = await table.get(need.name);
    const now = clock();
    if (existing !== undefined) {
      const origin = {
        fns: 'fn' in by && !existing.origin.fns.includes(by.fn) ? [...existing.origin.fns, by.fn] : existing.origin.fns,
        systems: 'system' in by && !existing.origin.systems.includes(by.system) ? [...existing.origin.systems, by.system] : existing.origin.systems,
        people: 'person' in by && !existing.origin.people.includes(by.person) ? [...existing.origin.people, by.person] : existing.origin.people,
      };
      // a new host for a secret is an admin's to add; anyone else's waits for an admin's approval in the
      // inbox, and the fn waits with it (`#hostWait`); a host already asked for, or refused, is not asked again
      const newHosts = [...new Set((need.hosts ?? []).map((host) => host.toLowerCase()))].filter((host) => !existing.hosts.includes(host));
      const hosts = newHosts.length > 0 && asker.admin ? [...existing.hosts, ...newHosts] : existing.hosts;
      const before = existing.hostRequests ?? [];
      const asked = asker.admin || !existing.secret ? [] : newHosts.filter((host) => !before.some((request) => request.host === host));
      const requests = [
        ...before.filter((request) => !hosts.includes(request.host)),
        ...asked.map((host): VaultHostRequest => ({ host, status: 'pending', ...('fn' in by ? { fn: by.fn } : {}), by: asker.actor, at: now })),
      ];
      for (const host of asked) {
        this.#deps.log.info('vault.host.asked', { entry: existing.name, host, fn: 'fn' in by ? by.fn : null });
        await this.#askForHost(existing, host, 'fn' in by ? by.fn : undefined, asker.actor);
      }
      const changed = JSON.stringify(origin) !== JSON.stringify(existing.origin) || hosts.length !== existing.hosts.length || requests.length !== before.length || asked.length > 0;
      return changed ? await table.update(need.name, { origin, hosts, hostRequests: requests, updatedAt: now }) : existing;
    }
    const secret = need.secret ?? true;
    const system = 'system' in by;
    const owner = system ? hubActor : 'person' in by ? by.person : by.owner;
    const entry: VaultEntry = VaultEntrySchema.parse({
      name: need.name,
      label: need.label ?? need.name.replace(/_/g, ' '),
      description: need.description ?? '',
      type: need.type ?? TEXT,
      secret,
      per: need.per ?? 'shared',
      hosts: (need.hosts ?? []).map((host) => host.toLowerCase()),
      owner,
      // a system's entry is everyone's to use; a person's is theirs until they (or an admin) share it
      use: system ? PUBLIC : PRIVATE,
      change: PRIVATE,
      see: secret ? PRIVATE : system ? PUBLIC : PRIVATE,
      origin: { fns: 'fn' in by ? [by.fn] : [], systems: system ? [by.system] : [], people: 'person' in by ? [by.person] : [] },
      createdAt: now,
      updatedAt: now,
    });
    await table.insert(entry);
    await this.#audit({ entry: entry.name, action: 'declare', actor: 'person' in by ? by.person : by.owner, ...('fn' in by ? { fn: by.fn } : {}), ...(system ? { system: by.system } : {}) });
    this.#deps.log.info('vault.declared', { entry: entry.name, secret, per: entry.per, by: 'fn' in by ? by.fn : system ? by.system : 'person' });
    await this.#askForValue(entry);
    return entry;
  }

  /** A new entry with no shared value: the people who may set it are asked (one item each, replaced while unread). */
  async #askForValue(entry: VaultEntry): Promise<void> {
    if (entry.per === 'person') return;
    const needer = entry.origin.fns[0] ?? entry.origin.systems[0];
    const title = needer === undefined ? `${entry.name} needs a value` : `${needer} needs ${entry.name}`;
    const body = `${entry.secret ? 'Secret ' : ''}${typeWords(entry.type).replace(/^an? /, '')}${entry.description === '' ? '' : `: ${entry.description}`}`;
    const people = new Set<ActorId>(await this.#admins());
    // a non-secret's owner may set it too
    if (!entry.secret && entry.owner !== this.#deps.hubActor) people.add(entry.owner);
    for (const user of people) await this.#tell({ user, title, body, link: { vault: entry.name, target: 'shared' }, key: `vault:${entry.name}` });
  }

  /** Ask every admin, in the inbox, to allow or refuse a host a person's fn wants to send a secret to. */
  async #askForHost(entry: VaultEntry, host: string, fn: QualifiedName | undefined, by: ActorId): Promise<void> {
    const who = (await this.#deps.store.table('actors').get(by))?.name ?? 'Someone';
    const asking = fn === undefined ? who : `${who}'s ${fn}`;
    const body = `${asking} wants to send ${entry.label} to ${host}. It waits until you allow or refuse it.`;
    for (const user of await this.#admins()) {
      await this.#tell({ user, title: `Allow ${host} for ${entry.name}?`, body, link: { vault: entry.name, target: 'hosts' }, key: hostKey(entry.name, host) });
    }
  }

  async decideHost(input: VaultHostDecide, asker: VaultAsker): Promise<VaultEntryView> {
    const { store, clock, log } = this.#deps;
    if (!asker.admin) throw reject(403, 'VAULT_HOSTS_ADMIN', 'Only an admin allows or refuses a host a secret may be sent to.');
    const entry = await this.#entryOr404(input.name);
    const host = input.host.toLowerCase();
    const before = entry.hostRequests ?? [];
    const request = before.find((item) => item.host === host);
    if (request === undefined && !input.allow) throw reject(404, 'VAULT_NO_HOST_REQUEST', `Nothing asked to send ${entry.name} to ${host}.`);
    const hosts = input.allow && !entry.hosts.includes(host) ? [...entry.hosts, host] : entry.hosts;
    const requests = input.allow
      ? before.filter((item) => item.host !== host)
      : before.map((item) => (item.host === host ? { ...item, status: 'refused' as const, decidedBy: asker.actor } : item));
    const updated = await store.table('vaultEntries').update(entry.name, { hosts, hostRequests: requests, updatedAt: clock() });
    await this.#audit({ entry: entry.name, action: input.allow ? 'host-allowed' : 'host-refused', actor: asker.actor, host, ...(request?.fn === undefined ? {} : { fn: request.fn }) });
    log.info(input.allow ? 'vault.host.allowed' : 'vault.host.refused', { entry: entry.name, host, by: asker.actor });
    await this.#deps.resolveNotices?.(hostKey(entry.name, host), input.allow ? 'Allowed' : 'Refused');
    // the person whose fn asked hears how it went
    if (request !== undefined && request.by !== asker.actor) {
      const fn = request.fn ?? 'Your fn';
      await this.#tell({
        user: request.by, title: input.allow ? `${host} was allowed for ${entry.name}` : `${host} was refused for ${entry.name}`,
        body: input.allow ? `${fn} can send ${entry.label} to ${host} now.` : `An admin refused sending ${entry.label} to ${host}, so ${fn} stays unavailable.`,
        link: { vault: entry.name }, key: `${hostKey(entry.name, host)}:${request.by}`, tone: input.allow ? 'ok' : 'failed',
      });
    }
    return this.#view(updated, asker);
  }

  /**
   * Why a fn waits on an entry's hosts: a host its need names that isn't on the entry's list and that an admin hasn't
   * allowed yet (or refused). Undefined when every host it names is allowed, or nobody asked for one.
   */
  #hostWait(entry: VaultEntry, need: VaultNeed): string | undefined {
    if (!entry.secret) return undefined;
    for (const host of (need.hosts ?? []).map((item) => item.toLowerCase())) {
      if (hostAllowed(entry.hosts, host)) continue;
      const request = (entry.hostRequests ?? []).find((item) => item.host === host);
      if (request?.status === 'pending') return `waiting for an admin to allow ${host} for ${entry.name}`;
      if (request?.status === 'refused') return `an admin refused sending ${entry.name} to ${host}`;
    }
    return undefined;
  }

  async #admins(): Promise<ActorId[]> {
    return activeAdmins(this.#deps.store);
  }

  async #tell(input: { user: ActorId; title: string; body: string; link: NotificationLink; key: string; tone?: 'ok' | 'failed' | 'info' }): Promise<void> {
    try {
      await this.#deps.notify({ user: input.user, reason: 'vault', title: input.title, body: input.body, link: input.link, key: input.key, ...(input.tone === undefined ? {} : { tone: input.tone }) });
    } catch (error) {
      this.#deps.log.warn('vault.notify.failed', { user: input.user, key: input.key }, error);
    }
  }

  /** The unread items asking for a value, marked done once one is set. */
  async #resolveAsks(entry: string, key: string): Promise<void> {
    const { store, bus } = this.#deps;
    for (const row of await allRows(store.table('notifications'), { where: { key, read: false } })) {
      const done = await store.table('notifications').update(row.id, { read: true, resolved: 'Set' });
      bus.publish('notification', { notification: done });
    }
    this.#deps.log.info('vault.asks.resolved', { entry, key });
  }

  // ─── Values ─────────────────────────────────────────────────────────────────

  /** The scope a target names for an asker, refused when the entry's `per` has none, or the asker may not set it. */
  #scopeFor(entry: VaultEntry, target: VaultTarget, asker: VaultAsker, action: 'set' | 'clear' | 'reveal'): VaultScope {
    if (target === 'mine') {
      if (entry.per === 'shared') throw reject(400, 'VAULT_NO_OWN_VALUE', `${entry.name} has one shared value; nobody sets their own.`);
      return { kind: 'person', person: asker.actor };
    }
    if (target === 'shared') {
      if (entry.per === 'person') throw reject(400, 'VAULT_NO_SHARED_VALUE', `${entry.name} is each person's own; there is no shared value.`);
      if (action !== 'reveal' && !this.#mayChange(entry, asker)) {
        throw reject(403, 'VAULT_NOT_ALLOWED', entry.secret ? `Only an admin sets ${entry.name}'s shared value.` : `You may not change ${entry.name}'s shared value.`);
      }
      return { kind: 'hub' };
    }
    if (!asker.admin) throw reject(403, 'VAULT_NOT_ALLOWED', `Only an admin sets a group's value of ${entry.name}.`);
    return { kind: 'group', group: target.group };
  }

  async set(input: VaultSet, asker: VaultAsker): Promise<VaultEntryView> {
    const { store, clock, log } = this.#deps;
    const entry = await this.#entryOr404(input.name);
    if (!this.#visible(entry, asker) && input.target !== 'mine') throw reject(404, 'VAULT_NOT_FOUND', `There is no vault entry ${input.name}.`);
    if (typeof input.target === 'object') await this.#deps.people?.onlyOwn([input.target.group]);
    const scope = this.#scopeFor(entry, input.target, asker, 'set');
    const problems = await this.#deps.check(entry.type, input.value);
    if (problems.length > 0) throw reject(400, 'VAULT_INVALID', `That value doesn't fit ${entry.name} (${typeWords(entry.type)}): ${problems.join('; ')}`);
    const value = Json.parse(input.value);
    const key = vaultScopeKey(scope);
    const claim = claimOf(entry.name, key);
    const last4 = entry.secret ? vaultLast4(value) : undefined;
    // held before it is stored, and the old value kept until the new one has committed: never a moment either isn't
    // masked (the new one under a claim of its own until then)
    if (entry.secret) {
      const weak = this.guard.register(nextClaim(claim), entry.name, value).length;
      if (weak > 0) log.warn('vault.value.weak', { entry: entry.name, scope: key, leaves: weak });
    }
    // one transaction: the sealed value, its row, the old value's sealed row gone, the audit and the entry's time, so two
    // sets at once each take their own version and neither leaves a sealed value nothing points at
    let done: { row: VaultValue; before: VaultValue | undefined; told: VaultUseTold; stale: SecretId | undefined };
    try {
      done = await store.tx(async (tx) => {
        const secrets = this.#deps.secrets().within?.(tx);
        const before = await tx.table('vaultValues').get({ entry: entry.name, scope: key });
        const sealed = entry.secret ? await (secrets ?? this.#deps.secrets()).store({ name: `vault:${entry.name}@${key}`, owner: asker.actor, value: JSON.stringify(value) }) : undefined;
        const row: VaultValue = {
          entry: entry.name, scope: key, setBy: asker.actor, setAt: clock(), version: (before?.version ?? 0) + 1,
          ...(sealed === undefined ? { value } : { sealed }), ...(last4 === undefined ? {} : { last4 }),
        };
        await tx.table('vaultValues').put(row);
        let stale: SecretId | undefined;
        if (before?.sealed !== undefined) { if (secrets === undefined) { stale = before.sealed; } else { await secrets.remove(before.sealed); } }
        const told = await this.#auditIn(tx, { entry: entry.name, action: before === undefined ? 'set' : 'rotate', scope: key, actor: asker.actor, ...(last4 === undefined ? {} : { last4 }) });
        await tx.table('vaultEntries').update(entry.name, { updatedAt: clock() });
        return { row, before, told, stale };
      });
    } catch (error) {
      this.guard.release(nextClaim(claim));
      throw error;
    }
    if (entry.secret) { this.#hold(entry.name, key, value); this.guard.release(nextClaim(claim)); }
    // secrets kept outside the store go once their row no longer points at them
    if (done.stale !== undefined) await this.#deps.secrets().remove(done.stale);
    this.#announce(done.told);
    const { row } = done;
    log.info('vault.set', { entry: entry.name, scope: key, version: row.version, by: asker.actor });
    if (scope.kind === 'hub') await this.#resolveAsks(entry.name, `vault:${entry.name}`);
    if (scope.kind === 'person') await this.#resolveAsks(entry.name, `vault:${entry.name}:${asker.actor}`);
    this.#told.delete(`${entry.name}:${asker.actor}`);
    return this.#view(entry, asker);
  }

  async clear(input: VaultClear, asker: VaultAsker): Promise<VaultEntryView> {
    const { store, log } = this.#deps;
    const entry = await this.#entryOr404(input.name);
    if (typeof input.target === 'object') await this.#deps.people?.onlyOwn([input.target.group]);
    const scope = this.#scopeFor(entry, input.target, asker, 'clear');
    const key = vaultScopeKey(scope);
    // one transaction: the row, its sealed value and the audit; the value is let go of in the guard only once that commits
    const cleared = await store.tx(async (tx) => {
      const before = await tx.table('vaultValues').get({ entry: entry.name, scope: key });
      if (before === undefined) return undefined;
      const secrets = this.#deps.secrets().within?.(tx);
      await tx.table('vaultValues').remove({ entry: entry.name, scope: key });
      if (before.sealed !== undefined && secrets !== undefined) await secrets.remove(before.sealed);
      const told = await this.#auditIn(tx, { entry: entry.name, action: 'clear', scope: key, actor: asker.actor });
      return { told, stale: secrets === undefined ? before.sealed : undefined };
    });
    if (cleared !== undefined) {
      if (cleared.stale !== undefined) await this.#deps.secrets().remove(cleared.stale);
      this.guard.release(claimOf(entry.name, key));
      this.#announce(cleared.told);
      log.info('vault.cleared', { entry: entry.name, scope: key, by: asker.actor });
    }
    return this.#view(entry, asker);
  }

  async share(input: VaultShare, asker: VaultAsker): Promise<VaultEntryView> {
    const { store, clock } = this.#deps;
    const entry = await this.#entryOr404(input.name);
    if (!this.#mayManage(entry, asker)) throw reject(403, 'VAULT_NOT_ALLOWED', `Only ${entry.name}'s owner or an admin changes its rules.`);
    const named = [input.see, input.change, input.use].flatMap((rule) => (rule?.visibility === 'shared' ? rule.with : []));
    await this.#deps.people?.onlyOwn(named, { sharing: true });
    if (!asker.admin) {
      const newHosts = (input.hosts ?? []).map((host) => host.toLowerCase()).filter((host) => !entry.hosts.includes(host));
      if (newHosts.length > 0) throw reject(403, 'VAULT_HOSTS_ADMIN', `Only an admin adds a host a secret may be sent to (${newHosts.join(', ')}).`);
      if (input.use !== undefined && input.use.visibility === 'public' && widens(input.use, entry.use)) throw reject(403, 'VAULT_PUBLIC_ADMIN', `Only an admin lets everyone use ${entry.name}.`);
    }
    const patch: Partial<VaultEntry> = {
      ...(input.label === undefined ? {} : { label: input.label }),
      ...(input.description === undefined ? {} : { description: input.description }),
      ...(input.per === undefined ? {} : { per: input.per }),
      ...(input.see === undefined ? {} : { see: input.see }),
      ...(input.change === undefined ? {} : { change: input.change }),
      ...(input.use === undefined ? {} : { use: input.use }),
      ...(input.hosts === undefined ? {} : { hosts: [...new Set(input.hosts.map((host) => host.toLowerCase()))] }),
      // a host the admin adds here is one a request may wait for: that request is answered
      ...(input.hosts === undefined || entry.hostRequests === undefined ? {} : { hostRequests: entry.hostRequests.filter((request) => !(input.hosts ?? []).some((host) => host.toLowerCase() === request.host)) }),
      updatedAt: clock(),
    };
    let updated = await store.table('vaultEntries').update(entry.name, patch);
    if (input.rotateEvery !== undefined) {
      const { rotateEvery: _old, ...without } = updated;
      updated = await store.table('vaultEntries').put(input.rotateEvery === null ? without : { ...without, rotateEvery: input.rotateEvery });
    }
    await this.#audit({ entry: entry.name, action: 'share', actor: asker.actor, reason: Object.keys(patch).filter((key) => key !== 'updatedAt').join(', ') });
    return this.#view(updated, asker);
  }

  async remove(name: VaultName, force: boolean, asker: VaultAsker): Promise<boolean> {
    const { store, log } = this.#deps;
    const entry = await this.entry(name);
    if (entry === undefined) return false;
    if (!this.#mayManage(entry, asker)) throw reject(403, 'VAULT_NOT_ALLOWED', `Only ${name}'s owner or an admin removes it.`);
    const needed = [...entry.origin.fns, ...entry.origin.systems];
    if (needed.length > 0 && !force) throw reject(409, 'VAULT_NEEDED', `${name} is needed by ${needed.join(', ')}; remove it anyway with force, and they become unavailable.`);
    // one transaction: every value and its sealed row, the entry and the audit; the values are let go of in the guard
    // only once that commits
    const removed = await store.tx(async (tx) => {
      const secrets = this.#deps.secrets().within?.(tx);
      const values = await allRows(tx.table('vaultValues'), { where: { entry: name } });
      const stale: SecretId[] = [];
      for (const value of values) {
        if (value.sealed !== undefined) { if (secrets === undefined) { stale.push(value.sealed); } else { await secrets.remove(value.sealed); } }
        await tx.table('vaultValues').remove({ entry: name, scope: value.scope });
      }
      await tx.table('vaultEntries').remove(name);
      const told = await this.#auditIn(tx, { entry: name, action: 'remove', actor: asker.actor });
      return { scopes: values.map((value) => value.scope), stale, told };
    });
    for (const id of removed.stale) await this.#deps.secrets().remove(id);
    for (const scope of removed.scopes) this.guard.release(claimOf(name, scope));
    this.#announce(removed.told);
    log.info('vault.removed', { entry: name, by: asker.actor, force });
    return true;
  }

  async uses(query: VaultUsesQuery, asker: VaultAsker): Promise<VaultUsesPage> {
    const { store } = this.#deps;
    const entry = await this.#entryOr404(query.name);
    if (!this.#mayManage(entry, asker)) throw reject(403, 'VAULT_NOT_ALLOWED', `Only ${query.name}'s owner or an admin reads its audit.`);
    const page = await store.table('vaultUses').find({ where: { entry: query.name }, order: [['at', 'desc']], limit: query.limit ?? 50, ...(query.cursor === undefined ? {} : { cursor: query.cursor }) });
    const names = new Map<string, string>();
    for (const row of page.items) {
      if (names.has(row.actor)) continue;
      const actor = await store.table('actors').get(row.actor);
      if (actor !== undefined) names.set(row.actor, actor.name);
    }
    return { items: page.items.map((row) => ({ ...row, ...(names.has(row.actor) ? { actorName: names.get(row.actor) } : {}) })), ...(page.cursor === undefined ? {} : { cursor: page.cursor }) };
  }

  async reveal(name: VaultName, target: VaultTarget, asker: VaultAsker): Promise<Json> {
    const { store, log } = this.#deps;
    if (typeof target === 'object') await this.#deps.people?.onlyOwn([target.group]);
    const entry = await this.#entryOr404(name);
    const own = target === 'mine';
    if (asker.actingAs === true) {
      await this.#audit({ entry: name, action: 'refused', actor: asker.actor, reason: 'reveal while acting as someone else' });
      throw reject(403, 'VAULT_ACTING_AS', 'Nothing is revealed while you act as someone else.');
    }
    if (!own && !asker.admin) {
      await this.#audit({ entry: name, action: 'refused', actor: asker.actor, reason: 'reveal: not an admin' });
      throw reject(403, 'VAULT_NOT_ALLOWED', `Only an admin reveals ${name}'s value; you may reveal your own.`);
    }
    const scope = this.#scopeFor(entry, target, asker, 'reveal');
    const key = vaultScopeKey(scope);
    const value = await store.table('vaultValues').get({ entry: name, scope: key });
    if (value === undefined) throw reject(404, 'VAULT_NO_VALUE', `${name} has no ${own ? 'value of yours' : 'value there'} to reveal.`);
    const plain = value.sealed === undefined ? value.value : await this.#open(value);
    if (plain === undefined) throw reject(500, 'VAULT_UNOPENED', `${name}'s value can't be opened with the hub's keys.`);
    // the audit row and the owner's notice come before the value goes back (product's order)
    await this.#audit({ entry: name, action: 'reveal', scope: key, actor: asker.actor, ...(value.last4 === undefined ? {} : { last4: value.last4 }) });
    log.info('vault.revealed', { entry: name, scope: key, by: asker.actor });
    const who = (await store.table('actors').get(asker.actor))?.name ?? 'Someone';
    const told = new Set<ActorId>([entry.owner, ...(scope.kind === 'person' ? [scope.person] : [])]);
    told.delete(asker.actor);
    told.delete(this.#deps.hubActor);
    for (const user of told) await this.#tell({ user, title: `${who} revealed ${name}`, body: `${who} revealed the ${scope.kind === 'person' ? 'personal' : 'shared'} value of ${entry.label}.`, link: { vault: name }, key: `vault:${name}:reveal:${String(value.version)}`, tone: 'info' });
    return plain;
  }

  // ─── Runs ───────────────────────────────────────────────────────────────────

  async needsOf(fn: VaultFn, asker: VaultAsker): Promise<VaultNeedState[]> {
    const out: VaultNeedState[] = [];
    for (const need of fn.decl.needs ?? []) {
      const entry = await this.entry(need.name);
      const optional = need.optional === true;
      const base = { name: need.name, label: entry?.label ?? need.label ?? need.name, secret: entry?.secret ?? need.secret ?? true, optional };
      const reason = entry === undefined ? `Needs \`${need.name}\`, which isn't in the vault yet.` : this.#hostWait(entry, need) ?? await this.#why(entry, asker);
      out.push(reason === undefined ? { ...base, ready: true } : { ...base, ready: false, reason });
    }
    return out;
  }

  /** Why a person's runs can't use an entry now, with who can fix it; undefined when they can. */
  async #why(entry: VaultEntry, asker: VaultAsker): Promise<string | undefined> {
    if (!this.#mayUse(entry, asker)) return `Needs \`${entry.name}\`, which you can't use; ask an admin.`;
    if (this.#resolve(entry, await this.#values(entry.name), asker) !== undefined) return undefined;
    if (entry.per === 'person') return `Needs \`${entry.name}\`: set your own value on the Vault page (/vault).`;
    if (entry.per === 'either') return `Needs \`${entry.name}\`: an admin has been asked for it, or set your own on the Vault page (/vault).`;
    return `Needs \`${entry.name}\`; an admin has been asked to set it.`;
  }

  async unavailable(fn: VaultFn, person: ActorId): Promise<string | undefined> {
    const needs = (fn.decl.needs ?? []).filter((need) => need.optional !== true);
    if (needs.length === 0) return undefined;
    const asker = await this.asker(person);
    for (const need of needs) {
      const entry = await this.entry(need.name);
      const waits = entry === undefined ? undefined : this.#hostWait(entry, need);
      if (waits !== undefined) return `${fn.name} is unavailable: ${waits}.`;
      const reason = entry === undefined ? `Needs \`${need.name}\`, which isn't in the vault yet.` : await this.#why(entry, asker);
      if (reason === undefined) continue;
      // the person is told once that a fn waits for their own value (answer: not every person on the hub)
      if (entry !== undefined && entry.per !== 'shared' && this.#mayUse(entry, asker) && !this.#told.has(`${entry.name}:${person}`)) {
        this.#told.add(`${entry.name}:${person}`);
        await this.#tell({ user: person, title: `${fn.name} needs your ${entry.name}`, body: entry.description === '' ? 'Set your own value on the Vault page.' : entry.description, link: { vault: entry.name, target: 'mine' }, key: `vault:${entry.name}:${person}` });
      }
      return `${fn.name} is unavailable: ${reason}`;
    }
    return undefined;
  }

  async callProblem(args: Json, person: ActorId, fn: QualifiedName): Promise<string | undefined> {
    const names = placeholdersIn(args);
    if (names.length === 0) return undefined;
    const asker = await this.asker(person);
    for (const name of names) {
      const entry = await this.entry(name);
      if (entry === undefined) {
        await this.#audit({ entry: name, action: 'refused', actor: person, fn, reason: 'no such entry' });
        return `There is no vault entry ${name}: use a placeholder hub/vault_list gives, exactly as it spells it.`;
      }
      if (!this.#mayUse(entry, asker)) {
        await this.#audit({ entry: name, action: 'refused', actor: person, fn, reason: 'no use permission' });
        return `You can't use the vault entry ${name}; ask an admin to let you use it.`;
      }
    }
    return undefined;
  }

  async read(input: VaultRead): Promise<VaultReadAnswer> {
    const { store } = this.#deps;
    const run = input.run === undefined ? undefined : await store.table('runs').get(input.run);
    const turn = run === undefined ? undefined : await store.table('turns').get(run.turn);
    const person = turn === undefined ? undefined : await this.asker(turn.user.id);
    const fn = run === undefined ? undefined : await store.table('fns').get(run.fn);
    const fnNeeds = new Set((fn?.decl.needs ?? []).map((need) => need.name));
    const optional = new Set((fn?.decl.needs ?? []).filter((need) => need.optional === true).map((need) => need.name));
    const wildcard = input.grant.includes('*');
    const values: Record<string, Json> = {};
    const missing: Record<string, string> = {};
    for (const name of input.names) {
      const refuse = async (code: VaultRefused['code'], reason: string, message: string): Promise<never> => {
        await this.#audit({ entry: name, action: 'refused', actor: person?.actor ?? this.#deps.hubActor, system: input.system, ...(run === undefined ? {} : { run: run.id, fn: run.fn }), ...(input.host === undefined ? {} : { host: input.host }), reason });
        this.#deps.log.warn('vault.refused', { entry: name, system: input.system, run: run?.id ?? null, host: input.host ?? null, reason });
        throw new VaultRefused(name, code, message);
      };
      const entry = await this.entry(name);
      if (entry === undefined) await refuse('not-found', 'no such entry', `There is no vault entry ${name}.`);
      if (entry === undefined) continue;
      // the grant: named outright, or `*` for what its run's fn declares or what it sends to a host on the entry's list
      const granted = input.grant.includes(name) || (wildcard && run !== undefined && (fnNeeds.has(name) || input.host !== undefined));
      if (!granted) await refuse('not-granted', 'not granted', `${input.system} may not read the vault entry ${name}: its grants don't name it.`);
      if (entry.secret && input.host !== undefined && !hostAllowed(entry.hosts, input.host)) {
        await refuse('host', `host ${input.host} not allowed`, `${name} may only be sent to ${entry.hosts.length === 0 ? 'hosts an admin adds (it has none yet)' : entry.hosts.join(', ')}, not ${input.host}.`);
      }
      if (person !== undefined && !this.#mayUse(entry, person)) await refuse('not-allowed', 'no use permission', `The person this run is for can't use the vault entry ${name}; ask an admin.`);
      const resolved = this.#resolve(entry, await this.#values(name), person);
      if (resolved === undefined) {
        const reason = person === undefined ? 'no shared value' : 'no value';
        if (optional.has(name)) { missing[name] = reason; continue; }
        await refuse('no-value', reason, (await this.#why(entry, person ?? await this.asker(this.#deps.hubActor))) ?? `${name} has no value.`);
      }
      if (resolved === undefined) continue;
      const plain = resolved.value.sealed === undefined ? resolved.value.value : await this.#open(resolved.value);
      if (plain === undefined) await refuse('no-value', 'unopened', `${name}'s value can't be opened with the hub's keys.`);
      if (plain === undefined) continue;
      if (entry.secret) this.#hold(name, resolved.value.scope, plain);
      values[name] = plain;
      await this.#recordUse(name, resolved.value.scope, input, run, person?.actor);
    }
    return { values, missing };
  }

  /** One `use` row per entry per run (a run's many reads write one); outside a run, every read writes one. */
  async #recordUse(entry: string, scope: string, input: VaultRead, run: Run | undefined, person: ActorId | undefined): Promise<void> {
    const key = `${run?.id ?? ''}:${entry}`;
    if (run !== undefined && this.#used.has(key)) return;
    if (run !== undefined) {
      this.#used.add(key);
      if (this.#used.size > 10_000) this.#used.clear();
    }
    await this.#audit({ entry, action: 'use', scope, actor: person ?? this.#deps.hubActor, system: input.system, ...(run === undefined ? {} : { run: run.id, fn: run.fn }), ...(input.host === undefined ? {} : { host: input.host }) });
  }

  // ─── Upkeep ─────────────────────────────────────────────────────────────────

  async sweep(): Promise<void> {
    const { store, clock, settings, log } = this.#deps;
    const before = clock() - settings.FNLOOM_VAULT_AUDIT_DAYS * DAY;
    // old audit rows go in bounded deletes, none of them read, so a first sweep of a long-kept log doesn't hold the store
    let dropped = 0;
    for (let step = SWEEP_STEP; step === SWEEP_STEP;) {
      step = await store.table('vaultUses').removeWhere({ at: { lt: before } }, { limit: SWEEP_STEP });
      dropped += step;
    }
    if (dropped > 0) log.info('vault.audit.swept', { dropped });
    for await (const entry of rows(store.table('vaultEntries'), { where: { rotateEvery: { exists: true } } })) {
      if (entry.rotateEvery === undefined) continue;
      const due = (await this.#values(entry.name)).filter((value) => value.setAt + (entry.rotateEvery ?? 0) * DAY < clock());
      if (due.length === 0) continue;
      const people = new Set<ActorId>(await this.#admins());
      if (entry.owner !== this.#deps.hubActor) people.add(entry.owner);
      for (const value of due) {
        const scope = vaultScopeOf(value.scope);
        if (scope.kind === 'person') people.add(scope.person);
      }
      for (const user of people) await this.#tell({ user, title: `${entry.name} is due to be replaced`, body: `A value is older than ${String(entry.rotateEvery)} days.`, link: { vault: entry.name }, key: `vault:${entry.name}:rotate` });
    }
  }

  // ─── Inside ─────────────────────────────────────────────────────────────────

  /** Hold a value in the guard under its stored claim; the number of its leaves too weak to hold. */
  #hold(entry: string, scope: string, value: Json): number {
    return this.guard.register(claimOf(entry, scope), entry, value).length;
  }

  async #open(value: VaultValue): Promise<Json | undefined> {
    if (value.sealed === undefined) return value.value;
    const text = await this.#deps.secrets().reveal(value.sealed);
    if (text === undefined) return undefined;
    try {
      return Json.parse(JSON.parse(text));
    } catch {
      return text;
    }
  }

  async #audit(row: Omit<VaultUse, 'id' | 'at'> & { action: VaultUseAction }): Promise<void> {
    this.#announce(await this.#auditIn(this.#deps.store, row));
  }

  /** Write an audit row through `store` (a transaction's); what `vault.used` tells, sent once it has committed (`#announce`). */
  async #auditIn(store: HubStore, row: Omit<VaultUse, 'id' | 'at'> & { action: VaultUseAction }): Promise<VaultUseTold> {
    const use = await store.table('vaultUses').insert({ id: mintId('vaultUse', this.#deps.random), at: this.#deps.clock(), ...row });
    const { last4: _last4, ...told } = use;
    return told;
  }

  /** The auditable event `vault.used`: an audit row, never with a value's characters. */
  #announce(told: VaultUseTold): void {
    this.#deps.bus.publish('vault.used', { use: told });
  }
}

export { VaultRefused };
