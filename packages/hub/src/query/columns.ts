/**
 * Where each field of a list the database filters lives in its table's row (`ListColumn`), for `HubStore.lists`: the
 * one map from a list's fields (`LIST_FIELDS`) to SQL, read by the list's source and by the fns and context search
 * (`FnSearchQuery.filters`), so a filter means the same in both. Each map names every field of its list, and reads an
 * absent value as the list's accessor does.
 */
import { FORMAT_FAMILY, type ListField } from '@fnloom/core';
import { type RawBuilder, sql } from 'kysely';
import type { ListColumn } from '../store/index.ts';
import type { StoreSql } from '../store/driver.ts';
import { jsonTextOf } from '../store/visibility.ts';

/** A number inside a JSON column, as a number SQL can add up (a JSON value is `jsonb` on Postgres). */
function jsonNumber(dialect: StoreSql, column: string, path: string): RawBuilder<unknown> {
  return sql`cast(${dialect.jsonValue(sql.ref(column), path)} as double precision)`;
}

/** The time from `from` (or `fallback` when absent) to `to`, never below 0; absent until `to` is set. */
function span(to: string, from: string, fallback: string): RawBuilder<unknown> {
  const took = sql`${sql.ref(to)} - coalesce(${sql.ref(from)}, ${sql.ref(fallback)})`;
  return sql`case when ${took} < 0 then 0 else ${took} end`;
}

/** The context list's fields in the `context` table. */
export const CONTEXT_COLUMNS = {
  name: { column: 'name' },
  system: { column: 'system' },
  // a system's own context has no origin
  origin: { column: 'origin', path: '$.type', absent: 'system' },
  tags: { column: 'decl', path: '$.tags', each: true },
  // rows stored before statuses read as active (the store migration writes theirs)
  status: { column: 'status', absent: 'active' },
  askedBy: { column: 'askedBy' },
  stale: { column: 'stale' },
  tokens: { column: 'tokens', path: '$.full' },
  lastModified: { column: 'lastModified' },
  updatedAt: { column: 'updatedAt' },
  // every row written since groups has one (the store fills it, and the migration fills older rows)
  group: { column: 'group' },
  owner: { column: 'owner' },
} as const satisfies { readonly [F in ListField<'contexts'>]: ListColumn };

/** The notification list's fields in the `notifications` table, and whose they are (`user`). */
export const NOTIFICATION_COLUMNS = {
  kind: { column: 'reason' },
  read: { column: 'read' },
  createdAt: { column: 'createdAt' },
  user: { column: 'user' },
} as const satisfies { readonly [F in ListField<'notifications'>]: ListColumn } & Readonly<Record<string, ListColumn>>;

/** SSO: the people list's fields in the `actors` table, and the kind that makes a row a person. */
export const USER_COLUMNS = {
  name: { column: 'name' },
  email: { column: 'email' },
  role: { column: 'role' },
  disabled: { column: 'disabled', absent: false },
  createdAt: { column: 'createdAt' },
  kind: { column: 'kind' },
} as const satisfies { readonly [F in ListField<'users'>]: ListColumn } & Readonly<Record<string, ListColumn>>;

/** What a person's free text matches: their name and email. */
export const USER_TEXT: readonly ListColumn[] = [USER_COLUMNS.name, USER_COLUMNS.email];

/** SSO: the groups list's fields in the `actors` table, and the kind that makes a row a group. */
export const GROUP_COLUMNS = {
  name: { column: 'name' },
  createdAt: { column: 'createdAt' },
  kind: { column: 'kind' },
} as const satisfies { readonly [F in ListField<'groups'>]: ListColumn } & Readonly<Record<string, ListColumn>>;

/** What a group's free text matches: its name and what it is about. */
export const GROUP_TEXT: readonly ListColumn[] = [GROUP_COLUMNS.name, { column: 'about' }];

/** What a notification's free text matches: its kind, title and body. */
export const NOTIFICATION_TEXT: readonly ListColumn[] = [NOTIFICATION_COLUMNS.kind, { column: 'title' }, { column: 'body' }];

/** The runs list's fields in the `runs` table, and the id free text also matches. */
export const RUN_COLUMNS = {
  fn: { column: 'fn' }, system: { column: 'system' }, status: { column: 'status' }, session: { column: 'session' }, actor: { column: 'actor' },
  cost: { column: 'cost' },
  duration: { column: 'endedAt', compute: () => span('endedAt', 'startedAt', 'createdAt') },
  createdAt: { column: 'createdAt' }, endedAt: { column: 'endedAt' },
  id: { column: 'id' },
} as const satisfies { readonly [F in ListField<'runs'>]: ListColumn } & Readonly<Record<string, ListColumn>>;

/** What a run's free text matches: its text fields and its id. */
export const RUN_TEXT: readonly ListColumn[] = [RUN_COLUMNS.fn, RUN_COLUMNS.system, RUN_COLUMNS.status, RUN_COLUMNS.session, RUN_COLUMNS.actor, RUN_COLUMNS.id];

/**
 * The tokens a model call used, where its modality counts them (`callTokens`): a chat's prompt (with cached and cache
 * writes), output and reasoning; an embedding's or a decision's tokens; none for the rest.
 */
function callTokens(dialect: StoreSql): RawBuilder<unknown> {
  const n = (path: string) => jsonNumber(dialect, 'units', path);
  const z = (path: string) => sql`coalesce(${n(path)}, 0)`;
  return sql`case ${sql.ref('modality')} when 'chat' then ${n('$.input')} + ${z('$.cached')} + ${z('$.cacheWrite')} + ${n('$.output')} + ${z('$.reasoning')}
    when 'embed' then ${n('$.tokens')} when 'decide' then ${n('$.tokens')} else null end`;
}

/** The model-calls list's fields in the `modelCalls` table. */
export const MODEL_CALL_COLUMNS = {
  modality: { column: 'modality' }, model: { column: 'model' }, provider: { column: 'provider' }, system: { column: 'system' }, status: { column: 'status' },
  session: { column: 'session' }, cost: { column: 'cost' },
  tokens: { column: 'units', compute: callTokens },
  duration: { column: 'total' }, createdAt: { column: 'startedAt' },
  fn: { column: 'fn' }, purpose: { column: 'purpose' },
} as const satisfies { readonly [F in ListField<'modelCalls'>]: ListColumn } & Readonly<Record<string, ListColumn>>;

/** What a model call's free text matches: its text fields, its fn and its purpose. */
export const MODEL_CALL_TEXT: readonly ListColumn[] = [
  MODEL_CALL_COLUMNS.modality, MODEL_CALL_COLUMNS.model, MODEL_CALL_COLUMNS.provider, MODEL_CALL_COLUMNS.system, MODEL_CALL_COLUMNS.status, MODEL_CALL_COLUMNS.session,
  MODEL_CALL_COLUMNS.fn, MODEL_CALL_COLUMNS.purpose,
];

/** The LLM-calls list's fields in the `llmInteractions` table. */
export const LLM_CALL_COLUMNS = {
  model: { column: 'model' }, system: { column: 'system' }, status: { column: 'status' }, session: { column: 'session' }, cost: { column: 'cost' },
  tokens: { column: 'usage', compute: (dialect) => sql`${jsonNumber(dialect, 'usage', '$.input')} + ${jsonNumber(dialect, 'usage', '$.output')}` },
  duration: { column: 'endedAt', compute: () => span('endedAt', 'startedAt', 'queuedAt') },
  createdAt: { column: 'queuedAt' },
} as const satisfies { readonly [F in ListField<'llmCalls'>]: ListColumn } & Readonly<Record<string, ListColumn>>;

/** What an LLM call's free text matches: its text fields. */
export const LLM_CALL_TEXT: readonly ListColumn[] = [LLM_CALL_COLUMNS.model, LLM_CALL_COLUMNS.system, LLM_CALL_COLUMNS.status, LLM_CALL_COLUMNS.session];

/** The chats list's fields in the `sessions` table, and what makes a row a chat of the list (not a fork or a subagent's). */
export const SESSION_COLUMNS = {
  title: { column: 'title' }, agent: { column: 'agent' }, status: { column: 'status' }, archived: { column: 'archived', absent: false }, folder: { column: 'folder' },
  createdAt: { column: 'createdAt' }, updatedAt: { column: 'updatedAt' },
  forkOf: { column: 'forkOf' }, subagentOf: { column: 'subagentOf' },
} as const satisfies { readonly [F in ListField<'sessions'>]: ListColumn } & Readonly<Record<string, ListColumn>>;

/** What a chat's free text matches: its title, agent and status. */
export const SESSION_TEXT: readonly ListColumn[] = [SESSION_COLUMNS.title, SESSION_COLUMNS.agent, SESSION_COLUMNS.status];

/** The format family of a resource (`familyOf`): its format's, else its mime type's major type for pictures and sound, else `other`. */
function resourceFamily(dialect: StoreSql): RawBuilder<unknown> {
  const format = dialect.jsonValue(sql.ref('stat'), '$.format');
  const byFamily = new Map<string, string[]>();
  for (const [name, family] of Object.entries(FORMAT_FAMILY)) byFamily.set(family, [...(byFamily.get(family) ?? []), name]);
  const known = [...byFamily].map(([family, formats]) => sql`when ${format} in (${sql.join(formats.map((f) => dialect.cell(f, true)))}) then ${family}`);
  const mime = jsonTextOf(dialect, sql.ref('stat'), '$.mime');
  const major = (kind: string) => sql`when substr(${mime.value}, 1, ${kind.length + 1 + (mime.quoted ? 1 : 0)}) = ${`${mime.quoted ? '"' : ''}${kind}/`} then ${kind}`;
  return sql`case ${sql.join(known, sql` `)} ${sql.join(['image', 'audio', 'video'].map(major), sql` `)} else 'other' end`;
}

/** The resources list's fields in the `resources` table, and the URI free text also matches. */
export const RESOURCE_COLUMNS = {
  name: { column: 'stat', path: '$.name' }, system: { column: 'system' },
  family: { column: 'stat', compute: resourceFamily },
  // a resource with no source is served by its system
  source: { column: 'source', path: '$.from', absent: 'system' },
  forms: { column: 'forms', path: '$', each: true },
  size: { column: 'stat', path: '$.size' }, seenAt: { column: 'seenAt' }, modifiedAt: { column: 'stat', path: '$.modifiedAt' },
  uri: { column: 'uri' },
} as const satisfies { readonly [F in ListField<'resources'>]: ListColumn } & Readonly<Record<string, ListColumn>>;

/** What a resource's free text matches: its text fields and its URI. */
export const RESOURCE_TEXT: readonly ListColumn[] = [RESOURCE_COLUMNS.name, RESOURCE_COLUMNS.system, RESOURCE_COLUMNS.family, RESOURCE_COLUMNS.source, RESOURCE_COLUMNS.forms, RESOURCE_COLUMNS.uri];

/** The types list's fields in the `types` table (`references`, a count of a list, is evaluated in the hub: `TYPE_IN_HUB`). */
export const TYPE_COLUMNS = {
  name: { column: 'name' }, system: { column: 'system' }, instance: { column: 'instance' },
  references: { column: 'references', path: '$' }, updatedAt: { column: 'updatedAt' },
  description: { column: 'description' },
} as const satisfies { readonly [F in ListField<'types'>]: ListColumn } & Readonly<Record<string, ListColumn>>;

/** What a type's free text matches: its text fields and its description. */
export const TYPE_TEXT: readonly ListColumn[] = [TYPE_COLUMNS.name, TYPE_COLUMNS.system, TYPE_COLUMNS.instance, TYPE_COLUMNS.description];

/** The fns list's fields in the `fns` table (`runs` and `failures` add up outcomes SQL can't name: evaluated in the hub). */
export const FN_COLUMNS = {
  name: { column: 'name' }, system: { column: 'system' }, kind: { column: 'decl', path: '$.kind' },
  // available: exactly `true` (anything else says what blocks it), as 1 or 0 like a flag column
  available: { column: 'available', compute: (dialect) => sql`case when ${dialect.jsonValue(sql.ref('available'), '$')} = ${dialect.cell(true, true)} then 1 else 0 end` }, paused: { column: 'paused' }, disabled: { column: 'disabled' },
  runs: { column: 'stats', path: '$.outcomes' }, failures: { column: 'stats', path: '$.outcomes' },
  averageCost: { column: 'stats', path: '$.averageCost' }, averageTime: { column: 'stats', path: '$.averageTime' }, lastRunAt: { column: 'stats', path: '$.lastRunAt' },
  updatedAt: { column: 'updatedAt' },
  description: { column: 'decl', path: '$.description' },
} as const satisfies { readonly [F in ListField<'fns'>]: ListColumn } & Readonly<Record<string, ListColumn>>;

/** What a fn's free text matches: its text fields and its description. */
export const FN_TEXT: readonly ListColumn[] = [FN_COLUMNS.name, FN_COLUMNS.system, FN_COLUMNS.kind, FN_COLUMNS.description];
