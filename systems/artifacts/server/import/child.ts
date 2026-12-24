/**
 * The side of the process one file is read in (`process.ts` starts it on the system's entry): the SDK takes the job,
 * watches the process's memory and time and sends the answer; here the job is done, and a refusal keeps its reason.
 */
import { serveFileJob, type ChildSettings } from '@fnloom/sdk/server/file-process';
import { FileJob, runFileJob } from './jobs.ts';
import { ImportRefused } from './limits.ts';

/** How long the PDF reader waits for a picture still being unpacked, in ms: it means to wait `SHORT`, which a scanner's page can take longer than. */
const WAIT = 8_000;
const SHORT = 500;

/** Wait longer where the PDF reader gives up on a page's picture; this process does nothing else, so no other wait of that length is meant. */
function waitForPictures(): void {
  const plain = globalThis.setTimeout;
  const patient = (run: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => plain(run, delay === SHORT ? WAIT : delay, ...args);
  globalThis.setTimeout = Object.assign(patient, plain);
}

/** Do the one job this process was started for; `run` does it. */
export function serveImportJob(settings: ChildSettings, run: (job: FileJob) => Promise<unknown> = runFileJob): void {
  waitForPictures();
  serveFileJob(settings, async (given) => {
    try {
      return await run(FileJob.parse(given));
    } catch (error) {
      throw error instanceof ImportRefused ? Object.assign(new Error(error.message), { name: error.name, kind: error.why }) : error;
    }
  });
}
