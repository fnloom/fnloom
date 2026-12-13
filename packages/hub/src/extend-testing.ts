/**
 * `@fnloom/hub/extend/testing`: running a whole hub with an extension in a test, as the hub's own extension tests do
 * (`extensions/points.test.ts`, `extensions/hub-fns.test.ts`): start a hub on a free port with prepared extensions and
 * fake modules (or every real module, with a scripted model whose tool calls drive a chat turn, for hub fns), its
 * settings for tests, a recording web push, a logger that keeps its records, and the setup file a new hub writes its
 * code to. Tests only; it never ships in an extension's build.
 */
export { startHub } from './boot/start.ts';
export { loadExtensions, prepareExtensions, type PrepareOptions } from './extensions/load.ts';
export { fakeModules, recordingPush, severalPeople, TEST_KEYS, testSettings, type Fakes } from './api/testing/rig.ts';
export { memoryLog, settle } from './testing.ts';
// a store driver runs the store's tests on its database: register it, then FNLOOM_TEST_STORE_DRIVER=<name>
export { openTestStore, registerTestDriver, testDriver, testDriverBusy, TEST_DIMENSIONS, TEST_EMBEDDER } from './store/fixtures.ts';
export { SETUP_FILE } from './api/auth.ts';
export type { RunningHub } from './boot/index.ts';
export { HUB_ENV, HUB_SETTINGS } from './boot/env.ts';
export { hubModules } from './boot/modules.ts';
export { calls, says, SCRIPTED_AS, ScriptedProvider, TEST_MODEL, type ScriptedReply } from './execution/testing.ts';
// the hub data query's SQL for a query over stored types on a store, as the hub writes it: a driver's tests EXPLAIN it
export { dataQueryPlan, type PlannedType } from './data/query/testing.ts';
