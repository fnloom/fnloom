/**
 * The artifacts system's config page's logic (`ArtifactsConfig.vue`): the config a first run starts from, the
 * machine's settings when it can't be asked, a field set or left to the machine, the renderers check in words, and the
 * problems people must fix before saving (by field path).
 */
import type { CheckOutcome, ConfigOption, ConfigProblems } from '@fnloom/sdk/client-ui/state';
import type { ConfigViewOf } from '@fnloom/sdk';
import type { ArtifactDefaultsValue, artifacts, EvalModelChoicesValue, RenderersCheckValue } from '../shared/index.ts';

/** The artifacts system's config, as the page edits it. */
export type ArtifactsConfigDraft = NonNullable<ConfigViewOf<typeof artifacts>['config']>;

/** The machine's settings: what each empty field keeps. */
export type MachineSettings = ArtifactDefaultsValue;

/** The config a first run starts from: the machine's settings. */
export const EMPTY_CONFIG: ArtifactsConfigDraft = {};

/** The usual settings, shown when the machine can't be asked. */
export const USUAL_SETTINGS: MachineSettings = { useBrowser: true, browserTimeout: 20_000, renderWidth: 1024, readLines: 400, maxSource: 1_000_000, checkProblems: 6, askOver: 0.25 };

/** The ranges each number may be in (the config type's). */
export const RANGES = {
  browserTimeout: [1_000, 60_000], renderWidth: [400, 1_600], readLines: [10, 2_000], maxSource: [1_000, 5_000_000], checkProblems: [1, 50], askOver: [0, 1_000],
} as const satisfies Partial<Record<keyof MachineSettings, readonly [number, number]>>;

/** The fields with a range, each once (`artifactsProblems` checks them in this order). */
const RANGED = ['browserTimeout', 'renderWidth', 'readLines', 'maxSource', 'checkProblems', 'askOver'] as const satisfies readonly (keyof typeof RANGES)[];

/** One field set, or dropped when left to the machine. */
export function withField<K extends keyof ArtifactsConfigDraft>(config: ArtifactsConfigDraft, key: K, value: ArtifactsConfigDraft[K]): ArtifactsConfigDraft {
  const { [key]: _old, ...rest } = config;
  return value === undefined ? rest : { ...rest, [key]: value };
}

type EvalModels = NonNullable<ArtifactsConfigDraft['evalModels']>;
type EvalRole = keyof EvalModels;

/** The bulk work's three model roles, as the page asks for them. */
export const EVAL_ROLES: readonly { readonly key: EvalRole; readonly label: string; readonly help: string }[] = [
  { key: 'decisions', label: 'Artifacts: decisions', help: 'Picks from given answers, many at once. A decision model is the fastest and cheapest.' },
  { key: 'text', label: 'Artifacts: text', help: 'Writes answers and rewrites, and settles what the decision model is unsure of.' },
  { key: 'vision', label: 'Artifacts: vision', help: 'Looks at pictures of pages and slides.' },
];

/** A role's choices: the usual one by name, the models there are, and the saved one also when it isn't there now. */
export function evalModelOptions(role: EvalRole, choices: EvalModelChoicesValue | undefined, saved: string | undefined): ConfigOption[] {
  const { models, usual } = choices?.[role] ?? { models: [], usual: undefined };
  const missing = saved !== undefined && !models.some((model) => model.id === saved);
  return [
    { value: '', label: usual === undefined ? 'The usual one' : `The usual one: ${usual}` },
    ...models.map((model) => ({ value: model.id, label: model.name })),
    ...(missing ? [{ value: saved, label: choices === undefined ? saved : `${saved} (not available now)` }] : []),
  ];
}

/** One role set, or left to the usual model (`''`); no roles set is no setting. */
export function withEvalModel(models: EvalModels | undefined, role: EvalRole, id: string): EvalModels | undefined {
  const { [role]: _old, ...rest } = models ?? {};
  const next: EvalModels = id === '' ? rest : { ...rest, [role]: id };
  return Object.keys(next).length === 0 ? undefined : next;
}

/** The renderers check, as the check row says it. */
export function renderersOutcome(found: RenderersCheckValue): CheckOutcome {
  const parts = [['Diagrams', found.diagrams], ['PDF', found.pdf], ['Pictures', found.pictures]] as const;
  const failed = parts.filter(([, one]) => !one.ok);
  const line = parts.map(([name, one]) => (one.ok ? `${name} ${String(one.ms ?? 0)} ms` : `${name}: ${one.problem ?? 'failed'}`)).join(' · ');
  if (failed.length === 0) { return { ok: true, title: found.fonts === undefined ? 'Every renderer works here' : 'Every renderer works here, but fonts are missing', detail: found.fonts === undefined ? line : `${found.fonts} · ${line}` }; }
  const names = failed.map(([name]) => name.toLowerCase());
  return { ok: false, title: `${names.length === 1 ? 'One renderer' : `${String(names.length)} renderers`} failed: ${names.join(', ')}`, detail: line };
}

/** The problems to fix before saving, by field path: each number within its range. */
export function artifactsProblems(config: ArtifactsConfigDraft): ConfigProblems {
  const out: Record<string, string[]> = {};
  const words: Record<keyof typeof RANGES, (low: number, high: number) => string> = {
    browserTimeout: () => 'From 1 to 60 seconds.',
    renderWidth: (low, high) => `From ${String(low)} to ${String(high)} pixels.`,
    readLines: (low, high) => `From ${String(low)} to ${String(high)} lines.`,
    maxSource: () => 'From a thousand to five million characters.',
    checkProblems: (low, high) => `From ${String(low)} to ${String(high)}.`,
    askOver: (low, high) => `From ${String(low)} to ${String(high)} dollars.`,
  };
  for (const key of RANGED) {
    const [low, high] = RANGES[key];
    const value = config[key];
    if (value !== undefined && (value < low || value > high)) { out[key] = [words[key](low, high)]; }
  }
  return out;
}
