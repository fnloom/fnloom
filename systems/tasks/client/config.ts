/**
 * tasks' config page's logic (`TasksConfig.vue`): the config it starts from, a limit set or left out for its default,
 * which executor targets people may use, and the problems to fix before saving (by field path, in words). Every limit
 * is optional; a blank one is left out of the config, so the default (`LIMIT_DEFAULTS`) applies and follows later
 * versions.
 */
import type { ConfigOf } from '@fnloom/sdk';
import type { ConfigProblems } from '@fnloom/sdk/client-ui/state';
import { EXECUTOR_TARGETS, LIMIT_DEFAULTS, type ExecutorTargetKind, type TasksContract } from '../shared/index.ts';

/** tasks' config. */
export type TasksConfig = ConfigOf<TasksContract['defs']>;

/** Every limit at its default. */
export const EMPTY_CONFIG: TasksConfig = {};

/** The limits set by a number (a count, or a time in milliseconds). */
export type NumberLimit = 'lease' | 'agentChangesPerRun' | 'agentChangesPerDay' | 'tasksPerCall' | 'tasksPerBoard' | 'relationsPerTask' | 'levelParallel' | 'levelWait';

/** A limit set, or left out (blank) for its default. */
export function withLimit(config: TasksConfig, key: NumberLimit, value: number | undefined): TasksConfig {
  const { [key]: _old, ...rest } = config;
  return value === undefined ? rest : { ...rest, [key]: value };
}

/** Each executor target in words. */
export const TARGET_WORDS: Readonly<Record<ExecutorTargetKind, { label: string; help: string }>> = {
  fn: { label: 'An agent fn', help: 'The task goes to an agent fn on this hub, which works on it as its owner.' },
  chat: { label: 'A chat', help: 'The task is sent into a chat, where its agent works on it with the people in it.' },
  claude: { label: 'A Claude Code session', help: 'The task goes to Claude Code on a machine linked to the hub, in a folder its owner picks.' },
  hub: { label: 'Another hub', help: 'The task goes to another hub’s MCP endpoint (fnloom Enterprise).' },
};

/** The executor targets allowed: the config's, else every one. */
export function targetsOf(config: TasksConfig): readonly ExecutorTargetKind[] {
  return config.executorTargets ?? LIMIT_DEFAULTS.executorTargets;
}

/** Allow or refuse one target; every one allowed is left out (the default, which grows with the edition). */
export function withTarget(config: TasksConfig, target: ExecutorTargetKind, on: boolean): TasksConfig {
  const now = targetsOf(config);
  const next = EXECUTOR_TARGETS.filter((t) => (t === target ? on : now.includes(t)));
  const { executorTargets: _old, ...rest } = config;
  return next.length === EXECUTOR_TARGETS.length ? rest : { ...rest, executorTargets: next };
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** The problems to fix before saving: whole numbers in range, times in range, a day's cap no lower than a run's. */
export function tasksProblems(config: TasksConfig): ConfigProblems {
  const out: Record<string, string[]> = {};
  const whole = (key: NumberLimit, max?: number) => {
    const value = config[key];
    if (value === undefined) { return; }
    if (value < 1 || !Number.isInteger(value)) { out[key] = ['A whole number, 1 or more.']; } else if (max !== undefined && value > max) { out[key] = [`At most ${max.toLocaleString('en')}.`]; }
  };
  whole('agentChangesPerRun'); whole('agentChangesPerDay'); whole('tasksPerCall', 1_000); whole('tasksPerBoard'); whole('relationsPerTask'); whole('levelParallel', 64);
  if (config.lease !== undefined && (config.lease < MINUTE || config.lease > DAY)) { out['lease'] = ['Between a minute and a day: shorter claims run out mid-task, longer ones hold up tasks nobody is working on.']; }
  if (config.levelWait !== undefined && (config.levelWait < MINUTE || config.levelWait > 7 * DAY)) { out['levelWait'] = ['Between a minute and a week.']; }
  const perRun = config.agentChangesPerRun ?? LIMIT_DEFAULTS.agentChangesPerRun;
  const perDay = config.agentChangesPerDay ?? LIMIT_DEFAULTS.agentChangesPerDay;
  if (out['agentChangesPerDay'] === undefined && out['agentChangesPerRun'] === undefined && perDay < perRun) { out['agentChangesPerDay'] = [`At least the changes one run may make (${perRun.toLocaleString('en')}).`]; }
  return out;
}
