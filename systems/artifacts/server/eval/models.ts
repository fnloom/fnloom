/**
 * The models evals use: the artifacts system's own three roles, which an admin sets on its config page. A role left
 * empty uses what the hub has: decisions the Decide role's model, text the Chat role's, pictures the Describe role's.
 */
import { roleModelId, type HarnessAi } from '@fnloom/sdk/server';
import type { ArtifactsConfigValue } from '../../shared/config.ts';
import type { RoleModel } from '../import/spend.ts';

/** The eval roles, with what the config page calls them. */
export const EVAL_ROLES = { decisions: 'Artifacts: decisions', text: 'Artifacts: text', vision: 'Artifacts: vision' } as const;
export type EvalRole = keyof typeof EVAL_ROLES;

/** A model as packs are sized for it. */
export interface EvalModel extends RoleModel {
  /** The most tokens a call may hold; 0 when it isn't known. */
  readonly window: number;
  readonly maxOutput?: number;
  readonly maxQuestions?: number;
  readonly maxRequestBytes?: number;
  readonly sees: boolean;
}

/** The hub role each eval role falls back to, and what its model must be able to do. */
const USES = { decisions: { role: 'decide', can: 'decision' }, text: { role: 'chat', can: 'chat' }, vision: { role: 'describe', can: 'vision' } } as const;

type Listed = ReturnType<HarnessAi['models']['list']>[number];

/** A listed model as evals use it. */
function evalModel(found: Listed): EvalModel {
  const { input, output } = found.pricing.text ?? {};
  return {
    id: found.id, name: found.name.replace(/ \(the \w+ role\)$/, ''),
    // a decision model's answers cost nothing, so some have no output price
    ...(input === undefined ? {} : { price: { input, output: output ?? 0 } }),
    window: found.contextWindow, sees: found.capabilities.has('vision'),
    ...(found.maxOutputTokens === undefined ? {} : { maxOutput: found.maxOutputTokens }),
    ...(found.maxQuestions === undefined ? {} : { maxQuestions: found.maxQuestions }),
    ...(found.maxRequestBytes === undefined ? {} : { maxRequestBytes: found.maxRequestBytes }),
  };
}

/** The model of an eval role: the one set for it, else the hub role's; undefined when there is none. */
export function modelFor(ai: HarnessAi, role: EvalRole, set: ArtifactsConfigValue['evalModels']): EvalModel | undefined {
  const { role: fallback, can } = USES[role];
  const listed = ai.models.list();
  const named = set?.[role];
  const found = (named === undefined ? undefined : listed.find((model) => model.id === named && model.capabilities.has(can)))
    ?? listed.find((model) => model.id === roleModelId(fallback) && model.capabilities.has(can));
  return found === undefined ? undefined : evalModel(found);
}

/** The models each role may be set to, for the config page, and the one it uses while it is empty. */
export function roleChoices(ai: HarnessAi): Record<EvalRole, { models: Array<{ id: string; name: string }>; usual?: string }> {
  const listed = ai.models.list();
  const of = (role: EvalRole): { models: Array<{ id: string; name: string }>; usual?: string } => {
    const usual = modelFor(ai, role, undefined);
    return {
      models: listed.filter((model) => model.capabilities.has(USES[role].can) && !model.id.startsWith('role/') && model.id !== 'hub/auto').map(({ id, name }) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
      ...(usual === undefined ? {} : { usual: usual.name }),
    };
  };
  return { decisions: of('decisions'), text: of('text'), vision: of('vision') };
}
