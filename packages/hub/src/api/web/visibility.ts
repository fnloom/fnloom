/**
 * Build 4's visibility and per-person connection slices: `accessSlice` (whether the hub has more than one person, and
 * each target's owner and visibility) and `connectionsSlice` (each person's own connections), over the access and
 * connections modules.
 */
import { reject } from '@ayepi/core';
import { plugin } from '@ayepi/plugin';
import { accessSlice, connectionsSlice, type SourceKind, type SystemName } from '@fnloom/core';
import type { HubServices } from '../../boot/index.ts';
import { personOperations } from '../person-ops.ts';
import { CONNECT_CALLBACK_PATH } from '../../connections/service.ts';
import type { FullHandlers } from './access.ts';
import type { systemsPlugin } from './systems.ts';

/** The visibility plugin. Requires the systems plugin, which binds `hubAuth`. */
export function accessPlugin(hub: HubServices, systems: ReturnType<typeof systemsPlugin>) {
  const person = personOperations(hub);
  return plugin({ name: 'web.access', spec: accessSlice, requires: [systems] })
    .handlers((): FullHandlers<typeof accessSlice> => ({
      accessInfo: () => hub.access.info(),
      access: ({ data, user }) => hub.access.views(user.id, data.targets),
      setAccess: ({ data, user }) => person.access_set(data, user),
    }));
}

/** The per-person connections plugin: every person, their own connections only, to the systems they may see. */
export function connectionsPlugin(hub: HubServices, systems: ReturnType<typeof systemsPlugin>) {
  const person = personOperations(hub);
  return plugin({ name: 'web.connections', spec: connectionsSlice, requires: [systems] })
    .handlers((): FullHandlers<typeof connectionsSlice> => ({
      connectPages: async ({ user }) => {
        const [pages, scope] = await Promise.all([hub.connections.pages(user.id), hub.access.scope(user.id)]);
        return pages.filter((page) => scope.seesSystem(page.system));
      },
      connect: async ({ data, user, cookie, req }) => {
        if (!(await hub.access.scope(user.id)).seesSystem(data.system)) { throw reject(404, 'NOT_FOUND', `${data.system} has no per-person connections`); }
        const started = await hub.connections.connect(user.id, data.system, data.form, data.instance, data.key, { via: data.via, returnTo: data.returnTo, renew: data.renew, origin: new URL(req.url).origin });
        if (!('binding' in started)) return started;
        // ties the provider's sign-in to this browser: the callback finishes only where this cookie is
        const { binding } = started;
        cookie(binding.cookie, binding.value, { path: CONNECT_CALLBACK_PATH, maxAge: binding.maxAge, httpOnly: true, sameSite: 'Lax', secure: binding.secure });
        return { url: started.url };
      },
      connectSource: async ({ data, user, cookie, req }) => {
        const started = await hub.connections.connectSource(user.id, systemOfKind(hub, data.kind), data.kind, { via: data.via, returnTo: data.returnTo, renew: data.renew, origin: new URL(req.url).origin });
        if (!('binding' in started)) throw reject(500, 'NO_SIGN_IN', 'the sign-in gave no address to open');
        const { binding } = started;
        cookie(binding.cookie, binding.value, { path: CONNECT_CALLBACK_PATH, maxAge: binding.maxAge, httpOnly: true, sameSite: 'Lax', secure: binding.secure });
        return { url: started.url };
      },
      connectCode: async ({ data, user, req }) => {
        const origin = new URL(req.url).origin;
        if (data.kind !== undefined) {
          return hub.connections.connectCode(user.id, { system: systemOfKind(hub, data.kind), kind: data.kind }, { renew: data.renew, origin });
        }
        const system = data.system;
        if (system === undefined || !(await hub.access.scope(user.id)).seesSystem(system)) { throw reject(404, 'NOT_FOUND', `${system ?? 'that system'} has no per-person connections`); }
        return hub.connections.connectCode(user.id, { system, instance: data.instance, key: data.key }, { renew: data.renew, origin });
      },
      connectCodeStatus: ({ data, user }) => hub.connections.codeStatus(user.id, data.id),
      cancelConnectCode: async ({ data, user }) => ({ ok: await hub.connections.cancelCode(user.id, data.id) }),
      connectToken: ({ data, user }) => hub.connections.connectToken(user.id, systemOfKind(hub, data.kind), data.kind, data.token, data.baseUrl),
      signInWays: ({ data }) => hub.connections.signInWays(data.provider, data.scopes ?? [], data.fnloomScopes ?? data.scopes ?? []),
      signInApps: () => hub.connections.signInApps(),
      setSignInApp: ({ data, user }) => hub.connections.setSignInApp(data, user.id),
      clearSignInApp: ({ data, user }) => hub.connections.clearSignInApp(data.provider, user.id),
      checkSignInApp: ({ data }) => hub.connections.checkSignInApp(data),
      sourceConnections: ({ data, user }) => {
        const system = hub.resources.sources.kinds.get(data.kind)?.system;
        // one sign-in: the person's accounts with the kind's provider wherever they signed in (a connect page, a source)
        return system === undefined ? Promise.resolve([]) : hub.connections.sourceAccounts(user.id, system, data.kind);
      },
      updateConnection: ({ data, user }) => person.connection_update(data, user),
      disconnect: ({ data, user }) => person.connection_disconnect(data, user),
      connectionSources: ({ data, user }) => hub.connections.connectionSources(user.id, data.connection),
    }));
}

/** The system that offers a source kind on this hub now, or 404. */
function systemOfKind(hub: HubServices, kind: SourceKind): SystemName {
  const system = hub.resources.sources.kinds.get(kind)?.system;
  if (system === undefined) { throw reject(404, 'NOT_FOUND', `no system offers ${kind} sources on this hub`); }
  return system;
}
