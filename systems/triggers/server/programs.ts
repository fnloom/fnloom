/**
 * A trigger's three gin programs, all over the event it reacts to, all calling no fns:
 *
 * - **`when`**: a bool. It runs in the engine for every event that matches, so it is pure, small (complexity at most
 *   `WHEN_COMPLEXITY`) and quick (`WHEN_TIMEOUT`).
 * - **`check.args`**: the args of the optional read fn that checks, run inside the firing's run.
 * - **`do.args`**: the target fn's args. It also reads `events` (a batch's events, oldest first), `trigger` (its name,
 *   owner and how many firings it had) and `previous` (the last firing that ran or failed, with its result).
 *
 * `event` is `{ id, name, at, title, system, instance?, actor?, run?, chat?, subject?, subjectKey?, depth, test?,
 * payload }`, the payload typed by the event type the trigger was checked against (`on.payload`), or `any` when it
 * listens to events of different types. Each program is checked when the trigger is saved (`checkProgram`, the shared
 * program runtime the code, api and schedule systems use) and again when it runs, in case a type changed.
 */
import type { ExprDef, TypeDef } from '@aeye/gin';
import { Json, type EventView, type QualifiedName } from '@fnloom/core';
import { checkProgram, fnCandidates, ProgramError, runProgram, storedProgramScope, type ProgramLookups, type ProgramScope } from '@fnloom/sdk/program';

/** The names the programs read. */
export const EVENT_SCOPE = 'event';
export const EVENTS_SCOPE = 'events';
export const TRIGGER_SCOPE = 'trigger';
export const PREVIOUS_SCOPE = 'previous';

/** `when`'s limits: it runs for every matching event. */
export const WHEN_COMPLEXITY = 200;
export const WHEN_TIMEOUT = 50;

const text = (docs: string): { type: TypeDef; docs: string } => ({ type: { name: 'text' }, docs });
const optional = (type: TypeDef): TypeDef => ({ name: 'optional', generic: { T: type } });
/** The programs take no args of their own: they read the names above. */
export const NO_ARGS: TypeDef = { name: 'obj', props: {} };
const BOOL: TypeDef = { name: 'bool' };
const ANY: TypeDef = { name: 'any' };

/** `event`'s type: what every event has, its payload typed when the trigger's events share one payload type. */
export function eventType(payload?: TypeDef): TypeDef {
  return {
    name: 'obj',
    props: {
      id: text('The event id (`evt_…`).'),
      name: text('Its full name (`tasks/task.state_changed`).'),
      at: { type: { name: 'num' }, docs: 'When it happened (ms since 1970).' },
      title: text('Its one-line title.'),
      system: text('The system that emitted it (`hub` for the hub\'s own).'),
      instance: { type: optional({ name: 'text' }), docs: 'The system instance.' },
      actor: { type: optional({ name: 'text' }), docs: 'Who caused it (an actor id).' },
      run: { type: optional({ name: 'text' }), docs: 'The run it happened in.' },
      chat: { type: optional({ name: 'text' }), docs: 'The chat it happened in.' },
      subject: { type: optional({ name: 'obj', props: { kind: { type: { name: 'text' } }, id: { type: { name: 'text' } } } }), docs: 'What it is about: a record type (`tasks/Task`) or a kind (`run`, `chat`, `fn`), and its id.' },
      subjectKey: { type: optional({ name: 'text' }), docs: 'The key reactions keep in order (`tasks/Task:rec_1`).' },
      depth: { type: { name: 'num' }, docs: 'How deep its cause chain is (0: nothing caused it).' },
      test: { type: optional({ name: 'bool' }), docs: 'A test event.' },
      payload: { type: payload ?? ANY, docs: 'What happened, as the event type declares it.' },
    },
  };
}

/** `trigger`'s type. */
const TRIGGER_TYPE: TypeDef = { name: 'obj', props: { fn: text('The trigger fn.'), owner: text('Its owner.'), firings: { type: { name: 'num' }, docs: 'Its firings that ran before this one.' } } };

/** `previous`'s type: absent before the first, its result typed as the target's. */
function previousType(targetReturns: TypeDef): TypeDef {
  return optional({ name: 'obj', props: { at: { type: { name: 'num' } }, status: text('ran or failed'), result: { type: optional(targetReturns) } } });
}

/** One program's world: what it reads and what it must give. */
interface Expect {
  readonly returns: TypeDef;
  readonly payload?: TypeDef | undefined;
  /** The target's returns, for the args program's `previous`; absent for `when` and the check. */
  readonly targetReturns?: TypeDef | undefined;
  readonly label: string;
}

/** Lookups that offer named types only: the programs call no fns. */
function typesOnly(lookups: ProgramLookups): ProgramLookups {
  return { types: (names) => lookups.types(names), fn: () => Promise.resolve(undefined) };
}

/** The names each program owns, parsed in its scope. */
function ownedTypes(program: ProgramScope, expect: Expect): Map<string, ReturnType<ProgramScope['parse']>> {
  const event = eventType(expect.payload);
  const owned = new Map([[EVENT_SCOPE, program.parse(event)]]);
  if (expect.targetReturns !== undefined) {
    owned.set(EVENTS_SCOPE, program.parse({ name: 'list', generic: { V: event } }));
    owned.set(TRIGGER_SCOPE, program.parse(TRIGGER_TYPE));
    owned.set(PREVIOUS_SCOPE, program.parse(previousType(expect.targetReturns)));
  }
  return owned;
}

/** What checking a program found: its problems, and the program as gin code when it parsed. */
export interface ProgramCheckResult {
  readonly problems: string[];
  readonly code?: string | undefined;
}

async function checked(def: ExprDef, expect: Expect, lookups: ProgramLookups) {
  const types = [expect.returns, eventType(expect.payload), ...(expect.targetReturns === undefined ? [] : [expect.targetReturns])];
  const program = await storedProgramScope({ types, programs: [def] }, typesOnly(lookups));
  const owned = ownedTypes(program, expect);
  const check = checkProgram(program, def, { args: NO_ARGS, returns: expect.returns, owned, label: expect.label });
  return { program, check, owned };
}

/** The fns a program calls, in words. */
function callProblems(def: ExprDef, label: string): string[] {
  const calls = fnCandidates(def);
  return calls.length === 0 ? [] : [`${label}: it calls ${calls.join(', ')}; a trigger's programs read only the event and call no fns. Work that needs other fns is a code program the trigger runs.`];
}

/** Problems with a program: it calls no fns, type-checks, and (for `when`) is small. Never throws. */
export async function checkTriggerProgram(def: ExprDef, expect: Expect, lookups: ProgramLookups): Promise<ProgramCheckResult> {
  const calls = callProblems(def, expect.label);
  if (calls.length > 0) return { problems: calls };
  const { check } = await checked(def, expect, lookups);
  const big = expect.label === 'when' && check.expr !== undefined && check.expr.complexity() > WHEN_COMPLEXITY
    ? [`when: it is too complex (${String(check.expr.complexity())}, the most is ${String(WHEN_COMPLEXITY)}): a condition is a few comparisons; anything more is a check fn.`]
    : [];
  return { problems: [...check.problems, ...big], code: check.code };
}

/** A program failed: it no longer checks, or it stopped (a limit) or threw. */
export class ProgramFailed extends Error {
  override readonly name = 'ProgramFailed';
}

/** What a program reads. */
export interface ProgramInput {
  readonly event: EventView;
  readonly events?: readonly EventView[] | undefined;
  readonly trigger?: { readonly fn: QualifiedName; readonly owner: string; readonly firings: number } | undefined;
  readonly previous?: { readonly at: number; readonly status: string; readonly result?: Json | undefined } | undefined;
  /** Payload fields to fence before the program reads them (outsiders' text). */
  readonly fence?: (view: EventView) => EventView;
}

/** An event as a program reads it (its JSON, `for` left out). */
export function eventValue(view: EventView): Json {
  const { for: _for, family: _family, causeTrigger: _trigger, cause: _cause, seq: _seq, sensitivity: _sensitivity, ...rest } = view;
  return Json.parse(JSON.parse(JSON.stringify({ ...rest, payload: view.payload ?? {} })));
}

/** A compiled program, kept per trigger version so `when` isn't parsed for every event. */
export class CompiledProgram {
  readonly #def: ExprDef;
  readonly #expect: Expect;
  #ready: Promise<Awaited<ReturnType<typeof checked>>> | undefined;

  constructor(def: ExprDef, expect: Expect) {
    this.#def = def;
    this.#expect = expect;
  }

  /** Run it on an input: its result, checked against what it must give. Throws `ProgramFailed`. */
  async run(input: ProgramInput, lookups: ProgramLookups, limits?: { timeout?: number }, signal?: AbortSignal): Promise<Json> {
    const calls = callProblems(this.#def, this.#expect.label);
    if (calls.length > 0) throw new ProgramFailed(calls.join(' '));
    this.#ready ??= checked(this.#def, this.#expect, lookups);
    const { program, check, owned } = await this.#ready;
    if (check.expr === undefined || check.problems.length > 0) throw new ProgramFailed(`Its ${this.#expect.label} program no longer fits: ${check.problems.join(' ')}`);
    const fence = input.fence ?? ((view: EventView) => view);
    const values: Record<string, ReturnType<ReturnType<ProgramScope['parse']>['parse']>> = {};
    const parse = (name: string, value: unknown): void => {
      const type = owned.get(name);
      if (type !== undefined) values[name] = type.parse(value);
    };
    try {
      parse(EVENT_SCOPE, eventValue(fence(input.event)));
      if (this.#expect.targetReturns !== undefined) {
        parse(EVENTS_SCOPE, (input.events ?? [input.event]).map((view) => eventValue(fence(view))));
        parse(TRIGGER_SCOPE, input.trigger ?? { fn: '', owner: '', firings: 0 });
        parse(PREVIOUS_SCOPE, input.previous);
      }
    } catch (error) {
      throw new ProgramFailed(`The event doesn't fit the payload type the trigger was written for: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      return await runProgram({
        program, expr: check.expr, args: NO_ARGS, returns: this.#expect.returns, calls: [], signal, owned: values,
        ...(limits?.timeout === undefined ? {} : { limits: { timeout: limits.timeout, maxCalls: 0 } }),
        call: () => Promise.reject(new ProgramFailed('A trigger\'s programs call no fns.')),
      }, {});
    } catch (error) {
      if (error instanceof ProgramError) throw new ProgramFailed(`Its ${this.#expect.label} program failed: ${error.message}`);
      throw error;
    }
  }
}

/** `when` compiled. */
export function whenProgram(def: ExprDef, payload: TypeDef | undefined): CompiledProgram {
  return new CompiledProgram(def, { returns: BOOL, payload, label: 'when' });
}

/** The check's args program compiled. */
export function checkArgsProgram(def: ExprDef, payload: TypeDef | undefined, checkArgs: TypeDef): CompiledProgram {
  return new CompiledProgram(def, { returns: checkArgs, payload, label: 'check.args' });
}

/** The target's args program compiled. */
export function argsProgram(def: ExprDef, payload: TypeDef | undefined, target: { args: TypeDef; returns: TypeDef }): CompiledProgram {
  return new CompiledProgram(def, { returns: target.args, payload, targetReturns: target.returns, label: 'args' });
}

/** The literal args program for fixed args: one `new` of the target's args type. */
export function literalArgs(targetArgs: TypeDef, fixed: Json | undefined): ExprDef {
  return { kind: 'new', type: targetArgs, value: fixed ?? {} };
}

export { BOOL as WHEN_RETURNS };
