/**
 * `@fnloom/hub/extend`: what an extension's code uses from the hub, in one place (`docs/extending.md`). The extension
 * contract (`HubExtension` and every point's interface), and the hub's helpers a point's implementation needs: the
 * people rules, sign-in hand-offs and cookies, signed payloads, finding people, the person views, the hub's reads (lists
 * searched, filtered and paged in SQL), the web API's handler types, and the SDK's fn declarations for the hub fns an
 * extension adds. The public code never imports an extension;
 * an extension imports only this (and `@fnloom/core`), so what the hub promises extensions is this module's surface.
 */
export type {
  AuditListeners, ExtensionContext, ExtensionEnv, ExtensionLicense, ExtensionModuleFactory, ExtensionWeb, HubExtension, HubExtensions, LoadedExtension,
} from './extensions/index.ts';
export type { IdentityContext, IdentityProvider, IdentityProviderFactory } from './api/identity-providers.ts';
export type { Authenticator, ExternalLink, ExternalSignIn, PasswordSignIn, SignInRefused } from './api/index.ts';
export type { FileRoute } from './api/serve.ts';
export type { HubServices, ModuleBuild, ModuleContext } from './boot/index.ts';
export type { HubSettings } from './boot/env.ts';
export type { HubStore } from './store/index.ts';
// an extension's own tables (`HubExtension.tables`), read and written as `Table`s (`store.extensionTable`)
export { extensionTable, EXTENSION_TABLE_PREFIX } from './store/extension-tables.ts';
export type { ExtensionTable, ExtensionTableInfo, ExtensionTableSpec, KeyField, KeyOfFields } from './store/extension-tables.ts';
export type { JsonIndex, Order, Table, TableQuery, Totals, TotalsQuery, Where } from './store/index.ts';
export type { FullHandlers } from './api/web/access.ts';
export type { ModelCallHook, ModelCallView, ModelCallEnd, ModelCallVerdict } from './execution/model-hooks.ts';
export type { DefaultChoice, ModelDefault, ModelDefaultAsk, ModelPin } from './execution/model-defaults.ts';
export type { KeyCredential, KeyRequest, KeySignIn } from './api/key-sign-ins.ts';
export { inScopes, KEY_PREFIX } from './api/key-sign-ins.ts';
export type { McpSignIn, McpSignedIn } from './mcp/sign-ins.ts';
export { MCP_PATH } from './api/http.ts';
export type { ScheduledJob } from './jobs/index.ts';
export type { SourceKindDriver, SourceSession, SourceListingPage, SourceOpenInput } from './sources/kinds.ts';
export type { MetricsExporter } from './telemetry/index.ts';
// what an exporter reads (`HubExtension.telemetry`): the metrics' contract and samples, and the spans of turns, runs and model calls
export type { HubMetricHandles, HubSpan, LabelValues, LogTransportFactory, MetricDef, MetricFamily, MetricSample, MetricType, SpanKind, SpanValue, Telemetry } from './telemetry/index.ts';
export { HUB_METRICS, MetricsRegistry, createTelemetry, routeClass } from './telemetry/index.ts';
export type { MarketplaceSource } from './marketplace/index.ts';
export type { StoreDriver } from './store/driver.ts';
export type { FilesBackend } from './resources/storage.ts';
export type { QueueBackend } from './execution/queue-backends.ts';
export type { ExtensionHubFn, HubFnCall, HubFnImplementation } from './extensions/hub-fns.ts';
export type { BackupMethod, PolicyAnswer, PolicyWindow, UpdateApprovalDecision, UpdateApprovalRequest, UpdateEvent, UpdateEventName, UpdatePolicy, UpdatePolicyHooks } from './updates/policy.ts';
export type { TrustedKey } from './updates/keys.ts';
export type { FnDef, FnTypes, EndpointLike, EndpointExample, EndpointResult } from '@fnloom/sdk';

export { clearCookie, HANDOFF_TTL, safeNext, setCookie, SIGN_IN_REDEEM_PATH, SignInHandoffs, signInPage, type IssuedHandoff, type RouteCookie } from './api/handoff.ts';
export { randomSecret, sameText, sha256Url, SignedPayloads } from './api/signed.ts';
export { cookiesOf } from './api/connect.ts';
export { API_PREFIX } from './api/http.ts';
export { HUB_INFO } from './boot/info.ts';
export { clientAddress, proxyTrust } from './api/client-address.ts';
export { breakGlassAdmin, findUserByEmail, normalEmail, signInLimits } from './api/identities.ts';
export { GROUPS_MANAGE, hubOwner, ONE_PERSON_SIGN_IN, PEOPLE_MANAGE, PeopleRules, SHARING_PEOPLE } from './access/people.ts';
export { personViews } from './api/web/person-views.ts';
export { deviceOf } from './api/web/access.ts';
export { hubReads, type HubReads } from './api/reads.ts';
export { allRows, firstRow } from './store/rows.ts';
export { GROUP_COLUMNS, USER_COLUMNS } from './query/columns.ts';
// declaring the hub fns an extension adds (`HubExtension.hubFns`), as the hub declares its own
export { adminEndpointFn, fn, g, toolArgsOf } from '@fnloom/sdk';
export { HUB_GROUP_NAMES } from './boot/hub-groups.ts';
// writing a store driver (`HubExtension.storeDrivers`, docs/extending.md): the seam's types, and the store's helpers a
// driver shares with SQLite's so both index and search alike
export type { ColumnType, FilterCell, StoreConnection, StoreSql } from './store/driver.ts';
// a driver that serves the hub data query (`StoreConnection.dataQuery`): read only, within a deadline, as the acting person
export type { DataQueryLimits, DataQueryPort, DataQueryStatement } from './store/driver.ts';
export { JSON_PATH } from './store/schema.ts';
export type { Cell, Db, Scope, StoredDb, StoredRow } from './store/db.ts';
export type {
  AyepiPorts, HubKeyValue, HubPubSub, HubQueue, HubRateStore, IndexedItem, IndexWhere, StoreOptions, TextIndex, TextQuery, VectorIndex,
} from './store/index.ts';
export type { ColumnKind } from './store/schema.ts';
export type { StoreTuning } from './store/env.ts';
export { WITHIN_CHUNK } from './store/index.ts';
export { StoreError } from './store/errors.ts';
export { DriverStore, storeOn } from './store/driver-store.ts';
export { chunks, prefixRange, similarity, vectorTable } from './store/vectors.ts';
export { queryWords } from './store/text.ts';
export { PORT_PREFIX } from './store/ports.ts';
// row-level security in a driver's database: who the store's reads are made for, and the access rules as SQL a
// policy writes with the viewer read from the connection (`ViewerClaims`)
export { acting, actingAs, actingAsHub, type ActingPerson } from './store/acting.ts';
export { contextGroupVisible, contextVisible, fileUseVisible, ownSessionsOnly, resourceVisible, sessionVisible, typeVisible, vaultEntryVisible, type Viewer, type ViewerClaims } from './store/visibility.ts';
