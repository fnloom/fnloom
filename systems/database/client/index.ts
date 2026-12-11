/**
 * The database system's client: its config page (`DatabaseConfig`), typed by its contract. The hub's config pages load
 * this build and draw the page with the app's own parts, in place of the form made from the config's type.
 */
// typescript-eslint can't see the types of .vue modules from .ts files; vue-tsc checks this file
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { client } from '@fnloom/sdk';
import { database } from '../shared/index.ts';
import DatabaseConfig from './DatabaseConfig.vue';

export default client(database, {
  configs: { DatabaseConfig },
});

/** Its config page, also by name (the hub's config pages load it from the build by the name the contract gives). */
export { DatabaseConfig };
