/**
 * The per-person systems' callers (a Google Calendar a person connects): every page with the asker's connections,
 * starting a connection, changing one, and disconnecting; and the sign-ins a context source uses (starting one, pasting a
 * token, the ways to sign in, the person's sign-ins for a kind). They join the chat's callers (`chatApi`), as every page
 * reaches them through the chat store.
 */
import type { Hub } from './client.ts';

/** The cache tag of the connect pages, cleared by every change. */
export const CONNECTIONS_TAG = 'connections';

/** Make the connection callers. */
export function connectionsApi(hub: Hub) {
  return {
    connectPages: hub.caller('connectPages', { cache: { ttl: 30_000, tags: [CONNECTIONS_TAG] }, dedupe: true }),
    connect: hub.caller('connect', { invalidates: [CONNECTIONS_TAG] }),
    /** Sign in for a source kind: the provider's address to open (HTTP only, it sets the cookie the sign-in checks). */
    connectSource: hub.caller('connectSource', { invalidates: [CONNECTIONS_TAG] }),
    /** Sign in with a code through fnloom.com: the code to show and where to enter it (a phone fnloom.com can't send back here). */
    connectCode: hub.caller('connectCode', { invalidates: [CONNECTIONS_TAG] }),
    /** How a code sign-in stands (polled while its dialog is open). */
    connectCodeStatus: hub.caller('connectCodeStatus'),
    /** Stop waiting for a code sign-in. */
    cancelConnectCode: hub.caller('cancelConnectCode', { invalidates: [CONNECTIONS_TAG] }),
    /** A pasted token for a source kind (a self-hosted GitHub or GitLab with its address). */
    connectToken: hub.caller('connectToken', { invalidates: [CONNECTIONS_TAG] }),
    /** The ways a person can sign in to a provider here: through fnloom.com, this hub's own app. */
    signInWays: hub.caller('signInWays', { dedupe: true }),
    /** The person's own sign-ins a source kind can use. */
    sourceConnections: hub.caller('sourceConnections'),
    updateConnection: hub.caller('updateConnection', { invalidates: [CONNECTIONS_TAG] }),
    disconnect: hub.caller('disconnect', { invalidates: [CONNECTIONS_TAG] }),
    /** The person's sources that sign in with one of their accounts (what disconnecting it would pause). */
    connectionSources: hub.caller('connectionSources'),
  };
}

/** The connection callers. */
export type ConnectionsApi = ReturnType<typeof connectionsApi>;
