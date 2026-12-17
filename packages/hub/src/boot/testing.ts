/**
 * Starting a real hub in a test from another package (a system's end-to-end test: `@fnloom/hub/boot/testing`): the
 * hub's own start, its modules, test settings, a push sender that records, a log kept in memory, and a model provider
 * that streams scripted replies (`ScriptedProvider`, with `says` and `calls`).
 */
export { startHub } from './start.ts';
export { hubModules } from './modules.ts';
export type { RunningHub } from './index.ts';
export { recordingPush, testSettings } from '../api/testing/rig.ts';
export { memoryLog } from '../testing.ts';
export { calls, SCRIPTED_AS, ScriptedProvider, says, TEST_MODEL } from '../execution/testing.ts';
export { startPersonRun } from '../api/web/runs.ts';
