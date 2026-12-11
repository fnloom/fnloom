/**
 * The config page's check (the contract's `configComponent.actions`): ask the EmbeddingGemma service at an address
 * whether it answers and what it runs (`GET /health`, then `GET /info` for its batch size), in words an admin reads.
 * It checks the address it is sent, never the saved config, and gives up quickly: a page is waiting.
 */
import { GEMMA_DIMENSIONS, GemmaHealth, GemmaInfo, type ServiceCheckValue } from '../shared/index.ts';

/** How long the check waits for each answer. */
export const CHECK_TIMEOUT = 5_000;

/** Whether an address can be asked at all: http or https, with a host. */
export function serviceUrlProblem(url: string): string | undefined {
  const at = url.trim();
  if (!/^https?:\/\/[^\s/]+/u.test(at)) { return 'An address starts with http:// or https://, then the machine (http://127.0.0.1:8760).'; }
  return undefined;
}

/** Read one JSON answer, or say why there was none. */
async function ask(fetcher: typeof fetch, url: string, timeout: number): Promise<{ readonly json: unknown } | { readonly problem: string; readonly answered: boolean }> {
  let response: Response;
  try {
    response = await fetcher(url, { method: 'GET', signal: AbortSignal.timeout(timeout) });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    return { problem: timedOut ? `Nothing answered within ${String(timeout / 1000)} seconds.` : 'Nothing answered there: is the service running, and is the address right?', answered: false };
  }
  if (!response.ok) { return { problem: `It answered ${String(response.status)} rather than the service's status.`, answered: true }; }
  try {
    return { json: await response.json() };
  } catch {
    return { problem: 'It answered, but not with the service\'s status.', answered: true };
  }
}

/** Ask the service at `url` what it is. */
export async function checkService(url: string, fetcher: typeof fetch, timeout = CHECK_TIMEOUT): Promise<ServiceCheckValue> {
  const base = url.trim().replace(/\/+$/u, '');
  const bad = serviceUrlProblem(base);
  if (bad !== undefined) { return { url: base, state: 'unreachable', problem: bad }; }
  const health = await ask(fetcher, `${base}/health`, timeout);
  if ('problem' in health) { return { url: base, state: health.answered ? 'wrong' : 'unreachable', problem: health.problem }; }
  const read = GemmaHealth.safeParse(health.json);
  if (!read.success) { return { url: base, state: 'wrong', problem: 'Something answers there, but it isn\'t the EmbeddingGemma service.' }; }
  const { status, model, dim, device } = read.data;
  const known = { url: base, model, dim, ...(device === undefined ? {} : { device }) };
  if (status === 'loading') { return { ...known, state: 'loading', problem: 'The service is up and still loading its model; it answers searches once that is done.' }; }
  if (dim !== GEMMA_DIMENSIONS) { return { ...known, state: 'wrong', problem: `Its model gives ${String(dim)} numbers per text; fnloom's search needs EmbeddingGemma's ${String(GEMMA_DIMENSIONS)}.` }; }
  // the batch size is a nicety: a service that won't say still works
  const info = await ask(fetcher, `${base}/info`, timeout);
  const parsed = 'json' in info ? GemmaInfo.safeParse(info.json) : undefined;
  const more = parsed?.success === true ? { maxBatch: parsed.data.max_batch, ...(device === undefined && parsed.data.device !== undefined ? { device: parsed.data.device } : {}) } : {};
  return { ...known, ...more, state: 'ready' };
}
