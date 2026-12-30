/**
 * A tasks page stays live: the page host's `live` reads its views again every `LIVE_EVERY` ms (and when it comes back
 * into view), so what agents, executors and other people changed shows by itself; a read waits while the person is in
 * the middle of something (a prompt, a change being sent, a drag) and catches up once they are done.
 */
import { fakeHost, fakeHub } from '@fnloom/sdk/client-ui/testing';
import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import { defineComponent, h } from 'vue';
import { LIVE_EVERY, provideTasks, type TasksContext } from './context.ts';
import { useFilters, useTaskGraph } from './loaders.ts';

/** A page with the tasks context and a graph view under it; the host's live refresh, as the page gave it. */
async function page() {
  const { hub, calls } = fakeHub({ readFn: () => { throw new Error('nothing to read here'); } });
  const made = fakeHost({ hub, system: 'tasks', page: 'board' });
  const live: Array<{ refresh: () => void; every: number }> = [];
  const host = { ...made.host, live: (refresh: () => void, every: number) => { live.push({ refresh, every }); } };
  let context: TasksContext | undefined;
  const View = defineComponent({ setup() { useTaskGraph(useFilters()); return () => h('div'); } });
  const Page = defineComponent({ setup() { context = provideTasks(host); return () => h(View); } });
  mount(Page);
  await flushPromises();
  if (context === undefined) { throw new Error('the page made no context'); }
  /** How many times the graph view has read its tasks. */
  const graphReads = (): number => (calls['readFn'] ?? []).filter((body) => JSON.stringify(body).includes('tasks/graph')).length;
  return { context, live, graphReads };
}

describe('a tasks page kept live', () => {
  it('asks the host to keep it live, and each refresh reads the views again', async () => {
    const { context, live, graphReads } = await page();
    expect(live.map((l) => l.every)).toEqual([LIVE_EVERY]);
    const before = graphReads();
    const version = context.version.value;
    live[0]?.refresh();
    await flushPromises();
    expect(context.version.value).toBe(version + 1);
    expect(graphReads()).toBe(before + 1);
  });

  it('waits while a prompt is open, then catches up once it is answered', async () => {
    const { context, live } = await page();
    const version = context.version.value;
    const asked = context.ask('Why did "Ship it" fail?', 'What went wrong', true);
    live[0]?.refresh();
    live[0]?.refresh();
    await flushPromises();
    expect(context.version.value).toBe(version);
    context.prompt.value?.answer('the build broke');
    expect(await asked).toBe('the build broke');
    await flushPromises();
    // one read catches up, not one per tick missed
    expect(context.version.value).toBe(version + 1);
  });

  it('waits while a card is dragged (a hold), and reads once when it is let go', async () => {
    const { context, live } = await page();
    const version = context.version.value;
    const release = context.hold();
    live[0]?.refresh();
    await flushPromises();
    expect(context.version.value).toBe(version);
    release();
    release();
    expect(context.version.value).toBe(version + 1);
    // nothing owed: letting go of another hold reads nothing more
    context.hold()();
    expect(context.version.value).toBe(version + 1);
  });
});
