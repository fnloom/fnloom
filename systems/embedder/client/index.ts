/**
 * The embedder system's client: only its config page (`EmbedderConfig`), typed by the contract. The hub's config
 * pages load it from this build by the name the contract gives.
 */
import { client } from '@fnloom/sdk';
import { embedderSystem } from '../shared/index.ts';
import EmbedderConfig from './EmbedderConfig.vue';

export default client(embedderSystem, {
  configs: { EmbedderConfig },
});

/** Its config page, also by name. */
export { EmbedderConfig };
