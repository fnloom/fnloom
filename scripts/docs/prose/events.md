### Declaring the events a system emits

An event is a fact the system tells the hub: "a task moved", "mail came in", "a sync failed". The hub keeps each one in
its ordered log, and whoever may see it (a person's trigger, another system that listens, an admin's page) hears it.
Declare each beside the fns, in the contract's `events`, with `event()`:

```ts
import { event, g, system } from '@fnloom/sdk';

const TaskMoved = g.obj({
  task: g.field(g.text(), { docs: 'The task record id (chores/Task).' }),
  name: g.field(g.text(), { docs: 'The task name when it moved.' }),
  to: g.field(g.enum(['open', 'active', 'done']), { docs: 'The state after.' }),
});

export const chores = system('chores', { description: 'Chores.', grants: { hub: ['events'] } }).with({
  events: {
    'task.moved': event({
      description: 'A task moved to another state. Fires once per change, whoever made it.',
      title: 'Task "{{name}}" is now {{to}}',
      payload: TaskMoved,
      subject: { record: 'chores/Task', field: 'task' },
      audience: { record: { type: 'chores/Task', field: 'task' } },
      untrusted: ['name'],
      search: { text: ['name'], embed: true },
      sample: { task: 'rec_1', name: 'Water the plants', to: 'done' },
    }),
  },
});
```

- **Names** are `<noun>.<past_verb>` in lower snake case (`task.moved`, `sync.pass_completed`); the hub knows it as
  `chores/task.moved`. Names starting with a capital are the hub's own record events (`chores/Task.created`).
- **The payload** is a `g.obj` whose fields carry `docs`, as fn args do. Ids and short summaries, never bodies or
  secrets (a field named like a key or password, or a vault type, is refused), at most 64 KB.
- **The title** is a template over payload fields (`{{field}}`, one level of dots); the hub renders it.
- **The audience** says who may see one, judged whenever it is read or delivered: a record's rule
  (`{ record: { type, field } }`), a chat's participants (`{ chat: field }`), a run's rule (`{ run: field }`), one person
  (`{ person: field }`), named people or groups (`{ people: field }`), a fn's sharing (`{ fn: field }`), everyone who
  sees the system (`'members'`) or admins (`'admins'`); a list lets in anyone one of them does.
- `sensitivity: 'personal'` for someone's mail, calendar or files; `untrusted` names the text fields outsiders wrote,
  fenced whenever a model reads them; `search` the fields searched with the title, and whether to embed.
- **The sample** is checked against the payload as the contract is built; it is what triggers are tested with.
- `default: 'off'` for a chatty event (an admin turns it on); `rate: { perMinute }` the most it expects (600 by
  default; more is dropped and counted, never queued); `audit: true` also writes an audit entry.
- **Kits** share one set across systems with `kitEvents({ … })`: each event gets its key as its `family`, every event of
  a family has one payload type, and a listener names them all as `*/mail.received`. The SDK sync engine's set is
  `syncEvents` from `@fnloom/sdk/sync`: spread it into a sync system's `events` and the engine emits
  `sync.pass_completed` (only for passes with changes), `sync.failed`, `sync.restarted`, `sync.storage_full` and the
  on/pause/resume/off/delete moments for it.

### Emitting

The `events` grant lets a system emit. `ctx.emit` takes the event's ref (typed by its payload) or its name:

```ts
if (ctx.events.on(chores.events['task.moved'])) {
  await ctx.emit(chores.events['task.moved'], { task: task.id, name: task.name, to: 'done' });
}
```

Inside a run, the hub stamps the run, its person and its chat; outside one, the system itself. `ctx.events.on` says
whether an event is on now (an admin may turn it off), so a costly payload is built only when it will be kept. An emit
of an event that is off, or on a hub from before events, is a quiet no-op (`{ stored: false }`); a payload that doesn't
fit, or an event the contract doesn't declare, throws. `dedupe` drops a second emit with the same key within a day (a
sync loop that may see an item again); `cause` names the event this one follows from.

### Listening

A system hears hub events by naming them in `listens` and handling them in `on`:

```ts
.with({ listens: ['hub/run.settled', '*/mail.received'] })

chores.implement({
  on: {
    'hub/run.settled': async (event, ctx) => { … },
    '*/mail.received': async (event, ctx) => { … },
  },
});
```

Delivery is at least once: `event.id` is the key to make a handler idempotent (the SDK skips an id it already handled in
this process), and a handler that throws has the hub send the batch again later. The system hears only what it may
see: its own events, `members` events, record events of its own types (any type with the `data` grant), runs of its own
fns, and person events (personal ones only when an admin allows it), each with `event.for` the person it is about; act
as them (`ctx.runs.start`), never as a super-user. While it is disconnected its place is kept, and it catches up when
it connects. `payloadOf(ref, event)` reads a payload as its event's type.
