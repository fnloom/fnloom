<script setup lang="ts">
/**
 * A plan's Context tab: a search within the plan's context (`{ plan }`): its answered questions, what its research
 * found and added (and what still waits), the existing items it relies on, and its summary item once it is approved;
 * never what it discarded or replaced. With no words it lists them all, by name; with words, best first. Each hit
 * opens its context item.
 */
import type { FnSearchHit, RunId } from '@fnloom/core';
import { onMounted, ref, watch } from 'vue';
import { RouterLink } from 'vue-router';
import { links } from '../../../app/routes.ts';
import { useStores } from '../../../state/stores.ts';
import { problemText } from '../../../state/problems.ts';
import { UiBadge, UiEmpty, UiInput, UiSpinner } from '../../../ui/index.ts';

const props = defineProps<{ run: RunId; revision: number }>();

const { context } = useStores();
const text = ref('');
const hits = ref<readonly FnSearchHit[]>([]);
const loading = ref(false);
const problem = ref('');
let timer: ReturnType<typeof setTimeout> | undefined;

async function search(): Promise<void> {
  loading.value = true;
  problem.value = '';
  try {
    hits.value = (await context.plans.search(props.run, text.value)).items;
  } catch (error) {
    problem.value = problemText(error, "Couldn't search the plan's context.");
  } finally {
    loading.value = false;
  }
}

watch(text, () => { if (timer !== undefined) clearTimeout(timer); timer = setTimeout(() => { void search(); }, 250); });
watch(() => [props.run, props.revision], () => { void search(); });
onMounted(() => { void search(); });

/** What a hit is to the plan, from its name and status. */
function kindOf(hit: FnSearchHit): { readonly label: string; readonly tone: 'neutral' | 'accent' | 'ok' | 'warn' } {
  if (hit.name.startsWith('hub/plan.p-')) return { label: 'Summary', tone: 'accent' };
  if (hit.name.startsWith('hub/plan.q-')) return { label: 'Decision', tone: 'ok' };
  if (hit.status === 'staged') return { label: 'Staged', tone: 'warn' };
  if (hit.name.startsWith('hub/plan.s-')) return { label: 'Found', tone: 'ok' };
  return { label: 'Relied on', tone: 'neutral' };
}
</script>

<template>
  <div class="plan-context" data-testid="plan-context">
    <UiInput v-model="text" type="search" label="Search within this plan" placeholder="Search this plan's context" data-testid="plan-context-search" />
    <p v-if="problem" class="problem" role="alert">{{ problem }}</p>
    <div v-else-if="loading && hits.length === 0" class="wait"><UiSpinner /></div>
    <UiEmpty
      v-else-if="hits.length === 0" icon="search" :title="text.trim() === '' ? 'No context yet' : 'Nothing matches'"
      :body="text.trim() === '' ? 'Answered questions, the context research found and what the plan relies on show here.' : 'Try other words.'" data-testid="plan-context-empty"
    />
    <ul v-else class="hits">
      <li v-for="hit in hits" :key="hit.name" class="hit" data-testid="plan-context-hit" :data-name="hit.name">
        <div class="top">
          <RouterLink class="name" :to="links.contextItem(hit.name)">{{ hit.question ?? hit.description }}</RouterLink>
          <UiBadge :tone="kindOf(hit).tone">{{ kindOf(hit).label }}</UiBadge>
        </div>
        <p v-if="hit.answer" class="answer">{{ hit.answer }}</p>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.plan-context { display: grid; gap: var(--space-3); min-width: 0; }
.hits { display: grid; margin: 0; padding: 0; border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); list-style: none; overflow: hidden; }
.hit { display: grid; gap: var(--space-1); padding: var(--space-2) var(--space-3); border-top: 1px solid var(--border); min-width: 0; }
.hit:first-child { border-top: 0; }
.top { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--space-2); min-width: 0; }
.name { font-weight: 500; overflow-wrap: anywhere; }
.answer { margin: 0; color: var(--text-dim); font-size: var(--text-sm); overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.problem { margin: 0; color: var(--danger); }
.wait { display: grid; place-items: center; padding: var(--space-4); }
</style>
