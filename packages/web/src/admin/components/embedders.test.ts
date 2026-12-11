/**
 * The model search finds meaning with: the form's logic (the pair checked as the hub checks it, the embedders as
 * options with why one can't be picked, the setting and pools in words) and the dialog (a pair, a rebuild in progress,
 * pools, and the link to set up local search).
 */
import type { EmbedderOption, EmbedderView } from '@fnloom/core';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import { buildText, embedderChoiceOf, embedderChoices, embedderDraft, embedderText, embedderWorks, LOCAL_SEARCH_SETUP, memberText } from '../logic/embedders.ts';
import { EMBEDDER_VIEW } from '../test/fakes.ts';
import EmbedderDialog from './EmbedderDialog.vue';

afterEach(() => { document.body.innerHTML = ''; });

const GEMMA = 'ollama/embeddinggemma:latest';
const gemma: EmbedderOption = {
  embedder: GEMMA, name: GEMMA, dimensions: 768, text: true, images: false, crossModal: false, providers: ['ollama/desk', 'ollama/laptop'],
  prefixes: { document: 'title: none | text: ', query: 'task: search result | query: ' },
};
const clip: EmbedderOption = { embedder: 'pics/clip', name: 'clip', dimensions: 512, text: false, images: true, crossModal: false, providers: ['pics/local'], unavailable: 'It embeds pictures only.' };
const options = [...EMBEDDER_VIEW.options, gemma, clip];

function find(selector: string): HTMLElement {
  const el = document.body.querySelector<HTMLElement>(selector);
  if (el === null) { throw new Error(`no ${selector}`); }
  return el;
}
const click = async (selector: string): Promise<void> => { find(selector).click(); await flushPromises(); };
async function choose(selector: string, value: string): Promise<void> {
  const select = find(`${selector} select`);
  if (!(select instanceof HTMLSelectElement)) { throw new Error('no select'); }
  select.value = value;
  select.dispatchEvent(new Event('change', { bubbles: true }));
  await flushPromises();
}

describe('the search model, in words and as a form', () => {
  it('reads the form into the pair, checking it as the hub does', () => {
    expect(embedderDraft(undefined)).toEqual({ document: '', query: '' });
    expect(embedderDraft(EMBEDDER_VIEW)).toEqual({ document: 'embedder/document', query: 'embedder/query' });
    expect(embedderChoiceOf({ document: '', query: GEMMA }, options)).toMatchObject({ ok: false });
    expect(embedderChoiceOf({ document: GEMMA, query: GEMMA }, options)).toEqual({ ok: true, value: { document: GEMMA, query: GEMMA } });
    // the gemma service's two models declare one space; a pool and the service don't
    expect(embedderChoiceOf({ document: 'embedder/document', query: 'embedder/query' }, options)).toMatchObject({ ok: true });
    expect(embedderChoiceOf({ document: 'embedder/document', query: GEMMA }, options)).toEqual({ ok: false, problem: `embedder/document and ${GEMMA} don't declare the same vector space: pick one model for both.` });
    expect(embedderChoiceOf({ document: 'pics/clip', query: 'pics/clip' }, options)).toEqual({ ok: false, problem: 'pics/clip: It embeds pictures only.' });
  });

  it('lists the embedders with their size and instances, the ones that can\'t be picked last and disabled', () => {
    const listed = embedderChoices(options, '');
    expect(listed.map((o) => o.value)).toEqual(['', 'embedder/document', 'embedder/query', GEMMA, 'pics/clip']);
    expect(listed[3]?.label).toBe(`${GEMMA} · 768 dims · 2 instances`);
    expect(listed[4]).toMatchObject({ disabled: true, label: 'clip (pics/clip) · 512 dims · It embeds pictures only.' });
    expect(embedderChoices([], 'ollama/gone').map((o) => o.label)).toEqual(['Pick a model', 'ollama/gone · not connected']);
  });

  it('says what the setting does, and how a rebuild and each instance are doing', () => {
    expect(embedderText(undefined)).toBe('Not loaded yet');
    expect(embedderText(EMBEDDER_VIEW)).toBe('embedder/document for documents, embedder/query for searches · search finds things by meaning');
    const building: EmbedderView = { ...EMBEDDER_VIEW, value: { document: GEMMA, query: GEMMA }, building: { space: { document: GEMMA, query: GEMMA }, items: 40, pending: 10 } };
    expect(buildText(building)).toBe('30 of 40');
    expect(embedderText(building)).toBe(`${GEMMA} · embedding everything: 30 of 40`);
    expect(embedderWorks(building)).toBe(false);
    expect(embedderWorks(EMBEDDER_VIEW)).toBe(true);
    expect(embedderText({ ...EMBEDDER_VIEW, meaning: false })).toContain('search finds words only');
    expect(memberText({ provider: 'ollama/desk', state: 'down', done: 3, failed: 1, inFlight: 0, concurrency: 2, maxBatch: 32 })).toBe('left out after a failure · 3 embedded · 1 failed');
    expect(memberText({ provider: 'ollama/desk', state: 'up', done: 30, failed: 0, inFlight: 2, concurrency: 2, maxBatch: 32, throughput: 55.5 })).toBe('up · 30 embedded · 55.5/s · 2 running');
  });
});

describe('EmbedderDialog', () => {
  const stubs = { RouterLink: { props: ['to'], template: '<a :href="to.name ?? to"><slot /></a>' } };

  it('picks one model for both, says a change embeds everything again, and shows the pools and the local setup', async () => {
    const view: EmbedderView = {
      ...EMBEDDER_VIEW, options,
      pools: [{ embedder: GEMMA, members: [{ provider: 'ollama/desk', state: 'up', done: 20, failed: 0, inFlight: 1, concurrency: 2, maxBatch: 32, throughput: 50 }, { provider: 'ollama/laptop', state: 'probing', done: 4, failed: 2, inFlight: 0, concurrency: 2, maxBatch: 32 }], queued: { chat: 0, 'chat-work': 0, background: 7 } }],
      leftOut: [{ embedder: GEMMA, provider: 'ollama/old', reason: `Not pooled with ${GEMMA}: its build (sha:2) isn't the pool's (sha:1).` }],
    };
    const dialog = mount(EmbedderDialog, { attachTo: document.body, props: { open: false, view, ollama: { stage: 'ready', review: undefined } }, global: { stubs } });
    await dialog.setProps({ open: true });
    await flushPromises();
    expect(document.body.querySelector('[data-testid=embedder-rebuild]')).toBeNull();
    // choosing a document model moves the query one with it while they were the same... here they differ, so pick both
    await choose('[data-testid=embedder-document]', GEMMA);
    expect(find('[data-testid=embedder-rebuild]').textContent).toContain('embedded again');
    await click('[data-testid=embedder-save]');
    expect(document.body.textContent).toContain('don\'t declare the same vector space');
    expect(dialog.emitted('save')).toBeUndefined();
    await choose('[data-testid=embedder-query]', GEMMA);
    await click('[data-testid=embedder-save]');
    expect(dialog.emitted('save')?.[0]).toEqual([{ document: GEMMA, query: GEMMA }]);
    expect(find(`[data-testid="embedder-pool-${GEMMA}"]`).textContent).toContain('7 waiting');
    expect(find(`[data-testid="embedder-pool-${GEMMA}"]`).textContent).toContain('being tried again');
    expect(find('[data-testid=embedder-left-out]').textContent).toContain('sha:2');
    expect(find('[data-testid=embedder-setup-local]').getAttribute('href')).toBe(LOCAL_SEARCH_SETUP);
    dialog.unmount();
  });

  it('sets up local search from here: adds the Ollama system, then asks the admin to approve it, then goes on to its page', async () => {
    const dialog = mount(EmbedderDialog, { attachTo: document.body, props: { open: true, view: EMBEDDER_VIEW, ollama: { stage: 'absent', review: undefined } }, global: { stubs } });
    await flushPromises();
    expect(find('[data-testid=embedder-local]').dataset['stage']).toBe('absent');
    expect([...document.body.querySelectorAll('[data-testid^=embedder-local-]')].length).toBeGreaterThan(0);
    await click('[data-testid=embedder-local-add]');
    expect(dialog.emitted('add-ollama')).toHaveLength(1);
    expect(document.body.querySelector('[data-testid=embedder-setup-local]')).toBeNull();
    await dialog.setProps({ ollama: { stage: 'starting', review: undefined } });
    expect(find('[data-testid=embedder-local-starting]').textContent).toContain('starting');
    expect(find('[data-testid=embedder-local-step-add]').className).toContain('done');
    await dialog.setProps({ ollama: { stage: 'review', review: undefined } });
    expect(find('[data-testid=embedder-local-review]').getAttribute('href')).toContain('review');
    await click('[data-testid=embedder-local-approve]');
    expect(dialog.emitted('approve-ollama')).toHaveLength(1);
    await dialog.setProps({ ollama: { stage: 'ready', review: undefined } });
    expect(find('[data-testid=embedder-local-step-approve]').className).toContain('done');
    expect(find('[data-testid=embedder-setup-local]').getAttribute('href')).toBe(LOCAL_SEARCH_SETUP);
    dialog.unmount();
  });

  it('fills the pair once the setting loads when it was opened before (from a link)', async () => {
    const dialog = mount(EmbedderDialog, { attachTo: document.body, props: { open: true, view: undefined }, global: { stubs } });
    await flushPromises();
    await dialog.setProps({ view: EMBEDDER_VIEW });
    await flushPromises();
    const select = find('[data-testid=embedder-document] select');
    expect(select instanceof HTMLSelectElement ? select.value : '').toBe('embedder/document');
    dialog.unmount();
  });

  it('shows a rebuild in progress and the model search uses meanwhile', async () => {
    const view: EmbedderView = { ...EMBEDDER_VIEW, value: { document: GEMMA, query: GEMMA }, building: { space: { document: GEMMA, query: GEMMA }, items: 12, pending: 5 } };
    const dialog = mount(EmbedderDialog, { attachTo: document.body, props: { open: true, view }, global: { stubs } });
    await flushPromises();
    expect(find('[data-testid=embedder-building]').textContent).toContain('7 of 12 done');
    expect(find('[data-testid=embedder-building]').textContent).toContain('embedder/document');
    dialog.unmount();
  });
});
