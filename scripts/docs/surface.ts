/**
 * The tables of `docs/reference/hub-surface.md` (`hub-surface.ts` writes it), read from the code so the reference
 * can't go stale:
 *
 * - the system link's endpoints (`hubLinkSpec`, `systemLinkSpec`) and the web API's (`hubWebSpec`), from the ayepi
 *   specs themselves: ws id, HTTP method, guards, body and response summarised from their zod schemas, and each
 *   endpoint's doc comment read from its source file with the TypeScript compiler;
 * - the hub's own fns, from the manifest the hub's catalog imports (`hubManifest`): group, description, who may run
 *   them, whether they ask, and their args from the SDK's gin types.
 *
 * Everything here is a pure function of what it is given, so tests run it over small fixtures.
 */
import ts from 'typescript';
import { z } from 'zod';
import type { ContextDecl, FnDecl } from '@fnloom/core';
import type { GinType } from '@fnloom/sdk';
import { table } from './compose.ts';
import { briefType } from './contract-listing.ts';

// ─── Schema summaries ───────────────────────────────────────────────────────

/** Any zod schema (classic or core). */
type Schema = z.core.$ZodType;

/** Schemas by the name a module exports them under, so a summary says `RunId` rather than `string`. */
export type SchemaNames = ReadonlyMap<unknown, string>;

/** Every zod schema the modules export, by its exported name; the first module (and the first name) wins. */
export function schemaNames(modules: ReadonlyArray<Readonly<Record<string, unknown>>>): SchemaNames {
  const names = new Map<unknown, string>();
  for (const module of modules) {
    for (const [name, value] of Object.entries(module).sort(([a], [b]) => a.localeCompare(b))) {
      if (value instanceof z.ZodType && !names.has(value)) { names.set(value, name); }
    }
  }
  return names;
}

/** Summaries longer than this many characters list an object's field names only. */
export const SUMMARY_LIMIT = 300;

/** A literal as code: strings in single quotes. */
function literal(value: unknown): string {
  return typeof value === 'string' ? `'${value}'` : String(value);
}

/**
 * A zod schema as a short type: an exported schema by its name, an object as its fields (nested objects as their
 * field names, deeper ones as `{…}`), unions with `|`, arrays with `[]`. Over `limit` characters, an object shows its
 * field names only.
 */
export function briefSchema(schema: Schema, names: SchemaNames, depth = 0, limit = SUMMARY_LIMIT): string {
  const name = names.get(schema);
  if (name !== undefined) { return name; }
  const brief = (inner: Schema, deeper = 0) => briefSchema(inner, names, depth + deeper, limit);
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNonOptional || schema instanceof z.ZodReadonly || schema instanceof z.ZodCatch) { return brief(schema.def.innerType); }
  if (schema instanceof z.ZodDefault || schema instanceof z.ZodPrefault) { return brief(schema.def.innerType); }
  if (schema instanceof z.ZodNullable) { return `${brief(schema.def.innerType)} | null`; }
  if (schema instanceof z.ZodLazy) { return brief(schema.def.getter()); }
  if (schema instanceof z.ZodPipe) { return brief(schema.def.in); }
  if (schema instanceof z.ZodArray) {
    const item = brief(schema.def.element);
    return item.includes(' | ') ? `(${item})[]` : `${item}[]`;
  }
  if (schema instanceof z.ZodUnion) { return schema.def.options.map((option) => brief(option)).join(' | '); }
  if (schema instanceof z.ZodIntersection) { return `${brief(schema.def.left)} & ${brief(schema.def.right)}`; }
  if (schema instanceof z.ZodLiteral) { return schema.def.values.map(literal).join(' | '); }
  if (schema instanceof z.ZodEnum) { return Object.values(schema.def.entries).map(literal).join(' | '); }
  if (schema instanceof z.ZodRecord) { return `record<${brief(schema.def.keyType, 1)}, ${brief(schema.def.valueType, 1)}>`; }
  if (schema instanceof z.ZodTuple) { return `[${schema.def.items.map((item) => brief(item, 1)).join(', ')}]`; }
  if (schema instanceof z.ZodObject) { return briefObject(schema, names, depth, limit); }
  return schema._zod.def.type;
}

/** Whether a field may be left out. */
function optionalField(schema: Schema): boolean {
  return schema instanceof z.ZodOptional || schema instanceof z.ZodDefault || schema instanceof z.ZodPrefault;
}

/** An object's fields, typed at the top, as names one level down, as `{…}` below that. */
function briefObject(schema: z.ZodObject, names: SchemaNames, depth: number, limit: number): string {
  const fields = Object.entries<Schema>(schema.shape);
  if (fields.length === 0) { return '{}'; }
  if (depth >= 2) { return '{…}'; }
  const key = ([name, type]: [string, Schema]) => `${name}${optionalField(type) ? '?' : ''}`;
  if (depth === 1) { return `{ ${fields.map(key).join(', ')} }`; }
  const typed = `{ ${fields.map((entry) => `${key(entry)}: ${briefSchema(entry[1], names, depth + 1, limit)}`).join(', ')} }`;
  return typed.length <= limit ? typed : `{ ${fields.map(key).join(', ')} }`;
}

// ─── Endpoints ───────────────────────────────────────────────────────────────

/** One endpoint (or event channel) of an ayepi spec, as the reference lists it. */
export interface EndpointView {
  readonly name: string;
  readonly ws: string;
  /** `GET` or `POST`; absent for an event. */
  readonly method?: string;
  /** Served over HTTP only (a cookie, a redirect, a file), never on the socket. */
  readonly httpOnly: boolean;
  /** The guards (ayepi middleware) in front of it, telemetry left out. */
  readonly guards: readonly string[];
  readonly body?: Schema;
  readonly response?: Schema;
  /** What a streaming endpoint sends, item by item. */
  readonly stream?: Schema;
  /** An event's data. */
  readonly data?: Schema;
}

/** A field of a value that is an object, or undefined. */
export function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? Object.entries(value).find(([name]) => name === key)?.[1] : undefined;
}

/** A field that is a zod schema, or undefined. */
function schemaAt(value: unknown, key: string): Schema | undefined {
  const found = field(value, key);
  return found instanceof z.ZodType ? found : undefined;
}

/** The names of a list of ayepi middleware, without the telemetry ones (`quiet`). */
function guardNames(list: unknown, quiet: ReadonlySet<string>): string[] {
  if (!Array.isArray(list)) { return []; }
  return list.flatMap((item: unknown) => {
    const name = field(item, 'name');
    return typeof name === 'string' && !quiet.has(name) ? [name] : [];
  });
}

/** Every endpoint of an ayepi spec's `endpoints` (or `events`), in spec order. `quiet` names the telemetry middleware. */
export function endpointsOf(endpoints: object, quiet: ReadonlySet<string>): EndpointView[] {
  return Object.entries(endpoints).map(([name, value]: [string, unknown]): EndpointView => {
    // an endpoint is `{ kind, cfg, mws }`; an event channel is its config itself, with its guards in `guard`
    const event = field(value, 'cfg') === undefined;
    const cfg = event ? value : field(value, 'cfg');
    const ws = field(cfg, 'ws');
    const method = field(cfg, 'method');
    const body = schemaAt(cfg, 'body');
    const response = schemaAt(cfg, 'response');
    const stream = schemaAt(cfg, 'streamOut');
    const data = schemaAt(cfg, 'data');
    return {
      name,
      ws: typeof ws === 'string' ? ws : name,
      ...(event ? {} : { method: typeof method === 'string' ? method : 'POST' }),
      httpOnly: field(cfg, 'httpOnly') === true || typeof field(cfg, 'streamOut') === 'string' || typeof field(cfg, 'streamIn') === 'string',
      guards: guardNames(event ? field(cfg, 'guard') : field(value, 'mws'), quiet),
      ...(body === undefined ? {} : { body }),
      ...(response === undefined ? {} : { response }),
      ...(stream === undefined ? {} : { stream }),
      ...(data === undefined ? {} : { data }),
    };
  });
}

/** One endpoint's doc comment, found in a source file. */
export interface EndpointDoc {
  /** The top-level variable the endpoint is declared in (`systemLinkSpec`, `linked`, `chatSlice`). */
  readonly variable: string;
  readonly name: string;
  readonly ws: string;
  /** The doc comment as one line. */
  readonly doc: string;
}

/** The text of a node's doc comments, as one line. */
function docOf(node: ts.Node): string {
  return ts.getJSDocCommentsAndTags(node)
    .map((doc) => (ts.isJSDoc(doc) ? ts.getTextOfJSDocComment(doc.comment) ?? '' : ''))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The `ws` id an endpoint's config object literal declares, or undefined when it is no endpoint's. An HTTP-only endpoint
 * (an object literal with a `method` or `streamOut` and no `ws`) goes by its property `name`, as the spec reads it.
 */
function wsOf(node: ts.Expression, name: string): string | undefined {
  const object = ts.isCallExpression(node) ? node.arguments[0] : node;
  if (object === undefined || !ts.isObjectLiteralExpression(object)) { return undefined; }
  let http = false;
  for (const property of object.properties) {
    if (!ts.isPropertyAssignment(property)) { continue; }
    const key = property.name.getText();
    if (key === 'ws' && ts.isStringLiteral(property.initializer)) { return property.initializer.text; }
    if (key === 'method' || key === 'streamOut') { http = true; }
  }
  return http && object === node ? name : undefined;
}

/**
 * Every endpoint declared in a source file with a doc comment: each property whose value is an endpoint config (an
 * object literal, or `endpoint({...})`, with a `ws` id, or an HTTP-only one by its name), with the top-level variable it is in.
 */
export function endpointDocs(fileName: string, text: string): EndpointDoc[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const docs: EndpointDoc[] = [];
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) { continue; }
    for (const declaration of statement.declarationList.declarations) {
      const variable = declaration.name.getText(source);
      const visit = (node: ts.Node): void => {
        if (ts.isPropertyAssignment(node)) {
          const ws = wsOf(node.initializer, node.name.getText(source));
          const doc = docOf(node);
          if (ws !== undefined && doc !== '') { docs.push({ variable, name: node.name.getText(source), ws, doc }); }
        }
        ts.forEachChild(node, visit);
      };
      if (declaration.initializer !== undefined) { visit(declaration.initializer); }
    }
  }
  return docs;
}

/** What the guards in front of an endpoint mean, for the "Who" column. */
export type GuardWords = Readonly<Record<string, string>>;

/** Who may call an endpoint, in words: its guards' meanings (unknown guards by name), or `open` without any. */
function whoMayCall(guards: readonly string[], words: GuardWords, open = 'open'): string {
  if (guards.length === 0) { return open; }
  return guards.map((guard) => words[guard] ?? `\`${guard}\``).join(', ');
}

/** An endpoint's input and output, summarised. */
function shapes(endpoint: EndpointView, names: SchemaNames): { input: string; output: string } {
  const code = (text: string) => `\`${text}\``;
  const input = endpoint.body ?? endpoint.data;
  const output = endpoint.stream === undefined
    ? (endpoint.response === undefined ? '' : code(briefSchema(endpoint.response, names)))
    : `stream of ${code(briefSchema(endpoint.stream, names))}`;
  return { input: input === undefined ? '' : code(briefSchema(input, names)), output };
}

/** How an endpoint is reached over HTTP, for the web table: its method, and whether the socket can't carry it. */
function transport(endpoint: EndpointView): string {
  if (endpoint.method === undefined) { return 'event'; }
  return endpoint.httpOnly ? `${endpoint.method}, HTTP only` : endpoint.method;
}

/** Options for an endpoint table. */
export interface EndpointTableOptions {
  readonly names: SchemaNames;
  readonly words: GuardWords;
  /** Doc comments by ws id. */
  readonly docs: ReadonlyMap<string, string>;
  /** Add the HTTP column (the web API). */
  readonly http?: boolean;
  /** The hub fn that does the same as an endpoint, by endpoint name (the web API). */
  readonly fns?: ReadonlyMap<string, string>;
  /** More about who may call an endpoint, after its guards (the system link's capabilities). */
  readonly also?: (name: string) => string | undefined;
  /** Who calls an endpoint with no guard (default `open`; `the hub` for what the hub calls on a system). */
  readonly open?: string;
  /** What an endpoint without a doc comment does (the hub fn that stands for it, its body's doc). */
  readonly fallback?: (endpoint: EndpointView) => string | undefined;
}

/** What an endpoint does: its doc comment, else what `fallback` says. */
function described(endpoint: EndpointView, options: EndpointTableOptions): string {
  return options.docs.get(endpoint.ws) ?? options.fallback?.(endpoint) ?? '';
}

/** An endpoint's name, with its ws id when that differs. */
function wsName(endpoint: EndpointView): string {
  return endpoint.ws === endpoint.name ? `\`${endpoint.name}\`` : `\`${endpoint.name}\` (\`${endpoint.ws}\`)`;
}

/** Endpoints as a markdown table: name and ws id, who may call it, input, output, and what it does. */
export function endpointTable(endpoints: readonly EndpointView[], options: EndpointTableOptions): string {
  const headers = ['Endpoint (ws)', ...(options.http === true ? ['HTTP'] : []), 'Who', 'Input', 'Output', ...(options.fns === undefined ? [] : ['Hub fn']), 'What it does'];
  const rows = endpoints.map((endpoint) => {
    const { input, output } = shapes(endpoint, options.names);
    const fn = options.fns?.get(endpoint.name);
    return [
      wsName(endpoint),
      ...(options.http === true ? [transport(endpoint)] : []),
      [whoMayCall(endpoint.guards, options.words, options.open), options.also?.(endpoint.name)].filter((part) => part !== undefined).join('; '),
      input,
      output,
      ...(options.fns === undefined ? [] : [fn === undefined ? '' : `\`${fn}\``]),
      described(endpoint, options),
    ];
  });
  return table(headers, rows);
}

/** Event channels as a markdown table: name and ws id, who may watch it, its data, and what it is. */
export function eventTable(events: readonly EndpointView[], options: EndpointTableOptions): string {
  return table(['Event (ws)', 'Who', 'Data', 'What it is'], events.map((event) => [
    wsName(event),
    whoMayCall(event.guards, options.words, options.open),
    shapes(event, options.names).input,
    described(event, options),
  ]));
}

/** The doc comment of every top-level declaration (`export const Hello = …`) in a source file, by name, as one line. */
export function declarationDocs(fileName: string, text: string): Map<string, string> {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const docs = new Map<string, string>();
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) { continue; }
    const doc = docOf(statement);
    if (doc === '') { continue; }
    for (const declaration of statement.declarationList.declarations) { docs.set(declaration.name.getText(source), doc); }
  }
  return docs;
}

// ─── The hub's fns ──────────────────────────────────────────────────────────

/** One API group of the hub's fns, as the manifest declares it. */
export interface FnGroup {
  readonly name: string;
  readonly title: string;
  readonly description: string;
}

/** Who may see and run a hub fn, from its tags. */
function whoRuns(decl: FnDecl): string {
  return decl.tags.includes('admin') ? 'admins' : 'anyone who sees it';
}

/** Whether a run of a hub fn waits for approval, from its tags and approval. */
function asks(decl: FnDecl): string {
  if (decl.approval !== undefined) { return 'always, with a preview'; }
  if (decl.tags.includes('read')) { return 'no (`read`)'; }
  if (decl.tags.includes('own')) { return 'not when a system calls it (`own`)'; }
  if (decl.tags.includes('tells-person')) { return 'no, unless a policy asks (`tells-person`); not in Read-only chats'; }
  return 'yes, unless a policy allows';
}

/** Who a fn is shown to (`FnDecl.visibility`), in words. */
export const AUDIENCE_WORDS: Readonly<Record<FnDecl['visibility'], string>> = {
  both: 'the model and people',
  llm: 'the model only',
  user: 'people only',
  none: 'code only',
};

/** The hub's fns, one table per API group in the groups' order (fns of an unlisted group last), in manifest order. */
export function hubFnTables(fns: readonly FnDecl[], groups: readonly FnGroup[], args: (name: string) => GinType | undefined): string {
  const order = [...groups.map((group) => group.name), ...new Set(fns.map((fn) => fn.group ?? 'general').filter((name) => !groups.some((group) => group.name === name)))];
  return order.flatMap((name) => {
    const inGroup = fns.filter((fn) => (fn.group ?? 'general') === name);
    if (inGroup.length === 0) { return []; }
    const group = groups.find((g) => g.name === name);
    const rows = inGroup.map((fn) => {
      const type = args(fn.name);
      return [
        `\`hub/${fn.name}\``,
        fn.description,
        whoRuns(fn),
        asks(fn),
        AUDIENCE_WORDS[fn.visibility],
        type === undefined ? '' : `\`${briefType(type, 160)}\``,
      ];
    });
    return [[
      `### ${group?.title ?? name} (\`${name}\`, ${String(inGroup.length)})`,
      group?.description ?? '',
      table(['Fn', 'What it does', 'Who may run it', 'Asks first', 'Shown to', 'Args'], rows),
    ].filter((part) => part !== '').join('\n\n')];
  }).join('\n\n');
}

/** The hub's context items injected into agents, with the fns each brings: what a chat starts with besides its own calls. */
export function injectedTable(context: readonly ContextDecl[]): string {
  const injected = context.filter((item) => item.inject !== undefined)
    .sort((a, b) => (a.inject?.order ?? 0) - (b.inject?.order ?? 0) || a.name.localeCompare(b.name));
  return table(['Context item', 'Injected into', 'Brings', 'What it covers'], injected.map((item) => [
    `\`hub/${item.name}\``,
    `${(item.inject?.into ?? []).map((into) => `\`${into}\``).join(', ')}${item.inject?.mode === undefined ? '' : ` (${item.inject.mode} mode only)`}`,
    item.fns.map((fn) => `\`${fn}\``).join(', '),
    item.description,
  ]));
}
