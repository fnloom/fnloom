/**
 * The hub's own events (`hub/…`), declared once here with gin payload types, titles, audiences, defaults and samples.
 * The hub's events module catalogs them as the `hub` system's at start; its bus bridge (the native emitters) emits each
 * from the bus event that tells it, so no module has to change to get its event. Never events (too chatty, or not
 * facts): streamed tokens, reasoning and cites, presence, context trace steps, state changes, deliveries, handler calls
 * (input requests have their own event), system output, fn stats and worker task metering.
 *
 * Payloads carry ids and short summaries, never bodies or secrets. Audience codes of the plan map to rules: a chat's
 * participants (`{ chat }`), the run rule (`{ run }`), one person (`{ person }`), named people (`{ people }`), a fn's
 * sharing (`{ fn }`), everyone who sees the hub (`members`), or admins. Where the plan names a group's or an item's own
 * visibility (context groups, resource roots, vault entries, MCPs), the rule here is the narrower one it can state (the
 * owner, else admins) until audiences learn those kinds.
 */
import type { FieldSpec, Registry, Type } from '@aeye/gin';
import { harnessRegistry } from '../gin-record.ts';
import { z } from 'zod';
import { GinTypeDef } from '../gin.ts';
import type { Json, JsonObject } from '../primitives.ts';
import { EventDecl, type EventAudienceDecl, type EventSubject } from '../events.ts';

const r: Registry = harnessRegistry();

/** An object type's props as the wire has them. */
const Props = z.record(z.string(), z.object({ type: GinTypeDef }).loose());

/** What each common field holds, so every payload that has one documents it the same way. */
const DOCS: Readonly<Record<string, string>> = {
  chat: 'The chat (session) id.', message: 'The message id.', turn: 'The turn id.', run: 'The run id.', parent: 'The parent run or chat id.',
  fn: 'The fn\'s qualified name (`system/name`).', system: 'The system\'s name.', instance: 'The system instance (`main` for a single one).',
  by: 'Who did it: an actor id (a person, a system or the hub).', person: 'The person\'s actor id.', user: 'The person\'s actor id.', owner: 'The owner\'s actor id.',
  approval: 'The approval id.', notification: 'The notification id.', connection: 'The connection id.', version: 'The version.', title: 'The title.',
  status: 'How it ended or stands now.', reason: 'Why, in a few words.', why: 'Why, in a few words.', error: 'The error, shortened.', problem: 'What is wrong, in a few words.',
  cost: 'What it cost (USD).', ms: 'How long it took (ms).', at: 'When (ISO time).', text: 'The first 500 characters of the text.', kind: 'Which kind.',
  item: 'The context item\'s qualified name.', group: 'The context group id.', source: 'The context source id.', budget: 'The budget id.', event: 'The event name.',
  pairing: 'The pairing id.', entry: 'The vault entry\'s name.', mcp: 'The hub MCP id.', worker: 'The worker\'s name.', provider: 'The model provider.', model: 'The model.',
};

/** A field with its common docs, when it has some. */
function field(name: string, type: Type): Type | FieldSpec<Type> {
  const docs = DOCS[name];
  return docs === undefined ? type : r.field(type, { docs });
}

/** Payload field types, short. */
const text = (): Type => r.text();
const num = (): Type => r.num();
const whole = (): Type => r.num({ whole: true, min: 0 });
const bool = (): Type => r.bool();
const oneOf = (...values: [string, ...string[]]): Type => r.enum(values);
const list = (of: Type): Type => r.list(of);
const opt = (type: Type): Type => r.optional(type);

/** Sample values for common id fields. */
const SAMPLE_IDS: Readonly<Record<string, string>> = {
  chat: 'ses_1', session: 'aus_1', message: 'msg_1', turn: 'trn_1', run: 'run_1', approval: 'apr_1', notification: 'ntf_1', connection: 'cnx_1',
  by: 'act_1', person: 'act_1', user: 'act_1', owner: 'act_1', author: 'act_1', actor: 'act_1', fn: 'hub/example', system: 'example', instance: 'main',
  pairing: 'par_1', mcp: 'mcp_1', compaction: 'cmp_1', source: 'csr_1', group: 'cgr_1', budget: 'bgt_1', item: 'example/item',
};

/** A sample value of a wire type for a field: a known id, the first enum value, 1, true, an empty list; optional fields left out. */
function sampleOf(def: GinTypeDef, name: string): Json | undefined {
  switch (def.name) {
    case 'optional': return undefined;
    case 'text': return SAMPLE_IDS[name] ?? name;
    case 'num': return 1;
    case 'bool': return true;
    case 'list': return [];
    case 'map': return {};
    case 'enum': {
      const options: unknown = def.options;
      const values = typeof options === 'object' && options !== null && 'values' in options && typeof options.values === 'object' && options.values !== null ? Object.values(options.values) : [];
      const first: unknown = values[0];
      return typeof first === 'string' ? first : name;
    }
    case 'obj': {
      const out: JsonObject = {};
      const props = Props.safeParse(def.props ?? {});
      for (const [key, prop] of Object.entries(props.success ? props.data : {})) {
        const value = sampleOf(prop.type, key);
        if (value !== undefined) out[key] = value;
      }
      return out;
    }
    default: return name;
  }
}

/** The audiences the plan names by code. */
const C = { chat: 'chat' } as const;
const Ru = { run: 'run' } as const;
const P = (field = 'person'): { person: string } => ({ person: field });
const M = 'members' as const;
const A = 'admins' as const;

/** One native event's declaration. */
interface NativeSpec {
  readonly description: string;
  readonly title: string;
  readonly fields: Readonly<Record<string, Type>>;
  readonly audience: EventAudienceDecl;
  readonly subject?: EventSubject;
  readonly off?: true;
  readonly untrusted?: readonly string[];
  readonly search?: { readonly text: readonly string[]; readonly embed: boolean };
  readonly sensitivity?: 'personal';
  readonly listenable?: 'admins';
}

/** Build a group's declarations. */
function declare(group: string, specs: Readonly<Record<string, NativeSpec>>): EventDecl[] {
  return Object.entries(specs).map(([name, spec]) => {
    const payload = r.obj(Object.fromEntries(Object.entries(spec.fields).map(([key, type]) => [key, field(key, type)]))).toJSON();
    const sample = sampleOf(payload, name);
    return EventDecl.parse({
      name, group, description: spec.description, title: spec.title, payload, audience: spec.audience,
      sample: typeof sample === 'object' && sample !== null && !Array.isArray(sample) ? sample : {},
      ...(spec.subject === undefined ? {} : { subject: spec.subject }),
      ...(spec.off === true ? { default: 'off' } : {}),
      ...(spec.untrusted === undefined ? {} : { untrusted: [...spec.untrusted] }),
      ...(spec.search === undefined ? {} : { search: { text: [...spec.search.text], embed: spec.search.embed } }),
      ...(spec.sensitivity === undefined ? {} : { sensitivity: spec.sensitivity }),
      ...(spec.listenable === undefined && spec.audience !== A ? {} : { listenable: 'admins' }),
    });
  });
}

const runSubject: EventSubject = { kind: 'run', field: 'run' };
const chatSubject: EventSubject = { kind: 'chat', field: 'chat' };
const fnSubject: EventSubject = { kind: 'fn', field: 'fn' };
const systemSubject: EventSubject = { kind: 'system', field: 'system' };
const personSubject: EventSubject = { kind: 'person', field: 'person' };

/** §4.2 Chats and messages. */
const CHATS = declare('chats', {
  'chat.created': { description: 'A chat was made, including a subagent\'s chat or a compare chat.', title: 'Chat "{{title}}" created', subject: chatSubject, audience: C,
    fields: { chat: text(), title: text(), owner: text(), parent: opt(text()), by: text(), kind: oneOf('chat', 'subagent', 'compare') } },
  'chat.renamed': { description: 'A chat\'s title changed.', title: 'Chat renamed from "{{from}}" to "{{to}}"', subject: chatSubject, audience: C,
    fields: { chat: text(), from: text(), to: text() } },
  'chat.shared': { description: 'A chat was shared with a person, or unshared (`access: none`).', title: 'Chat "{{title}}" shared ({{access}})', subject: chatSubject, audience: [C, P('user')],
    fields: { chat: text(), title: text(), user: text(), access: text(), by: text() } },
  'chat.deleted': { description: 'A chat was deleted for good. Its participants at deletion may still see this event.', title: 'Chat "{{title}}" deleted', subject: chatSubject, audience: [C, P('owner')],
    fields: { chat: text(), title: text(), owner: text(), by: text() } },
  'message.sent': { description: 'A person\'s message (or a notification answer) was posted to a chat. Not the assistant\'s answers (`hub/message.answered`).', title: 'Message in chat: {{text}}', subject: chatSubject, audience: C,
    untrusted: ['text'], search: { text: ['text'], embed: false },
    fields: { chat: text(), message: text(), author: text(), text: text(), via: oneOf('typed', 'notification', 'api', 'mcp'), replyTo: opt(text()) } },
  'message.answered': { description: 'An assistant message finished (status done). Fires once per answer, not per streamed token.', title: 'Answered: {{text}}', subject: chatSubject, audience: C,
    search: { text: ['text'], embed: true },
    fields: { chat: text(), message: text(), turn: text(), text: text(), runs: whole(), cost: num(), role: opt(text()) } },
  'turn.failed': { description: 'A chat turn ended in an error or was stopped by a person.', title: 'A turn failed: {{reason}}', subject: chatSubject, audience: C,
    fields: { chat: text(), turn: text(), reason: text(), stopped: bool() } },
  'chat.compacted': { description: 'A chat\'s compaction finished, failed or was undone.', title: 'Chat compaction {{status}}', subject: chatSubject, audience: C,
    fields: { chat: text(), compaction: text(), status: text(), tokensBefore: whole(), tokensAfter: whole() } },
  'chat.suggestions': { description: 'Suggested next messages were offered in a chat. Off by default.', title: '{{count}} suggestions offered', subject: chatSubject, audience: C, off: true,
    fields: { chat: text(), turn: opt(text()), count: whole() } },
});

/** §4.3 Runs, approvals and input. */
const RUNS = declare('runs', {
  'run.started': { description: 'A run started. High volume, so off by default: reactions usually want `hub/run.settled`.', title: '{{fn}} started', subject: runSubject, audience: Ru, off: true,
    fields: { run: text(), fn: text(), system: text(), chat: opt(text()), by: text(), parent: opt(text()), priority: text(), hook: opt(text()) } },
  'run.settled': { description: 'A run settled: done, failed, cancelled, undone or invalid input. Fires once per run.', title: '{{fn}} {{status}}', subject: runSubject, audience: Ru,
    fields: { run: text(), fn: text(), system: text(), status: oneOf('done', 'failed', 'cancelled', 'undone', 'invalid-input'), chat: opt(text()), by: text(), parent: opt(text()), ms: whole(), cost: num(), error: opt(text()), notified: bool() } },
  'run.waiting': { description: 'A run waits on an approval, a person\'s input, a budget or a pause.', title: '{{fn}} waits on {{why}}', subject: runSubject, audience: Ru,
    fields: { run: text(), fn: text(), why: oneOf('approval', 'input', 'budget', 'paused'), chat: opt(text()) } },
  'approval.requested': { description: 'An approval card was made for a run.', title: 'Approval asked for {{fn}}: {{summary}}', subject: runSubject, audience: [Ru, { people: 'approvers' }],
    fields: { approval: text(), run: text(), fn: text(), summary: text(), approvers: list(text()), chat: opt(text()), expires: opt(num()) } },
  'approval.decided': { description: 'An approval was approved, denied or expired.', title: 'Approval for {{fn}} {{status}}', subject: runSubject, audience: [Ru, { people: 'approvers' }],
    fields: { approval: text(), run: text(), fn: text(), status: text(), by: opt(text()), approvers: list(text()) } },
  'input.requested': { description: 'A run asked a person for input (a handler, an ask, a form).', title: 'Input asked: {{title}}', audience: P(),
    fields: { run: text(), chat: opt(text()), person: text(), kind: text(), title: text() } },
  'input.answered': { description: 'A person gave the input a run asked for, or it is no longer needed.', title: 'Input {{status}}', audience: P(),
    fields: { run: text(), person: text(), status: text() } },
  'notification.sent': { description: 'A notification was stored for a person.', title: 'Notified: {{title}}', audience: P(),
    fields: { notification: text(), person: text(), reason: text(), title: text(), link: opt(text()) } },
  'notice.answered': { description: 'A `notify_me` notice was answered by a button or a reply.', title: 'Notice answered', audience: P(),
    fields: { notice: text(), person: text(), chat: text(), button: opt(text()), replied: bool() } },
});

/** §4.4 Fns, catalog and code. */
const FNS = declare('fns', {
  'fn.saved': { description: 'A saved fn was created or got a new version.', title: '{{fn}} saved (version {{version}})', subject: fnSubject, audience: { fn: 'fn' },
    fields: { fn: text(), kind: text(), version: whole(), created: bool(), owner: text(), by: text(), visibility: text() } },
  'fn.removed': { description: 'A saved fn was removed.', title: '{{fn}} removed', subject: fnSubject, audience: [P('owner'), { fn: 'fn' }],
    fields: { fn: text(), kind: text(), owner: text(), by: text() } },
  'fn.shared': { description: 'A fn\'s sharing changed.', title: '{{fn}} shared ({{visibility}})', subject: fnSubject, audience: [P('owner'), { people: 'with' }],
    fields: { fn: text(), owner: text(), visibility: text(), with: list(text()), by: text() } },
  'fns.changed': { description: 'A system\'s fns came or went (it connected or was updated). Off by default.', title: '{{system}}: fns changed', subject: systemSubject, audience: M, off: true,
    fields: { system: text(), added: list(text()), removed: list(text()), changed: list(text()) } },
  'runs.allowed': { description: 'Someone let a fn\'s runs go ahead without asking, or took that back (`hub/fns_allow_runs`).', title: '{{fn}}: runs allowed {{allowed}}', subject: fnSubject, audience: P('owner'),
    fields: { fn: text(), owner: text(), by: text(), allowed: bool() } },
});

/** §4.5 Records (the per-type record events are made from the stored types, not here). */
const RECORDS = declare('records', {
  'records.bulk_changed': { description: 'One save or remove call changed more than 50 records of a type: one event instead of one per record.', title: '{{type}}: {{created}} created, {{updated}} updated, {{removed}} removed', audience: M,
    fields: { type: text(), created: whole(), updated: whole(), removed: whole(), by: text(), run: opt(text()) } },
  'data.type_changed': { description: 'A stored type\'s fields changed after a system update.', title: '{{type}} fields changed', audience: M,
    fields: { type: text(), system: text(), added: list(text()), removed: list(text()), changed: list(text()) } },
});

/** §4.6 Systems, instances and the marketplace. */
const SYSTEMS = declare('systems', {
  'system.installed': { description: 'A system was paired or installed (marketplace, package, a machine).', title: '{{system}} {{version}} installed', subject: systemSubject, audience: A,
    fields: { system: text(), version: text(), from: oneOf('marketplace', 'package', 'machine'), by: text() } },
  'system.live': { description: 'An admin switched a system live after review.', title: '{{system}} {{version}} is live', subject: systemSubject, audience: M,
    fields: { system: text(), version: text(), by: text() } },
  'system.connected': { description: 'A system\'s connection opened.', title: '{{system}} connected', subject: systemSubject, audience: A,
    fields: { system: text(), instance: opt(text()), version: text(), protocol: whole() } },
  'system.disconnected': { description: 'A system\'s connection closed.', title: '{{system}} disconnected', subject: systemSubject, audience: A,
    fields: { system: text(), instance: opt(text()), reason: text() } },
  'system.needs_config': { description: 'A system has no working config, or its config check fails.', title: '{{system}} needs config: {{problem}}', subject: systemSubject, audience: A,
    fields: { system: text(), instance: opt(text()), problem: text() } },
  'system.configured': { description: 'A system applied a pushed config version.', title: '{{system}} configured (version {{version}})', subject: systemSubject, audience: A,
    fields: { system: text(), instance: opt(text()), version: whole(), by: opt(text()) } },
  'system.updated': { description: 'A new version of a system replaced the old.', title: '{{system}} updated from {{from}} to {{to}}', subject: systemSubject, audience: A,
    fields: { system: text(), from: text(), to: text() } },
  'system.paused': { description: 'A system went past its grants too often and its fns were switched off.', title: '{{system}} paused after {{refusals}} refusals', subject: systemSubject, audience: A,
    fields: { system: text(), refusals: whole() } },
  'system.notice': { description: 'A system told its admins something (`notifyAdmins`).', title: '{{system}}: {{title}}', subject: systemSubject, audience: A,
    fields: { system: text(), title: text(), body: text() } },
  'system.removed': { description: 'A system was uninstalled.', title: '{{system}} removed', subject: systemSubject, audience: A,
    fields: { system: text(), by: text() } },
  'package.installed': { description: 'A marketplace package was installed.', title: 'Package {{package}} {{version}} installed', audience: A,
    fields: { package: text(), version: text(), systems: list(text()), by: text() } },
});

/** §4.7 Connections. */
const CONNECTIONS = declare('connections', {
  'connection.connected': { description: 'A person connected their account to a system.', title: '{{account}} connected to {{system}}', subject: { kind: 'connection', field: 'connection' }, audience: P(),
    fields: { connection: text(), system: text(), instance: opt(text()), person: text(), account: text() } },
  'connection.disconnected': { description: 'A person\'s account was disconnected (by them or an admin).', title: 'Disconnected from {{system}}', subject: { kind: 'connection', field: 'connection' }, audience: P(),
    fields: { connection: text(), system: text(), person: text(), by: text() } },
  'connection.needs_reconnect': { description: 'A system reports a person\'s credential failed after a refresh. Kept once per connection until it is reconnected.', title: '{{account}} needs reconnecting to {{system}}', subject: { kind: 'connection', field: 'connection' }, audience: P(),
    fields: { connection: text(), system: text(), person: text(), account: text(), problem: text() } },
});

/** §4.8 Context, memory, sources and resources. */
const CONTEXT = declare('context', {
  'context.item_added': { description: 'A context item was written or linked. Off by default.', title: 'Context "{{name}}" added', off: true, audience: [P('owner'), A],
    fields: { item: text(), name: text(), group: opt(text()), owner: opt(text()), by: text(), origin: text() } },
  'context.item_forgotten': { description: 'A context item was forgotten or removed. Off by default.', title: 'Context "{{name}}" forgotten', off: true, audience: [P('owner'), A],
    fields: { item: text(), name: text(), owner: opt(text()), by: text() } },
  'memory.saved': { description: 'A memory was saved (`hub/remember`, a memory update).', title: 'Memory saved: {{summary}}', audience: P('owner'), search: { text: ['summary'], embed: false },
    fields: { item: text(), owner: text(), scope: text(), summary: text() } },
  'context.decided': { description: 'Context proposals were accepted or rejected, or items\' status set.', title: 'Context {{decision}} by {{by}}', audience: A, search: { text: [], embed: true },
    fields: { by: text(), on: text(), decision: text(), items: list(text()) } },
  'context.review_needed': { description: 'The background check flagged a duplicate or a contradiction between context items.', title: 'Context review: {{kind}}', audience: A,
    fields: { item: text(), other: text(), kind: oneOf('duplicate', 'contradiction'), group: opt(text()) } },
  'source.synced': { description: 'A context source pass finished.', title: 'Source synced: {{added}} added, {{changed}} changed, {{removed}} removed', audience: A,
    fields: { source: text(), group: text(), kind: text(), added: whole(), changed: whole(), removed: whole(), ms: whole() } },
  'source.failed': { description: 'A context source pass failed, or the source paused on an error.', title: 'Source failed: {{problem}}', audience: A,
    fields: { source: text(), group: text(), kind: text(), problem: text() } },
  'source.changed': { description: 'A context source was created, changed, paused, resumed, rolled back or removed.', title: 'Source {{action}}', audience: A,
    fields: { source: text(), group: text(), action: text(), by: text() } },
  'resource.changed': { description: 'Resources were added, changed or removed under a root, batched per 5 s per root. Very chatty, so off by default.', title: '{{system}}: resources changed', off: true, audience: A,
    fields: { system: text(), root: text(), changes: list(r.obj({ uri: text(), change: text(), version: opt(text()) })) } },
  'resource.imported': { description: 'A resource was imported (a resource import, an upload, a web read).', title: 'Imported {{name}}', audience: P('by'), untrusted: ['name'],
    fields: { uri: text(), name: text(), mime: text(), size: whole(), by: text(), from: text() } },
});

/** §4.9 Models, spend and the index. */
const MODELS = declare('models', {
  'model.call_failed': { description: 'A model call failed or was refused (finished and aborted calls are metering, not events).', title: '{{model}} call {{status}}', audience: [Ru, A],
    fields: { call: opt(text()), provider: text(), model: text(), role: opt(text()), status: text(), refused: opt(text()), run: opt(text()), purpose: opt(text()) } },
  'budget.warning': { description: 'A budget passed 80% for its period (once per period).', title: 'Budget at {{used}} of {{limit}}', audience: [P(), { people: 'group' }, A],
    fields: { budget: text(), scope: oneOf('hub', 'person', 'group'), person: opt(text()), group: opt(text()), used: num(), limit: num(), period: text() } },
  'budget.reached': { description: 'A budget is used up.', title: 'Budget reached: {{rule}}', audience: [P(), { people: 'group' }, A],
    fields: { budget: text(), scope: oneOf('hub', 'person', 'group'), person: opt(text()), group: opt(text()), rule: text(), run: opt(text()), purpose: opt(text()) } },
  'model.role_changed': { description: 'An admin set or cleared a model role.', title: 'Model role {{role}} changed', audience: A,
    fields: { role: text(), model: opt(text()), by: text() } },
  'zdr.problems': { description: 'Zero data retention can\'t be kept by models in use.', title: 'Zero data retention problems', audience: A,
    fields: { problems: list(r.obj({ model: text(), why: text() })) } },
  'provider.down': { description: 'A model pool member was backed off three times in a row.', title: '{{provider}} is down', audience: A,
    fields: { provider: text(), pool: text(), error: text(), until: num() } },
  'provider.recovered': { description: 'A model pool member took work again after being down.', title: '{{provider}} recovered', audience: A,
    fields: { provider: text(), pool: text(), downFor: whole() } },
  'index.embedders_gone': { description: 'Search names embedders that are gone.', title: 'Embedders gone: {{embedders}}', audience: A,
    fields: { embedders: list(text()) } },
  'index.rebuilt': { description: 'The index finished building a new space after an embedder change.', title: 'Index rebuilt: {{items}} items', audience: A,
    fields: { space: text(), items: whole(), ms: whole() } },
});

/** §4.10 People, sign-in and permissions. */
const PEOPLE = declare('people', {
  'person.signed_in': { description: 'A person signed in.', title: 'Signed in ({{method}})', subject: personSubject, audience: P(),
    fields: { person: text(), method: text(), device: text(), from: opt(text()) } },
  'sign_in.refused': { description: 'A sign-in was refused.', title: 'Sign-in refused: {{reason}}', audience: A,
    fields: { method: text(), reason: text(), from: opt(text()) } },
  'access.ended': { description: 'One sign-in of a person ended, or all of them.', title: 'Access ended: {{why}}', subject: personSubject, audience: P(),
    fields: { person: text(), session: opt(text()), why: text() } },
  'person.password_changed': { description: 'A person changed their own password; their other devices were signed out.', title: 'Password changed', subject: personSubject, audience: [A, P()],
    fields: { person: text(), signedOut: whole(), from: opt(text()) } },
  'person.added': { description: 'A person was invited or added (also a first SSO sign-in, SCIM).', title: '{{email}} added as {{role}}', subject: personSubject, audience: A,
    fields: { person: text(), email: text(), role: text(), by: text(), via: oneOf('invite', 'sso', 'scim', 'admin') } },
  'person.changed': { description: 'A person\'s role, enabled state or name changed.', title: 'Person changed', subject: personSubject, audience: [A, P()],
    fields: { person: text(), role: opt(text()), disabled: opt(bool()), by: text() } },
  'person.removed': { description: 'A person was removed.', title: 'Person removed', subject: personSubject, audience: A,
    fields: { person: text(), by: text() } },
  'group.membership_changed': { description: 'A person joined or left a group.', title: 'Group membership changed', audience: [A, { people: 'group' }],
    fields: { group: text(), person: text(), member: bool(), by: text() } },
  'permission.changed': { description: 'Sharing of a fn, root, context item or connection changed, or a context group\'s rules.', title: 'Permission changed ({{kind}})', audience: [A, P('owner')],
    fields: { kind: text(), target: text(), owner: opt(text()), by: text(), detail: opt(text()) } },
  'pairing.requested': { description: 'A device, system or worker asks to pair.', title: '{{name}} asks to pair', audience: A,
    fields: { pairing: text(), kind: text(), name: text(), from: opt(text()) } },
  'pairing.decided': { description: 'A pairing was approved, rejected or expired.', title: 'Pairing {{status}}', audience: A,
    fields: { pairing: text(), status: text(), by: opt(text()) } },
});

/** §4.11 Vault, hub MCP, workers, updates and the hub itself. */
const HUB = declare('hub', {
  'vault.used': { description: 'A vault entry was used (never its value or last characters). Off by default.', title: 'Vault {{entry}} {{use}}', off: true, audience: [P('owner'), A],
    fields: { entry: text(), use: oneOf('read', 'refused', 'revealed'), owner: opt(text()), run: opt(text()), by: text(), system: opt(text()) } },
  'vault.changed': { description: 'A vault entry was set, cleared, shared or removed.', title: 'Vault {{entry}} {{action}}', audience: [P('owner'), A],
    fields: { entry: text(), action: text(), owner: opt(text()), by: text(), scope: text() } },
  'vault.refused': { description: 'A read of a vault entry was refused.', title: 'Vault {{entry}} refused: {{why}}', audience: [P('owner'), A],
    fields: { entry: text(), owner: opt(text()), system: opt(text()), run: opt(text()), why: text() } },
  'mcp.called': { description: 'An MCP client called a fn. Off by default.', title: 'MCP called {{fn}}', off: true, audience: [P('owner'), A],
    fields: { mcp: text(), fn: text(), actor: text(), owner: opt(text()), run: opt(text()), label: opt(text()) } },
  'mcp.refused': { description: 'An MCP call was refused (unknown fn, scope, token).', title: 'MCP call refused: {{why}}', audience: [P('owner'), A],
    fields: { mcp: text(), fn: opt(text()), actor: opt(text()), owner: opt(text()), why: text(), label: opt(text()) } },
  'mcp.changed': { description: 'A hub MCP was made, given a new secret, or removed.', title: 'Hub MCP {{action}}', audience: [P('owner'), A],
    fields: { mcp: text(), action: text(), owner: opt(text()), by: text() } },
  'worker.joined': { description: 'A worker joined the hub.', title: 'Worker {{worker}} joined', audience: A,
    fields: { worker: text(), id: text(), placement: oneOf('local', 'remote'), version: text() } },
  'worker.left': { description: 'A worker left the hub.', title: 'Worker {{worker}} left', audience: A,
    fields: { worker: text(), id: text(), placement: oneOf('local', 'remote') } },
  'worker.refused': { description: 'A worker was refused.', title: 'Worker refused: {{why}}', audience: A,
    fields: { id: text(), placement: oneOf('local', 'remote'), why: text() } },
  'worker.task_poisoned': { description: 'A task ended its worker twice and is not tried again.', title: 'Worker task poisoned in {{pool}}', audience: A,
    fields: { task: text(), item: text(), pool: text(), error: text(), run: opt(text()) } },
  'update.available': { description: 'The update feed has a newer version.', title: 'Update {{version}} available', audience: A,
    fields: { version: text(), notes: text(), channel: text() } },
  'update.started': { description: 'An update to a new version started.', title: 'Update from {{from}} to {{to}} started', audience: A,
    fields: { from: text(), to: text(), stage: opt(text()) } },
  'update.applied': { description: 'An update finished.', title: 'Updated from {{from}} to {{to}}', audience: A,
    fields: { from: text(), to: text() } },
  'update.failed': { description: 'An update failed.', title: 'Update to {{to}} failed: {{error}}', audience: A,
    fields: { from: text(), to: text(), stage: opt(text()), error: text() } },
  'backup.done': { description: 'A backup of the hub\'s data finished.', title: 'Backup done', audience: A,
    fields: { where: text(), bytes: opt(whole()) } },
  'backup.failed': { description: 'A backup of the hub\'s data failed.', title: 'Backup failed: {{error}}', audience: A,
    fields: { where: text(), error: text() } },
  'job.failed': { description: 'A scheduled job threw three firings in a row.', title: 'Job {{job}} failing: {{error}}', audience: A,
    fields: { job: text(), error: text(), count: whole() } },
  'hub.started': { description: 'The hub is serving (after migrations).', title: 'Hub {{version}} started', audience: A,
    fields: { version: text(), boot: text(), replicas: whole() } },
  'hub.stopping': { description: 'The hub is draining or stopping.', title: 'Hub stopping: {{why}}', audience: A,
    fields: { version: text(), boot: text(), why: text() } },
  'identity.changed': { description: 'The hub\'s display name or picture changed.', title: 'Hub is now {{name}}', audience: M,
    fields: { name: text() } },
  'capabilities.changed': { description: 'The hub\'s capabilities changed (a license added or expired, a module on or off).', title: 'Capabilities changed', audience: A,
    fields: { added: list(text()), removed: list(text()) } },
  'license.expiring': { description: '30, 7 and 1 days before updates or the license end.', title: '{{what}} ends soon', audience: A,
    fields: { edition: text(), endsAt: num(), what: oneOf('updates', 'license') } },
});

/** §4.12 The event system's own events. */
const EVENTS = declare('events', {
  'events.dropped': { description: 'Emits of an event were dropped (over its rate, too big, invalid), summed once a minute per system and event.', title: '{{count}} {{event}} dropped ({{why}})', audience: A,
    fields: { system: text(), event: text(), count: whole(), why: text() } },
  'events.setting_changed': { description: 'An admin turned an event on or off, or changed who may listen to it.', title: '{{event}}: {{setting}} changed', audience: A,
    fields: { event: text(), setting: text(), by: text(), from: text(), to: text() } },
  'consumer.behind': { description: 'A durable consumer (the hook engine, a system, a forwarder) is past its lag limit, lost events to retention, or parked a poisoned event.', title: '{{consumer}} is behind', audience: [A, P('owner')],
    fields: { consumer: text(), kind: text(), lag: whole(), age: whole(), lost: opt(whole()), why: opt(text()), owner: opt(text()) } },
  'webhook.received': {
    description: 'An inbound webhook endpoint was called (its URL, made on the Webhooks page). The body is what the sender sent (at most 32 KB of text, untrusted); headers keeps the content type, the sender and the event and signature headers of common senders.',
    title: 'Webhook {{name}} called', audience: P('owner'), untrusted: ['body', 'headers'],
    fields: { endpoint: text(), name: text(), owner: text(), method: text(), contentType: text(), body: text(), headers: r.map(r.text(), r.text()) } },
});

/** Every native event declaration, by group, as the `hub` system emits them. */
export const NATIVE_EVENTS: readonly EventDecl[] = [...CHATS, ...RUNS, ...FNS, ...RECORDS, ...SYSTEMS, ...CONNECTIONS, ...CONTEXT, ...MODELS, ...PEOPLE, ...HUB, ...EVENTS];

/** The bus events that never become stored events (too chatty, or not facts). */
export const NEVER_EVENTS = [
  'message.token', 'message.reasoning', 'message.cite', 'presence', 'ctx.trace.step', 'state.changed', 'delivery', 'handler', 'system.output', 'fn.stats', 'worker.task',
] as const;
