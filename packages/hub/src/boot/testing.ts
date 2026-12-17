/**
 * Starting a real hub in a test from another package (a system's end-to-end test: `@fnloom/hub/boot/testing`): the
 * hub's own start, its modules, test settings, a push sender that records and a log kept in memory.
 */
export { startHub } from './start.ts';
export { hubModules } from './modules.ts';
export type { RunningHub } from './index.ts';
export { recordingPush, testSettings } from '../api/testing/rig.ts';
export { memoryLog } from '../testing.ts';
