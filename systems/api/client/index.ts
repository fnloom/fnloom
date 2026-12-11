/**
 * The api system's client: its admin page, typed by its contract. The app loads this build from the hub and draws the
 * API services page at `/admin/s/api/services` (one service at `/admin/s/api/services/<service>/<tab>`) inside the
 * admin area while the system is installed and live, and its config page (`ApiConfig`), with the app's own components (`host.components`) and the shared
 * remote-service parts of `@fnloom/sdk/client-ui`.
 */
// typescript-eslint can't see the types of .vue modules from .ts files; vue-tsc checks this file
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { client } from '@fnloom/sdk';
import { api } from '../shared/index.ts';
import ApiConfig from './ApiConfig.vue';
import ServicesPage from './ServicesPage.vue';

export default client(api, {
  pages: { ServicesPage },
  configs: { ApiConfig },
});

/** Its config page, also by name (the hub's config pages load it from the build by the name the contract gives). */
export { ApiConfig };
