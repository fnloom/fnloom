/**
 * Limits, and what happens when one is hit.
 *
 * **Limit settings** (`LimitSettings`, the hub option `limits`): the admin's ceilings and defaults for a chat's turn
 * (time, steps, spend) and for a subagent (`hub/subagent`). A person may raise their own chat's turn limits, or a
 * running subagent's, up to the ceiling; an admin sets the ceilings (Admin → Limits). A subagent has its own time and
 * spend, never what its caller's turn has left; with no step limit unless one is asked for.
 *
 * **A limit that was hit** (`LimitHit`): every error that stops something at a limit carries one on `FnError.limit`,
 * so every place that shows the error can say which limit it was, its value, what it measured, who may change it and
 * where, and offer the action that carries on (`LIMIT_KINDS`, `limitInfo`). The rule: **a limit with no "change this"
 * action doesn't ship** — every kind in `LIMIT_KINDS` names its actions and its place, and a unit test fails a kind
 * without them.
 */
import { z } from 'zod';
import { Duration, RunId, SessionId, TurnId, Usd } from './primitives.ts';

// ─── Settings: ceilings and defaults ─────────────────────────────────────────

/** The hub option key the limit settings are kept under. */
export const LIMITS_OPTION = 'limits';

/** The longest any turn or subagent may be given: a week. */
export const LIMIT_TIME_MAX = 7 * 86_400_000;

/** Time, spend and (optionally) steps: a ceiling or a default. No `steps`: no step limit. */
export const LimitTriple = z.object({
  time: Duration.min(1_000).max(LIMIT_TIME_MAX),
  cost: Usd.positive(),
  steps: z.number().int().min(1).optional(),
  /** Tokens and model calls (a subagent's ceilings only): none unless set. */
  tokens: z.number().int().min(1).optional(),
  calls: z.number().int().min(1).optional(),
});
export type LimitTriple = z.infer<typeof LimitTriple>;

/** The admin's limit settings: what a turn and a subagent may be raised to, and what a subagent gets when its caller says nothing. */
export const LimitSettings = z.object({
  /** The most a person may raise their chat's turn time, steps and spend to (an admin may go past it). */
  turn: z.object({ ceilings: LimitTriple }),
  subagent: z.object({
    /** What a subagent gets when its caller leaves a limit out: time and spend, and no step limit unless set. */
    defaults: LimitTriple,
    /** The most a caller may give one; a limit asked over it is lowered to it, and the caller is told. */
    ceilings: LimitTriple,
  }),
});
export type LimitSettings = z.infer<typeof LimitSettings>;

/** The settings when an admin has set none: hours and tens of dollars for subagents, no step limit by default. */
export const LIMITS_DEFAULT: LimitSettings = {
  turn: { ceilings: { time: 2 * 3_600_000, cost: 10, steps: 1_000 } },
  subagent: {
    defaults: { time: 30 * 60_000, cost: 2 },
    ceilings: { time: 4 * 3_600_000, cost: 25, steps: 5_000 },
  },
};

/**
 * The sentence `hub/subagent`'s instructions state its defaults and ceilings in. The SDK writes it with
 * `LIMITS_DEFAULT`; the hub writes it again with the admin's settings wherever the instructions go to a model
 * (`liveSubagentInstructions`), so the model reads the ceilings in force.
 */
export function subagentLimitsSentence(settings: LimitSettings): string {
  const { defaults, ceilings } = settings.subagent;
  const money = (usd: number): string => `$${usd.toFixed(2)}`;
  const steps = (value: number | undefined, none: string): string => (value === undefined ? none : `${value.toLocaleString('en-US')} steps`);
  return `By default it gets ${durationWords(defaults.time)}, ${money(defaults.cost)} and ${defaults.steps === undefined ? 'no step limit' : steps(defaults.steps, '')}. The hub's ceilings now (an admin may change them) are ${durationWords(ceilings.time)}, ${money(ceilings.cost)} and ${steps(ceilings.steps, 'no step ceiling')}${ceilings.tokens === undefined ? '' : `, ${ceilings.tokens.toLocaleString('en-US')} tokens`}${ceilings.calls === undefined ? '' : `, ${ceilings.calls.toLocaleString('en-US')} model calls`}.`;
}

/** `hub/subagent`'s instructions with the sentence about its limits written with the settings in force. */
export function liveSubagentInstructions(instructions: string, settings: LimitSettings): string {
  return instructions.replace(subagentLimitsSentence(LIMITS_DEFAULT), subagentLimitsSentence(settings));
}

/** The stored limit settings with who set them. */
export const LimitSettingsView = z.object({ value: LimitSettings, setBy: z.string().optional(), updatedAt: z.number().optional() });
export type LimitSettingsView = z.infer<typeof LimitSettingsView>;

/** One limit a caller asked for that was over its ceiling, and what it got. */
export const LoweredLimit = z.object({
  limit: z.enum(['time', 'cost', 'steps', 'tokens', 'calls']),
  asked: z.number(),
  ceiling: z.number(),
});
export type LoweredLimit = z.infer<typeof LoweredLimit>;

/**
 * A requested value held to its ceiling, with a note when it was lowered. An absent ceiling holds nothing back; an
 * absent request takes the default.
 */
export function withinCeiling(asked: number | undefined, fallback: number | undefined, ceiling: number | undefined): { value: number | undefined; lowered?: number } {
  const wanted = asked ?? fallback;
  if (wanted === undefined || ceiling === undefined || wanted <= ceiling) return { value: wanted };
  return asked === undefined ? { value: ceiling } : { value: ceiling, lowered: asked };
}

// ─── A limit that was hit ────────────────────────────────────────────────────

/**
 * Every measure that has a limit. A new limit gets a kind here and an entry in `LIMIT_INFO` (its words, unit, place
 * and actions); `limits.test.ts` fails one without an action.
 */
export const LIMIT_KINDS = [
  'turn-time', 'turn-steps', 'turn-cost', 'turn-tokens', 'turn-calls',
  'budget',
  'subagent-time', 'subagent-steps', 'subagent-cost', 'subagent-tokens', 'subagent-calls', 'subagent-depth',
  'fn-timeout', 'bash-timeout', 'glob-limit',
  'context-window', 'output-tokens',
  'rate-limit', 'provider-spend',
  'tool-failures', 'llm-fn-spend',
] as const;
export const LimitKind = z.enum(LIMIT_KINDS);
export type LimitKind = z.infer<typeof LimitKind>;

/** What a limit counts in. */
export const LimitUnit = z.enum(['ms', 'usd', 'steps', 'tokens', 'calls', 'results', 'levels', 'failures']);
export type LimitUnit = z.infer<typeof LimitUnit>;

/** What a limit applies to: this one call, this turn, this chat, this subagent, the person, or everyone on the hub. */
export const LimitScopeWord = z.enum(['call', 'turn', 'chat', 'subagent', 'person', 'hub']);
export type LimitScopeWord = z.infer<typeof LimitScopeWord>;

/** Who may change a limit: the person who hit it (within the admin's ceilings), or only an admin. */
export const LimitChanger = z.enum(['person', 'admin']);
export type LimitChanger = z.infer<typeof LimitChanger>;

/**
 * Where a limit is changed: right here (`turn`, `subagent`: the stopped turn or subagent, with Continue), the chat's
 * limits (status bar), Admin → Limits (budgets, ceilings), Admin → Models or Providers, a system's settings, a chat's
 * compaction settings, or the agent fn's own settings.
 */
export const LimitPlace = z.enum(['turn', 'subagent', 'chat', 'admin-limits', 'admin-models', 'admin-providers', 'system-config', 'compaction', 'agent']);
export type LimitPlace = z.infer<typeof LimitPlace>;

/**
 * What can be done about a limit right where it shows: carry on the turn with more (`continue`), carry on the
 * subagent with more (`resume`), run the call again (`rerun`), change the limit in a small dialog (`change`), open the
 * page it is set on (`open`), or ask an admin for more (`request`, for a person who can't change it).
 */
export const LimitAction = z.enum(['continue', 'resume', 'rerun', 'change', 'open', 'request']);
export type LimitAction = z.infer<typeof LimitAction>;

/** A limit that was hit, on the error it stopped something with (`FnError.limit`). */
export const LimitHit = z.object({
  kind: LimitKind,
  /** The limit's value when it was hit, in `unit`. */
  value: z.number(),
  unit: LimitUnit,
  /** How much had been used, when known. */
  used: z.number().optional(),
  scope: LimitScopeWord,
  /** Who may change it. */
  changeBy: LimitChanger,
  /** Where it is changed, and what it belongs to. */
  where: z.object({
    place: LimitPlace,
    session: SessionId.optional(),
    turn: TurnId.optional(),
    run: RunId.optional(),
    /** For `system-config`: the system and the setting's name (`FS_COMMAND_TIMEOUT`). */
    system: z.string().optional(),
    setting: z.string().optional(),
    /** For `admin-limits`: the budget it was. */
    budget: z.string().optional(),
  }),
  /** The most it may be raised to by the person who hit it (the admin's ceiling); absent: no ceiling applies. */
  max: z.number().optional(),
  /** It ran out while a call waited for the person's approval. */
  waiting: z.boolean().optional(),
  /** The fn that was stopped, when it was a call. */
  fn: z.string().optional(),
});
export type LimitHit = z.infer<typeof LimitHit>;

/** What every kind of limit is: its words, unit, scope, where it is changed, who changes it, and what can be done. */
export interface LimitKindInfo {
  readonly label: string;
  readonly unit: LimitUnit;
  readonly scope: LimitScopeWord;
  readonly place: LimitPlace;
  readonly changeBy: LimitChanger;
  /** What the person who may change it is offered, in order (the first is the main one). */
  readonly actions: readonly LimitAction[];
}

/** Every kind's facts. A kind without actions fails `limits.test.ts`. */
export const LIMIT_INFO: Readonly<Record<LimitKind, LimitKindInfo>> = {
  'turn-time': { label: 'turn time', unit: 'ms', scope: 'turn', place: 'turn', changeBy: 'person', actions: ['continue', 'change'] },
  'turn-steps': { label: 'steps per turn', unit: 'steps', scope: 'turn', place: 'turn', changeBy: 'person', actions: ['continue', 'change'] },
  'turn-cost': { label: 'spend per turn', unit: 'usd', scope: 'turn', place: 'turn', changeBy: 'person', actions: ['continue', 'change'] },
  'turn-tokens': { label: 'tokens per turn', unit: 'tokens', scope: 'turn', place: 'admin-limits', changeBy: 'admin', actions: ['open', 'request'] },
  'turn-calls': { label: 'model calls per turn', unit: 'calls', scope: 'turn', place: 'admin-limits', changeBy: 'admin', actions: ['open', 'request'] },
  budget: { label: 'budget', unit: 'usd', scope: 'person', place: 'admin-limits', changeBy: 'admin', actions: ['open', 'request'] },
  'subagent-time': { label: 'subagent time', unit: 'ms', scope: 'subagent', place: 'subagent', changeBy: 'person', actions: ['resume', 'change'] },
  'subagent-steps': { label: 'subagent steps', unit: 'steps', scope: 'subagent', place: 'subagent', changeBy: 'person', actions: ['resume', 'change'] },
  'subagent-cost': { label: 'subagent spend', unit: 'usd', scope: 'subagent', place: 'subagent', changeBy: 'person', actions: ['resume', 'change'] },
  'subagent-tokens': { label: 'subagent tokens', unit: 'tokens', scope: 'subagent', place: 'subagent', changeBy: 'person', actions: ['resume', 'change'] },
  'subagent-calls': { label: 'subagent model calls', unit: 'calls', scope: 'subagent', place: 'subagent', changeBy: 'person', actions: ['resume', 'change'] },
  'subagent-depth': { label: 'subagent nesting', unit: 'levels', scope: 'hub', place: 'admin-limits', changeBy: 'admin', actions: ['open', 'request'] },
  'fn-timeout': { label: 'fn time limit', unit: 'ms', scope: 'call', place: 'agent', changeBy: 'admin', actions: ['rerun', 'open'] },
  'bash-timeout': { label: 'command time limit', unit: 'ms', scope: 'call', place: 'system-config', changeBy: 'admin', actions: ['rerun', 'open'] },
  'glob-limit': { label: 'search results limit', unit: 'results', scope: 'call', place: 'system-config', changeBy: 'admin', actions: ['open', 'request'] },
  'context-window': { label: 'context window', unit: 'tokens', scope: 'chat', place: 'compaction', changeBy: 'person', actions: ['open', 'continue'] },
  'output-tokens': { label: 'answer length', unit: 'tokens', scope: 'call', place: 'admin-models', changeBy: 'admin', actions: ['continue', 'open'] },
  'rate-limit': { label: 'model rate limit', unit: 'calls', scope: 'hub', place: 'admin-models', changeBy: 'admin', actions: ['continue', 'open'] },
  'provider-spend': { label: 'provider spend cap', unit: 'usd', scope: 'hub', place: 'admin-providers', changeBy: 'admin', actions: ['open', 'request'] },
  'tool-failures': { label: 'failed calls in a row', unit: 'failures', scope: 'turn', place: 'turn', changeBy: 'person', actions: ['continue'] },
  'llm-fn-spend': { label: 'fn spend limit', unit: 'usd', scope: 'call', place: 'agent', changeBy: 'admin', actions: ['rerun', 'open'] },
};

/** A kind's facts. */
export function limitInfo(kind: LimitKind): LimitKindInfo {
  return LIMIT_INFO[kind];
}

/** A limit's value in words: "10 min", "$0.50", "24 steps", "50,000 tokens". */
export function limitValueText(value: number, unit: LimitUnit): string {
  switch (unit) {
    case 'ms': return durationWords(value);
    case 'usd': return value >= 1 ? `$${value.toFixed(2)}` : `$${value.toFixed(value >= 0.01 ? 2 : 4)}`;
    case 'steps': return `${plain(value)} step${value === 1 ? '' : 's'}`;
    case 'tokens': return `${plain(value)} tokens`;
    case 'calls': return `${plain(value)} call${value === 1 ? '' : 's'}`;
    case 'results': return `${plain(value)} results`;
    case 'levels': return `${plain(value)} level${value === 1 ? '' : 's'}`;
    case 'failures': return `${plain(value)} in a row`;
  }
}

/** A duration in round words: "45 s", "10 min", "1 h 30 min". */
export function durationWords(ms: number): string {
  if (ms < 1_000) return `${String(Math.round(ms))} ms`;
  if (ms < 60_000) return `${String(Math.round(ms / 1_000))} s`;
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${String(minutes)} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${String(hours)} h` : `${String(hours)} h ${String(rest)} min`;
}

function plain(value: number): string {
  return value.toLocaleString('en-US');
}

/** The limit in words, as a stop notice names it: "turn time (10 min)". */
export function limitWords(hit: Pick<LimitHit, 'kind' | 'value' | 'unit'>): string {
  // a limit whose value isn't known where it was hit (a provider's) is named alone
  return hit.value > 0 ? `${LIMIT_INFO[hit.kind].label} (${limitValueText(hit.value, hit.unit)})` : LIMIT_INFO[hit.kind].label;
}

/** A limit hit with its kind's own unit, scope, place and changer filled in; `extra` adds or overrides the rest. */
export function limitHit(kind: LimitKind, value: number, extra: Partial<Omit<LimitHit, 'kind' | 'value'>> = {}): LimitHit {
  const info = LIMIT_INFO[kind];
  return { kind, value, unit: info.unit, scope: info.scope, changeBy: info.changeBy, ...extra, where: { place: info.place, ...extra.where } };
}

/** The actions a person is offered for a limit: all its kind's when they may change it, else the ones that only look or ask. */
export function limitActions(hit: Pick<LimitHit, 'kind' | 'changeBy'>, mayChange: boolean): readonly LimitAction[] {
  const all = LIMIT_INFO[hit.kind].actions;
  if (mayChange) return all.filter((action) => action !== 'request');
  // someone who can't change it sees which limit it was and can ask for more
  return ['request'];
}

/** What raising a limit live or carrying on with more asks for: one more value, just this once or from now on. */
export const LimitChange = z.object({
  kind: LimitKind,
  value: z.number().positive(),
  /** `once`: this turn or subagent only. `always`: this chat's limit from now on (turn limits only). */
  for: z.enum(['once', 'always']),
});
export type LimitChange = z.infer<typeof LimitChange>;

// ─── Changing a limit ────────────────────────────────────────────────────────

/** A chat's own turn limits (its owner's choice "from now on"), each within the admin's ceilings. */
export const TurnLimitOverrides = z.object({
  time: Duration.min(1_000).optional(),
  cost: Usd.positive().optional(),
  steps: z.number().int().min(1).optional(),
});
export type TurnLimitOverrides = z.infer<typeof TurnLimitOverrides>;

/**
 * Raise (or set) a limit: of a turn or subagent that is running (it goes on with the new limit), or that stopped at it
 * (with `carryOn`, it carries on at once: the turn continues, the subagent resumes). `for: 'always'` also keeps a turn
 * limit as the chat's own from now on. `turn` names the turn (a chat's last turn when left out); `run` a subagent's
 * agent run or its `hub/subagent` call.
 */
export const ChangeLimitBody = z.object({
  kind: LimitKind,
  value: z.number().positive().max(Number.MAX_SAFE_INTEGER),
  for: z.enum(['once', 'always']),
  session: SessionId.optional(),
  turn: TurnId.optional(),
  run: RunId.optional(),
  carryOn: z.boolean().optional(),
});
export type ChangeLimitBody = z.infer<typeof ChangeLimitBody>;

/** What changing a limit did: the value it has now (lowered to the ceiling when asked over it), and whether it carried on. */
export const ChangeLimitResult = z.object({
  kind: LimitKind,
  value: z.number(),
  /** What was asked, when it was over the ceiling and the value was lowered to it. */
  asked: z.number().optional(),
  max: z.number().optional(),
  carriedOn: z.enum(['continued', 'resumed']).optional(),
  /** In words, for a toast. */
  message: z.string(),
});
export type ChangeLimitResult = z.infer<typeof ChangeLimitResult>;

/** Ask the admins for more room on a limit the person may not change. */
export const RequestLimitBody = z.object({ limit: LimitHit, note: z.string().trim().max(500).optional() });
export type RequestLimitBody = z.infer<typeof RequestLimitBody>;
