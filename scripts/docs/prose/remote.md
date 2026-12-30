A system that calls a remote service it was set up for (an MCP server) is a fleet: one instance per service, added from
the browser with its config (`instances: "many"` in `system.json`). A system that authors code calling many services
(the `api` system) runs one instance and keeps its services as records instead: see **Connections per key** below. Its sign-in is the SDK's `RemoteAuth` in that config:
`none`, `bearer` (a token), `headers` (named header values) or `oauth`, each `per: 'shared'` (the instance's own config
secrets, the same for everyone) or `per: 'person'` (each person connects their own). List the secret paths in
`configSecrets` (`REMOTE_AUTH_SECRETS` under `auth`), so the hub seals them and never shows them again.

**Connections per instance.** Declare `connect` with `scope: 'instance'`: then every fn that runs on the instance acts
as the person, and each instance tells the hub how people connect to it with `ctx.instanceConnect(...)`
(`InstanceConnects`, on the system context and on the running system). Say it in `started` and `configured`; the SDK
keeps the latest and says it again on every reconnect. `instanceConnectOf(label, auth)` works it out from the auth:
OAuth (an admin's sign-in shared with everyone when `per: 'shared'`), a form for a per-person token or headers
(`connectForm`), or nothing to connect. With nothing to connect, calls need no connection; otherwise a person without one
finds the instance's fns unavailable until they connect on the Connections page.

**Connections per key.** Declare `connect` with `scope: 'key'` and `keys: { type: '<system>/<Type>' }`, a stored type of
yours whose records each carry `name` (the key), `label` and `auth` (`ConnectKeyRecord`; use `RecordAuth`, the
`TypedAuth` with no secret in it, since a record never holds one). The hub reads the records from its database and
shows a card per key on the Connections page, worked out with `keyConnectOf(label, auth)`: a per-person token or headers
is each person's own form, and a shared one is one admin's form, shared with everyone. A fn acts through its key:
`connectKey: { arg: 'service' }` on a fn that names the key in an arg, or `connectKey` in a kind's description (an api
fn's service); `{ arg: 'service', fn: 'fn' }` also lets a call leave `service` out and name one of your fns in `fn`,
whose own key the hub then sets as `service` (`make_api` changing an api fn): the run gets the person's (or the shared) connection to that key, or none, and then your system says
the key needs one (fail with `code: 'not-connected'`). `connectFinish` gets the `key`; read the shared form with `credentialsFromForm(auth, form, 'any')`.

**Credentials.** A form connection's `connectFinish` reads the filled form with `credentialsFromForm(auth, form)` into
`RemoteCredentials` (or a problem to show), which the hub keeps as the person's connection; `accountLabel` names
it without the secret. In a run, `ctx.connection.credentials` carries it back: `readCredentials` reads it and `credentialHeaders`
turns it into the headers to send; `sharedHeaders(auth)` gives the instance's own. OAuth tokens a run refreshes go back
with `ctx.updateConnection`. Never log a secret: `maskHeaders(headers, secretHeaderNames(auth))` is what a trace or a
log may show.

```ts
const auth = ctx.config.auth;
const credentials = ctx.connection === undefined ? undefined : readCredentials(ctx.connection.credentials);
if (usesConnections(auth) && credentials === undefined) { return ctx.fail('caller', 'Connect to this service first.'); }
const headers = credentials === undefined ? sharedHeaders(auth) : credentialHeaders(credentials);
```

The MCP client itself is `@ayepi/mcp` (`McpClient` over Streamable HTTP, HTTP + SSE or stdio with `spawnStdioClient`
from `@ayepi/mcp/node`, its OAuth client functions, and its server-request handlers for elicitation and roots); read
its `ayepi-mcp.md` before using it.
