<script setup lang="ts">
/**
 * The Search by meaning step's two ways (admins): EmbeddingGemma with Ollama on this machine (the same first steps as
 * Admin › Models › Search meaning: add the Ollama system, approve it, then its page's **Set up local search**), or a
 * provider's embedding model, chosen under Models › Roles › Search meaning. A hub with no machine that can run Ollama
 * (`GuideFacts.meaning.machine` false: on a server, used from phones, no computer paired) offers only the provider's.
 */
import { computed, onMounted } from 'vue';
import { links } from '../../app/routes.ts';
import { LOCAL_SEARCH_SETUP, localSearchSteps, OLLAMA_SYSTEM_NAME } from '../../admin/logic/embedders.ts';
import { useStores } from '../../state/stores.ts';
import { offersLocalMeaning } from '../logic/steps.ts';
import { UiBanner, UiButton, UiCard } from '../../ui/index.ts';
import { SystemName } from '@fnloom/core';

const { admin, guide, toasts } = useStores();
const local = admin.localSearch;
const ollama = computed(() => local.state.value.value);
const steps = computed(() => (ollama.value === undefined ? [] : localSearchSteps(ollama.value.stage)));
const reviewLink = links.review(SystemName.parse(OLLAMA_SYSTEM_NAME));
/** Whether Ollama on a machine is a way here: not on a hub with no machine that can run it. */
const localWay = computed(() => offersLocalMeaning(guide.facts.value.value));

onMounted(() => { if (localWay.value) { void local.load(); } });

async function add(): Promise<void> {
  const outcome = await local.add();
  if (outcome.ok) { toasts.ok('Ollama system added', 'It starts by itself; approve it once it connects.'); }
}

async function approve(): Promise<void> {
  const outcome = await local.approve();
  if (outcome.ok) { toasts.ok('Approved'); await guide.load(true); }
}
</script>

<template>
  <div class="ways" :class="{ one: !localWay }" data-testid="guide-meaning" :data-ways="localWay ? 'both' : 'provider'">
    <UiCard
      v-if="localWay" title="On this machine, free and private" subtitle="EmbeddingGemma with Ollama. Nothing leaves this machine, and it costs nothing per item." data-testid="guide-meaning-local"
      :data-stage="ollama?.stage"
    >
      <ol class="steps">
        <li v-for="step in steps" :key="step.id" :class="{ done: step.done }">{{ step.done ? '✓' : '○' }} {{ step.label }}</li>
      </ol>
      <UiBanner v-if="local.state.problem.value" tone="danger">{{ local.state.problem.value }}</UiBanner>
      <UiBanner v-if="local.acting.problem.value" tone="danger">{{ local.acting.problem.value }}</UiBanner>
      <template #footer>
        <div class="actions">
          <UiButton v-if="ollama?.stage === 'absent'" variant="secondary" icon="plus" :loading="local.acting.busy.value" data-testid="guide-meaning-add" @click="add">Add the Ollama system</UiButton>
          <span v-else-if="ollama?.stage === 'starting'" class="dim">The Ollama system is starting…</span>
          <template v-else-if="ollama?.stage === 'review'">
            <UiButton variant="primary" icon="check" :loading="local.acting.busy.value" data-testid="guide-meaning-approve" @click="approve">Approve</UiButton>
            <RouterLink :to="reviewLink" class="link">See what it asks for</RouterLink>
          </template>
          <RouterLink v-else-if="ollama?.stage === 'ready'" :to="LOCAL_SEARCH_SETUP" class="link" data-testid="guide-meaning-continue" @click="guide.returnTo.value = 'meaning'">Set up local search on the Ollama page</RouterLink>
        </div>
      </template>
    </UiCard>
    <UiCard title="A provider’s embedding model" subtitle="Uses a provider you connected. It costs a little per item embedded, and the text goes to that provider." data-testid="guide-meaning-provider">
      <p class="dim">Open <strong>Search meaning</strong> under Models › Roles and pick a model for what is stored and one for searches (usually the same). Everything is embedded again in the background, with its progress shown there.</p>
      <template #footer>
        <RouterLink :to="links.models('roles')" class="link" data-testid="guide-meaning-roles" @click="guide.returnTo.value = 'meaning'">Choose an embedding model</RouterLink>
      </template>
    </UiCard>
  </div>
</template>

<style scoped>
.ways { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 18rem), 1fr)); gap: var(--space-4); align-items: start; }
.ways.one { grid-template-columns: minmax(0, 36rem); }
.steps { display: grid; gap: var(--space-1); margin: 0; padding: 0; list-style: none; font-size: var(--text-sm); color: var(--text-dim); }
.steps .done { color: var(--text); }
.actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3); }
.dim { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.link { color: var(--accent); font-size: var(--text-sm); text-decoration: none; }
.link:hover { text-decoration: underline; }
</style>
