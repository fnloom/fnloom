/**
 * The trigger builder's logic, apart from its views so it is tested alone: the draft a person builds step by step, and
 * what it compiles to.
 *
 * - **When:** field rules over the event's payload type ("to is done", "board contains Web", "note is set"), all or
 *   any of them, compiled to the pure gin `when` program: each rule a method call on the field (`eq`, `neq`,
 *   `contains`, `startsWith`, `gt`, `lt`, `has`), an optional field's rule only once it has a value, and the rules
 *   joined by `if`s, so they stop at the first that decides. A `when` the builder didn't write is kept as it is.
 * - **Do:** a reaction preset (notify, task, chat, schedule, program, api, agent, any fn) picks the target fn; its args
 *   are typed into a form of its top-level fields, where `{{event.payload.x}}` chips stand for what happened. A field
 *   that is one chip reads it (`get`); text with chips is a `template`; anything else is a literal of the field's
 *   type. The whole is one `new` of the target's args type, which the hub checks against the fn when it is saved.
 * - **Limits:** the window (each, debounce, batch, once, with its times), the trigger's own limits, and when its person
 *   hears about a firing.
 *
 * A saved trigger reads back into a draft (Edit, Copy) when its programs are the builder's own shapes.
 */
import { isAgentFn, Json, payloadFieldsOf, TRIGGER_PRESET_FNS, TRIGGER_PRESET_KINDS, TRIGGER_PRESETS, triggerPresetOf, type GinExprDef, type GinTypeDef, type PayloadField, type TriggerPreset } from '@fnloom/core';
import type { TriggerPayload } from '../shared/types.ts';

/** What a rule asks of a field. */
export type RuleOp = 'is' | 'is-not' | 'contains' | 'starts' | 'above' | 'below' | 'true' | 'false' | 'set' | 'missing';

/** One field rule: the payload field, what it asks, and the value typed (when it takes one). */
export interface FieldRule {
  field: string;
  op: RuleOp;
  value: string;
}

/** A trigger as the builder holds it while it is made. */
export interface BuilderDraft {
  /** Its name (a new trigger's fn name and title). */
  name: string;
  events: string[];
  match: 'all' | 'any';
  rules: FieldRule[];
  /** A `when` the builder didn't write (by the chat, or edited by hand): kept unless replaced. */
  rawWhen?: GinExprDef | undefined;
  /** The words of that `when`, shown instead of its rules. */
  whenAsked?: string | undefined;
  preset: TriggerPreset;
  target: string;
  /** Each top-level arg of the target, as typed (`{{event.payload.x}}` chips inside). */
  args: Record<string, string>;
  /** Args the builder didn't write: kept unless replaced. */
  rawArgs?: GinExprDef | undefined;
  mode: 'each' | 'debounce' | 'batch' | 'once';
  /** Debounce's quiet time, or batch's window, in seconds. */
  waitSeconds: string;
  /** Batch: the most events one firing takes. */
  batchMax: string;
  /** The least time between two firings of one thing, in minutes. */
  cooldownMinutes: string;
  perHour: string;
  perDay: string;
  /** The most one firing may spend (USD). */
  maxSpend: string;
  spendPerDay: string;
  notify: 'always' | 'failed' | 'never';
}

/** A new draft, on some events and with a target when given. */
export function emptyDraft(over: Partial<BuilderDraft> = {}): BuilderDraft {
  return {
    name: '', events: [], match: 'all', rules: [], preset: 'notify', target: TRIGGER_PRESET_FNS.notify ?? 'triggers/notify', args: {},
    mode: 'each', waitSeconds: '', batchMax: '', cooldownMinutes: '', perHour: '', perDay: '', maxSpend: '', spendPerDay: '', notify: 'failed', ...over,
  };
}

// ─── when ────────────────────────────────────────────────────────────────────

/** The ops a field's kind offers, in the order a menu lists them. */
export function opsFor(field: Pick<PayloadField, 'kind' | 'optional'>): RuleOp[] {
  const base: RuleOp[] = field.kind === 'text' ? ['is', 'is-not', 'contains', 'starts']
    : field.kind === 'num' ? ['is', 'is-not', 'above', 'below']
      : field.kind === 'enum' ? ['is', 'is-not']
        : field.kind === 'bool' ? ['true', 'false'] : [];
  return field.optional ? [...base, 'set', 'missing'] : base;
}

/** An op in words. */
export const OP_WORDS: Readonly<Record<RuleOp, string>> = {
  is: 'is', 'is-not': 'is not', contains: 'contains', starts: 'starts with', above: 'is above', below: 'is below', true: 'is yes', false: 'is no', set: 'has a value', missing: 'has no value',
};

/** Whether an op takes a typed value. */
export function takesValue(op: RuleOp): boolean {
  return op !== 'true' && op !== 'false' && op !== 'set' && op !== 'missing';
}

const BOOL: GinTypeDef = { name: 'bool' };
const TEXT: GinTypeDef = { name: 'text' };
const NUM: GinTypeDef = { name: 'num' };
const FALSE: GinExprDef = { kind: 'new', type: BOOL, value: false };
const TRUE: GinExprDef = { kind: 'new', type: BOOL, value: true };

/** One step of a gin path. */
type Step = { prop: string } | { args: Record<string, GinExprDef> };
const get = (path: readonly Step[]): GinExprDef => ({ kind: 'get', path: [...path] });
const call = (name: string, args: Record<string, GinExprDef> = {}): Step[] => [{ prop: name }, { args }];
const fieldPath = (field: string): Step[] => [{ prop: 'event' }, { prop: 'payload' }, { prop: field }];

/** A value typed for a field, as a literal of its type; undefined when it doesn't read as one. */
function literal(field: Pick<PayloadField, 'kind' | 'type' | 'values'>, value: string): GinExprDef | undefined {
  if (field.kind === 'num') { const number = Number(value); return value.trim() === '' || !Number.isFinite(number) ? undefined : { kind: 'new', type: NUM, value: number }; }
  if (field.kind === 'enum') {
    const known = field.values?.find((one) => String(one) === value);
    return known === undefined ? undefined : { kind: 'new', type: field.type, value: known };
  }
  return { kind: 'new', type: TEXT, value };
}

/** The method each op calls, with the name of its one arg. */
const METHOD: Partial<Record<RuleOp, readonly [string, string]>> = {
  is: ['eq', 'other'], 'is-not': ['neq', 'other'], contains: ['contains', 'search'], starts: ['startsWith', 'prefix'], above: ['gt', 'other'], below: ['lt', 'other'],
};

/** One rule as a bool program; undefined when its field or value doesn't fit. */
export function ruleExpr(rule: FieldRule, fields: readonly PayloadField[]): GinExprDef | undefined {
  const field = fields.find((one) => one.name === rule.field);
  if (field === undefined || !opsFor(field).includes(rule.op)) { return undefined; }
  const path = fieldPath(field.name);
  const has = [...path, ...call('has')];
  if (rule.op === 'set') { return get(has); }
  if (rule.op === 'missing') { return get([...has, ...call('not')]); }
  const value = field.optional ? [...path, { prop: 'value' }] : path;
  let test: GinExprDef | undefined;
  if (rule.op === 'true' || rule.op === 'false') {
    test = get([...value, ...call('eq', { other: rule.op === 'true' ? TRUE : FALSE })]);
  } else {
    const method = METHOD[rule.op];
    const given = literal(field, rule.value);
    if (method === undefined || given === undefined) { return undefined; }
    test = get([...value, ...call(method[0], { [method[1]]: given })]);
  }
  return field.optional ? { kind: 'if', ifs: [{ condition: get(has), body: test }], else: FALSE } : test;
}

/** The rules joined: all of them (each `if` goes on only when it holds) or any (each stops at the first that holds). */
export function combine(exprs: readonly GinExprDef[], match: 'all' | 'any'): GinExprDef | undefined {
  const last = exprs.at(-1);
  if (last === undefined) { return undefined; }
  let joined = last;
  for (let at = exprs.length - 2; at >= 0; at -= 1) {
    const condition = exprs[at];
    if (condition === undefined) { continue; }
    joined = match === 'all' ? { kind: 'if', ifs: [{ condition, body: joined }], else: FALSE } : { kind: 'if', ifs: [{ condition, body: TRUE }], else: joined };
  }
  return joined;
}

/** The rules in words ("to is done and board contains Web"). */
export function rulesWords(rules: readonly FieldRule[], match: 'all' | 'any'): string {
  return rules.map((rule) => `${rule.field} ${OP_WORDS[rule.op]}${takesValue(rule.op) ? ` ${rule.value}` : ''}`).join(match === 'all' ? ' and ' : ' or ');
}

/** The rules that don't compile, by index, with why. */
export function ruleProblems(rules: readonly FieldRule[], fields: readonly PayloadField[]): Map<number, string> {
  const problems = new Map<number, string>();
  rules.forEach((rule, at) => {
    const field = fields.find((one) => one.name === rule.field);
    if (field === undefined) { problems.set(at, 'Pick a field.'); return; }
    if (ruleExpr(rule, fields) === undefined) { problems.set(at, field.kind === 'num' ? 'Type a number.' : field.kind === 'enum' ? `Pick one of ${field.values?.join(', ') ?? 'its values'}.` : 'Type a value.'); }
  });
  return problems;
}

/** The fields every one of the chosen events' payloads has alike (only those can be ruled on together). */
export function sharedFields(payloads: readonly GinTypeDef[]): PayloadField[] {
  const [first, ...rest] = payloads.map(payloadFieldsOf);
  if (first === undefined) { return []; }
  return first.filter((field) => rest.every((others) => others.some((other) => other.name === field.name && JSON.stringify(other.type) === JSON.stringify(field.type) && other.optional === field.optional)));
}

// ─── reading a saved `when` back ─────────────────────────────────────────────

const isObj = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** The literal value of a rule's last call (`eq(other: 'done')` gives `done`), inside an optional field's `if` too. */
function literalIn(expr: unknown): unknown {
  const test = isObj(expr) && expr['kind'] === 'if' && Array.isArray(expr['ifs']) && isObj(expr['ifs'][0]) ? expr['ifs'][0]['body'] : expr;
  if (!isObj(test) || !Array.isArray(test['path'])) { return undefined; }
  const last: unknown = test['path'].at(-1);
  if (!isObj(last) || !isObj(last['args'])) { return undefined; }
  const [arg] = Object.values(last['args']);
  return isObj(arg) && arg['kind'] === 'new' ? arg['value'] : undefined;
}

/** A rule read back from its program, when it is one the builder writes. */
function ruleOf(expr: unknown, fields: readonly PayloadField[]): FieldRule | undefined {
  for (const field of fields) {
    for (const op of opsFor(field)) {
      if (!takesValue(op)) {
        const rule = { field: field.name, op, value: '' };
        if (same(ruleExpr(rule, fields), expr)) { return rule; }
        continue;
      }
      // the value is the literal of the last call: find it, then check the whole compiles back the same
      const given = literalIn(expr);
      if (given === undefined) { continue; }
      if (typeof given !== 'string' && typeof given !== 'number') { continue; }
      const rule = { field: field.name, op, value: String(given) };
      if (same(ruleExpr(rule, fields), expr)) { return rule; }
    }
  }
  return undefined;
}

/** A `when` read back into rules, when it is the builder's own shape; undefined otherwise. */
export function rulesOf(when: unknown, fields: readonly PayloadField[]): { rules: FieldRule[]; match: 'all' | 'any' } | undefined {
  const one = ruleOf(when, fields);
  if (one !== undefined) { return { rules: [one], match: 'all' }; }
  for (const match of ['all', 'any'] as const) {
    const rules: FieldRule[] = [];
    let rest: unknown = when;
    while (isObj(rest) && rest['kind'] === 'if' && Array.isArray(rest['ifs']) && rest['ifs'].length === 1) {
      const branch: unknown = rest['ifs'][0];
      if (!isObj(branch)) { break; }
      const rule = ruleOf(branch['condition'], fields);
      if (rule === undefined) { break; }
      if (match === 'all' && same(rest['else'], FALSE)) { rules.push(rule); rest = branch['body']; continue; }
      if (match === 'any' && same(branch['body'], TRUE)) { rules.push(rule); rest = rest['else']; continue; }
      break;
    }
    const last = ruleOf(rest, fields);
    if (rules.length > 0 && last !== undefined) {
      const all = [...rules, last];
      if (same(combine(all.map((rule) => ruleExpr(rule, fields)).filter((expr) => expr !== undefined), match), when)) { return { rules: all, match }; }
    }
  }
  return undefined;
}

// ─── do ──────────────────────────────────────────────────────────────────────

/** A preset as the builder offers it. */
export interface PresetInfo {
  readonly preset: TriggerPreset;
  readonly label: string;
  readonly about: string;
  /** The fn it runs, when it is always one. */
  readonly fn?: string;
  /** The kind of fn the person picks among. */
  readonly kind?: string;
}

const PRESET_WORDS: Readonly<Record<TriggerPreset, { readonly label: string; readonly about: string }>> = {
  notify: { label: 'Notify me', about: 'A notice on your phone and in your inbox. No chat.' },
  task: { label: 'Create a task', about: 'A new task, with what happened in its name.' },
  chat: { label: 'Send to a chat', about: 'A message into a chat, which its agent answers.' },
  schedule: { label: 'Start a schedule', about: 'Run something later: “remind me a day before”.' },
  program: { label: 'Run a program', about: 'One of your code programs: it takes what happened and calls other fns.' },
  api: { label: 'Call a web API', about: 'One of your api fns: a webhook out, through your own connection.' },
  agent: { label: 'Ask an agent', about: 'A model answers, in the background, with a spend cap per firing.' },
  fn: { label: 'Call any fn', about: 'Any fn you may run, with args from what happened.' },
};

/** The presets, each with its words and its fixed fn or the kind it picks among. */
export function presets(allowed: readonly TriggerPreset[] = TRIGGER_PRESETS): PresetInfo[] {
  return TRIGGER_PRESETS.filter((preset) => allowed.includes(preset)).map((preset): PresetInfo => {
    const fn = TRIGGER_PRESET_FNS[preset];
    const kind = TRIGGER_PRESET_KINDS[preset];
    return { preset, ...PRESET_WORDS[preset], ...(fn === undefined ? {} : { fn }), ...(kind === undefined ? {} : { kind }) };
  });
}

/** Whether a fn the person picked fits a preset that picks among fns (its kind, or an agent). */
export function fitsPreset(preset: TriggerPreset, fn: string, kind: string | undefined): boolean {
  return triggerPresetOf(fn, kind) === preset;
}

/** A chip a person drops into an arg: what it reads, and its words. */
export interface ArgChip {
  readonly path: string;
  readonly label: string;
}

/** The chips of an event: its title, name, time, who caused it and what it is about, then each payload field. */
export function chipsOf(fields: readonly PayloadField[]): ArgChip[] {
  return [
    { path: 'event.title', label: 'Its title' }, { path: 'event.name', label: 'Event name' }, { path: 'event.id', label: 'Event id' },
    { path: 'event.actor', label: 'Who caused it' }, { path: 'event.subject.id', label: 'What it is about (id)' },
    ...fields.map((field): ArgChip => ({ path: `event.payload.${field.name}`, label: field.name })),
  ];
}

const CHIP = /\{\{\s*(event(?:\.[A-Za-z_][A-Za-z0-9_]*)+)\s*\}\}/g;

/** A chip's path as a program that reads it; an optional part (`actor`, `subject`) reads its value or nothing. */
function chipExpr(path: string): GinExprDef {
  const parts = path.split('.');
  // `event.subject.id`: subject is optional on every event
  if (parts[0] === 'event' && parts[1] === 'subject' && parts.length === 3) {
    return get([{ prop: 'event' }, { prop: 'subject' }, { prop: 'value' }, { prop: parts[2] ?? 'id' }]);
  }
  if (parts[0] === 'event' && (parts[1] === 'actor' || parts[1] === 'run' || parts[1] === 'chat' || parts[1] === 'instance') && parts.length === 2) {
    return get([{ prop: 'event' }, { prop: parts[1] }, ...call('or', { fallback: { kind: 'new', type: TEXT, value: '' } })]);
  }
  return get(parts.map((prop) => ({ prop })));
}

/** One arg typed into the form as a program; undefined when blank, and `problem` when it doesn't read as its type. */
export function argExpr(field: Pick<PayloadField, 'kind' | 'type' | 'values' | 'name'>, typed: string): { expr?: GinExprDef; problem?: string } {
  const text = typed.trim();
  if (text === '') { return {}; }
  const chips = [...typed.matchAll(CHIP)];
  const only = chips.length === 1 && chips[0]?.[0] === text ? chips[0][1] : undefined;
  if (only !== undefined && field.kind !== 'text') { return { expr: chipExpr(only) }; }
  if (field.kind === 'text') {
    if (chips.length === 0) { return { expr: { kind: 'new', type: TEXT, value: typed } }; }
    const params: Record<string, GinExprDef> = {};
    const props: Record<string, { type: GinTypeDef }> = {};
    let index = 0;
    const template = typed.replace(CHIP, (_whole, path: string) => {
      const key = `p${String(index)}`;
      index += 1;
      params[key] = chipExpr(path);
      props[key] = { type: { name: 'any' } };
      return `{${key}}`;
    });
    return { expr: { kind: 'template', template, params: { kind: 'new', type: { name: 'obj', props }, value: params } } };
  }
  if (chips.length > 0) { return { problem: `${field.name} takes one value: a single field from the event, or a ${field.kind === 'num' ? 'number' : 'value'}.` }; }
  if (field.kind === 'num') { const number = Number(text); return Number.isFinite(number) ? { expr: { kind: 'new', type: NUM, value: number } } : { problem: `${field.name} takes a number.` }; }
  if (field.kind === 'bool') { return text === 'true' || text === 'false' ? { expr: { kind: 'new', type: BOOL, value: text === 'true' } } : { problem: `${field.name} takes true or false.` }; }
  if (field.kind === 'enum') { const known = field.values?.find((one) => String(one) === text); return known === undefined ? { problem: `${field.name} takes one of ${field.values?.join(', ') ?? 'its values'}.` } : { expr: { kind: 'new', type: field.type, value: known } }; }
  try {
    return { expr: { kind: 'new', type: field.type, value: Json.parse(JSON.parse(text)) } };
  } catch {
    return { problem: `${field.name} takes JSON.` };
  }
}

/** The args program: one `new` of the target's args type, each field typed in it; with the problems of those that don't read. */
export function argsExpr(argsType: GinTypeDef, typed: Readonly<Record<string, string>>): { expr: GinExprDef; problems: Record<string, string> } {
  const value: Record<string, GinExprDef> = {};
  const problems: Record<string, string> = {};
  for (const field of payloadFieldsOf(argsType)) {
    const one = argExpr(field, typed[field.name] ?? '');
    if (one.expr !== undefined) { value[field.name] = one.expr; }
    if (one.problem !== undefined) { problems[field.name] = one.problem; }
  }
  return { expr: { kind: 'new', type: argsType, value }, problems };
}

/** A chip's program read back into its `{{path}}`; undefined when it isn't one. */
function chipText(expr: unknown): string | undefined {
  if (!isObj(expr) || expr['kind'] !== 'get' || !Array.isArray(expr['path'])) { return undefined; }
  for (const path of ['event.subject.id', 'event.actor', 'event.run', 'event.chat', 'event.instance']) { if (same(chipExpr(path), expr)) { return `{{${path}}}`; } }
  const props = expr['path'].map((step: unknown) => (isObj(step) && typeof step['prop'] === 'string' && Object.keys(step).length === 1 ? step['prop'] : undefined));
  return props.every((prop) => prop !== undefined) && props[0] === 'event' ? `{{${props.join('.')}}}` : undefined;
}

/** Args read back into the form's text, when they are the builder's own shape; undefined otherwise. */
export function typedOf(args: unknown): Record<string, string> | undefined {
  if (!isObj(args) || args['kind'] !== 'new' || !isObj(args['value'])) { return undefined; }
  const typed: Record<string, string> = {};
  for (const [name, slot] of Object.entries(args['value'])) {
    const chip = chipText(slot);
    if (chip !== undefined) { typed[name] = chip; continue; }
    if (isObj(slot) && slot['kind'] === 'new') {
      const literalValue = slot['value'];
      typed[name] = typeof literalValue === 'string' ? literalValue : JSON.stringify(literalValue);
      continue;
    }
    if (isObj(slot) && slot['kind'] === 'template' && typeof slot['template'] === 'string' && isObj(slot['params']) && isObj(slot['params']['value'])) {
      const params = slot['params']['value'];
      const keys = [...slot['template'].matchAll(/\{(p\d+)\}/g)].map((found) => found[1] ?? '');
      if (keys.some((key) => chipText(params[key]) === undefined)) { return undefined; }
      typed[name] = slot['template'].replace(/\{(p\d+)\}/g, (whole, key: string) => chipText(params[key]) ?? whole);
      continue;
    }
    return undefined;
  }
  return typed;
}

// ─── the whole ───────────────────────────────────────────────────────────────

/** A number typed, when it is one and positive enough. */
function positive(text: string, min = 0): number | undefined {
  const value = Number(text);
  return text.trim() === '' || !Number.isFinite(value) || value < min ? undefined : value;
}

/** The draft as save_trigger and test take it (`definition`), with what is still wrong in words. */
export function definitionOf(draft: BuilderDraft, input: { readonly fields: readonly PayloadField[]; readonly argsType?: GinTypeDef | undefined }): { definition: Json; problems: string[] } {
  const problems: string[] = [];
  if (draft.events.length === 0) { problems.push('Pick at least one event.'); }
  const ruled = draft.rules.map((rule) => ruleExpr(rule, input.fields));
  if (ruled.some((expr) => expr === undefined)) { problems.push('A rule isn’t finished.'); }
  const when = draft.rules.length > 0 ? combine(ruled.filter((expr) => expr !== undefined), draft.match) : draft.rawWhen;
  const whenAsked = draft.rules.length > 0 ? rulesWords(draft.rules, draft.match) : draft.whenAsked;
  let args: GinExprDef | undefined = draft.rawArgs;
  if (draft.rawArgs === undefined) {
    if (input.argsType === undefined) { problems.push('Pick what it does.'); } else {
      const built = argsExpr(input.argsType, draft.args);
      args = built.expr;
      problems.push(...Object.values(built.problems));
    }
  }
  const ms = positive(draft.waitSeconds, 1);
  const cooldown = positive(draft.cooldownMinutes);
  const max = positive(draft.batchMax, 1);
  if ((draft.mode === 'debounce' || draft.mode === 'batch') && ms === undefined) { problems.push(draft.mode === 'debounce' ? 'Say how long it waits for things to settle.' : 'Say how long it gathers events.'); }
  const window = draft.mode === 'each' && cooldown === undefined ? undefined : {
    mode: draft.mode,
    ...(ms === undefined || (draft.mode !== 'debounce' && draft.mode !== 'batch') ? {} : { ms: Math.max(1_000, Math.round(ms * 1_000)) }),
    ...(max === undefined || draft.mode !== 'batch' ? {} : { max: Math.round(max) }),
    ...(cooldown === undefined || cooldown === 0 ? {} : { cooldown: Math.round(cooldown * 60_000) }),
  };
  const perHour = positive(draft.perHour, 1);
  const perDay = positive(draft.perDay, 1);
  const maxSpend = positive(draft.maxSpend);
  const spendPerDay = positive(draft.spendPerDay);
  if (isAgentFn(draft.target) && (maxSpend === undefined || maxSpend === 0)) { problems.push('An agent or a chat needs a spend cap per firing.'); }
  const limits = {
    ...(perHour === undefined ? {} : { perHour: Math.round(perHour) }), ...(perDay === undefined ? {} : { perDay: Math.round(perDay) }),
    ...(maxSpend === undefined || maxSpend === 0 ? {} : { maxSpend }), ...(spendPerDay === undefined || spendPerDay === 0 ? {} : { spendPerDay }),
  };
  const definition = {
    on: { events: [...draft.events], ...(when === undefined ? {} : { when, ...(whenAsked === undefined || whenAsked === '' ? {} : { whenAsked }) }) },
    do: { fn: draft.target, ...(args === undefined ? {} : { args }) },
    ...(window === undefined ? {} : { window }),
    limits,
    notify: draft.notify,
  };
  return { definition: Json.parse(JSON.parse(JSON.stringify(definition))), problems };
}

/** A saved trigger read back into a draft (Edit, Copy): its programs as rules and typed args when they are the builder's own. */
export function draftOf(payload: TriggerPayload, fields: readonly PayloadField[], name = ''): BuilderDraft {
  const read = payload.on.when === undefined ? undefined : rulesOf(payload.on.when, fields);
  const typed = typedOf(payload.do.args);
  const window = payload.window;
  return emptyDraft({
    name, events: [...payload.on.events],
    ...(payload.on.when === undefined ? {} : read === undefined ? { rawWhen: payload.on.when, whenAsked: payload.on.whenAsked } : { rules: read.rules, match: read.match }),
    preset: triggerPresetOf(payload.do.fn), target: payload.do.fn,
    ...(typed === undefined ? { rawArgs: payload.do.args } : { args: typed }),
    mode: window?.mode ?? 'each', waitSeconds: window?.ms === undefined ? '' : String(window.ms / 1_000), batchMax: window?.max === undefined ? '' : String(window.max),
    cooldownMinutes: window?.cooldown === undefined ? '' : String(window.cooldown / 60_000),
    perHour: payload.limits.perHour === undefined ? '' : String(payload.limits.perHour), perDay: payload.limits.perDay === undefined ? '' : String(payload.limits.perDay),
    maxSpend: payload.limits.maxSpend === undefined ? '' : String(payload.limits.maxSpend), spendPerDay: payload.limits.spendPerDay === undefined ? '' : String(payload.limits.spendPerDay),
    notify: payload.notify,
  });
}
