/**
 * The artifacts system's config page: a field left to the machine is dropped, numbers out of range are said in words,
 * the renderers check in words, and the page asks for the machine's settings, says a first run has nothing to set up,
 * and checks the renderers through its config action.
 */
import type { Delivery } from '@fnloom/sdk';
import { ConfigChoice } from '@fnloom/sdk/client-ui';
import { fakeHost, fakeHub } from '@fnloom/sdk/client-ui/testing';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { artifacts } from '../shared/index.ts';
import { artifactsProblems, evalModelOptions, renderersOutcome, withEvalModel, withField, type ArtifactsConfigDraft } from './config.ts';
import ArtifactsConfigPage from './ArtifactsConfig.vue';

afterEach(() => { document.body.innerHTML = ''; });

describe('the artifacts config’s logic', () => {
  it('keeps only what is set, and says numbers out of range', () => {
    expect(withField({ renderWidth: 800 }, 'renderWidth', undefined)).toEqual({});
    expect(withField({}, 'useBrowser', false)).toEqual({ useBrowser: false });
    expect(artifactsProblems({ renderWidth: 2_000, checkProblems: 0, askOver: 2_000 })).toEqual({ askOver: ['From 0 to 1000 dollars.'], renderWidth: ['From 400 to 1600 pixels.'], checkProblems: ['From 1 to 50.'] });
  });

  it('sets a bulk role, leaves it to the usual one, and keeps a model that went away in the list', () => {
    expect(withEvalModel({ text: 'a' }, 'vision', 'b')).toEqual({ text: 'a', vision: 'b' });
    expect(withEvalModel({ text: 'a' }, 'text', '')).toBeUndefined();
    const choices = { decisions: { models: [] }, text: { models: [{ id: 'a', name: 'A' }], usual: 'A' }, vision: { models: [] } };
    expect(evalModelOptions('text', choices, 'gone').map((one) => one.label)).toEqual(['The usual one: A', 'A', 'gone (not available now)']);
  });

  it('says what the renderers check found', () => {
    const ok = { ok: true, ms: 10 };
    expect(renderersOutcome({ diagrams: ok, pdf: ok, pictures: ok })).toEqual({ ok: true, title: 'Every renderer works here', detail: 'Diagrams 10 ms · PDF 10 ms · Pictures 10 ms' });
    expect(renderersOutcome({ diagrams: ok, pdf: ok, pictures: ok, fonts: 'Install fonts-noto-cjk.' })).toMatchObject({ ok: true, title: 'Every renderer works here, but fonts are missing', detail: 'Install fonts-noto-cjk. · Diagrams 10 ms · PDF 10 ms · Pictures 10 ms' });
    expect(renderersOutcome({ diagrams: ok, pdf: { ok: false, problem: 'no fonts' }, pictures: ok })).toMatchObject({ ok: false, title: 'One renderer failed: pdf' });
  });
});

function answered<R>(value: R): Delivery<R> {
  return { id: undefined, status: 'done', result: Promise.resolve(value) };
}

function page(config: ArtifactsConfigDraft | undefined) {
  const changes: ArtifactsConfigDraft[] = [];
  const ok = { ok: true, ms: 12 };
  const send = {
    artifact_defaults: vi.fn((_input: unknown) => answered({ useBrowser: false, browserTimeout: 20_000, renderWidth: 1280, readLines: 400, maxSource: 1_000_000, checkProblems: 6, askOver: 0.25 })),
    eval_models: vi.fn((_input: unknown) => answered({ decisions: { models: [{ id: 'm/quick', name: 'Quick' }], usual: 'Chatty' }, text: { models: [{ id: 'm/chatty', name: 'Chatty' }], usual: 'Chatty' }, vision: { models: [] } })),
    check_renderers: vi.fn((_input: unknown) => answered({ diagrams: ok, pdf: ok, pictures: ok })),
  };
  const { provide } = fakeHost({ hub: fakeHub({}).hub, system: 'artifacts', page: 'config' });
  const run = new Proxy({}, { get: () => () => Promise.reject(new Error('no runs here')) });
  const wrapper = mount(ArtifactsConfigPage, {
    props: {
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a stand-in for the system client: the page only sends its checks
      config, type: artifacts.defs.config, validate: () => Promise.resolve([]), system: { online: true, send, run } as never,
      change: (value: ArtifactsConfigDraft) => { changes.push(value); void wrapper.setProps({ config: value }); },
    },
    global: { provide },
  });
  return { wrapper, changes, send };
}

describe('the artifacts config page', () => {
  it('says a first run has nothing to set up, and shows the machine’s settings', async () => {
    const { wrapper } = page(undefined);
    await flushPromises();
    expect(wrapper.find('[data-testid="config-start"]').text()).toContain('nothing to set up');
    expect(wrapper.find('[data-testid="artifacts-width"]').text()).toContain('1280');
    expect(wrapper.find('[data-testid="artifacts-ask-over"]').text()).toContain('0.25');
    // the machine draws without a browser, so its time limit is not asked
    expect(wrapper.find('[data-testid="artifacts-browser-timeout"]').exists()).toBe(false);
  });

  it('names the usual model of each bulk role, and saves one chosen', async () => {
    const { wrapper, changes } = page({});
    await flushPromises();
    expect(wrapper.get('[data-testid="artifacts-eval-decisions"]').text()).toContain('Artifacts: decisions');
    const choice = wrapper.findComponent(ConfigChoice);
    expect(choice.props('options')).toEqual([{ value: '', label: 'The usual one: Chatty' }, { value: 'm/quick', label: 'Quick' }]);
    await choice.setValue('m/quick');
    expect(changes.at(-1)).toEqual({ evalModels: { decisions: 'm/quick' } });
  });

  it('turns the browser on over the machine’s setting, and checks the renderers', async () => {
    const { wrapper, changes, send } = page({});
    await flushPromises();
    await wrapper.find('[data-testid="artifacts-browser"] input[type="checkbox"]').setValue(true);
    expect(changes.at(-1)).toEqual({ useBrowser: true });
    await wrapper.find('[data-testid="artifacts-check"] [data-testid="config-check-run"]').trigger('click');
    await flushPromises();
    expect(send.check_renderers).toHaveBeenCalled();
    expect(wrapper.find('[data-testid="config-check-outcome"]').text()).toContain('Every renderer works here');
  });
});
