/**
 * The mcp system's client: its admin page, typed by its contract. The app loads this build from the hub and draws the
 * MCP servers page at `/admin/s/mcp/servers` (one server at `/admin/s/mcp/servers/<instance>/<tab>`) inside the admin
 * area while the system is installed and live, with the app's own components (`host.components`) and the shared
 * remote-service parts of `@fnloom/sdk/client-ui`; and one server's config page (`McpConfig`), drawn with the config kit.
 */
// typescript-eslint can't see the types of .vue modules from .ts files; vue-tsc checks this file
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { client } from '@fnloom/sdk';
import { mcp } from '../shared/index.ts';
import McpConfig from './McpConfig.vue';
import ServersPage from './ServersPage.vue';

export default client(mcp, {
  pages: { ServersPage },
  configs: { McpConfig },
});

/** One server's config page, also by name. */
export { McpConfig };
