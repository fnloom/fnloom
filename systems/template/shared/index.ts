/**
 * The template system's contract (`shared/`): its name and everything it offers, with no implementation. Other systems
 * import it to call its fns through typed refs, its server implements it (`server/impl.ts`) and its client draws it
 * (`client/index.ts`). It must stay safe to import anywhere, the browser included: no Node imports here.
 *
 * TODO: say in one sentence what this system offers, here and in `description` below (and in `system.json`).
 *
 * The full guide is `packages/sdk/AUTHORING.md` (the `fs/system-authoring` context, `/new-system`, in the chat).
 */
import { action, g, system } from '@fnloom/sdk';

// Shapes used by more than one declaration go here, each written once with `g` and named for what it is:
//   export const Thing = g.obj({ ... });
// TODO: add shared shapes, or delete this comment.

/** The template system's contract. */
export const template = system('template', {
  description: 'TODO: what this system offers, in one sentence.',
  // about: what the chat model is told about it in its <systems> list, in place of the description: what it is for,
  // what sort of fns it has, its fn kinds and what authoring one gives the person, and when to reach for it. Write it
  // for a model that has never seen this app. TODO: write it, or delete this comment.
  // TODO: what it may do through the hub (HUB_CAPABILITIES); the example agent uses a model and reads a setting
  grants: { hub: ['ai', 'settings'] },
  // configSecrets: the config's secret fields, sealed by the hub and never shown again (the page gets SECRET_KEPT).
  // configComponent: the system's own config page (client/ConfigForm.vue), drawn instead of the hub's form, and the
  // actions it may send before there is a config. TODO: keep them with the example config below, or delete all three.
  configSecrets: ['token'],
  configComponent: { component: 'ConfigForm', mode: 'replace', actions: ['test_connection'] },
  // groups: its API groups, each `{ name, title, description }`; the hub indexes its fns by them (`<system>/api`,
  // `<system>/api.<group>`) so a model finds a fn by walking the groups. Each fn names its own with `group`.
  // TODO: declare groups once there are fns, or delete this comment.
})
  .with({
    // config: what the system needs before it can be used, as one gin object type (`g.obj({ ... })`). An admin sets
    // the value in the hub (it is checked against this type); every implementation reads it, typed, as `ctx.config`.
    // The example (an address and a token, both optional so the system starts without them) goes with the config page
    // in client/ConfigForm.vue and the `test_connection` action below. TODO: make it the system's own, or delete it.
    config: g.obj({
      url: g.field(g.optional(g.text({ minLength: 1 })), { docs: 'The address of the service this system talks to (https://…).' }),
      token: g.field(g.optional(g.text({ minLength: 1 })), { docs: 'Its access token. A secret: the hub seals it (`configSecrets`).' }),
    }),

    // types: named types other systems can use as fields, each made with `type({ description, shape, display, methods })`.
    // A type's methods are native fns called on a value of it (`methods: { open: fn({ ... }) }`).
    // TODO: declare types, or delete this comment.

    // settings: typed per-actor controls an admin sets for users, groups or agents, each made with
    // `setting({ description, type, appliesTo, merge, editableBy })`. Runs read them with `ctx.setting(ref)`.
    // TODO: declare settings, or delete this comment.

    // attachments: kinds of data this system's fns attach to assistant messages, each made with
    // `attachment({ description, data })` and drawn by a renderer in `client/`.
    // TODO: declare attachments, or delete this comment.

    // kinds: fn kinds this system runs, each made with `kind({ description, applicability, payload, approveChanges, status })`.
    // Fns of a kind are declared with `kinds.<name>.fn({ ... })` in a later `.with`.
    // TODO: declare kinds, or delete this comment.

    // fns: native fns, each made with `fn({ description, args, returns, ... })`. Optional parts change what the server
    // must implement: `undo` (an undo implementation), `resume` (it can pause), `progress` (`linear` or `steps`),
    // `handlers` (`handler({ ... })`), `deps` (fn refs it may call), `state`, `form`, `status`, `display`, `tags`,
    // `group` (one of the system's `groups`).
    // Every fn needs `instructions` written for the model (when to use it, how, what it returns, pitfalls), at least one
    // example in `examples` (`{ args, result?, note? }`, checked against its types; a fn or agent with none fails the
    // build and `serve`) and `effects` (`{ mode, reads, writes, free }`).
    // TODO: declare fns, or delete this comment.

    // events: facts this system tells the hub ("a thing was done"), each made with
    // `event({ description, title, payload, audience, sample })`: a `g.obj` payload of ids and short summaries (never
    // secrets), a title template over its fields, who may see one, and a sample checked against the payload. Code emits
    // one with `ctx.emit('thing.done', { ... })` or `ctx.emit(template.events['thing.done'], { ... })` (it needs
    // `'events'` in `grants.hub`); the hub keeps it and hands it to whoever may listen. `ctx.emit` is typed by this
    // contract: only its own events, each payload exactly its type, so a wrong field, a missing one, an extra one or
    // another system's event doesn't compile. For example:
    //   events: {
    //     'thing.done': event({
    //       description: 'A thing was done. Fires once per thing, whoever did it.',
    //       title: 'Done: {{name}}',
    //       payload: g.obj({ thing: g.field(g.text(), { docs: 'The thing\'s id.' }), name: g.field(g.text(), { docs: 'Its name.' }) }),
    //       audience: 'members',
    //       sample: { thing: 't1', name: 'Water the plants' },
    //     }),
    //   },
    // listens: the hub events its implementation handles in `on`, keyed by pattern (`'hub/run.settled'`, a family
    // `'*/mail.received'`), delivered at least once (key what a handler does by `event.id`). Give another system's ref
    // (`tasks.events['task.done']`) or a kit's event (`syncEvents['sync.failed']`) instead of a pattern to type the
    // handler's `event.payload`; a pattern over events of different types hears `unknown` (read it with `payloadOf`).
    // TODO: declare events and listens, or delete this comment.

    // hooks: user-message hooks that add information before the LLM sees a message, each made with
    // `hook({ description, order, timeout })`.
    // TODO: declare hooks, or delete this comment.

    // providers: model providers whose calls run in this system, each made with `provider({ description, models })`.
    // An embedder is one: a model with `capabilities: ['embedding']` (or `imageEmbedding`) and its `dimensions` is an
    // embedder the hub's index can use.
    // TODO: declare providers, or delete this comment.

    // sectioners: ways of cutting resources into sections, each made with `sectioner({ description, match })`.
    // TODO: declare sectioners, or delete this comment.

    // actions: typed messages this system's renderers send it, each made with
    // `action({ description, input, returns, state, expires })`.
    // TODO: declare actions, or delete this comment.
    // The config page's check, sent by an admin before there is a config (so it checks what it is sent, never
    // `ctx.config`; a token sent as SECRET_KEPT means the saved one). TODO: keep it with the example config, or delete it.
    actions: {
      test_connection: action({
        description: 'Check an address and token for the config page: whether the service answers and takes the token.',
        input: g.obj({ url: g.text({ minLength: 1 }), token: g.nullable(g.text({ minLength: 1 })) }),
        returns: g.obj({ ok: g.bool(), detail: g.text() }),
      }),
    },
  });

// Declarations that refer to what is declared above go in another `.with`, given a function of the refs so far:
//   .with(({ fns, types, context }) => ({
//     context: { ... },   // `context({ description, content | command, fns, imports, ... })`: static or dynamic context
//     mentions: { ... },  // `mention({ title, description, target, of })`: `@` mention providers
//     fns: { ... },       // `agent({ ... })` agents and `kinds.<name>.fn({ ... })` fns of a kind
//   }))
// TODO: chain a `.with` like this onto `template` above, or delete this comment.
