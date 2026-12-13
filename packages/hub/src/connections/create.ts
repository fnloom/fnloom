/** Builds the connections module, and serves `connectionUpdate` on the system link. */
import { PeopleRules } from '../access/people.ts';
import { spec } from '@ayepi/core';
import { plugin } from '@ayepi/plugin';
import { hubLinkSpec } from '@fnloom/core';
import type { ModuleFactory } from '../boot/index.ts';
import { StoreConnectionService } from './service.ts';
import { ProviderSignIns, providerSettings } from './providers.ts';
import { OwnApps } from './own-apps.ts';

/** The slice of `hubLinkSpec` this module answers. */
export const CONNECTIONS_LINK_SPEC = spec({ endpoints: { connectionUpdate: hubLinkSpec.endpoints.connectionUpdate, connectionProblem: hubLinkSpec.endpoints.connectionProblem } });

/** The connections module's factory. */
export const connectionsModule: ModuleFactory<'connections'> = ({ hub }) => {
  // the admins' own OAuth apps (Settings › Sign-in apps): a provider with one never goes through fnloom Connect
  const ownApps = new OwnApps({ store: hub.store, secrets: hub.api.secrets, clock: () => hub.clock() });
  const service = new StoreConnectionService({
    store: hub.store, bus: hub.bus, log: hub.log, clock: () => hub.clock(), settings: hub.settings.connectionsEnv, hubUrl: hub.settings.hubEnv.FNLOOM_URL,
    httpsLinks: () => (hub.api.https.enabled() ? hub.api.https.view().links : []),
    catalog: { manifest: (system) => hub.catalog.manifest(system), check: (system, type, value) => hub.catalog.check(system, type, value), fn: (name) => hub.catalog.fn(name) },
    link: { connection: (system, instance) => hub.link.connections.connection(system, instance) },
    secrets: hub.api.secrets, people: new PeopleRules({ store: hub.store, capabilities: hub.capabilities }),
    signIns: new ProviderSignIns(providerSettings(hub.settings.connectionsEnv), { timeout: hub.settings.connectionsEnv.FNLOOM_CONNECT_TIMEOUT, ownApps: () => ownApps.clients() }),
    ownApps,
    // fnloom.com's code page shows it, so the person can tell it is their hub asking
    hubName: async () => (await hub.api.identity.identity()).name,
  });
  return {
    services: service,
    // provider sign-ins stored before their way (fnloom.com or the hub's own app) and scopes were kept in plain get
    // them; then sources that signed in on their own use the person's connect-page account for the same email, when
    // it covers them (one sign-in; their scopes are read from those plain fields)
    hooks: {
      work: {
        up: async () => {
          await service.fillSignInWays().catch((error: unknown) => { hub.log.warn('connection.ways-fill-failed', { error: error instanceof Error ? error.message : String(error) }); });
          await service.linkSourceSignIns().catch((error: unknown) => { hub.log.warn('connection.source-link-failed', { error: error instanceof Error ? error.message : String(error) }); });
        },
      },
    },
    linkPlugins: [plugin({ name: 'connections', spec: CONNECTIONS_LINK_SPEC }).handlers(() => ({
      connectionUpdate: async ({ data, link }): Promise<void> => { await service.refreshed(link.system, data, link.instance); },
      // a connection that failed even after a refresh: it needs connecting again (`hub/connection.needs_reconnect`)
      connectionProblem: async ({ data, link }): Promise<void> => { await service.problem(link.system, data, link.instance); },
    }))],
  };
};
