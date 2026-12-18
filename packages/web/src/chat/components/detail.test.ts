/**
 * The chat's Detail levels (`core/chat-settings.ts`) as the web draws them: the Dense line's summary from runs, Dense
 * streaming in place with nothing moving, the older "Hide reasoning" and "Group fn calls" read as a level and saved
 * once, a locked or hidden setting in chat settings, the sections that remember being open, the "+N hidden" list on a
 * person's message and the line a settings change leaves in the chat.
 */
import { ChatMessage as ChatMessageSchema, type ChatMessage, type ChatPolicyView } from '@fnloom/core';
import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import { messageSuggestions } from '../logic/session.ts';
import { denseLatest, denseSummary, fnPhrase, pastTense, plural } from '../logic/dense.ts';
import { fakeChatApi, message, run, session, T0 } from '../test/fakes.ts';
import { memoryStore } from '../../test/fakes.ts';
import { LAYOUT_KEY } from '../../state/layout.ts';
import { DENSE_OPEN_KEY, ViewPrefsStore } from '../state/view-prefs.ts';
import AssistantAnswer from './AssistantAnswer.vue';
import SessionSettings from './SessionSettings.vue';
import SettingsChangeRow from './SettingsChangeRow.vue';
import UserMessage from './UserMessage.vue';

describe('the dense summary', () => {
  it('says each fn’s calls as its verb in the past with their count, in the order first called', () => {
    expect(pastTense('search')).toBe('searched');
    expect(pastTense('run')).toBe('ran');
    expect(pastTense('copy')).toBe('copied');
    expect(pastTense('stop')).toBe('stopped');
    expect(pastTense('edit')).toBe('edited');
    expect(plural('file')).toBe('files');
    expect(plural('files')).toBe('files');
    expect(plural('entry')).toBe('entries');
    expect(fnPhrase('Read file', 1)).toBe('read file');
    expect(fnPhrase('Search files', 3)).toBe('searched 3 files');
    expect(fnPhrase('Bash', 2)).toBe('used Bash 2 times');
    const runs = [
      run({ fn: 'fs/search_files' }), run({ fn: 'fs/search_files' }), run({ fn: 'fs/search_files' }), run({ fn: 'fs/edit_file' }), run({ fn: 'fs/edit_file', status: 'failed' }),
      run({ fn: 'code/run_command', status: 'done' }),
    ];
    expect(denseSummary(runs)).toBe('Searched 3 files, edited 2 files and ran command · 1 failed');
    expect(denseSummary([run({ fn: 'fs/read_file' })])).toBe('Read file');
  });

  it('counts past the first few, and says something with no calls', () => {
    const runs = ['a', 'b', 'c', 'd', 'e'].map((name) => run({ fn: `fs/read_${name}` }));
    expect(denseSummary(runs)).toBe('Read a, read b, read c and 2 more');
    expect(denseSummary([], { streaming: true })).toBe('Working…');
    expect(denseSummary([], { streaming: true, reasoned: true })).toBe('Thinking…');
    expect(denseSummary([], { reasoned: true })).toBe('Thought it through');
    expect(denseSummary([])).toBe('');
  });

  it('says what the live turn waits on instead of only "Working…"', () => {
    const waiting = 'Waiting for the model to answer (20 s)';
    expect(denseSummary([], { streaming: true, note: waiting })).toBe(waiting);
    expect(denseSummary([run({ fn: 'fs/read_file' })], { streaming: true, note: waiting })).toBe(`Read file · ${waiting}`);
    // a finished answer says what it did, never what it waited on
    expect(denseSummary([run({ fn: 'fs/read_file' })], { note: waiting })).toBe('Read file');
    expect(denseSummary([], { streaming: true, note: '' })).toBe('Working…');
  });

  it('names the latest fn with its live words, or one waiting on the person first', () => {
    const asking = run({ fn: 'fs/write_file', status: 'awaiting-approval' });
    expect(denseLatest([asking, run({ fn: 'fs/read_file', status: 'running' })])).toMatchObject({ status: 'awaiting-approval', busy: true });
    expect(denseLatest([run({ fn: 'fs/read_file', status: 'done' })])).toMatchObject({ status: 'done', busy: false });
    expect(denseLatest([])).toBeUndefined();
  });
});

const base = { authorName: 'Chat agent', now: T0, failed: false, collapsed: () => false, viewOf: () => undefined, attachmentView: () => undefined, actions: [] };

describe('a Dense answer', () => {
  it('is one line and its words; the line opens the grouped view with reasoning', async () => {
    const r1 = run({ id: 'run_d1', fn: 'fs/search_files', status: 'done' });
    const r2 = run({ id: 'run_d2', fn: 'fs/read_file', status: 'done' });
    const m = message({ role: 'assistant', author: 'act_agent', parts: [{ type: 'reasoning', text: 'Look first.' }, { type: 'call', run: r1.id, fn: r1.fn }, { type: 'call', run: r2.id, fn: r2.fn }, { type: 'text', text: 'Found it.' }], runs: [r1.id, r2.id] });
    const answer = mount(AssistantAnswer, { props: { ...base, messages: [m], streaming: false, runsOf: () => [r1, r2], dense: true, denseOpen: false } });
    expect(answer.find('[data-testid=dense-summary]').text()).toBe('Searched files and read file');
    expect(answer.find('[data-testid=dense-latest]').text()).toContain('Read');
    expect(answer.find('[data-testid=reasoning]').exists()).toBe(false);
    expect(answer.find('[data-testid=run-group]').exists()).toBe(false);
    expect(answer.find('[data-testid=answer-text]').text()).toBe('Found it.');
    await answer.find('[data-testid=dense-line]').trigger('click');
    expect(answer.emitted('denseToggle')).toEqual([[true]]);
    await answer.setProps({ denseOpen: true });
    expect(answer.find('[data-testid=run-group]').exists()).toBe(true);
    expect(answer.find('[data-testid=reasoning]').exists()).toBe(true);
  });

  it('streams in place: the line is there from the first draw, stays the same element, and nothing is put above the words', async () => {
    const id = 'msg_dense';
    const r1 = run({ id: 'run_s1', fn: 'fs/search_files', status: 'running' });
    const r2 = run({ id: 'run_s2', fn: 'fs/edit_file', status: 'running' });
    const at = (parts: ChatMessage['parts'], runs: string[], status: ChatMessage['status'] = 'streaming'): ChatMessage => message({ id, role: 'assistant', author: 'act_agent', status, parts, runs });
    const answer = mount(AssistantAnswer, { props: { ...base, messages: [at([], [])], streaming: true, runsOf: () => [], dense: true, denseOpen: false } });
    const line = answer.find('[data-testid=dense-line]');
    expect(line.exists()).toBe(true);
    expect(answer.find('[data-testid=dense-summary]').text()).toBe('Working…');
    const firstChild = (): Element | null | undefined => answer.find('.body').element.firstElementChild;
    expect(firstChild()).toBe(line.element);
    const steps: Array<{ parts: ChatMessage['parts']; runs: string[]; views: ReturnType<typeof run>[] }> = [
      { parts: [{ type: 'reasoning', text: 'Hmm.' }], runs: [], views: [] },
      { parts: [{ type: 'reasoning', text: 'Hmm.' }, { type: 'call', run: r1.id, fn: r1.fn }], runs: [r1.id], views: [r1] },
      { parts: [{ type: 'reasoning', text: 'Hmm.' }, { type: 'call', run: r1.id, fn: r1.fn }, { type: 'text', text: 'Fixing.' }], runs: [r1.id], views: [{ ...r1, status: 'done' }] },
      { parts: [{ type: 'reasoning', text: 'Hmm.' }, { type: 'call', run: r1.id, fn: r1.fn }, { type: 'text', text: 'Fixing.' }, { type: 'call', run: r2.id, fn: r2.fn }], runs: [r1.id, r2.id], views: [{ ...r1, status: 'done' }, r2] },
    ];
    for (const step of steps) {
      await answer.setProps({ messages: [at(step.parts, step.runs)], runsOf: () => step.views });
      // the same line, in the same place, one line: no card, group or reasoning drawn around the words
      expect(answer.find('[data-testid=dense-line]').element).toBe(line.element);
      expect(firstChild()).toBe(line.element);
      expect(answer.findAll('[data-testid=run-card]')).toHaveLength(0);
      expect(answer.find('[data-testid=reasoning]').exists()).toBe(false);
      expect(answer.find('[data-testid=answer-typing]').exists()).toBe(false);
    }
    expect(answer.find('[data-testid=dense-summary]').text()).toBe('Searched files and edited file');
    expect(answer.find('[data-testid=dense-latest]').text()).not.toBe('');
    // it settles where it is: the line stays, the words follow it
    await answer.setProps({ streaming: false, messages: [at(steps.at(-1)?.parts ?? [], [r1.id, r2.id], 'done')], runsOf: () => [{ ...r1, status: 'done' }, { ...r2, status: 'done' }] });
    expect(answer.find('[data-testid=dense-line]').element).toBe(line.element);
    expect(answer.find('[data-testid=answer-text]').text()).toBe('Fixing.');
  });

  it('keeps a call that waits on the person in view, so it can be answered', () => {
    const asking = run({ id: 'run_ask', fn: 'fs/write_file', status: 'awaiting-approval' });
    const m = message({ role: 'assistant', author: 'act_agent', status: 'streaming', parts: [{ type: 'call', run: asking.id, fn: asking.fn }], runs: [asking.id] });
    const answer = mount(AssistantAnswer, { props: { ...base, messages: [m], streaming: true, runsOf: () => [asking], dense: true, denseOpen: false } });
    expect(answer.find('[data-testid=run-card][data-run=run_ask]').exists()).toBe(true);
    expect(answer.find('[data-testid=dense-line]').classes()).toContain('needs');
  });
});

describe('fns that are never grouped (`ungrouped`)', () => {
  // two reads, a file sent to the person between them, and a third read: what the person was given stands on its own
  const r1 = run({ id: 'run_u1', fn: 'fs/read', status: 'done' });
  const sent = run({ id: 'run_u2', fn: 'fs/send_file', status: 'done' });
  const r3 = run({ id: 'run_u3', fn: 'fs/grep', status: 'done' });
  const r4 = run({ id: 'run_u4', fn: 'fs/list', status: 'done' });
  const calls = [r1, sent, r3, r4];
  const m = message({ role: 'assistant', author: 'act_agent', parts: [...calls.map((one) => ({ type: 'call' as const, run: one.id, fn: one.fn })), { type: 'text', text: 'Here it is.' }], runs: calls.map((one) => one.id) });
  const ungroupedOf = (one: { readonly fn: string }): boolean => one.fn === 'fs/send_file';
  const props = { ...base, messages: [m], streaming: false, runsOf: () => calls, ungroupedOf };

  it('stand as their own card at the grouped levels, splitting the calls around them', () => {
    const answer = mount(AssistantAnswer, { props: { ...props, grouped: true } });
    const groups = answer.findAll('[data-testid=run-group]');
    // r1 alone is too few to group; r3 and r4 fold
    expect(groups).toHaveLength(1);
    expect(groups[0]?.attributes('data-runs')).toBe('2');
    const own = answer.find('[data-testid=run-card][data-run=run_u2]');
    expect(own.exists()).toBe(true);
    expect(groups.some((group) => group.element.contains(own.element))).toBe(false);
  });

  it('stay out of the Dense line, shown in their place, while the rest is summed up', async () => {
    const answer = mount(AssistantAnswer, { props: { ...props, dense: true, denseOpen: false } });
    expect(answer.find('[data-testid=dense-summary]').text()).not.toMatch(/sent/i);
    expect(answer.findAll('[data-testid=run-card]').map((card) => card.attributes('data-run'))).toEqual(['run_u2']);
    expect(answer.find('[data-testid=answer-text]').text()).toBe('Here it is.');
    // opened, it is still its own card, outside the group
    await answer.setProps({ denseOpen: true });
    const own = answer.find('[data-testid=run-card][data-run=run_u2]');
    expect(answer.findAll('[data-testid=run-group]').some((group) => group.element.contains(own.element))).toBe(false);
  });

  it('on a phone, open in a bottom sheet from the Dense line, the answer staying as its line and words', async () => {
    const answer = mount(AssistantAnswer, { props: { ...props, dense: true, denseOpen: false, denseSheet: true }, attachTo: document.body });
    await answer.find('[data-testid=dense-line]').trigger('click');
    // the sheet opens (no inline open state is asked for), and the answer stays closed under the line
    expect(answer.emitted('denseToggle')).toBeUndefined();
    expect(answer.find('[data-testid=dense-line]').attributes('aria-expanded')).toBe('true');
    expect(answer.findAll('[data-testid=run-group]')).toHaveLength(0);
    const sheet = document.querySelector('[data-testid=dense-sheet]');
    expect(sheet?.getAttribute('role')).toBe('dialog');
    expect(sheet?.getAttribute('aria-modal')).toBe('true');
    // the calls are listed there, in order; the never-grouped one stays in the answer, not in the sheet
    expect([...(sheet?.querySelectorAll('[data-testid=run-card]') ?? [])].map((card) => card.getAttribute('data-run'))).toEqual(['run_u1', 'run_u3', 'run_u4']);
    expect(answer.findAll('[data-testid=run-card]').map((card) => card.attributes('data-run'))).toEqual(['run_u2']);
    // its close button closes it
    sheet?.querySelector<HTMLButtonElement>('[data-testid=sheet-close]')?.click();
    await flushPromises();
    expect(document.querySelector('[data-testid=dense-sheet]')).toBeNull();
    expect(answer.find('[data-testid=dense-line]').attributes('aria-expanded')).toBe('false');
    answer.unmount();
  });

  it('are none by default: the same calls fold together', () => {
    const answer = mount(AssistantAnswer, { props: { ...props, ungroupedOf: () => false, grouped: true } });
    expect(answer.findAll('[data-testid=run-group]')).toHaveLength(1);
    expect(answer.find('[data-testid=run-group]').attributes('data-runs')).toBe('4');
  });
});

describe('the Detail preference', () => {
  it('reads an older "Hide reasoning" and this device’s "Group fn calls" as the nearest level, and saves it once', async () => {
    const store = memoryStore();
    store.setItem(LAYOUT_KEY, JSON.stringify({ collapsed: false, treeWidth: 320, groupRuns: false }));
    const api = fakeChatApi();
    await api.setMyChatView.call({ hideReasoning: true });
    const prefs = new ViewPrefsStore(api, store);
    await prefs.load();
    expect(prefs.detail).toBe('detailed');
    expect(await api.myChatView.call({})).toEqual({ detail: 'detailed' });
    // another device without the grouping choice then follows the saved level
    const other = new ViewPrefsStore(api, memoryStore());
    await other.load();
    expect(other.detail).toBe('detailed');
    expect(other.hideReasoning).toBe(true);
  });

  it('starts at grouped with reasoning, or the admin’s default; a locked level is the admin’s', async () => {
    const api = fakeChatApi();
    const prefs = new ViewPrefsStore(api, memoryStore());
    await prefs.load();
    expect(prefs.detail).toBe('grouped-reasoning');
    await api.setChatSettingsPolicy.call({ value: { everyone: { detail: { default: 'dense' } }, actors: [] } });
    await prefs.load();
    expect(prefs.detail).toBe('dense');
    await prefs.setDetail('detailed');
    expect(prefs.detail).toBe('detailed');
    await api.setChatSettingsPolicy.call({ value: { everyone: { detail: { default: 'grouped', lock: true } }, actors: [] } });
    await prefs.load();
    expect(prefs.detail).toBe('grouped');
  });

  it('remembers which dense answers were opened, on this device', () => {
    const store = memoryStore();
    const prefs = new ViewPrefsStore(fakeChatApi(), store);
    prefs.setDenseOpen('a-msg_1', true);
    expect(new ViewPrefsStore(fakeChatApi(), store).denseOpen('a-msg_1')).toBe(true);
    prefs.setDenseOpen('a-msg_1', false);
    expect(store.getItem(DENSE_OPEN_KEY)).toBe('[]');
  });
});

describe('chat settings', () => {
  const settingsProps = (policy?: ChatPolicyView, openSections?: string[]) => ({
    session: session(), systems: [], notify: 'all' as const, agent: 'Chat agent', nameOf: () => 'Ada', view: { detail: 'dense' as const, diffs: 'open' as const }, policy, openSections,
  });

  it('opens its first sections, and remembers which the person opens or closes', async () => {
    const settings = mount(SessionSettings, { props: settingsProps() });
    expect(settings.find('[data-testid=settings-section-look]').attributes('data-open')).toBe('true');
    expect(settings.find('[data-testid=settings-section-compaction]').attributes('data-open')).toBe('false');
    await settings.find('[data-testid=settings-toggle-compaction]').trigger('click');
    expect(settings.emitted('openSections')?.[0]?.[0]).toEqual(['look', 'model', 'agent', 'compaction']);
    await settings.setProps({ openSections: ['compaction'] });
    expect(settings.find('[data-testid=settings-section-look]').attributes('data-open')).toBe('false');
    expect(settings.find('[data-testid=session-compaction]').exists()).toBe(true);
  });

  it('draws Detail, emits a change, and draws a locked setting disabled with its note and a hidden one not at all', async () => {
    const settings = mount(SessionSettings, { props: settingsProps(undefined, ['look', 'agent']) });
    await settings.find('[data-testid=view-detail] select').setValue('grouped');
    expect(settings.emitted('detail')).toEqual([['grouped']]);
    await settings.setProps({ policy: { settings: { detail: { locked: true, hidden: false }, instructions: { locked: false, hidden: true } } } });
    const detail = settings.find('fieldset[data-setting=detail]');
    expect(detail.attributes('disabled')).toBeDefined();
    expect(detail.find('[data-testid=setting-locked]').text()).toBe('Set by your admin');
    expect(settings.find('[data-testid=session-instructions]').exists()).toBe(false);
  });

  it('hides a whole section when the admin hid everything in it', () => {
    const settings = mount(SessionSettings, { props: settingsProps({ settings: { notify: { locked: false, hidden: true }, people: { locked: false, hidden: true } } }) });
    expect(settings.find('[data-testid=settings-section-sharing]').exists()).toBe(false);
  });
});

describe('hidden parts and change lines', () => {
  it('lists what went to the model with a message under "+N hidden"', async () => {
    const m = message({
      role: 'user', author: 'act_ada', parts: [
        { type: 'text', text: 'Hi' },
        { type: 'told', kind: 'instructions', title: 'Chat instructions', text: '<chat_instructions>\nBe brief.\n</chat_instructions>' },
        { type: 'told', kind: 'settings', title: 'Settings you changed', text: '<settings_changed>\n- Model: a → b.\n</settings_changed>' },
      ],
    });
    const view = mount(UserMessage, { props: { message: m, mine: true, authorName: 'Ada', now: T0, commandName: () => '', suggestions: messageSuggestions(m, undefined), actions: [] } });
    const chip = view.find('[data-testid=added-for-model]');
    expect(chip.text()).toBe('+2 hidden');
    await chip.trigger('click');
    const items = view.findAll('[data-testid=added-list] .added-title').map((item) => item.text());
    expect(items).toEqual(['Chat instructions', 'Settings you changed']);
    expect(view.find('[data-testid=added-list]').text()).toContain('Be brief.');
  });

  it('shows a fleet\'s instance changes in plain words under "Systems changed", and never an empty one', async () => {
    const root = { name: 'projects', path: 'E:/projects', writable: true };
    const mounted = (parts: unknown[]) => {
      const m = ChatMessageSchema.parse({ ...message({ role: 'user', author: 'act_ada' }), parts: [{ type: 'text', text: 'Yeah try that' }, ...parts] });
      return mount(UserMessage, { props: { message: m, mine: true, authorName: 'Ada', now: T0, commandName: () => '', suggestions: messageSuggestions(m, undefined), actions: [] } });
    };
    const view = mounted([{
      type: 'systems-changed', on: [], off: [], instances: [{
        name: 'fs', instances: [], changes: [
          { instance: 'github', change: 'off' }, { instance: 'laptop', change: 'added', description: 'Runs on laptop.', roots: [root] },
          { instance: 'sandbox', change: 'removed' }, { instance: 'desk', change: 'roots', roots: [] },
        ],
      }],
    }]);
    await view.find('[data-testid=added-for-model]').trigger('click');
    expect(view.findAll('[data-testid=added-list] .added-title').map((item) => item.text())).toEqual(['Systems changed']);
    const text = view.find('[data-testid=added-list]').text();
    expect(text).toContain('fs: github turned off in this chat');
    expect(text).toContain('fs: new instance laptop (E:/projects)');
    expect(text).toContain('fs: sandbox is no longer available');
    expect(text).toContain('fs: desk has no folders now');
    // a part with nothing to show (as kept before the hub sent only what changed) is left out
    const empty = mounted([{ type: 'systems-changed', on: [], off: [], instances: [{ name: 'fs', instances: [] }] }]);
    expect(empty.find('[data-testid=added-for-model]').exists()).toBe(false);
    // an older part with the whole list says what the list is
    const old = mounted([{ type: 'systems-changed', on: [], off: [], instances: [{ name: 'fs', instances: [{ name: 'github', description: '', roots: [root], on: true }, { name: 'sandbox', description: '', roots: [], on: false }] }] }]);
    await old.find('[data-testid=added-for-model]').trigger('click');
    expect(old.find('[data-testid=added-list]').text()).toContain('fs: instances now github, sandbox (off here)');
  });

  it('draws a settings change as one line that opens to old → new, a text as its changed lines', async () => {
    const note = ChatMessageSchema.parse({
      id: 'msg_note', session: 'ses_1', turn: 'trn_n', author: 'act_ada', role: 'note', runs: [], status: 'done', replyAll: false, answerers: [], createdAt: T0,
      parts: [{ type: 'settings-change', by: 'act_ada', changes: [{ setting: 'instructions', label: 'Instructions', from: 'Be brief.', to: 'Be thorough.' }] }],
    });
    const row = mount(SettingsChangeRow, { props: { message: note } });
    expect(row.find('[data-testid=settings-change-toggle]').text()).toBe('Changed the chat’s instructions');
    await row.find('[data-testid=settings-change-toggle]').trigger('click');
    expect(row.find('[data-testid=plain-diff]').text()).toContain('Be thorough.');
    const model = ChatMessageSchema.parse({ ...note, parts: [{ type: 'settings-change', by: 'act_ada', changes: [{ setting: 'model', label: 'Model', from: 'a', to: 'b' }] }] });
    const hidden = mount(SettingsChangeRow, { props: { message: model, modelsShown: false } });
    expect(hidden.text()).toBe('Switched model');
    await flushPromises();
  });
});
