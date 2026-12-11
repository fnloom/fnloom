/**
 * The config page's logic (`ConfigForm.vue`), kept out of the component so it is tested without drawing anything:
 * the config a first run starts from, a field set or left out, and the problems to fix before saving, by field path
 * (`url`, `roots.0.path`), in words a person can act on. TODO: make it the system's own, with its config.
 */
import type { ConfigOf } from '@fnloom/sdk';
import type { ConfigProblems } from '@fnloom/sdk/client-ui/state';
import type { template } from '../shared/index.ts';

/** The system's config, typed from the contract. */
export type TemplateConfig = ConfigOf<(typeof template)['defs']>;

/** What a first run starts from (the page gets `config: undefined` before anything is saved). */
export const EMPTY_CONFIG: TemplateConfig = {};

/** A field set, or left out when blank: optional fields are never saved as ''. */
export function withField(config: TemplateConfig, key: keyof TemplateConfig, text: string | undefined): TemplateConfig {
  const { [key]: _old, ...rest } = config;
  return text === undefined || text.trim() === '' ? rest : { ...rest, [key]: key === 'token' ? text : text.trim() };
}

/**
 * The problems the page says itself; the gin type's own (a missing required field, a number out of range) are added
 * by `ConfigPage` for the paths not named here.
 */
export function templateProblems(config: TemplateConfig): ConfigProblems {
  const out: Record<string, string[]> = {};
  if (config.url !== undefined && !URL.canParse(config.url)) { out['url'] = ['Give the full address, starting with https://.']; }
  if (config.token !== undefined && config.url === undefined) { out['url'] = ['Give the address the token is for.']; }
  return out;
}
