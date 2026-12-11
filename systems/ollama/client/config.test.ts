/**
 * The Ollama config page: the server setting flattened and back (switching modes keeps what carries over), offering a
 * model once, the problems in words, what the checks found in words, and the page itself: a first run hands nothing back
 * (the page saves its empty config as it stands), Check Ollama lists the server's models to offer, and Test this model asks the model.
 */
import type { Delivery, SystemClient } from '@fnloom/sdk';
import { fakeHost, fakeHub } from '@fnloom/sdk/client-ui/testing';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ollama, type InstalledModel, type ModelTest, type OllamaConfigInput, type OllamaContract, type ServerCheck } from '../shared/index.ts';
import { cleanOffer, EMPTY_CONFIG, ollamaProblems, serverInput, serverOutcome, testOutcome, withMode, withOffer } from './config.ts';
import OllamaConfig from './OllamaConfig.vue';

afterEach(() => { document.body.innerHTML = ''; });

const QWEN: InstalledModel = { name: 'qwen3:8b', size: 5_225_000_000, parameters: '8.2B', capabilities: ['chat', 'tools'], servedWindow: 4_096, offered: false };
const GEMMA: InstalledModel = { name: 'embeddinggemma:latest', size: 621_000_000, capabilities: ['embedding'], servedWindow: 2_048, embeddingLength: 768, offered: false };

describe('the Ollama config logic', () => {
  it('keeps only a mode’s own fields, and carries the port over when the mode changes', () => {
    expect(serverInput({ mode: 'url', url: 'http://a:1', port: 2000 })).toEqual({ mode: 'url', url: 'http://a:1' });
    expect(withMode({ mode: 'managed', version: '0.12.3', port: 12_000 }, 'binary')).toEqual({ mode: 'binary', port: 12_000 });
    expect(withMode({ mode: 'managed' }, 'url')).toEqual({ mode: 'url', url: '' });
  });

  it('offers a model once, by its tagged name, and drops blank fields of an offer', () => {
    expect(withOffer([{ model: 'qwen3:8b' }], 'qwen3:8b')).toEqual([{ model: 'qwen3:8b' }]);
    expect(withOffer([{ model: '' }], 'embeddinggemma')).toEqual([{ model: 'embeddinggemma:latest' }]);
    expect(cleanOffer({ model: 'm', label: ' ', decision: false, prefixes: { document: '', query: 'q: ' } })).toEqual({ model: 'm', prefixes: { query: 'q: ' } });
  });

  it('says what to fix in words', () => {
    expect(ollamaProblems(EMPTY_CONFIG)).toEqual({});
    expect(ollamaProblems({ server: { mode: 'url', url: '' } })['server.url']?.[0]).toContain('Type the address');
    expect(ollamaProblems({ server: { mode: 'url', url: 'http://gpu:11434/api' } })['server.url']?.[0]).toContain('no path');
    const managed = ollamaProblems({ server: { mode: 'managed', version: 'newest', port: 80, keepAlive: 'soon' } });
    expect(Object.keys(managed)).toEqual(['server.version', 'server.port', 'server.keepAlive']);
    const offers = ollamaProblems({ offered: [{ model: '' }, { model: 'qwen3' }, { model: 'qwen3:latest' }, { model: '../x' }] });
    expect(offers['offered.0.model']?.[0]).toContain('Name the model');
    expect(offers['offered.2.model']).toEqual(['qwen3:latest is offered already.']);
    expect(offers['offered.3.model']?.[0]).toContain('A model name such as');
  });

  it('says what the checks found', () => {
    const up: ServerCheck = { url: 'http://127.0.0.1:11435', answering: true, version: '0.12.3', installed: '0.12.3', models: [QWEN, GEMMA] };
    expect(serverOutcome(up)).toMatchObject({ ok: true, title: 'Ollama 0.12.3 answers, with 2 models' });
    expect(serverOutcome({ url: 'http://x', answering: false, installed: '0.12.3', models: [], problem: 'not running' })).toMatchObject({ ok: true, status: 'off', title: 'Ready, not running yet' });
    expect(serverOutcome({ url: 'http://x', answering: false, models: [], problem: 'Not installed yet' })).toMatchObject({ ok: false, title: 'Not running at http://x' });
    const chat: ModelTest = { ok: true, kind: 'chat', reply: 'Ready.', ms: 2_400 };
    expect(testOutcome(chat)).toEqual({ ok: true, title: 'Works: it said “Ready.”', detail: 'Took 2.4 s (loading it included; later answers are faster).' });
    expect(testOutcome({ ok: true, kind: 'embedding', dimensions: 768, ms: 300 }).title).toBe('Works: 768 numbers per text');
  });
});

/** A delivery already answered with `value`. */
function answered<R>(value: R): Delivery<R> {
  return { id: undefined, status: 'done', result: Promise.resolve(value) };
}

/** The page with a system whose checks answer from a running server with qwen3 and embeddinggemma. */
function page(config: OllamaConfigInput | undefined) {
  const changes: OllamaConfigInput[] = [];
  const checkServer = vi.fn((_input: unknown) => answered<ServerCheck>({ url: 'http://127.0.0.1:11435', answering: true, version: '0.12.3', models: [QWEN, GEMMA] }));
  const testModel = vi.fn((_input: unknown) => answered<ModelTest>({ ok: true, kind: 'chat', reply: 'Ready.', ms: 900 }));
  const findOllama = vi.fn(() => answered({ binaries: [{ path: '/usr/local/bin/ollama', source: 'path' as const }], servers: [] }));
  const { provide } = fakeHost({ hub: fakeHub({}).hub, system: 'ollama', page: 'config' });
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- only `send` is read by the page
  const system = { send: { check_server: checkServer, test_model: testModel, find_ollama: findOllama } } as unknown as SystemClient<OllamaContract['defs']>;
  const held: { setProps?: (props: { config: OllamaConfigInput }) => Promise<void> } = {};
  const wrapper = mount(OllamaConfig, {
    props: { config, type: ollama.defs.config, validate: () => Promise.resolve([]), system, change: (value: OllamaConfigInput) => { changes.push(value); void held.setProps?.({ config: value }); } },
    global: { provide },
  });
  held.setProps = (next) => wrapper.setProps(next);
  return { wrapper, changes, checkServer, testModel, findOllama };
}

describe('the Ollama config page', () => {
  it('starts a first run with where to begin and a config that saves as it stands', async () => {
    const { wrapper, changes } = page(undefined);
    await flushPromises();
    expect(wrapper.find('[data-testid="config-start"]').text()).toContain('Start here');
    expect(changes).toEqual([]);
  });

  it('checks the server, then offers a model it has', async () => {
    const { wrapper, changes, checkServer } = page({ server: { mode: 'managed' }, offered: [] });
    await wrapper.find('[data-testid="ollama-check"] [data-testid="config-check-run"]').trigger('click');
    await flushPromises();
    expect(checkServer).toHaveBeenCalledWith({ server: { mode: 'managed', version: 'latest', port: 11_435, host: '127.0.0.1', autoStart: true } });
    expect(wrapper.find('[data-testid="ollama-check"] [data-testid="config-check-outcome"]').text()).toContain('with 2 models');
    await wrapper.find('[data-testid="ollama-offer-qwen3:8b"]').trigger('click');
    expect(changes.at(-1)).toEqual({ server: { mode: 'managed' }, offered: [{ model: 'qwen3:8b' }] });
  });

  it('tests an offered model on the server it would use, and finds the program on this machine', async () => {
    const { wrapper, testModel, findOllama, changes } = page({ server: { mode: 'binary' }, offered: [{ model: 'qwen3:8b' }] });
    await wrapper.find('[data-testid="ollama-offer-test-0"] [data-testid="config-check-run"]').trigger('click');
    await flushPromises();
    expect(testModel).toHaveBeenCalledWith({ server: { mode: 'binary', port: 11_435, host: '127.0.0.1', autoStart: true }, model: 'qwen3:8b' });
    expect(wrapper.find('[data-testid="ollama-offer-test-0"] [data-testid="config-check-outcome"]').text()).toContain('Works: it said “Ready.”');
    await wrapper.find('[data-testid="ollama-find-run"]').trigger('click');
    await flushPromises();
    expect(findOllama).toHaveBeenCalled();
    await wrapper.find('[data-testid="ollama-found"] [data-part="Button"]').trigger('click');
    expect(changes.at(-1)?.server).toEqual({ mode: 'binary', path: '/usr/local/bin/ollama' });
  });
});
