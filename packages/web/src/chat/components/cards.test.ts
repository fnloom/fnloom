import { BudgetRule, ChatCapabilities, InstanceName, QualifiedName, RunId, SystemName, type ChatFnMode, type ModelInfo, type Notification } from '@fnloom/core';
import { mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import { nextTick } from 'vue';
import NotificationRow from '../../components/inbox/NotificationRow.vue';
import { notification } from '../../test/fakes.ts';
import { handlerCall, run, session, summary, T0, tree } from '../test/fakes.ts';
import AttachmentCard from './AttachmentCard.vue';
import { CARD_FOLDS, type CardFoldState, type CardFolds, type FoldCard } from '../state/card-folds.ts';
import BackgroundStrip from './BackgroundStrip.vue';
import BudgetCard from './BudgetCard.vue';
import ComposerMeta from './ComposerMeta.vue';
import HandlerCard from './HandlerCard.vue';
import HoverCard from './HoverCard.vue';
import LinkCard from './LinkCard.vue';
import FileChips from './FileChips.vue';
import ModelPicker from './ModelPicker.vue';
import PartList from './PartList.vue';
import PickerList from './PickerList.vue';
import RunCard from './RunCard.vue';
import SessionRow from './SessionRow.vue';
import SessionSettings from './SessionSettings.vue';
import TreeBranch from './TreeBranch.vue';
import TurnNotice from './TurnNotice.vue';

afterEach(() => { document.body.innerHTML = ''; });

describe('HandlerCard', () => {
  it('asks a yes-or-no question like an approval, with buttons named for what they do', async () => {
    const call = handlerCall({
      args: { command: 'seq 1 30', reason: 'not on the safe list' },
      decl: { description: 'Run this command? Your shell setting asks first.', args: { name: 'obj' }, returns: { name: 'bool' } },
    });
    const card = mount(HandlerCard, { props: { call, fn: 'fs/bash' } });
    expect(card.attributes('data-kind')).toBe('confirm');
    expect(card.get('.title').text()).toBe('Run this command? Your shell setting asks first.');
    expect(card.text()).toContain('Bash is waiting for your answer.');
    // its fn is a pill, as everywhere a fn is named
    expect(card.get('.description [data-testid=fn-pill]').attributes('data-fn')).toBe('fs/bash');
    expect(card.get('[data-testid=arg-list]').text()).toContain('seq 1 30');
    expect(card.find('[role=switch]').exists()).toBe(false);
    expect(card.get('[data-testid=handler-yes]').text()).toBe('Run');
    await card.get('[data-testid=handler-yes]').trigger('click');
    await card.get('[data-testid=handler-no]').trigger('click');
    expect(card.emitted('answer')).toEqual([[true], [false]]);
  });

  it('asks anything else with a form built from the answer type', () => {
    const call = handlerCall({ decl: { description: 'Pick a folder', args: { name: 'obj' }, returns: { name: 'text' } } });
    const card = mount(HandlerCard, { props: { call, fn: 'fs/write_file' } });
    expect(card.attributes('data-kind')).toBe('form');
    expect(card.find('[data-testid=handler-yes]').exists()).toBe(false);
    expect(card.find('[data-testid=gin-submit]').exists()).toBe(true);
  });
});

describe('RunCard', () => {
  it('says a run blocked on the person waits for them, instead of looking busy', () => {
    const card = mount(RunCard, { props: { run: { ...run({ status: 'running', fn: 'fs/bash', args: { command: 'seq 1 30' } }), asking: true }, now: T0, collapsed: false } });
    expect(card.attributes('data-status')).toBe('waiting');
    expect(card.classes()).not.toContain('active');
    expect(card.get('[data-testid=run-status]').text()).toContain('Waiting for your answer');
  });
});

describe('BackgroundStrip', () => {
  it('lists background runs with their time, opening one on tap, and hides when there are none', async () => {
    const runs = [run({ id: 'run_bg', fn: 'fs/bash', status: 'running', background: true, startedAt: T0 - 5_000 })];
    const strip = mount(BackgroundStrip, { props: { runs, now: T0 } });
    expect(strip.get('[data-testid=background-strip]').text()).toContain('Bash');
    expect(strip.text()).toContain('5.0s');
    await strip.get('[data-run=run_bg]').trigger('click');
    expect(strip.emitted('open')).toEqual([[RunId.parse('run_bg')]]);
    await strip.setProps({ runs: [] });
    expect(strip.find('[data-testid=background-strip]').exists()).toBe(false);
  });

  it('is one chip per run with no fn pill inside, and on a phone folds several to "2 running" (Phase 3 item 3)', async () => {
    const runs = [
      run({ id: 'run_a', fn: 'hub/subagent', status: 'running', background: true, startedAt: T0 - 5_000 }),
      run({ id: 'run_b', fn: 'hub/subagent', status: 'running', background: true, startedAt: T0 - 9_000 }),
    ];
    const desk = mount(BackgroundStrip, { props: { runs, now: T0 } });
    expect(desk.find('[data-testid=fn-pill]').exists()).toBe(false);
    expect(desk.findAll('[data-run]')).toHaveLength(2);
    const phone = mount(BackgroundStrip, { props: { runs, now: T0, compact: true } });
    expect(phone.get('[data-testid=background-folded]').text()).toContain('2 running');
    expect(phone.find('[data-run]').exists()).toBe(false);
    await phone.get('[data-testid=background-folded]').trigger('click');
    await phone.get('[data-run=run_b]').trigger('click');
    expect(phone.emitted('open')).toEqual([[RunId.parse('run_b')]]);
  });
});

describe('AttachmentCard', () => {
  it('shows data without a renderer in the data viewer, its JSON a tap away', async () => {
    const data = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`k${i}`, i]));
    const card = mount(AttachmentCard, { props: { title: 'Diff', attachment: 'fs/diff', data } });
    expect(card.get('.title').text()).toBe('Diff');
    expect(card.get('.kind').text()).toBe('Diff');
    expect(card.get('[data-testid=attachment-data] [data-path=k7]').text()).toContain('7');
    await card.findAll('[data-testid=data-mode] [role=radio]')[1]?.trigger('click');
    expect(card.get('[data-testid=data-source]').text()).toContain('"k7": 7');
  });

  it("draws a change it has no renderer for as a plain diff from its before and after, never as raw JSON", () => {
    const before = ['# Plan', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'].join('\n');
    const after = ['# Plan', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'].join('\n');
    const card = mount(AttachmentCard, { props: { title: 'Edited plan.md', attachment: 'fs/diff', data: { path: 'docs/plan.md', before, after } } });
    expect(card.find('.peek').exists()).toBe(false);
    const diff = card.get('[data-testid=plain-diff]');
    expect(diff.findAll('.added').map((l) => l.text())).toEqual(['+nine']);
    expect(diff.find('.removed').exists()).toBe(false);
    expect(diff.get('.gap').text()).toBe('6 unchanged lines');
  });
});

describe('AttachmentCard folding (Phase 3 item 4)', () => {
  const data = { path: 'docs/plan.md', before: 'a\nb\n', after: 'a\nb\nc\nd\ne\nf\ng\n' };
  const withFolds = (state: CardFoldState) => {
    const toggled: Array<[FoldCard, boolean]> = [];
    const folds: CardFolds = { foldOf: () => state, toggle: (card, collapsed) => { toggled.push([card, collapsed]); } };
    const key: symbol = CARD_FOLDS;
    return { toggled, global: { provide: { [key]: folds } } };
  };

  it('collapses from its header to a line with the file and +5 −0, sharing its key with the call that made it', async () => {
    const { toggled, global } = withFolds('collapsed');
    const card = mount(AttachmentCard, { props: { title: 'Edited plan', attachment: 'fs/diff', data, run: 'run_e' }, global });
    expect(card.find('[data-testid=plain-diff]').exists()).toBe(false);
    expect(card.get('[data-testid=attachment-stats]').text()).toBe('+5 −0');
    expect(card.get('[data-testid=attachment-title]').text()).toBe('Edited planplan.md');
    expect(card.get('[data-testid=attachment-title]').attributes('title')).toBe('docs/plan.md');
    expect(card.get('[data-testid=attachment-toggle]').attributes('aria-expanded')).toBe('false');
    await card.get('[data-testid=attachment-toggle]').trigger('click');
    expect(toggled).toEqual([[{ key: 'run_e', kind: 'diff' }, false]]);
  });

  it('shows "summary only" diffs as one line, and any other card by its kind', async () => {
    const summary = mount(AttachmentCard, { props: { title: 'Edited plan.md', attachment: 'fs/diff', data }, global: withFolds('summary').global });
    expect(summary.get('[data-testid=attachment-summary]').text()).toContain('+5 −0');
    expect(summary.find('[data-testid=attachment]').exists()).toBe(false);
    const { toggled, global } = withFolds('open');
    const table = mount(AttachmentCard, { props: { title: 'Rows', attachment: 'db/rows', data: { a: 1 }, viewKey: 'm1-a0' }, global });
    await table.get('[data-testid=attachment-toggle]').trigger('click');
    expect(toggled).toEqual([[{ key: 'card:m1-a0', kind: 'attachment:db/rows' }, true]]);
  });

  it('keeps its own state with no thread around it', async () => {
    const card = mount(AttachmentCard, { props: { title: 'Edited', attachment: 'fs/diff', data } });
    expect(card.find('[data-testid=plain-diff]').exists()).toBe(true);
    await card.get('[data-testid=attachment-toggle]').trigger('click');
    expect(card.find('[data-testid=plain-diff]').exists()).toBe(false);
  });
});

describe('LinkCard', () => {
  it('opens a web page in a new tab, and asks the chat to open resources, files and runs', async () => {
    const web = mount(LinkCard, { props: { link: { url: 'https://example.com/a', title: 'Example' } } });
    expect(web.get('a').attributes()).toMatchObject({ href: 'https://example.com/a', target: '_blank', rel: 'noopener noreferrer' });
    expect(web.text()).toContain('example.com');
    const resource = mount(LinkCard, { props: { link: { resource: 'file:///repo/docs/harness.md' } } });
    expect(resource.text()).toContain('harness.md');
    await resource.get('button').trigger('click');
    expect(resource.emitted('open')).toHaveLength(1);
    const file = mount(LinkCard, { props: { link: { file: { hash: 'a'.repeat(64), size: 2048, mime: 'text/plain' }, title: 'notes.txt' } } });
    expect(file.text()).toContain('text/plain · 2.0 KB');
    // a file a fn sent the person: a download
    const sent = mount(LinkCard, { props: { link: { file: { hash: 'b'.repeat(64), size: 4096, mime: 'application/pdf' }, title: 'report.pdf', uri: 'hub://resources/uploads/2026-12-09/report.pdf' } } });
    expect(sent.text()).toContain('report.pdf');
    expect(sent.text()).toContain('Download · application/pdf · 4.0 KB');
    await sent.get('button').trigger('click');
    expect(sent.emitted('open')).toEqual([[{ file: { hash: 'b'.repeat(64), size: 4096, mime: 'application/pdf' }, title: 'report.pdf', uri: 'hub://resources/uploads/2026-12-09/report.pdf' }]]);
    const runLink = mount(LinkCard, { props: { link: { run: RunId.parse('run_1'), title: 'The build' } } });
    expect(runLink.text()).toContain('Run details');
  });

  it('shows a script or data address as plain text, never a link (H2)', () => {
    for (const url of ['javascript:alert(document.cookie)', 'data:text/html,<script>1</script>', 'vbscript:x']) {
      const card = mount(LinkCard, { props: { link: { url, title: 'Bad' } } });
      expect(card.find('a').exists()).toBe(false);
      expect(card.get('[data-testid="link-card-plain"]').text()).toContain(url);
    }
  });
});

describe('TurnNotice', () => {
  it('says why the turn failed and offers a retry, or a fresh chat after repeated failures', async () => {
    const notice = mount(TurnNotice, { props: { reason: 'The model was unavailable.', failures: 1 } });
    expect(notice.text()).toContain('The model was unavailable.');
    await notice.get('[data-testid=retry]').trigger('click');
    expect(notice.emitted('retry')).toHaveLength(1);
    expect(notice.text()).not.toContain('New chat');
    await notice.setProps({ failures: 3 });
    await notice.findAll('button').find((b) => b.text() === 'New chat')?.trigger('click');
    expect(notice.emitted('fresh')).toHaveLength(1);
    expect(notice.find('[data-testid=continue]').exists()).toBe(false);
  });

  it('makes Continue the primary action for a turn that stopped at its step limit or was cancelled, with Retry beside it', async () => {
    const notice = mount(TurnNotice, { props: { reason: "I couldn't finish: hub/chat stopped after 24 iterations without an answer.", failures: 1, fatal: true, continuable: true } });
    expect(notice.text()).toContain('The agent stopped before it finished');
    const buttons = notice.findAll('.actions button');
    expect(buttons.map((b) => b.text())).toEqual(['Retry', 'Continue']);
    expect(notice.get('[data-testid=continue]').classes()).toContain('primary');
    expect(notice.get('[data-testid=retry]').classes()).not.toContain('primary');
    expect(notice.get('[data-testid=retry]').attributes('title')).toContain('Undo this turn');
    await notice.get('[data-testid=continue]').trigger('click');
    expect(notice.emitted('continue')).toHaveLength(1);
    expect(notice.emitted('retry')).toBeUndefined();
    // a stop that can carry on is no terminal banner
    expect(notice.get('[data-testid=turn-failed]').classes()).not.toContain('fatal');
  });
});

describe('HoverCard', () => {
  it("offers its type's methods on the thing, marking those that ask for more", async () => {
    const methods = [
      { fn: 'fs/Entry.reveal' as const, label: 'Reveal', description: 'Show it', own: undefined },
      { fn: 'fs/Entry.rename' as const, label: 'Rename', description: 'Rename it', own: { name: 'obj', props: { to: { type: { name: 'text' } } } } },
    ];
    const card = mount(HoverCard, { props: { label: 'a.md', loading: false, methods, hover: { title: 'a.md', value: { path: 'a.md' } } } });
    const buttons = card.findAll('[data-testid=hover-methods] button');
    expect(buttons.map((b) => b.text())).toEqual(['Reveal', 'Rename…']);
    await buttons[1]?.trigger('click');
    expect(card.emitted('method')?.[0]).toEqual([methods[1]]);
    await card.setProps({ hover: { title: 'a.md' } });
    expect(card.find('[data-testid=hover-methods]').exists()).toBe(false);
  });
});

describe('ComposerMeta fitting (Phase 3 item 5)', () => {
  it("never cuts a word short: when the words don't fit, they give way to icons that say what they are", async () => {
    const meta = mount(ComposerMeta, {
      props: { agent: 'Agent’s main helper', model: 'A model with a long name', systems: { total: 3, offline: 1 }, background: 2, spent: 0, compact: false, fnMode: 'auto' },
    });
    expect(meta.get('[data-testid=agent-picker]').text()).toContain('Agent’s main helper');
    expect(meta.get('[data-testid=systems-count]').text()).toBe('3 systems · 1 offline');
    // the row is narrower than its words need
    const row = meta.get('[data-testid=composer-meta]').element;
    Object.defineProperty(row, 'scrollWidth', { configurable: true, value: 640 });
    Object.defineProperty(row, 'clientWidth', { configurable: true, value: 360 });
    await meta.setProps({ background: 3 });
    await nextTick();
    await nextTick();
    expect(meta.get('[data-testid=composer-meta]').attributes('data-dense')).toBe('true');
    expect(meta.get('[data-testid=agent-picker]').text()).toBe('');
    expect(meta.get('[data-testid=agent-picker]').attributes('aria-label')).toBe('Agent’s main helper answers here');
    expect(meta.get('[data-testid=fn-mode-picker]').attributes('title')).toContain('Auto');
    expect(meta.get('[data-testid=systems-count]').text()).toBe('3 · 1');
    expect(meta.get('[data-testid=background-count]').text()).toBe('3');
    expect(meta.get('[data-testid=background-count]').attributes('aria-label')).toBe('3 in the background');
  });
});

describe('ComposerMeta fn mode button', () => {
  it('shows the current mode: its label, its own icon, and a tone for the risky ones', () => {
    const want: readonly (readonly [ChatFnMode, string, string])[] = [
      ['none', 'No fns', ''], ['read', 'Read only', ''], ['write', 'Up to write', ''], ['delete', 'Up to delete', 'warn'], ['auto', 'Auto', ''], ['full', 'Full access', 'danger'],
    ];
    for (const [fnMode, label, tone] of want) {
      const meta = mount(ComposerMeta, { props: { agent: 'A', systems: { total: 1, offline: 0 }, background: 0, spent: 0, compact: false, fnMode } });
      const button = meta.get('[data-testid=fn-mode-picker]');
      expect(button.text()).toBe(label);
      expect(button.attributes('aria-label')).toBe(`What the agent may do: ${label}`);
      expect(button.classes().includes('warn')).toBe(tone === 'warn');
      expect(button.classes().includes('danger')).toBe(tone === 'danger');
      meta.unmount();
    }
  });

  it('keeps a short name when the row is dense', async () => {
    const meta = mount(ComposerMeta, { props: { agent: 'Agent’s main helper', model: 'A long model name', systems: { total: 3, offline: 1 }, background: 2, spent: 0, compact: true, fnMode: 'full' } });
    const row = meta.get('[data-testid=composer-meta]').element;
    Object.defineProperty(row, 'scrollWidth', { configurable: true, value: 640 });
    Object.defineProperty(row, 'clientWidth', { configurable: true, value: 360 });
    await meta.setProps({ background: 3 });
    await nextTick();
    await nextTick();
    expect(meta.get('[data-testid=composer-meta]').attributes('data-dense')).toBe('true');
    expect(meta.get('[data-testid=fn-mode-picker]').text()).toBe('Full');
  });
});

describe('ComposerMeta', () => {
  it('switches agents from its menu and shows the model, which opens the model picker', async () => {
    const meta = mount(ComposerMeta, {
      props: {
        agent: 'Chat agent', agents: [{ fn: 'hub/chat', name: 'Chat agent' }, { fn: 'fs/explore', name: 'Explore agent' }], model: 'Llama (free)',
        systems: { total: 2, offline: 0 }, background: 1, spent: 0, compact: false, fnMode: 'auto',
      },
      attachTo: document.body,
    });
    expect(meta.get('[data-testid=model-chip]').text()).toBe('Model: Llama (free)');
    // what the agent may do: every mode, mildest first; picking one asks for it
    expect(meta.get('[data-testid=fn-mode-picker]').text()).toBe('Auto');
    await meta.get('[data-testid=fn-mode-picker]').trigger('click');
    await nextTick();
    await nextTick();
    const modes = [...document.querySelectorAll<HTMLElement>('[role=menuitem]')];
    expect(modes.map((i) => i.querySelector('.text')?.textContent.trim())).toEqual(['No fns', 'Read only', 'Up to write', 'Up to delete', 'Auto', 'Full access']);
    // the ceilings say they only limit, and each mode explains itself on hover (Phase 1 item 5)
    expect(modes.map((i) => i.querySelector('.hint')?.textContent.trim() ?? '')).toEqual(['', 'limit', 'limit', 'limit', 'a model asks', 'never asks']);
    expect(modes[3]?.title).toContain('A limit, not an approval');
    modes[1]?.click();
    expect(meta.emitted('fnMode')).toEqual([['read']]);
    await nextTick();
    await meta.get('[data-testid=agent-picker]').trigger('click');
    await nextTick();
    await nextTick();
    const items = [...document.querySelectorAll<HTMLElement>('[role=menuitem]')];
    expect(items.map((i) => i.textContent.trim())).toEqual(['Chat agent', 'Explore agent', 'Chat settings…']);
    items[1]?.click();
    expect(meta.emitted('agent')).toEqual([['fs/explore']]);
    await meta.get('[data-testid=model-chip]').trigger('click');
    expect(meta.emitted('model')).toHaveLength(1);
    expect(meta.get('[data-testid=background-count]').text()).toContain('1');
  });
});

/** Chat models as the hub lists them: a free one with tools, a paid one with vision and a long context. */
const MODELS: ModelInfo[] = [
  { id: 'meta/llama-free', provider: 'openrouter', name: 'Llama (free)', contextWindow: 131_072, pricing: { input: 0, output: 0 }, capabilities: ['chat', 'tools'] },
  { id: 'acme/vision-pro', provider: 'openrouter', name: 'Vision Pro', contextWindow: 1_000_000, pricing: { input: 3, output: 15 }, capabilities: ['chat', 'vision', 'reasoning'] },
];

describe('SessionSettings', () => {
  it('picks the agent, names the model and asks for the model picker', async () => {
    const record = session({ model: { model: 'meta/llama-free' } });
    const settings = mount(SessionSettings, {
      props: {
        session: record, systems: [], notify: 'all', agent: 'Chat agent', nameOf: () => 'Ada', openSections: ['look', 'model', 'agent', 'systems', 'limits', 'compaction', 'sharing'],
        agents: [{ fn: 'hub/chat', description: 'The chat agent.' }, { fn: 'fs/explore', description: 'Explores the files.' }],
        models: MODELS,
      },
    });
    expect(settings.text()).toContain('The chat agent.');
    expect(settings.get('[data-testid=session-model]').text()).toContain('Llama (free)');
    await settings.get('[data-testid=session-agent] select').setValue('fs/explore');
    await settings.get('[data-testid=change-model]').trigger('click');
    expect(settings.emitted('agent')).toEqual([['fs/explore']]);
    expect(settings.emitted('pickModel')).toHaveLength(1);
    expect(settings.get('[data-testid=people]').text()).toContain('Ada');
  });

  it('sets how the chat looks: the Detail level and how diffs show', async () => {
    const settings = mount(SessionSettings, {
      props: { session: session(), systems: [], notify: 'all', agent: 'Chat agent', nameOf: () => 'Ada', view: { detail: 'grouped-reasoning', diffs: 'open' } },
    });
    const look = settings.get('[data-testid=settings-section-look]');
    expect(look.text()).toContain('Detail');
    expect(look.text()).toContain('Show diffs');
    await look.get('[data-testid=view-detail] select').setValue('dense');
    await look.findAll('[data-testid=view-diffs] button').find((b) => b.text() === 'Summary only')?.trigger('click');
    expect(settings.emitted('detail')).toEqual([['dense']]);
    expect(settings.emitted('diffs')).toEqual([['summary']]);
  });

  it('lists a system\'s instances under its switch, each with its description and roots, and turns one on or off for this chat', async () => {
    const fs = ChatCapabilities.shape.systems.element.parse({
      name: 'fs', status: 'connected', enabled: true, held: false,
      instances: [
        { name: 'main', description: 'On desk-pc, roots: "project" /home/sam/project (writable).', machine: 'desk-pc', roots: [{ name: 'project', path: '/home/sam/project', writable: true }], connected: true, on: true },
        { name: 'sandbox', description: 'A throwaway folder.', roots: [{ name: 'test', path: '/srv/sandbox/test', writable: false }], connected: false, on: true },
      ],
    });
    const settings = mount(SessionSettings, { props: { session: session(), systems: [fs], notify: 'all', agent: 'Chat agent', nameOf: () => 'Ada', openSections: ['look', 'model', 'agent', 'systems', 'limits', 'compaction', 'sharing'] } });
    const list = settings.get('[data-testid=instances-fs]');
    expect(list.text()).toContain('All on: the agent asks you which to use');
    expect(list.text()).toContain('A throwaway folder.');
    expect(list.text()).toContain('"test" /srv/sandbox/test (read-only)');
    expect(list.text()).toContain('Away');
    await list.get('[data-testid=instance-fs-main] [role=switch]').trigger('click');
    expect(settings.emitted('instances')).toEqual([[{ fs: ['sandbox'] }]]);
    // with only sandbox on, it can't be turned off; turning main back on clears the choice
    await settings.setProps({ session: session({ instances: { [SystemName.parse('fs')]: [InstanceName.parse('sandbox')] } }) });
    expect(settings.get('[data-testid=instances-fs]').text()).toContain('Only sandbox is used here.');
    expect(settings.get('[data-testid=instance-fs-sandbox] [role=switch]').attributes('disabled')).toBeDefined();
    await settings.get('[data-testid=instance-fs-main] [role=switch]').trigger('click');
    expect(settings.emitted('instances')?.[1]).toEqual([{ fs: null }]);
  });
});

describe('ModelPicker', () => {
  it('searches, filters and sorts models, shows price and context, and picks one', async () => {
    const picker = mount(ModelPicker, { props: { models: MODELS, current: 'model:meta/llama-free' } });
    const names = (): string[] => picker.findAll('[data-model]').map((row) => row.attributes('data-model') ?? '');
    expect(names()).toEqual(['default', 'meta/llama-free', 'acme/vision-pro']);
    expect(picker.text()).toContain('Free');
    expect(picker.text()).toContain('131k context');
    expect(picker.text()).toContain('$3.00 in · $15.00 out per M tokens');
    expect(picker.get('[data-model="meta/llama-free"]').attributes('aria-selected')).toBe('true');
    await picker.get('[data-testid=model-search] input').setValue('free');
    expect(names()).toEqual(['default', 'meta/llama-free']);
    await picker.get('[data-testid=model-search] input').setValue('');
    await picker.get('[data-filter=vision]').trigger('click');
    expect(names()).toEqual(['default', 'acme/vision-pro']);
    await picker.get('[data-filter=vision]').trigger('click');
    await picker.findAll('[data-testid=model-sort] button').find((b) => b.text() === 'Context')?.trigger('click');
    expect(names()).toEqual(['default', 'acme/vision-pro', 'meta/llama-free']);
    await picker.get('[data-model="acme/vision-pro"]').trigger('click');
    await picker.get('[data-model=default]').trigger('click');
    expect(picker.emitted('pick')).toEqual([['model:acme/vision-pro'], ['default']]);
  });

  it('marks models that keep zero data retention, and shows one it rules out disabled with why', async () => {
    const blocked = 'Zero data retention is required, and no endpoint serves it.';
    const models: ModelInfo[] = [
      { id: 'meta/llama-free', provider: 'openrouter', name: 'Llama (free)', capabilities: ['chat'], zdr: true },
      { id: 'acme/vision-pro', provider: 'openrouter', name: 'Vision Pro', capabilities: ['chat'], zdr: false, blocked },
    ];
    const picker = mount(ModelPicker, { props: { models, current: 'default' } });
    expect(picker.get('[data-model="meta/llama-free"] [data-testid=model-zdr]').text()).toBe('ZDR');
    const ruledOut = picker.get('[data-model="acme/vision-pro"]');
    expect(ruledOut.attributes('disabled')).toBeDefined();
    expect(ruledOut.get('[data-testid=model-blocked]').text()).toBe(blocked);
    await ruledOut.trigger('click');
    expect(picker.emitted('pick')).toBeUndefined();
  });
});

describe('SessionRow', () => {
  it('asks the list to delete it from its menu', async () => {
    const row = mount(SessionRow, { props: { session: summary(), active: false, now: T0 }, attachTo: document.body });
    await row.get('[aria-haspopup=menu]').trigger('click');
    await nextTick();
    await nextTick();
    const remove = [...document.querySelectorAll<HTMLElement>('[role=menuitem]')].find((i) => i.textContent.includes('Delete'));
    remove?.click();
    expect(row.emitted('remove')).toHaveLength(1);
  });
});

describe('NotificationRow', () => {
  const at = (over: Partial<Notification>): Notification => ({ ...notification(), ...over });

  it('shows a failed turn in the danger tone', () => {
    const row = mount(NotificationRow, { props: { notification: at({ reason: 'turn-failed', title: 'Deploy failed' }), now: T0 } });
    expect(row.get('.mark').classes()).toContain('tone-danger');
    expect(row.get('[data-testid=notification-reason]').text()).toContain('Failed');
  });

  it('quietens an item that resolved, saying what became of it', () => {
    const row = mount(NotificationRow, { props: { notification: at({ reason: 'approval-needed', read: true, resolved: 'Approved' }), now: T0 } });
    expect(row.classes()).toContain('resolved');
    expect(row.get('.mark').classes()).toContain('tone-neutral');
    expect(row.get('[data-testid=notification-reason]').text()).toBe('Approval needed · Approved');
  });
});

describe('BudgetCard', () => {
  const budget = BudgetRule.parse({ id: 'bgt_s', target: { scope: 'hub' }, period: { window: 86_400_000 }, maxCost: 5, onLimit: 'ask', setBy: 'act_admin' });
  const ask = { run: RunId.parse('run_b'), budget, reason: 'the hub budget of $5.00 is used up' };

  it('says which budget and how much, and lets an admin raise it or leave it', async () => {
    const card = mount(BudgetCard, { props: { ask, fn: 'hub/chat', canRaise: true } });
    expect(card.text()).toContain('The hub budget of $5.00 is used up. Chat waits until it is raised.');
    expect(card.get('.description [data-testid=fn-pill]').attributes('data-fn')).toBe('hub/chat');
    expect(card.get('[data-testid=budget-raise]').text()).toBe('Raise by $5.00 and resume');
    await card.get('[data-testid=budget-raise]').trigger('click');
    await card.get('[data-testid=budget-leave]').trigger('click');
    expect(card.emitted('raise')).toEqual([[5]]);
    expect(card.emitted('leave')).toHaveLength(1);
  });

  it('tells anyone else an admin was asked', () => {
    const card = mount(BudgetCard, { props: { ask, fn: 'hub/chat', canRaise: false } });
    expect(card.find('[data-testid=budget-raise]').exists()).toBe(false);
    expect(card.get('[data-testid=budget-asked]').text()).toBe('An admin has been asked to raise it.');
  });
});

describe('PickerList (Phase 3 item 8)', () => {
  it('fits the room above the message box with its list scrolling, keeping the highlighted option in view', async () => {
    const items = Array.from({ length: 14 }, (_, i) => ({ kind: 'command' as const, key: `c${String(i)}`, command: { name: `cmd${String(i)}`, context: QualifiedName.parse('hub/ctx'), args: [], description: `Command ${String(i)}` } }));
    const seen: string[] = [];
    const before = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value(this: Element) { seen.push(this.id); } });
    const list = mount(PickerList, { props: { id: 'pk', items, active: 0, loading: false, kind: 'command' }, attachTo: document.body });
    await list.setProps({ active: 12 });
    await nextTick();
    expect(seen.at(-1)).toBe('pk-12');
    expect(list.findAll('[role=option]')).toHaveLength(14);
    if (before === undefined) { Reflect.deleteProperty(Element.prototype, 'scrollIntoView'); } else { Object.defineProperty(Element.prototype, 'scrollIntoView', before); }
    list.unmount();
  });
});

describe('FileChips (Phase 3 item 12)', () => {
  const picture = { id: 1, name: 'shot.png', size: 2048, mime: 'image/png', status: 'ready' as const, progress: 1, preview: 'blob:shot' };
  const notes = { id: 2, name: 'notes.txt', size: 512, mime: 'text/plain', status: 'ready' as const, progress: 1 };

  it('opens a picture before sending in the image viewer, with Remove and Replace', async () => {
    const chips = mount(FileChips, { props: { files: [picture, notes] }, attachTo: document.body });
    await chips.findAll('[data-testid=staged-open]')[0]?.trigger('click');
    await nextTick();
    expect(document.querySelector('[data-testid=image-viewer] img')?.getAttribute('src')).toBe('blob:shot');
    expect(document.body.textContent).toContain('2.0 KB · image/png');
    document.querySelector<HTMLButtonElement>('[data-testid=staged-replace]')?.click();
    expect(chips.emitted('replace')).toEqual([[1]]);
    chips.unmount();
  });

  it('opens any other file with its name, size and type, and removes it from there', async () => {
    const chips = mount(FileChips, { props: { files: [picture, notes] }, attachTo: document.body });
    await chips.findAll('[data-testid=staged-open]')[1]?.trigger('click');
    await nextTick();
    expect(document.querySelector('[data-testid=staged-file-view]')?.textContent).toContain('512 B · text/plain');
    document.querySelector<HTMLButtonElement>('[data-testid=staged-remove]')?.click();
    expect(chips.emitted('remove')).toEqual([[2]]);
    chips.unmount();
  });
});

describe('PartList (Phase 3 item 7)', () => {
  it('puts files and pictures on their own row under the words, never inside a line', () => {
    const ref = { hash: 'a'.repeat(64), size: 2048, mime: 'image/png' };
    const list = mount(PartList, {
      props: {
        commandName: () => '',
        parts: [
          { type: 'text', text: 'Another, when keyboard is up it clips controls beneath chat input' },
          { type: 'file', name: 'shot.png', ref },
          { type: 'text', text: ' and more' },
        ],
      },
    });
    const parts = list.get('.parts');
    // the words stay together, in order; the file is in the row after them
    expect(parts.findAll('.text').map((t) => t.text())).toEqual(['Another, when keyboard is up it clips controls beneath chat input', 'and more']);
    expect(parts.element.lastElementChild?.getAttribute('data-testid')).toBe('message-files');
    expect(list.get('[data-testid=message-files]').text()).toContain('shot.png');
  });
});

describe('run rows outside the answer (Phase 3 item 3)', () => {
  it("a tree row names its fn in words and opens the run, never the fn window", async () => {
    const branch = mount(TreeBranch, { props: { node: tree(), live: () => undefined } });
    expect(branch.find('[data-testid=fn-pill]').exists()).toBe(false);
    expect(branch.get('[data-testid=tree-fn]').text()).toBe('Chat');
    await branch.get('[data-testid=tree-fn]').trigger('click');
    expect(branch.emitted('run')).toEqual([[RunId.parse('run_1')]]);
  });
});
