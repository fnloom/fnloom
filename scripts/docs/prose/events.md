### Declaring the events a system emits

An event is a fact the system tells the hub: "a task moved", "mail came in", "a sync failed". The hub keeps each one in
its ordered log, and whoever may see it (a person's hook, another system that listens, an admin's page) hears it.
Declare each beside the fns, in the contract's `events`, with `event()`:

```ts
import { event, g, system } from '@fnloom/sdk';

const TaskMoved = g.obj({
  task: g.field(g.text(), { docs: 'The task record id (board/Task).' }),
  name: g.field(g.text(), { docs: 'The task name when it moved.' }),
  to: g.field(g.enum(['open', 'active', 'done']), { docs: 'The state after.' }),
});

export const board = system('board', { description: 'A task board.', grants: { hub: ['events'] } }).with({
  events: {
    'task.moved': event({
      description: 'A task moved to another state. Fires once per change, whoever made it.',
      title: 'Task "{{name}}" is now {{to}}',
      payload: TaskMoved,
      subject: { record: 'board/Task', field: 'task' },
      audience: { record: { type: 'board/Task', field: 'task' } },
      untrusted: ['name'],
      search: { text: ['name'], embed: true },
      sample: { task: 'rec_1', name: 'Water the plants', to: 'done' },
    }),
  },
});
```

- **Names** are `<noun>.<past_verb>` in lower snake case (`task.moved`, `sync.pass_completed`); the hub knows it as
  `board/task.moved`. Names starting with a capital are the hub's own record events (`board/Task.created`).
- **The payload** is a `g.obj` whose fields carry `docs`, as fn args do. Ids and short summaries, never bodies or
  secrets (a field named like a key or password, or a vault type, is refused), at most 64 KB.
- **The title** is a template over payload fields (`{{field}}`, one level of dots); the hub renders it.
- **The audience** says who may see one, judged whenever it is read or delivered: a record's rule
  (`{ record: { type, field } }`), a chat's participants (`{ chat: field }`), a run's rule (`{ run: field }`), one person
  (`{ person: field }`), named people or groups (`{ people: field }`), a fn's sharing (`{ fn: field }`), everyone who
  sees the system (`'members'`) or admins (`'admins'`); a list lets in anyone one of them does.
- `sensitivity: 'personal'` for someone's mail, calendar or files; `untrusted` names the top-level fields outsiders wrote,
  fenced whenever a model reads them (a list or object field has each text in it fenced: `attachments`, their names); `search` the fields searched with the title, and whether to embed (see
  [Searching and embedding](#searching-and-embedding)).
- **The sample** is checked against the payload as the contract is built; it is what hooks are tested with.
- `default: 'off'` for a chatty event (an admin turns it on); `rate: { perMinute }` the most it expects (600 by
  default; more is dropped and counted, never queued); `audit: true` also writes an audit entry.
- **Kits** share one set across systems with `kitEvents({ … })`: each event gets its key as its `family`, every event of
  a family has one payload type, and a listener names them all as `*/mail.received`. The SDK sync engine's set is
  `syncEvents` from `@fnloom/sdk/sync`: spread it into a sync system's `events` and the engine emits
  `sync.pass_completed` (only for passes with changes), `sync.failed`, `sync.restarted`, `sync.storage_full` and the
  on/pause/resume/off/delete moments for it. For a kit's per-item events (`event.created`, `mail.received`), give the engine
  `onItem`: it hands over each item a pass added, changed (with the record's value before) or removed, in the pass's
  `phase`; tell nothing of `full` (a first copy of 5,000 items fires no 5,000 events). The calendar kit's
  `calendarEvents` and `calendarEmitter` (`@fnloom/calendar-kit/events`) are an example.

### Emitting

The `events` grant lets a system emit. `ctx.emit` takes one of the contract's own events, by its ref or its local
name, and its payload:

```ts
if (ctx.events.on(board.events['task.moved'])) {
  await ctx.emit(board.events['task.moved'], { task: task.id, name: task.name, to: 'done' });
}
await ctx.emit('task.moved', { task: task.id, name: task.name, to: 'open' }, { dedupe: `${task.id}:open` });
```

Every context the implementation gets is typed by its own contract, so mistakes don't compile: a field of the wrong
type, a missing field, a field the payload doesn't have, a value outside an enum, an undeclared name, another system's
event, or options of the wrong type. `ctx.events.on` takes the same. The payload's type is the event's own (from its
ref or name), never widened by what is passed. A context typed without a contract (a helper taking `SystemCtx`) takes
any event's ref, its payload typed by that ref, and no names; the SDK checks every emit at run time too, for JavaScript.

Inside a run, the hub stamps the run, its person and its chat; outside one, the system itself. `ctx.events.on` says
whether an event is on now (an admin may turn it off), so a costly payload is built only when it will be kept. An emit
of an event that is off, or on a hub from before events, is a quiet no-op (`{ stored: false }`); a payload that doesn't
fit, or an event the contract doesn't declare, throws. So is one while the `events` grant isn't live yet: a new
contract that adds it waits for an admin's review, and until then the hub says none of its events are on. An emit the
hub refuses anyway (an older hub) comes back `{ stored: false, why: 'not-granted' }`, logged once, and no more are sent
until the hub says which are on again. In tests, `kit.hub.eventsGranted = false` refuses emits that way
(`kit.hub.refusedEmits` counts them). `dedupe` drops a second emit with the same key within a day (a
sync loop that may see an item again); `cause` names the event this one follows from.

A payload field of free text (an error, what a server or a person said) is cut with `eventText(text, options?)`: at most
`EVENT_TEXT_MAX` (500) characters, or `max` (`EVENT_SHORT_TEXT_MAX`, 300, for what someone asked for or a command), the last
one `…` when it was cut; `oneLine: true` first folds whitespace and newlines into single spaces. Say the limit in the
field's docs ("cut to 500 characters"), and cut with it rather than a helper of your own:

```ts
await ctx.emit('program.failed', { fn: ctx.run.fn, run: ctx.run.id, kind: 'failed', message: eventText(error.message) });
await ctx.emit('program.saved', { fn, version, request: eventText(args.request, { max: EVENT_SHORT_TEXT_MAX }) });
```

### Listening

A system hears hub events by naming them in `listens` and handling them in `on`, keyed by pattern. A pattern is a
string (`'hub/run.settled'`, `'tasks/*'`, `'*/mail.received'`); to type a handler's payload, give another system's
event ref (heard as its name) or a kit's event (heard as its family, across systems) instead:

```ts
.with({ listens: ['hub/run.settled', 'tasks/*', tasks.events['task.done'], mailEvents['mail.received']] })

board.implement({
  on: {
    'tasks/task.done': async (event, ctx) => { event.payload?.name; },       // typed: { task, name } | undefined
    '*/mail.received': async (event, ctx) => { event.payload?.subject; },    // the family's type
    'tasks/*': async (event, ctx) => {                                       // events of several types: unknown
      if (event.name === tasks.events['task.added'].name) { const added = payloadOf(tasks.events['task.added'], event); }
    },
    'hub/run.settled': async (event, ctx) => { … },                          // unknown
  },
});
```

`on` takes only the patterns `listens` names. A string naming the contract's own event, or its own kit family, is typed
too. A typed handler's payload is read with its type (dates as `Date`); it is `undefined` when the event was kept as
a summary, or when it doesn't fit (an emitter whose type changed, logged), so one stale listener never blocks delivery.

Delivery is at least once: `event.id` is the key to make a handler idempotent (the SDK skips an id it already handled in
this process), and a handler that throws has the hub send the batch again later. The system hears only what it may
see: its own events, `members` events, record events of its own types (any type with the `data` grant), runs of its own
fns, and person events (personal ones only when an admin allows it), each with `event.for` the person it is about; act
as them (`ctx.runs.start`), never as a super-user. While it is disconnected its place is kept, and it catches up when
it connects. `payloadOf(ref, event)` reads an `unknown` payload as one event's type, throwing when it doesn't fit.

### Record events and the hub's own events

Every stored type gets three events without declaring them: `<system>/<Type>.created`, `.updated` and `.removed`
(`board/Task.updated`). The hub writes each in the same transaction as the record, so the log never tells of a change
that rolled back and never misses one that committed. The payload names the record (`type`, `id`, `title`, `version`,
`owner`), who changed it (`by`, `bySystem`, `run`), and its value typed by the record's own type: `after` for a save,
`before` for a removal, and for an update `changed` (the top-level fields that differ) with `before` holding only their
old values. Their audience is the record's: whoever sees the type, and its owner for a person-owned one (still its
owner's once removed). One call that changes more than 50 records of a type (a removal clearing the refs of many)
writes one `hub/records.bulk_changed` with the counts instead.

They start on, except for types synced from a service (their sync kit's events say it better) and types the system
marks `events: false` in `records`, for when its own declared events say what a change means:

```ts
export const Task = type({ description: 'A task on the board.', shape: TaskShape, display: { label: 'Task', title: 'name' },
  records: { shape: 'table', owner: 'shared', search: { text: ['name'] }, events: false } });
```

A record event says a row changed; a declared event says what it means (`task.moved` with `from` and `to`). Listeners
mostly want the second; generic tools (copying to a sheet, backups) want the first.

The hub's own events are under `hub/`: chats and messages, runs and approvals, fns, systems, connections, context,
models and spend, people, the vault, workers, updates, backups and the hub itself (`hub/run.settled`,
`hub/connection.needs_reconnect`, `hub/budget.warning`, `hub/provider.down`, …). A system listens to them as to any
event, and always hears the ones about itself.

### A connection that needs connecting again

When a person's connection fails even after a refresh (the service answers 401, the grant was revoked), say so with
`ctx.connectionProblem`, in words the person reads:

```ts
if (response.status === 401) await ctx.connectionProblem('Google said the sign-in was revoked.');
```

The hub marks the connection as needing to be connected again, tells its person, and fires
`hub/connection.needs_reconnect` once, until they do. Every connect system reports it this way instead of declaring an
event of its own. On a hub from before events it is told as an expired connection.

### What admins control

Admins see every event type on Admin › Events and choose, per type: on or off, who may listen (everyone who may see
it, chosen groups, or admins), how long its events are kept, whether the payload is kept in full or only the title and
subject, whether it is embedded, and a lower rate cap. Turning an event off stops storing it and pauses its listeners
(each is told once); turning it back on never replays what wasn't stored. A declaration's `listenable: 'admins'` is a
floor an admin can only tighten, and an event only admins could see is only for admins to listen to.

A system that `listens` to other people's `personal` events (their mail, calendar, files) hears them only once an
admin ticks each one for it on Admin › Events; a person's own connection's events need no tick.

### Searching and embedding

Every stored event is in the hub's full-text index: its title, its name's words and the payload fields `search.text`
names. Only types that declare `search: { …, embed: true }` (and that the admin leaves embedded) get a vector, made in
the background lane behind every chat, so declare `embed` for events people will look for by what they mean (a task
done, a mail received, a decision) and leave it off for chatty ones (passes, status, every run). A `personal` event is
embedded only by a local embedder (one the `ollama` system serves) unless the admin allows a cloud one. Retention takes
an event's text and vector with it.

People find events on the Data page ("Events about this" on a record, by its `subject`) and agents with
`hub/events_search` (words and meaning, or newest first, narrowed by names, systems, subject and time), each seeing only
what its audience lets them. `hub/events_catalog` finds event types by words and meaning under a character budget, and
`hub/event_wait` lets an outside agent loop on the next event. A system's `basics` context item gets a line naming the
events it declares, generated as its contract is imported, so declare a `basics` item if agents should know them.

### Reacting for people: hooks

A person who wants something done when an event happens makes a hook (`hooks/make_hook`), not a system: the
first-party `hooks` system keeps one hub consumer for every hook, judged as each hook's owner, and starts the
firings as them. A system needs nothing to be reacted to beyond declaring its events well: a description that says
when it fires and when not, a sample, `subject` (the default per-key order and debounce key), and `untrusted` for every
field outsiders write. Agents read the catalog with `hub/events_catalog`, `hub/event_type` and `hub/event_get`; the hub
MCP preset `events` gives outside agents the same fns, `hub/events_search` and `hub/event_wait`.

A hub consumer kept for a system besides its own `listens` (the hook engine's `hooks`) hands its batches to the
implementation's `consumers` handler of that id, whole: `consumers: { hooks: async (batch, ctx) => { … } }`, where
`batch.hooks` says which hooks each event is for. Only the hooks system has one today.
