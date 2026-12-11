/**
 * The config page's model check (`test_model`): ask a model on an Ollama server something tiny and say how it went. A
 * chat model is asked for one word (`POST /api/generate`); an embedding model embeds a word (`POST /api/embed`). The
 * first call loads the model, so the wait is long, and the time it took is reported.
 */
import type { ModelTest } from '../shared/index.ts';

/** How long a model may take to load and answer. */
export const MODEL_TEST_TIMEOUT = 120_000;

/** What a model test needs. */
export interface ModelTestParts {
  readonly fetch: typeof fetch;
  readonly clock: () => number;
  readonly timeout?: number;
}

/** Why a call failed, in the server's words when it gave some. */
async function failure(response: Response): Promise<string> {
  const text = await response.text().catch(() => '');
  try {
    const body: unknown = JSON.parse(text);
    if (typeof body === 'object' && body !== null && 'error' in body && typeof body.error === 'string') { return body.error; }
  } catch {
    // not JSON
  }
  return text.trim() === '' ? `Ollama answered ${String(response.status)}.` : text.trim().slice(0, 300);
}

/** Try `model` on the server at `url`, as a chat model or an embedding model. */
export async function testModel(url: string, model: string, kind: ModelTest['kind'], parts: ModelTestParts): Promise<ModelTest> {
  const base = url.replace(/\/+$/u, '');
  const started = parts.clock();
  const took = (): number => Math.max(0, Math.round(parts.clock() - started));
  const body = kind === 'embedding'
    ? { path: '/api/embed', json: { model, input: 'ready' } }
    : { path: '/api/generate', json: { model, prompt: 'Reply with the single word: ready', stream: false, options: { num_predict: 16 } } };
  let response: Response;
  try {
    response = await parts.fetch(`${base}${body.path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body.json), signal: AbortSignal.timeout(parts.timeout ?? MODEL_TEST_TIMEOUT),
    });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    return { ok: false, kind, ms: took(), problem: timedOut ? 'It took too long to answer: the model may be too big for this machine.' : `The Ollama at ${base} doesn't answer.` };
  }
  if (!response.ok) { return { ok: false, kind, ms: took(), problem: await failure(response) }; }
  const answer: unknown = await response.json().catch(() => undefined);
  if (kind === 'embedding') {
    const vectors = typeof answer === 'object' && answer !== null && 'embeddings' in answer && Array.isArray(answer.embeddings) ? answer.embeddings : [];
    const first: unknown = vectors[0];
    return Array.isArray(first) && first.length > 0
      ? { ok: true, kind, dimensions: first.length, ms: took() }
      : { ok: false, kind, ms: took(), problem: 'It answered without a vector: it may not be an embedding model.' };
  }
  const reply = typeof answer === 'object' && answer !== null && 'response' in answer && typeof answer.response === 'string' ? answer.response.trim() : '';
  return reply === ''
    ? { ok: false, kind, ms: took(), problem: 'It answered with nothing: it may be an embedding model, which can\'t chat.' }
    : { ok: true, kind, reply: reply.slice(0, 200), ms: took() };
}
