/**
 * Action messages (core `action-messages.ts`): status words a model writes for actions that don't come from fns, such
 * as an MCP server's tools (fns of a kind marked `outside`, with no status templates of their own).
 *
 * - Templates: the first call of an action, while the admin's `templates` switch is on, has the Action messages role's
 *   model write the action's templates once, in the background (the call never waits: the kind's generic words show
 *   until they come, then the run is worded again). They are checked, kept per fn and version (a hash of the action's
 *   description and schemas), and used for every later call like a fn's own. A changed action gets new ones.
 * - Live: with the `live` switch on, each call gets its own running words and, once it is done or failed, its own result
 *   words, written by the same model from the call's args and its result or error (secrets taken out of each, then
 *   shortened). The running words are asked only once a call has run for a moment (`LIVE_DELAY_MS`) and is still
 *   running, so a quick call never pays for words nobody would see; at most `LIVE_CONCURRENCY` are asked at once per
 *   hub (more are skipped: the template or generic words stay). They replace the words shown when they come, if the run
 *   is still in the phase they were written for, and are given up on after the admin's timeout. Each call is paid by
 *   the person whose run it is.
 * - Edits: an admin's edits of an action's templates win over what the model wrote, even when the model's write
 *   failed. While edits are kept a failed write is not retried; only an explicit "Write again" replaces them.
 */
import { createHash } from 'node:crypto';
import { a } from '@aeye/schema';
import {
  ACTION_LIVE_PURPOSE, ACTION_MESSAGES_DEFAULTS, ACTION_MESSAGES_OPTION, ACTION_TEMPLATES_PURPOSE, actionStatus, ActionMessagesSettings, checkActionTemplates,
  DEFAULT_STATUS, isSettled, Json, liveLine, NO_ACTION_TEMPLATES, phaseOf, redactArgs, redactResult, redactText, schemaFields, shortenResult, templatesInUse,
  type ActionMessagesView, type ActionTemplates, type ActionTemplatesRecord, type ActionTemplatesView, type ActorId, type FnRecord, type InstanceName, type KindRecord, type QualifiedName,
  type ResolvedRole, type Run, type RunId, type RunPhase, type RunText, type StatusTemplates, type SystemName,
} from '@fnloom/core';
import type { Logger } from '@ayepi/log';
import type { HubStore } from '../store/index.ts';
import { structuredAnswer } from '../models/structured.ts';
import type { LlmGateway } from './index.ts';

/** How long after a failed write an action's templates are tried again. */
export const TEMPLATE_RETRY_MS = 60 * 60 * 1000;
/** How long the settings are read from memory before the store is asked again (another hub may have changed them). */
const SETTINGS_TTL_MS = 5_000;
/** The most characters of an action's description or instructions the model reads. */
const ABOUT_MAX = 4_000;
/** The most characters of an action's schema the model reads. */
const SCHEMA_MAX = 8_000;
/** The most characters of a call's args the live words are written from. */
const ARGS_MAX = 2_000;
/** How long a call runs before its running words are asked for: a quicker call never asks. */
export const LIVE_DELAY_MS = 1_500;
/** The most live words asked for at once on a hub; more are skipped. */
export const LIVE_CONCURRENCY = 4;
/** The most runs whose live words are remembered (and asks marked) at once; the oldest go first. */
const LIVE_KEPT_MAX = 2_000;

/** What the model reads about an action, from its fn and its payload. */
export interface ActionInfo {
  readonly fn: QualifiedName;
  readonly system: SystemName;
  readonly instance?: InstanceName | undefined;
  /** The action's own name where it comes from (an MCP tool's name). */
  readonly action: string;
  readonly description: string;
  readonly instructions?: string | undefined;
  readonly input: Json;
  readonly output?: Json | undefined;
  readonly server?: { readonly label?: string | undefined; readonly name?: string | undefined; readonly version?: string | undefined; readonly instructions?: string | undefined } | undefined;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() !== '' ? value : undefined);

/** Whether a fn is an outside action whose words a model may write: its kind is marked `outside` and it has no status of its own. */
export function isOutsideAction(record: FnRecord | undefined, kind: KindRecord | undefined): boolean {
  return record !== undefined && kind?.decl.outside === true && record.decl.status === undefined;
}

/** An action's info: its payload's own fields where given (`tool`, `description`, `inputSchema`, `outputSchema`, `server`), else its fn's. */
export function actionInfo(record: FnRecord, argsSchema: Json | undefined): ActionInfo {
  const payload = isRecord(record.decl.payload) ? record.decl.payload : {};
  const server = isRecord(payload['server']) ? payload['server'] : undefined;
  const routing = record.decl.routing;
  const input = payload['inputSchema'] ?? argsSchema ?? {};
  const output = payload['outputSchema'];
  return {
    fn: record.name,
    system: record.system,
    ...(routing?.to === 'instance' ? { instance: routing.instance } : {}),
    action: text(payload['tool']) ?? record.decl.name,
    description: text(payload['description']) ?? record.decl.description,
    ...(record.decl.instructions === undefined ? {} : { instructions: record.decl.instructions }),
    input: Json.parse(input),
    ...(output === undefined ? {} : { output: Json.parse(output) }),
    ...(server === undefined ? {} : {
      server: {
        ...(text(server['label']) === undefined ? {} : { label: text(server['label']) }),
        ...(text(server['name']) === undefined ? {} : { name: text(server['name']) }),
        ...(text(server['version']) === undefined ? {} : { version: text(server['version']) }),
        ...(text(server['instructions']) === undefined ? {} : { instructions: text(server['instructions']) }),
      },
    }),
  };
}

/** JSON with its object keys sorted, so the same value always hashes the same. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isRecord(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value === undefined ? null : value);
}

/**
 * The version of an action its templates are written for: a hash of everything the model reads of it (its name,
 * description, instructions and schemas, and its server's label, name, version and instructions).
 */
export function actionHash(info: Pick<ActionInfo, 'action' | 'description' | 'instructions' | 'input' | 'output' | 'server'>): string {
  const server = info.server === undefined ? null : { label: info.server.label ?? '', name: info.server.name ?? '', version: info.server.version ?? '', instructions: info.server.instructions ?? '' };
  const what = { action: info.action, description: info.description, instructions: info.instructions ?? '', input: info.input, output: info.output ?? null, server };
  return createHash('sha256').update(canonical(what)).digest('hex').slice(0, 32);
}

const clip = (value: string, max: number): string => (value.length > max ? `${value.slice(0, max)}… (cut)` : value);

/** The action as the model reads it: its server, name, description, instructions and schemas. */
export function actionBrief(info: ActionInfo): string {
  const lines: string[] = [];
  const server = info.server;
  if (server !== undefined) {
    const named = [server.label, server.name === undefined ? undefined : `${server.name}${server.version === undefined ? '' : ` ${server.version}`}`].filter((part) => part !== undefined);
    lines.push(`<service>\nName: ${named.join(' — ') || 'unknown'}`);
    if (server.instructions !== undefined) lines.push(`What the service says about itself:\n${clip(server.instructions, ABOUT_MAX)}`);
    lines.push('</service>');
  }
  lines.push(`<action>\nName: ${info.action}\nDescription: ${clip(info.description, ABOUT_MAX)}`);
  if (info.instructions !== undefined) lines.push(`Instructions: ${clip(info.instructions, ABOUT_MAX)}`);
  lines.push(`Input schema (JSON Schema):\n${clip(JSON.stringify(info.input), SCHEMA_MAX)}`);
  const fields = schemaFields(info.input);
  lines.push(`Input fields a template may name: ${fields.length === 0 ? '(none)' : fields.map((field) => `args.${field}`).join(', ')}`);
  if (info.output !== undefined) {
    lines.push(`Output schema (JSON Schema):\n${clip(JSON.stringify(info.output), SCHEMA_MAX)}`);
    const out = schemaFields(info.output);
    if (out.length > 0) lines.push(`Result fields the done.one template may name: ${out.map((field) => `output.${field}`).join(', ')}`);
  } else {
    lines.push('The action declares no output schema, so no template may name {output...}.');
  }
  lines.push('</action>');
  return lines.join('\n');
}

/** The task of writing an action's templates, as the model is told it. */
export const TEMPLATES_PROMPT = [
  'You write the status messages a chat app shows while its assistant calls an action of an outside service on a person\'s behalf. Each call is shown to the person as one short line: while it runs, if it is tried again, once it is done, and if it failed. When the assistant makes several calls of the same action at once, the app shows them as one line for the group.',
  '',
  'You are given the service (when known) and the action: its name, its description, its instructions when it has any, and the JSON Schema of its input (and of its output, when it declares one). Write a template for each of these eight places:',
  '- active.one: one call is running. Present tense, ending with "…".',
  '- active.many: several calls of this action are running. Present tense, ending with "…".',
  '- retry.one and retry.many: the call (or calls) is being tried again after a problem. Present tense, ending with "…".',
  '- done.one and done.many: finished. Past tense.',
  '- failed.one and failed.many: did not work. Say that it failed or could not be done.',
  '',
  'Templates are plain text with placeholders in single braces, filled in when the line is shown:',
  '- {args.FIELD} is the value the call gave for an input field, by its path in the input schema; a nested field is a dotted path ({args.FIELD.SUBFIELD}) and an item of a list is its index ({args.FIELD.0}). A list is said as a short English list, an object by its title, name or id, and long text is cut to one short line.',
  '- {args.FIELD|words} gives words to use when the call did not give that field. Give such words for every field the input schema does not list as required; a template whose field has no value and no words is not used.',
  '- {output.FIELD} is a value from the result, by its path in the output schema. Only done.one may use it, and only when the action declares an output schema with that field.',
  '- {fn} is the action\'s name as a short phrase, in lower case.',
  '- {n} is how many calls the group has. Only the .many forms may use it.',
  '',
  'Rules:',
  '- Name only fields listed as ones a template may name. A template that names any other field, or has a brace that is not part of a placeholder, is thrown away and generic words are shown instead.',
  '- The .many forms may use only {fn} and {n}: several calls have different inputs.',
  '- Each template is one line of at most 120 characters, in plain words a person who is not technical understands, starting with a capital letter. Say what the action does for the person, not how it works: no words like API, endpoint, request, JSON, tool, function, parameter or argument.',
  '- In the .one forms, name the one or two input fields that best say what this particular call is about, such as the name, title, subject or search words a person would recognize. Never name fields that hold long text, codes or ids that mean nothing to a person, or anything that may be secret such as a password, token or key.',
  '- Don\'t put quotes around a placeholder; values are already shortened.',
  '- Write in US English.',
].join('\n');

/** The task of a call's running words. */
export const LIVE_RUNNING_PROMPT = [
  'You write the one line of status a chat app shows while its assistant calls an action of an outside service on a person\'s behalf.',
  'You are given the service (when known), the action (its name, description and input schema) and the input this call was given. Values that may be secret were replaced with [redacted]; never mention them.',
  'Write what this call is doing now, as the person would want to read it: present tense, ending with "…", at most 80 characters, starting with a capital letter. Name the particular thing this call is about when its input says it (a name, title, subject or search words), cut short if long. Use plain words a person who is not technical understands: no words like API, endpoint, request, JSON, tool, function, parameter or argument, and no codes or ids that mean nothing to a person.',
  'Answer with the line only: no quotes, no explanation.',
].join('\n');

/** The task of a call's result words. */
export const LIVE_RESULT_PROMPT = [
  'You write the one line of status a chat app shows once its assistant\'s call of an action of an outside service has finished.',
  'You are given the service (when known), the action (its name, description and input schema), the input this call was given, and how it ended: its result, or the error it failed with. Values that may be secret were replaced with [redacted]; never mention them. The result is shortened: long text keeps only its end, and JSON has its long text, long lists and deep parts cut, with notes saying how much was left out.',
  'Write what came of the call, as the person would want to read it: past tense, at most 100 characters, starting with a capital letter. When it worked, say the outcome in a few words (what was found, made, changed or sent, and how many when the result says). When it failed, say plainly that it did not work and why, in words the person understands. Use plain words: no words like API, endpoint, request, response, JSON, tool, function, parameter or argument, no codes or ids that mean nothing to a person, and nothing the result does not say.',
  'Answer with the line only: no quotes, no explanation.',
].join('\n');

const FORMS = a.object({
  one: a.string().describe('The words for one call.'),
  many: a.string().describe('The words for several calls of this action at once: only {fn} and {n} may be named.'),
});

/** The answer the templates are asked in. */
const WrittenTemplates = structuredAnswer(a.object({
  active: FORMS.describe('While it runs.'),
  retry: FORMS.describe('While it is tried again after a problem.'),
  done: FORMS.describe('Once it is done.'),
  failed: FORMS.describe('Once it failed.'),
}));

/** The input of a live call: the call's args, secrets out, held to a size. */
export function liveArgs(args: Json): string {
  const shown = JSON.stringify(redactArgs(args));
  return shown.length > ARGS_MAX ? `${shown.slice(0, ARGS_MAX)}… (cut)` : shown;
}

/** What the action messages use. */
export interface ActionMessagesDeps {
  readonly store: HubStore;
  readonly clock: () => number;
  readonly log: Logger;
  readonly catalog: { fn(name: QualifiedName): Promise<FnRecord | undefined>; kind(name: QualifiedName): Promise<KindRecord | undefined> };
  /** A fn's args as JSON Schema, for an action whose payload carries no `inputSchema`. */
  readonly argsSchema?: (fn: QualifiedName) => Promise<Json | undefined>;
  readonly llm: () => Pick<LlmGateway, 'chat'>;
  /** The Action messages role's model (else the one it borrows), or undefined when none is set. */
  readonly model: () => Promise<ResolvedRole | undefined>;
  /** How long a call runs before its running words are asked for (`LIVE_DELAY_MS`; tests shorten it). */
  readonly liveDelayMs?: number | undefined;
  /** The most live words asked for at once (`LIVE_CONCURRENCY`). */
  readonly liveConcurrency?: number | undefined;
}

/** Words that changed for a run: stored on it and sent to whoever shows it. */
export type ApplyText = (run: RunId, phase: RunPhase, make: (current: RunText) => RunText | undefined) => Promise<void>;

/** Writing, keeping and serving outside actions' words. */
export class ActionMessages {
  readonly #deps: ActionMessagesDeps;
  #settings: { readonly value: ActionMessagesView; readonly at: number } | undefined;
  /** Template writes under way, by fn and hash, so a burst of first calls asks once. */
  readonly #writing = new Map<string, Promise<ActionTemplatesRecord | undefined>>();
  /** Live words per run and phase (`<run>:<phase>:<attempt>`), and the ones asked for. */
  readonly #live = new Map<string, string>();
  readonly #asked = new Set<string>();
  /** Live words being asked for now. */
  #liveAsking = 0;
  /** Each fn version's info and hash, so a run's every step doesn't hash its schema again. */
  readonly #infos = new Map<string, { readonly info: ActionInfo; readonly hash: string }>();

  constructor(deps: ActionMessagesDeps) {
    this.#deps = deps;
  }

  /** The admin's settings, as stored (the defaults when nothing is). */
  async settings(): Promise<ActionMessagesView> {
    const cached = this.#settings;
    if (cached !== undefined && this.#deps.clock() - cached.at < SETTINGS_TTL_MS) return cached.value;
    const row = await this.#deps.store.table('hubOptions').get(ACTION_MESSAGES_OPTION);
    const value: ActionMessagesView = row?.key === ACTION_MESSAGES_OPTION
      ? { value: { ...ACTION_MESSAGES_DEFAULTS, ...row.value }, setBy: row.setBy, updatedAt: row.updatedAt }
      : { value: ACTION_MESSAGES_DEFAULTS };
    this.#settings = { value, at: this.#deps.clock() };
    return value;
  }

  async setSettings(value: ActionMessagesSettings, by: ActorId): Promise<ActionMessagesView> {
    const now = this.#deps.clock();
    await this.#deps.store.table('hubOptions').put({ key: ACTION_MESSAGES_OPTION, value: ActionMessagesSettings.parse(value), setBy: by, updatedAt: now });
    this.#settings = undefined;
    this.#deps.log.info('action-messages.set', { templates: value.templates, live: value.live, by });
    return this.settings();
  }

  /** An action's info and the version its templates are kept under. */
  async info(record: FnRecord): Promise<{ readonly info: ActionInfo; readonly hash: string }> {
    const key = `${record.name}@${record.version}`;
    const known = this.#infos.get(key);
    if (known !== undefined) return known;
    const payload = isRecord(record.decl.payload) ? record.decl.payload : {};
    const schema = payload['inputSchema'] === undefined ? await this.#deps.argsSchema?.(record.name) : undefined;
    const info = actionInfo(record, schema);
    const found = { info, hash: actionHash(info) };
    if (this.#infos.size >= 1_000) this.#infos.clear();
    this.#infos.set(key, found);
    return found;
  }

  /** The kept templates of an action's current version, if written. */
  async current(record: FnRecord): Promise<ActionTemplatesRecord | undefined> {
    const { hash } = await this.info(record);
    return this.#deps.store.table('actionTemplates').get({ fn: record.name, hash });
  }

  /**
   * The status templates an outside action's runs use: its kept ones (each missing form the kind's), or undefined when
   * the fn isn't an outside action, template mode is off, or none are written yet.
   */
  async templates(record: FnRecord | undefined, kind: KindRecord | undefined): Promise<StatusTemplates | undefined> {
    if (record === undefined || !isOutsideAction(record, kind)) return undefined;
    const settings = await this.settings();
    if (!settings.value.templates) return undefined;
    const kept = await this.current(record);
    if (kept === undefined) return undefined;
    // an admin's edits win, even over a write that failed
    if (kept.edited === undefined && kept.problem !== undefined) return undefined;
    return actionStatus(templatesInUse(kept), kind?.decl.status ?? DEFAULT_STATUS);
  }

  /** How many runs' live asks and words are remembered now, and how many asks are under way (for checks). */
  liveState(): { readonly asked: number; readonly kept: number; readonly asking: number } {
    return { asked: this.#asked.size, kept: this.#live.size, asking: this.#liveAsking };
  }

  /** A run's live words for its phase, once written. */
  liveText(run: RunId, phase: RunPhase, attempt: number): string | undefined {
    return this.#live.get(liveKey(run, phase, attempt));
  }

  /**
   * After a run was worded (made, or moved to a new phase): write the action's templates if this is its first call in
   * template mode, and the call's live words in live mode. Both in the background; `apply` sets the words on the run
   * when they come. Never throws.
   */
  after(run: Run, text: RunText | undefined, apply: ApplyText, reword: (run: RunId) => Promise<void>): void {
    // a settled run with no words of its own (cancelled, undone) is forgotten too
    if (isSettled(run.status)) this.#forget(run.id);
    if (text === undefined) return;
    void this.#after(run, text, apply, reword).catch((error: unknown) => {
      this.#deps.log.warn('action-messages.failed', { run: run.id, fn: run.fn, error: error instanceof Error ? error.message : String(error) });
    });
  }

  async #after(run: Run, text: RunText, apply: ApplyText, reword: (run: RunId) => Promise<void>): Promise<void> {
    // the settings first (read from memory): with both off nothing more is looked up
    const { value: settings } = await this.settings();
    if (!settings.templates && !settings.live) return;
    if (run.kind === 'native') return;
    const record = await this.#deps.catalog.fn(run.fn);
    const kind = record === undefined || record.decl.kind === 'native' ? undefined : await this.#deps.catalog.kind(record.decl.kind);
    if (record === undefined || !isOutsideAction(record, kind)) return;
    const work: Array<Promise<void>> = [];
    if (settings.templates) {
      work.push((async () => {
        const kept = await this.current(record);
        // a failed write is tried again after a while, unless an admin's edits are in use (only "Write again" replaces them)
        const stale = kept?.problem !== undefined && kept.edited === undefined && this.#deps.clock() - kept.updatedAt >= TEMPLATE_RETRY_MS;
        if (kept !== undefined && !stale) return;
        const written = await this.write(record, run.actor);
        // the run is worded again with them (unless live words already took its place)
        if (written !== undefined && written.problem === undefined) await reword(run.id);
      })());
    }
    if (settings.live) work.push(this.#liveFor(run, text.phase, record, settings, apply));
    await Promise.all(work);
  }

  /**
   * Write an action's templates now (once per version: a write under way is shared), keep them, and drop the
   * action's older versions. Undefined when there is no model. The model call is paid by `actor`. An admin's edits are
   * kept, except when `force` (the admin's "Write again"), which replaces them with what the model writes.
   */
  async write(record: FnRecord, actor: ActorId, force = false): Promise<ActionTemplatesRecord | undefined> {
    const { info, hash } = await this.info(record);
    const key = `${record.name}#${hash}`;
    const going = this.#writing.get(key);
    if (going !== undefined) return going;
    const writing = this.#write(info, hash, actor, force).finally(() => { this.#writing.delete(key); });
    this.#writing.set(key, writing);
    return writing;
  }

  async #write(info: ActionInfo, hash: string, actor: ActorId, force: boolean): Promise<ActionTemplatesRecord | undefined> {
    const table = this.#deps.store.table('actionTemplates');
    const existing = await table.get({ fn: info.fn, hash });
    if (!force && existing !== undefined && existing.problem === undefined) return existing;
    const model = await this.#deps.model();
    if (model === undefined) return undefined;
    const now = this.#deps.clock();
    const base = {
      fn: info.fn, hash, system: info.system, ...(info.instance === undefined ? {} : { instance: info.instance }), action: info.action,
      createdAt: existing?.createdAt ?? now, updatedAt: now,
      ...(force || existing?.edited === undefined ? {} : { edited: existing.edited, ...(existing.editedBy === undefined ? {} : { editedBy: existing.editedBy }) }),
    };
    let row: ActionTemplatesRecord;
    try {
      const answer = await this.#deps.llm().chat({
        request: { messages: [{ role: 'system', content: TEMPLATES_PROMPT }, { role: 'user', content: actionBrief(info) }], responseFormat: WrittenTemplates.responseFormat },
        model: { model: model.model }, ...(model.provider === '' ? {} : { provider: model.provider }),
      }, { purpose: ACTION_TEMPLATES_PURPOSE, actor }, AbortSignal.timeout(120_000));
      const read = WrittenTemplates.read(answer.value);
      if (read === undefined) {
        row = { ...base, written: NO_ACTION_TEMPLATES, dropped: [], model: answer.model, problem: 'The model\'s answer was not in the asked shape.' };
      } else {
        const checked = checkActionTemplates(read, { input: info.input, output: info.output });
        row = { ...base, written: checked.templates, dropped: checked.dropped, model: answer.model };
      }
    } catch (error) {
      row = { ...base, written: NO_ACTION_TEMPLATES, dropped: [], model: model.model, problem: error instanceof Error ? error.message : String(error) };
    }
    await table.put(row);
    // one version kept per action: the older ones go
    const older = await table.find({ where: { fn: info.fn }, limit: 50 });
    for (const old of older.items) if (old.hash !== hash) await table.remove({ fn: old.fn, hash: old.hash });
    this.#deps.log.info('action-messages.written', { fn: info.fn, dropped: row.dropped.length, problem: row.problem ?? null });
    return row;
  }

  /** Save an admin's templates for an action's current version: every one checked, nothing saved when one fails. */
  async edit(record: FnRecord, templates: ActionTemplates, by: ActorId): Promise<{ readonly record?: ActionTemplatesRecord; readonly problems: ActionTemplatesRecord['dropped'] }> {
    const { info, hash } = await this.info(record);
    const checked = checkActionTemplates(templates, { input: info.input, output: info.output });
    if (checked.dropped.length > 0) return { problems: checked.dropped };
    const table = this.#deps.store.table('actionTemplates');
    const now = this.#deps.clock();
    const existing = await table.get({ fn: info.fn, hash });
    const row: ActionTemplatesRecord = existing === undefined
      ? {
        fn: info.fn, hash, system: info.system, ...(info.instance === undefined ? {} : { instance: info.instance }), action: info.action,
        written: NO_ACTION_TEMPLATES, dropped: [], edited: checked.templates, editedBy: by, createdAt: now, updatedAt: now,
      }
      : { ...existing, edited: checked.templates, editedBy: by, updatedAt: now };
    await table.put(row);
    return { record: row, problems: [] };
  }

  /** Drop an admin's edits of an action's current version. */
  async reset(record: FnRecord): Promise<ActionTemplatesRecord | undefined> {
    const kept = await this.current(record);
    if (kept?.edited === undefined) return kept;
    const { edited: _edited, editedBy: _by, ...rest } = kept;
    const row: ActionTemplatesRecord = { ...rest, updatedAt: this.#deps.clock() };
    await this.#deps.store.table('actionTemplates').put(row);
    return row;
  }

  /** An action as the admin page lists it. */
  async view(record: FnRecord): Promise<ActionTemplatesView> {
    const { info, hash } = await this.info(record);
    const kept = await this.#deps.store.table('actionTemplates').get({ fn: record.name, hash });
    return { fn: record.name, action: info.action, ...(kept === undefined ? {} : { record: kept }), fields: schemaFields(info.input) };
  }

  /**
   * Live words for a run's phase: asked once per run, phase and attempt; set on the run if it is still in that phase.
   * Running words wait `liveDelayMs` first and are asked only if the run is still in that phase then. Skipped while
   * `liveConcurrency` asks are under way.
   */
  async #liveFor(run: Run, phase: RunPhase, record: FnRecord, settings: ActionMessagesSettings, apply: ApplyText): Promise<void> {
    // the queued and running steps are one phase: asked once
    const key = liveKey(run.id, phase, run.attempt);
    if (this.#asked.has(key) || this.#live.has(key)) return;
    this.#mark(key);
    const ended = phase === 'done' || phase === 'failed';
    let asking = false;
    try {
      if (!ended) {
        const delay = this.#deps.liveDelayMs ?? LIVE_DELAY_MS;
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
        // a call that finished (or moved on) meanwhile needs no running words
        if (!(await this.#stillIn(run.id, phase))) return;
      }
      if (this.#liveAsking >= (this.#deps.liveConcurrency ?? LIVE_CONCURRENCY)) {
        this.#deps.log.info('action-messages.live-skipped', { run: run.id, phase, why: 'too many at once' });
        return;
      }
      this.#liveAsking += 1;
      asking = true;
      const model = await this.#deps.model();
      if (model === undefined) return;
      const { info } = await this.info(record);
      const parts = [actionBrief(info), `<input>\n${liveArgs(run.args)}\n</input>`];
      if (ended) {
        const outcome = run.outcome;
        // secrets out first, then shortened
        if (outcome?.status === 'done') parts.push(`<result>\n${shortenResult(redactResult(outcome.result), settings.resultChars)}\n</result>`);
        else parts.push(`<failed>\n${shortenResult(redactText(failure(outcome)), settings.resultChars)}\n</failed>`);
      }
      let line: string | undefined;
      try {
        const answer = await this.#deps.llm().chat({
          request: { messages: [{ role: 'system', content: ended ? LIVE_RESULT_PROMPT : LIVE_RUNNING_PROMPT }, { role: 'user', content: parts.join('\n') }], maxTokens: 200 },
          model: { model: model.model }, ...(model.provider === '' ? {} : { provider: model.provider }), priority: 'interactive',
        }, { purpose: ACTION_LIVE_PURPOSE, actor: run.actor }, AbortSignal.timeout(settings.liveTimeoutMs));
        line = liveLine(answer.value);
      } catch (error) {
        this.#deps.log.info('action-messages.live-skipped', { run: run.id, phase, why: error instanceof Error ? error.message : String(error) });
        return;
      }
      if (line === undefined) return;
      const words = line;
      // the result words are set on the settled run and needed no more; running words stay for the steps of their phase
      if (!ended) this.#keep(key, words);
      await apply(run.id, phase, (current) => ({ ...current, one: words, written: true }));
    } finally {
      if (asking) this.#liveAsking -= 1;
      // a result is asked once and done with; running words are let go once the run left their phase
      if (ended || !(await this.#stillIn(run.id, phase).catch(() => false))) {
        this.#asked.delete(key);
        this.#live.delete(key);
      }
    }
  }

  /** Whether a stored run is still (unsettled) in a phase. */
  async #stillIn(id: RunId, phase: RunPhase): Promise<boolean> {
    const stored = await this.#deps.store.table('runs').get(id);
    return stored !== undefined && !isSettled(stored.status) && phaseOf(stored.status, stored.attempt) === phase;
  }

  /** Mark a live ask, letting the oldest marks go past the cap. */
  #mark(key: string): void {
    this.#asked.add(key);
    while (this.#asked.size > LIVE_KEPT_MAX) {
      const oldest = this.#asked.values().next().value;
      if (oldest === undefined) break;
      this.#asked.delete(oldest);
    }
  }

  /** Keep a run's running words, letting the oldest go past the cap. */
  #keep(key: string, line: string): void {
    this.#live.set(key, line);
    while (this.#live.size > LIVE_KEPT_MAX) {
      const oldest = this.#live.keys().next().value;
      if (oldest === undefined) break;
      this.#live.delete(oldest);
    }
  }

  /** Forget a settled run's running words and which were asked for (a result asked for now is still to come). */
  #forget(run: RunId): void {
    const prefix = `${run}:`;
    for (const key of [...this.#live.keys()]) if (key.startsWith(prefix)) this.#live.delete(key);
    for (const key of [...this.#asked]) if (key.startsWith(prefix)) this.#asked.delete(key);
  }
}

/** What a failed (or refused) call's live words are written from. */
function failure(outcome: Run['outcome']): string {
  if (outcome === undefined) return 'It failed without saying why.';
  if (outcome.status === 'invalid-input') return `The input was refused: ${outcome.invalid.problems.map((problem) => problem.message).join('; ')}`;
  return 'error' in outcome && outcome.error !== undefined ? outcome.error.message : 'It failed without saying why.';
}

function liveKey(run: RunId, phase: RunPhase, attempt: number): string {
  return `${run}:${phase}:${String(attempt)}`;
}

/** The phase a run is in now, if it has one. */
export function runPhase(run: Pick<Run, 'status' | 'attempt'>): RunPhase | undefined {
  return phaseOf(run.status, run.attempt);
}
