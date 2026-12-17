/**
 * An approval card's Edit and a system's own approval view: Edit opens the call's args in the app's args form and sends
 * them with "Approve with changes"; a refusal shows the hub's words on the card; a card the edit brought back says why
 * and what changed; a fn whose system draws its approvals gets that view inside the app's frame, with the standard card
 * a tap away; a run its approver edited says so on its card.
 */
import { ActorId, ApprovalId, QualifiedName, RunId, type Approval, type Json } from '@fnloom/core';
import { client, fn, g, system, type ApprovalViewOf } from '@fnloom/sdk';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import { h } from 'vue';
import { STORES } from '../../state/stores.ts';
import { fakeCaller, fakeStores } from '../../test/fakes.ts';
import ApprovalCard from './ApprovalCard.vue';
import EditedArgs from './EditedArgs.vue';

afterEach(() => { document.body.innerHTML = ''; });

const ARGS = { name: 'obj', props: { path: { type: { name: 'text' } }, text: { type: { name: 'text' } } } };
const ALICE = ActorId.parse('act_alice');

const files = system('fs', { description: 'Files.' }).with({
  fns: { write: fn({ description: 'Write a file.', args: g.obj({ path: g.text(), text: g.text() }), returns: g.bool() }) },
});

const pending = (over: Partial<Approval> = {}): Approval => ({
  id: ApprovalId.parse('apr_1'), run: RunId.parse('run_1'), fn: QualifiedName.parse('fs/write'), approver: { by: 'turn-user' }, status: 'pending', decisions: [], createdAt: 0,
  edit: { args: ARGS }, ...over,
});

/** The app's stores, signed in, whose hub answers approvals with `answer` (and keeps what it was sent). */
function stores(answer: (approval: Approval, input: { approve: boolean; args?: Json | undefined }) => Promise<Approval>) {
  const fakes = fakeStores({ signedIn: true });
  const sent: { approve: boolean; args?: Json | undefined; remember: string }[] = [];
  Object.assign(fakes.chat.api, {
    approve: fakeCaller<'approve'>((input) => {
      sent.push({ approve: input.approve, remember: input.remember, ...(input.args === undefined ? {} : { args: input.args }) });
      return answer(pending({ id: input.approval }), input);
    }),
  });
  return { provided: fakes.stores, sent, chat: fakes.chat };
}

const card = (record: Approval, provided: ReturnType<typeof stores>['provided'], args: Json = { path: 'notes.md', text: 'old' }) => mount(ApprovalCard, {
  props: { fn: record.fn, description: '', args, record, ident: record.id },
  global: { provide: { [STORES]: provided } },
  attachTo: document.body,
});

describe('an approval card with edits', () => {
  it('opens the args in the args form and approves with the changes', async () => {
    const { provided, sent } = stores((approval) => Promise.resolve({ ...approval, status: 'approved' }));
    const wrapper = card(pending(), provided);
    await wrapper.get('[data-testid=approval-edit]').trigger('click');
    const form = wrapper.get('[data-testid=approval-edit-form]');
    expect(form.text()).toContain('checks the changed call again');
    // Approve / Deny step aside while the form is open
    expect(wrapper.find('[data-testid=approve]').exists()).toBe(false);
    const fields = form.findAll('textarea, input');
    await fields.at(-1)?.setValue('new');
    await form.get('form').trigger('submit');
    await flushPromises();
    expect(sent).toEqual([{ approve: true, args: { path: 'notes.md', text: 'new' }, remember: 'once' }]);
    expect(wrapper.emitted('answered')?.[0]?.[0]).toMatchObject({ status: 'approved' });
  });

  it("shows the hub's refusal on the card and keeps it open", async () => {
    const { provided } = stores(() => Promise.reject(new Error('fs/write doesn\'t let path be changed.')));
    const wrapper = card(pending({ edit: { args: ARGS, locked: ['path'] } }), provided);
    await wrapper.get('[data-testid=approval-edit]').trigger('click');
    expect(wrapper.get('[data-testid=approval-edit-form]').text()).toContain("path can't be changed");
    await wrapper.get('[data-testid=approval-edit-form] form').trigger('submit');
    await flushPromises();
    expect(wrapper.get('[data-testid=approval-problem]').text()).toContain("doesn't let path be changed");
    expect(wrapper.find('[data-testid=approval-edit-form]').exists()).toBe(true);
  });

  it('offers no Edit when the hub offers none', () => {
    const { edit: _edit, ...plain } = pending();
    const wrapper = card(plain, stores((approval) => Promise.resolve(approval)).provided);
    expect(wrapper.find('[data-testid=approval-edit]').exists()).toBe(false);
    expect(wrapper.find('[data-testid=approve]').exists()).toBe(true);
  });

  it('says why a card came back after an edit, and what changed', () => {
    const { provided } = stores((approval) => Promise.resolve(approval));
    const me = provided.session.user.value?.id ?? ALICE;
    const record = pending({ edited: { by: me, at: 1, before: { path: 'notes.md', text: 'old' }, asked: 'The call as you changed it touches sensitive files the card didn\'t list.' } });
    const wrapper = card(record, provided, { path: 'app/.env', text: 'old' });
    const again = wrapper.get('[data-testid=approval-asked-again]');
    expect(again.text()).toContain('sensitive files the card didn\'t list. Look again before approving.');
    expect(again.text()).toContain('Edited by you before it ran');
    expect(again.findAll('[data-testid=run-edited-change]').map((one) => one.text())).toEqual(['pathnotes.mdapp/.env']);
  });
});

describe("a system's approval view", () => {
  it("draws the fn's own view inside the app's frame, answers through the hub, and steps aside for the standard card", async () => {
    const seen: unknown[] = [];
    const WriteCard = (view: ApprovalViewOf<typeof files, 'write'>) => h('button', {
      'data-testid': 'system-approve', onClick: () => { void view.approve({ args: { ...view.args, text: 'mine' } }).then((outcome) => { seen.push(outcome); }); },
    }, `fs card: ${view.args.text}`);
    const { provided, chat, sent } = stores((approval, input) => Promise.resolve({
      ...approval, status: input.approve ? 'pending' : 'denied', edited: { by: ALICE, at: 1, before: {}, asked: 'Someone else decides the call as you changed it.' },
    }));
    chat.chat.renderers.runtime.register(client(files, { approvals: { fns: { write: WriteCard } } }));
    const wrapper = card(pending(), provided);
    expect(wrapper.get('[data-testid=approval-custom]').text()).toBe('fs card: old');
    // the app's head stays: the fn in plain words
    expect(wrapper.get('[data-testid=approval-fn]').attributes('title')).toBe('fs/write');
    await wrapper.get('[data-testid=system-approve]').trigger('click');
    await flushPromises();
    expect(sent).toEqual([{ approve: true, args: { path: 'notes.md', text: 'mine' }, remember: 'once' }]);
    expect(seen).toEqual([{ status: 'asked-again', why: 'Someone else decides the call as you changed it.' }]);
    await wrapper.get('[data-testid=approval-standard]').trigger('click');
    expect(wrapper.find('[data-testid=approval-custom]').exists()).toBe(false);
    expect(wrapper.find('[data-testid=approval-edit]').exists()).toBe(true);
    expect(wrapper.get('[data-testid=approval-system-view]').text()).toBe("fs's view");
  });
});

describe('a run its approver edited', () => {
  it('names who edited and each change', () => {
    const wrapper = mount(EditedArgs, {
      props: { edited: { by: 'act_bob', before: { path: 'a.md', text: 'one', all: true } }, after: { path: 'a.md', text: 'two' } },
      global: { provide: { [STORES]: stores((approval) => Promise.resolve(approval)).provided } },
    });
    expect(wrapper.text()).toContain('Edited by act_bob before it ran');
    expect(wrapper.findAll('[data-testid=run-edited-change]').map((one) => one.text())).toEqual(['alltrue', 'textonetwo']);
  });
});
