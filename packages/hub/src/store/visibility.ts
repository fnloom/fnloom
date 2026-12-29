/**
 * Who may see a row, as SQL: the access rules the access module checks one row at a time (`access/scope.ts`), written as
 * conditions the database applies while it filters, sorts and pages a list, so a list never reads rows it then drops,
 * and a person who sees little of a large table reads only what they see. Each takes the viewer (`Viewer`: the person,
 * the groups they are in, whether they are an admin, and the few rules read for them per request, `ViewerRules`).
 *
 * - **Context groups** (`contextGroupVisible`): from the group tree the store keeps (`context-tree.ts`). A person
 *   manages a group when any group from it up lets them in by its `manage` rule (its owner counts); they view it when
 *   they manage it, or when every group from it up lets them in by its `view` rule. Well-known groups without a row
 *   follow their defaults (`defaultGroup`): the top-level ones are viewed by everyone, `people/<person>` by that person
 *   (and whoever manages `people`), `systems/<system>` as `systems` is.
 * - **Context items** (`contextVisible`): their owner (a person, or a group they are in) always sees them; anyone
 *   else by their home group; a memory only in its scope (`seesOrigin`); a system's items only while the system is
 *   seen; an item made from a resource only while the resource's root is.
 * - **Resources** (`resourceVisible`): a system's by its roots (`uriVisible`); a file the hub keeps by its own record
 *   (`fileVisible`): its owner, whoever it is shared with, and whoever sees something its owner used it in.
 * - **Uses of kept files** (`fileUseVisible`): whoever sees the chat, record or context item that uses the file.
 * - **Types** (`typeVisible`), **chats** (`sessionVisible`), **model calls** (`ownSessionsOnly`).
 *
 * These are also what database row-level security would call: a policy is the same condition with the viewer read
 * from the request's settings instead of bound here. Lists still check each row in the hub as well (`SqlSource.sees`),
 * a second line for what SQL leaves to the hub (which system serves a URI). A kept file has only this rule: the check of
 * one URI (`AccessScope.seesUri`) runs it too, so the two can't differ.
 */
import { type ActorId, type FileUseKind, type Sharing, type ShareRule, GRANT_EVERYONE, HUB_RESOURCE_ROOT, WELL_KNOWN_GROUPS } from '@fnloom/core';
import { type RawBuilder, type SqlBool, sql } from 'kysely';
import type { StoreSql } from './driver.ts';

type Condition = RawBuilder<SqlBool>;

const TRUE: Condition = sql<SqlBool>`1 = 1`;
const FALSE: Condition = sql<SqlBool>`1 = 0`;

/** A root's rule for one person: the root's URI and whether its sharing lets them in. */
export interface RootRule {
  readonly uri: string;
  readonly allowed: boolean;
}

/** What a request knows of the viewer's rules besides the tree: the systems hidden from them and the resource roots. */
export interface ViewerRules {
  /** Systems whose access rule keeps the viewer out. */
  readonly hiddenSystems: readonly string[];
  /** Every resource root's rule for the viewer (the closest root above a URI decides). */
  readonly roots: readonly RootRule[];
  /**
   * Context items an access row of their own keeps the viewer out of: rows from before an item's group decided who sees
   * it (`access.set` no longer writes them), which the per-item check still reads.
   */
  readonly hiddenContext?: readonly string[];
}

/**
 * The viewer as SQL the database works out for itself, in place of values bound for one request: what a row-level
 * security policy reads from the connection's settings (an extension's store driver writes it). With claims, a
 * `Viewer`'s `actor` and `groups` are not read, and `admin` and `rules` should be left out: a policy is the structural
 * rule, never narrower than the app's (the per-request extras only narrow, so they stay in the app).
 */
export interface ViewerClaims {
  /** The person, as text. */
  readonly actor: RawBuilder<unknown>;
  /** The person as the dialect compares a value read from inside JSON (`StoreSql.cell(…, true)`). */
  readonly actorJson: RawBuilder<unknown>;
  /** A text value is the person or one of their groups. */
  peopleIn(value: RawBuilder<unknown>): Condition;
  /**
   * A text value is the person, one of their groups, or `also` (everyone's grant), as one `= any(…)` an index on the
   * value serves (an `or` of two made Postgres read every grant).
   */
  peopleOrIn(value: RawBuilder<unknown>, also: string): Condition;
  /** A value read from inside JSON is the person or one of their groups. */
  peopleJsonIn(value: RawBuilder<unknown>): Condition;
  /** The person's own context group, `people/<person>`, as text. */
  readonly personGroup: RawBuilder<unknown>;
  /** A session id, read from inside JSON, is a chat the person reads (a session memory's chat). */
  chatJsonIn(value: RawBuilder<unknown>): Condition;
  /** A session id, as text, is a chat the person reads. */
  chatIn(value: RawBuilder<unknown>): Condition;
  /**
   * A kept file (its URI, as text) has a use the person reads: a policy reads `fileUses` under that table's own policy
   * (`fileUseVisible`'s rule), once per file, instead of writing the rule over every use into the file's rule again.
   * Without it, `fileVisible` writes the uses' rule itself.
   */
  fileUsed?(uri: RawBuilder<unknown>): Condition;
}

/** Who is looking. */
export interface Viewer {
  readonly actor: ActorId;
  /** The groups (of people) the person is in. */
  readonly groups: readonly ActorId[];
  readonly admin: boolean;
  /** The chat a memory is asked from (a session memory shows only there). */
  readonly session?: string | undefined;
  readonly rules?: ViewerRules | undefined;
  /** The viewer as SQL the database works out (a row-level security policy), instead of `actor` and `groups`. */
  readonly claims?: ViewerClaims | undefined;
}

/** The person and their groups: who a rule naming people can name for them. */
function people(viewer: Viewer): string[] {
  return [viewer.actor, ...viewer.groups];
}

/** A text value is the viewer or one of their groups. */
function peopleIn(viewer: Viewer, value: RawBuilder<unknown>): Condition {
  return viewer.claims === undefined ? inList(value, people(viewer)) : viewer.claims.peopleIn(value);
}

/** A value read from inside JSON is the viewer or one of their groups. */
function peopleJsonIn(dialect: StoreSql, viewer: Viewer, value: RawBuilder<unknown>): Condition {
  return viewer.claims === undefined ? jsonIn(dialect, value, people(viewer)) : viewer.claims.peopleJsonIn(value);
}

/** The viewer, as text. */
function actorOf(viewer: Pick<Viewer, 'actor' | 'claims'>): RawBuilder<unknown> {
  return viewer.claims === undefined ? sql`${viewer.actor}` : viewer.claims.actor;
}

/** The viewer, as the dialect compares a value read from inside JSON. */
function actorJson(dialect: StoreSql, viewer: Viewer): RawBuilder<unknown> {
  return viewer.claims === undefined ? sql`${dialect.cell(viewer.actor, true)}` : viewer.claims.actorJson;
}

/** `value in (…)` over a bound list (false for an empty one). */
function inList(value: RawBuilder<unknown>, list: readonly unknown[]): Condition {
  return list.length === 0 ? FALSE : sql<SqlBool>`${value} in (${sql.join([...list])})`;
}

/** A JSON value (`jsonValue`) as one of these texts. */
function jsonIn(dialect: StoreSql, value: RawBuilder<unknown>, list: readonly string[]): Condition {
  return list.length === 0 ? FALSE : sql<SqlBool>`${value} in (${sql.join(list.map((item) => dialect.cell(item, true)))})`;
}

/** The text at a path in a JSON column: the driver's own reading, or the JSON value cast to text (a string keeps its quotes). */
export function jsonTextOf(dialect: StoreSql, column: RawBuilder<unknown>, path: string): { readonly value: RawBuilder<unknown>; readonly quoted: boolean } {
  return dialect.jsonText === undefined ? { value: sql`cast(${dialect.jsonValue(column, path)} as text)`, quoted: true } : { value: dialect.jsonText(column, path), quoted: false };
}

/** A column of a named table (`"context"."group"`), so a sub-select's own columns never shadow it. */
const col = (table: string, column: string): RawBuilder<unknown> => sql.ref(`${table}.${column}`);

const TREE = sql.table('contextGroupTree');
const GRANTS = sql.table('contextGroupGrants');

/** The groups whose `rule` lets one of the viewer's principals in (themselves, their groups, everyone), by the grants' index. */
function granted(viewer: Viewer, rule: 'view' | 'manage'): RawBuilder<unknown> {
  const who = sql.ref('gr.who');
  const lets = viewer.claims === undefined ? sql<SqlBool>`${who} in (${sql.join([GRANT_EVERYONE, ...people(viewer)])})` : viewer.claims.peopleOrIn(who, GRANT_EVERYONE);
  return sql`select gr.${sql.ref('group')} from ${GRANTS} as gr where ${lets} and gr.${sql.ref('rule')} = ${rule}`;
}

/** The groups the viewer manages: those with a group from them up whose `manage` rule lets them in. */
function managedGroups(viewer: Viewer): RawBuilder<unknown> {
  return sql`select mt.${sql.ref('group')} from ${TREE} as mt where mt.${sql.ref('ancestor')} in (${granted(viewer, 'manage')})`;
}

/** The groups that keep the viewer out by a `view` rule somewhere from them up (before managing is counted). */
function blockedGroups(viewer: Viewer): RawBuilder<unknown> {
  return sql`select bt.${sql.ref('group')} from ${TREE} as bt where bt.${sql.ref('open')} = 0 and bt.${sql.ref('ancestor')} not in (${granted(viewer, 'view')})`;
}

/** Whether the tree has a group (its own step). */
function known(group: RawBuilder<unknown>): Condition {
  return sql<SqlBool>`exists (select 1 from ${TREE} as kt where kt.${sql.ref('group')} = ${group} and kt.${sql.ref('depth')} = 0)`;
}

/** Whether the viewer views a group in the tree: managing it, or no view rule from it up keeping them out. */
function viewsKnown(viewer: Viewer, group: RawBuilder<unknown>): Condition {
  return sql<SqlBool>`(${group} in (${managedGroups(viewer)}) or (${known(group)} and ${group} not in (${blockedGroups(viewer)})))`;
}

/**
 * A text's first characters are this prefix (by length, never `like`: a prefix may hold `%` or `_`). The length is in
 * code points, as SQLite's and Postgres' `substr` count, never JS's UTF-16 units: a prefix with an emoji would otherwise
 * be cut too long and match nothing.
 */
function startsWith(value: RawBuilder<unknown>, prefix: string): Condition {
  return sql<SqlBool>`substr(${value}, 1, ${Array.from(prefix).length}) = ${prefix}`;
}

/** A text starts with a prefix ending in `/`, as a range an index serves: from the prefix to just past its `/`. */
function prefixRange(value: RawBuilder<unknown>, prefix: `${string}/`): Condition {
  return sql<SqlBool>`(${value} >= ${prefix} and ${value} < ${`${prefix.slice(0, -1)}0`})`;
}

const TOP_LEVEL = Object.values(WELL_KNOWN_GROUPS);

/**
 * Whether the viewer views a context group (an id, as SQL): by the tree for a group in it; by the well-known defaults
 * for one that isn't (`defaultGroup`); never for any other id. Admins view every group.
 */
export function contextGroupVisible(viewer: Viewer, group: RawBuilder<unknown>): Condition {
  if (viewer.admin) return TRUE;
  const systems = sql`${WELL_KNOWN_GROUPS.systems}`;
  const people = sql`${WELL_KNOWN_GROUPS.people}`;
  const systemsViewed = sql<SqlBool>`(${viewsKnown(viewer, systems)} or not ${known(systems)})`;
  const defaults = sql<SqlBool>`(${inList(group, TOP_LEVEL)}
    or (${startsWith(group, 'people/')} and (${group} = ${viewer.claims === undefined ? sql`${`people/${viewer.actor}`}` : viewer.claims.personGroup} or ${people} in (${managedGroups(viewer)})))
    or (${startsWith(group, 'systems/')} and ${systemsViewed}))`;
  return sql<SqlBool>`(${viewsKnown(viewer, group)} or (not ${known(group)} and ${defaults}))`;
}

/**
 * Whether a sharing (as JSON in a column) lets the viewer in, as `letsIn` reads it: public; its owner; or shared with
 * them or one of their groups. A rule without an owner (a type's audience) lets no owner in.
 */
export function sharingLetsIn(dialect: StoreSql, viewer: Viewer, column: RawBuilder<unknown>): Condition {
  const visibility = dialect.jsonValue(column, '$.visibility');
  const owner = dialect.jsonValue(column, '$.owner');
  const named = dialect.anyElement(column, '$.with', (who) => peopleJsonIn(dialect, viewer, who));
  // each part true or false, never null (an absent owner or visibility), so `not` of it is too
  return sql<SqlBool>`(coalesce(${visibility} = ${dialect.cell('public', true)}, 1 = 0) or coalesce(${owner} = ${actorJson(dialect, viewer)}, 1 = 0)
    or (coalesce(${visibility} = ${dialect.cell('shared', true)}, 1 = 0) and ${named}))`;
}

/** A sharing or a rule, in JS, as `sharingLetsIn` reads it in SQL (for rows read whole: roots, systems). */
export function letsInSharing(sharing: Partial<Pick<Sharing, 'owner'>> & ShareRule, viewer: Pick<Viewer, 'actor' | 'groups'>): boolean {
  if (sharing.visibility === 'public' || sharing.owner === viewer.actor) return true;
  return sharing.visibility === 'shared' && sharing.with.some((who) => who === viewer.actor || viewer.groups.includes(who));
}

/**
 * Whether a URI (text, as SQL) is seen through its resource roots: the closest root above it decides (`underRoot`), and
 * a URI under no root is seen. `quoted`: the URI is JSON text with its quotes (`jsonTextOf` without the driver's own).
 */
export function uriVisible(viewer: Viewer, uri: RawBuilder<unknown>, quoted = false): Condition {
  const roots = viewer.rules?.roots ?? [];
  if (viewer.admin || roots.every((root) => root.allowed)) return TRUE;
  const quote = (text: string): string => (quoted ? JSON.stringify(text).slice(0, -1) : text);
  const whole = (text: string): string => (quoted ? JSON.stringify(text) : text);
  // longest first, so the closest root above a URI is the first that holds it
  const sorted = [...roots].sort((a, b) => b.uri.length - a.uri.length);
  const cases = sorted.map((root) => {
    const folder = root.uri.endsWith('/') ? root.uri : `${root.uri}/`;
    return sql`when ${uri} = ${whole(root.uri)} or ${startsWith(uri, quote(folder))} then ${root.allowed ? sql`1` : sql`0`}`;
  });
  return sql<SqlBool>`(case ${sql.join(cases, sql` `)} else 1 end) = 1`;
}

/** A system's name (as SQL) is not one hidden from the viewer. */
export function systemVisible(viewer: Viewer, system: RawBuilder<unknown>): Condition {
  const hidden = viewer.rules?.hiddenSystems ?? [];
  return viewer.admin || hidden.length === 0 ? TRUE : sql<SqlBool>`(${system} is null or ${system} not in (${sql.join([...hidden])}))`;
}

/**
 * Whether the viewer sees a row of `context` (`table`, the name the outer query reads it by): `seesContextAs` in SQL.
 * Its system seen; its owner (stored, else a memory's author, else whoever made it) being them or a group of theirs, or
 * its home group viewed; a memory in its scope; a resource-made item's root seen.
 */
export function contextVisible(dialect: StoreSql, viewer: Viewer, table = 'context'): Condition {
  // a row's origin and memory scope from its columns (`store/derived.ts`), or from its JSON for a row written before
  // them (an older hub's write, until the data step fills it): the same rule either way. Row-level security's policy
  // is this too, so a row the step hasn't reached is checked by its JSON, never let through
  const filled = sql<SqlBool>`${col(table, 'originType')} is not null`;
  const fromColumns = contextRule(viewer, table, columnOrigin(dialect, viewer, table));
  const fromJson = contextRule(viewer, table, jsonOrigin(dialect, viewer, table));
  return sql<SqlBool>`((${filled} and ${fromColumns}) or (not ${filled} and ${fromJson}))`;
}

/** What `contextVisible` asks of a row's origin, as SQL. */
interface OriginParts {
  readonly isMemory: Condition;
  readonly isResource: Condition;
  /** The memory's author is the viewer / one of the viewer's principals. */
  readonly byMe: Condition;
  readonly byMine: Condition;
  /** The memory's scope is `everyone`; `user` and the viewer; `session` and a chat the viewer reads from. */
  readonly forEveryone: Condition;
  readonly forMe: Condition;
  readonly inChat: Condition;
  /** A resource-made item's URI is seen through its roots. */
  readonly uriSeen: Condition;
}

/** The origin parts from the derived columns. */
function columnOrigin(dialect: StoreSql, viewer: Viewer, table: string): OriginParts {
  const type = col(table, 'originType');
  const to = col(table, 'memoryTo');
  const target = col(table, 'memoryFor');
  const author = col(table, 'memoryAuthor');
  const me = actorOf(viewer);
  const inChat = viewer.claims !== undefined ? sql<SqlBool>`(${to} = 'session' and ${viewer.claims.chatIn(target)})`
    : viewer.session === undefined ? FALSE : sql<SqlBool>`(${to} = 'session' and ${target} = ${viewer.session})`;
  return {
    isMemory: sql<SqlBool>`${type} = 'memory'`, isResource: sql<SqlBool>`${type} = 'resource'`,
    byMe: sql<SqlBool>`${author} = ${me}`, byMine: peopleIn(viewer, author),
    forEveryone: sql<SqlBool>`${to} = 'everyone'`, forMe: sql<SqlBool>`(${to} = 'user' and ${target} = ${me})`, inChat,
    // only resource-made items have a URI, inside their JSON (read only for them, and only when a root narrows)
    uriSeen: uriOf(dialect, viewer, table),
  };
}

/** The origin parts from the row's JSON (a row written before the columns). */
function jsonOrigin(dialect: StoreSql, viewer: Viewer, table: string): OriginParts {
  const origin = col(table, 'origin');
  const type = sql`coalesce(${dialect.jsonValue(origin, '$.type')}, ${dialect.cell('system', true)})`;
  const author = dialect.jsonValue(origin, '$.author');
  const to = dialect.jsonValue(origin, '$.scope.to');
  const me = actorJson(dialect, viewer);
  const session = dialect.jsonValue(origin, '$.scope.session');
  // the chat a memory is asked from; with claims, any chat the viewer reads (the app narrows it to the one asked from)
  const inChat = viewer.claims !== undefined ? sql<SqlBool>`(${to} = ${dialect.cell('session', true)} and ${viewer.claims.chatJsonIn(session)})`
    : viewer.session === undefined ? FALSE : sql<SqlBool>`(${to} = ${dialect.cell('session', true)} and ${session} = ${dialect.cell(viewer.session, true)})`;
  return {
    isMemory: sql<SqlBool>`${type} = ${dialect.cell('memory', true)}`, isResource: sql<SqlBool>`${type} = ${dialect.cell('resource', true)}`,
    byMe: sql<SqlBool>`${author} = ${me}`, byMine: peopleJsonIn(dialect, viewer, author),
    forEveryone: sql<SqlBool>`${to} = ${dialect.cell('everyone', true)}`,
    forMe: sql<SqlBool>`(${to} = ${dialect.cell('user', true)} and ${dialect.jsonValue(origin, '$.scope.user')} = ${me})`, inChat,
    uriSeen: uriOf(dialect, viewer, table),
  };
}

/** A resource-made item's URI seen through its roots (true when no root narrows the viewer's view). */
function uriOf(dialect: StoreSql, viewer: Viewer, table: string): Condition {
  const uri = jsonTextOf(dialect, col(table, 'origin'), '$.uri');
  return uriVisible(viewer, uri.value, uri.quoted);
}

/** `seesContextAs` in SQL over one reading of the origin (`OriginParts`). */
function contextRule(viewer: Viewer, table: string, o: OriginParts): Condition {
  // a memory: always its author; else as its scope says
  const scoped = sql<SqlBool>`(not ${o.isMemory} or ${o.byMe} or ${o.forEveryone} or ${o.forMe} or ${o.inChat})`;
  if (viewer.admin) return scoped;
  const owner = col(table, 'owner');
  const owned = sql<SqlBool>`(${peopleIn(viewer, owner)} or (${owner} is null and ((${o.isMemory} and ${o.byMine}) or (not ${o.isMemory} and ${peopleIn(viewer, col(table, 'createdBy'))}))))`;
  const resource = sql<SqlBool>`(not ${o.isResource} or ${o.uriSeen})`;
  const hidden = viewer.rules?.hiddenContext ?? [];
  const ownRow = hidden.length === 0 ? TRUE : sql<SqlBool>`${col(table, 'name')} not in (${sql.join([...hidden])})`;
  return sql<SqlBool>`(${systemVisible(viewer, col(table, 'system'))} and ${ownRow} and (${owned} or ${contextGroupVisible(viewer, col(table, 'group'))}) and ${scoped} and ${resource})`;
}

/** Whether the viewer sees a type (`types`): its system seen, and its audience, when it has one, letting them in. */
export function typeVisible(dialect: StoreSql, viewer: Viewer, table = 'types'): Condition {
  if (viewer.admin) return TRUE;
  const audience = col(table, 'audience');
  return sql<SqlBool>`(${systemVisible(viewer, col(table, 'system'))} and (${audience} is null or ${sharingLetsIn(dialect, viewer, audience)}))`;
}

/**
 * How a read of `resources` finds the files the viewer sees through what uses them: for a `list`, all of them at once;
 * for a few `rows` named by URI, only what uses those.
 */
export type FileGrants = 'list' | 'rows';

/**
 * Whether the viewer sees a resource (`resources`): its system seen, and a system's resource by its closest root, a file
 * the hub keeps by its own record (`fileVisible`).
 */
export function resourceVisible(dialect: StoreSql, viewer: Viewer, table = 'resources', grants: FileGrants = 'list'): Condition {
  if (viewer.admin) return TRUE;
  const uri = col(table, 'uri');
  const kept = prefixRange(uri, HUB_RESOURCE_ROOT);
  return sql<SqlBool>`(${systemVisible(viewer, col(table, 'system'))} and ((not ${kept} and ${uriVisible(viewer, uri)}) or (${kept} and ${fileVisible(dialect, viewer, table, grants)})))`;
}

/**
 * Whether the viewer sees a file the hub keeps (`ResourceRecord.owner` and `share`):
 *
 * - it is theirs;
 * - its `share` lets them in. For a file that is nobody's (a web page, a context source's file) its folders' roots must
 *   too; a folder's sharing never opens a person's file;
 * - its owner used it in something the viewer sees now (`FileUse`).
 *
 * A row no writer has given a `share` yet (an older hub's, until the data step fills it) goes by where it came from: a
 * web page and a source's file are open, an upload is its uploader's, anything else is the admins' alone.
 */
function fileVisible(dialect: StoreSql, viewer: Viewer, table: string, grants: FileGrants): Condition {
  const owner = col(table, 'owner');
  const share = col(table, 'share');
  const source = col(table, 'source');
  const uri = col(table, 'uri');
  const from = (kind: string): Condition => sql<SqlBool>`coalesce(${dialect.jsonValue(source, '$.from')} = ${dialect.cell(kind, true)}, 1 = 0)`;
  const throughRoots = uriVisible(viewer, uri);
  const mine = sql<SqlBool>`coalesce(${owner} = ${actorOf(viewer)}, 1 = 0)`;
  const shared = sql<SqlBool>`(${share} is not null and ${sharingLetsIn(dialect, viewer, share)} and (${owner} is not null or ${throughRoots}))`;
  const unwritten = sql<SqlBool>`(${share} is null and (((${from('web')} or ${from('source')}) and ${throughRoots})
    or (${from('upload')} and coalesce(${dialect.jsonValue(source, '$.by')} = ${actorJson(dialect, viewer)}, 1 = 0))))`;
  const used = viewer.claims?.fileUsed?.(uri) ?? usedVisible(dialect, viewer, uri, grants);
  return sql<SqlBool>`(${mine} or ${shared} or ${unwritten} or (${owner} is not null and ${used}))`;
}

const USES = sql.table('fileUses');

/**
 * A use of a kept file (`FileUse`, a row of `fileUses` the outer query reads as `table`) the viewer sees, one condition
 * per kind of holder: a chat of theirs or shared with them, a stored record everyone who sees its type sees, a context
 * item they see.
 */
function useParts(dialect: StoreSql, viewer: Viewer, table: string): { readonly chat: Condition; readonly record: Condition; readonly context: Condition } {
  const holder = col(table, 'holder');
  const me = actorOf(viewer);
  const ofKind = (kind: FileUseKind): Condition => sql<SqlBool>`${col(table, 'kind')} = ${kind}`;
  const chat = sql<SqlBool>`(${ofKind('chat')} and ${holder} in (select ush.${sql.ref('session')} from ${sql.table('sessionShares')} as ush where ush.${sql.ref('user')} = ${me}
    union all select uos.${sql.ref('id')} from ${sql.table('sessions')} as uos where uos.${sql.ref('owner')} = ${me}))`;
  // a record of a type each person has their own of is never shared, whoever wrote its use
  const record = sql<SqlBool>`(${ofKind('record')} and exists (select 1 from ${sql.table('records')} as ur where ur.${sql.ref('_key')} = ${holder} and ur.${sql.ref('owner')} is null
    and exists (select 1 from ${sql.table('types')} as ut where ut.${sql.ref('_key')} = ur.${sql.ref('type')} and ${typeVisible(dialect, viewer, 'ut')})))`;
  const context = sql<SqlBool>`(${ofKind('context')} and exists (select 1 from ${sql.table('context')} as uc where uc.${sql.ref('_key')} = ${holder} and ${contextVisible(dialect, viewer, 'uc')}))`;
  return { chat, record, context };
}

/**
 * Whether the viewer sees a use of a kept file (`fileUses`, `FileUse`): it is in something they see now (`useParts`).
 * Who sees a file through what uses it (`fileVisible`) is this rule over the file's uses; a row-level security policy on
 * `fileUses` is this rule or a superset of it, so a person reads only the uses they could see a file by.
 */
export function fileUseVisible(dialect: StoreSql, viewer: Viewer, table = 'fileUses'): Condition {
  if (viewer.admin) return TRUE;
  const { chat, record, context } = useParts(dialect, viewer, table);
  return sql<SqlBool>`(${chat} or ${record} or ${context})`;
}

/** Whether something the viewer sees now uses a file (`fileUseVisible` over the file's uses). */
function usedVisible(dialect: StoreSql, viewer: Viewer, uri: RawBuilder<unknown>, grants: FileGrants): Condition {
  if (grants === 'rows') return sql<SqlBool>`exists (select 1 from ${USES} as fu where ${sql.ref('fu.uri')} = ${uri} and ${fileUseVisible(dialect, viewer, 'fu')})`;
  // a list: each kind of use on its own, so the database works each set out once and hashes it
  const { chat, record, context } = useParts(dialect, viewer, 'fu');
  const some = (condition: Condition): RawBuilder<unknown> => sql`select ${sql.ref('fu.uri')} from ${USES} as fu where ${condition}`;
  return sql<SqlBool>`${uri} in (${some(chat)} union all ${some(record)} union all ${some(context)})`;
}

/**
 * Whether the viewer sees a vault entry (`vaultEntries`), as `VaultService.#visible`: its owner, or its `use` or `change`
 * rule lets them in (each with the entry's owner, which the owner column already covers).
 */
export function vaultEntryVisible(dialect: StoreSql, viewer: Viewer, table = 'vaultEntries'): Condition {
  if (viewer.admin) return TRUE;
  return sql<SqlBool>`(${col(table, 'owner')} = ${actorOf(viewer)} or ${sharingLetsIn(dialect, viewer, col(table, 'use'))} or ${sharingLetsIn(dialect, viewer, col(table, 'change'))})`;
}

/** The chats a person has in their list: their own, and those shared with them (`sessionShares`). */
export function sessionVisible(viewer: Pick<Viewer, 'actor' | 'claims'>, table = 'sessions'): Condition {
  const me = actorOf(viewer);
  return sql<SqlBool>`(${col(table, 'owner')} = ${me}
    or ${col(table, 'id')} in (select sh.${sql.ref('session')} from ${sql.table('sessionShares')} as sh where sh.${sql.ref('user')} = ${me}))`;
}

/** The rows of a person's own chats (a member's model calls): `session in (their chats)`, the chats read by the database. */
export function ownSessionsOnly(viewer: Pick<Viewer, 'actor' | 'claims'>, table: string): Condition {
  return sql<SqlBool>`${col(table, 'session')} in (select os.${sql.ref('id')} from ${sql.table('sessions')} as os where os.${sql.ref('owner')} = ${actorOf(viewer)})`;
}

/**
 * Which of the tree's groups (its rows at depth 0, `contextGroupTree` read as `table`) fall in one of the sets a
 * person's scope keeps for its checks one item at a time (`AccessService.scope`): those they manage; those that keep
 * them out (and they don't manage); and the people's and systems' own groups with a row that they view (the rest of
 * those follow the defaults). Each is small next to the tree: groups given to them, groups kept from them.
 */
export function treeGroupsIn(viewer: Viewer, which: 'managed' | 'blocked' | 'viewedOwnGroups', table = 'contextGroupTree'): Condition {
  const group = col(table, 'group');
  const self = sql<SqlBool>`${col(table, 'depth')} = 0`;
  switch (which) {
    case 'managed': return sql<SqlBool>`(${self} and ${group} in (${managedGroups(viewer)}))`;
    case 'blocked': return sql<SqlBool>`(${self} and ${group} in (${blockedGroups(viewer)}) and ${group} not in (${managedGroups(viewer)}))`;
    // the prefixes as ranges (text compares by code point on every driver), so the tree's (group, depth) index serves them, not a scan
    case 'viewedOwnGroups': return sql<SqlBool>`(${self} and (${prefixRange(group, 'people/')} or ${prefixRange(group, 'systems/')}) and ${viewsKnown(viewer, group)})`;
  }
}

/** The access rows a person's scope reads (`table` read as `access`): those that keep them out, and every resource root. */
export function accessRowsFor(dialect: StoreSql, viewer: Viewer, table = 'access'): Condition {
  const key = col(table, '_key');
  const root = startsWith(key, 'root:');
  return sql<SqlBool>`((${col(table, 'scoped')} = 1 or ${col(table, 'scoped')} is null) and (${root} or not ${sharingLetsIn(dialect, viewer, col(table, 'sharing'))}))`;
}
