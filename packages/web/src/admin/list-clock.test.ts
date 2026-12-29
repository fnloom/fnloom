/**
 * Admin lists tick only what counts up: in Runs, a running row's elapsed time moves every second inside its own
 * `UiNow`, while the list and its settled rows move with the half-minute clock, so a long list isn't redrawn each
 * second (31 rows redrew 93 times in three seconds before). Counted with an `updated` hook.
 */
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ComponentPublicInstance } from 'vue';
import { createMemoryHistory } from 'vue-router';
import App from '../app/App.vue';
import { createAppRouter } from '../app/router.ts';
import { run, T0 } from '../chat/test/fakes.ts';
import { STORES } from '../state/stores.ts';
import { fakeCaller, fakeStores } from '../test/fakes.ts';
import { fakeAdmin } from './test/fakes.ts';

const updates = new Map<string, number>();
const counted = {
  updated(this: ComponentPublicInstance) {
    const name = this.$options.name ?? (this.$options as { __name?: string }).__name ?? 'anonymous';
    updates.set(name, (updates.get(name) ?? 0) + 1);
  },
};
const mounted: { unmount: () => void }[] = [];
afterEach(() => { for (const app of mounted.splice(0)) { app.unmount(); } vi.useRealTimers(); });

describe('the runs list', () => {
  it('redraws only the running row on each second', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'], now: T0 + 60_000 });
    const settled = Array.from({ length: 30 }, (_, i) => run({ id: `run_s${i}`, status: 'done', startedAt: T0, endedAt: T0 + 1_000 }));
    const admin = fakeAdmin();
    admin.api.runs = fakeCaller<'runs'>(() => Promise.resolve({ items: [run({ id: 'run_live', status: 'running', startedAt: T0 }), ...settled] }));
    const fakes = fakeStores({ signedIn: true, admin });
    const router = createAppRouter(fakes.stores.session, createMemoryHistory());
    await router.push('/admin/runs');
    await router.isReady();
    const app = mount(App, { attachTo: document.body, global: { plugins: [router], provide: { [STORES]: fakes.stores }, mixins: [counted] } });
    mounted.push(app);
    await flushPromises();
    expect(app.findAll('[data-testid^=run-run_]')).toHaveLength(31);
    updates.clear();
    // three ticks, before the list's own 4-second refresh
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(1_000);
      await flushPromises();
    }
    expect(updates.get('BrowserRow') ?? 0).toBe(0);
    expect(updates.get('UiNow') ?? 0).toBeGreaterThan(0);
    expect(updates.get('UiNow') ?? 0).toBeLessThanOrEqual(3);
    expect(app.get('[data-testid=run-run_live]').text()).toContain('1m 03s');
  });
});
