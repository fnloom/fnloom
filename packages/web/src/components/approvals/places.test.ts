/**
 * Every place an approval shows draws the same card: the fn's system's own approval view when it has one (else the
 * standard card with Edit). The chat's tray, the inbox and a run's details were checked when the views came in
 * (`edits.test.ts`); these are the rest: a system page's `components.Approval`, an A/B compare column, the runs
 * browser's and the dense sheet's cards (`RunApproval` in place), and the args' views on the standard card.
 */
import { ApprovalId, CompareVariantView, QualifiedName, RunId, SessionId, TurnId, type Approval } from '@fnloom/core';
import { client, fn, g, system, type ApprovalViewOf } from '@fnloom/sdk';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import { h } from 'vue';
import CompareColumn from '../../chat/components/CompareColumn.vue';
import { STORES } from '../../state/stores.ts';
import PageApproval from '../../system-pages/PageApproval.vue';
import { fakeCaller, fakeStores } from '../../test/fakes.ts';
import { forgetViews } from '../../ui/remembered.ts';
import ApprovalCard from './ApprovalCard.vue';
import RunApproval from './RunApproval.vue';

afterEach(() => { document.body.innerHTML = ''; localStorage.clear(); forgetViews(); });

const files = system('fs', { description: 'Files.' }).with({
  fns: { write: fn({ description: 'Write a file.', args: g.obj({ path: g.text(), text: g.text() }), returns: g.bool() }) },
});
const ARGS = { name: 'obj', props: { path: { type: { name: 'text' }, docs: 'Where it goes.' }, text: { type: { name: 'text' } } } };
const RUN = RunId.parse('run_1');

const pending = (over: Partial<Approval> = {}): Approval => ({
  id: ApprovalId.parse('apr_1'), run: RUN, fn: QualifiedName.parse('fs/write'), approver: { by: 'turn-user' }, status: 'pending', decisions: [], createdAt: 0,
  args: { path: 'notes.md', text: 'old' }, edit: { args: ARGS }, ...over,
});

/** Signed-in stores whose hub holds `record` waiting, with fs's approval view loaded when `drawn`. */
function stores(record: Approval, drawn = true) {
  const fakes = fakeStores({ signedIn: true });
  Object.assign(fakes.chat.api, {
    approvals: fakeCaller<'approvals'>(() => Promise.resolve([record])),
    approve: fakeCaller<'approve'>(() => Promise.resolve({ ...record, status: 'approved' })),
  });
  const WriteCard = (view: ApprovalViewOf<typeof files, 'write'>) => h('p', `fs card: ${view.args.path}`);
  if (drawn) { fakes.chat.chat.renderers.runtime.register(client(files, { approvals: { fns: { write: WriteCard } } })); }
  return fakes.stores;
}
const provide = (record: Approval, drawn = true) => ({ global: { provide: { [STORES]: stores(record, drawn) } }, attachTo: document.body });

describe('an approval wherever it shows', () => {
  it("on a system page (components.Approval): the system's view, with the standard card and its Edit a tap away", async () => {
    const page = mount(PageApproval, { props: { approval: pending() }, ...provide(pending()) });
    expect(page.get('[data-testid=approval-custom]').text()).toBe('fs card: notes.md');
    await page.get('[data-testid=approval-standard]').trigger('click');
    expect(page.find('[data-testid=approval-edit]').exists()).toBe(true);
    expect(page.get('[data-testid=approval-args]').text()).toContain('notes.md');
  });

  it("in an A/B compare column: the system's view, and the variant that asks", () => {
    const variant = CompareVariantView.parse({
      variant: 1, label: 'Faster model', settings: {}, session: SessionId.parse('ses_b'), turn: TurnId.parse('trn_b'), status: 'running', spent: 0, tokens: 0, startedAt: 0, time: 0,
      messages: [], approvals: [pending()],
    });
    const column = mount(CompareColumn, { props: { variant, chosen: undefined, reserved: 1, models: [], streamed: new Map() }, ...provide(pending()) });
    expect(column.get('[data-testid=approval-custom]').text()).toBe('fs card: notes.md');
    expect(column.text()).toContain('Variant B asks');
  });

  it('in place (the dense sheet, the runs browser): the same card, not pinned', async () => {
    const card = mount(RunApproval, { props: { run: RUN, status: 'awaiting-approval', args: undefined, pinned: false }, ...provide(pending()) });
    await flushPromises();
    const shown = card.get('[data-testid=run-approval]');
    expect(shown.classes()).not.toContain('pinned');
    expect(shown.get('[data-testid=approval-custom]').text()).toBe('fs card: notes.md');
  });

  it('shows the args every way that applies on the standard card, and remembers the choice', async () => {
    const one = mount(ApprovalCard, { props: { fn: QualifiedName.parse('fs/write'), description: '', args: { path: 'notes.md', text: 'old' }, record: pending(), ident: 'apr_1' }, ...provide(pending(), false) });
    const args = one.get('[data-testid=approval-args]');
    expect(args.findAll('[data-testid=views-switch] [role=radio]').map((radio) => radio.attributes('title'))).toEqual(['Fields', 'Form', 'Viewer', 'Source']);
    await args.findAll('[data-testid=views-switch] [role=radio]')[2]?.trigger('click');
    // the viewer labels the fields from the fn's args type, its docs on hover
    const path = one.get('[data-testid=data-view] [data-path="path"] .key');
    expect(path.text()).toBe('Path');
    expect(path.attributes('title')).toBe('path · Where it goes.');
    await args.findAll('[data-testid=views-switch] [role=radio]')[3]?.trigger('click');
    expect(one.get('[data-testid=data-source]').text()).toContain('"path": "notes.md"');
    // the next card opens the way the person last chose
    const two = mount(ApprovalCard, { props: { fn: QualifiedName.parse('fs/write'), description: '', args: { path: 'b.md' }, record: pending({ id: ApprovalId.parse('apr_2') }), ident: 'apr_2' }, ...provide(pending(), false) });
    expect(two.get('[data-testid=approval-args]').attributes('data-view')).toBe('source');
  });
});
