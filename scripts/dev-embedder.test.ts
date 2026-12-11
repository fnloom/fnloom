/**
 * `npm run dev` starts the EmbeddingGemma service only when nothing answers and a start command is given, and starts
 * anyway (with a line saying how) when there is none.
 */
import { describe, expect, it, vi } from 'vitest';
import { embedderAnswers, embedderLine, ensureEmbedder } from './dev-embedder.ts';

describe('the dev embedder service', () => {
  it('asks the service its /health, and takes no answer or an error as not running', async () => {
    const ok = vi.fn(async (_url: string | URL | Request) => new Response('{}', { status: 200 }));
    expect(await embedderAnswers('http://127.0.0.1:8760/', ok as unknown as typeof fetch)).toBe(true);
    expect(String(ok.mock.calls[0]?.[0])).toBe('http://127.0.0.1:8760/health');
    expect(await embedderAnswers('http://x', (async () => new Response('', { status: 500 })) as unknown as typeof fetch)).toBe(false);
    expect(await embedderAnswers('http://x', (async () => { throw new Error('refused'); }) as unknown as typeof fetch)).toBe(false);
  });

  it('leaves a running service alone', async () => {
    const start = vi.fn(() => 1);
    expect(await ensureEmbedder('http://x', 'node start.mjs', { answers: async () => true, start })).toEqual({ state: 'running' });
    expect(start).not.toHaveBeenCalled();
  });

  it('runs the start command when nothing answers', async () => {
    const start = vi.fn(() => 42);
    expect(await ensureEmbedder('http://x', 'node start.mjs', { answers: async () => false, start })).toEqual({ state: 'started', pid: 42 });
    expect(start).toHaveBeenCalledWith('node start.mjs');
  });

  it('starts the stack anyway with no command, or when the command fails, saying how to fix it', async () => {
    const missing = await ensureEmbedder('http://x', undefined, { answers: async () => false });
    expect(missing).toEqual({ state: 'missing' });
    expect(JSON.stringify(embedderLine('dev', 'http://x', undefined, missing))).toContain('FNLOOM_DEV_EMBEDDER_START');
    const failed = await ensureEmbedder('http://x', 'nope', { answers: async () => false, start: () => { throw new Error('spawn EPERM'); } });
    expect(failed).toEqual({ state: 'failed', error: 'spawn EPERM' });
  });
});
