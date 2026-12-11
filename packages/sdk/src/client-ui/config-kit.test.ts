/**
 * The config kit: problems by field path, changes counted as people see them, absolute paths and words for a relative
 * one, units; and its parts drawn with the app's stand-ins: a kept secret replaced and kept again, a list's rows added,
 * moved and removed, the folder picker refusing a relative path, checking a typed one and browsing through the
 * system, a check's outcome and its chip's words, the people picker keeping ids, and the page's footer saying what is
 * unsaved, saving through the page's host, and saving a first run's empty config when it already fits.
 */
import { SECRET_KEPT, type Json } from '@fnloom/core';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, reactive, ref } from 'vue';
import { CONFIG_HOST, type ConfigHost } from '../client.ts';
import {
  bestUnit, checkChip, countChanges, DURATION_UNITS, isAbsolutePath, mergeProblems, pathProblem, problemAt, problemsByPath, storedOf, unitWords, type FolderList,
} from './config-kit.ts';
import ConfigCheck from './ConfigCheck.vue';
import ConfigList from './ConfigList.vue';
import ConfigNumber from './ConfigNumber.vue';
import ConfigPage from './ConfigPage.vue';
import ConfigPathPicker from './ConfigPathPicker.vue';
import ConfigPeople from './ConfigPeople.vue';
import ConfigSecret from './ConfigSecret.vue';
import ConfigSync from './ConfigSync.vue';
import ConfigText from './ConfigText.vue';
import { fakeHost, fakeHub } from './testing.ts';

afterEach(() => { document.body.innerHTML = ''; });
const { provide } = fakeHost({ hub: fakeHub({}).hub, system: 'fs', page: 'config' });
const global = { provide };

describe('the config kit’s logic', () => {
  it('keys problems by field path, however the path is written', () => {
    const problems = problemsByPath(['roots[0].path: must be absolute', 'roots.0.name: Required.', 'Something about the whole config']);
    expect(problems).toEqual({ 'roots.0.path': ['must be absolute'], 'roots.0.name': ['Required.'], '': ['Something about the whole config'] });
    expect(problemAt(mergeProblems({ 'roots.0.path': ['Type the full path.'] }, problems), 'roots[0].path')).toBe('Type the full path.');
  });

  it('counts the fields that differ, a list row at a time', () => {
    expect(countChanges({ a: 1, list: [{ x: 1 }] }, { a: 1, list: [{ x: 1 }] })).toBe(0);
    expect(countChanges({ a: 1, list: [{ x: 1 }] }, { a: 2, list: [{ x: 2, y: 3 }, { x: 4 }] })).toBe(3);
    expect(countChanges(undefined, { roots: [], name: 'n' })).toBe(1);
  });

  it('takes only full paths, and says what is wrong with the rest', () => {
    for (const path of ['/home/ada', 'C:\\Users\\ada', 'D:/work', '\\\\server\\share']) { expect(isAbsolutePath(path)).toBe(true); }
    for (const path of ['test', './x', 'notes/a', '~/x', 'C:x']) { expect(isAbsolutePath(path)).toBe(false); }
    expect(pathProblem('test')).toContain('is a relative path');
    expect(pathProblem('~/notes')).toContain('~ isn’t expanded');
    expect(pathProblem('')).toBe('Pick a folder, or type its full path.');
    expect(pathProblem('', { required: false })).toBe('');
  });

  it('words a check’s chip: the outcome’s own, else the button’s, else the status’s', () => {
    expect(checkChip({ ok: true, title: 'ran' })).toEqual({ status: 'connected', label: '' });
    expect(checkChip({ ok: true, title: 'ran' }, { success: 'Works' })).toEqual({ status: 'connected', label: 'Works' });
    expect(checkChip({ ok: false, title: 'no' }, { success: 'Works', failure: 'Failed' })).toEqual({ status: 'error', label: 'Failed' });
    // a status the outcome names keeps its own words
    expect(checkChip({ ok: false, title: 'sign in', status: 'needs-sign-in' }, { failure: 'Failed' })).toEqual({ status: 'needs-sign-in', label: '' });
    expect(checkChip({ ok: true, title: 'x', label: '3 models' }, { success: 'Works' })).toEqual({ status: 'connected', label: '3 models' });
  });

  it('shows a duration in the unit it is whole in, and reads typed amounts back', () => {
    expect(bestUnit(120_000, DURATION_UNITS).value).toBe('min');
    expect(bestUnit(1_500, DURATION_UNITS).value).toBe('ms');
    expect(unitWords(60_000, DURATION_UNITS)).toBe('1 minute');
    expect(unitWords(600_000, DURATION_UNITS)).toBe('10 minutes');
    expect(storedOf('2.5', { value: 's', label: 'seconds', factor: 1_000 })).toBe(2_500);
    expect(storedOf('', { value: 's', label: 'seconds', factor: 1_000 })).toBeUndefined();
    // an amount that may have a fraction (dollars) keeps it
    expect(storedOf('0.1', { value: '', label: '', factor: 1 })).toBe(0);
    expect(storedOf('0.1', { value: '', label: '', factor: 1 }, false)).toBe(0.1);
  });
});

describe('the config kit’s parts', () => {
  it('never shows a kept secret: Replace types a new one, Keep the saved one goes back', async () => {
    const value = ref<string | undefined>(SECRET_KEPT);
    const wrapper = mount(ConfigSecret, { props: { label: 'API key', modelValue: value.value, 'onUpdate:modelValue': (next: string | undefined) => { value.value = next; void wrapper.setProps({ modelValue: next }); } }, global });
    expect(wrapper.find('[data-testid="secret-state"]').text()).toBe('Set');
    expect(wrapper.html()).not.toContain(SECRET_KEPT);
    await wrapper.find('[data-testid="secret-replace"]').trigger('click');
    expect(value.value).toBe('');
    await wrapper.find('[data-testid="secret-input"] input').setValue('sk-new');
    expect(value.value).toBe('sk-new');
    expect(wrapper.find('[data-testid="secret-state"]').text()).toBe('New, unsaved');
    await wrapper.find('[data-testid="secret-keep"]').trigger('click');
    expect(value.value).toBe(SECRET_KEPT);
  });

  it('adds, moves and removes a list’s rows', async () => {
    const items = ref<readonly string[]>(['a', 'b']);
    const wrapper = mount(ConfigList, {
      props: { items: items.value, make: () => 'new', 'onUpdate:items': (next: readonly unknown[]) => { items.value = next as readonly string[]; void wrapper.setProps({ items: next }); } },
      slots: { item: ({ item }: { item: unknown }) => h('span', { class: 'value' }, String(item)) },
      global,
    });
    await wrapper.find('[data-testid="config-list-add"]').trigger('click');
    expect(items.value).toEqual(['a', 'b', 'new']);
    await wrapper.findAll('[data-part="IconButton"]').filter((button) => button.attributes('label') === 'Move row 1 down')[0]?.trigger('click');
    expect(items.value).toEqual(['b', 'a', 'new']);
    await wrapper.findAll('[data-testid="config-list-remove"]')[2]?.trigger('click');
    expect(items.value).toEqual(['b', 'a']);
  });

  it('checks a number against its range in words', async () => {
    const wrapper = mount(ConfigNumber, { props: { label: 'Timeout', modelValue: 120_000, kind: 'duration', min: 1_000 }, global });
    expect(wrapper.find('[data-testid="number-input"]').attributes('data-value')).toBe('"2"');
    await wrapper.find('[data-testid="number-input"] input').setValue('0.5');
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([30_000]);
    await wrapper.find('[data-testid="number-input"] input').setValue('0.001');
    expect(wrapper.find('[data-testid="config-problem"]').text()).toContain('At least 1 second');
  });

  it('refuses a relative folder, checks a full one, and browses through the system', async () => {
    vi.useFakeTimers();
    const check = vi.fn(() => Promise.resolve({ exists: true, folder: true, writable: false }));
    const listings: Record<string, FolderList> = {
      top: { path: null, parent: null, folders: [{ name: 'Home', path: '/home/ada' }] },
      '/home/ada': { path: '/home/ada', parent: '/home', folders: [{ name: 'notes', path: '/home/ada/notes' }] },
    };
    const list = vi.fn((path: string | null) => Promise.resolve(listings[path ?? 'top'] ?? { path, parent: null, folders: [] }));
    const path = ref('test');
    const wrapper = mount(ConfigPathPicker, {
      props: { label: 'Folder', modelValue: path.value, list, check, wantsWrite: true, 'onUpdate:modelValue': (next: string) => { path.value = next; void wrapper.setProps({ modelValue: next }); } },
      global,
    });
    expect(wrapper.find('[data-testid="config-problem"]').text()).toContain('relative path');
    await vi.advanceTimersByTimeAsync(500);
    expect(check).not.toHaveBeenCalled();
    await wrapper.setProps({ modelValue: '/home/ada/notes' });
    await vi.advanceTimersByTimeAsync(500);
    await flushPromises();
    expect(check).toHaveBeenCalledWith('/home/ada/notes');
    expect(wrapper.find('[data-testid="path-check"]').text()).toContain('can’t be written to');
    vi.useRealTimers();
    await wrapper.find('[data-testid="path-browse"]').trigger('click');
    await flushPromises();
    expect(list).toHaveBeenCalledWith('/home/ada/notes');
    await wrapper.setProps({ modelValue: '' });
    await wrapper.find('[data-testid="path-browse"]').trigger('click');
    await flushPromises();
    await wrapper.find('[data-path="/home/ada"]').trigger('click');
    await flushPromises();
    await wrapper.find('[data-testid="path-choose"]').trigger('click');
    expect(path.value).toBe('/home/ada');
  });

  it('runs a check, and says how it went even when it throws', async () => {
    // the app's button stand-in may answer a click more than once, so each step answers the same way whatever the count
    let fails = false;
    const wrapper = mount(ConfigCheck, { props: { run: () => (fails ? Promise.reject(new Error('down')) : Promise.resolve({ ok: true, title: 'Connected as ada' })) }, global });
    await wrapper.find('[data-testid="config-check-run"]').trigger('click');
    await flushPromises();
    expect(wrapper.attributes('data-outcome')).toBe('ok');
    expect(wrapper.find('[data-testid="config-status"]').attributes('data-status')).toBe('connected');
    fails = true;
    await wrapper.find('[data-testid="config-check-run"]').trigger('click');
    await flushPromises();
    expect(wrapper.attributes('data-outcome')).toBe('failed');
    expect(wrapper.find('[data-testid="config-check-outcome"]').text()).toContain('The check failed');
  });

  it('says a sync’s defaults in words, and takes the room each person’s copy may take', () => {
    const options: [string, ...string[]] = ['headers', 'text'];
    const words = { system: 'gmail', service: 'Gmail', items: 'messages', scope: 'label', scopes: 'labels', scopeExamples: ['Inbox'], scopeSource: 'list_labels', backDays: 365, keep: { options, default: 'text', docs: 'What to keep: headers or text.' }, record: 'Email message' };
    const wrapper = mount(ConfigSync, { props: { words, modelValue: 500 }, global });
    const facts = wrapper.find('[data-testid="config-sync-facts"]').text();
    expect(facts).toContain('Off until each person turns it on for their own labels');
    expect(facts).toContain('Copies the past 1 year of messages');
    expect(facts).toContain('Email message records');
    expect(wrapper.find('[data-testid="config-sync-limit"]').exists()).toBe(true);
  });

  it('says its own word when a check isn’t of a connection', async () => {
    const wrapper = mount(ConfigCheck, { props: { run: () => Promise.resolve({ ok: true, title: 'It ran' }), label: 'Run a test program', success: 'Works' }, global });
    await wrapper.find('[data-testid="config-check-run"]').trigger('click');
    await flushPromises();
    const chip = wrapper.find('[data-testid="config-status"]');
    expect(chip.attributes('data-status')).toBe('connected');
    expect(chip.text()).toBe('Works');
  });

  it('picks people with the app’s picker, keeping their ids', async () => {
    const wrapper = mount(ConfigPeople, { props: { modelValue: ['act_ada'], label: 'Made for', kinds: ['person'], max: 1, testid: 'made-for' }, global });
    const picker = wrapper.find('[data-part="People"]');
    expect(picker.attributes('testid')).toBe('made-for-picker');
    expect(picker.attributes('data-value')).toBe('["act_ada"]');
    expect(picker.attributes('placeholder')).toBe('Search for a person');
  });

  it('says what is unsaved and what stops saving, and saves through the page', async () => {
    const saves: Json[] = [];
    const claimed = vi.fn(() => () => undefined);
    const saved: Json = { roots: [] };
    const draft: Json = { roots: [{ path: '/x' }] };
    const problems: string[] = [];
    const host: { -readonly [K in keyof ConfigHost]: ConfigHost[K] } = reactive({
      saved, draft, problems, busy: false,
      save: () => { saves.push(host.draft ?? null); }, revert: () => { host.draft = host.saved; }, claimSave: claimed,
    });
    const Page = defineComponent({ props: { problems: { type: Object, default: () => ({}) } }, setup: (p) => () => h(ConfigPage, { problems: p.problems }) });
    const wrapper = mount(Page, { global: { provide: { ...provide, [CONFIG_HOST]: host } } });
    expect(claimed).toHaveBeenCalledTimes(1);
    expect(wrapper.find('[data-testid="config-footer-status"]').text()).toBe('1 unsaved change');
    await wrapper.find('[data-testid="config-save"]').trigger('click');
    expect(saves.at(-1)).toEqual({ roots: [{ path: '/x' }] });
    await wrapper.setProps({ problems: { 'roots.0.path': ['Type the full path.'] } });
    expect(wrapper.find('[data-testid="config-footer-status"]').text()).toBe('1 problem to fix');
    expect(wrapper.find('[data-testid="config-save"]').attributes('data-value')).toBeUndefined();
    await wrapper.find('[data-testid="config-footer-status"]').trigger('click');
    expect(wrapper.find('[data-testid="config-footer-problems"]').text()).toBe('Type the full path.');
    await wrapper.setProps({ problems: {} });
    await wrapper.find('[data-testid="config-discard"]').trigger('click');
    expect(wrapper.find('[data-testid="config-footer-status"]').text()).toBe('All changes saved');
  });

  it('holds a first run’s field problems back until the field is typed in or Save is pressed', async () => {
    const saves: Json[] = [];
    const host: { -readonly [K in keyof ConfigHost]: ConfigHost[K] } = reactive({
      saved: undefined, draft: undefined, problems: [], busy: false, blank: undefined,
      save: () => { saves.push(host.draft ?? null); }, revert: () => undefined, claimSave: () => () => undefined,
    });
    const name = ref('');
    const Page = defineComponent({
      setup: () => () => h(ConfigPage, { problems: name.value === '' ? { label: ['Give it a name.'] } : {} }, {
        default: () => [
          h(ConfigText, { label: 'Name', modelValue: name.value, problem: name.value === '' ? 'Give it a name.' : '', 'onUpdate:modelValue': (next: string) => { name.value = next; } }),
          h(ConfigText, { label: 'Other', modelValue: '', problem: 'Not this one yet.' }),
        ],
      }),
    });
    const wrapper = mount(Page, { global: { provide: { ...provide, [CONFIG_HOST]: host } } });
    // a fresh page isn't red: the fields hold their problems back, and Save is there to show them
    expect(wrapper.findAll('[data-part="Input"]').map((input) => input.attributes('error') ?? '')).toEqual(['', '']);
    expect(wrapper.find('[data-testid="config-footer-status"]').text()).toBe('Not set up yet');
    expect(wrapper.find('[data-testid="config-save"]').attributes('disabled')).toBe('false');
    await wrapper.find('[data-testid="config-save"]').trigger('click');
    expect(saves).toEqual([]);
    expect(wrapper.find('[data-testid="config-footer-problems"]').text()).toContain('Give it a name.');
    expect(wrapper.findAll('[data-part="Input"]').map((input) => input.attributes('error'))).toEqual(['Give it a name.', 'Not this one yet.']);
  });

  it('says what the page still recommends when a first run is ready to save', async () => {
    const host: { -readonly [K in keyof ConfigHost]: ConfigHost[K] } = reactive({
      saved: undefined, draft: undefined, problems: [], busy: false, blank: {}, save: () => undefined, revert: () => undefined, claimSave: () => () => undefined,
    });
    const wrapper = mount(ConfigPage, { props: { recommend: 'search needs a key' }, global: { provide: { ...provide, [CONFIG_HOST]: host } } });
    expect(wrapper.find('[data-testid="config-footer-status"]').text()).toBe('Ready to save · search needs a key');
  });

  it('saves a first run’s empty config as it stands when it already fits, with nothing handed back', async () => {
    const saves: Json[] = [];
    const host: { -readonly [K in keyof ConfigHost]: ConfigHost[K] } = reactive({
      saved: undefined, draft: undefined, problems: [], busy: false, blank: undefined,
      save: () => { saves.push(host.draft ?? host.blank ?? null); }, revert: () => undefined, claimSave: () => () => undefined,
    });
    const wrapper = mount(ConfigPage, { global: { provide: { ...provide, [CONFIG_HOST]: host } } });
    // nothing fits yet: not set up, and Save waits
    expect(wrapper.find('[data-testid="config-footer-status"]').text()).toBe('Not set up yet');
    expect(wrapper.find('[data-testid="config-save"]').attributes('disabled')).toBe('true');
    host.blank = {};
    await flushPromises();
    expect(wrapper.find('[data-testid="config-footer-status"]').text()).toBe('Ready to save as it is');
    expect(wrapper.find('[data-testid="config-save"]').attributes('disabled')).toBe('false');
    await wrapper.find('[data-testid="config-save"]').trigger('click');
    expect(saves.at(-1)).toEqual({});
  });
});
