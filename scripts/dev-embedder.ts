/**
 * The EmbeddingGemma service the embedder system wraps, for `npm run dev` and `npm run live`: the service is its own
 * program (a FastAPI app serving `GET /health`, `GET /info` and `POST /embed` on FNLOOM_EMBEDDER_URL, port 8760 by
 * default), not part of this repository. When nothing answers there and FNLOOM_DEV_EMBEDDER_START names a command that
 * starts it, the stack runs that command detached, so the service (slow to load its model) outlives restarts of the
 * stack. Without one the stack still starts, with a line saying how to get search by meaning; the hub searches by words
 * alone until an embedder answers.
 */
import { spawn } from 'node:child_process';

/** How long the check waits for the service's `/health`. */
const CHECK_TIMEOUT = 2_000;

/** What became of the service: it answered, its start command was run, there is no command, or the command failed. */
export type EmbedderStart =
  | { readonly state: 'running' }
  | { readonly state: 'started'; readonly pid: number | undefined }
  | { readonly state: 'missing' }
  | { readonly state: 'failed'; readonly error: string };

/** True when the service at `url` answers its `/health` with a 2xx (loading or ready). */
export async function embedderAnswers(url: string, fetcher: typeof fetch = fetch, timeout = CHECK_TIMEOUT): Promise<boolean> {
  try {
    const response = await fetcher(`${url.replace(/\/+$/, '')}/health`, { signal: AbortSignal.timeout(timeout) });
    return response.ok;
  } catch {
    return false;
  }
}

/** Run `command` through the shell, detached from this process with no console, and return its pid. */
export function startDetached(command: string): number | undefined {
  const child = spawn(command, { shell: true, detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => undefined);
  child.unref();
  return child.pid;
}

/** What `ensureEmbedder` needs; the defaults are the real check and spawn. */
export interface EnsureEmbedderDeps {
  readonly answers?: (url: string) => Promise<boolean>;
  readonly start?: (command: string) => number | undefined;
}

/** Start the service with `command` when nothing answers at `url`; never throws. */
export async function ensureEmbedder(url: string, command: string | undefined, deps: EnsureEmbedderDeps = {}): Promise<EmbedderStart> {
  const answers = deps.answers ?? ((at: string) => embedderAnswers(at));
  if (await answers(url)) { return { state: 'running' }; }
  if (command === undefined || command.trim() === '') { return { state: 'missing' }; }
  try {
    return { state: 'started', pid: (deps.start ?? startDetached)(command) };
  } catch (error) {
    return { state: 'failed', error: error instanceof Error ? error.message : String(error) };
  }
}

/** The line the stack logs for what became of the service: `[event, details]`. */
export function embedderLine(mode: string, url: string, command: string | undefined, result: EmbedderStart): [string, Record<string, unknown>] {
  switch (result.state) {
    case 'running': return [`${mode}.embedder.service`, { url, state: 'running' }];
    case 'started': return [`${mode}.embedder.service`, { url, state: 'starting', pid: result.pid, command, note: 'loading the model takes a while; search is by words alone until it answers' }];
    case 'failed': return [`${mode}.embedder.service`, { url, state: 'not started', command, error: result.error }];
    case 'missing': return [`${mode}.embedder.service`, {
      url, state: 'not running',
      fix: 'start an EmbeddingGemma service there, or set FNLOOM_DEV_EMBEDDER_START to the command that starts one (see README.md, "An embedding service"); search is by words alone until then',
    }];
  }
}
