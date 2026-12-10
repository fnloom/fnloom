/**
 * Phase 1 item 7b, with a fake clock: a call waits 90 seconds for approval, and its card, its row, its run's details
 * and the turn's tree each show that wait, apart from the time it worked.
 */
import { Approval, QualifiedName, RunId, type TreeNode } from '@fnloom/core';
import { mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import RunDetails from '../../chat/components/RunDetails.vue';
import TurnTree from '../../chat/components/TurnTree.vue';
import { run, T0 } from '../../chat/test/fakes.ts';
import ApprovalCard from './ApprovalCard.vue';
import InboxApprovals from '../inbox/InboxApprovals.vue';
import { ranAndWaited, waitedFor, waitingLine, workedFor } from './waiting.ts';

afterEach(() => { vi.useRealTimers(); });

const RAISED = T0;
const NOW = T0 + 90_000;

describe('how long a call waited for approval', () => {
  it('reads the wait apart from the work', () => {
    expect(waitedFor({ status: 'awaiting-approval', createdAt: RAISED }, NOW)).toBe(90_000);
    // approved after 90 s, then ran 30 s of which it waited 10 s on a question
    const settled = { status: 'done' as const, createdAt: RAISED, approvedAt: NOW, startedAt: NOW, endedAt: NOW + 30_000, waited: 100_000 };
    expect(waitedFor(settled, NOW + 30_000)).toBe(100_000);
    expect(workedFor(settled, NOW + 30_000)).toBe(20_000);
    expect(waitingLine(90_000)).toBe('Waiting for approval · 1m 30s');
    expect(ranAndWaited(20_000, 100_000)).toBe('ran 20s, waited 1m 40s for approval');
  });

  it('shows a live wait on the card, names who it holds up, and says their time is paused', () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(NOW);
    const card = mount(ApprovalCard, { props: { fn: QualifiedName.parse('fs/bash'), description: '', args: { command: 'npm test' }, raisedAt: RAISED, asker: 'Research the parser' } });
    const wait = card.get('[data-testid=approval-wait]');
    expect(wait.text()).toContain('Waiting for approval · 1m 30s');
    expect(wait.text()).toContain('The subagent\'s time limit is paused while it waits.');
    vi.advanceTimersByTime(2_000);
    return nextTick().then(() => { expect(card.get('[data-testid=approval-wait]').text()).toContain('1m 32s'); });
  });

  it('shows the wait in the run\'s details while it waits, and ran and waited apart once it is done', () => {
    const waiting = run({ id: 'run_w', status: 'awaiting-approval', createdAt: RAISED, startedAt: undefined });
    const details = mount(RunDetails, { props: { run: waiting, loading: false, now: NOW, approve: false } });
    expect(details.get('[data-testid=approval-wait]').text()).toContain('Waiting for approval · 1m 30s');
    const done = run({ id: 'run_d', status: 'done', createdAt: RAISED, approvedAt: NOW, startedAt: NOW, endedAt: NOW + 30_000, waited: 90_000, outcome: { status: 'done', result: 'ok' } });
    const after = mount(RunDetails, { props: { run: done, loading: false, now: NOW + 60_000, approve: false } });
    expect(after.get('[data-testid=run-ran-waited]').text()).toBe('ran 30s, waited 1m 30s for approval');
  });

  it('names who waits and the time it has left, paused, and counts a waiting call live in the tree (review 1, 2)', () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(NOW);
    const card = mount(ApprovalCard, { props: { fn: QualifiedName.parse('fs/bash'), description: '', args: undefined, raisedAt: RAISED, asker: 'Research the parser', timeLeft: 11 * 60_000 + 20_000 } });
    expect(card.get('[data-testid=approval-wait]').text()).toContain('The subagent has 11m left, paused while it waits.');
    const chatCard = mount(ApprovalCard, { props: { fn: QualifiedName.parse('fs/bash'), description: '', args: undefined, raisedAt: RAISED, timeLeft: 40_000 } });
    expect(chatCard.get('[data-testid=approval-wait]').text()).toContain('The chat has 40s left, paused while it waits.');
    const waiting: TreeNode = { run: { id: RunId.parse('run_w'), fn: QualifiedName.parse('fs/bash'), status: 'awaiting-approval', cost: 0, totalCost: 0 }, llmCalls: [], children: [] };
    const tree = mount(TurnTree, { props: { tree: waiting, loading: false, live: () => undefined, waitingSince: () => RAISED } });
    expect(tree.get('[data-testid=approval-wait]').text()).toContain('Waiting for approval · 1m 30s');
    expect(tree.find('[data-testid=tree-waited]').exists()).toBe(false);
  });

  it('shows the wait in the turn\'s tree, on the call and in the totals', () => {
    const node = (id: string, over: Partial<TreeNode['run']>, children: TreeNode[] = []): TreeNode => ({
      run: { id: RunId.parse(id), fn: QualifiedName.parse('fs/bash'), status: 'done', cost: 0, totalCost: 0, ...over }, llmCalls: [], children,
    });
    const tree = node('run_root', { fn: QualifiedName.parse('hub/chat'), startedAt: T0, endedAt: T0 + 120_000 }, [node('run_bash', { startedAt: NOW, endedAt: NOW + 30_000, waited: 90_000 })]);
    const view = mount(TurnTree, { props: { tree, loading: false, live: () => undefined } });
    expect(view.get('[data-testid=tree-waited]').text()).toBe('waited 1m 30s');
    expect(view.get('[data-testid=tree-ran-waited]').text()).toBe('· ran 30s, waited 1m 30s for approval');
  });
});

describe('approve all of a subagent\'s calls in the inbox (review 8)', () => {
  it('offers the calls with nothing more to show, and says how many need their own card', async () => {
    const subagent = { session: 'ses_sub', title: 'Research the parser', run: 'run_sub' };
    const item = (id: string, over: object = {}) => Approval.parse({ id, run: `run_${id}`, fn: 'fs/bash', approver: { by: 'turn-user' }, status: 'pending', decisions: [], createdAt: T0, subagent, ...over });
    const items = [item('apr_a'), item('apr_b'), item('apr_c', { preview: { title: 'fs/bash touches sensitive files', irreversible: false, parts: [] } })];
    const view = mount(InboxApprovals, { props: { items } });
    expect(view.get('[data-testid=approve-subagent]').text()).toBe('Approve all 2 from “Research the parser”');
    expect(view.get('[data-testid=inbox-subagent-batch]').text()).toContain('1 more need their own card');
    await view.get('[data-testid=approve-subagent]').trigger('click');
    expect(view.emitted('decideAll')?.[0]?.[0]).toEqual([items[0], items[1]]);
  });
});
