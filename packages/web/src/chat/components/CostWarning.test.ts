import { mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import CostWarning from './CostWarning.vue';

afterEach(() => { document.body.innerHTML = ''; });

const DETAILS = ['About $0.13 for one model request; fn calls in the turn make more', 'Model: claude-opus-5-5', 'Input: 182,400 tokens, 180,000 of them cached'];

describe('CostWarning', () => {
  it('says the warning, shows its details as a tooltip and on a tap, and is dismissed by its ×', async () => {
    const pill = mount(CostWarning, { props: { warning: { text: 'This request may be above the $0.10 threshold', details: DETAILS } } });
    const words = pill.get('[data-testid=cost-warning-text]');
    expect(words.text()).toBe('This request may be above the $0.10 threshold');
    expect(words.attributes('title')).toBe(DETAILS.join('\n'));
    expect(pill.find('[data-testid=cost-warning-details]').exists()).toBe(false);
    await words.trigger('click');
    expect(pill.get('[data-testid=cost-warning-details]').findAll('li').map((li) => li.text())).toEqual(DETAILS);
    await pill.get('[data-testid=cost-warning-dismiss]').trigger('click');
    expect(pill.emitted('dismiss')).toHaveLength(1);
  });

  it('has nothing to open for someone shown no figures', () => {
    const pill = mount(CostWarning, { props: { warning: { text: 'This request may be above the cost threshold', details: [] } } });
    expect(pill.get('[data-testid=cost-warning-text]').element.tagName).toBe('SPAN');
  });
});
