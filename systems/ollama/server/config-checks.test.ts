/**
 * The config page's checks: finding Ollama on the machine, checking a server setting that isn't saved (not installed,
 * not answering, answering with its models, this machine's memory when the server runs on it), and trying a model (a chat model's word, an embedding model's vector, a
 * model the server doesn't have), each said in words.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chatShow, embedShow, FakeDownloader, FakeExtractor, FakeOllama, fakeFetch, FakeReleases, FakeRunner } from './fakes.ts';
import { testModel } from './config-checks.ts';
import { createOllamaImpl } from './impl.ts';
import { Installer, isFile } from './install.ts';

const REMOTE = 'http://gpu-box:11434';

describe('the ollama config checks', () => {
  let dataDir: string;
  beforeEach(async () => { dataDir = await mkdtemp(join(tmpdir(), 'ollama-checks-')); });
  afterEach(async () => { await rm(dataDir, { recursive: true, force: true }); });

  /** The implementation with a remote server that has a chat and an embedding model. */
  function made() {
    const remote = new FakeOllama(REMOTE);
    remote.models.set('qwen3:8b', { size: 5_000_000_000, show: chatShow(40_960) });
    remote.models.set('embeddinggemma:latest', { size: 600_000_000, show: embedShow(768) });
    const servers = new Map([[REMOTE, remote]]);
    const base = fakeFetch(servers);
    const asked: string[] = [];
    const fetcher: typeof fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      asked.push(new URL(url).pathname);
      if (url.endsWith('/api/generate')) { return Promise.resolve(Response.json({ response: ' Ready.\n' })); }
      if (url.endsWith('/api/embed')) { return Promise.resolve(Response.json({ embeddings: [Array.from({ length: 768 }, () => 0.1)] })); }
      return base(input, init);
    };
    const server = createOllamaImpl({
      installer: new Installer({ releases: new FakeReleases(), downloader: new FakeDownloader(), extractor: new FakeExtractor(), machine: { platform: 'linux', arch: 'x64' }, clock: () => 7 }),
      runner: new FakeRunner(), api: (url) => servers.get(url) ?? Object.assign(new FakeOllama(url), { up: false }), fetch: fetcher, machine: { platform: 'linux', arch: 'x64', memory: 16e9 },
      env: { PATH: '' }, isFile, clock: Date.now, sleep: () => Promise.resolve(),
      limits: { startTimeout: 100, healthEvery: 5, stopGrace: 10, restartDelay: 5, restartMax: 20, restartsPerHour: 5, outputLines: 10 },
      passEnv: [], maxContext: 4_096, defaultUrl: 'http://127.0.0.1:11434',
    });
    const actions = server.impl.actions;
    // a config action's context: only its place is read
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a stand-in context; only its place is read
    const ctx = { dataDir, cacheDir: dataDir, instance: 'desk' } as unknown as Parameters<typeof actions.check_server>[1];
    return { actions, ctx, remote, asked };
  }

  it('says a managed install isn’t there yet, and a program that isn’t found', async () => {
    const { actions, ctx } = made();
    const managed = await actions.check_server({ server: { mode: 'managed', version: 'latest', port: 11_435, host: '127.0.0.1', autoStart: true } }, ctx);
    expect(managed).toMatchObject({ url: 'http://127.0.0.1:11435', answering: false, models: [] });
    expect(managed.problem).toContain('Not installed yet');
    const binary = await actions.check_server({ server: { mode: 'binary', port: 11_435, host: '127.0.0.1', autoStart: true } }, ctx);
    expect(binary.problem).toContain('No Ollama program was found');
    const found = await actions.find_ollama({}, ctx);
    expect(found).toEqual({ binaries: [], servers: [] });
  });

  it('checks a server that answers, with its models', async () => {
    const { actions, ctx, remote } = made();
    const checked = await actions.check_server({ server: { mode: 'url', url: REMOTE } }, ctx);
    expect(checked).toMatchObject({ url: REMOTE, answering: true, version: '0.12.3' });
    expect(checked.models.map((m) => [m.name, m.capabilities.includes('embedding')])).toEqual([['qwen3:8b', false], ['embeddinggemma:latest', true]]);
    remote.up = false;
    const down = await actions.check_server({ server: { mode: 'url', url: REMOTE } }, ctx);
    expect(down.problem).toBe(`Nothing answers at ${REMOTE}. Is Ollama running there, and can this machine reach it?`);
  });

  it('says this machine\'s memory for a server on it, never for one elsewhere', async () => {
    const { actions, ctx } = made();
    expect((await actions.check_server({ server: { mode: 'url', url: REMOTE } }, ctx)).memory).toBeUndefined();
    expect((await actions.check_server({ server: { mode: 'url', url: 'http://localhost:11434' } }, ctx)).memory).toBe(16e9);
    expect((await actions.check_server({ server: { mode: 'managed', version: 'latest', port: 11_435, host: '127.0.0.1', autoStart: true } }, ctx)).memory).toBe(16e9);
  });

  it('tries a chat model and an embedding model, and says when the server has no such model', async () => {
    const { actions, ctx, asked } = made();
    const server = { mode: 'url' as const, url: REMOTE };
    expect(await actions.test_model({ server, model: 'qwen3:8b' }, ctx)).toMatchObject({ ok: true, kind: 'chat', reply: 'Ready.' });
    expect(await actions.test_model({ server, model: 'embeddinggemma' }, ctx)).toMatchObject({ ok: true, kind: 'embedding', dimensions: 768 });
    expect(asked.filter((path) => path === '/api/generate' || path === '/api/embed')).toEqual(['/api/generate', '/api/embed']);
    const missing = await actions.test_model({ server, model: 'llama3.2' }, ctx);
    expect(missing).toMatchObject({ ok: false, problem: `The Ollama at ${REMOTE} has no model llama3.2:latest: pull it on the Ollama page first.` });
  });

  it('says what a model test got wrong in the server’s words', async () => {
    const refusing: typeof fetch = () => Promise.resolve(Response.json({ error: 'model requires more system memory (12 GiB) than is available (8 GiB)' }, { status: 500 }));
    expect(await testModel(REMOTE, 'big:70b', 'chat', { fetch: refusing, clock: () => 0 })).toMatchObject({ ok: false, problem: 'model requires more system memory (12 GiB) than is available (8 GiB)' });
    const down: typeof fetch = () => Promise.reject(new TypeError('fetch failed'));
    expect((await testModel(REMOTE, 'm', 'embedding', { fetch: down, clock: () => 0 })).problem).toBe(`The Ollama at ${REMOTE} doesn't answer.`);
  });
});
