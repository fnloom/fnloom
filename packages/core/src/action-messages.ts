/**
 * Action messages: status words for actions that don't come from fns, such as an MCP server's tools. A fn's author
 * writes its status templates (`status.ts`); nobody writes them for an outside action, so its runs say only "Calling
 * <name>…". With action messages on, the hub has a model write them:
 *
 * - **Templates** (`templates`): on an action's first call, the Action messages role's model writes the action's
 *   status templates for every phase (running, again, done, failed; one run and several), in the same `{args.path}`
 *   syntax fns use. Each is checked (`checkActionTemplates`): one that does not parse, or names a field the action's
 *   input does not have, is dropped and the kind's generic words stand in for it. They are kept per action and version
 *   (`ActionTemplatesRecord`, keyed by the fn and a hash of its description and schema), so they are written once and
 *   again only when the action changes. Admins see, edit and reset them on the MCP servers page.
 * - **Live** (`live`): for each call a small model reads the action and the call's own args (secrets taken out,
 *   `redactArgs`) and writes a short running message, then a short result message from a shortened result
 *   (`shortenResult`). It never holds the call up: the template or generic words show first and the live words replace
 *   them when they come, within `liveTimeoutMs`. The calls are paid by the person whose call it is.
 *
 * Settings are the hub option `actionMessages`; both are off until an admin turns them on.
 */
import { z } from 'zod';
import { ActorId, InstanceName, Json, QualifiedName, SystemName, Timestamp } from './primitives.ts';
import { RunPhase, RUN_PHASES, TEMPLATE_TOKEN, type StatusForms, type StatusTemplates } from './status.ts';

/** The hub option the admin's action message settings are kept under. */
export const ACTION_MESSAGES_OPTION = 'actionMessages';

/** The purposes the model calls are recorded and budgeted under: writing an action's templates, and one call's live words. */
export const ACTION_TEMPLATES_PURPOSE = 'action-templates';
export const ACTION_LIVE_PURPOSE = 'action-live';

/** The fewest and most characters of a call's result the live result message is written from. */
export const ACTION_RESULT_CHARS_MIN = 100;
export const ACTION_RESULT_CHARS_MAX = 20_000;
/** The shortest and longest a live message may take before the template's words stay. */
export const ACTION_LIVE_TIMEOUT_MIN = 1_000;
export const ACTION_LIVE_TIMEOUT_MAX = 60_000;
/** The longest a status template or a live message may be, in characters. */
export const ACTION_MESSAGE_MAX = 120;

/**
 * The admin's settings. `templates`: write each outside action's status templates on its first call. `live`: write
 * each call's own running and result words. `resultChars`: how much of a result the result words are written from (the
 * last characters of plain text; JSON is cut down to about this size). `liveTimeoutMs`: how long a live message may
 * take before it is given up on.
 */
export const ActionMessagesSettings = z.object({
  templates: z.boolean(),
  live: z.boolean(),
  resultChars: z.number().int().min(ACTION_RESULT_CHARS_MIN).max(ACTION_RESULT_CHARS_MAX),
  liveTimeoutMs: z.number().int().min(ACTION_LIVE_TIMEOUT_MIN).max(ACTION_LIVE_TIMEOUT_MAX),
});
export type ActionMessagesSettings = z.infer<typeof ActionMessagesSettings>;

/** The settings when nothing is stored: both off, results read from their last 1,500 characters, 10 seconds for live words. */
export const ACTION_MESSAGES_DEFAULTS: ActionMessagesSettings = { templates: false, live: false, resultChars: 1_500, liveTimeoutMs: 10_000 };

/** The settings as stored, with who set them. */
export const ActionMessagesView = z.object({ value: ActionMessagesSettings, setBy: ActorId.optional(), updatedAt: Timestamp.optional() });
export type ActionMessagesView = z.infer<typeof ActionMessagesView>;

/** The two forms of a phase, either of which may be missing (dropped, or never written): the kind's words stand in. */
export const ActionForms = z.object({ one: z.string().optional(), many: z.string().optional() });
export type ActionForms = z.infer<typeof ActionForms>;

/** An action's status templates, phase by phase. */
export const ActionTemplates = z.object({ active: ActionForms, retry: ActionForms, done: ActionForms, failed: ActionForms });
export type ActionTemplates = z.infer<typeof ActionTemplates>;

/** A status form: one run's words, or a group's. */
export const StatusForm = z.enum(['one', 'many']);
export type StatusForm = z.infer<typeof StatusForm>;

/** A template that failed its check, and why. */
export const ActionTemplateProblem = z.object({ phase: RunPhase, form: StatusForm, template: z.string(), problem: z.string() });
export type ActionTemplateProblem = z.infer<typeof ActionTemplateProblem>;

/**
 * One version of an outside action's status templates: the action (its fn, and where it comes from), the hash of its
 * description and input schema they were written for, what the model wrote that passed the checks, what was dropped
 * and why, and an admin's edits (which win while they are kept). `problem`: the model call failed (nothing written;
 * the generic words stay, and it is tried again after a while).
 */
export const ActionTemplatesRecord = z.object({
  fn: QualifiedName,
  hash: z.string().min(1),
  system: SystemName,
  instance: InstanceName.optional(),
  /** The action's own name where it comes from (an MCP tool's name). */
  action: z.string(),
  written: ActionTemplates,
  dropped: z.array(ActionTemplateProblem),
  edited: ActionTemplates.optional(),
  editedBy: ActorId.optional(),
  /** The model that wrote them. */
  model: z.string().optional(),
  problem: z.string().optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type ActionTemplatesRecord = z.infer<typeof ActionTemplatesRecord>;

/** An action as the admin page lists it: the fn, its current templates record if one is written, and the generic words. */
export const ActionTemplatesView = z.object({
  fn: QualifiedName,
  action: z.string(),
  /** The templates of the action's current version, when written. */
  record: ActionTemplatesRecord.optional(),
  /** The input fields a template may name (`args.<path>`). */
  fields: z.array(z.string()),
});
export type ActionTemplatesView = z.infer<typeof ActionTemplatesView>;

/** No templates: every form missing. */
export const NO_ACTION_TEMPLATES: ActionTemplates = { active: {}, retry: {}, done: {}, failed: {} };

/** The templates in use: an admin's edits, else what the model wrote. */
export function templatesInUse(record: Pick<ActionTemplatesRecord, 'written' | 'edited'>): ActionTemplates {
  return record.edited ?? record.written;
}

/**
 * Full status templates from an action's (possibly partial) ones, each missing form taken from `fallback` (the kind's
 * generic words), so `resolveStatus` can use them like a fn's.
 */
export function actionStatus(templates: ActionTemplates, fallback: StatusTemplates): StatusTemplates {
  const phase = (name: RunPhase): StatusForms => ({ one: templates[name].one ?? fallback[name].one, many: templates[name].many ?? fallback[name].many });
  return { active: phase('active'), retry: phase('retry'), done: phase('done'), failed: phase('failed') };
}

// ─── Checking templates ─────────────────────────────────────────────────────

/** What a template may name: the action's input schema, and its output schema when it declares one. */
export interface ActionShape {
  readonly input: Json;
  readonly output?: Json | undefined;
}

/** How many dotted steps a token may reach into args or a result (as fns' typed templates). */
const MAX_PATH = 4;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A schema with its `$ref` followed (`#/$defs/...` or `#/definitions/...` of the root). */
function deref(schema: unknown, root: unknown, hops = 0): unknown {
  if (!isRecord(schema) || hops > 16) return schema;
  const ref = schema['$ref'];
  if (typeof ref !== 'string' || !isRecord(root)) return schema;
  const match = /^#\/(\$defs|definitions)\/(.+)$/.exec(ref);
  if (match === null) return schema;
  const defs = root[match[1] ?? ''];
  return isRecord(defs) ? deref(defs[match[2] ?? ''], root, hops + 1) : undefined;
}

/** Whether a JSON schema has a value at a dotted path: named properties, list items by index, any branch of a union. */
export function schemaHasPath(schema: unknown, path: readonly string[], root: unknown = schema): boolean {
  if (path.length === 0) return true;
  const at = deref(schema, root);
  if (!isRecord(at)) return false;
  for (const key of ['anyOf', 'oneOf', 'allOf']) {
    const branches = at[key];
    if (Array.isArray(branches) && branches.some((branch) => schemaHasPath(branch, path, root))) return true;
  }
  const [head = '', ...rest] = path;
  if (/^\d+$/.test(head)) {
    const items = at['items'];
    return isRecord(items) && schemaHasPath(items, rest, root);
  }
  const properties = at['properties'];
  return isRecord(properties) && Object.hasOwn(properties, head) && schemaHasPath(properties[head], rest, root);
}

/** The field paths a schema names, a few levels deep (`query`, `filter.status`): what a template may say as `args.<path>`. */
export function schemaFields(schema: unknown, root: unknown = schema, depth = 0, prefix = ''): string[] {
  if (depth >= MAX_PATH) return [];
  const at = deref(schema, root);
  if (!isRecord(at)) return [];
  const fields: string[] = [];
  const properties = at['properties'];
  if (isRecord(properties)) {
    for (const [name, sub] of Object.entries(properties)) {
      const path = prefix === '' ? name : `${prefix}.${name}`;
      fields.push(path, ...schemaFields(sub, root, depth + 1, path));
    }
  }
  for (const key of ['anyOf', 'oneOf', 'allOf']) {
    const branches = at[key];
    if (Array.isArray(branches)) for (const branch of branches) fields.push(...schemaFields(branch, root, depth, prefix));
  }
  return [...new Set(fields)];
}

/**
 * Why a template can't be used, or undefined when it can. It must be one short line whose braces are all placeholders;
 * a `one` form names `{fn}`, `{args.<path>}` with a path the action's input has, and in the done phase
 * `{output.<path>}` with a path its output schema declares; a `many` form names only `{fn}` and `{n}` (as fns').
 */
export function templateProblem(template: string, phase: RunPhase, form: StatusForm, shape: ActionShape): string | undefined {
  const text = template.trim();
  if (text === '') return 'It is empty.';
  if (/[\r\n]/.test(text)) return 'It is more than one line.';
  if (text.length > ACTION_MESSAGE_MAX) return `It is longer than ${String(ACTION_MESSAGE_MAX)} characters.`;
  const tokens = [...text.matchAll(TEMPLATE_TOKEN)];
  if (/[{}]/.test(text.replace(TEMPLATE_TOKEN, ''))) return 'It has a brace that is not part of a placeholder.';
  for (const match of tokens) {
    const name = (match[1] ?? '').trim();
    const problem = tokenProblem(name, phase, form, shape);
    if (problem !== undefined) return problem;
  }
  return undefined;
}

function tokenProblem(name: string, phase: RunPhase, form: StatusForm, shape: ActionShape): string | undefined {
  if (name === 'fn') return undefined;
  if (form === 'many') return name === 'n' ? undefined : `{${name}}: a form for several calls may name only {fn} and {n}.`;
  if (name === 'n') return '{n}: only a form for several calls may name the count.';
  const [root, ...path] = name.split('.');
  if (root !== 'args' && root !== 'output') return `{${name}}: not a placeholder (use {fn}, {args.field}, {output.field} or {n}).`;
  if (path.length === 0 || path.some((step) => step === '')) return `{${name}}: name a field, as {args.field}.`;
  if (path.length > MAX_PATH) return `{${name}}: it reaches more than ${String(MAX_PATH)} fields deep.`;
  if (root === 'args') return schemaHasPath(shape.input, path) ? undefined : `{${name}}: the action has no input field ${path.join('.')}.`;
  if (phase !== 'done') return `{${name}}: only the done words may name the result.`;
  return shape.output !== undefined && schemaHasPath(shape.output, path) ? undefined : `{${name}}: the action's result has no field ${path.join('.')}.`;
}

/** The templates that pass their checks (trimmed), and the ones dropped with why. Anything not a string is skipped. */
export function checkActionTemplates(raw: unknown, shape: ActionShape): { readonly templates: ActionTemplates; readonly dropped: ActionTemplateProblem[] } {
  const templates: Record<RunPhase, ActionForms> = { active: {}, retry: {}, done: {}, failed: {} };
  const dropped: ActionTemplateProblem[] = [];
  const phases = isRecord(raw) ? raw : {};
  for (const phase of RUN_PHASES) {
    const forms = phases[phase];
    if (!isRecord(forms)) continue;
    for (const form of StatusForm.options) {
      const template = forms[form];
      if (typeof template !== 'string') continue;
      const problem = templateProblem(template, phase, form, shape);
      if (problem === undefined) templates[phase] = { ...templates[phase], [form]: template.trim() };
      else dropped.push({ phase, form, template, problem });
    }
  }
  return { templates, dropped };
}

// ─── What a model may read of a call ────────────────────────────────────────

/** The words of a field name that mark a secret: the value is never shown to a model. */
const SECRET_WORDS = new Set(['token', 'tokens', 'password', 'passwd', 'pwd', 'passphrase', 'key', 'keys', 'apikey', 'secret', 'secrets', 'authorization', 'auth', 'cookie', 'cookies', 'credential', 'credentials', 'bearer', 'otp', 'pin']);

/** What a secret's value is replaced with. */
export const REDACTED = '[redacted]';

/** Whether a field name looks like it holds a secret (`apiKey`, `access_token`, `Authorization`, `client-secret`). */
export function isSecretName(name: string): boolean {
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter((word) => word !== '');
  if (words.some((word) => SECRET_WORDS.has(word))) return true;
  // run together: `apikey`, `accesstoken`, `clientsecret`
  const joined = words.join('');
  return /(apikey|token|password|secret|authorization|credential)$/.test(joined);
}

/** A value with every field whose name looks secret replaced (`REDACTED`), and bearer-looking strings too. */
export function redactArgs(value: Json): Json {
  if (typeof value === 'string') return /^\s*(bearer|basic)\s+\S{8,}/i.test(value) ? REDACTED : value;
  if (Array.isArray(value)) return value.map(redactArgs);
  if (value === null || typeof value !== 'object') return value;
  const out: Record<string, Json> = {};
  for (const [key, field] of Object.entries(value)) out[key] = isSecretName(key) ? REDACTED : redactArgs(field);
  return out;
}

/** How far `shortenJson` cuts a value down. */
export interface ShortenLimits {
  /** The most characters a string keeps (from its start). */
  readonly string: number;
  /** The most items a list keeps, and fields an object keeps. */
  readonly items: number;
  /** The most levels of nesting kept; deeper values are said as `[…]` or `{…}`. */
  readonly depth: number;
}

export const SHORTEN_DEFAULTS: ShortenLimits = { string: 200, items: 10, depth: 4 };

/** JSON cut down to its shape: long strings clipped, long lists and objects cut with a count of the rest, deep values elided. */
export function shortenJson(value: Json, limits: ShortenLimits = SHORTEN_DEFAULTS, depth = 0): Json {
  if (typeof value === 'string') return value.length > limits.string ? `${value.slice(0, limits.string)}… (${String(value.length - limits.string)} more characters)` : value;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    if (depth >= limits.depth) return `[… ${String(value.length)} items]`;
    const kept = value.slice(0, limits.items).map((item) => shortenJson(item, limits, depth + 1));
    return value.length > limits.items ? [...kept, `… ${String(value.length - limits.items)} more items`] : kept;
  }
  const entries = Object.entries(value);
  if (depth >= limits.depth) return `{… ${String(entries.length)} fields}`;
  const out: Record<string, Json> = {};
  for (const [key, field] of entries.slice(0, limits.items)) out[key] = shortenJson(field, limits, depth + 1);
  if (entries.length > limits.items) out['…'] = `${String(entries.length - limits.items)} more fields`;
  return out;
}

/** The last `chars` characters of a text, marked when cut. */
export function tailOf(text: string, chars: number): string {
  return text.length <= chars ? text : `…${text.slice(text.length - chars)}`;
}

/** JSON in at most about `chars` characters: cut down harder until it fits, then clipped. */
function jsonWithin(value: Json, chars: number): string {
  for (const limits of [SHORTEN_DEFAULTS, { string: 80, items: 5, depth: 3 }, { string: 40, items: 3, depth: 2 }]) {
    const text = JSON.stringify(shortenJson(value, limits));
    if (text.length <= chars) return text;
  }
  const text = JSON.stringify(shortenJson(value, { string: 40, items: 3, depth: 2 }));
  return `${text.slice(0, chars)}…`;
}

/**
 * A call's result as the live result words are written from: plain text keeps its last `chars` characters (the end of
 * a log or an answer says most about how it went); JSON is cut down to about `chars` (long strings and lists clipped,
 * depth capped). An object with a `text` field (an MCP tool's text result) is that text, and its other fields as JSON;
 * a text that is JSON is read as JSON.
 */
export function shortenResult(result: Json | undefined, chars: number): string {
  if (result === undefined || result === null) return '(no result)';
  if (typeof result === 'string') {
    const parsed = parseJson(result);
    return parsed !== undefined && typeof parsed === 'object' && parsed !== null ? jsonWithin(parsed, chars) : tailOf(result, chars);
  }
  if (isRecord(result) && typeof result['text'] === 'string') {
    const { text, ...rest } = result;
    const others = Object.keys(rest).length === 0 ? '' : jsonWithin(Json.parse(rest), Math.floor(chars / 3));
    const body = shortenResult(text, chars - others.length);
    return others === '' ? body : `${body}\n${others}`;
  }
  return jsonWithin(result, chars);
}

function parseJson(text: string): Json | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return undefined;
  try {
    return Json.parse(JSON.parse(trimmed));
  } catch {
    return undefined;
  }
}

/** A live message as it is shown: one line, trimmed of quotes, held to `ACTION_MESSAGE_MAX`; undefined when empty. */
export function liveLine(text: string): string | undefined {
  let line = text.trim().split('\n').find((part) => part.trim() !== '')?.trim() ?? '';
  // a line wrapped whole in quotes loses them; quotes inside it stay
  const wrapped = /^(["'“])(.*)(["'”])$/.exec(line);
  if (wrapped !== null && !/["“”]/.test(wrapped[2] ?? '')) line = (wrapped[2] ?? '').trim();
  if (line === '') return undefined;
  return line.length > ACTION_MESSAGE_MAX ? `${line.slice(0, ACTION_MESSAGE_MAX - 1)}…` : line;
}
