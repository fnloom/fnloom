/**
 * The dev stack's local search: with FNLOOM_DEV_OLLAMA the ollama system offers EmbeddingGemma (the hub's default
 * embedder), and the stack's log says whether search finds things by meaning or the one step that makes it so.
 */
import { describe, expect, it } from 'vitest';
import { indexEnv } from '../packages/hub/src/index/env.ts';
import { modelEnv } from '../packages/hub/src/boot/env.ts';
import { LOCAL_SEARCH_MODEL as OLLAMA_LOCAL_SEARCH } from '../systems/ollama/shared/index.ts';
import { devOllamaConfig, LOCAL_SEARCH_MODEL, localSearchLine } from './run-stack.ts';

describe('the dev stack\'s local search', () => {
  it('runs the ollama system only when an Ollama is named, offering the model local search uses', () => {
    expect(LOCAL_SEARCH_MODEL).toBe(OLLAMA_LOCAL_SEARCH);
    expect(devOllamaConfig(undefined)).toBeUndefined();
    expect(devOllamaConfig('http://127.0.0.1:11434')).toEqual({ server: { mode: 'url', url: 'http://127.0.0.1:11434' }, offered: [{ model: 'embeddinggemma' }] });
    expect(devOllamaConfig('managed')).toEqual({ server: { mode: 'managed', autoStart: false }, offered: [{ model: 'embeddinggemma' }] });
  });

  it('is the hub\'s default embedder pair', () => {
    const parsed = modelEnv.parse();
    expect([parsed.FNLOOM_EMBEDDER_DOCUMENT, parsed.FNLOOM_EMBEDDER_QUERY]).toEqual([`ollama/${LOCAL_SEARCH_MODEL}:latest`, `ollama/${LOCAL_SEARCH_MODEL}:latest`]);
    // background embedding goes in small chunks, one at a time per instance, unless set otherwise
    const index = indexEnv.parse();
    expect([index.FNLOOM_EMBED_BACKGROUND_CHUNK, index.FNLOOM_EMBED_BACKGROUND_IN_FLIGHT]).toEqual([8, 1]);
  });

  it('says whether search is by meaning, and the one step when it is not', async () => {
    const has = (names: string[]) => () => Promise.resolve(names);
    expect(await localSearchLine('dev', 'http://o:11434', has(['qwen3:8b', 'embeddinggemma:latest']))).toEqual(['dev.search.ready', { embedder: 'ollama/embeddinggemma:latest', at: 'http://o:11434' }]);
    const missing = await localSearchLine('dev', 'http://o:11434', has(['qwen3:8b']));
    expect(missing[0]).toBe('dev.search.words');
    expect(missing[1]['fix']).toContain('ollama pull embeddinggemma');
    const down = await localSearchLine('live', 'http://o:11434', () => Promise.reject(new Error('refused')));
    expect(down).toMatchObject(['live.search.words', { fix: 'start Ollama there, then ollama pull embeddinggemma' }]);
    expect((await localSearchLine('dev', 'managed'))[1]['fix']).toContain('Set up local search');
    expect((await localSearchLine('dev', undefined))[1]['fix']).toContain('FNLOOM_DEV_OLLAMA');
  });
});
