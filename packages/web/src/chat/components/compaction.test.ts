import { mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import { nextTick } from 'vue';
import { compaction, compactionsView, session } from '../test/fakes.ts';
import CompactionDialog from './CompactionDialog.vue';
import CompactionRule from './CompactionRule.vue';
import CompactionSettingsForm from './CompactionSettingsForm.vue';
import SessionSettings from './SessionSettings.vue';

afterEach(() => { document.body.innerHTML = ''; });

/** Click the button a selector finds in the page (dialogs render outside the app). */
function click(selector: string, root: ParentNode = document): void {
  const found = root.querySelector(selector);
  if (!(found instanceof HTMLButtonElement)) { throw new Error(`no button ${selector}`); }
  found.click();
}


describe('CompactionRule', () => {
  it('draws the line with its sizes, opens it on a click, and shows a spinner while it is written', async () => {
    const done = compaction({ trigger: 'manual' });
    const row = mount(CompactionRule, { props: { compaction: done } });
    expect(row.get('[data-testid=compaction-line]').text()).toBe('Compacted 142k → 6.0k tokens · Compact now · gpt-4.1-mini');
    await row.get('button').trigger('click');
    expect(row.emitted('open')).toEqual([[done]]);
    const running = mount(CompactionRule, { props: { compaction: compaction({ status: 'running', tokensAfter: undefined }) } });
    expect(running.text()).toContain('Compacting…');
    expect(running.get('button').attributes('disabled')).toBeDefined();
    expect(running.find('[role=status]').exists()).toBe(true);
  });
});

describe('CompactionDialog', () => {
  it('shows the summary as markdown with its facts, and Undo only on the one in force', async () => {
    const shown = compaction({ summary: '## Goals and requests\n- keep **this**' });
    const dialog = mount(CompactionDialog, { props: { open: true, compaction: shown, inForce: true }, attachTo: document.body });
    await nextTick();
    const summary = document.querySelector('[data-testid=compaction-summary]');
    expect(summary?.querySelector('h2')?.textContent).toBe('Goals and requests');
    expect(summary?.querySelector('strong')?.textContent).toBe('this');
    expect(document.querySelector('[data-testid=compaction-facts]')?.textContent).toContain('gpt-4.1-mini');
    click('[data-testid=undo-compaction]');
    expect(dialog.emitted('undo')).toEqual([[shown]]);
    await dialog.setProps({ inForce: false, problem: 'The full chat is about 140,000 tokens, more than it can take.' });
    expect(document.querySelector('[data-testid=undo-compaction]')).toBeNull();
    expect(document.querySelector('[data-testid=compaction-problem]')?.textContent).toContain('140,000 tokens');
    dialog.unmount();
  });
});

describe('CompactionSettingsForm', () => {
  it('saves the fields typed, sends null to go back to the next level, and says what is wrong', async () => {
    const form = mount(CompactionSettingsForm, { props: { value: { threshold: 70 }, resolved: compactionsView().settings, clearLabel: 'Use your settings' } });
    expect(form.text()).toContain('80% of the window, from the hub’s default');
    await form.get('[data-testid=compaction-settings-size] input').setValue('5000');
    await form.findAll('[role=radio]').find((r) => r.text() === 'Tokens')?.trigger('click');
    await form.get('[data-testid=compaction-settings-save]').trigger('click');
    expect(form.emitted('save')?.at(-1)).toEqual([{ threshold: 70, size: { tokens: 5_000 } }]);
    await form.get('[data-testid=compaction-settings-clear]').trigger('click');
    expect(form.emitted('save')?.at(-1)).toEqual([null]);
    await form.get('[data-testid=compaction-settings-threshold] input').setValue('3');
    expect(form.text()).toContain('10 to 100');
    expect(form.get('[data-testid=compaction-settings-save]').attributes('disabled')).toBeDefined();
  });

  it('saves "Always use compaction model for compaction" on, off, or left to the next level', async () => {
    const form = mount(CompactionSettingsForm, { props: { value: {}, resolved: compactionsView().settings } });
    expect(form.text()).toContain('Always use compaction model for compaction');
    expect(form.text()).toContain('Off, from the hub’s default');
    const always = (label: string) => form.get('[data-testid=compaction-settings-always]').findAll('[role=radio]').find((r) => r.text() === label);
    await always('On')?.trigger('click');
    await form.get('[data-testid=compaction-settings-save]').trigger('click');
    expect(form.emitted('save')?.at(-1)).toEqual([{ alwaysCompactionModel: true }]);
    await always('Off')?.trigger('click');
    await form.get('[data-testid=compaction-settings-save]').trigger('click');
    expect(form.emitted('save')?.at(-1)).toEqual([{ alwaysCompactionModel: false }]);
    await always('Default')?.trigger('click');
    expect(form.get('[data-testid=compaction-settings-save]').attributes('disabled')).toBeDefined();
  });
});

describe('the chat settings’ compaction', () => {
  it('shows the chat’s size against its window and offers Compact now unless it is answering', async () => {
    const props = { session: session(), systems: [], notify: 'all' as const, agent: 'Chat', nameOf: () => 'Ada', compaction: compactionsView(), openSections: ['look', 'model', 'agent', 'systems', 'limits', 'compaction', 'sharing'] };
    const settings = mount(SessionSettings, { props });
    const section = settings.get('[data-testid=session-compaction]');
    expect(section.text()).toContain('62k of 128k tokens');
    await section.get('[data-testid=compact-now]').trigger('click');
    expect(settings.emitted('compactNow')).toHaveLength(1);
    await settings.setProps({ running: true });
    expect(settings.get('[data-testid=compact-now]').attributes('disabled')).toBeDefined();
    expect(settings.get('[data-testid=session-compaction]').text()).toContain('compact it once the answer finishes');
  });
});
