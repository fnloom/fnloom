/**
 * The input config page's logic (`InputConfig.vue`): the config it starts from and the problems people must fix
 * before saving, in words.
 */
import type { ConfigOf } from '@fnloom/sdk';
import type { ConfigProblems } from '@fnloom/sdk/client-ui/state';
import { MOST_FIELDS, type InputContract } from '../shared/index.ts';

/** The input system's config. */
export type InputConfigValue = ConfigOf<InputContract['defs']>;

/** The config a first run starts from: the machine's limits. */
export const EMPTY_CONFIG: InputConfigValue = {};

/** How many questions a form may have when the config says nothing (the machine's INPUT_MAX_FIELDS default). */
export const USUAL_FIELDS = 20;

/** The problems to fix before saving, by field path: a whole number of questions from 1 to the most. */
export function inputProblems(config: InputConfigValue): ConfigProblems {
  const most = config.maxFields;
  if (most === undefined) { return {}; }
  if (!Number.isInteger(most) || most < 1) { return { maxFields: ['A form needs room for at least one question.'] }; }
  if (most > MOST_FIELDS) { return { maxFields: [`At most ${String(MOST_FIELDS)} questions: a longer form is too much to fill in.`] }; }
  return {};
}
