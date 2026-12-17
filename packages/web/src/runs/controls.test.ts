/**
 * A run's own Stop, Pause and Resume wherever it shows: the store (what the hub says, what was asked, "Stopping…" until
 * the run has stopped), the words, the bar itself, and each place: the details panel, a chat card opened, a background
 * chip's menu, the run page and the runs browser's row and record.
 */
import { ActorId, RunId, type RunControls, type RunStatus } from '@fnloom/core';
import { flushPromises, mount, RouterLinkStub } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import { createMemoryHistory } from 'vue-router';
import App from '../app/App.vue';
import { createAppRouter } from '../app/router.ts';
import BackgroundStrip from '../chat/components/BackgroundStrip.vue';
import RunCard from '../chat/components/RunCard.vue';
import RunControlsBar from '../chat/components/RunControlsBar.vue';
import RunDetails from '../chat/components/RunDetails.vue';
import { fakeChatApi, ME, run, runControls, T0 } from '../chat/test/fakes.ts';
import { STORES } from '../state/stores.ts';
import { fakeCaller, fakeStores } from '../test/fakes.ts';
import { controlledWords, pauseNote, stopNote } from './control-words.ts';
import { arrived, RunControlsStore } from './controls.ts';

afterEach(() => { document.body.innerHTML = ''; });

const RUN = RunId.parse('run_1');
const me = ActorId.parse(ME);

/** The app's stores, with what the hub answers for a run's controls. */
function stores(controls: Partial<RunControls> = {}) {
  const fakes = fakeStores({ signedIn: true });
  fakes.chat.api.runControls = fakeCaller<'runControls'>(({ run: id }) => Promise.resolve(runControls({ run: id, ...controls })));
  return fakes;
}

const provide = (fakes: ReturnType<typeof fakeStores>) => ({ global: { stubs: { RouterLink: RouterLinkStub }, provide: { [STORES]: fakes.stores } } });

describe('the run controls store', () => {
  it('reads what may be done, asks once, and holds the verb until the run has got there', async () => {
    const api = fakeChatApi();
    api.controlRun = fakeCaller<'controlRun'>(({ run: id }) => Promise.resolve({ accepted: true, stoppedChildren: 2, controls: runControls({ run: id, status: 'running', cancel: false }) }));
    const store = new RunControlsStore(api);
    await store.load(RUN);
    expect(store.state(RUN).controls).toMatchObject({ may: true, cancel: true });
    expect(await store.act(RUN, 'cancel')).toBe(true);
    expect(store.state(RUN)).toMatchObject({ pending: 'cancel', done: { action: 'cancel', children: 2 }, asking: undefined, problem: '' });
    store.heard(RUN, 'running');
    expect(store.state(RUN).pending).toBe('cancel');
    store.heard(RUN, 'cancelled');
    expect(store.state(RUN).pending).toBeUndefined();
    expect(api.controlRun.calls.map(([body]) => body)).toEqual([{ run: RUN, action: 'cancel' }]);
  });

  it('says why when the hub refuses or fails', async () => {
    const api = fakeChatApi();
    api.controlRun = fakeCaller<'controlRun'>(() => Promise.resolve({ accepted: false, reason: "This run can't be paused now.", stoppedChildren: 0, controls: runControls() }));
    const store = new RunControlsStore(api);
    expect(await store.act(RUN, 'pause')).toBe(false);
    expect(store.state(RUN)).toMatchObject({ problem: "This run can't be paused now.", pending: undefined, done: undefined });
    api.controlRun = fakeCaller<'controlRun'>(() => Promise.reject(new Error('offline')));
    expect(await store.act(RUN, 'cancel')).toBe(false);
    expect(store.state(RUN).problem).not.toBe('');
  });

  it('knows when a run has got where a verb sends it', () => {
    const cases: Array<[Parameters<typeof arrived>[0], RunStatus, boolean]> = [
      ['cancel', 'running', false], ['cancel', 'cancelled', true], ['cancel', 'done', true],
      ['pause', 'running', false], ['pause', 'paused', true], ['resume', 'paused', false], ['resume', 'queued', true],
    ];
    for (const [verb, status, yes] of cases) { expect(arrived(verb, status), `${verb} at ${status}`).toBe(yes); }
  });
});

describe('the run controls words', () => {
  it('say what Stop also stops and what Pause leaves going', () => {
    expect(stopNote({ runs: 0, subagents: 0 })).toBe('');
    expect(stopNote({ runs: 1, subagents: 0 })).toBe('Stop also stops what it started: 1 call still going.');
    expect(stopNote({ runs: 4, subagents: 1 })).toBe('Stop also stops what it started: 4 calls still going, including a subagent and their work.');
    expect(stopNote({ runs: 6, subagents: 2 })).toContain('including 2 subagents');
    expect(pauseNote({ runs: 0, subagents: 0 })).toBe('');
    expect(pauseNote({ runs: 2, subagents: 0 })).toBe('Pause holds it where it is; the 2 calls it already started finish.');
  });

  it('say how a run stands after a person acted on it', () => {
    const none = { pending: undefined, done: undefined };
    expect(controlledWords({ pending: 'cancel', done: undefined }, undefined, 'running', me)).toBe('Stopping…');
    expect(controlledWords({ pending: undefined, done: { action: 'cancel', children: 2 } }, undefined, 'cancelled', me)).toBe('Stopped by you · 2 calls under it stopped too');
    expect(controlledWords({ pending: undefined, done: { action: 'pause', children: 0 } }, undefined, 'paused', me)).toBe('Paused by you');
    expect(controlledWords(none, { by: me, at: T0, action: 'cancel' }, 'cancelled', me)).toBe('Stopped by you');
    expect(controlledWords(none, { by: ActorId.parse('act_bob'), at: T0, action: 'cancel' }, 'cancelled', me)).toBe('Stopped by someone else');
    expect(controlledWords(none, { by: me, at: T0, action: 'pause' }, 'queued', me)).toBe('');
    expect(controlledWords(none, undefined, 'done', me)).toBe('');
  });
});

describe('the run controls bar', () => {
  it('offers Stop with what it also stops, reads "Stopping…" until the run has stopped, then "Stopped by you"', async () => {
    const fakes = stores({ cancel: true, pause: true, children: { runs: 3, subagents: 1 } });
    fakes.chat.api.controlRun = fakeCaller<'controlRun'>(({ run: id }) => Promise.resolve({ accepted: true, stoppedChildren: 3, controls: runControls({ run: id, status: 'running' }) }));
    const bar = mount(RunControlsBar, { props: { run: RUN, status: 'running' }, ...provide(fakes) });
    await flushPromises();
    expect(bar.get('[data-testid=run-control-stop]').text()).toBe('Stop');
    expect(bar.get('[data-testid=run-control-pause]').text()).toBe('Pause');
    expect(bar.find('[data-testid=run-control-resume]').exists()).toBe(false);
    expect(bar.get('[data-testid=run-control-note]').text()).toContain('3 calls still going, including a subagent');
    await bar.get('[data-testid=run-control-stop]').trigger('click');
    await flushPromises();
    expect(fakes.chat.api.controlRun.calls.map(([body]) => body)).toEqual([{ run: RUN, action: 'cancel' }]);
    expect(bar.get('[data-testid=run-control-stop]').text()).toBe('Stopping…');
    expect(bar.get('[data-testid=run-control-stop]').attributes('disabled')).toBeDefined();
    expect(bar.emitted('acted')).toEqual([['cancel']]);
    await bar.setProps({ status: 'cancelled' });
    expect(bar.find('[data-testid=run-control-stop]').exists()).toBe(false);
    expect(bar.get('[data-testid=run-controlled]').text()).toBe('Stopped by you · 3 calls under it stopped too');
  });

  it('offers Resume on a paused run, and says why to someone who may not act on it', async () => {
    const paused = mount(RunControlsBar, { props: { run: RUN, status: 'paused' }, ...provide(stores({ status: 'paused', cancel: true, resume: true })) });
    await flushPromises();
    expect(paused.find('[data-testid=run-control-resume]').exists()).toBe(true);
    expect(paused.find('[data-testid=run-control-pause]').exists()).toBe(false);
    const reason = 'Only the person who started it, or an admin, can stop or pause it.';
    const theirs = mount(RunControlsBar, { props: { run: RUN, status: 'running', explain: true }, ...provide(stores({ may: false, cancel: false, reason })) });
    await flushPromises();
    expect(theirs.find('[data-testid=run-control-stop]').exists()).toBe(false);
    expect(theirs.get('[data-testid=run-control-why]').text()).toBe(reason);
    // a card stays quiet about it
    const card = mount(RunControlsBar, { props: { run: RUN, status: 'running' }, ...provide(stores({ may: false, cancel: false, reason })) });
    await flushPromises();
    expect(card.find('[data-testid=run-controls]').exists()).toBe(false);
  });

  it('reads nothing for a finished run, and shows nothing outside the app', async () => {
    const fakes = stores();
    const done = mount(RunControlsBar, { props: { run: RUN, status: 'done' }, ...provide(fakes) });
    await flushPromises();
    expect(fakes.chat.api.runControls.calls).toHaveLength(0);
    expect(done.find('[data-testid=run-controls]').exists()).toBe(false);
    const alone = mount(RunControlsBar, { props: { run: RUN, status: 'running' } });
    expect(alone.find('[data-testid=run-controls]').exists()).toBe(false);
  });
});

describe('where a running run shows', () => {
  it('the details panel offers Stop and Pause on a running run, and says who stopped a stopped one', async () => {
    const fakes = stores({ pause: true });
    const going = mount(RunDetails, { props: { run: run({ id: 'run_1', status: 'running' }), loading: false, now: T0, approve: false }, ...provide(fakes) });
    await flushPromises();
    expect(going.find('[data-testid=run-details] [data-testid=run-control-stop]').exists()).toBe(true);
    expect(going.find('[data-testid=run-control-pause]').exists()).toBe(true);
    await going.get('[data-testid=run-control-pause]').trigger('click');
    await flushPromises();
    expect(going.emitted('controlled')).toEqual([['pause']]);
    const stopped = mount(RunDetails, { props: { run: run({ id: 'run_2', status: 'cancelled', stopped: { by: me, at: T0, action: 'cancel' } }), loading: false, now: T0, approve: false }, ...provide(fakes) });
    await flushPromises();
    expect(stopped.get('[data-testid=run-controlled]').text()).toBe('Stopped by you');
    const off = mount(RunDetails, { props: { run: run({ id: 'run_3', status: 'running' }), loading: false, now: T0, approve: false, controls: false }, ...provide(fakes) });
    await flushPromises();
    expect(off.find('[data-testid=run-controls]').exists()).toBe(false);
  });

  it('a chat card offers Stop once opened, never on its one line', async () => {
    const fakes = stores();
    const card = mount(RunCard, { props: { run: run({ id: 'run_1', status: 'running' }), now: T0, collapsed: true }, ...provide(fakes) });
    await flushPromises();
    expect(card.find('[data-testid=run-control-stop]').exists()).toBe(false);
    await card.setProps({ collapsed: false });
    await flushPromises();
    await card.get('[data-testid=run-control-stop]').trigger('click');
    await flushPromises();
    expect(fakes.chat.api.controlRun.calls.map(([body]) => body)).toEqual([{ run: RUN, action: 'cancel' }]);
  });

  it('a background chip has a menu with the run’s Stop and Go to it', async () => {
    const fakes = stores({ children: { runs: 2, subagents: 1 } });
    const runs = [run({ id: 'run_1', fn: 'hub/ctx_plan', status: 'running', background: true, startedAt: T0 - 108_000 })];
    const strip = mount(BackgroundStrip, { props: { runs, now: T0 }, attachTo: document.body, ...provide(fakes) });
    await strip.get('[data-testid=background-menu]').trigger('click');
    await flushPromises();
    const menu = document.body.querySelector('[data-testid=background-run-menu]');
    expect(menu?.querySelector('[data-testid=run-control-note]')?.textContent).toContain('including a subagent');
    menu?.querySelector<HTMLButtonElement>('[data-testid=run-control-stop]')?.click();
    await flushPromises();
    expect(fakes.chat.api.controlRun.calls.map(([body]) => body)).toEqual([{ run: RUN, action: 'cancel' }]);
    document.body.querySelector<HTMLButtonElement>('[data-testid=background-go]')?.click();
    await flushPromises();
    expect(strip.emitted('open')).toEqual([[RUN]]);
    strip.unmount();
  });

  it('the run page puts Stop up top, once', async () => {
    const fakes = stores();
    fakes.chat.api.run.call = ({ run: id }) => Promise.resolve(run({ id, root: id, status: 'running' }));
    const router = createAppRouter(fakes.stores.session, createMemoryHistory());
    await router.push('/run/run_1');
    await router.isReady();
    const app = mount(App, { attachTo: document.body, global: { plugins: [router], provide: { [STORES]: fakes.stores } } });
    await flushPromises();
    expect(app.findAll('[data-testid=run-control-stop]')).toHaveLength(1);
    await app.get('[data-testid=run-control-stop]').trigger('click');
    await flushPromises();
    expect(fakes.chat.api.controlRun.calls.map(([body]) => body)).toEqual([{ run: RUN, action: 'cancel' }]);
    app.unmount();
  });

  it('the runs browser stops a running run from its row, and from its opened record', async () => {
    const fakes = stores();
    fakes.chat.api.controlRun = fakeCaller<'controlRun'>(({ run: id }) => Promise.resolve({ accepted: true, stoppedChildren: 0, controls: runControls({ run: id, status: 'cancelled', cancel: false }) }));
    const router = createAppRouter(fakes.stores.session, createMemoryHistory());
    await router.push('/admin/runs?run=run_a');
    await router.isReady();
    const app = mount(App, { attachTo: document.body, global: { plugins: [router], provide: { [STORES]: fakes.stores } } });
    await flushPromises();
    // run_a is running, run_b failed: only run_a's row has Stop
    expect(app.findAll('[data-testid=run-row-stop]').map((button) => button.attributes('data-controls-run'))).toEqual(['run_a']);
    // the opened record shows beside the list (in a sheet on a narrow screen)
    expect(document.body.querySelector('[data-testid=run-details] [data-testid=run-control-stop]')).not.toBeNull();
    await app.get('[data-testid=run-row-stop]').trigger('click');
    await flushPromises();
    expect(fakes.chat.api.controlRun.calls.map(([body]) => body)).toEqual([{ run: 'run_a', action: 'cancel' }]);
    app.unmount();
  });
});
