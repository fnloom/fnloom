/**
 * Saved llm fns on the web: the page's form model (spec in and out, the prompt's completion and placeholders), the
 * editor (the live placeholder check, the fn picker, Try, Save and Run with these args), its entry points, and a run's
 * transcript (its prompt, a fn call with its result and approval, and the answer).
 */
import { ApiError } from '@ayepi/core/client';
import { ActorId, SystemName, type GinTypeDef, type RunTranscript } from '@fnloom/core';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createMemoryHistory } from 'vue-router';
import App from '../app/App.vue';
import { loadAppParts } from '../app/app-parts.ts';
import { createAppRouter } from '../app/router.ts';
import RunCard from '../chat/components/RunCard.vue';
import type { RunView } from '../chat/logic/runs.ts';
import { run as runRecord } from '../chat/test/fakes.ts';
import RunDetails from '../chat/components/RunDetails.vue';
import RunTranscriptView from '../chat/components/RunTranscriptView.vue';
import { STORES } from '../state/stores.ts';
import { fakeStores } from '../test/fakes.ts';
import { blankDraft, completionAt, draftOf, draftProblems, insertPlaceholder, specOf } from './logic/llm-fn.ts';
import { SAMPLE_FN, SAMPLE_LLM_FN, SAMPLE_LLM_SPEC, SAMPLE_TRANSCRIPT } from './test/fakes.ts';

const ARGS: GinTypeDef = { name: 'obj', props: { ticket: { type: { name: 'text' } }, tone: { type: { name: 'text' } } } };

describe('the llm fn form', () => {
  it('reads a spec and writes it back, with an edit saving over it', () => {
    const draft = draftOf({ ...SAMPLE_LLM_SPEC, maxIterations: 4, limits: { maxSpend: 0.25, timeout: 90_000 }, model: { category: 'fast' } });
    expect(draft).toMatchObject({ name: 'triage_ticket', answer: 'structured', modelMode: 'category', category: 'fast', maxIterations: '4', maxSpend: '0.25', timeout: '90' });
    expect(specOf(draft, true)).toEqual({
      ...SAMPLE_LLM_SPEC, fns: [SAMPLE_FN], maxIterations: 4, limits: { maxSpend: 0.25, timeout: 90_000 }, model: { category: 'fast' },
      share: { visibility: 'private', with: [] }, replace: true,
    });
  });

  it('leaves out what is empty: a text answer, the chat\'s model, no limits', () => {
    const spec = specOf({ ...blankDraft(), name: 'greet', description: 'Say hello.', instructions: 'Hi {{args.who}}' });
    expect(spec).toEqual({ name: 'greet', description: 'Say hello.', args: { name: 'obj', props: {} }, instructions: 'Hi {{args.who}}', fns: [], share: { visibility: 'private', with: [] } });
  });

  it('says what is missing before the hub is asked', () => {
    expect(draftProblems(blankDraft())).toEqual(['Give it a name (like triage_ticket).', 'Say what it does in the description.', 'Write its prompt.']);
    expect(draftProblems({ ...blankDraft(), name: 'chat_helper', description: 'x', instructions: 'y', maxIterations: '99' })).toEqual([
      expect.stringContaining('starts with "chat"'), expect.stringContaining('from 1 to 32'),
    ]);
  });

  it('offers the args after an open {{ and puts a placeholder in', () => {
    expect(completionAt('Sort {{', 7, ARGS)).toEqual({ from: 5, to: 7, args: ['ticket', 'tone'] });
    expect(completionAt('Sort {{args.ti', 14, ARGS)).toEqual({ from: 5, to: 14, args: ['ticket'] });
    expect(completionAt('Sort {{args.ticket}} now', 24, ARGS)).toBeUndefined();
    expect(insertPlaceholder('Sort {{args.ti', 5, 14, 'ticket')).toEqual({ text: 'Sort {{args.ticket}}', caret: 20 });
  });
});

/** Mount the app, signed in (as an admin unless `member`), at a path. */
async function visit(path: string, member = false) {
  const fakes = fakeStores({ signedIn: true, member });
  const router = createAppRouter(fakes.stores.session, createMemoryHistory());
  await router.push(path);
  await router.isReady();
  const app = mount(App, { attachTo: document.body, global: { plugins: [router], provide: { [STORES]: fakes.stores } } });
  await flushPromises();
  return { ...fakes, router, app };
}

function find(selector: string, root: ParentNode = document.body): HTMLElement {
  const el = root.querySelector<HTMLElement>(selector);
  if (el === null) { throw new Error(`no ${selector}`); }
  return el;
}
/** Type into an input or textarea as a person would. */
async function type(el: HTMLElement, value: string): Promise<void> {
  if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) { throw new Error('not a text box'); }
  el.value = value;
  el.setSelectionRange(value.length, value.length);
  el.dispatchEvent(new Event('input'));
  await flushPromises();
}
/** The prompt box. */
function promptBox(): HTMLTextAreaElement {
  const el = document.querySelector('textarea[data-testid="llm-fn-prompt"]');
  if (!(el instanceof HTMLTextAreaElement)) { throw new Error('no prompt box'); }
  return el;
}
const input = (testid: string): HTMLElement => find(`[data-testid="${testid}"] input, textarea[data-testid="${testid}"], [data-testid="${testid}"] textarea`);

// the fn modal is an async part of the app: loaded first, it draws as soon as it opens
beforeAll(loadAppParts);
beforeEach(() => { document.body.innerHTML = ''; });
afterEach(() => { document.body.innerHTML = ''; });

describe('the llm fn editor', () => {
  it('checks the prompt against the args as it is typed, and offers each arg', async () => {
    const { app } = await visit('/llm-fns/new', true);
    find('[data-testid="gin-type-add-field"]').click();
    await flushPromises();
    await type(input('gin-field-name'), 'ticket');
    await type(input('llm-fn-prompt'), 'Sort this: {{args.tikcet}}');
    expect(find('[data-testid="llm-fn-prompt-problems"]').textContent).toContain('args.tikcet, which is not declared');
    // the arg's chip puts its placeholder in
    await type(input('llm-fn-prompt'), 'Sort this: ');
    find('[data-testid="llm-fn-arg-chips"] [data-arg="ticket"]').click();
    await flushPromises();
    expect(promptBox().value).toBe('Sort this: {{args.ticket}}');
    expect(document.querySelector('[data-testid="llm-fn-prompt-problems"]')).toBeNull();
    // typing {{ offers the args
    await type(input('llm-fn-prompt'), 'Sort this: {{args.ticket}} {{');
    find('[data-testid="llm-fn-completion"] [data-arg="ticket"]').dispatchEvent(new MouseEvent('mousedown'));
    await flushPromises();
    expect(promptBox().value).toBe('Sort this: {{args.ticket}} {{args.ticket}}');
    app.unmount();
  });

  it('adds a fn it may call from the hub\'s fn search', async () => {
    const { app, fns } = await visit('/llm-fns/new', true);
    const box = input('llm-fn-fns');
    box.dispatchEvent(new Event('focus'));
    await type(box, 'bash');
    await new Promise((resolve) => { setTimeout(resolve, 250); });
    await flushPromises();
    expect(fns.searchFns.calls.at(-1)?.[0]).toMatchObject({ text: 'bash', items: ['fn'] });
    find('[data-testid="picker-option"]').dispatchEvent(new MouseEvent('mousedown'));
    await flushPromises();
    expect(find('[data-testid="llm-fn-fns"]').textContent).toContain('fs/bash');
    app.unmount();
  });

  it('tries it: the rendered prompt, the fns with whether each can be used, the model, problems', async () => {
    const { app, fns } = await visit('/llm-fns/new', true);
    fns.llmFnTry.call = (args) => {
      fns.llmFnTry.calls.push([args]);
      return Promise.resolve({
        prompt: 'Sort this: (ticket)', args: {}, fns: [{ fn: SAMPLE_FN, available: false, blocked: 'You may not use it now.' }], model: 'openai/gpt-test',
        returns: { name: 'text' }, problems: ['{{args.tikcet}} reads args.tikcet, which is not declared.'], warnings: ['The prompt never reads the arg "tone".'],
      });
    };
    await type(input('llm-fn-prompt'), 'Sort this: {{args.tikcet}}');
    find('[data-testid="llm-fn-try"]').click();
    await flushPromises();
    expect(fns.llmFnTry.calls.at(-1)?.[0]).toMatchObject({ instructions: 'Sort this: {{args.tikcet}}', args: { name: 'obj', props: {} } });
    expect(find('[data-testid="llm-fn-try-prompt"]').textContent).toBe('Sort this: (ticket)');
    expect(find('[data-testid="llm-fn-try-problems"]').textContent).toContain('which is not declared');
    expect(find('[data-testid="llm-fn-try-warnings"]').textContent).toContain('never reads the arg "tone"');
    expect(find('[data-testid="llm-fn-try-model"]').textContent).toContain('openai/gpt-test');
    expect(find('[data-testid="llm-fn-try-fns"]').textContent).toContain('You may not use it now.');
    app.unmount();
  });

  it('saves the spec, moves to its page, and runs it with the sample args, showing the transcript', async () => {
    const { app, fns, router } = await visit('/llm-fns/new', true);
    await type(input('llm-fn-name'), 'triage_ticket');
    await type(input('llm-fn-description'), 'Sort a support ticket into a queue.');
    find('[data-testid="gin-type-add-field"]').click();
    await flushPromises();
    await type(input('gin-field-name'), 'ticket');
    await type(input('llm-fn-prompt'), 'Sort this ticket: {{args.ticket}}');
    find('[data-testid="llm-fn-save"]').click();
    await flushPromises();
    expect(fns.llmFnSave.calls.at(-1)?.[0]).toEqual({
      name: 'triage_ticket', description: 'Sort a support ticket into a queue.', args: { name: 'obj', props: { ticket: { type: { name: 'text' } } } },
      instructions: 'Sort this ticket: {{args.ticket}}', fns: [], share: { visibility: 'private', with: [] },
    });
    expect(router.currentRoute.value.path).toBe('/llm-fns/hub/triage_ticket');
    await flushPromises();
    // its page opened it from the hub; Run runs it and shows the transcript
    expect(fns.llmFnGet.calls.at(-1)?.[0]).toEqual({ fn: 'hub/triage_ticket' });
    find('[data-testid="llm-fn-run"]').click();
    await flushPromises();
    expect(fns.llmFnRun.calls.at(-1)?.[0]).toMatchObject({ fn: 'hub/triage_ticket' });
    expect(find('[data-testid="llm-fn-run-transcript"] [data-testid="transcript-answer"]').textContent).toContain('billing');
    app.unmount();
  });

  it('edits a saved one with replace, and shows every problem the hub refuses it with', async () => {
    const { app, fns } = await visit(`/llm-fns/${SAMPLE_LLM_FN}`, true);
    expect(promptBox().value).toBe('Sort this ticket: {{args.ticket}}');
    fns.llmFnSave.call = (spec) => {
      fns.llmFnSave.calls.push([spec]);
      return Promise.reject(new ApiError(400, 'LLM_FN_INVALID', 'fs/nope is not a fn you may use now.\nThe model "x" is not allowed.'));
    };
    find('[data-testid="llm-fn-save"]').click();
    await flushPromises();
    expect(fns.llmFnSave.calls.at(-1)?.[0]).toMatchObject({ name: 'triage_ticket', replace: true, fns: [SAMPLE_FN] });
    expect([...document.querySelectorAll('[data-testid="llm-fn-save-problems"] li')].map((li) => li.textContent)).toEqual([
      'fs/nope is not a fn you may use now.', 'The model "x" is not allowed.',
    ]);
    app.unmount();
  });

  it('says when sharing waits for an approval', async () => {
    const { app, fns } = await visit(`/llm-fns/${SAMPLE_LLM_FN}`, true);
    fns.llmFnSave.call = () => Promise.resolve({ waiting: { run: SAMPLE_TRANSCRIPT.run, message: 'Sharing it with everyone waits for an admin\'s approval.' } });
    find('[data-testid="llm-fn-save"]').click();
    await flushPromises();
    expect(find('[data-testid="llm-fn-save-waiting"]').textContent).toContain('waits for an admin');
    app.unmount();
  });

  it('is read-only for someone who may not change it, with no Save', async () => {
    const { app, fns, router } = await visit('/llm-fns/new', true);
    expect(document.querySelector('[data-testid="llm-fn-readonly"]')).toBeNull();
    fns.llmFnGet.call = () => Promise.resolve({ spec: SAMPLE_LLM_SPEC, owner: ActorId.parse('act_other'), editable: false });
    await router.push(`/llm-fns/${SAMPLE_LLM_FN}`);
    await flushPromises();
    expect(find('[data-testid="llm-fn-readonly"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="llm-fn-save"]')).toBeNull();
    expect(promptBox().disabled).toBe(true);
    expect(find('[data-testid="llm-fn-try"]')).toBeTruthy();
    app.unmount();
  });
});

describe('entry points', () => {
  it('offers everyone the model categories to pick from, with the models each tries', async () => {
    const { app } = await visit('/llm-fns/new', true);
    document.querySelectorAll<HTMLElement>('[data-testid="llm-fn-model-mode"] [role=radio]')[1]?.click();
    await flushPromises();
    const select = find('[data-testid="llm-fn-category"] select, select[data-testid="llm-fn-category"]');
    if (!(select instanceof HTMLSelectElement)) { throw new Error('no category select'); }
    expect([...select.options].map((o) => o.textContent.trim())).toEqual(['Pick a category', 'fast · Quick and cheap.', 'best']);
    select.value = 'fast';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await flushPromises();
    expect(find('[data-testid="llm-fn-category-models"]').textContent).toContain('Tries openrouter/gpt-mini, then qwen2.5:3b.');
    app.unmount();
  });

  it('types the category by name only when the categories can\'t be read', async () => {
    const fakes = fakeStores({ signedIn: true, member: true });
    fakes.fns.modelCategoryList.call = () => Promise.reject(new Error('offline'));
    const router = createAppRouter(fakes.stores.session, createMemoryHistory());
    await router.push('/llm-fns/new');
    await router.isReady();
    const app = mount(App, { attachTo: document.body, global: { plugins: [router], provide: { [STORES]: fakes.stores } } });
    await flushPromises();
    document.querySelectorAll<HTMLElement>('[data-testid="llm-fn-model-mode"] [role=radio]')[1]?.click();
    await flushPromises();
    expect(input('llm-fn-category')).toBeInstanceOf(HTMLInputElement);
    app.unmount();
  });

  it('the admin fns list has New llm fn', async () => {
    const { app, router } = await visit('/admin/fns');
    find('[data-testid="new-llm-fn"]').click();
    await flushPromises();
    expect(router.currentRoute.value.path).toBe('/llm-fns/new');
    app.unmount();
  });

  it('the fn modal offers New llm fn to everyone, and Edit on a saved llm fn', async () => {
    const { app, router, fns } = await visit('/chat', true);
    fns.searchFns.call = () => Promise.resolve({ items: [{ item: 'fn', name: SAMPLE_LLM_FN, system: SystemName.parse('hub'), description: 'Sort a ticket.', kind: 'hub/llm', available: true }] });
    await router.push(`/chat?fn=${SAMPLE_LLM_FN}`);
    await flushPromises();
    expect(find('[data-testid="fn-new-llm-fn"]')).toBeTruthy();
    find('[data-testid="llm-fn-edit"]').click();
    await flushPromises();
    expect(router.currentRoute.value.path).toBe('/llm-fns/hub/triage_ticket');
    app.unmount();
  });
});

describe('a run\'s transcript', () => {
  it('shows the prompt, a fn call with its result and approval, and the answer', () => {
    const view = mount(RunTranscriptView, { props: { transcript: SAMPLE_TRANSCRIPT }, global: { stubs: { RouterLink: true } } });
    expect(view.get('[data-testid="transcript-prompt"]').text()).toContain('Sort this ticket: My card was charged twice');
    const roles = view.findAll('[data-testid="llm-message"]').map((m) => m.attributes('data-role'));
    expect(roles).toEqual(['user', 'assistant', 'tool', 'assistant']);
    const call = view.get('[data-testid="transcript-call"]');
    expect(call.attributes('data-fn')).toBe('fs/bash');
    expect(call.get('[data-testid="transcript-call-result"]').text()).toContain('refunds.md');
    expect(call.get('[data-testid="transcript-approval"]').text()).toContain('Approved by act_ada');
    expect(view.get('[data-testid="transcript-answer"] [data-testid=data-view] [data-path=queue]').text()).toContain('billing');
    // never "tool" in what a person reads
    expect(view.text()).not.toMatch(/\btool\b/i);
  });

  it('lists fn calls no message names yet, and a failure', () => {
    const going: RunTranscript = { ...SAMPLE_TRANSCRIPT, status: 'failed', messages: [], answer: undefined, error: 'It spent its limit.' };
    const view = mount(RunTranscriptView, { props: { transcript: going }, global: { stubs: { RouterLink: true } } });
    expect(view.get('[data-testid="transcript-calls"] [data-testid="transcript-call"]').attributes('data-fn')).toBe('fs/bash');
    expect(view.get('[data-testid="transcript-calls"]').text()).toContain('grep refund');
    expect(view.get('[data-testid="transcript-error"]').text()).toContain('It spent its limit.');
  });
});

describe('an llm fn run in the chat and its details', () => {
  const base: Omit<RunView, 'status'> = { id: SAMPLE_TRANSCRIPT.run, fn: SAMPLE_LLM_FN, cost: 0, totalCost: 0, attempt: 1, background: false, errors: [], kind: 'hub/llm' };

  it('shows the last two lines it has written while it runs, and none once it is done', async () => {
    const card = mount(RunCard, { props: { run: { ...base, status: 'running', streamed: 'Reading the ticket.\nIt is about a charge.\nIt looks like billing' }, now: 0, collapsed: false }, global: { stubs: { RouterLink: true } } });
    expect(card.findAll('[data-testid="run-streamed"] p').map((p) => p.text())).toEqual(['It is about a charge.', 'It looks like billing']);
    await card.setProps({ run: { ...base, status: 'done', streamed: 'x' } });
    expect(card.find('[data-testid="run-streamed"]').exists()).toBe(false);
  });

  it('has a Transcript tab for an llm fn run outside a chat\'s own agent, loaded from the hub', async () => {
    const fakes = fakeStores({ signedIn: true });
    const record = runRecord({ id: base.id, fn: base.fn, kind: 'hub/llm', status: 'done' });
    const details = mount(RunDetails, {
      props: { run: { ...base, status: 'done' }, record, loading: false, now: 0, tab: 'transcript' },
      global: { provide: { [STORES]: fakes.stores }, stubs: { RouterLink: true } },
    });
    await flushPromises();
    expect(details.findAll('[role="tab"]').map((t) => t.text())).toContain('Transcript');
    expect(fakes.fns.runTranscript.calls.at(-1)?.[0]).toEqual({ run: SAMPLE_TRANSCRIPT.run });
    expect(details.get('[data-testid="transcript-answer"]').text()).toContain('billing');
    // a chat session's own agent run has none: its conversation is the chat
    await details.setProps({ record: runRecord({ id: base.id, fn: base.fn, kind: 'hub/llm', status: 'done', session: 'ses_1' }), tab: 'overview' });
    expect(details.findAll('[role="tab"]').map((t) => t.text())).not.toContain('Transcript');
  });
});
