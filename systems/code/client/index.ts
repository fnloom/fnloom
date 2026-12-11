/**
 * The code system's client: its config page (`CodeConfig`), typed by its contract. The hub's config pages load this
 * build and draw the page with the app's own parts.
 */
// typescript-eslint can't see the types of .vue modules from .ts files; vue-tsc checks this file
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { client } from '@fnloom/sdk';
import { code } from '../shared/index.ts';
import CodeConfig from './CodeConfig.vue';

export default client(code, {
  configs: { CodeConfig },
});

/** Its config page, also by name (the hub's config pages load it from the build by the name the contract gives). */
export { CodeConfig };
