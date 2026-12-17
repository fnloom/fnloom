/**
 * "Open in files" on the chat's file cards: an fs change's card (its file named once in its header, its counts, and the
 * link to the Files page on the machine its run used, at the changed lines) and an fs read's card (the link at the
 * window it read); offered only when the hub lists the fs Files page for this person.
 */
import { InstanceName, QualifiedName, RunId, SessionId, SystemPageView, type Json } from '@fnloom/core';
import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import { createMemoryHistory, createRouter } from 'vue-router';
import { STORES } from '../../state/stores.ts';
import { fakeStores } from '../../test/fakes.ts';
import { emptyRun, type RunView } from '../logic/runs.ts';
import AttachmentCard from './AttachmentCard.vue';
import RunCard from './RunCard.vue';

const FILES = SystemPageView.parse({
  segment: 'files', title: 'Files', icon: 'folder', nav: 'main', access: 'everyone', component: 'FilesPage', system: 'fs',
  client: { url: '/api/clients/fs/index.js', hash: 'h' },
});
const SESSION = SessionId.parse('ses_1');
const EDIT = RunId.parse('run_edit');

/** The app's stores with the Files page listed (or not), and the chat on a session whose edit ran on `laptop`. */
async function stores(listed: boolean) {
  const fakes = fakeStores({ pages: listed ? [FILES] : [] });
  await fakes.stores.pages.load();
  fakes.stores.chat.current.value = SESSION;
  const edit: RunView = { ...emptyRun(EDIT, QualifiedName.parse('fs/edit'), 'done'), instance: InstanceName.parse('laptop') };
  fakes.stores.chat.thread(SESSION).runs.value = new Map([[EDIT, edit]]);
  return fakes.stores;
}
const router = () => createRouter({ history: createMemoryHistory(), routes: [{ path: '/:any(.*)*', component: { render: () => null } }] });

const before = ['# Plan', 'one', 'two', 'three', 'four'].join('\n');
const after = ['# Plan', 'one', 'TWO', 'three', 'four'].join('\n');
const change = { path: 'C:\\work\\app\\docs\\plan.md', before, after };

describe("an fs change's card", () => {
  it('names the file once, in its header, with the counts and Open in files at the changed lines on its machine', async () => {
    const card = mount(AttachmentCard, {
      props: { title: 'Edited docs/plan.md', attachment: QualifiedName.parse('fs/diff'), data: change, run: EDIT },
      global: { plugins: [router()], provide: { [STORES]: await stores(true) } },
    });
    await flushPromises();
    const title = card.get('[data-testid=attachment-title]');
    expect(title.text()).toBe('Editeddocs/plan.md');
    expect(title.attributes('title')).toBe(change.path);
    expect(card.get('[data-testid=attachment-stats]').text()).toBe('+1 −1');
    expect(card.text().split('plan.md')).toHaveLength(2);
    const link = card.get('[data-testid=open-in-files]');
    expect(link.attributes('href')).toBe(`/s/fs/files?on=laptop&find=${encodeURIComponent(change.path)}&line=3`);
    expect(link.attributes('aria-label')).toBe('Open plan.md in Files');
  });

  it('offers no link when the hub lists no Files page, or for a change no fs fn made', async () => {
    const none = mount(AttachmentCard, {
      props: { title: 'Edited docs/plan.md', attachment: QualifiedName.parse('fs/diff'), data: change, run: EDIT },
      global: { plugins: [router()], provide: { [STORES]: await stores(false) } },
    });
    expect(none.find('[data-testid=open-in-files]').exists()).toBe(false);
    const other = mount(AttachmentCard, {
      props: { title: 'Edited docs/plan.md', attachment: QualifiedName.parse('notes/diff'), data: change },
      global: { plugins: [router()], provide: { [STORES]: await stores(true) } },
    });
    expect(other.find('[data-testid=open-in-files]').exists()).toBe(false);
  });
});

describe("an fs read's card", () => {
  const read = (fn: string, args: Json): RunView => ({
    ...emptyRun(RunId.parse('run_read'), QualifiedName.parse(fn), 'done'), args, instance: InstanceName.parse('main'), outcome: { status: 'done', result: { text: 'a\nb\n', lines: 2, truncated: false } },
  });

  it('opens the file it read at the window it read, on the machine it ran on', async () => {
    const card = mount(RunCard, { props: { run: read('fs/read', { path: 'src/app.ts', offset: 120, limit: 60 }), now: 0, collapsed: false }, global: { plugins: [router()], provide: { [STORES]: await stores(true) } } });
    expect(card.get('[data-testid=open-in-files]').attributes('href')).toBe('/s/fs/files?on=main&find=src%2Fapp.ts&line=121');
    expect(card.get('[data-testid=open-in-files]').text()).toBe('Open in files');
    const whole = mount(RunCard, { props: { run: read('fs/read', { path: 'src/app.ts' }), now: 0, collapsed: false }, global: { plugins: [router()], provide: { [STORES]: await stores(true) } } });
    expect(whole.get('[data-testid=open-in-files]').attributes('href')).toBe('/s/fs/files?on=main&find=src%2Fapp.ts');
  });

  it("offers nothing for another system's read", async () => {
    const card = mount(RunCard, { props: { run: read('notes/read', { path: 'src/app.ts' }), now: 0, collapsed: false }, global: { plugins: [router()], provide: { [STORES]: await stores(true) } } });
    expect(card.find('[data-testid=run-file-code]').exists()).toBe(true);
    expect(card.find('[data-testid=open-in-files]').exists()).toBe(false);
  });
});
