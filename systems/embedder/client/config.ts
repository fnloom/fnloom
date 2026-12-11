/**
 * The embedder's config page's logic (`EmbedderConfig.vue`): where the service is (the machine's default, or an
 * address), the problems to fix before saving, and what its check found, in words.
 */
import type { ConfigOf } from '@fnloom/sdk';
import type { CheckOutcome, ConfigOption, ConfigProblems } from '@fnloom/sdk/client-ui/state';
import type { EmbedderContract, ServiceCheckValue } from '../shared/index.ts';

/** The embedder's config. */
export type EmbedderConfigValue = ConfigOf<EmbedderContract['defs']>;

/** The config a first run starts from: the machine's default address. */
export const EMPTY_CONFIG: EmbedderConfigValue = {};

/** The address the service usually has, on the machine the embedder runs on. */
export const USUAL_URL = 'http://127.0.0.1:8760';

/** Where the service is: the embedder's own default, or an address typed here. */
export type ServiceWhere = 'default' | 'address';

/** Which of the two a config says. */
export function whereOf(config: EmbedderConfigValue): ServiceWhere {
  return config.url === undefined ? 'default' : 'address';
}

/** The two places, in words. */
export const WHERE_OPTIONS: readonly ConfigOption[] = [
  { value: 'default', label: 'Its usual place', about: `The address set on the machine the embedder runs on (FNLOOM_EMBEDDER_URL), usually ${USUAL_URL}: the service on that same machine.` },
  { value: 'address', label: 'An address I type', about: 'The service runs somewhere else, such as a machine with a graphics card on your network.' },
];

/** The problems to fix before saving, by field path: an address that isn't one. */
export function embedderProblems(config: EmbedderConfigValue): ConfigProblems {
  if (config.url === undefined) { return {}; }
  const url = config.url.trim();
  if (url === '') { return { url: ['Type the service’s address, or choose its usual place.'] }; }
  if (!/^https?:\/\//u.test(url)) { return { url: ['An address starts with http:// or https:// (http://192.168.1.20:8760).'] }; }
  if (!/^https?:\/\/[^\s/]+/u.test(url)) { return { url: ['Put the machine’s name or address after http://.'] }; }
  return {};
}

/** Where the model runs, in words. */
export function deviceWords(device: string | undefined): string {
  switch (device?.toLowerCase()) {
    case undefined: return '';
    case 'cuda': return 'on a graphics card (CUDA)';
    case 'mps': return 'on Apple silicon (MPS)';
    case 'cpu': return 'on the processor (CPU): slower, fine for a small library';
    default: return `on ${device}`;
  }
}

/** What a check found, for the page's Check row. */
export function serviceOutcome(found: ServiceCheckValue): CheckOutcome {
  const where = deviceWords(found.device);
  const facts = [
    found.dim === undefined ? '' : `${String(found.dim)} numbers per text`,
    found.maxBatch === undefined ? '' : `up to ${String(found.maxBatch)} texts at once`,
    `at ${found.url}`,
  ].filter((part) => part !== '').join(' · ');
  switch (found.state) {
    case 'ready': return { ok: true, title: `Ready: ${found.model ?? 'EmbeddingGemma'} ${where}`.trim(), detail: facts, status: 'connected' };
    case 'loading': return { ok: true, title: `Starting up: ${found.model ?? 'the model'} is still loading`, detail: found.problem ?? facts, status: 'checking' };
    case 'wrong': return { ok: false, title: 'That isn’t the EmbeddingGemma service', detail: found.problem ?? facts, status: 'error' };
    case 'unreachable': return { ok: false, title: `Nothing answered at ${found.url}`, detail: found.problem, status: 'error' };
  }
}
