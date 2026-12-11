/**
 * Spending panels: spend by provider, model, person or chat with a period picker, sorting and a trend; tool usage with
 * its figures, flags and what to fix; the setting for what people see; and the formatter's agreement with them.
 */
import { flushPromises, mount, RouterLinkStub } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import { STORES } from '../../state/stores.ts';
import { fakeCaller, fakeStores } from '../../test/fakes.ts';
import ChatCostSection from '../../chat/components/ChatCostSection.vue';
import { SessionId } from '@fnloom/core';
import SpendingVisibilityCard from '../../components/spending/SpendingVisibilityCard.vue';
import { sortSpend, sparkline } from '../logic/spending.ts';
import SpendPanel from './SpendPanel.vue';
import ToolUsagePanel from './ToolUsagePanel.vue';

const mounted: { unmount: () => void }[] = [];
afterEach(() => { for (const one of mounted.splice(0)) { one.unmount(); } document.body.innerHTML = ''; });

/** The app's fake stores, and the mount options that provide them. */
function withStores() {
  const fakes = fakeStores({ signedIn: true });
  return { fakes, options: { attachTo: document.body, global: { stubs: { RouterLink: RouterLinkStub }, provide: { [STORES]: fakes.stores } } } };
}

describe('spending panels', () => {
  it('list spend by model with calls, failed calls, tokens and a trend, sortable, and ask again for another period', async () => {
    const { fakes, options } = withStores();
    const view = mount(SpendPanel, { ...options, props: { by: 'model', title: 'Spend by model' } });
    mounted.push(view);
    await flushPromises();
    const rows = () => view.findAll('[data-testid=spend-row]').map((row) => row.attributes('data-key'));
    expect(view.get('[data-testid=spend-total]').text()).toBe('$1.25 in 30 model calls');
    expect(rows()).toEqual(['claude-x', 'small-y']);
    expect(view.get('[data-testid=spend-cost]').text()).toBe('$1.00');
    await view.get('[data-testid=spend-sort-tokens]').trigger('click');
    expect(rows()).toEqual(['small-y', 'claude-x']);
    await view.findAll('[role=radio]').find((option) => option.text() === 'Last 7 days')?.trigger('click');
    await flushPromises();
    expect(fakes.api.spending.spending.calls.at(-1)?.[0]).toEqual({ by: 'model', period: 'week' });
  });

  it('show tool usage: each fn’s cost, its flags with what fixes them, the rest of the cost, and the largest results', async () => {
    const { fakes, options } = withStores();
    const view = mount(ToolUsagePanel, options);
    mounted.push(view);
    await flushPromises();
    const rows = view.findAll('[data-testid=tool-row]');
    expect(rows.map((row) => row.attributes('data-fn'))).toEqual(['fs/read', 'hub/ctx_search']);
    expect(rows[1]?.get('[data-testid=tool-cost]').text()).toBe('~$0.20');
    // totals as columns, and what its results cost so far and per later call
    expect(rows[0]?.get('[data-testid=tool-input]').text()).toBe('320k');
    expect(rows[0]?.get('[data-testid=tool-output]').text()).toBe('600');
    expect(rows[0]?.get('[data-testid=tool-results]').text()).toBe('$0.78');
    expect(rows[0]?.get('[data-testid=tool-per-read]').text()).toBe('$0.02');
    expect(rows[0]?.get('[data-testid=tool-flag]').attributes('title')).toContain('trim the result, page it, or summarise it');
    expect(view.get('[data-testid=tool-rest]').text()).toContain('system prompt $0.30');
    expect(view.get('[data-testid=big-result]').text()).toBe('fs/read');
    // narrowed to one person
    await view.get('[data-testid=tool-person] select').setValue('act_ada');
    await flushPromises();
    expect(fakes.api.spending.toolUsage.calls.at(-1)?.[0]).toMatchObject({ person: 'act_ada' });
  });

  it('let an admin choose what people see of spending', async () => {
    const { fakes, options } = withStores();
    const view = mount(SpendingVisibilityCard, options);
    mounted.push(view);
    await flushPromises();
    await view.get('[data-testid=spending-visibility] select').setValue('own');
    await flushPromises();
    expect(fakes.api.spending.setSpendingVisibility.calls.at(-1)?.[0]).toEqual({ value: 'own' });
  });

  it('show a chat’s whole cost in its settings, with what it is made of', async () => {
    const { fakes, options } = withStores();
    fakes.chat.api.sessionCost = fakeCaller<'sessionCost'>(() => Promise.resolve({
      total: 2.5, chat: 1, subagents: 1.2, summaries: 0.3, background: 0, calls: 12, retries: 0, rest: { system: 0, history: 0, reasoning: 0, text: 0, unsplit: 0 }, byTool: [],
    }));
    const view = mount(ChatCostSection, { ...options, props: { session: SessionId.parse('ses_1') } });
    mounted.push(view);
    await flushPromises();
    expect(view.get('[data-testid=session-cost-total]').text()).toBe('$2.50');
    expect(view.text()).toContain('Subagents$1.20');
  });

  it('sort and draw trends', () => {
    expect(sparkline([0, 1, 2], 60, 16)).toBe('0.0,16.0 30.0,8.5 60.0,1.0');
    expect(sparkline([0, 0], 10, 4)).toBe('0.0,4.0 10.0,4.0');
    const line = (key: string, cost: number, calls: number) => ({ key, cost, calls, failed: 0, tokens: 0, trend: [] });
    expect(sortSpend([line('a', 1, 5), line('b', 2, 1)], 'calls').map((one) => one.key)).toEqual(['a', 'b']);
  });
});
