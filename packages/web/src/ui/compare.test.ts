/** The before/after slider (`UiImageCompare`): its keyboard and pointer rules, and the handle a person drives. */
import { mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import { nextTick } from 'vue';
import UiImageCompare from './UiImageCompare.vue';
import { compareAt, compareKey, COMPARE_PAGE, COMPARE_STEP } from './compare.ts';

afterEach(() => { document.body.innerHTML = ''; });

describe('the compare rules', () => {
  it('moves by a step with the arrows (a page with Shift), a page with Page Up/Down, to the ends with Home and End, inside 0–100', () => {
    expect(compareKey(50, 'ArrowRight')).toBe(50 + COMPARE_STEP);
    expect(compareKey(50, 'ArrowUp')).toBe(50 + COMPARE_STEP);
    expect(compareKey(50, 'ArrowLeft')).toBe(50 - COMPARE_STEP);
    expect(compareKey(50, 'ArrowDown')).toBe(50 - COMPARE_STEP);
    expect(compareKey(50, 'ArrowLeft', true)).toBe(50 - COMPARE_PAGE);
    expect(compareKey(50, 'PageUp')).toBe(50 + COMPARE_PAGE);
    expect(compareKey(50, 'PageDown')).toBe(50 - COMPARE_PAGE);
    expect(compareKey(50, 'Home')).toBe(0);
    expect(compareKey(50, 'End')).toBe(100);
    expect(compareKey(98, 'ArrowRight')).toBe(100);
    expect(compareKey(2, 'PageDown')).toBe(0);
    expect(compareKey(50, 'Enter')).toBeUndefined();
  });

  it('puts the divider under the pointer, kept inside the box', () => {
    expect(compareAt(150, 100, 200)).toBe(25);
    expect(compareAt(50, 100, 200)).toBe(0);
    expect(compareAt(400, 100, 200)).toBe(100);
    expect(compareAt(10, 0, 0)).toBe(50);
  });
});

describe('UiImageCompare', () => {
  it('is a slider a person drives with the keyboard, labelled with both pictures', async () => {
    const wrapper = mount(UiImageCompare, { props: { before: 'https://example.com/a.png', after: 'https://example.com/b.png', beforeLabel: 'Now', afterLabel: 'Proposed', caption: 'The new header' } });
    const handle = wrapper.get('[data-testid="image-compare-handle"]');
    expect(handle.attributes()).toMatchObject({ role: 'slider', 'aria-valuenow': '50', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-label': 'Compare Now and Proposed' });
    await handle.trigger('keydown', { key: 'ArrowRight' });
    expect(handle.attributes('aria-valuenow')).toBe(String(50 + COMPARE_STEP));
    await handle.trigger('keydown', { key: 'Home' });
    expect(handle.attributes('aria-valuenow')).toBe('0');
    await handle.trigger('keydown', { key: 'PageUp' });
    expect(handle.attributes('aria-valuenow')).toBe(String(COMPARE_PAGE));
    // a key it doesn't take changes nothing
    await handle.trigger('keydown', { key: 'a' });
    expect(handle.attributes('aria-valuenow')).toBe(String(COMPARE_PAGE));
    await nextTick();
    expect(wrapper.get('.frame').attributes('style')).toContain(`--at: ${String(COMPARE_PAGE)}%`);
    expect(wrapper.text()).toContain('The new header');
    expect(wrapper.findAll('img').map((img) => img.attributes('alt'))).toEqual(['Proposed', 'Now']);
  });
});
