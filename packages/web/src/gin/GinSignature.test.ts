import { mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import { nextTick } from 'vue';
import { GinTypeDef } from '@fnloom/core';
import { fakeChat } from '../chat/test/fakes.ts';
import { STORES } from '../state/stores.ts';
import GinSignature from './GinSignature.vue';

const SIGNATURE = [
  'hub/subagent(obj{',
  '  /* The work to hand over. */ command: text{minLength=1, maxLength=20000},',
  '  limits?: obj{',
  '    /* The most it may spend, in US dollars. */ maxSpend?: num{min=0},',
  '    maxCalls?: num{whole=true, min=1}',
  '  }',
  '}) → obj{answer: text, finished: bool}',
].join('\n');

afterEach(() => { localStorage.clear(); });

describe('GinSignature', () => {
  it('lists each arg with its type chip, optional badge and description, nested fields under their obj', () => {
    const view = mount(GinSignature, { props: { signature: SIGNATURE } });
    const args = view.findAll('[data-testid=signature-arg]');
    expect(args.map((a) => a.attributes('data-arg'))).toEqual(['command', 'limits']);
    expect(args[0]?.find('.type').text()).toBe('text{minLength=1, maxLength=20000}');
    expect(args[0]?.find('.doc').text()).toBe('The work to hand over.');
    expect(args[0]?.find('.optional').exists()).toBe(false);
    expect(args[1]?.find('.optional').text()).toBe('optional');
    expect(args[1]?.find('.type').text()).toBe('obj');
    expect(args[1]?.findAll('[data-testid=signature-field]').map((f) => f.attributes('data-arg'))).toEqual(['maxSpend', 'maxCalls']);
    expect(view.text()).toContain('Returns');
  });

  it('folds a nested obj by its chevron', async () => {
    const view = mount(GinSignature, { props: { signature: SIGNATURE } });
    await view.get('[data-arg=limits] [data-testid=signature-fold]').trigger('click');
    expect(view.findAll('[data-testid=signature-field]').filter((f) => f.attributes('data-arg') === 'maxSpend')).toHaveLength(0);
    expect(view.get('[data-arg=limits] .count').text()).toBe('2 fields');
  });

  it('shows the gin as code, one arg per line with its doc above, and remembers the switch', async () => {
    const view = mount(GinSignature, { props: { signature: SIGNATURE } });
    await view.get('[data-testid=signature-as-code]').trigger('click');
    const lines = view.findAll('[data-testid=signature-code] .line').map((l) => l.text());
    expect(lines.slice(0, 4)).toEqual(['hub/subagent(obj{', '/* The work to hand over. */', 'command: text{minLength=1, maxLength=20000},', 'limits?: obj{']);
    expect(view.find('[data-testid=signature-code] .t-comment').text()).toBe('/* The work to hand over. */');
    expect(view.find('[data-testid=signature-code] .t-optional').text()).toBe('?');
    await nextTick();
    expect(localStorage.getItem('fnloom.signature.code')).toBe('true');
    expect(mount(GinSignature, { props: { signature: SIGNATURE } }).find('[data-testid=signature-code]').exists()).toBe(true);
  });

  it('shows a signature it cannot read as coloured code, with no switch', () => {
    const view = mount(GinSignature, { props: { signature: 'make(a: text) → {"name":"text"} and more' } });
    expect(view.find('[data-testid=signature-as-code]').exists()).toBe(false);
    expect(view.get('[data-testid=signature-code]').text()).toBe('make(a: text) → {"name":"text"} and more');
  });
});

describe('GinSignature from types, and its switch kept with the person (Phase 3 item 9)', () => {
  it("draws a fn's args and returns types as the same list (a system's review has no signature line)", () => {
    const args = GinTypeDef.parse({ name: 'obj', props: { path: { type: { name: 'text' } }, limit: { type: { name: 'optional', generic: { T: { name: 'num' } } } } } });
    const view = mount(GinSignature, { props: { fn: 'fs/read', args, returns: GinTypeDef.parse({ name: 'text' }) } });
    expect(view.findAll('[data-testid=signature-arg]').map((a) => a.attributes('data-arg'))).toEqual(['path', 'limit']);
    expect(view.text()).toContain('Returns');
  });

  it('keeps "Show as code" in the chat view preferences on the hub when the app has them', async () => {
    const { chat } = fakeChat();
    const storesKey: symbol = STORES;
    const view = mount(GinSignature, { props: { signature: SIGNATURE }, global: { provide: { [storesKey]: { chat } } } });
    await view.get('[data-testid=signature-as-code]').trigger('click');
    await nextTick();
    expect(chat.viewPrefs.prefs.value.signatureCode).toBe(true);
    expect(view.get('[data-testid=fn-signature]').attributes('data-view')).toBe('code');
  });
});
