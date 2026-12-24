/**
 * Templates in the client: the slot editor's rows from a definition and back, and the Artifacts page over a hub in
 * memory with the app's own form and controls: the Templates tab (its cards, pictures and categories), a template used
 * by its form, by the agent, or copied, and an artifact saved as a template and taken off again.
 */
import type { Json } from '@fnloom/core';
import { APP_COMPONENTS, PAGE_HOST, type PageHost, type RunOutcome, type SharedComponents, type SystemClient } from '@fnloom/sdk';
import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineComponent, h, type Component } from 'vue';
import GinForm from '../../../packages/web/src/gin/GinForm.vue';
import UiBanner from '../../../packages/web/src/ui/UiBanner.vue';
import UiButton from '../../../packages/web/src/ui/UiButton.vue';
import UiInput from '../../../packages/web/src/ui/UiInput.vue';
import UiSelect from '../../../packages/web/src/ui/UiSelect.vue';
import UiTextarea from '../../../packages/web/src/ui/UiTextarea.vue';
import type { ArtifactsContract } from '../shared/index.ts';
import LibraryPage from './LibraryPage.vue';
import { previewHost, TEMPLATES, type Held } from './preview/host.ts';
import PictureInput from './PictureInput.vue';
import { draftProblem, draftsOf, filling, formSlots, madeUp, previewOf, sampleSource, slotsOf, startSlots } from './templates.ts';

const slot = (tag: string): Component => defineComponent({ props: ['title', 'emptyTitle', 'empty'], setup(props, { slots }) { return () => h(tag, { 'data-title': String(props['title'] ?? '') }, props['empty'] === true ? String(props['emptyTitle']) : slots['default']?.()); } });
const Markdown = defineComponent((props: { source: string }) => () => h('div', { class: 'md' }, props.source), { props: ['source'] });
/** The page's parts: the app's own where the templates use them, stand-ins for the rest. */
// eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- only the parts these pages draw
const components = {
  Frame: slot('main'), LoadState: slot('section'), Icon: slot('i'), Badge: slot('em'), Image: defineComponent({ props: ['uri'], setup: (props) => () => h('img', { 'data-uri': String(props['uri']) }) }),
  RecordPicker: defineComponent({ props: ['modelValue', 'type'], emits: ['update:modelValue'], setup: (props, { emit }) => () => h('button', { 'data-testid': 'record-picker', 'data-type': String(props['type']), onClick: () => { emit('update:modelValue', ['rec_01JIMG0000000000000000000']); } }) }),
  Markdown, Input: UiInput, Select: UiSelect, Textarea: UiTextarea, Button: UiButton, Banner: UiBanner, Form: GinForm,
} as unknown as SharedComponents;

/** The page at a path over these artifacts. */
async function page(path: string[], options: { query?: Record<string, string>; outcome?: (fn: string, args: Json) => RunOutcome; held?: readonly Held[] } = {}) {
  const made = previewHost(options.held ?? TEMPLATES, components, options.outcome);
  Object.assign(made.query, options.query);
  const host: PageHost = made.host;
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the page starts its runs through its host
  const system = { online: true, send: {}, run: {} } as unknown as SystemClient<ArtifactsContract['defs']>;
  const wrapper = mount(LibraryPage, { props: { page: 'library', path, host, system }, global: { provide: { [APP_COMPONENTS]: components } } });
  await flushPromises();
  return { wrapper, ...made };
}
const text = (wrapper: { get(selector: string): { text(): string } }, id: string): string => wrapper.get(`[data-testid=${id}]`).text();
/** What a row's type picker is set to. */
const Picked = z.object({ modelValue: z.string() });
const INVOICE = TEMPLATES[0]?.id ?? '';
const LETTER = TEMPLATES.at(-1)?.id ?? '';
const WRITTEN = { artifact: { id: 'rec_01JNEW0000000000000000000', version: 2 }, check: { ok: true, errors: 0, warnings: 0, problems: [] } };

describe('slot rows', () => {
  it('reads a definition and writes it back as it was, limits and defaults kept', () => {
    const slots = {
      name: 'obj',
      props: {
        a: { docs: 'The a', type: { name: 'text', options: { maxLength: 5 } }, default: { kind: 'new', type: { name: 'text' }, value: 'x' } }, b: { type: { name: 'optional', generic: { T: { name: 'artifacts/Money' } } } },
        c: { type: { name: 'enum', generic: { V: { name: 'text' } }, options: { values: { low: 'Low', high: 'High' } } } }, d: { type: { name: 'list', generic: { V: { name: 'obj', props: { e: { type: { name: 'num' } } } } }, options: { minLength: 1 } } },
        f: { type: { name: 'list', generic: { V: { name: 'text' } } } }, g: { type: { name: 'obj', props: { h: { type: { name: 'any' } } } } },
      },
    };
    const rows = draftsOf(slots);
    expect(rows.map((row) => [row.name, row.type, row.required])).toEqual([['a', 'text', true], ['b', 'money', false], ['c', 'enum', true], ['d', 'list', true], ['f', 'texts', true], ['g', 'obj', true]]);
    expect(rows[2]?.options).toBe('Low, High');
    expect(slotsOf(rows)).toEqual(slots);
    const changed = slotsOf(rows.map((row) => (row.name === 'a' ? { ...row, type: 'long' as const, label: '' } : row.name === 'c' ? { ...row, options: 'One, Two , One' } : row)));
    expect(changed['props']).toMatchObject({ a: { type: { name: 'hub/LongText' } }, c: { type: { options: { values: { One: 'One', Two: 'Two' } } } } });
    expect(changed['props']).not.toHaveProperty('a.default');
    expect(draftsOf(undefined)).toEqual([]);
  });

  it('reads and writes sample values, and keeps the ones it has no field for', () => {
    const slots = { name: 'obj', props: { who: { type: { name: 'text' } }, due: { type: { name: 'date' } }, fee: { type: { name: 'artifacts/Money' } }, tags: { type: { name: 'list', generic: { V: { name: 'text' } } } }, data: { type: { name: 'any' } },
      items: { type: { name: 'list', generic: { V: { name: 'obj', props: { name: { type: { name: 'text' } }, qty: { type: { name: 'num' } } } } } } } } };
    const had = { who: 'Ada', fee: 12.5, tags: ['a', 'b'], data: { x: 1 }, items: [{ name: 'One', qty: 1 }, { name: 'Two' }], gone: 1 };
    const rows = draftsOf(slots, had);
    expect(rows.map((row) => row.sample)).toEqual(['Ada', '', '12.5', 'a, b', '', '']);
    const { gone: _gone, ...kept } = had;
    expect(previewOf(rows, had)).toEqual(kept);
    const set = (name: string, sample: string) => rows.map((row) => (row.name === name ? { ...row, sample } : row));
    expect(previewOf(set('due', '2026-03-01'), had)).toMatchObject({ due: '2026-03-01' });
    expect(previewOf(set('who', ''), had)).not.toHaveProperty('who');
    expect(previewOf(rows.map((row) => (row.name === 'items' ? { ...row, fields: row.fields.map((field) => ({ ...field, sample: field.name === 'qty' ? '3' : field.sample })) } : row)), had)).toMatchObject({ items: [{ name: 'One', qty: 3 }, { name: 'Two' }] });
    expect(draftProblem(set('due', 'soon'))).toContain('date like 2026-03-01');
    expect(draftProblem(set('fee', 'much'))).toContain('number');
    expect(previewOf(draftsOf(slots), undefined)).toBeUndefined();
    expect(rows.slice(0, 3).map(madeUp)).toEqual(['Who', '2026-01-15', '100']);
  });

  it('says what stops a save', () => {
    const [row] = draftsOf({ name: 'obj', props: { a: { type: { name: 'text' } } } });
    if (row === undefined) { throw new Error('no row'); }
    expect(draftProblem([row])).toBe('');
    expect(draftProblem([{ ...row, type: 'enum' }])).toContain('choices');
    expect(draftProblem([{ ...row, type: 'list' }])).toContain('no slots of its own');
    expect(draftProblem([{ ...row, type: 'obj', fields: [{ ...row, name: 'b', type: 'enum' }] }])).toContain('a.b');
  });

  it('shows a template with its sample values, and knows who fills it', () => {
    expect(sampleSource({ kind: 'document', template: { uses: 'both', slots: { name: 'obj', props: { who: { type: { name: 'text' } } } }, preview: { who: 'Ada' } } }, 'Hi {{who}}')).toBe('Hi Ada');
    expect(sampleSource({ kind: 'document' }, 'Hi {{who}}')).toBe('Hi {{who}}');
    expect(filling({ uses: 'both' })).toEqual({ form: false, formFirst: false });
    expect(filling({ uses: 'both', slots: { name: 'obj', props: { a: { type: { name: 'optional', generic: { T: { name: 'text' } } } } } } })).toEqual({ form: true, formFirst: false });
    expect(Object.keys(slotsOf(draftsOf(startSlots({ kind: 'document', source: '{{a}} {{b}}' })))['props'] ?? {})).toEqual(['a', 'b']);
  });
});

describe('the Templates tab', () => {
  it('shows each template as it looks filled, by category, and opens one to use', async () => {
    const { wrapper, query, went } = await page([], { query: { library: 'templates' } });
    const cards = wrapper.findAll('[data-testid=template-card]');
    expect(cards.map((card) => card.get('.name').text())).toEqual(['Client invoice', 'Project pitch', 'Quote', 'Approval flow', 'Weekly report', 'Event page']);
    expect(cards[0]?.get('.md').text()).toContain('# Invoice for Acme Ltd');
    expect(cards[0]?.get('.md').text()).toContain('| Design | 12 | \\$1,200.00 |');
    expect(cards[2]?.get('img').attributes('data-uri')).toBe('hub://resources/preview/sheet.png');
    expect(cards[3]?.get('.md').text()).toContain('A[Team asks]');
    expect(cards[5]?.text()).toContain('Shared');
    await wrapper.get('[data-testid=template-category-invoice]').trigger('click');
    expect(query['category']).toBe('invoice');
    expect(wrapper.findAll('[data-testid=template-card]')).toHaveLength(2);
    await wrapper.get('[data-testid=artifacts-kind-deck]').trigger('click');
    await flushPromises();
    expect(wrapper.findAll('[data-testid=template-card] .name').map((name) => name.text())).toEqual(['Project pitch']);
    await wrapper.get('[data-testid=template-card]').trigger('click');
    expect(went).toEqual([{ page: 'library', path: ['use', 'rec_01JTPL0000000000000000002'] }]);
  });

  it('says how to get one when there are none', async () => {
    const { wrapper } = await page([], { query: { library: 'templates' }, held: [] });
    expect(wrapper.text()).toContain('No templates yet');
  });
});

describe('using a template', () => {
  it('makes one from the form of its slots, and says why when it is refused', async () => {
    const outcomes: RunOutcome[] = [{ ok: false, problem: 'due is wrong.' }, { ok: true, output: WRITTEN }];
    const { wrapper, ran, went, notes } = await page(['use', INVOICE], { outcome: () => outcomes.shift() ?? { ok: true, output: null } });
    expect(wrapper.text()).toContain('Rather not fill this in?');
    expect(wrapper.get('.look').text()).toContain('Keep the note to two sentences');
    const form = wrapper.get('[data-testid=gin-form]');
    expect(form.text()).toContain('Who it is for');
    expect(wrapper.get('[data-testid=gin-submit]').attributes('disabled')).toBeDefined();
    const [name, due] = form.findAll('input');
    await name?.setValue('Acme');
    await due?.setValue('2026-03-01');
    await wrapper.get('.fill input').setValue('March invoice');
    await form.trigger('submit');
    await flushPromises();
    expect(ran).toEqual([{ fn: 'artifacts/from_template', args: { template: INVOICE, title: 'March invoice', fill: 'values', values: { client: { name: 'Acme' }, due: '2026-03-01', items: [] } } }]);
    expect(text(wrapper, 'template-problem')).toContain('due is wrong.');
    await form.trigger('submit');
    await flushPromises();
    expect(went).toEqual([{ page: 'library', path: ['rec_01JNEW0000000000000000000'] }]);
    expect(notes).toEqual(['Made']);
  });

  it('starts a chat for the agent to write it, first when nothing must be given, or copies it', async () => {
    const report = 'rec_01JTPL0000000000000000006';
    const { wrapper, chats, ran } = await page(['use', report], { outcome: () => ({ ok: true, output: WRITTEN }) });
    expect(wrapper.find('[data-testid=gin-form]').exists()).toBe(false);
    expect(wrapper.text()).toContain('The agent writes it with you');
    await wrapper.get('[data-testid=template-agent]').trigger('click');
    await flushPromises();
    expect(chats).toEqual([{ title: 'Weekly report', run: { fn: 'artifacts/from_template', args: { template: report, title: 'Weekly report', fill: 'model' } } }]);
    await wrapper.get('[data-testid=template-copy]').trigger('click');
    await flushPromises();
    expect(ran[0]?.args).toMatchObject({ fill: 'values', values: {} });
  });

  it('says when it is gone or no longer a template', async () => {
    expect((await page(['use', LETTER])).wrapper.text()).toContain('no longer a template');
    expect((await page(['use', 'rec_01JNONE000000000000000000'])).wrapper.text()).toContain('gone');
  });
});

describe('using a look', () => {
  const RAN = { ...WRITTEN, applied: ['type', 'colors'], skipped: ['logo: it has none, so yours stays'] };
  it('puts a template\'s look on the open document, the words untouched, and takes it off again', async () => {
    const { wrapper, ran, query, notes } = await page([LETTER], { outcome: (fn) => (fn === 'artifacts/apply_look' ? { ok: true, output: RAN } : { ok: true, output: null }) });
    await wrapper.get('[data-testid=artifact-use-look]').trigger('click');
    expect(query['look']).toBe('pick');
    await flushPromises();
    const choices = wrapper.findAll('[data-testid=look-choice]');
    expect(choices.map((choice) => choice.get('.name').text())).toEqual(['Client invoice', 'Weekly report']);
    await choices[0]?.trigger('click');
    await flushPromises();
    expect(ran).toEqual([{ fn: 'artifacts/apply_look', args: { id: LETTER, from: INVOICE, expect: 1 } }]);
    expect(text(wrapper, 'look-put')).toMatch(/look of Client invoice now.*logo: it has none/s);
    await wrapper.get('[data-testid=look-undo]').trigger('click');
    await flushPromises();
    expect(ran.at(-1)).toEqual({ fn: 'artifacts/revert', args: { id: LETTER, version: 1 } });
    expect(notes).toEqual(['Taken off']);
    expect(wrapper.find('[data-testid=look-put]').exists()).toBe(false);
    await wrapper.get('[data-testid=look-close]').trigger('click');
    expect(query['look']).toBe('');
  });

  it('says why one didn\'t go on, and isn\'t offered where a look means nothing', async () => {
    const { wrapper } = await page([LETTER], { query: { look: 'pick' }, outcome: () => ({ ok: false, problem: 'It changed since.' }) });
    await wrapper.get('[data-testid=look-choice]').trigger('click');
    await flushPromises();
    expect(text(wrapper, 'look-problem')).toContain('It changed since.');
    for (const id of ['rec_01JTPL0000000000000000004', 'rec_01JTPL0000000000000000005']) { expect((await page([id])).wrapper.find('[data-testid=artifact-use-look]').exists()).toBe(false); }
  });
});

describe('the picture input', () => {
  const input = (modelValue: string | undefined, hosted: boolean, readonly = false) => mount(PictureInput, { props: { modelValue, problems: [], readonly }, global: { provide: { [APP_COMPONENTS]: components, ...(hosted ? { [PAGE_HOST]: previewHost([], components).host } : {}) } } });
  it('takes one of the person\'s images, an address, or nothing', async () => {
    const wrapper = input('hub://resources/uploads/a.png', true);
    await flushPromises();
    expect(wrapper.get('img').attributes('data-uri')).toBe('hub://resources/uploads/a.png');
    await wrapper.get('[data-testid=picture-images]').trigger('click');
    expect(wrapper.get('[data-testid=record-picker]').attributes('data-type')).toBe('images/Image');
    await wrapper.get('[data-testid=record-picker]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid=picture-address]').trigger('click');
    await wrapper.get('[data-testid=picture-typed] input').setValue(' hub://resources/uploads/b.png ');
    await wrapper.get('[data-testid=picture-remove]').trigger('click');
    expect(wrapper.emitted('update:modelValue')).toEqual([['images:rec_01JIMG0000000000000000000'], ['hub://resources/uploads/b.png'], [undefined]]);
  });

  it('says why a file is no picture, asks only for the address without a page, and shows it alone to read', async () => {
    const wrapper = input(undefined, true);
    const file = wrapper.get<HTMLInputElement>('[data-testid=picture-file]');
    Object.defineProperty(file.element, 'files', { value: [new File(['x'], 'a.pdf', { type: 'application/pdf' })] });
    await file.trigger('change');
    expect(wrapper.get('[data-testid=picture-problem]').text()).toContain('PNG');
    const bare = input('', false);
    expect(bare.find('[data-testid=picture-upload]').exists()).toBe(false);
    expect(bare.find('[data-testid=picture-typed]').exists()).toBe(true);
    expect(input('hub://resources/uploads/a.png', false, true).text()).toBe('hub://resources/uploads/a.png');
  });
});

describe('saving as a template', () => {
  it('finds the slots, takes their types and words, and keeps them', async () => {
    const { wrapper, ran, query, notes } = await page([LETTER], { outcome: () => ({ ok: true, output: { ...WRITTEN, slots: [] } }) });
    await wrapper.get('[data-testid=artifact-save-template]').trigger('click');
    expect(query['template']).toBe('edit');
    const rows = wrapper.findAll('[data-testid=slot-row]');
    expect(rows.map((row) => [row.attributes('data-slot'), Picked.parse(row.getComponent({ name: 'UiSelect' }).props()).modelValue])).toEqual([
      ['name', 'text'], ['start', 'date'], ['manager', 'obj'], ['manager.name', 'text'], ['sessions', 'list'], ['sessions.title', 'text'], ['sessions.time', 'text'], ['parking', 'bool'], ['fee', 'money'],
    ]);
    await rows[0]?.get('.asks input').setValue('Who joins');
    await rows[0]?.get('.sample input').setValue('Bea');
    await rows[8]?.get('select').setValue('enum');
    expect(wrapper.get('[role=alert]').text()).toContain('fee its choices');
    expect(wrapper.get('[data-testid=template-save]').attributes('disabled')).toBeDefined();
    await wrapper.get('.options input').setValue('10, 20');
    await wrapper.get('[data-slot="sessions.time"] input[type=checkbox]').setValue(false);
    await wrapper.get('[data-slot=parking] .out').trigger('click');
    expect(text(wrapper, 'template-open-slots')).toContain('parking');
    await wrapper.get('.editor textarea').setValue('Be warm.');
    await wrapper.get('.pair input').setValue(' Letter ');
    await wrapper.get('[data-testid=template-save]').trigger('click');
    await flushPromises();
    expect(ran[0]).toMatchObject({
      fn: 'artifacts/template_set',
      args: {
        id: LETTER, expect: 1,
        template: {
          uses: 'both', guide: 'Be warm.', category: 'letter', preview: { name: 'Bea' },
          slots: { props: { name: { docs: 'Who joins', type: { name: 'text' } }, fee: { type: { name: 'enum' } }, sessions: { type: { generic: { V: { props: { time: { type: { name: 'optional' } } } } } } } } },
        },
      },
    });
    expect(JSON.stringify(ran[0]?.args)).not.toContain('parking');
    expect(query['template']).toBe('');
    expect(notes).toEqual(['Saved as a template']);
  });

  it('asks for slots in plain words, keeping what the template says of them', () => {
    const money = { name: 'artifacts/Money' };
    const text = { type: { name: 'text' } };
    expect(formSlots({ name: 'obj', props: {
      fee: { type: { name: 'optional', generic: { T: money } } }, price: { docs: 'What it costs', type: money }, who: text,
      rows: { type: { name: 'list', generic: { V: { name: 'obj', props: { photo: { type: { name: 'artifacts/Picture' } } } } } } },
    } })).toEqual({ name: 'obj', props: {
      fee: { docs: 'An amount, such as 1200.50.', type: { name: 'optional', generic: { T: money } } }, price: { docs: 'What it costs', type: money }, who: text,
      rows: { type: { name: 'list', generic: { V: { name: 'obj', props: { photo: { docs: 'The picture shown there.', type: { name: 'artifacts/Picture' } } } } } } },
    } });
    expect(formSlots(undefined)).toBeUndefined();
  });

  it('shows a template with sample values, uses it, and stops it being one', async () => {
    const { wrapper, ran, went } = await page([INVOICE], { query: { template: 'edit' }, outcome: () => ({ ok: true, output: WRITTEN }) });
    expect(text(wrapper, 'artifact-view')).toContain('Invoice for Acme Ltd');
    expect(wrapper.get<HTMLTextAreaElement>('[data-testid=artifact-source]').element.value).toContain('{{client.name}}');
    await wrapper.get('[data-testid=artifact-use]').trigger('click');
    expect(went).toEqual([{ page: 'library', path: ['use', INVOICE] }]);
    await wrapper.get('[data-testid=template-stop]').trigger('click');
    await flushPromises();
    expect(ran[0]?.args).toEqual({ id: INVOICE, template: null, expect: 1 });
  });
});
