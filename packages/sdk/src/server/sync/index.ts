/**
 * The sync engine (`@fnloom/sdk/server/sync`): a system's copy of a service's items as the person's own hub records,
 * with a delta cursor per account and scope in the system's store. The fns' shape is `@fnloom/sdk/sync`.
 */
export { SyncEngine, SyncExpired, SyncRefused, backgroundName, bytesWords, configMaxBytes, type SaveSyncFn, type SyncClock, type SyncEngineOptions, type SyncItem, type SyncItemChange, type SyncItemCtx, type SyncKindCtx, type SyncOnArgs, type SyncPage, type SyncRead, type SyncRun, type SyncScopeRef, type SyncSource } from './engine.ts';
export { keyOf, syncMigrations, SyncRows, type ItemRow, type ScopeRow, type SyncChore, type SyncDb, type SyncSettings } from './store.ts';
export { syncFnImpls, syncKindImpl, syncLifecycle, type SyncFailure, type SyncFnsOptions } from './fns.ts';
