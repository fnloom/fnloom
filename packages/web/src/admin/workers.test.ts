/**
 * Admin › Workers: the switch for handing heavy work to the launcher's workers, the workers connected now, the work
 * queue's numbers, and how responsive the hub has been (with what held its event loop).
 */
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import { createMemoryHistory } from 'vue-router';
import App from '../app/App.vue';
import { createAppRouter } from '../app/router.ts';
import { STORES } from '../state/stores.ts';
import { fakeCaller, fakeStores } from '../test/fakes.ts';
import { adminNav } from './logic/nav.ts';
import { fakeAdmin, fakeAdminApi, workersView } from './test/fakes.ts';

afterEach(() => { document.body.innerHTML = ''; });

async function open(admin = fakeAdmin({ api: fakeAdminApi() })) {
  const fakes = fakeStores({ signedIn: true, admin });
  const router = createAppRouter(fakes.stores.session, createMemoryHistory());
  await router.push('/admin/workers');
  await router.isReady();
  mount(App, { attachTo: document.body, global: { plugins: [router], provide: { [STORES]: fakes.stores } } });
  await flushPromises();
  return fakes;
}

describe('Admin › Workers', () => {
  it('is in the Activity group of the admin nav', () => {
    const entry = adminNav({ name: 'admin-workers' }).find((one) => one.id === 'workers');
    expect(entry?.active).toBe(true);
    expect(entry?.label).toBe('Workers');
  });

  it('shows the workers, the queue and what held the hub, in plain words', async () => {
    await open();
    const list = document.body.querySelector('[data-testid="workers-list"]');
    expect(list?.textContent).toContain('2 of 2 connected');
    expect(document.body.querySelector('[data-testid="worker-local-1"]')?.textContent).toContain('Working: hub/convert');
    expect(document.body.querySelector('[data-testid="worker-local-2"]')?.textContent).toContain('Waiting');
    expect(document.body.querySelector('[data-testid="workers-held"]')?.textContent).toContain('hub/convert');
    expect(document.body.querySelector('[data-testid="workers-held"]')?.textContent).toContain('2.1 s');
    expect(document.body.querySelector('[data-testid="workers-loop"]')?.textContent).toContain('Stalled in the last minute');
    expect(document.body.querySelector('[data-testid="workers-queue"]')?.textContent).toContain('Done by workers8');
  });

  it('switches handing work to workers off', async () => {
    const { admin } = await open();
    const toggle = document.body.querySelector<HTMLButtonElement>('[data-testid="workers-enabled"] [role="switch"]');
    expect(toggle?.getAttribute('aria-checked')).toBe('true');
    toggle?.click();
    await flushPromises();
    expect(admin.api.setWorkers.calls.at(-1)?.[0]).toEqual({ enabled: false });
  });

  it('lists remote workers beside the local ones, and each pool’s queue, which it pauses', async () => {
    const { admin } = await open();
    expect(document.body.querySelector('[data-testid="worker-desk"]')?.textContent).toContain('remote on desk');
    expect(document.body.querySelector('[data-testid="worker-desk"]')?.textContent).toContain('0 of 2 at once');
    expect(document.body.querySelector('[data-testid="pool-cpu"]')?.textContent).toContain('1 waiting, the oldest for 1.5 s');
    document.body.querySelector<HTMLButtonElement>('[data-testid="pool-cpu-pause"]')?.click();
    await flushPromises();
    expect(admin.api.pauseWorkerPool.calls.at(-1)?.[0]).toEqual({ pool: 'cpu', paused: true });
    expect(document.body.querySelector('[data-testid="pool-cpu"]')?.textContent).toContain('Paused');
  });

  it('shows tasks that failed for good, and tries one again or drops it', async () => {
    const { admin } = await open();
    expect(document.body.querySelector('[data-testid="dead-dead-1"]')?.textContent).toContain('budget.xlsx');
    document.body.querySelector<HTMLButtonElement>('[data-testid="dead-dead-1-retry"]')?.click();
    await flushPromises();
    expect(admin.api.retryWorkerTask.calls.at(-1)?.[0]).toEqual({ id: 'dead-1' });
    expect(document.body.querySelector('[data-testid="dead-dead-1"]')).toBeNull();
  });

  it('makes a join token for another machine, shows the command once, and revokes a token or removes a worker', async () => {
    const { admin } = await open();
    document.body.querySelector<HTMLButtonElement>('[data-testid="workers-add-token"]')?.click();
    await flushPromises();
    const name = document.body.querySelector<HTMLInputElement>('[data-testid="workers-token-name"] input');
    if (name === null) throw new Error('no name field');
    name.value = 'Desk GPU';
    name.dispatchEvent(new Event('input'));
    await flushPromises();
    document.body.querySelector<HTMLButtonElement>('[data-testid="workers-token-save"]')?.click();
    await flushPromises();
    expect(admin.api.addWorkerToken.calls.at(-1)?.[0]).toEqual({ name: 'Desk GPU', pool: 'cpu', reusable: false });
    expect(document.body.querySelector('[data-testid="workers-token-command"]')?.textContent).toContain('--join fwj_secret-token');
    document.body.querySelector<HTMLButtonElement>('[data-testid="joined-rw_desk-gpu-worker-remove"]')?.click();
    await flushPromises();
    expect(admin.api.removeRemoteWorker.calls.at(-1)?.[0]).toEqual({ id: 'rw_desk-gpu-worker' });
  });

  it('sets the models GPU workers serve, how long a call waits for one, and the fallback model', async () => {
    const { admin } = await open();
    const type = async (id: string, value: string): Promise<void> => {
      const input = document.body.querySelector<HTMLInputElement>(`[data-testid="${id}"] input`);
      if (input === null) throw new Error(`no ${id}`);
      input.value = value;
      input.dispatchEvent(new Event('input'));
      await flushPromises();
    };
    await type('workers-gpu-models', 'ollama/qwen3:32b, vllm/llama-4');
    await type('workers-gpu-minutes', '8');
    await type('workers-gpu-fallback', 'openai/gpt-5-mini');
    document.body.querySelector<HTMLButtonElement>('[data-testid="workers-gpu-save"]')?.click();
    await flushPromises();
    expect(admin.api.setWorkers.calls.at(-1)?.[0]).toEqual({ enabled: true, gpu: { models: ['ollama/qwen3:32b', 'vllm/llama-4'], waitMs: 480_000, fallback: 'openai/gpt-5-mini' } });
  });

  it('keeps extra copies of an installed system for its heavy calls', async () => {
    const { admin } = await open();
    const input = document.body.querySelector<HTMLInputElement>('[data-testid="workers-replicas-system"] input');
    if (input === null) throw new Error('no system field');
    input.value = 'web';
    input.dispatchEvent(new Event('input'));
    await flushPromises();
    document.body.querySelector<HTMLButtonElement>('[data-testid="workers-replicas-save"]')?.click();
    await flushPromises();
    expect(admin.api.setSystemReplicas.calls.at(-1)?.[0]).toEqual({ system: 'web', count: 2 });
    expect(document.body.querySelector('[data-testid="replicas-web"]')?.textContent).toContain('2 copies');
  });

  it('prices compute per CPU and GPU hour, so tasks count as spend', async () => {
    const { admin } = await open();
    const input = document.body.querySelector<HTMLInputElement>('[data-testid="workers-compute-gpu"] input');
    if (input === null) throw new Error('no GPU price field');
    input.value = '2.5';
    input.dispatchEvent(new Event('input'));
    await flushPromises();
    document.body.querySelector<HTMLButtonElement>('[data-testid="workers-compute-save"]')?.click();
    await flushPromises();
    expect(admin.api.setWorkers.calls.at(-1)?.[0]).toEqual({ enabled: true, compute: { gpuHour: 2.5 } });
  });

  it('says so when the hub was started with no workers, and the switch stays put', async () => {
    const api = { ...fakeAdminApi(), workers: fakeCaller<'workers'>(() => Promise.resolve(workersView({ mode: 'off', local: 0, workers: [] }))) };
    await open(fakeAdmin({ api }));
    expect(document.body.querySelector('[data-testid="workers-off"]')?.textContent).toContain('FNLOOM_WORKERS=off');
    expect(document.body.querySelector<HTMLButtonElement>('[data-testid="workers-enabled"] [role="switch"]')?.disabled).toBe(true);
  });
});
