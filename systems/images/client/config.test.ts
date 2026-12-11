/**
 * The images config page: which spending choice a config is, a limit out of range in words, pricing in words, and
 * the page: a first run hands nothing back (the page saves its empty config as it stands), choosing a limit asks for one, and pricing the
 * models shows which would ask first under it.
 */
import type { Delivery, SystemClient } from '@fnloom/sdk';
import { fakeHost, fakeHub } from '@fnloom/sdk/client-ui/testing';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { images, type ImagesContract, type ModelPricesValue } from '../shared/index.ts';
import { asksFirst, imagesProblems, money, pricesOutcome, spendChoice, type ImagesConfigValue } from './config.ts';
import ImagesConfig from './ImagesConfig.vue';

afterEach(() => { document.body.innerHTML = ''; });

const PRICES: ModelPricesValue = {
  items: [
    { id: 'role/image', name: 'Image (gpt-image-2)', provider: 'openai', cost: 0.04, mask: 'real', role: true },
    { id: 'google/imagen-4-ultra', name: 'Imagen 4 Ultra', provider: 'google', cost: 0.6, mask: 'described', role: false },
  ],
};

describe('the images config logic', () => {
  it('reads the spending choice and checks a limit', () => {
    expect([spendChoice({}), spendChoice({ askOver: 0 }), spendChoice({ askOver: 2 })]).toEqual(['usual', 'always', 'over']);
    expect(imagesProblems({ askOver: 2000 })).toEqual({ askOver: ['At most $1,000.00.'] });
    expect(imagesProblems({ askOver: 0.5 })).toEqual({});
    expect([money(0.25), money(1), money(0.004)]).toEqual(['$0.25', '$1.00', '$0.004']);
    expect([asksFirst(0.04, 0), asksFirst(0.04, 0.25), asksFirst(0.6, 0.25)]).toEqual([true, false, true]);
  });

  it('says what pricing found', () => {
    expect(pricesOutcome(PRICES)).toMatchObject({ ok: true, title: '2 image models; the usual one costs about $0.04 a picture' });
    expect(pricesOutcome({ items: [] })).toMatchObject({ ok: false, title: 'No image models yet' });
  });
});

/** A delivery already answered with `value`. */
function answered<R>(value: R): Delivery<R> {
  return { id: undefined, status: 'done', result: Promise.resolve(value) };
}

function page(config: ImagesConfigValue | undefined) {
  const changes: ImagesConfigValue[] = [];
  const priceModels = vi.fn(() => answered(PRICES));
  const { provide } = fakeHost({ hub: fakeHub({}).hub, system: 'images', page: 'config' });
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- only `send` is read by the page
  const system = { send: { price_models: priceModels } } as unknown as SystemClient<ImagesContract['defs']>;
  const held: { setProps?: (props: { config: ImagesConfigValue }) => Promise<void> } = {};
  const wrapper = mount(ImagesConfig, {
    props: { config, type: images.defs.config, validate: () => Promise.resolve([]), system, change: (value: ImagesConfigValue) => { changes.push(value); void held.setProps?.({ config: value }); } },
    global: { provide },
  });
  held.setProps = (next) => wrapper.setProps(next);
  return { wrapper, changes, priceModels };
}

describe('the images config page', () => {
  it('starts a first run with where to begin and the usual limit', async () => {
    const { wrapper, changes } = page(undefined);
    await flushPromises();
    expect(wrapper.find('[data-testid="config-start"]').exists()).toBe(true);
    expect(changes).toEqual([]);
  });

  it('asks for a limit once one is chosen, and prices the models against it', async () => {
    const { wrapper, changes, priceModels } = page({});
    await wrapper.find('[data-testid="images-spend"] input[value="over"]').setValue(true);
    expect(changes.at(-1)).toEqual({ askOver: 0.5 });
    expect(wrapper.find('[data-testid="images-ask-over"]').exists()).toBe(true);
    // dollars keep their cents
    await wrapper.find('[data-testid="images-ask-over"] input').setValue('0.1');
    expect(changes.at(-1)).toEqual({ askOver: 0.1 });
    await wrapper.find('[data-testid="images-price"] [data-testid="config-check-run"]').trigger('click');
    await flushPromises();
    expect(priceModels).toHaveBeenCalledWith({});
    const rows = wrapper.findAll('[data-testid="images-model-list"] li').map((row) => row.text());
    expect(rows[0]).toContain('Goes ahead');
    expect(rows[1]).toContain('Asks first');
  });
});
