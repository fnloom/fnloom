<script setup lang="ts">
/**
 * The person's hooks (`/s/hooks/list`): each with what it reacts to and what it does in words, its status (on,
 * paused, needs a look, last one failed) and its last firing, with Pause and Resume. Make one either way: "Build it"
 * opens the step-by-step builder, or describe it to the chat. The list is a quiet read; pausing runs as the person.
 */
import type { Json } from '@fnloom/core';
import type { PageViewOf } from '@fnloom/sdk';
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import type { HooksContract } from '../shared/index.ts';
import type { HookView } from '../shared/types.ts';
import { FIRING_WORDS, listOf, localOf, statusOf, titleOf, HOOK_FNS, HOOK_PAGES, hookWords } from './logic.ts';
import { read } from './reads.ts';

const props = defineProps<PageViewOf<HooksContract>>();
const host = props.host;
const { Frame, Button, Badge, FnPill, LoadState, Empty, Approval } = host.components;

const runs = host.runs({ title: () => 'Hooks' });
onBeforeUnmount(() => { runs.close(); });

const items = ref<HookView[]>([]);
const loading = ref(true);
const loaded = ref(false);
const problem = ref('');

async function load(): Promise<void> {
  loading.value = true;
  const outcome = await read(host, HOOK_FNS.list, {});
  loading.value = false;
  if (!outcome.ok) { problem.value = outcome.problem; return; }
  problem.value = '';
  items.value = listOf(outcome.output);
  loaded.value = true;
}
onMounted(() => { void load(); });

const itemTo = (view: HookView) => ({ page: HOOK_PAGES.item, path: [localOf(view.hook)], query: {} });
function open(event: MouseEvent, view: HookView): void {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
  event.preventDefault();
  host.go(itemTo(view));
}

const acting = ref('');
async function toggle(view: HookView): Promise<void> {
  const fn = view.paused === undefined ? HOOK_FNS.pause : HOOK_FNS.resume;
  acting.value = view.hook;
  const outcome = await runs.run(fn, { hook: view.hook } satisfies Record<string, Json>);
  acting.value = '';
  if (outcome.ok) { host.notify.ok(view.paused === undefined ? 'Paused' : 'Resumed'); void load(); } else { host.notify.error("Couldn't change it", outcome.problem); }
}
async function decide(approve: boolean, remember: Parameters<typeof runs.approve>[2], reason: string, answer: Json | undefined): Promise<void> {
  const approval = runs.approvals[0];
  if (approval !== undefined && !(await runs.approve(approval, approve, remember, reason, answer))) host.notify.error("Couldn't send your answer", runs.problem);
}
const empty = computed(() => items.value.length === 0);
</script>

<template>
  <Frame title="Hooks" description="What runs by itself when something happens, as you." width="wide" keep-title>
    <template #actions>
      <Button size="sm" variant="ghost" icon="timeline" data-testid="hooks-events" @click="host.go({ page: HOOK_PAGES.events })">My events</Button>
      <Button size="sm" variant="primary" icon="plus" data-testid="hooks-new" @click="host.go({ page: HOOK_PAGES.new })">New hook</Button>
    </template>
    <p class="lead">Build one step by step, or tell the chat what should happen and when: “when a task on the Website board is done, tell me”.</p>
    <section v-if="runs.approvals.length > 0" class="waiting"><Approval :approval="runs.approvals[0]!" in-chat @decide="decide" /></section>
    <LoadState
      :loading="loading && !loaded" :problem="problem" :ready="loaded" :empty="empty" empty-icon="bell"
      empty-title="No hooks yet" empty-body="Ask the chat to react to something: a task done, a run that failed, a mail that arrived." @retry="load()"
    >
      <ul class="list" data-testid="hooks-list">
        <li v-for="view in items" :key="view.hook" class="card" data-testid="hook-row" :data-hook="view.hook">
          <div class="top">
            <a class="name" :href="host.href(itemTo(view))" @click="open($event, view)">{{ titleOf(view) }}</a>
            <Badge :tone="statusOf(view).tone" dot>{{ statusOf(view).label }}</Badge>
          </div>
          <p class="says">{{ hookWords(view) }}</p>
          <p v-if="view.stale" class="stale">{{ view.stale }}</p>
          <div class="foot">
            <FnPill :name="view.target" />
            <span v-if="view.outsideInput" class="dim">Reacts to outside input</span>
            <span v-if="view.last" class="dim">Last: {{ FIRING_WORDS[view.last.status] }}{{ view.last.summary ? ` — ${view.last.summary}` : '' }}</span>
            <Button size="sm" variant="ghost" :icon="view.paused ? 'play' : 'pause'" :loading="acting === view.hook" :disabled="acting !== ''" data-testid="hook-toggle" @click="toggle(view)">
              {{ view.paused ? 'Resume' : 'Pause' }}
            </Button>
          </div>
        </li>
      </ul>
      <template #empty><Empty icon="bell" title="No hooks yet" /></template>
    </LoadState>
  </Frame>
</template>

<style scoped>
.lead { margin: 0 0 var(--space-4); color: var(--text-dim); font-size: var(--text-sm); }
.waiting { margin-bottom: var(--space-4); }
.list { display: grid; gap: var(--space-3); margin: 0; padding: 0; list-style: none; }
.card { display: grid; gap: var(--space-2); padding: var(--space-3) var(--space-4); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); box-shadow: var(--shadow-sm); }
.top { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); }
.name { color: var(--text); font-weight: var(--weight-medium); text-decoration: none; text-transform: capitalize; overflow-wrap: anywhere; }
.name:hover { color: var(--accent); }
.says { margin: 0; font-size: var(--text-sm); overflow-wrap: anywhere; }
.stale { margin: 0; color: var(--warn); font-size: var(--text-sm); }
.foot { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.dim { color: var(--text-dim); font-size: var(--text-xs); }
.foot > :last-child { margin-left: auto; }
</style>
