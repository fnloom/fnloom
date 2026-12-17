/**
 * The query standard: one filter and sort model for every list the hub serves (resources, fns, runs, model
 * calls, LLM calls, sessions, context, notifications, systems, types, the graph's nodes). Each list declares its fields once here, in
 * `LIST_FIELDS`; the hub filters, sorts and pages server side by that declaration (and refuses a query that breaks it,
 * with `queryProblems`); the web app's search box builds its filter menu and pills from it; and the hub fn
 * `hub/query` takes the same `ListQuery`, so the chat LLM sees exactly what a person does.
 */
import { z } from 'zod';
import { PageRequest, page } from './primitives.ts';
import { RUN_STATUSES } from './run.ts';
import { CONTEXT_ORIGIN_TYPES } from './context-graph.ts';
import { CONTEXT_ASKERS, CONTEXT_STATUSES } from './context-questions.ts';
import { RESOURCE_SOURCES, FORMAT_FAMILIES } from './resource-forms.ts';
import { MODALITIES, ModelCallStatus } from './model-calls.ts';
import { LlmStatus } from './records/runs.ts';
import { FormKind } from './resources.ts';
import { Audience } from './primitives.ts';
import { GRAPH_EDGE_KINDS, GRAPH_NODE_KINDS, GRAPH_STAGES } from './graph-kinds.ts';

// ─── Fields and operators ─────────────────────────────────────────────────────

/** What a field holds. `date` values are `Timestamp`s (ms since the epoch). */
export const FIELD_TYPES = ['text', 'enum', 'number', 'date', 'boolean'] as const;
export const FieldType = z.enum(FIELD_TYPES);
export type FieldType = z.infer<typeof FieldType>;

/**
 * Every filter operator. Which apply to a field follows from its type (`OPS_BY_TYPE`), and, for a field that holds a
 * list of values (`FieldDecl.many`), the list operators too (`LIST_OPS`).
 */
export const FILTER_OPS = ['is', 'isNot', 'in', 'notIn', 'gt', 'gte', 'lt', 'lte', 'between', 'empty', 'notEmpty', 'contains', 'has', 'hasAny', 'hasAll', 'hasNone'] as const;
export const FilterOp = z.enum(FILTER_OPS);
export type FilterOp = z.infer<typeof FilterOp>;

/** The operators each field type takes, in the order the filter menu offers them. */
export const OPS_BY_TYPE = {
  text: ['contains', 'is', 'isNot', 'in', 'notIn', 'empty', 'notEmpty'],
  enum: ['is', 'isNot', 'in', 'notIn', 'empty', 'notEmpty'],
  number: ['gt', 'gte', 'lt', 'lte', 'between', 'is', 'isNot', 'empty', 'notEmpty'],
  date: ['gt', 'gte', 'lt', 'lte', 'between', 'empty', 'notEmpty'],
  boolean: ['is'],
} as const satisfies Record<FieldType, readonly FilterOp[]>;

/**
 * The operators a field holding a list of values (`FieldDecl.many`: a record's `categories: text[]`, a context item's
 * tags) takes besides its type's: `has` one value, `hasAny` / `hasAll` / `hasNone` of several. Each compares whole
 * values, exactly. The type's own operators still apply, each holding when any of the list's values passes (`is`,
 * `contains`), or when none does (`isNot`, `notIn`); `empty` is a list with no values.
 */
export const LIST_OPS = ['has', 'hasAny', 'hasAll', 'hasNone'] as const satisfies readonly FilterOp[];

/** The operators a field takes, in the order the filter menu offers them: a list's own first, then its type's. */
export function opsOf(decl: Pick<FieldDecl, 'type' | 'many'>): readonly FilterOp[] {
  return decl.many === true ? [...LIST_OPS, ...OPS_BY_TYPE[decl.type]] : OPS_BY_TYPE[decl.type];
}

/** How an operator reads in a pill (`Cost > 0.01`, `Status in Running, Queued`). */
export const OP_LABELS = {
  is: 'is', isNot: 'is not', in: 'in', notIn: 'not in', gt: '>', gte: '≥', lt: '<', lte: '≤', between: 'between',
  empty: 'is empty', notEmpty: 'is not empty', contains: 'contains', has: 'has', hasAny: 'has any of', hasAll: 'has all of', hasNone: 'has none of',
} as const satisfies Record<FilterOp, string>;

/** A value a filter compares with: text (also enum values), a number (also dates), or a boolean. */
export const FilterValue = z.union([z.string(), z.number(), z.boolean()]);
export type FilterValue = z.infer<typeof FilterValue>;

/** The unit a number field is shown in, so pills and values read right (`$0.00042`, `1.2 s`). */
export const FieldUnit = z.enum(['usd', 'ms', 'tokens', 'bytes', 'count']);
export type FieldUnit = z.infer<typeof FieldUnit>;

/**
 * One filterable or sortable field of a list. `values` lists an enum's fixed values; `dynamic` says its values come
 * from the data (system names, models), offered by the `listValues` endpoint as the person types.
 */
export const FieldDecl = z.object({
  label: z.string(),
  type: FieldType,
  sortable: z.boolean(),
  filterable: z.boolean(),
  values: z.array(z.string()).readonly().optional(),
  dynamic: z.boolean().optional(),
  unit: FieldUnit.optional(),
  /** It holds a list of values (a context item's tags): it takes the list operators too (`LIST_OPS`, `opsOf`). */
  many: z.boolean().optional(),
});
export type FieldDecl = z.infer<typeof FieldDecl>;

// ─── The query ────────────────────────────────────────────────────────────────

const FieldKey = z.string().min(1);

/** One filter: a field, an operator, and the value(s) its operator needs. */
export const Filter = z.discriminatedUnion('op', [
  z.object({ field: FieldKey, op: z.enum(['is', 'isNot', 'gt', 'gte', 'lt', 'lte', 'contains', 'has']), value: FilterValue }),
  z.object({ field: FieldKey, op: z.enum(['in', 'notIn', 'hasAny', 'hasAll', 'hasNone']), values: z.array(FilterValue).min(1) }),
  z.object({ field: FieldKey, op: z.literal('between'), from: FilterValue, to: FilterValue }),
  z.object({ field: FieldKey, op: z.enum(['empty', 'notEmpty']) }),
]);
export type Filter = z.infer<typeof Filter>;

export const SortDir = z.enum(['asc', 'desc']);
export type SortDir = z.infer<typeof SortDir>;

/** One sort key. Several are applied in order; the list's `defaultSort` applies when none is given. */
export const Sort = z.object({ field: FieldKey, dir: SortDir });
export type Sort = z.infer<typeof Sort>;

/**
 * A query over one list: free text (plain matching over the list's text fields), filters (all must hold), sort keys
 * and a page. The same shape is every list endpoint's `query` and `hub/query`'s.
 */
export const ListQuery = PageRequest.extend({
  text: z.string().optional(),
  filters: z.array(Filter).max(20).optional(),
  sort: z.array(Sort).max(3).optional(),
  /**
   * The models list leaves out models their providers deprecated (they may stop working), unless this is true or a
   * filter names `deprecated`. Other lists ignore it.
   */
  includeDeprecated: z.boolean().optional().describe('models list only: also list deprecated models (left out by default; they may stop working).'),
});
export type ListQuery = z.infer<typeof ListQuery>;

// ─── The lists ────────────────────────────────────────────────────────────────

const text = (label: string, extra: Partial<FieldDecl> = {}): FieldDecl => ({ label, type: 'text', sortable: true, filterable: true, ...extra });
const choice = (label: string, values: readonly string[]): FieldDecl => ({ label, type: 'enum', sortable: true, filterable: true, values });
const dynamic = (label: string): FieldDecl => ({ label, type: 'enum', sortable: true, filterable: true, dynamic: true });
const num = (label: string, unit: FieldUnit): FieldDecl => ({ label, type: 'number', sortable: true, filterable: true, unit });
const date = (label: string): FieldDecl => ({ label, type: 'date', sortable: true, filterable: true });
const flag = (label: string): FieldDecl => ({ label, type: 'boolean', sortable: false, filterable: true });
/** A field that holds a list of values: it takes the list operators too (`LIST_OPS`). */
const many = (decl: FieldDecl): FieldDecl => ({ ...decl, many: true });
/** A field that filters only: its list has one fixed order (the graph is drawn, not sorted). */
const unsorted = (decl: FieldDecl): FieldDecl => ({ ...decl, sortable: false });

/** The queryable lists. */
/** The abilities the models list filters by (aeye's capability names; `model-list.ts`). */
export const MODEL_ABILITIES = ['chat', 'tools', 'vision', 'reasoning', 'structured', 'embedding', 'hearing', 'audio', 'image', 'decision', 'files'] as const;

/** The models list's price bands, by the price of a million input tokens (`priceBand` in `model-list.ts`). */
export const PRICE_BANDS = ['free', 'under $0.50', '$0.50 to $3', 'over $3', 'unknown'] as const;
export type PriceBand = (typeof PRICE_BANDS)[number];

export const LIST_NAMES = ['resources', 'fns', 'runs', 'modelCalls', 'llmCalls', 'sessions', 'contexts', 'notifications', 'systems', 'types', 'graph', 'users', 'groups', 'models'] as const;
export const ListName = z.enum(LIST_NAMES);
export type ListName = z.infer<typeof ListName>;

/**
 * Every queryable list's fields and default sort. The hub maps each field key to its rows (a
 * `Record<ListField<L>, ...>` per list, so a key added here fails to compile in the hub until it is served).
 */
export const LIST_FIELDS = {
  resources: {
    fields: {
      name: text('Name'), system: dynamic('System'), family: choice('Type', FORMAT_FAMILIES), source: choice('Source', RESOURCE_SOURCES),
      forms: many({ ...choice('Forms', FormKind.options), sortable: false }), size: num('Size', 'bytes'), seenAt: date('Seen'), modifiedAt: date('Modified'),
    },
    defaultSort: [{ field: 'seenAt', dir: 'desc' }],
  },
  fns: {
    fields: {
      name: text('Name'), system: dynamic('System'), kind: dynamic('Kind'), available: flag('Available'), paused: flag('Paused'), disabled: flag('Disabled'),
      runs: num('Runs', 'count'), failures: num('Failures', 'count'), averageCost: num('Avg cost', 'usd'), averageTime: num('Avg time', 'ms'),
      lastRunAt: date('Last run'), updatedAt: date('Updated'),
    },
    defaultSort: [{ field: 'name', dir: 'asc' }],
  },
  runs: {
    fields: {
      fn: dynamic('Fn'), system: dynamic('System'), status: choice('Status', RUN_STATUSES), session: dynamic('Session'), actor: dynamic('By'),
      cost: num('Cost', 'usd'), duration: num('Duration', 'ms'), createdAt: date('Started'), endedAt: date('Ended'),
    },
    defaultSort: [{ field: 'createdAt', dir: 'desc' }],
  },
  modelCalls: {
    fields: {
      modality: choice('Modality', MODALITIES), model: dynamic('Model'), provider: dynamic('Provider'), system: dynamic('System'),
      status: choice('Status', ModelCallStatus.options), session: dynamic('Session'), cost: num('Cost', 'usd'), tokens: num('Tokens', 'tokens'),
      duration: num('Duration', 'ms'), createdAt: date('Started'),
    },
    defaultSort: [{ field: 'createdAt', dir: 'desc' }],
  },
  llmCalls: {
    fields: {
      model: dynamic('Model'), system: dynamic('System'), status: choice('Status', LlmStatus.options), session: dynamic('Session'),
      cost: num('Cost', 'usd'), tokens: num('Tokens', 'tokens'), duration: num('Duration', 'ms'), createdAt: date('Started'),
    },
    defaultSort: [{ field: 'createdAt', dir: 'desc' }],
  },
  sessions: {
    fields: { title: text('Title'), agent: dynamic('Agent'), status: choice('Status', ['idle', 'running', 'paused']), archived: flag('Archived'), folder: dynamic('Folder'), createdAt: date('Created'), updatedAt: date('Updated') },
    defaultSort: [{ field: 'updatedAt', dir: 'desc' }],
  },
  contexts: {
    fields: {
      name: text('Name'), system: dynamic('System'), origin: choice('Origin', CONTEXT_ORIGIN_TYPES), tags: many(dynamic('Tag')), status: choice('Status', CONTEXT_STATUSES),
      askedBy: choice('Asked by', CONTEXT_ASKERS), stale: flag('Stale'), tokens: num('Tokens', 'tokens'), lastModified: date('Last modified'), updatedAt: date('Updated'),
      // context owners: the home group (its id) and the owner (an actor id)
      group: dynamic('Group'), owner: dynamic('Owner'),
    },
    defaultSort: [{ field: 'updatedAt', dir: 'desc' }],
  },
  notifications: {
    fields: { kind: dynamic('Kind'), read: flag('Read'), createdAt: date('Received') },
    defaultSort: [{ field: 'createdAt', dir: 'desc' }],
  },
  systems: {
    fields: {
      name: text('Name'), status: dynamic('Status'), version: text('Version'), instances: num('Instances', 'count'), fns: num('Fns', 'count'), context: num('Context', 'count'),
      types: num('Types', 'count'), parts: num('Other parts', 'count'), pending: num('Pending changes', 'count'), refusals: num('Refusals', 'count'), lastSeenAt: date('Last seen'),
    },
    defaultSort: [{ field: 'name', dir: 'asc' }],
  },
  /** Named types: every system's, and the ones a fleet instance defines for itself (a database's tables). */
  types: {
    fields: { name: text('Name'), system: dynamic('System'), instance: dynamic('Instance'), references: num('Refers to', 'count'), updatedAt: date('Updated') },
    defaultSort: [{ field: 'name', dir: 'asc' }],
  },
  /**
   * The graph's nodes (`hub/graph`, the graph pages): node filters keep the nodes they hold for, `edgeKind` keeps the
   * edges of those kinds. The fn facts (fnKind, mode, effect) test fns and keep what fns belong to (systems, kinds,
   * types); visibility tests the nodes that have one. Drawn, never sorted.
   */
  graph: {
    fields: {
      name: unsorted(text('Name')), system: unsorted(dynamic('System')), nodeKind: unsorted(choice('Item', GRAPH_NODE_KINDS)),
      edgeKind: unsorted(choice('Link', GRAPH_EDGE_KINDS)), fnKind: unsorted(dynamic('Fn kind')), mode: unsorted(dynamic('Mode')),
      effect: unsorted(dynamic('Effect on')), visibility: unsorted(choice('Visible to', Audience.options)), stage: unsorted(choice('Stage', GRAPH_STAGES)), on: flag('On'),
    },
    defaultSort: [],
  },
  /** SSO: the people who can sign in (admins). */
  users: {
    fields: { name: text('Name'), email: text('Email'), role: choice('Role', ['admin', 'member']), disabled: flag('Disabled'), createdAt: date('Added') },
    defaultSort: [{ field: 'name', dir: 'asc' }],
  },
  /** SSO: the groups people are in (admins). */
  groups: {
    fields: { name: text('Name'), createdAt: date('Added') },
    defaultSort: [{ field: 'name', dir: 'asc' }],
  },
  /** Every model the providers offer (admins, Admin › Models › Models; `model-list.ts`). */
  models: {
    fields: {
      name: text('Name'), provider: dynamic('Provider'), can: many(unsorted(choice('Can', MODEL_ABILITIES))), band: choice('Price', PRICE_BANDS),
      input: num('Price in (per 1M)', 'usd'), output: num('Price out (per 1M)', 'usd'), context: num('Context', 'tokens'),
      inPicker: flag('In the chat’s picker'), inRole: flag('Fills a role'), deprecated: flag('Deprecated'),
    },
    defaultSort: [{ field: 'name', dir: 'asc' }],
  },
} as const satisfies Record<ListName, { fields: Record<string, FieldDecl>; defaultSort: readonly Sort[] }>;

/** A list's field keys. */
export type ListField<L extends ListName> = keyof (typeof LIST_FIELDS)[L]['fields'] & string;

/** The declaration of one field of a list, or undefined for a key the list doesn't have. */
export function fieldOf(list: ListName, field: string): FieldDecl | undefined {
  const fields: Record<string, FieldDecl> = LIST_FIELDS[list].fields;
  return Object.hasOwn(fields, field) ? fields[field] : undefined;
}

/** The sort a query gets: its own, else its list's default. The list UI always shows this. */
export function sortOf(list: ListName, query: ListQuery): readonly Sort[] {
  return query.sort !== undefined && query.sort.length > 0 ? query.sort : LIST_FIELDS[list].defaultSort;
}

/** What is wrong with a query for a list, in words (empty when it is fine). The hub refuses a query with problems. */
export function queryProblems(list: ListName, query: ListQuery): string[] {
  const problems: string[] = [];
  for (const filter of query.filters ?? []) {
    const decl = fieldOf(list, filter.field);
    if (decl === undefined || !decl.filterable) { problems.push(`${list} has no filterable field "${filter.field}".`); continue; }
    if (!opsOf(decl).includes(filter.op)) { problems.push(`${decl.label} does not take "${OP_LABELS[filter.op]}".`); }
  }
  for (const sort of query.sort ?? []) {
    const decl = fieldOf(list, sort.field);
    if (decl === undefined || !decl.sortable) { problems.push(`${list} cannot be sorted by "${sort.field}".`); }
  }
  return problems;
}

// ─── Endpoint shapes ──────────────────────────────────────────────────────────

/** A value a field takes in the data, with how many rows have it: what the search box suggests as you type. */
export const FieldValueOption = z.object({ value: FilterValue, label: z.string().optional(), count: z.number().int().min(0) });
export type FieldValueOption = z.infer<typeof FieldValueOption>;

/** `listValues`: a field's values matching what is typed (all of a dynamic enum's, best first). */
export const ListValuesQuery = z.object({ list: ListName, field: FieldKey, prefix: z.string().optional(), limit: z.number().int().min(1).max(50).optional() });
export type ListValuesQuery = z.infer<typeof ListValuesQuery>;

/** `hub/query`: the LLM's way into any list, with the same query a person uses. */
export const QueryFnArgs = z.object({ list: ListName, query: ListQuery.default({}) });
export type QueryFnArgs = z.infer<typeof QueryFnArgs>;

/**
 * What `hub/query` returns: the rows as JSON (each list's record), the sort applied, the next page's cursor, how many
 * matched, and `partial` when the hub stopped reading at its scan bound (`FNLOOM_QUERY_SCAN`): more rows may match,
 * `total` is a lower bound, and a narrower filter (a date range, a system) gives the full answer.
 */
export const QueryFnResult = page(z.json()).extend({
  sort: z.array(Sort),
  total: z.number().int().min(0).optional(),
  partial: z.literal(true).optional().describe('More rows than the hub reads at once: more may match; narrow the filters for a full answer.'),
});
export type QueryFnResult = z.infer<typeof QueryFnResult>;
