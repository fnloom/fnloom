import { ApprovalId, BudgetId, citeMarker, HookBlock, LlmInteractionId, QualifiedName, RunId, SessionId, type ChatMessage, type RunStatus } from '@fnloom/core';
import type { AnyViews } from '@fnloom/sdk';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { h, nextTick, type FunctionalComponent } from 'vue';
import { FN_MODAL } from '../../fns/state/fn-modal.ts';
import { statusLine } from '../logic/runs.ts';
import { messageActions } from '../logic/controls.ts';
import { messageSuggestions } from '../logic/session.ts';
import { fakeChatApi, llmCall, message, run, summary, T0, tree } from '../test/fakes.ts';
import { memoryStore } from '../../test/fakes.ts';
import { CollapseStore } from '../state/collapse.ts';
import { ViewPrefsStore } from '../state/view-prefs.ts';
import ApprovalTray from './ApprovalTray.vue';
import AssistantAnswer from './AssistantAnswer.vue';
import BudgetMeter from './BudgetMeter.vue';
import ChatHeader from './ChatHeader.vue';
import ChatScroller from './ChatScroller.vue';
import Composer from './Composer.vue';
import HoverCard from './HoverCard.vue';
import InvocationForm from './InvocationForm.vue';
import LlmCallDetails from './LlmCallDetails.vue';
import MentionChip from './MentionChip.vue';
import MessageActions from './MessageActions.vue';
import RendererHost from './RendererHost.vue';
import RunCard from './RunCard.vue';
import RunControl from './RunControl.vue';
import RunProgress from './RunProgress.vue';
import SessionList from './SessionList.vue';
import StatusLine from './StatusLine.vue';
import TurnTree from './TurnTree.vue';
import UserMessage from './UserMessage.vue';

afterEach(() => { document.body.innerHTML = ''; vi.useRealTimers(); });

/** A fn renderer's view for a run of a fn without a form. */
const fnProps = (status: RunStatus): AnyViews['fn'] => ({ run: RunId.parse('run_1'), status, args: {}, state: {}, submit: undefined, system: { online: true, send: {}, run: {} } });

const key = (el: Element, k: string, over: KeyboardEventInit = {}): void => { el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...over })); };

describe('InvocationForm', () => {
  it('names its fn as a pill in its title, and its args as a form', () => {
    const form = mount(InvocationForm, { props: { invocation: { fn: QualifiedName.parse('fs/read_file'), description: 'Read a file.', args: { name: 'obj', props: {} } }, busy: false } });
    expect(form.get('.title').text()).toBe('Run Read file');
    expect(form.get('.title [data-testid=fn-pill]').attributes('data-fn')).toBe('fs/read_file');
    expect(form.attributes('aria-label')).toBe('Run Read file');
  });
});

describe('RunCard', () => {
  it('shows the label, what it is about, live status and cost; never a raw id', () => {
    const card = mount(RunCard, { props: { run: run({ id: 'run_card', totalCost: 0.02, cost: 0.01 }), now: T0 + 2_300, collapsed: false } });
    expect(card.text()).toContain('Read file');
    expect(card.text()).toContain('docs/harness.md');
    expect(card.get('[data-testid=run-status]').text()).toBe('Read file…');
    expect(card.text()).toContain('2.3s');
    expect(card.text()).toContain('$0.02');
    expect(card.text()).not.toContain('run_card');
    expect(card.classes()).toContain('active');
    // its fn is plain words, never a pill that opens the fn (Phase 3 item 3); the fn is in the foot
    expect(card.find('[data-testid=fn-pill]').exists()).toBe(false);
    expect(card.get('[data-testid=run-fn]').text()).toBe('Read file');
    expect(card.get('[data-testid=run-fn]').attributes('title')).toBe('fs/read_file');
  });

  it('opens and closes from anywhere on its line; Details opens the run and About this fn the fn window', async () => {
    const opened: string[] = [];
    const fnModalKey: symbol = FN_MODAL;
    const card = mount(RunCard, {
      props: { run: run({ status: 'done', outcome: { status: 'done', result: 'text' } }), now: T0, collapsed: true },
      global: { provide: { [fnModalKey]: { open: (fn: string) => { opened.push(fn); } } } },
    });
    await card.get('[data-testid=run-line]').trigger('click');
    await card.get('[data-testid=run-fn]').trigger('click');
    expect(card.emitted('toggle')).toEqual([[false], [false]]);
    expect(card.emitted('open')).toBeUndefined();
    await card.setProps({ collapsed: false });
    await card.get('[data-testid=run-card-details]').trigger('click');
    expect(card.emitted('open')).toHaveLength(1);
    await card.get('[data-testid=run-card-about-fn]').trigger('click');
    expect(opened).toEqual(['fs/read_file']);
    // move to background has its own icon, not an arrow
    const live = mount(RunCard, { props: { run: run(), now: T0, collapsed: true } });
    expect(live.get('[aria-label="Move to background"]').html()).toContain('rect');
  });

  it('shows a finished MCP action’s done words on its line, with its input as the tooltip and description', () => {
    const args = { title: 'Fix the login page', team: 'web' };
    const done = run({ fn: 'mcp/linear_create_issue', status: 'done', args, outcome: { status: 'done', result: 'ENG-42' }, text: { phase: 'done', one: 'Created issue ENG-42 for the web team', many: 'Created {n} issues', written: true } });
    const card = mount(RunCard, { props: { run: done, now: T0, collapsed: true } });
    const words = card.get('[data-testid=run-done-words]');
    expect(words.text()).toBe('Created issue ENG-42 for the web team');
    expect(words.attributes('title')).toMatch(/^Input: .*Fix the login page/);
    // the input is the line's description, reachable by keyboard focus on the line's button
    const hint = card.get('[data-testid=run-input-hint]');
    expect(hint.attributes('role')).toBe('tooltip');
    expect(card.get('.summary').attributes('aria-describedby')).toBe(hint.attributes('id'));
    expect(hint.text()).toBe(words.attributes('title'));
    // a device with hover keeps its details as they were
    expect(card.find('[data-testid=run-input]').exists()).toBe(false);
    // a regular fn's finished card keeps its input on the line
    const plain = mount(RunCard, { props: { run: run({ status: 'done', outcome: { status: 'done', result: 'text' }, text: { phase: 'done', one: 'Read harness.md', many: 'Read {n} files' } }), now: T0, collapsed: true } });
    expect(plain.find('[data-testid=run-done-words]').exists()).toBe(false);
    expect(plain.find('[data-testid=run-input-hint]').exists()).toBe(false);
    expect(plain.get('.summary .about').text()).toContain('docs/harness.md');
    // while it runs, the action's input stays on the line
    const running = mount(RunCard, { props: { run: { ...done, status: 'running', outcome: undefined, text: { phase: 'active', one: 'Creating an issue…', many: 'Creating {n} issues…', written: true } }, now: T0, collapsed: true } });
    expect(running.find('[data-testid=run-done-words]').exists()).toBe(false);
    expect(running.get('.summary .about').text()).toContain('Fix the login page');
  });

  it('never shows a token in a finished MCP action’s input hover', () => {
    const token = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
    const done = run({ fn: 'mcp/github_create_issue', status: 'done', args: { token, repo: 'web' }, outcome: { status: 'done', result: 'ok' }, text: { phase: 'done', one: 'Opened an issue', many: 'Opened {n} issues', written: true } });
    const card = mount(RunCard, { props: { run: done, now: T0, collapsed: true } });
    expect(card.get('[data-testid=run-done-words]').attributes('title')).toBe('Input: repo: web');
    expect(card.html()).not.toContain(token);
    const shaped = mount(RunCard, { props: { run: { ...done, args: { query: `issues by Bearer ${token}` } }, now: T0, collapsed: true } });
    expect(shaped.get('[data-testid=run-input-hint]').text()).toBe('Input: issues by [redacted]');
    expect(shaped.html()).not.toContain(token);
  });

  it('puts a finished MCP action’s input in its expanded details on a device without hover', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(hover: none)', media: query, onchange: null, addListener: () => undefined, removeListener: () => undefined, addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => false }));
    try {
      const done = run({ fn: 'mcp/linear_create_issue', status: 'done', args: { title: 'Fix the login page' }, outcome: { status: 'done', result: 'ENG-42' }, text: { phase: 'done', one: 'Created issue ENG-42', many: 'Created {n} issues', written: true } });
      const card = mount(RunCard, { props: { run: done, now: T0, collapsed: false } });
      expect(card.get('[data-testid=run-input]').text()).toMatch(/^Input: .*Fix the login page/);
      expect(card.get('[data-testid=run-done-words]').text()).toBe('Created issue ENG-42');
    } finally { vi.unstubAllGlobals(); }
  });

  it('puts a failure in place of its summary, collapses, opens and moves to the background', async () => {
    const failed = run({ status: 'failed', outcome: { status: 'failed', error: { class: 'caller', message: 'No such file' } } });
    const card = mount(RunCard, { props: { run: failed, now: T0, collapsed: true } });
    expect(card.text()).toContain('No such file');
    expect(card.find('[data-testid=run-status]').exists()).toBe(false);
    await card.get('.summary').trigger('click');
    expect(card.emitted('toggle')).toEqual([[false]]);
    // every card opens (its foot has Details and About this fn)
    expect(card.find('[aria-label=Expand]').exists()).toBe(true);
    const live = mount(RunCard, { props: { run: run(), now: T0, collapsed: false } });
    await live.get('[aria-label=Collapse]').trigger('click');
    expect(live.emitted('toggle')?.[0]).toEqual([true]);
    await live.get('[aria-label="Move to background"]').trigger('click');
    expect(live.emitted('background')).toHaveLength(1);
  });

  it('says each fact once: no repeated args in its words, none on the line beside its renderer, the byline as a tooltip', () => {
    const bash = run({ fn: 'fs/bash', args: { command: 'ls -la' }, text: { phase: 'active', one: 'Running ls -la', many: 'Running {n}' } });
    const plain = mount(RunCard, { props: { run: bash, now: T0, collapsed: false, byline: 'You ran this' } });
    expect(plain.text().split('ls -la')).toHaveLength(2);
    expect(plain.find('[data-testid=run-status]').exists()).toBe(false);
    expect(plain.get('.summary').attributes('title')).toBe('You ran this');
    const View: FunctionalComponent = () => h('p', { class: 'custom' }, '$ ls -la');
    const drawn = mount(RunCard, { props: { run: bash, now: T0, collapsed: false, view: { component: View, props: fnProps('running') } } });
    expect(drawn.text().split('ls -la')).toHaveLength(2);
  });

  it('draws the fn’s renderer, and a placeholder when it throws', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const Good: FunctionalComponent<{ status: string }> = (p) => h('p', { class: 'custom' }, `custom ${p.status}`);
    const Bad: FunctionalComponent = () => { throw new Error('boom'); };
    const good = mount(RunCard, { props: { run: run(), now: T0, collapsed: false, view: { component: Good, props: fnProps('running') } } });
    expect(good.get('.custom').text()).toBe('custom running');
    const bad = mount(RendererHost, { props: { view: { component: Bad, props: fnProps('running') }, label: 'bash run' } });
    await flushPromises();
    expect(bad.find('[data-testid=renderer-broken]').text()).toContain("Couldn't show this bash run.");
    expect(error).toHaveBeenCalledOnce();
    expect(bad.emitted('failed')).toHaveLength(1);
    error.mockRestore();
  });
});

describe('RunProgress and StatusLine', () => {
  it('draws a bar or steps', () => {
    const bar = mount(RunProgress, { props: { progress: { fraction: 0.25, message: 'Indexing' } } });
    expect(bar.get('[role=progressbar]').attributes('aria-valuenow')).toBe('25');
    const steps = mount(RunProgress, { props: { progress: { steps: { fetch: { status: 'done' }, build: { status: 'active', detail: 'vite' } } }, titles: { fetch: 'Fetch sources' } } });
    expect(steps.findAll('.step').map((s) => s.classes())).toEqual([expect.arrayContaining(['done']), expect.arrayContaining(['active'])]);
    expect(steps.text()).toContain('Fetch sources');
    expect(steps.text()).toContain('Build');
  });

  it('sums up what is happening and opens the tree', async () => {
    const line = statusLine([run({ id: 'run_1' }), run({ id: 'run_2' })], T0);
    const status = mount(StatusLine, { props: { line } });
    expect(status.text()).toContain('Read file ×2…');
    await status.trigger('click');
    expect(status.emitted('tree')).toHaveLength(1);
  });
});

describe('MessageActions', () => {
  const bar = async (actions: ReturnType<typeof messageActions>) => {
    const view = mount(MessageActions, { props: { actions }, attachTo: document.body });
    const inline = view.findAll('[data-action]').map((button) => button.attributes('data-action'));
    const more = view.find('[data-testid=msg-more]');
    let menu: string[] = [];
    if (more.exists()) {
      await more.trigger('click');
      await flushPromises();
      menu = [...document.querySelectorAll('[role=menu] [data-action]')].map((item) => item.getAttribute('data-action') ?? '');
    }
    return { view, inline, menu, more: more.exists() };
  };

  it('keeps an answer to copy, retry or continue and the votes, the rest in More, in order with short labels', async () => {
    const retry = await bar(messageActions({ kind: 'answer', verbs: ['retry', 'undo'], branchable: true }, true));
    expect(retry.inline).toEqual(['copy', 'retry', 'helpful', 'unhelpful']);
    expect(retry.menu).toEqual(['reply', 'undo', 'branch', 'details', 'tree', 'crawl', 'link']);
    expect([...document.querySelectorAll('[role=menu] [role=menuitem]')].map((item) => item.textContent.trim())).toEqual(['Reply', 'Undo this turn', 'Branch from here', 'Details', 'Run tree', 'Show the crawl', 'Copy link']);
    expect(document.querySelector('[role=menu] [data-action=branch]')?.getAttribute('title')).toContain('A new chat with everything up to this answer');
    retry.view.unmount();
    document.body.innerHTML = '';

    const both = await bar(messageActions({ kind: 'answer', verbs: ['continue', 'retry', 'undo'], branchable: false }, true));
    expect(both.inline).toEqual(['copy', 'continue', 'helpful', 'unhelpful']);
    expect(both.menu).toEqual(['reply', 'retry', 'undo', 'details', 'tree', 'crawl', 'link']);
    both.view.unmount();
    document.body.innerHTML = '';
  });

  it('gives a viewer of a shared chat copy and the votes, and only what reads in More', async () => {
    const viewer = await bar(messageActions({ kind: 'answer', verbs: [], branchable: true }, false));
    expect(viewer.inline).toEqual(['copy', 'helpful', 'unhelpful']);
    expect(viewer.menu).toEqual(['details', 'tree', 'crawl', 'link']);
    viewer.view.unmount();
    document.body.innerHTML = '';
  });

  it('keeps a person\'s message to copy and edit, reply and link in More, and a menu of one inline', async () => {
    const mine = await bar(messageActions({ kind: 'user', mine: true }, true));
    expect(mine.inline).toEqual(['copy', 'edit']);
    expect(mine.menu).toEqual(['reply', 'link']);
    mine.view.unmount();
    document.body.innerHTML = '';
    const shared = await bar(messageActions({ kind: 'user', mine: false }, false));
    expect(shared.inline).toEqual(['copy', 'link']);
    expect(shared.more).toBe(false);
    shared.view.unmount();
  });

  it('emits what is chosen from More, and flashes More as a check when a link is copied from it', async () => {
    const { view } = await bar(messageActions({ kind: 'user', mine: true }, true));
    document.querySelector<HTMLButtonElement>('[role=menu] [data-action=link]')?.click();
    await flushPromises();
    expect(view.emitted('action')?.[0]).toEqual(['link']);
    expect(view.get('[data-testid=msg-more]').attributes('aria-label')).toBe('Link copied');
    view.unmount();
    document.body.innerHTML = '';
  });
});

describe('UserMessage', () => {
  const parts = (): ChatMessage['parts'] => [
    { type: 'text', text: 'Look at ' }, { type: 'mention', provider: 'fs/files', label: 'harness.md', target: { path: 'docs/harness.md' }, text: 'the doc' },
    { type: 'command', context: 'fs/tree', args: { root: 'src' } },
    { type: 'extra', extra: 'suggested-fns', blocks: [HookBlock.parse({ type: 'suggest-fns', items: [{ fn: 'fs/read_file' }] }), HookBlock.parse({ type: 'text', tag: 'local-time', text: '9:30' })] },
  ];

  it('draws chips, keeps what was added for the model behind a dimmed row, and shows suggestion counts', async () => {
    const m = message({ parts: parts() });
    const view = mount(UserMessage, {
      props: { message: m, mine: true, authorName: 'Ada', now: T0, commandName: () => 'tree', suggestions: messageSuggestions(m, undefined), actions: ['copy', 'reply'] },
    });
    expect(view.get('[data-testid=mention-chip]').text()).toBe('harness.md');
    expect(view.get('[data-testid=command-chip]').text()).toContain('/tree');
    expect(view.text()).not.toContain('<mention');
    expect(view.text()).not.toContain('9:30');
    await view.get('.added-toggle').trigger('click');
    expect(view.text()).toContain('<local-time> 9:30');
    expect(view.get('[data-testid=suggested-fns]').text()).toBe('1');
    expect(view.find('[data-testid=suggested-context]').exists()).toBe(false);
    await view.get('[data-action=reply]').trigger('click');
    expect(view.emitted('action')?.[0]).toEqual(['reply']);
  });

  it('opens a suggestion icon to what was used and what was left out, with the reason', async () => {
    const m = message({
      parts: [{ type: 'text', text: 'hi' }],
      suggestions: { by: 'decision', items: [{ used: true, kind: 'fn', name: 'fs/read_file', score: 0.8 }, { used: false, kind: 'fn', name: 'fs/glob', score: 0.3, reason: 'declined', note: 'not about files' }] },
    });
    const view = mount(UserMessage, { props: { message: m, mine: true, authorName: 'Ada', now: T0, commandName: () => '', suggestions: messageSuggestions(m, undefined), actions: [] }, attachTo: document.body });
    await view.get('[data-testid=suggested-fns]').trigger('click');
    await nextTick();
    const skipped = document.body.querySelector('[data-testid=suggestions-skipped]');
    expect(skipped?.textContent).toContain('The decision model declined it: not about files');
    expect(document.body.textContent).toContain('Chosen by the decision model');
    view.unmount();
  });

  it('shows a message that is only `!` runs as their cards, with no bubble', () => {
    const r = run({ id: 'run_x', fn: 'fs/bash' });
    const m = message({ parts: [{ type: 'invocation', fn: 'fs/bash', run: r.id }] });
    const view = mount(UserMessage, { props: { message: m, mine: true, authorName: 'Ada', now: T0, commandName: () => '', suggestions: { context: [], fns: [] }, actions: [], runs: [r] } });
    expect(view.find('.bubble').exists()).toBe(false);
    expect(view.find('[data-testid=run-card]').exists()).toBe(true);
  });

  it('shows the quote of what it replies to, and jumps to it', async () => {
    const view = mount(UserMessage, {
      props: { message: message(), mine: false, authorName: 'Bea', now: T0, commandName: () => '', suggestions: { context: [], fns: [] }, actions: [], quote: { author: 'Chat agent', excerpt: 'Earlier answer' } },
    });
    expect(view.text()).toContain('Bea');
    await view.get('[data-testid=reply-quote]').trigger('click');
    expect(view.emitted('quote')).toHaveLength(1);
  });
});

describe('AssistantAnswer citations', () => {
  const base = { authorName: 'Chat agent', now: T0, streaming: false, failed: false, runsOf: () => [], collapsed: () => false, viewOf: () => undefined, attachmentView: () => undefined, actions: [] };

  it('draws each cite as its [n] chip, opens its reason and value on a press, and asks to show its run', async () => {
    const cited = message({
      role: 'assistant', author: 'act_agent', parts: [{ type: 'text', text: `Due Friday${citeMarker(1)} and${citeMarker(2)}.` }],
      citations: [
        { index: 1, number: 4, tool: 'run_1', path: 'due', note: 'the due date', run: RunId.parse('run_1'), fn: QualifiedName.parse('fs/read'), found: 'result', value: '2026-11-27' },
        { index: 2, number: 5, tool: 'run_9', path: 'x', note: 'gone', problem: 'No tool call of this chat has the id run_9.' },
      ],
    });
    const answer = mount(AssistantAnswer, { props: { ...base, messages: [cited] }, attachTo: document.body });
    const chips = answer.findAll('[data-testid=cite-chip]');
    expect(chips.map((c) => c.text())).toEqual(['[4]', '[5]']);
    expect(chips[1]?.classes()).toContain('missing');
    expect(answer.find('[data-testid=answer-uncited]').exists()).toBe(false);
    await chips[0]?.trigger('click');
    await flushPromises();
    expect(document.querySelector('[data-testid=cite-note]')?.textContent).toBe('the due date');
    expect(document.querySelector('[data-testid=cite-value]')?.textContent).toContain('2026-11-27');
    document.querySelector<HTMLButtonElement>('[data-testid=cite-show]')?.click();
    expect(answer.emitted('showRun')).toEqual([['run_1']]);
    answer.unmount();
  });

  it('says so at its foot when it was answered with citations on and cites nothing', () => {
    const plain = message({ role: 'assistant', author: 'act_agent', parts: [{ type: 'text', text: 'No idea.' }], citations: [] });
    expect(mount(AssistantAnswer, { props: { ...base, messages: [plain] } }).find('[data-testid=answer-uncited]').text()).toContain('No citations');
    const off = message({ role: 'assistant', author: 'act_agent', parts: [{ type: 'text', text: 'No idea.' }] });
    expect(mount(AssistantAnswer, { props: { ...base, messages: [off] } }).find('[data-testid=answer-uncited]').exists()).toBe(false);
  });
});

describe('AssistantAnswer', () => {
  it('draws every iteration of a turn as one answer with one avatar, runs in order, and a caret while streaming', () => {
    const first = message({ role: 'assistant', author: 'act_agent', turn: 'trn_a', parts: [{ type: 'text', text: 'Reading.' }], runs: ['run_x', 'run_y'] });
    const second = message({ role: 'assistant', author: 'act_agent', turn: 'trn_a', status: 'streaming', parts: [{ type: 'text', text: 'Done **now**' }] });
    const runs = new Map([[first.id, [run({ id: 'run_x' }), run({ id: 'run_y', fn: 'fs/write_file' })]]]);
    const answer = mount(AssistantAnswer, {
      props: {
        messages: [first, second], authorName: 'Chat agent', now: T0, streaming: true, failed: false, runsOf: (m: ChatMessage) => runs.get(m.id) ?? [],
        collapsed: () => false, viewOf: () => undefined, attachmentView: () => undefined, actions: ['copy'],
        statusLine: statusLine([], T0), waiting: false, grouped: false,
      },
    });
    expect(answer.findAll('.avatar')).toHaveLength(1);
    expect(answer.findAll('[data-testid=run-card]').map((c) => c.attributes('data-run'))).toEqual(['run_x', 'run_y']);
    expect(answer.findAll('[data-testid=answer-text]').at(-1)?.classes()).toContain('caret');
    expect(answer.find('strong').text()).toBe('now');
  });

  it('collapses fn calls in a row into one section, latest fn first, and opens it to show the cards in call order', async () => {
    const m = message({ role: 'assistant', author: 'act_agent', parts: [{ type: 'text', text: 'Done.' }], runs: ['run_a', 'run_b', 'run_c'] });
    const runs = [run({ id: 'run_a', fn: 'fs/read_file', status: 'done' }), run({ id: 'run_b', fn: 'fs/bash', status: 'failed' }), run({ id: 'run_c', fn: 'fs/read_file', status: 'done' })];
    const answer = mount(AssistantAnswer, {
      props: {
        messages: [m], authorName: 'Chat agent', now: T0, streaming: false, failed: false, runsOf: () => runs,
        collapsed: () => true, viewOf: () => undefined, attachmentView: () => undefined, actions: [],
      },
    });
    const group = answer.get('[data-testid=run-group]');
    expect(group.text()).toContain('3 fn calls, 1 failed');
    expect(group.text()).toContain('Read file ×2 · Bash');
    expect(answer.findAll('[data-testid=run-card]')).toHaveLength(0);
    await answer.get('[data-testid=run-group-toggle]').trigger('click');
    expect(answer.findAll('[data-testid=run-card]').map((c) => c.attributes('data-run'))).toEqual(['run_a', 'run_b', 'run_c']);
  });

  it('draws reasoning, runs and words in the order they streamed', () => {
    const live = message({ role: 'assistant', author: 'act_agent', status: 'streaming', parts: [{ type: 'text', text: 'Looking. Found it.' }], runs: ['run_x'] });
    const segments = [
      { kind: 'reasoning', text: 'First, look.' }, { kind: 'text', text: 'Looking. ' }, { kind: 'runs', runs: [RunId.parse('run_x')] },
      { kind: 'reasoning', text: 'It is there.' }, { kind: 'text', text: 'Found it.' },
    ] as const;
    const answer = mount(AssistantAnswer, {
      props: {
        messages: [live], authorName: 'Chat agent', now: T0, streaming: true, failed: false, runsOf: () => [run({ id: 'run_x' })], liveOf: () => segments,
        collapsed: () => false, viewOf: () => undefined, attachmentView: () => undefined, actions: [],
      },
    });
    const order = answer.findAll('[data-testid=reasoning], [data-testid=answer-text], [data-testid=run-card]').map((el) => el.attributes('data-testid'));
    expect(order).toEqual(['reasoning', 'answer-text', 'run-card', 'reasoning', 'answer-text']);
  });

  it('shows the agent working, and no actions, until something of a streaming answer arrives', async () => {
    const empty = message({ role: 'assistant', author: 'act_agent', status: 'streaming', parts: [] });
    const answer = mount(AssistantAnswer, {
      props: {
        messages: [empty], authorName: 'Chat agent', now: T0, streaming: true, failed: false, runsOf: () => [],
        collapsed: () => false, viewOf: () => undefined, attachmentView: () => undefined, actions: ['copy', 'reply'],
      },
    });
    expect(answer.find('[data-testid=answer-typing]').exists()).toBe(true);
    expect(answer.find('.meta').exists()).toBe(false);
    await answer.setProps({ messages: [{ ...empty, parts: [{ type: 'text', text: 'Hello' }] }] });
    expect(answer.find('[data-testid=answer-typing]').exists()).toBe(false);
    expect(answer.find('.meta').exists()).toBe(true);
  });

  it('keeps one place for what is happening now until the turn ends, whatever it shows in it', async () => {
    const live = message({ role: 'assistant', author: 'act_agent', status: 'streaming', parts: [] });
    const answer = mount(AssistantAnswer, {
      props: {
        messages: [live], authorName: 'Chat agent', now: T0, streaming: true, failed: false, runsOf: () => [],
        collapsed: () => false, viewOf: () => undefined, attachmentView: () => undefined, actions: ['copy'], statusLine: statusLine([], T0),
      },
    });
    const slot = answer.find('[data-testid=live-slot]').element;
    expect(answer.find('[data-testid=live-typing]').exists()).toBe(true);
    // words arrive, a run reports, the run ends: the dots and the line swap inside the same place, which never leaves
    await answer.setProps({ messages: [{ ...live, parts: [{ type: 'text', text: 'Looking.' }] }] });
    expect(answer.find('[data-testid=live-slot]').element).toBe(slot);
    expect(answer.find('[data-testid=live-typing]').exists()).toBe(true);
    await answer.setProps({ statusLine: statusLine([run({ id: 'run_1', status: 'running' })], T0) });
    expect(answer.find('[data-testid=live-slot]').element).toBe(slot);
    expect(answer.find('[data-testid=live-slot] [data-testid=status-line]').exists()).toBe(true);
    await answer.setProps({ statusLine: statusLine([], T0) });
    expect(answer.find('[data-testid=live-slot]').element).toBe(slot);
    // the turn ends: the place goes
    await answer.setProps({ streaming: false, statusLine: undefined, messages: [{ ...live, status: 'done', parts: [{ type: 'text', text: 'Done.' }] }] });
    expect(answer.find('[data-testid=live-slot]').exists()).toBe(false);
  });

  it('collapses every card at once and shows reasoning behind a toggle', async () => {
    const m = message({ role: 'assistant', author: 'act_agent', runs: ['run_1', 'run_2'] });
    const answer = mount(AssistantAnswer, {
      props: {
        messages: [{ ...m, parts: [{ type: 'reasoning', text: 'Because the file is there.' }] }], authorName: 'Chat agent', now: T0, streaming: false, failed: false,
        runsOf: () => [run({ id: 'run_1' }), run({ id: 'run_2' })], collapsed: () => false, viewOf: () => undefined, attachmentView: () => undefined, actions: [], grouped: false,
      },
    });
    await answer.get('.collapse-all').trigger('click');
    expect(answer.emitted('collapseAll')?.[0]).toEqual([true]);
    expect(answer.text()).not.toContain('Because');
    await answer.get('.reasoning-toggle').trigger('click');
    expect(answer.text()).toContain('Because the file is there.');
  });
});

describe('AssistantAnswer groups (Phase 3 items 1 and 13)', () => {
  const props = <T extends object>(over: T) => ({
    authorName: 'Chat agent', now: T0, failed: false, collapsed: () => true, viewOf: () => undefined, attachmentView: () => undefined, actions: [], ...over,
  });

  it('collapses a group holding a failed call, keeps the failure on its line, and remembers it for groups across a reload', async () => {
    const api = fakeChatApi();
    const prefs = new ViewPrefsStore(api, memoryStore());
    const collapse = new CollapseStore(prefs);
    const m = message({ role: 'assistant', author: 'act_agent', parts: [{ type: 'text', text: 'Done.' }], runs: ['run_a', 'run_b', 'run_c'] });
    const runs = [run({ id: 'run_a', fn: 'fs/bash', status: 'done' }), run({ id: 'run_b', fn: 'fs/edit', status: 'failed' }), run({ id: 'run_c', fn: 'hub/resource_save', status: 'running' })];
    const answer = mount(AssistantAnswer, { props: props({ messages: [m], streaming: false, runsOf: () => runs, groupStarts: (f: boolean) => collapse.groupStarts(f) }) });
    await answer.get('[data-testid=run-group-toggle]').trigger('click');
    expect(answer.get('[data-testid=run-group-toggle]').attributes('aria-expanded')).toBe('true');
    // a group with a failed call (and one still marked running) collapses when the person asks
    await answer.get('[data-testid=run-group-toggle]').trigger('click');
    expect(answer.get('[data-testid=run-group-toggle]').attributes('aria-expanded')).toBe('false');
    expect(answer.get('[data-testid=run-group]').text()).toContain('1 in progress');
    const toggles = answer.emitted('groupToggle') ?? [];
    expect(toggles.at(-1)).toEqual([true]);
    await prefs.setCards(['group'], 'collapsed');
    // reload on another device: the person's choice comes from the hub, and the group starts collapsed
    const there = new ViewPrefsStore(api, memoryStore());
    await there.load();
    const reloaded = mount(AssistantAnswer, { props: props({ messages: [m], streaming: false, runsOf: () => runs, groupStarts: (f: boolean) => new CollapseStore(there).groupStarts(f) }) });
    expect(reloaded.get('[data-testid=run-group-toggle]').attributes('aria-expanded')).toBe('false');
    expect(reloaded.get('[data-testid=run-group]').text()).toContain('fn calls');
  });

  it('draws a streaming answer without moving what is drawn: one group from the first call, open, reasoning kept inside', async () => {
    const live = (parts: ChatMessage['parts'], ids: string[]) => message({ id: 'msg_live', role: 'assistant', author: 'act_agent', status: 'streaming', parts, runs: ids });
    const r1 = run({ id: 'run_1', fn: 'fs/read', status: 'running' });
    const r2 = run({ id: 'run_2', fn: 'fs/bash', status: 'running' });
    const segs = (...kinds: Array<'r1' | 'c1' | 'r2' | 'c2' | 'r3'>) => kinds.map((k) => (k.startsWith('c') ? { kind: 'runs' as const, runs: [RunId.parse(k === 'c1' ? 'run_1' : 'run_2')] } : { kind: 'reasoning' as const, text: `Thinking ${k}` }));
    const answer = mount(AssistantAnswer, { props: props({ messages: [live([], [])], streaming: true, runsOf: () => [r1, r2], liveOf: () => segs('r1') }) });
    expect(answer.find('[data-testid=reasoning-slot]').exists()).toBe(false);
    await answer.setProps({ messages: [live([], ['run_1'])], liveOf: () => segs('r1', 'c1') });
    const group = answer.get('[data-testid=run-group]');
    expect(group.attributes('data-runs')).toBe('1');
    expect(answer.get('[data-testid=run-group-toggle]').attributes('aria-expanded')).toBe('true');
    expect(answer.find('[data-testid=reasoning-slot]').exists()).toBe(true);
    await answer.setProps({ liveOf: () => segs('r1', 'c1', 'r2') });
    expect(answer.findAll('[data-testid=run-group] [data-testid=reasoning]')).toHaveLength(1);
    await answer.setProps({ messages: [live([], ['run_1', 'run_2'])], liveOf: () => segs('r1', 'c1', 'r2', 'c2', 'r3') });
    expect(answer.findAll('[data-testid=run-group]')).toHaveLength(1);
    expect(answer.get('[data-testid=run-group]').attributes('data-runs')).toBe('2');
    // the first reasoning stays outside, where it was drawn first; the rest is inside the one group
    expect(answer.findAll('.column > .body > [data-testid=reasoning]')).toHaveLength(1);
    // the turn ends: the group stays open and keeps its reasoning
    await answer.setProps({ streaming: false, messages: [{ ...live([], ['run_1', 'run_2']), status: 'done' }], runsOf: () => [{ ...r1, status: 'done' }, { ...r2, status: 'done' }] });
    expect(answer.get('[data-testid=run-group-toggle]').attributes('aria-expanded')).toBe('true');
    expect(answer.findAll('[data-testid=run-group] [data-testid=reasoning]')).toHaveLength(2);
  });

  it('keeps a group streamed in one message to that message: another message with the same piece keys groups as usual', async () => {
    const r1 = run({ id: 'run_1', fn: 'fs/read', status: 'running' });
    const r2 = run({ id: 'run_2', fn: 'fs/bash', status: 'done' });
    const first = message({ id: 'msg_one', role: 'assistant', author: 'act_agent', status: 'streaming', parts: [], runs: ['run_1'] });
    const live = [{ kind: 'runs' as const, runs: [RunId.parse('run_1')] }];
    const answer = mount(AssistantAnswer, { props: props({ messages: [first], streaming: true, runsOf: (m: ChatMessage) => (m.id === first.id ? [r1] : [r2]), liveOf: (m: ChatMessage) => (m.id === first.id ? live : undefined) }) });
    expect(answer.findAll('[data-testid=run-group]')).toHaveLength(1);
    // the second iteration's one call, settled, sits at the same piece key ("s0") as the first's group
    const second = message({ id: 'msg_two', role: 'assistant', author: 'act_agent', status: 'done', parts: [{ type: 'text', text: 'Done.' }], runs: ['run_2'] });
    await answer.setProps({ streaming: false, messages: [{ ...first, status: 'done' }, second], runsOf: (m: ChatMessage) => (m.id === first.id ? [{ ...r1, status: 'done' as const }] : [r2]) });
    expect(answer.findAll('[data-testid=run-group]')).toHaveLength(1);
    expect(answer.find('[data-testid=run-card][data-run=run_2]').exists()).toBe(true);
    expect(answer.find('[data-testid=run-group] [data-testid=run-card][data-run=run_2]').exists()).toBe(false);
  });

  it('leaves reasoning out when the person hides it', () => {
    const m = message({ role: 'assistant', author: 'act_agent', parts: [{ type: 'reasoning', text: 'Because.' }, { type: 'text', text: 'Hi.' }] });
    const answer = mount(AssistantAnswer, { props: props({ messages: [m], streaming: false, runsOf: () => [], hideReasoning: true }) });
    expect(answer.find('[data-testid=reasoning]').exists()).toBe(false);
    expect(answer.text()).toContain('Hi.');
  });
});

describe('ApprovalTray', () => {
  const items = [
    { id: ApprovalId.parse('apr_1'), fn: 'fs/write_file' as const, description: 'Write a file', args: { path: 'README.md', content: 'x'.repeat(400) }, rememberable: true },
    { id: ApprovalId.parse('apr_2'), fn: 'fs/delete' as const, description: '', args: undefined, rememberable: true },
    {
      id: ApprovalId.parse('apr_3'), fn: 'database/run_query' as const, description: '', args: undefined, rememberable: false,
      preview: { title: 'Refund two orders', irreversible: false, parts: [] },
    },
  ];

  it('asks about the oldest first, shows its args whole, lists the rest, and approves together only those without a preview', async () => {
    const tray = mount(ApprovalTray, { props: { items } });
    expect(tray.text()).toContain('Allow Write file?');
    expect(tray.get('[data-testid=approvals-others]').text()).toContain('2 more waiting');
    expect(tray.get('[data-testid=approvals-others]').text()).toContain('Refund two orders');
    // fns in plain words with the qualified name on hover, never a pill that opens the fn's window
    expect(tray.find('[data-testid=fn-pill]').exists()).toBe(false);
    expect(tray.get('[data-testid=approval-fn]').attributes('title')).toBe('fs/write_file');
    expect(tray.findAll('[data-testid=approval-other-fn]').map((name) => name.attributes('title'))).toEqual(['fs/delete', 'database/run_query']);
    // the whole of the args, so a long command is read in full before approving (Phase 1 item 1)
    expect(tray.text()).toContain('x'.repeat(400));
    await tray.findAll('[data-testid=approval-remember] [role=radio]')[1]?.trigger('click');
    await tray.get('[data-testid=approve]').trigger('click');
    expect(tray.emitted('decide')?.[0]).toEqual(['apr_1', true, 'session', '', undefined]);
    await tray.get('[data-testid=deny]').trigger('click');
    await tray.get('input').setValue('not that file');
    await tray.get('[data-testid=deny-confirm]').trigger('click');
    expect(tray.emitted('decide')?.[1]).toEqual(['apr_1', false, 'session', 'not that file', undefined]);
    await tray.get('[data-testid=approve-all]').trigger('click');
    expect(tray.get('[data-testid=approve-all]').text()).toBe('Approve 2');
    expect(tray.emitted('decideAll')?.[0]).toEqual([['apr_1', 'apr_2'], true, 'session']);
    await tray.get('[data-testid=deny-all]').trigger('click');
    expect(tray.emitted('decideAll')?.[1]).toEqual([['apr_1', 'apr_2', 'apr_3'], false, 'session']);
  });

  it('names the subagent that asks, and approves all of that subagent\'s waiting calls at once (Phase 1 item 11)', async () => {
    const subagent = { session: SessionId.parse('ses_sub'), title: 'Research the parser', run: RunId.parse('run_sub') };
    const other = { session: SessionId.parse('ses_other'), title: 'Write the docs', run: RunId.parse('run_other') };
    const tray = mount(ApprovalTray, { props: { items: [
      { id: ApprovalId.parse('apr_a'), fn: QualifiedName.parse('fs/write_file'), description: '', args: { path: 'a.md' }, rememberable: true, subagent },
      { id: ApprovalId.parse('apr_b'), fn: QualifiedName.parse('fs/bash'), description: '', args: { command: 'npm test' }, rememberable: true, subagent },
      { id: ApprovalId.parse('apr_c'), fn: QualifiedName.parse('fs/delete'), description: '', args: undefined, rememberable: true, subagent: other },
      { id: ApprovalId.parse('apr_d'), fn: QualifiedName.parse('fs/bash'), description: '', args: undefined, rememberable: false, preview: { title: 'fs/bash touches sensitive files', irreversible: false, parts: [] }, subagent },
    ] } });
    expect(tray.get('[data-testid=approval-asker]').text()).toBe('Asked by the subagent “Research the parser”');
    expect(tray.get('[data-testid=approvals-others]').text()).toContain('Write the docs');
    // the one with a preview (sensitive files) needs its own card, as Approve all's rule says
    expect(tray.get('[data-testid=approve-subagent]').text()).toBe('Approve all 2 from this subagent');
    expect(tray.get('[data-testid=subagent-own]').text()).toBe('1 more need their own card');
    await tray.get('[data-testid=approve-subagent]').trigger('click');
    expect(tray.emitted('decideAll')?.[0]).toEqual([['apr_a', 'apr_b'], true, 'once']);
  });
});

describe('RunControl', () => {
  it('lets a person pick which running fns to pause, or all', async () => {
    const runs = [
      { run: RunId.parse('run_a'), fn: 'fs/bash', status: 'running', pause: true, resume: false, cancel: true },
      { run: RunId.parse('run_b'), fn: 'fs/glob', status: 'running', pause: false, resume: false, cancel: true },
    ] as const;
    const control = mount(RunControl, { props: { controls: { pause: true, cancel: true, uncancellable: [], undoLastTurn: false, runs: [...runs] }, running: true, paused: false, stopping: false }, attachTo: document.body });
    await control.get('[data-testid=stop]').trigger('click');
    await nextTick();
    const box = (id: string): HTMLInputElement | null => document.body.querySelector<HTMLInputElement>(`input[data-run=${id}]`);
    expect(box('run_a')?.checked).toBe(true);
    box('run_a')?.click();
    await nextTick();
    // only run_b is chosen now, and it can't pause
    expect(document.body.querySelector<HTMLButtonElement>('[data-verb=pause]')?.disabled).toBe(true);
    document.body.querySelector<HTMLButtonElement>('[data-verb=cancel]')?.click();
    expect(control.emitted('control')?.[0]).toEqual(['cancel', ['run_b']]);
    control.unmount();
  });
});

describe('Composer', () => {
  const base = {
    text: '', placeholder: 'Message', tokens: [], canSend: true, sending: false, running: false, paused: false, stopping: false,
    picker: { open: false, kind: undefined, items: [], active: 0, loading: false }, files: [], replyAll: { shown: false, on: false }, answerers: 'Chat agent will answer',
    canAttach: true, voice: { available: true, state: 'idle' as const, startedAt: 0, problem: '', heard: '' }, now: T0, touch: false,
  };

  it('shows what dictation has heard while recording and transcribing, and nothing otherwise', () => {
    const live = mount(Composer, { props: { ...base, voice: { ...base.voice, state: 'recording' as const, heard: 'water the tomatoes' } } });
    expect(live.get('[data-testid="heard"]').text()).toBe('water the tomatoes');
    const idle = mount(Composer, { props: { ...base, voice: { ...base.voice, heard: 'old words' } } });
    expect(idle.find('[data-testid="heard"]').exists()).toBe(false);
  });

  it('keeps the text on its own full-width row above the tools, and stacks for good once it needs a second line', async () => {
    const composer = mount(Composer, { props: base, attachTo: document.body });
    const box = composer.get('[data-testid=composer-box]');
    // the text field comes first, the tools row under it
    expect(box.element.firstElementChild?.classList.contains('field')).toBe(true);
    expect(box.element.lastElementChild?.classList.contains('tools')).toBe(true);
    expect(box.classes()).not.toContain('stacked');
    const area = composer.get('textarea');
    area.element.focus();
    await composer.setProps({ text: 'one' });
    await nextTick();
    await nextTick();
    expect(box.classes()).not.toContain('stacked');
    await composer.setProps({ text: 'one\ntwo' });
    await nextTick();
    await nextTick();
    expect(box.classes()).toContain('stacked');
    // back to one line: it stays stacked (no flipping while typing), and the same textarea keeps focus
    await composer.setProps({ text: 'one' });
    await nextTick();
    await nextTick();
    expect(box.classes()).toContain('stacked');
    expect(composer.get('textarea').element).toBe(area.element);
    expect(document.activeElement).toBe(area.element);
    // emptied (sent): one row again
    await composer.setProps({ text: '' });
    await nextTick();
    await nextTick();
    expect(box.classes()).not.toContain('stacked');
    composer.unmount();
  });

  it('sends on Enter with a keyboard, breaks lines with Shift+Enter, and leaves Enter to the textarea on touch', () => {
    const composer = mount(Composer, { props: base, attachTo: document.body });
    const area = composer.get('textarea').element;
    key(area, 'Enter');
    key(area, 'Enter', { shiftKey: true });
    expect(composer.emitted('send')).toHaveLength(1);
    const touch = mount(Composer, { props: { ...base, touch: true }, attachTo: document.body });
    key(touch.get('textarea').element, 'Enter');
    expect(touch.emitted('send')).toBeUndefined();
    key(touch.get('textarea').element, 'Enter', { ctrlKey: true });
    expect(touch.emitted('send')).toHaveLength(1);
  });

  it('gives arrows, Enter and Escape to the picker only while it is open', () => {
    const items = [{ kind: 'command' as const, key: 'c', command: { name: 'tree', context: 'fs/tree' as const, args: [], description: 'Tree' } }];
    const composer = mount(Composer, { props: { ...base, text: '/t', picker: { open: true, kind: 'command' as const, items, active: 0, loading: false } }, attachTo: document.body });
    const area = composer.get('textarea').element;
    key(area, 'ArrowDown');
    key(area, 'Enter');
    key(area, 'Escape');
    expect(composer.emitted('pickerMove')?.[0]).toEqual([1]);
    expect(composer.emitted('pick')?.[0]).toEqual([items[0]]);
    expect(composer.emitted('pickerDismiss')).toHaveLength(1);
    expect(composer.emitted('send')).toBeUndefined();
    expect(composer.get('[data-testid=composer-picker]').text()).toContain('/tree');
  });

  it('offers Stop with only what the turn allows, recalls on Up, and shows staged files and the reply strip', async () => {
    const composer = mount(Composer, {
      props: {
        ...base, running: true, controls: { pause: false, cancel: true, uncancellable: [RunId.parse('run_s')], undoLastTurn: false },
        files: [{ id: 1, name: 'a.txt', size: 10, mime: 'text/plain', status: 'uploading', progress: 0.4 }], reply: { author: 'Chat agent', excerpt: 'Sure' },
      },
      attachTo: document.body,
    });
    await composer.get('[data-testid=stop]').trigger('click');
    await nextTick();
    const enabled = [...document.body.querySelectorAll<HTMLButtonElement>('[data-testid=run-control] [data-verb]')].filter((b) => !b.disabled).map((b) => b.dataset['verb']);
    expect(enabled).toEqual(['cancel']);
    expect(document.body.textContent).toContain('1 run will finish');
    document.body.querySelector<HTMLButtonElement>('[data-verb=cancel]')?.click();
    expect(composer.emitted('control')?.[0]).toEqual(['cancel', undefined]);
    key(composer.get('textarea').element, 'ArrowUp');
    expect(composer.emitted('recall')).toHaveLength(1);
    expect(composer.get('[data-testid=staged-files]').text()).toContain('40%');
    await composer.get('[data-testid=reply-strip] button').trigger('click');
    expect(composer.emitted('clearReply')).toHaveLength(1);
  });

  it('marks chips in the text and attaches pasted files', async () => {
    const composer = mount(Composer, { props: { ...base, text: 'see @harness.md now', tokens: ['@harness.md'] } });
    expect(composer.get('mark.chip').text()).toBe('@harness.md');
    const file = new File(['png'], 'shot.png', { type: 'image/png' });
    const paste = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(paste, 'clipboardData', { value: { files: [file] } });
    composer.get('textarea').element.dispatchEvent(paste);
    expect(composer.emitted('attach')?.[0]).toEqual([[file]]);
  });
});

describe('mentions', () => {
  it('asks for a card after a short hover, and draws its states', async () => {
    vi.useFakeTimers();
    const chip = mount(MentionChip, { props: { label: 'harness.md', provider: 'fs/files' } });
    await chip.trigger('mouseenter');
    expect(chip.emitted('hover')).toBeUndefined();
    vi.advanceTimersByTime(250);
    expect(chip.emitted('hover')).toHaveLength(1);
    const loading = mount(HoverCard, { props: { label: 'x', hover: undefined, loading: true } });
    expect(loading.find('[aria-label=Loading]').exists()).toBe(true);
    const gone = mount(HoverCard, { props: { label: 'harness.md', hover: undefined, loading: false } });
    expect(gone.text()).toContain("harness.md isn't available right now.");
    const card = mount(HoverCard, { props: { label: 'x', loading: false, hover: { title: 'harness.md', fields: [{ label: 'Size', value: '12 KB' }], open: { resource: 'file:///docs/harness.md' } } } });
    expect(card.text()).toContain('Size12 KB');
    await card.get('button').trigger('click');
    expect(card.emitted('open')).toHaveLength(1);
  });
});

describe('session list and header', () => {
  it('lists chats with live dots, and renames in place', async () => {
    const items = [summary({ id: 'ses_1', title: 'Router', status: 'running', updatedAt: T0 }), summary({ id: 'ses_2', title: 'Docs', updatedAt: T0 - 3_600_000 })];
    const list = mount(SessionList, {
      props: { items, current: SessionId.parse('ses_1'), search: '', archived: false, loading: false, loaded: true, hasMore: false, loadingMore: false, creating: false, now: T0 },
      attachTo: document.body,
    });
    const rows = list.findAll('[data-testid=session-row]');
    expect(rows.map((r) => r.attributes('data-status'))).toEqual(['running', 'idle']);
    expect(rows[0]?.text()).toContain('Working');
    expect(rows[1]?.text()).toContain('1h');
    await rows[1]?.get('.open').trigger('click');
    expect(list.emitted('open')?.[0]).toEqual(['ses_2']);
    await list.get('[data-testid=new-chat]').trigger('click');
    expect(list.emitted('create')).toHaveLength(1);
  });

  it('keeps New chat, the count, the search and filter icons and the sort-and-show menu in one toolbar row (plan 2026-12-08 Phase 4 item 1)', async () => {
    const items = [summary({ id: 'ses_1', title: 'Router', updatedAt: T0 })];
    const base = { items, search: '', archived: false, loading: false, loaded: true, hasMore: false, loadingMore: false, creating: false, now: T0 };
    const list = mount(SessionList, { props: base, attachTo: document.body });
    const bar = list.get('[data-testid=list-search]');
    expect(bar.classes()).toContain('compact');
    for (const id of ['new-chat', 'search-open', 'filter-open', 'sort']) { expect(bar.find(`[data-testid=${id}]`).exists()).toBe(true); }
    // New chat is its words, no icon
    expect(bar.get('[data-testid=new-chat]').text()).toBe('New chat');
    expect(bar.find('[data-testid=new-chat] svg').exists()).toBe(false);
    // the box stays closed until asked for; the count is the row's caption
    expect(list.find('input').exists()).toBe(false);
    expect(list.find('[data-testid=list-count]').exists()).toBe(false);
    expect(list.get('[data-testid=list-caption]').text()).toBe('1 chat');
    await list.setProps({ items: [...items, summary({ id: 'ses_2', title: 'Docs', updatedAt: T0 })], hasMore: true });
    expect(list.get('[data-testid=list-caption]').text()).toBe('2+ chats');
    // the archive switch is in the sort's menu
    await list.get('[data-testid=sort]').trigger('click');
    const show = [...document.querySelectorAll<HTMLElement>('[role=menuitem]')].find((item) => item.textContent.includes('Show archived chats'));
    expect(show).toBeDefined();
    show?.click();
    expect(list.emitted('archived')?.[0]).toEqual([true]);
    await list.setProps({ archived: true });
    expect(list.get('[data-testid=list-caption]').text()).toBe('2+ archived chats');
    await list.get('[data-testid=show-active]').trigger('click');
    expect(list.emitted('archived')?.[1]).toEqual([false]);
    // the hide button shows only where the list has its own column
    expect(list.find('[data-testid=hide-list]').exists()).toBe(false);
    await list.setProps({ hideable: true });
    await list.get('[data-testid=hide-list]').trigger('click');
    expect(list.emitted('hide')).toHaveLength(1);
    list.unmount();
  });

  it('opens the search over the toolbar from its icon, focused, and closes it with ×, Escape or leaving it empty', async () => {
    const items = [summary({ id: 'ses_1', title: 'Router', updatedAt: T0 })];
    const base = { items, search: '', archived: false, loading: false, loaded: true, hasMore: false, loadingMore: false, creating: false, now: T0 };
    const list = mount(SessionList, { props: base, attachTo: document.body });
    const opener = list.get('[data-testid=search-open]');
    expect(opener.attributes('aria-expanded')).toBe('false');
    // the icon opens the box over the row, focused, the count its placeholder
    await opener.trigger('click');
    await flushPromises();
    const input = list.get<HTMLInputElement>('[data-testid=search-overlay] input');
    expect(document.activeElement).toBe(input.element);
    expect(input.attributes('placeholder')).toBe('1 chat');
    expect(list.get('[data-testid=list-search]').classes()).toContain('open');
    expect(opener.attributes('aria-expanded')).toBe('true');
    // Escape in an empty box closes it, focus back on the icon
    await input.trigger('keydown', { key: 'Escape' });
    await flushPromises();
    expect(list.find('[data-testid=search-overlay]').exists()).toBe(false);
    expect(document.activeElement).toBe(opener.element);
    // leaving an empty box closes it
    await opener.trigger('click');
    await flushPromises();
    const outside = document.createElement('button');
    document.body.append(outside);
    outside.focus();
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    await flushPromises();
    expect(list.find('[data-testid=search-overlay]').exists()).toBe(false);
    // a search in the query (the URL) opens it and keeps it open when focus leaves; Escape leaves it be
    await list.setProps({ search: 'router' });
    await flushPromises();
    expect(list.find('[data-testid=search-overlay]').exists()).toBe(true);
    list.get<HTMLInputElement>('[data-testid=search-overlay] input').element.focus();
    outside.focus();
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    await list.get('[data-testid=search-overlay] input').trigger('keydown', { key: 'Escape' });
    await flushPromises();
    expect(list.find('[data-testid=search-overlay]').exists()).toBe(true);
    // × empties it and closes it
    await list.get('[data-testid=search-close]').trigger('click');
    await flushPromises();
    expect(list.emitted('search')?.at(-1)).toEqual(['']);
    expect(list.find('[data-testid=search-overlay]').exists()).toBe(false);
    // the filter icon opens the box with its filter menu
    await list.get('[data-testid=filter-open]').trigger('click');
    await flushPromises();
    expect(list.find('[data-testid=search-overlay]').exists()).toBe(true);
    expect(list.get('[data-testid=search-filter]').attributes('aria-expanded')).toBe('true');
    outside.remove();
    list.unmount();
  });

  it('groups by folder or not from the sort menu, makes a new folder there, and says when there are none', async () => {
    const items = [summary({ id: 'ses_1', title: 'Router', updatedAt: T0 }), summary({ id: 'ses_2', title: 'Flights', updatedAt: T0 - 1 })];
    const base = { items, search: '', archived: false, loading: false, loaded: true, hasMore: false, loadingMore: false, creating: false, now: T0, current: SessionId.parse('ses_2') };
    const list = mount(SessionList, { props: base, attachTo: document.body });
    const menuItem = (text: string): HTMLElement | undefined => [...document.querySelectorAll<HTMLElement>('[role=menuitem]')].find((item) => item.textContent.includes(text));
    await list.get('[data-testid=sort]').trigger('click');
    await flushPromises();
    expect(menuItem('Group by folder')?.textContent).toContain('On');
    expect(menuItem('No folders yet')?.getAttribute('aria-disabled')).toBe('true');
    menuItem('New folder')?.click();
    await flushPromises();
    // the open chat is ticked to start; a name and Create files every ticked chat
    const boxes = [...document.querySelectorAll<HTMLInputElement>('[data-testid=new-folder-chat] input')];
    expect(boxes.map((b) => b.checked)).toEqual([false, true]);
    const create = document.querySelector<HTMLButtonElement>('[data-testid=new-folder-create]');
    expect(create?.disabled).toBe(true);
    const name = document.querySelector<HTMLInputElement>('[data-testid=new-folder-name] input, input[data-testid=new-folder-name]');
    if (name === null) { throw new Error('no name box'); }
    name.value = 'Trips';
    name.dispatchEvent(new Event('input'));
    boxes[0]?.click();
    await flushPromises();
    create?.click();
    await flushPromises();
    expect(list.emitted('folder')).toEqual([['ses_1', 'Trips'], ['ses_2', 'Trips']]);
    // with folders, grouping off shows the list flat, no headings
    await list.setProps({ items: items.map((item) => ({ ...item, folder: 'Trips' })) });
    expect(list.findAll('[data-testid=session-folder]')).toHaveLength(1);
    await list.get('[data-testid=sort]').trigger('click');
    await flushPromises();
    expect(menuItem('No folders yet')).toBeUndefined();
    menuItem('Group by folder')?.click();
    await flushPromises();
    expect(list.findAll('[data-testid=session-folder]')).toHaveLength(0);
    expect(list.findAll('[data-testid=session-row]')).toHaveLength(2);
    list.unmount();
  });

  it('lists chats under their folders, folders by name first, which fold, and moves a chat to a folder (plan 2026-12-08 Phase 4 item 3)', async () => {
    const items = [
      summary({ id: 'ses_1', title: 'Router', updatedAt: T0 }), summary({ id: 'ses_2', title: 'Flights', updatedAt: T0 - 1, folder: 'Trips' }),
      summary({ id: 'ses_3', title: 'Budget', updatedAt: T0 - 2, folder: 'Work' }), summary({ id: 'ses_4', title: 'Hotels', updatedAt: T0 - 3, folder: 'Trips' }),
    ];
    const list = mount(SessionList, { props: { items, search: '', archived: false, loading: false, loaded: true, hasMore: false, loadingMore: false, creating: false, now: T0 }, attachTo: document.body });
    const folders = list.findAll('[data-testid=session-folder]');
    expect(folders.map((f) => f.attributes('data-folder'))).toEqual(['Trips', 'Work']);
    expect(folders[0]?.findAll('[data-testid=session-row]').map((r) => r.attributes('data-session'))).toEqual(['ses_2', 'ses_4']);
    const titles = list.findAll('[data-testid=session-row]').map((r) => r.attributes('data-session'));
    expect(titles).toEqual(['ses_2', 'ses_4', 'ses_3', 'ses_1']);
    // the chats in no folder get a heading of their own once there are folders
    expect(list.get('[data-testid=session-loose-head]').text()).toBe('Other chats');
    await folders[0]?.get('[data-testid=folder-head]').trigger('click');
    expect(list.get('[data-folder=Trips] [data-testid=folder-head]').attributes('aria-expanded')).toBe('false');
    expect(list.findAll('[data-folder=Trips] [data-testid=session-row]')).toHaveLength(0);
    // the loose chat's menu: Move to folder, then an existing folder
    const row = list.get('[data-session=ses_1]');
    await row.get('.menu').trigger('click');
    [...document.querySelectorAll<HTMLElement>('[role=menuitem]')].find((item) => item.textContent.includes('Move to folder'))?.click();
    await nextTick();
    const choices = [...document.querySelectorAll<HTMLElement>('[data-testid=folder-choice]')];
    expect(choices.map((c) => c.textContent.trim())).toEqual(['Trips', 'Work']);
    choices[1]?.click();
    expect(list.emitted('folder')?.[0]).toEqual(['ses_1', 'Work']);
    list.unmount();
  });

  it('leaves the empty state to the chat home when it shows beside the list', async () => {
    const base = { items: [], search: '', archived: false, loading: false, loaded: true, hasMore: false, loadingMore: false, creating: false, now: T0 };
    expect(mount(SessionList, { props: base }).text()).toContain('No chats yet');
    const beside = mount(SessionList, { props: { ...base, homeShown: true } });
    expect(beside.text()).not.toContain('No chats yet');
    expect(beside.findAll('[data-testid=new-chat]')).toHaveLength(1);
    await beside.setProps({ search: 'zzz' });
    expect(beside.text()).toContain('No chats match');
  });

  it('keeps the phone header to one row, with the rest in its menu', async () => {
    const header = mount(ChatHeader, { props: { title: 'Router', status: 'running', people: [{ name: 'Ada', agent: false }], compact: true, canUndo: true, hasTurn: true, archived: false }, attachTo: document.body });
    expect(header.find('[data-testid=open-tree]').exists()).toBe(false);
    expect(header.get('[data-testid=session-status]').text()).toBe('Working');
    await header.get('[data-testid=open-sessions]').trigger('click');
    expect(header.emitted('sessions')).toHaveLength(1);
    await header.get('[data-testid=chat-title]').trigger('click');
    await header.get('[data-testid=title-input]').setValue('Router v2');
    await header.get('[data-testid=title-input]').trigger('keydown', { key: 'Enter' });
    expect(header.emitted('rename')?.[0]).toEqual(['Router v2']);
  });
});

describe('inspectors', () => {
  it('draws a nested tree with live statuses and LLM leaves', async () => {
    const nested = tree({ children: [tree({ run: { id: RunId.parse('run_c'), fn: 'fs/edit', status: 'running', cost: 0, totalCost: 0 }, llmCalls: [], children: [tree({ run: { id: RunId.parse('run_g'), fn: 'fs/read_file', status: 'queued', cost: 0, totalCost: 0 }, llmCalls: [] })] })] });
    const view = mount(TurnTree, { props: { tree: nested, loading: false, live: (id) => (id === 'run_c' ? 'done' : undefined) } });
    expect(view.findAll('[data-testid=tree-node]')).toHaveLength(3);
    expect(view.get('[data-run=run_c] [data-status]').attributes('data-status')).toBe('done');
    await view.get('[data-testid=tree-llm]').trigger('click');
    expect(view.emitted('llm')?.[0]).toEqual(['llm_1']);
  });

  it('shows a tool row’s own cost (its args and its large result, scaled to actual), never $0, with its share of the turn', () => {
    const read = tree({ run: { id: RunId.parse('run_read'), fn: 'fs/read_file', status: 'done', cost: 0, totalCost: 0, toolCost: { cost: 0.0045, inputTokens: 5_000, cachedTokens: 0, outputTokens: 12, calls: 1, resultTokens: 5_000, method: 'scaled' } }, llmCalls: [] });
    const free = tree({ run: { id: RunId.parse('run_free'), fn: 'fs/list', status: 'done', cost: 0, totalCost: 0 }, llmCalls: [] });
    const guessed = tree({ run: { id: RunId.parse('run_guess'), fn: 'fs/grep', status: 'done', cost: 0, totalCost: 0, toolCost: { cost: 0.00002, inputTokens: 20, cachedTokens: 0, outputTokens: 4, calls: 1, resultTokens: 20, method: 'estimated' } }, llmCalls: [] });
    const view = mount(TurnTree, { props: { tree: tree({ run: { id: RunId.parse('run_root'), fn: 'hub/chat', status: 'done', cost: 0.009, totalCost: 0.009 }, children: [read, free, guessed] }), loading: false, live: () => undefined } });
    const cost = (run: string) => view.get(`[data-run=${run}] [data-testid=run-cost]`);
    expect(cost('run_read').text()).toBe('$0.0045');
    expect(cost('run_read').attributes('title')).toContain('its args and its result in 1 later model call: $0.0045 (in 5.0k, out 12 tokens, scaled to actual)');
    expect(cost('run_read').attributes('title')).toContain('50% of the whole');
    expect(cost('run_free').text()).toBe('$0');
    expect(cost('run_guess').text()).toBe('~<$0.0001');
  });

  it('folds a step’s tries into one model call, says why each failed, and counts the retries in the summary', async () => {
    const step = {
      id: LlmInteractionId.parse('llm_3'), model: 'claude-x', status: 'done' as const, cost: 0.0042, iteration: 0,
      attempts: [
        { id: LlmInteractionId.parse('llm_1'), model: 'claude-x', status: 'failed' as const, cost: 0, error: 'Number of request tokens has exceeded your per-minute rate limit', failure: { kind: 'rate-limit' as const, status: 429, retryIn: 12_000 } },
        { id: LlmInteractionId.parse('llm_2'), model: 'claude-x', status: 'failed' as const, cost: 0.0012, error: 'terminated', failure: { kind: 'connection' as const, retryIn: 8_000 } },
      ],
    };
    const stopped = { id: LlmInteractionId.parse('llm_4'), model: 'claude-x', status: 'aborted' as const, cost: 0, iteration: 1, error: 'a newer message took over', failure: { kind: 'stopped' as const, by: 'newer-message' as const } };
    const view = mount(TurnTree, { props: { tree: tree({ llmCalls: [step, stopped] }), loading: false, live: () => undefined } });
    const rows = view.findAll('[data-testid=tree-llm-row]');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.get('[data-testid=tree-llm-attempts]').text()).toBe('attempts: 3 (2 failed)');
    expect(rows[0]?.text()).toContain('$0.0042');
    expect(rows[1]?.get('[data-testid=tree-llm-reason]').text()).toBe('a newer message took over');
    await rows[0]?.get('[data-testid=tree-llm-why-toggle]').trigger('click');
    const tries = rows[0]?.get('[data-testid=tree-llm-tries]').text() ?? '';
    expect(tries).toContain('429 · rate limited · retrying in 12s');
    expect(tries).toContain('connection dropped · retrying in 8s');
    expect(tries).toContain('per-minute rate limit');
    expect(view.get('[data-testid=tree-retries]').text()).toBe('2 retries');
  });

  it('shows what the model saw, with the hub’s additions picked out', async () => {
    const call = mount(LlmCallDetails, { props: { call: llmCall() } });
    expect(call.get('[data-testid=llm-cost]').text()).toBe('$0.002');
    expect(call.get('[data-testid=llm-messages]').text()).toContain('<local-time> 9:30');
    expect(call.text()).toContain('You are the chat agent.');
  });

  it('says a call past the hub’s keep time lost what it saw and its answer, keeping its cost', async () => {
    const plain = mount(LlmCallDetails, { props: { call: llmCall() } });
    expect(plain.find('[data-testid=llm-call-pruned]').exists()).toBe(false);
    const { response: _gone, ...rest } = llmCall();
    const call = mount(LlmCallDetails, { props: { call: { ...rest, request: { messages: [] }, prunedAt: Date.UTC(2026, 11, 1) } } });
    expect(call.get('[data-testid=llm-call-pruned]').text()).toContain('past the time this hub keeps them');
    expect(call.get('[data-testid=llm-cost]').text()).toBe('$0.002');
    expect(call.text()).toContain('Removed, past the time this hub keeps it.');
    const tabNamed = (name: string) => { const found = call.findAll('[role=tab]').find((tab) => tab.text().startsWith(name)); expect(found).toBeDefined(); return found; };
    await tabNamed('Answer')?.trigger('click');
    expect(call.text()).not.toContain('No answer yet.');
    await tabNamed('Tools')?.trigger('click');
    expect(call.text()).not.toContain('No tools were offered.');
  });

  it('lists how the request was made, step by step, the slowest marked, when the hub kept it', () => {
    const plain = mount(LlmCallDetails, { props: { call: llmCall() } });
    expect(plain.find('[data-testid=llm-call-prep]').exists()).toBe(false);
    const call = mount(LlmCallDetails, { props: { call: { ...llmCall(), prep: [{ name: 'begin', start: 0, ms: 2 }, { name: 'enrich.decide', start: 2, ms: 4_000, after: ['begin'] }, { name: 'agent.request', start: 4_002, ms: 3 }] } } });
    const prep = call.get('[data-testid=llm-call-prep]');
    expect(prep.get('summary').text()).toBe('4.0s · 3 steps');
    expect(prep.findAll('li').map((li) => li.get('.prep-name').text())).toEqual(['begin', 'enrich.decide', 'agent.request']);
    expect(prep.get('li.slow .prep-name').text()).toBe('enrich.decide');
    expect(prep.findAll('li')[1]?.attributes('title')).toBe('after begin');
  });

  it('shows the cost so far and every budget in its tooltip', async () => {
    const meter = mount(BudgetMeter, {
      props: { spent: 0.5, meter: { label: 'This session', fraction: 0.9, tone: 'warn', text: '$0.05 left · This session', rows: [{ key: BudgetId.parse('bgt_1'), label: 'This session', left: 0.05, tightest: true }] } },
      attachTo: document.body,
    });
    expect(meter.get('[data-testid=session-cost]').text()).toBe('$0.50');
    expect(meter.get('[data-testid=budget-meter]').classes()).toContain('tone-warn');
    await meter.get('[data-testid=budget-meter]').trigger('click');
    await nextTick();
    expect(document.body.textContent).toContain('tightest');
  });

  it('labels the budget bar, and breaks the whole chat’s cost down on tap: turns, subagents, summaries, retries and tools', async () => {
    const meter = mount(BudgetMeter, {
      props: {
        spent: 5.63, meter: { label: 'Each turn', fraction: 0.25, tone: 'ok', text: '$0.75 left · Each turn', rows: [{ key: 'turn', label: 'Each turn', left: 0.75, tightest: true }] },
        cost: { total: 5.63, chat: 1.2, subagents: 4.1, summaries: 0.33, background: 0, thisTurn: 0.7, lastTurn: 0.2, calls: 40, retries: 3, rest: { system: 0.5, history: 3.6, reasoning: 0.3, text: 0, unsplit: 0.32996 }, byTool: [{ fn: 'fs/read', cost: 0.9, calls: 12, estimated: false }, { fn: 'fs/grep', cost: 0.00004, calls: 2, estimated: true }] },
      },
      attachTo: document.body,
    });
    expect(meter.get('[data-testid=budget-bar]').attributes('title')).toBe('Budget used: 25% of Each turn');
    expect(meter.get('[data-testid=budget-meter]').attributes('title')).toContain('This chat has spent $5.63 in all');
    // the status bar counts the retries when there were any
    expect(meter.get('[data-testid=session-retries]').text()).toBe('3 retries');
    // a compact row (a phone) leaves them to the breakdown, so the cost and its bar keep their room
    await meter.setProps({ compact: true });
    expect(meter.find('[data-testid=session-retries]').exists()).toBe(false);
    await meter.setProps({ compact: false });
    await meter.get('[data-testid=budget-meter]').trigger('click');
    await nextTick();
    const breakdown = document.querySelector('[data-testid=cost-breakdown]')?.textContent ?? '';
    for (const words of ['The chat’s own calls$1.20', 'Subagents$4.10', 'Summaries of older messages$0.33']) expect(breakdown).toContain(words);
    const turns = document.querySelector('[data-testid=cost-turns]')?.textContent ?? '';
    for (const words of ['This turn$0.70', 'Last turn$0.20']) expect(turns).toContain(words);
    expect(document.querySelector('[data-testid=cost-retries]')?.textContent).toContain('3 model calls were retried or stopped');
    const tools = document.querySelector('[data-testid=cost-by-tool]')?.textContent ?? '';
    for (const words of ['fs/read$0.90', 'fs/grep~<$0.0001', 'System prompt$0.50', 'Conversation$3.60', 'Reasoning$0.30', 'Not split by part']) expect(tools).toContain(words);
  });

  it('hides the cost when the hub shows this person no spending', () => {
    const meter = mount(BudgetMeter, { props: { spent: 0, cost: { total: 0, chat: 0, subagents: 0, summaries: 0, background: 0, calls: 0, retries: 0, rest: { system: 0, history: 0, reasoning: 0, text: 0, unsplit: 0 }, byTool: [], hidden: true } } });
    expect(meter.find('[data-testid=budget-meter]').exists()).toBe(false);
  });
});

describe('ChatScroller', () => {
  it('draws rows by key, marks the beginning, and asks for older history near the top', async () => {
    const scroller = mount(ChatScroller, {
      props: { items: [{ key: 'a' }, { key: 'b' }], hasOlder: true, loadingOlder: false, beginning: false },
      slots: { item: ({ item }: { item: { key: string } }) => h('p', item.key) },
    });
    expect(scroller.findAll('[data-key]').map((r) => r.attributes('data-key'))).toEqual(['a', 'b']);
    await scroller.get('[data-testid=thread]').trigger('scroll');
    expect(scroller.emitted('older')).toHaveLength(1);
    await scroller.setProps({ hasOlder: false, beginning: true });
    expect(scroller.find('[data-testid=beginning]').exists()).toBe(true);
    expect(scroller.find('[data-testid=jump-latest]').exists()).toBe(false);
  });
});

