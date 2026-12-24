/**
 * `@fnloom/sdk/server/file-process`: read files from outside in processes of their own, so one that breaks its reader
 * never takes the system with it. The entry does the job itself when it was started for one:
 *
 * ```ts
 * const settings = fileRole();
 * if (settings !== undefined) serveFileJob(settings, readJob);
 * else serveSystem(new FileProcess({ entry: new URL(import.meta.url) }));
 * ```
 */
export { serveFileJob } from './child.ts';
export type { FrameLimits } from './frame.ts';
export { FileJobError, FileProcess, FileProcessError, type FileFailure, type FileJobs, type FileProcessOptions } from './process.ts';
export { FILE_ROLE, fileRole, type ChildSettings } from './role.ts';
