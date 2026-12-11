/**
 * The embedder's config page: an address that isn't one is a problem in words, a check's answer reads plainly, and the
 * page itself: a first run says where to start, choosing an address asks for one, and Check sends the address typed
 * (or null for the usual place) through the config action.
 */
import type { Delivery, SystemClient } from '@fnloom/sdk';
import { fakeHost, fakeHub } from '@fnloom/sdk/client-ui/testing';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { embedderSystem, type EmbedderContract, type ServiceCheckValue } from '../shared/index.ts';
import { deviceWords, embedderProblems, serviceOutcome, whereOf, type EmbedderConfigValue } from './config.ts';
import EmbedderConfig from './EmbedderConfig.vue';

afterEach(() => { document.body.innerHTML = ''; });

describe('the embedder’s config logic', () => {
  it('asks for an address that is one, only when one is chosen', () => {
    expect(embedderProblems({})).toEqual({});
    expect(embedderProblems({ url: '' })['url']?.[0]).toContain('Type the service’s address');
    expect(embedderProblems({ url: 'gpu-box:8760' })['url']?.[0]).toContain('starts with http://');
    expect(embedderProblems({ url: 'http://gpu-box:8760' })).toEqual({});
    expect([whereOf({}), whereOf({ url: '' })]).toEqual(['default', 'address']);
  });

  it('says what a check found', () => {
    const ready = serviceOutcome({ url: 'http://a:8760', state: 'ready', model: 'embeddinggemma-300m', device: 'cuda', dim: 768, maxBatch: 256 });
    expect(ready).toEqual({ ok: true, status: 'connected', title: 'Ready: embeddinggemma-300m on a graphics card (CUDA)', detail: '768 numbers per text · up to 256 texts at once · at http://a:8760' });
    expect(serviceOutcome({ url: 'http://a:8760', state: 'unreachable', problem: 'No.' })).toMatchObject({ ok: false, title: 'Nothing answered at http://a:8760', detail: 'No.' });
    expect(serviceOutcome({ url: 'http://a', state: 'loading', model: 'm' }).status).toBe('checking');
    expect(deviceWords('cpu')).toContain('processor');
  });
});

/** A delivery already answered with `value`. */
function answered<R>(value: R): Delivery<R> {
  return { id: undefined, status: 'done', result: Promise.resolve(value) };
}

/** The page with a system whose check answers `found`, recording each `change`. */
function page(config: EmbedderConfigValue | undefined, found: ServiceCheckValue = { url: 'http://127.0.0.1:8760', state: 'ready', model: 'embeddinggemma-300m', dim: 768 }) {
  const changes: EmbedderConfigValue[] = [];
  const checkService = vi.fn((_input: { url: string | null }) => answered(found));
  const { provide } = fakeHost({ hub: fakeHub({}).hub, system: 'embedder', page: 'config' });
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- only `send` is read by the page
  const system = { send: { check_service: checkService } } as unknown as SystemClient<EmbedderContract['defs']>;
  // a change handed back while it mounts comes before `wrapper` is set
  const held: { setProps?: (props: { config: EmbedderConfigValue }) => Promise<void> } = {};
  const wrapper = mount(EmbedderConfig, {
    props: {
      config, type: embedderSystem.defs.config, validate: () => Promise.resolve([]), system,
      change: (value: EmbedderConfigValue) => { changes.push(value); void held.setProps?.({ config: value }); },
    },
    global: { provide },
  });
  held.setProps = (next) => wrapper.setProps(next);
  return { wrapper, changes, checkService };
}

describe('the embedder’s config page', () => {
  it('starts a first run with where to begin, and checks the usual place', async () => {
    const { wrapper, checkService, changes } = page(undefined);
    await flushPromises();
    // its usual place is a whole config: the page (ConfigPage's blank) saves it as it stands, with nothing handed back
    expect(changes).toEqual([]);
    expect(wrapper.find('[data-testid="config-start"]').text()).toContain('Start here');
    await wrapper.find('[data-testid="embedder-check"] [data-testid="config-check-run"]').trigger('click');
    await flushPromises();
    expect(checkService).toHaveBeenCalledWith({ url: null });
    expect(wrapper.find('[data-testid="config-check-outcome"]').text()).toContain('Ready: embeddinggemma-300m');
  });

  it('asks for an address once one is chosen, and checks the one typed', async () => {
    const { wrapper, changes, checkService } = page({});
    await wrapper.find('[data-testid="embedder-where"] input[value="address"]').setValue(true);
    expect(changes.at(-1)).toEqual({ url: '' });
    await flushPromises();
    expect(wrapper.find('[data-testid="embedder-url"] [data-part="Input"]').attributes('error')).toContain('Type the service’s address');
    await wrapper.find('[data-testid="embedder-url"] input').setValue('http://gpu-box:8760');
    expect(changes.at(-1)).toEqual({ url: 'http://gpu-box:8760' });
    await wrapper.find('[data-testid="embedder-check"] [data-testid="config-check-run"]').trigger('click');
    await flushPromises();
    expect(checkService).toHaveBeenCalledWith({ url: 'http://gpu-box:8760' });
  });
});
