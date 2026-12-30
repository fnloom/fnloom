/**
 * Hub events on the mock hub (`mockHub.ts`): a small catalog (the tasks system's declared and record events, the hub's
 * own run events, a personal mail event, the hooks system's firings), a log of a morning's events with a cause chain
 * (a task done, the hook that reacted, the notice it sent), one of Ann's personal mails an admin sees withheld,
 * the durable consumers, the events settings, and a new event on the live tail every few seconds. `eventsRead`
 * answers the hooks pages' quiet reads (the person's hooks, a hook's firings, a dry run, the fns the builder
 * reads), so the Admin › Events pages, "My events", the event page and the hook builder draw against it.
 */
import {
  ActorId, EVENTS_HUB_DEFAULT, EventTypeRow, type EventDecl, EventId, Json, QualifiedName, SystemName, type EventConsumerRecord, type EventDetail, type EventLogItem, type EventsHubSettings, type EventTypeRecord,
  type EventView, type GinTypeDef, type ReadFnArgs, type HookRules, type EventLogQuery, type EventGet, type EventSearchQuery, type EventCatalogQuery, type SetEventSettings, type SetSystemEvents, type EventCountsQuery, type SetConsumerPersonal,
  WebhookId, type WebhookCreate, type WebhookEndpoint, type WebhookUpdate,
} from '@fnloom/core';
import { wireType } from '@fnloom/sdk';
import { hooks } from '@fnloom/system-hooks';

const HOUR = 3_600_000;
const ME = 'act_admin';
const ANN = 'act_ann';
const ADMIN = ActorId.parse(ME);

const TASK_PAYLOAD: GinTypeDef = {
  name: 'obj', props: {
    task: { type: { name: 'text' }, docs: 'The task’s id.' },
    name: { type: { name: 'text' }, docs: 'The task’s name.' },
    board: { type: { name: 'text' }, docs: 'The board it is on.' },
    from: { type: { name: 'enum', options: { values: ['open', 'active', 'review', 'done'] } }, docs: 'Its state before.' },
    to: { type: { name: 'enum', options: { values: ['open', 'active', 'review', 'done'] } }, docs: 'Its state now.' },
    points: { type: { name: 'num' }, docs: 'Its estimate, in points.' },
    note: { type: { name: 'optional', generic: { T: { name: 'text' } } }, docs: 'What the person said when they moved it.' },
  },
};
const MAIL_PAYLOAD: GinTypeDef = { name: 'obj', props: { from: { type: { name: 'text' }, docs: 'Who sent it.' }, subject: { type: { name: 'text' }, docs: 'Its subject.' }, owner: { type: { name: 'text' } } } };
const RUN_PAYLOAD: GinTypeDef = { name: 'obj', props: { run: { type: { name: 'text' } }, fn: { type: { name: 'text' } }, status: { type: { name: 'enum', options: { values: ['done', 'failed', 'cancelled'] } } }, person: { type: { name: 'text' } } } };
const RECORD_PAYLOAD: GinTypeDef = { name: 'obj', props: { id: { type: { name: 'text' }, docs: 'The record’s id.' }, title: { type: { name: 'text' } }, owner: { type: { name: 'optional', generic: { T: { name: 'text' } } } } } };
const FIRING_PAYLOAD: GinTypeDef = { name: 'obj', props: { firing: { type: { name: 'text' } }, hook: { type: { name: 'text' } }, event: { type: { name: 'text' } }, status: { type: { name: 'text' } }, owner: { type: { name: 'text' } } } };

/** One catalog entry. */
function type(name: string, origin: EventTypeRecord['origin'], decl: Partial<EventDecl> & Pick<EventDecl, 'description' | 'title' | 'payload' | 'sample'>, row: Partial<EventTypeRow> = {}): EventTypeRow {
  const local = name.slice(name.indexOf('/') + 1);
  return {
    name: QualifiedName.parse(name), system: SystemName.parse(name.slice(0, name.indexOf('/'))), origin, typeHash: `hash-${name}`, status: 'declared', updatedAt: 1_765_500_000_000,
    enabled: true, listeners: 'everyone', keep: 'full', embed: decl.search?.embed === true,
    decl: { name: local, audience: 'members', ...decl },  
    count: 0, dropped: 0, heardBy: [], ...row,
  };
}

const CATALOG: EventTypeRow[] = [
  type('tasks/task.state_changed', 'declared', {
    description: 'A task moved from one state to another (open, active, review, done). Fires once per move, never on a sync pass.', title: '{{name}} went to {{to}}',
    payload: TASK_PAYLOAD, sample: { task: 'rec_task_001', name: 'Write the release notes', board: 'Website relaunch', from: 'review', to: 'done', points: 3, note: 'Shipped with 2.4' },
    subject: { record: QualifiedName.parse('tasks/Task'), field: 'task' }, search: { text: ['name', 'note'], embed: true },
  }, { count: 42, heardBy: ['hooks'] }),
  type('tasks/task.assigned', 'declared', { description: 'A task was given to someone, or to an agent.', title: '{{name}} was given to {{to}}', payload: TASK_PAYLOAD, sample: { task: 'rec_task_002', name: 'Pick the movers', board: 'Office move', from: 'open', to: 'open', points: 2 } }, { count: 9 }),
  type('tasks/Task.created', 'record', { description: 'A task record was created.', title: 'Task {{title}} created', payload: RECORD_PAYLOAD, sample: { id: 'rec_task_009', title: 'Order desks' } }, { count: 6 }),
  type('tasks/Task.updated', 'record', { description: 'A task record was changed.', title: 'Task {{title}} changed', payload: RECORD_PAYLOAD, sample: { id: 'rec_task_009', title: 'Order desks' }, default: 'off' }, { count: 0, enabled: false }),
  type('tasks/Task.removed', 'record', { description: 'A task record was removed.', title: 'Task {{title}} removed', payload: RECORD_PAYLOAD, sample: { id: 'rec_task_009', title: 'Order desks' } }, { count: 1 }),
  type('hub/run.settled', 'native', { description: 'A run finished: done, failed or cancelled.', title: '{{fn}} {{status}}', payload: RUN_PAYLOAD, sample: { run: 'run_1', fn: 'tasks/create', status: 'failed', person: ME }, audience: { run: 'run' } }, { count: 318, heardBy: ['hooks', 'system:tasks'] }),
  type('hub/run.started', 'native', { description: 'A run started. Off by default: reactions want outcomes, not starts.', title: '{{fn}} started', payload: RUN_PAYLOAD, sample: { run: 'run_1', fn: 'tasks/create', status: 'done', person: ME }, default: 'off' }, { enabled: false }),
  type('gmail/mail.received', 'declared', {
    description: 'A mail arrived in a connected inbox (new since the last sync pass only).', title: 'Mail from {{from}}: {{subject}}', payload: MAIL_PAYLOAD, sample: { from: 'boss@example.com', subject: 'Quarterly numbers', owner: ANN },
    sensitivity: 'personal', untrusted: ['subject'], audience: { person: 'owner' }, family: 'mail.received', search: { text: ['subject'], embed: true },
  }, { count: 57, dropped: 3, heardBy: ['system:tasks'] }),
  type('hooks/firing.finished', 'declared', { description: 'A hook’s firing settled (not skipped).', title: '{{hook}} {{status}}', payload: FIRING_PAYLOAD, sample: { firing: 'rec_f1', hook: 'hooks/notify_done_tasks', event: 'evt_1', status: 'ran', owner: ME }, audience: { person: 'owner' } }, { count: 12 }),
];

const T0 = Date.parse('2026-12-14T09:00:00Z');
const id = (n: number): EventId => EventId.parse(`evt_mock${String(n).padStart(4, '0')}`);

/** The log, newest first. */
function logOf(now: number): Array<EventView & { readonly withheld?: true }> {
  const base = Math.max(T0, now - 6 * HOUR);
  const at = (minutes: number): number => base + minutes * 60_000;
  return [
    { id: id(12), seq: 12, name: QualifiedName.parse('hooks/firing.finished'), system: SystemName.parse('hooks'), at: at(301), actor: ME, title: 'notify done tasks ran', depth: 1, cause: id(11), causeHook: QualifiedName.parse('hooks/notify_done_tasks'), sensitivity: 'normal', payload: { firing: 'rec_f9', hook: 'hooks/notify_done_tasks', event: id(11), status: 'ran', owner: ME } },
    { id: id(11), seq: 11, name: QualifiedName.parse('tasks/task.state_changed'), system: SystemName.parse('tasks'), at: at(300), actor: ME, subject: { kind: 'tasks/Task', id: 'rec_task_001' }, title: 'Write the release notes went to done', depth: 0, sensitivity: 'normal', payload: { task: 'rec_task_001', name: 'Write the release notes', board: 'Website relaunch', from: 'review', to: 'done', points: 3, note: 'Shipped with 2.4' } },
    { id: id(10), seq: 10, name: QualifiedName.parse('gmail/mail.received'), system: SystemName.parse('gmail'), at: at(280), actor: ANN, title: 'Mail from boss@example.com: Quarterly numbers', depth: 0, sensitivity: 'personal', family: 'mail.received', payload: { from: 'boss@example.com', subject: 'Quarterly numbers', owner: ANN }, withheld: true },
    { id: id(9), seq: 9, name: QualifiedName.parse('hub/run.settled'), system: SystemName.parse('hub'), at: at(250), actor: ME, run: 'run_mock_9', subject: { kind: 'run', id: 'run_mock_9' }, title: 'tasks/create failed', depth: 0, sensitivity: 'normal', payload: { run: 'run_mock_9', fn: 'tasks/create', status: 'failed', person: ME } },
    { id: id(8), seq: 8, name: QualifiedName.parse('tasks/task.assigned'), system: SystemName.parse('tasks'), at: at(200), actor: ME, subject: { kind: 'tasks/Task', id: 'rec_task_002' }, title: 'Pick the movers was given to Ann', depth: 0, sensitivity: 'normal', payload: { task: 'rec_task_002', name: 'Pick the movers', board: 'Office move', from: 'open', to: 'open', points: 2 } },
    { id: id(7), seq: 7, name: QualifiedName.parse('tasks/Task.created'), system: SystemName.parse('tasks'), at: at(150), actor: ME, subject: { kind: 'tasks/Task', id: 'rec_task_009' }, title: 'Task Order desks created', depth: 0, sensitivity: 'normal', payload: { id: 'rec_task_009', title: 'Order desks' } },
    { id: id(6), seq: 6, name: QualifiedName.parse('tasks/task.state_changed'), system: SystemName.parse('tasks'), at: at(90), actor: ME, subject: { kind: 'tasks/Task', id: 'rec_task_003' }, title: 'Book the venue went to active', depth: 0, sensitivity: 'normal', payload: { task: 'rec_task_003', name: 'Book the venue', board: 'Office move', from: 'open', to: 'active', points: 5 } },
    { id: id(5), seq: 5, name: QualifiedName.parse('hub/run.settled'), system: SystemName.parse('hub'), at: at(30), actor: ME, run: 'run_mock_5', title: 'widgets/sales_by_month done', depth: 0, sensitivity: 'normal', test: true, payload: { run: 'run_mock_5', fn: 'widgets/sales_by_month', status: 'done', person: ME } },
  ];
}

const item = (view: EventView & { readonly withheld?: true }): EventLogItem => {
  const { payload: _payload, for: _for, ...rest } = view;
  return rest;
};

/** The mock's events state, its handlers and its tail. */
export function mockEvents(now: () => number) {
  let settings: EventsHubSettings = { ...EVENTS_HUB_DEFAULT, hooks: { who: 'everyone' } };
  let catalog = CATALOG.map((row) => ({ ...row }));
  let consumers: EventConsumerRecord[] = [
    { id: 'hooks', kind: 'hooks', filter: ['tasks/task.state_changed', 'hub/run.settled'], cursor: 12, gaps: [], poisoned: [], failures: 0, status: 'running', lag: 0, age: 0, updatedAt: now() - 60_000 },
    { id: 'system:tasks', kind: 'system', filter: ['hub/run.settled', '*/mail.received'], cursor: 10, gaps: [], poisoned: [], failures: 0, status: 'behind', lag: 2, age: 95_000, updatedAt: now() - 30_000, personal: [] },
    { id: 'system:notes', kind: 'system', filter: [], cursor: 4, gaps: [], poisoned: [{ seq: 4, id: id(4), error: 'notes could not read the payload', at: now() - 2 * HOUR }], failures: 3, lastError: 'notes answered 500: the store is locked', status: 'paused', updatedAt: now() - HOUR },
  ];
  let added = 0;
  const log = (): Array<EventView & { readonly withheld?: true }> => logOf(now());
  const find = (event: string) => log().find((one) => one.id === event) ?? fresh.find((one) => one.id === event);
  const fresh: Array<EventView & { readonly withheld?: true }> = [];
  const BASE = 'https://hub.example.com/hooks/in';
  let webhooks: WebhookEndpoint[] = [
    { id: WebhookId.parse('whk_github'), name: 'GitHub pushes', owner: ADMIN, tokenHint: 'q7Zk', enabled: true, perMinute: 120, createdBy: ADMIN, createdAt: now() - 9 * 86_400_000, updatedAt: now() - 9 * 86_400_000, lastCalledAt: now() - 4 * 60_000, calls: 318, base: BASE },
    { id: WebhookId.parse('whk_stripe'), name: 'Stripe payments', owner: ActorId.parse(ANN), tokenHint: 'M2ce', enabled: true, createdBy: ADMIN, createdAt: now() - 3 * 86_400_000, updatedAt: now() - 3 * 86_400_000, lastCalledAt: now() - 2 * HOUR, calls: 12, refused: 2, base: BASE },
    { id: WebhookId.parse('whk_old'), name: 'Old form tool', owner: ADMIN, tokenHint: 'x01b', enabled: false, createdBy: ADMIN, createdAt: now() - 40 * 86_400_000, updatedAt: now() - 20 * 86_400_000, calls: 4, base: BASE },
  ];
  let madeHooks = 0;
  const rules = (): HookRules => ({ mayMake: true, presets: ['notify', 'task', 'chat', 'schedule', 'program', 'api', 'agent', 'fn'], admin: true, maxDepth: settings.maxDepth, paused: settings.pauseHooks });

  return {
    /** A new event for the live tail (a task moved), as the hub would send it. */
    next(): EventLogItem {
      added += 1;
      const board = added % 2 === 0 ? 'Website relaunch' : 'Office move';
      const view: EventView = {
        id: id(100 + added), seq: 100 + added, name: QualifiedName.parse('tasks/task.state_changed'), system: SystemName.parse('tasks'), at: now(), actor: ME,
        subject: { kind: 'tasks/Task', id: `rec_task_${String(10 + added)}` }, title: `Task ${String(10 + added)} on ${board} went to active`, depth: 0, sensitivity: 'normal',
        payload: { task: `rec_task_${String(10 + added)}`, name: `Task ${String(10 + added)}`, board, from: 'open', to: 'active', points: 1 },
      };
      fresh.unshift(view);
      if (fresh.length > 20) fresh.pop();
      return item(view);
    },
    handlers: {
      eventLog: ({ data }: { data: EventLogQuery }) => {
        const items = [...fresh, ...log()].filter((one) => (data.events === undefined || data.events.some((pattern) => pattern.endsWith('*') ? one.name.startsWith(pattern.slice(0, -1)) : one.name === pattern))
          && (data.systems === undefined || data.systems.includes(one.system)) && (data.text === undefined || one.title.toLowerCase().includes(data.text.toLowerCase()))
          && (data.actor === undefined || one.actor === data.actor) && (data.subject === undefined || (one.subject?.kind === data.subject.kind && one.subject.id === data.subject.id)));
        return { items: items.map(item) };
      },
      eventGet: ({ data }: { data: EventGet }): EventDetail => {
        const view = find(data.id);
        if (view === undefined) throw new Error('404 no such event');
        const withheld = view.withheld === true && data.details !== true;
        const { withheld: _w, ...event } = view;
        const cause = view.cause === undefined ? undefined : find(view.cause);
        const caused = log().filter((one) => one.cause === view.id);
        return {
          event: withheld ? { ...event, payload: undefined } : event, ...(withheld ? { withheld: true as const } : {}), untrusted: view.name === 'gmail/mail.received' ? ['subject'] : [],
          ...(cause === undefined ? {} : { cause: item(cause) }), caused: caused.map(item),
        };
      },
      eventSearch: ({ data }: { data: EventSearchQuery }) => {
        const words = (data.query ?? '').toLowerCase().split(/\s+/).filter((word) => word !== '');
        const items = log().filter((one) => (words.length === 0 || words.some((word) => one.title.toLowerCase().includes(word)))
          && (data.subject === undefined || (one.subject?.kind === data.subject.kind && one.subject.id === data.subject.id)));
        return { items: items.map((one) => ({ ...item(one), matched: 'both' as const, similarity: 0.82 })) };
      },
      eventTypes: ({ data }: { data: EventCatalogQuery }) => {
        const text = data.text?.toLowerCase() ?? '';
        return catalog.filter((row) => row.enabled && (text === '' || `${row.name} ${row.decl.description}`.toLowerCase().includes(text))).map(({ count: _c, dropped: _d, heardBy: _h, ...record }) => record);
      },
      hookRules: () => rules(),
      eventCatalog: () => catalog,
      setEventSettings: ({ data }: { data: SetEventSettings }) => {
        const changed = (row: EventTypeRow): EventTypeRow => EventTypeRow.parse({ ...row, ...data.settings, updatedBy: ME, updatedAt: now() });
        catalog = catalog.map((row) => (row.name === data.name ? changed(row) : row));
        const found = catalog.find((row) => row.name === data.name);
        if (found === undefined) throw new Error('404 no such event type');
        const { count: _c, dropped: _d, heardBy: _h, ...record } = found;
        return record;
      },
      setSystemEvents: ({ data }: { data: SetSystemEvents }) => {
        let changed = 0;
        catalog = catalog.map((row) => {
          if (row.system !== data.system || (data.origin !== undefined && row.origin !== data.origin) || row.enabled === data.enabled) return row;
          changed += 1;
          return { ...row, enabled: data.enabled };
        });
        return { changed };
      },
      eventCounts: ({ data }: { data: EventCountsQuery }) => {
        const name = data.names?.[0] ?? '';
        const total = catalog.find((row) => row.name === name)?.count ?? 0;
        const hours = Array.from({ length: 24 }, (_none, at) => {
          const hour = new Date(now() - (23 - at) * HOUR).toISOString().slice(0, 13);
          const count = Math.max(0, Math.round((total / 24) * (1 + Math.sin(at / 3))));
          return { hour, count, dropped: at === 20 && total > 50 ? 2 : 0 };
        });
        return { counts: catalog.map((row) => ({ name: row.name, count: row.count, dropped: row.dropped })), ...(data.hourly === true ? { hours } : {}) };
      },
      eventConsumers: () => consumers,
      setConsumerPersonal: ({ data }: { data: SetConsumerPersonal }) => {
        consumers = consumers.map((one) => (one.id === data.consumer ? { ...one, personal: data.personal } : one));
        const found = consumers.find((one) => one.id === data.consumer);
        if (found === undefined) throw new Error('404 no such consumer');
        return found;
      },
      eventsSettings: () => ({ value: settings, setBy: ADMIN, updatedAt: now() - 86_400_000 }),
      setEventsSettings: ({ data }: { data: { value: EventsHubSettings } }) => { settings = data.value; return { value: settings, setBy: ADMIN, updatedAt: now() }; },
      // inbound webhooks: the admin sees every one
      webhookRules: () => ({ mayMake: true, admin: true, base: BASE, publicUrl: true }),
      webhookList: () => webhooks,
      webhookCreate: ({ data }: { data: WebhookCreate }) => {
        madeHooks += 1;
        const token = `mockToken${String(madeHooks)}aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1x`;
        const made: WebhookEndpoint = {
          id: WebhookId.parse(`whk_new${String(madeHooks)}`), name: data.name, owner: data.owner ?? ADMIN, tokenHint: token.slice(-4), enabled: true, createdBy: ADMIN,
          createdAt: now(), updatedAt: now(), calls: 0, base: BASE, ...(data.perMinute === undefined ? {} : { perMinute: data.perMinute }),
        };
        webhooks = [made, ...webhooks];
        return { endpoint: made, url: `${BASE}/${token}` };
      },
      webhookUpdate: ({ data }: { data: WebhookUpdate }) => {
        const had = webhooks.find((one) => one.id === data.id);
        if (had === undefined) throw new Error('404 no such webhook');
        const { perMinute: _rate, ...rest } = had;
        const rate = data.perMinute === undefined ? had.perMinute : data.perMinute ?? undefined;
        const next: WebhookEndpoint = { ...rest, ...(data.name === undefined ? {} : { name: data.name }), ...(data.enabled === undefined ? {} : { enabled: data.enabled }), ...(rate === undefined ? {} : { perMinute: rate }), updatedAt: now() };
        webhooks = webhooks.map((one) => (one.id === data.id ? next : one));
        return next;
      },
      webhookRotate: ({ data }: { data: { id: WebhookId } }) => {
        const had = webhooks.find((one) => one.id === data.id);
        if (had === undefined) throw new Error('404 no such webhook');
        const next: WebhookEndpoint = { ...had, tokenHint: 'R0t8', updatedAt: now() };
        webhooks = webhooks.map((one) => (one.id === data.id ? next : one));
        return { endpoint: next, url: `${BASE}/mockRotatedTokenZ9y8X7w6V5u4T3s2R1q0R0t8` };
      },
      webhookDelete: ({ data }: { data: { id: WebhookId } }) => { webhooks = webhooks.filter((one) => one.id !== data.id); return { ok: true as const }; },
    },
  };
}

// ─── the hooks system's quiet reads ───────────────────────────────────────

const NOTIFY_ARGS = wireType(hooks.fns.notify.args);
const NOTIFY_RETURNS = wireType(hooks.fns.notify.returns);
const TASKS_CREATE_ARGS: GinTypeDef = { name: 'obj', props: { name: { type: { name: 'text' }, docs: 'The task’s name.' }, board: { type: { name: 'optional', generic: { T: { name: 'text' } } }, docs: 'The board it goes on.' }, details: { type: { name: 'optional', generic: { T: { name: 'text' } } } } } };
const WHEN_DONE = {
  kind: 'if', ifs: [{ condition: { kind: 'get', path: [{ prop: 'event' }, { prop: 'payload' }, { prop: 'to' }, { prop: 'eq' }, { args: { other: { kind: 'new', type: { name: 'enum', options: { values: ['open', 'active', 'review', 'done'] } }, value: 'done' } } }] }, body: { kind: 'get', path: [{ prop: 'event' }, { prop: 'payload' }, { prop: 'board' }, { prop: 'contains' }, { args: { search: { kind: 'new', type: { name: 'text' }, value: 'Website' } } }] } }],
  else: { kind: 'new', type: { name: 'bool' }, value: false },
};
const NOTICE = { kind: 'new', type: NOTIFY_ARGS, value: { title: { kind: 'template', template: 'Done: {p0}', params: { kind: 'new', type: { name: 'obj', props: { p0: { type: { name: 'any' } } } }, value: { p0: { kind: 'get', path: [{ prop: 'event' }, { prop: 'payload' }, { prop: 'name' }] } } } } } };
const HOOK_PAYLOAD = { on: { events: ['tasks/task.state_changed'], when: WHEN_DONE, whenAsked: 'to is done and board contains Website', payload: TASK_PAYLOAD }, do: { fn: 'hooks/notify', args: NOTICE }, limits: { perHour: 20 }, notify: 'failed' };

const HOOKS_LIST: Json = {
  items: [
    { hook: 'hooks/notify_done_tasks', title: 'notify done tasks', events: ['tasks/task.state_changed'], when: 'to is done and board contains Website', target: 'hooks/notify', notify: 'failed', mode: 'each', last: { at: T0 + 301 * 60_000, status: 'ran', summary: 'Sent “Done: Write the release notes”' } },
    { hook: 'hooks/failed_runs_to_tasks', title: 'failed runs to tasks', events: ['hub/run.settled'], when: 'status is failed', target: 'tasks/create', notify: 'always', mode: 'once', last: { at: T0 + 250 * 60_000, status: 'failed', summary: 'tasks/create refused: the board is archived' } },
    { hook: 'hooks/boss_mail', title: 'boss mail', events: ['gmail/mail.received'], when: 'from contains boss', target: 'hub/chat_send', notify: 'failed', mode: 'debounce', paused: { why: 'Holiday' }, outsideInput: true },
  ],
};

/** A firing, as `hooks/history` gives it. */
const firing = (minutes: number, status: string, summary: string, event: number, run?: string): Json => ({
  hook: 'hooks/notify_done_tasks', version: 2, event: id(event), key: 'tasks/Task:rec_task_001', at: T0 + minutes * 60_000, status, summary, manual: false, ...(run === undefined ? {} : { run }),
});
const HISTORY: Json = {
  items: [
    firing(301, 'ran', 'Sent “Done: Write the release notes”', 11, 'run_mock_f9'),
    firing(90, 'skipped', 'Book the venue went to active: not done', 6),
    firing(-60, 'throttled', 'Over its 20 an hour', 6),
    firing(-1_320, 'ran', 'Sent “Done: Draft the homepage copy”', 6, 'run_mock_f7'),
    firing(-1_400, 'failed', 'The notice could not be sent: no device', 6, 'run_mock_f6'),
    firing(-1_500, 'loop-stopped', 'Its own notice would have fired it again', 12),
  ],
};

/** The hooks pages' quiet reads on the mock; undefined for any other. */
export function eventsRead(args: ReadFnArgs): Json | undefined {
  if (args.fn === 'hooks/list') return HOOKS_LIST;
  if (args.fn === 'hooks/history') return HISTORY;
  if (args.fn === 'hooks/test') {
    const definition = args.args['definition'];
    const on = typeof definition === 'object' && definition !== null && !Array.isArray(definition) ? definition['on'] : undefined;
    const events = typeof on === 'object' && on !== null && !Array.isArray(on) ? on['events'] : undefined;
    const failing = definition !== undefined && (!Array.isArray(events) || events.length === 0);
    return { outcomes: failing ? [{ event: 'definition', problems: ['on.events: pick at least one event'] }] : [{ event: 'evt_sample', when: true, args: { title: 'Done: Write the release notes' }, problems: [] }] };
  }
  if (args.fn === 'hub/fns_get') {
    const fn = args.args['fn'];
    if (fn === 'hooks/notify') return Json.parse({ fn, kind: 'native', description: 'Notify the person with a short title and text (their phone and inbox), with no chat.', version: 1, available: true, args: NOTIFY_ARGS, returns: NOTIFY_RETURNS });
    if (fn === 'tasks/create') return Json.parse({ fn, kind: 'native', description: 'Create a task on a board.', version: 1, available: true, args: TASKS_CREATE_ARGS, returns: { name: 'obj', props: { id: { type: { name: 'text' } } } } });
    if (fn === 'hooks/notify_done_tasks') return Json.parse({ fn, kind: 'hooks/hook', description: 'When a task on the Website board is done, notify me.', version: 2, owner: ME, available: true, payload: HOOK_PAYLOAD, args: { name: 'obj', props: {} }, returns: { name: 'any' } });
  }
  return undefined;
}
