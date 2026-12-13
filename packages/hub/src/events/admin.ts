/**
 * The events admin API, behind the web endpoints (`api/web/events.ts`) and the agent fns that build on it:
 *
 * - **For everyone signed in**, each keeping to what the person may see now (`AudienceJudge`): the log newest first,
 *   one event with its cause and what it caused, the event types they may listen to, and the live tail (`tailFor`:
 *   which listening people may see a stored event).
 * - **For admins**: the catalog with counts and the consumers that hear each type, its switches (each reported as
 *   `hub/events.setting_changed` by the catalog), counts over a range, the durable consumers and the personal events a
 *   listening system may hear (an admin's tick per event), and the hub's events settings.
 * - **Admins and personal events**: an admin sees every event, but a `personal` event of someone else lists with its
 *   payload withheld; opening it ("Show details") hands it over and is recorded as `admin.action`.
 */
import { reject } from '@ayepi/core';
import {
  allowedPresets, EVENT_PAGE, EVENTS_HUB_DEFAULT, mayMakeTriggers, EVENTS_OPTION, EventsHubSettings, eventView, matchesEventPattern, QualifiedName,
  type ActorId, type EventCatalogQuery, type EventConsumerRecord, type EventCounts, type EventCountsQuery, type EventDetail, type EventId, type EventLogItem, type EventLogPage,
  type EventLogQuery, type EventRecord, type EventSettings, type EventsHubSettingsView, type EventTypeRecord, type EventTypeRow, type SetSystemEvents, type TriggerRules,
} from '@fnloom/core';
import type { AccessScope } from '../access/index.ts';
import type { EventBus } from '../bus.ts';
import type { HubStore, Where } from '../store/index.ts';
import { allRows } from '../store/rows.ts';
import { AudienceJudge, type EventViewer } from './audience.ts';
import type { EventCatalog } from './catalog.ts';

/** Who is asking, as the web API knows them. */
export interface EventsAsker {
  readonly id: ActorId;
  readonly role: string;
}

/** What the admin API reads and does. */
export interface EventsAdminDeps {
  readonly store: HubStore;
  readonly clock: () => number;
  readonly catalog: Pick<EventCatalog, 'list' | 'update' | 'get'>;
  readonly scope: (actor: ActorId) => Promise<AccessScope>;
  readonly bus: Pick<EventBus, 'publish'>;
}

/** How many pages of the log one read looks through to fill a page of what the asker may see. */
const LOG_SCAN_PAGES = 5;
const DAY = 86_400_000;

/** The payload hidden from an admin looking at someone else's personal event. */
export function withheldFrom(record: EventRecord, viewer: EventViewer): boolean {
  return viewer.kind === 'person' && viewer.scope.admin && record.sensitivity === 'personal' && record.audOwner !== viewer.scope.actor;
}

/** A stored event as a list shows it: no payload. */
export function logItem(record: EventRecord, withheld = false): EventLogItem {
  const { payload: _payload, for: _for, ...item } = eventView(record);
  return { ...item, ...(withheld ? { withheld: true as const } : {}) };
}

/** The events admin API. */
export class EventsAdmin {
  readonly #deps: EventsAdminDeps;

  constructor(deps: EventsAdminDeps) {
    this.#deps = deps;
  }

  /** A person as the audience judge sees them: their access scope and their groups now. */
  async viewer(actor: ActorId): Promise<Extract<EventViewer, { kind: 'person' }>> {
    const scope = await this.#deps.scope(actor);
    const groups = (await allRows(this.#deps.store.table('memberships'), { where: { user: actor } })).map((row) => row.group);
    return { kind: 'person', scope, groups };
  }

  // ─── For everyone ───────────────────────────────────────────────────────────

  /** A page of the log, newest first, of what the asker may see. */
  async log(query: EventLogQuery, asker: EventsAsker): Promise<EventLogPage> {
    const viewer = await this.viewer(asker.id);
    const judge = new AudienceJudge(this.#deps.store);
    const limit = query.limit ?? 50;
    // names without a wildcard are filtered by the database; patterns as rows are read
    const named = query.events?.flatMap((name) => { const parsed = QualifiedName.safeParse(name); return parsed.success && !name.includes('*') ? [parsed.data] : []; });
    const exact = query.events !== undefined && named?.length === query.events.length ? named : undefined;
    const text = query.text?.trim().toLowerCase() ?? '';
    const items: EventLogItem[] = [];
    let before = query.before;
    // the filters the database applies; the rest (patterns, words, who may see it) are applied as rows are read
    const where: Where<EventRecord> = {};
    if (exact !== undefined) where.name = { in: [...exact] };
    if (query.systems !== undefined) where.system = { in: [...query.systems] };
    if (query.subject !== undefined) { where.subjectKind = query.subject.kind; where.subjectId = query.subject.id; }
    if (query.actor !== undefined) where.actor = query.actor;
    if (query.run !== undefined) where.run = query.run;
    if (query.from !== undefined && query.to !== undefined) where.at = { gte: query.from, lt: query.to };
    else if (query.from !== undefined) where.at = { gte: query.from };
    else if (query.to !== undefined) where.at = { lt: query.to };
    for (let scanned = 0; scanned < LOG_SCAN_PAGES && items.length < limit; scanned += 1) {
      const page = (await this.#deps.store.table('events').find({
        where: before === undefined ? where : { ...where, seq: { lt: before } },
        order: [['seq', 'desc']], limit: EVENT_PAGE,
      })).items;
      let read = 0;
      for (const record of page) {
        before = record.seq;
        read += 1;
        if (record.test === true && query.tests !== true) continue;
        if (query.events !== undefined && exact === undefined && !query.events.some((pattern) => matchesEventPattern(pattern, record.name, record.family))) continue;
        if (text !== '' && !record.title.toLowerCase().includes(text)) continue;
        if (!(await judge.visible(record, viewer)).visible) continue;
        items.push(logItem(record, withheldFrom(record, viewer)));
        if (items.length >= limit) break;
      }
      // the log's end: nothing below the last one read
      if (page.length < EVENT_PAGE && read === page.length) { before = undefined; break; }
    }
    return { items, ...(before === undefined ? {} : { next: before }) };
  }

  /**
   * One event in full, when the asker may see it (404 otherwise): its payload, unless it is someone else's personal
   * event and the asker is an admin who didn't ask for details (asking is recorded as `admin.action`); the event that
   * caused it and the ones it caused, as far as the asker may see them.
   */
  async get(id: EventId, details: boolean, asker: EventsAsker): Promise<EventDetail> {
    const viewer = await this.viewer(asker.id);
    const judge = new AudienceJudge(this.#deps.store);
    const record = await this.#deps.store.table('events').get(id);
    if (record === undefined || !(await judge.visible(record, viewer)).visible) throw reject(404, 'NO_EVENT', `no event ${id}`);
    const withheld = withheldFrom(record, viewer) && !details;
    if (withheldFrom(record, viewer) && details) this.#deps.bus.publish('admin.action', { by: asker.id, endpoint: 'eventGet.details', read: true });
    const type = await this.#deps.catalog.get(record.name);
    const cause = record.cause === undefined ? undefined : await this.#deps.store.table('events').get(record.cause);
    const caused = (await this.#deps.store.table('events').find({ where: { cause: record.id }, order: [['seq', 'asc']], limit: 50 })).items;
    const shown: EventLogItem[] = [];
    for (const one of caused) if ((await judge.visible(one, viewer)).visible) shown.push(logItem(one, withheldFrom(one, viewer)));
    return {
      event: eventView(record, { payload: !withheld }),
      ...(withheld ? { withheld: true as const } : {}),
      untrusted: [...(type?.record.decl.untrusted ?? [])],
      ...(cause !== undefined && (await judge.visible(cause, viewer)).visible ? { cause: logItem(cause, withheldFrom(cause, viewer)) } : {}),
      caused: shown,
    };
  }

  /** Whether a person may listen to an event type: it is on and declared, and its listeners take them. */
  mayListen(type: EventTypeRecord, viewer: Extract<EventViewer, { kind: 'person' }>): boolean {
    if (!type.enabled || type.status === 'gone') return false;
    if (viewer.scope.admin) return true;
    // admin-only types, and types only admins could ever see
    if (type.listeners === 'admins' || type.decl.listenable === 'admins' || type.decl.audience === 'admins') return false;
    if (type.listeners !== 'everyone' && !type.listeners.some((group) => viewer.groups.includes(group))) return false;
    return type.system === 'hub' || viewer.scope.seesSystem(type.system);
  }

  /** The event types the asker may listen to (for building reactions). */
  async types(query: EventCatalogQuery, asker: EventsAsker): Promise<EventTypeRecord[]> {
    const viewer = await this.viewer(asker.id);
    return (await this.#matching(query)).filter((type) => this.mayListen(type, viewer));
  }

  /** Who of the people listening to the tail may see a stored event now (once per stored event). */
  async tailFor(record: EventRecord, listening: readonly ActorId[]): Promise<Array<{ user: ActorId; item: EventLogItem }>> {
    if (record.test === true) return [];
    const judge = new AudienceJudge(this.#deps.store);
    const out: Array<{ user: ActorId; item: EventLogItem }> = [];
    for (const user of listening) {
      const viewer = await this.viewer(user);
      if ((await judge.visible(record, viewer)).visible) out.push({ user, item: logItem(record, withheldFrom(record, viewer)) });
    }
    return out;
  }

  // ─── For admins ─────────────────────────────────────────────────────────────

  async #matching(query: EventCatalogQuery): Promise<EventTypeRecord[]> {
    const text = query.text?.trim().toLowerCase() ?? '';
    return (await this.#deps.catalog.list(query.system))
      .filter((type) => query.origin === undefined || type.origin === query.origin)
      .filter((type) => text === '' || `${type.name} ${type.decl.description} ${type.decl.group ?? ''}`.toLowerCase().includes(text))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Every type with its settings, its counts over the asked days, and the consumers whose patterns match it. */
  async catalog(query: EventCatalogQuery): Promise<EventTypeRow[]> {
    const types = await this.#matching(query);
    const now = this.#deps.clock();
    // the hour now is counted too (its row starts at or before now)
    const totals = await this.#totals(now - (query.days ?? 1) * DAY, now + 1);
    const consumers = await allRows(this.#deps.store.table('eventConsumers'));
    return types.map((type) => ({
      ...type,
      count: totals.get(type.name)?.count ?? 0,
      dropped: totals.get(type.name)?.dropped ?? 0,
      heardBy: consumers.filter((consumer) => consumer.filter.some((pattern) => matchesEventPattern(pattern, type.name, type.decl.family))).map((consumer) => consumer.id),
    }));
  }

  /** The counts per event over a range, every hub's rows summed. */
  async #totals(from: number, to: number, names?: ReadonlySet<string>): Promise<Map<string, { count: number; dropped: number }>> {
    const totals = new Map<string, { count: number; dropped: number }>();
    for (const row of await allRows(this.#deps.store.table('eventCounts'), { where: { at: { gte: from, lt: to } } })) {
      if (names !== undefined && !names.has(row.name)) continue;
      const had = totals.get(row.name) ?? { count: 0, dropped: 0 };
      totals.set(row.name, { count: had.count + row.count, dropped: had.dropped + row.dropped });
    }
    return totals;
  }

  /** Change one type's settings (404 for a type the catalog doesn't have). */
  async setSettings(name: QualifiedName, settings: { readonly [K in keyof EventSettings]?: EventSettings[K] | undefined }, by: ActorId): Promise<EventTypeRecord> {
    if ((await this.#deps.catalog.get(name)) === undefined) throw reject(404, 'NO_EVENT_TYPE', `no event type ${name}`);
    // only the settings given change
    const patch: Partial<EventSettings> = {};
    for (const [key, value] of Object.entries(settings)) if (value !== undefined) Object.assign(patch, { [key]: value });
    return this.#deps.catalog.update(name, patch, by);
  }

  /** A system's types on or off: all, one origin, or only those off by default. Answers how many changed. */
  async setSystem(input: SetSystemEvents, by: ActorId): Promise<number> {
    let changed = 0;
    for (const type of await this.#deps.catalog.list(input.system)) {
      if (input.origin !== undefined && type.origin !== input.origin) continue;
      if (input.offByDefault === true && type.decl.default !== 'off') continue;
      if (type.status === 'gone' || type.enabled === input.enabled) continue;
      await this.#deps.catalog.update(type.name, { enabled: input.enabled }, by);
      changed += 1;
    }
    return changed;
  }

  /** Counts per event over a range (of the names, or one system's), and per hour when one name is asked hourly. */
  async counts(query: EventCountsQuery): Promise<EventCounts> {
    const names = query.names ?? (query.system === undefined ? undefined : (await this.#deps.catalog.list(query.system)).map((type) => type.name));
    const totals = await this.#totals(query.from, query.to, names === undefined ? undefined : new Set(names));
    const counts = [...totals].map(([name, total]) => ({ name: name as QualifiedName, ...total })).sort((a, b) => a.name.localeCompare(b.name)); // eslint-disable-line @typescript-eslint/consistent-type-assertions -- names the counts table holds
    const one = names?.length === 1 ? names[0] : undefined;
    if (query.hourly !== true || one === undefined) return { counts };
    const byHour = new Map<string, { count: number; dropped: number }>();
    for (const row of await allRows(this.#deps.store.table('eventCounts'), { where: { name: one, at: { gte: query.from, lt: query.to } } })) {
      const had = byHour.get(row.hour) ?? { count: 0, dropped: 0 };
      byHour.set(row.hour, { count: had.count + row.count, dropped: had.dropped + row.dropped });
    }
    return { counts, hours: [...byHour].sort(([a], [b]) => a.localeCompare(b)).map(([hour, total]) => ({ hour, ...total })) };
  }

  /** Every durable consumer, by id. */
  async consumers(): Promise<EventConsumerRecord[]> {
    return (await allRows(this.#deps.store.table('eventConsumers'))).sort((a, b) => a.id.localeCompare(b.id));
  }

  /**
   * Set the personal events of other people a listening system may hear: an admin's tick per event, only for personal
   * events, and only for a system's consumer (404 for another).
   */
  async setPersonal(consumer: string, personal: readonly QualifiedName[], by: ActorId): Promise<EventConsumerRecord> {
    const row = await this.#deps.store.table('eventConsumers').get(consumer);
    if (row?.kind !== 'system') throw reject(404, 'NO_CONSUMER', `no listening system ${consumer}`);
    const names: QualifiedName[] = [];
    for (const name of new Set(personal)) {
      const type = await this.#deps.catalog.get(name);
      if (type === undefined) throw reject(404, 'NO_EVENT_TYPE', `no event type ${name}`);
      if (type.record.decl.sensitivity !== 'personal') throw reject(400, 'NOT_PERSONAL', `${name} is not a personal event: the system hears it as its audience allows`);
      names.push(name);
    }
    const { personal: _had, ...rest } = row;
    const next: EventConsumerRecord = { ...rest, ...(names.length === 0 ? {} : { personal: names.sort() }), updatedAt: this.#deps.clock() };
    await this.#deps.store.table('eventConsumers').put(next);
    const before = JSON.stringify(row.personal ?? []);
    const after = JSON.stringify(next.personal ?? []);
    if (before !== after) this.#deps.bus.publish('admin.action', { by, endpoint: 'setConsumerPersonal', read: false });
    return next;
  }

  /** What the trigger builder may offer a person: whether they may make triggers, and with which presets. */
  async rules(asker: EventsAsker): Promise<TriggerRules> {
    const settings = (await this.settings()).value;
    const viewer = await this.viewer(asker.id);
    const admin = viewer.scope.admin;
    return { mayMake: mayMakeTriggers(settings, admin, viewer.groups), presets: allowedPresets(settings, admin), admin, maxDepth: settings.maxDepth, paused: settings.pauseTriggers };
  }

  /** The hub's events settings (the defaults until an admin sets them). */
  async settings(): Promise<EventsHubSettingsView> {
    return readEventsSettings(this.#deps.store);
  }

  async setHubSettings(value: EventsHubSettings, by: ActorId): Promise<EventsHubSettingsView> {
    const parsed = EventsHubSettings.parse(value);
    await this.#deps.store.table('hubOptions').put({ key: EVENTS_OPTION, value: parsed, setBy: by, updatedAt: this.#deps.clock() });
    return { value: parsed, setBy: by, updatedAt: this.#deps.clock() };
  }
}

/** The hub's events settings as stored (the defaults until an admin sets them): what the trigger engine reads. */
export async function readEventsSettings(store: Pick<HubStore, 'table'>): Promise<EventsHubSettingsView> {
  const row = await store.table('hubOptions').get(EVENTS_OPTION);
  return row?.key === EVENTS_OPTION ? { value: row.value, setBy: row.setBy, updatedAt: row.updatedAt } : { value: EVENTS_HUB_DEFAULT };
}
