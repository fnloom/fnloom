/**
 * A widget's chip row (moved here from the web app with the widget contract): the args a chip set runs with (relative
 * dates resolved, "Any" left out or sent as null), and the row itself above the app's result view, staging chip values
 * and applying them together through the view's `controls` slot; a preset runs at once; the request "Make a widget"
 * asks the agent with.
 */
import { Json, QualifiedName } from '@fnloom/core';
import { APP_COMPONENTS, type ResultControls, type SharedComponents } from '@fnloom/sdk';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import { defineComponent, h, type Component } from 'vue';
import { SAMPLE_PAGED_WIDGET } from '../../../packages/web/src/data/test/samples.ts';
import { WidgetResult } from '../shared/spec.ts';
import ChipRow from './ChipRow.vue';
import { ChipState, chipArgs, saveWidgetRequest, type ChipClock } from './chips.ts';

const CLOCK: ChipClock = { now: () => new Date('2026-11-13T10:00:00Z'), zone: () => 'UTC' };
const PAGED = WidgetResult.parse(SAMPLE_PAGED_WIDGET);

/** The result view's controls slot over the paged widget, recording each run it is asked for. */
function fakeView(): { view: ResultControls; runs: Array<Readonly<Record<string, Json>>> } {
  const runs: Array<Readonly<Record<string, Json>>> = [];
  return { runs, view: { value: Json.parse(PAGED), args: { status: 'open' }, busy: false, editable: true, run: (args) => { runs.push(args); return Promise.resolve(true); } } };
}

const slot = (tag: string): Component => defineComponent({ setup(_, { slots }) { return () => h(tag, slots['default']?.()); } });
/** The app's popover as a stand-in: its content while open. */
const Popover: Component = defineComponent({ props: ['open', 'anchor', 'label'], setup(props, { slots }) { return () => (props['open'] === true ? h('div', { role: 'dialog' }, slots['default']?.()) : null); } });
const components: SharedComponents = {
  Frame: slot('main'), LoadState: slot('section'), Icon: slot('i'), Badge: slot('em'), Input: slot('div'), Markdown: slot('div'), Empty: slot('div'), Reasoning: slot('div'),
  Typing: slot('div'), ResourceViewer: slot('div'), ValueEditor: slot('div'), DataView: slot('div'), Select: slot('div'), Textarea: slot('div'), Dialog: slot('div'), Popover, Form: slot('form'),
  Banner: slot('div'), Skeleton: slot('div'), Approval: slot('div'), Conversation: slot('div'), Composer: slot('div'), Image: slot('span'), ImageMarkup: slot('div'), RecordPicker: slot('div'), Events: slot('div'), Sharing: slot('div'), FnPill: slot('span'),
  Button: defineComponent({ props: ['disabled', 'loading'], emits: ['click'], setup(props, { slots, emit }) { return () => h('button', { disabled: props['disabled'] === true, onClick: () => { emit('click'); } }, slots['default']?.()); } }),
};

afterEach(() => { document.body.innerHTML = ''; });

describe('the chip row', () => {
  it('runs chips with staged values, resolving relative dates, leaving out "Any" and a default kept relative', () => {
    const controls = PAGED.controls;
    expect(chipArgs(controls, {}, CLOCK.now(), 'UTC')).toEqual({ status: 'open' });
    expect(chipArgs(controls, { status: null, since: { relative: 'startOf(month)' }, owner: { literal: 'Sam' } }, CLOCK.now(), 'UTC')).toEqual({ since: '2026-11-01', owner: 'Sam' });
    // a chip the widget fills from its default sends "Any" as null, so the default doesn't come back
    const defaulted = controls.map((control) => (control.arg === 'status' ? { ...control, defaulted: true } : control));
    expect(chipArgs(defaulted, { status: null }, CLOCK.now(), 'UTC')).toEqual({ status: null });
  });

  it('stages chip values and applies them together through the view; a preset runs at once', async () => {
    const fake = fakeView();
    const state = new ChipState(() => fake.view, CLOCK);
    state.stage('status', { literal: 'done' });
    expect(state.dirty.value).toBe(true);
    expect(fake.runs).toEqual([]);
    expect(await state.apply()).toBe(true);
    expect(fake.runs).toEqual([{ status: 'done' }]);
    expect(state.dirty.value).toBe(false);
    const [, done] = PAGED.presets;
    if (done !== undefined) { await state.preset(done); }
    expect(fake.runs.at(-1)).toEqual({ status: 'done' });
  });

  it('draws the row above the result view, picks from a chip\'s popover and applies', async () => {
    const fake = fakeView();
    const wrapper = mount(ChipRow, { attachTo: document.body, props: { view: fake.view }, global: { provide: { [APP_COMPONENTS]: components } } });
    const chips = wrapper.findAll('[data-testid=widget-chip]');
    expect(chips.map((c) => c.text())).toEqual(['StatusOpen', 'OwnerAny', 'Since7 days ago']);
    await chips[0]?.trigger('click');
    const done = wrapper.findAll('[data-testid=widget-chip-choice]').find((b) => b.text().includes('Done'));
    await done?.trigger('click');
    expect(wrapper.get('[data-testid=widget-chip][data-arg=status]').text()).toContain('Done');
    await wrapper.get('[data-testid=widget-apply]').trigger('click');
    await flushPromises();
    expect(fake.runs).toEqual([{ status: 'done' }]);
    await wrapper.findAll('[data-testid=widget-preset]')[1]?.trigger('click');
    await flushPromises();
    expect(fake.runs).toHaveLength(2);
    // a plain table's level (a drill) has no chips
    await wrapper.setProps({ view: { ...fake.view, value: Json.parse({ columns: [], rows: [], offset: 0, truncated: false, sort: [] }) } });
    expect(wrapper.find('[data-testid=widget-chips]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('asks the agent to make a widget from a plain result\'s fn and args', () => {
    expect(saveWidgetRequest(QualifiedName.parse('db/notes'), { status: 'open' })).toBe('Make a widget from db/notes with {"status":"open"} that I can open again (use widgets/make_widget). Keep controls for its arguments and the visuals that fit.');
  });
});
