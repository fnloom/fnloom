<script setup lang="ts">
/**
 * The model search uses for meaning: a document embedder (what is stored) and a query embedder (what is searched for),
 * in one vector space, usually the same model. Every connected embedder is listed, with why one can't be picked; the
 * pair is checked as the hub checks it. Below: the space being built after a change (search keeps the old one until it
 * is done), each pool's instances, instances left out of a pool and why, and the way to set up local search with Ollama:
 * the Ollama system added to the hub and approved here (`add-ollama`, `approve-ollama`: the page asks first), then its
 * own page for the rest.
 */
import { SystemName, type EmbedderChoice, type EmbedderView } from '@fnloom/core';
import { computed, ref, watch } from 'vue';
import { RouterLink } from 'vue-router';
import { links } from '../../app/routes.ts';
import { UiBanner, UiButton, UiDialog, UiSelect } from '../../ui/index.ts';
import { buildText, embedderChoiceOf, embedderChoices, embedderDraft, LOCAL_SEARCH_SETUP, localSearchSteps, memberText, OLLAMA_SYSTEM_NAME, type EmbedderDraft } from '../logic/embedders.ts';
import type { OllamaSystemState } from '../state/local-search.ts';

const props = withDefaults(defineProps<{ view: EmbedderView | undefined; busy?: boolean; problem?: string; ollama?: OllamaSystemState | undefined; ollamaBusy?: boolean }>(), { busy: false, problem: '', ollama: undefined, ollamaBusy: false });
const open = defineModel<boolean>('open', { required: true });
const emit = defineEmits<{ save: [value: EmbedderChoice]; 'add-ollama': []; 'approve-ollama': [] }>();
/** The pools worth showing: ones of several instances, and the ones the chosen or served pair use. */
const pools = computed(() => (props.view?.pools ?? []).filter((pool) => pool.members.length > 1 || [props.view?.value.document, props.view?.value.query, props.view?.serving?.document, props.view?.serving?.query].includes(pool.embedder)));
const localSteps = computed(() => (props.ollama === undefined ? [] : localSearchSteps(props.ollama.stage)));
const reviewLink = links.review(SystemName.parse(OLLAMA_SYSTEM_NAME));

const draft = ref<EmbedderDraft>(embedderDraft(undefined));
const tried = ref(false);
watch(open, (isOpen) => { if (isOpen) { draft.value = embedderDraft(props.view); tried.value = false; } }, { immediate: true });
// opened from a link before the setting loaded: filled once it comes
watch(() => props.view, (view) => { if (open.value && view !== undefined && draft.value.document === '' && draft.value.query === '') { draft.value = embedderDraft(view); } });

const options = computed(() => props.view?.options ?? []);
const document = computed({ get: () => draft.value.document, set: (value: string) => { draft.value = { document: value, query: draft.value.query === draft.value.document ? value : draft.value.query }; } });
const query = computed({ get: () => draft.value.query, set: (value: string) => { draft.value = { ...draft.value, query: value }; } });
const documentChoices = computed(() => embedderChoices(options.value, draft.value.document));
const queryChoices = computed(() => embedderChoices(options.value, draft.value.query));
const checked = computed(() => embedderChoiceOf(draft.value, options.value));
const error = computed(() => (tried.value && !checked.value.ok ? checked.value.problem : ''));
const changesDocuments = computed(() => props.view !== undefined && draft.value.document !== '' && draft.value.document !== (props.view.serving ?? props.view.value).document);
function save(): void {
  tried.value = true;
  if (checked.value.ok) { emit('save', checked.value.value); }
}
</script>

<template>
  <UiDialog v-model:open="open" title="Search meaning" description="The model that turns text into numbers so search finds things by what they mean, not only by their words." width="620px">
    <form class="form" novalidate data-testid="embedder-form" @submit.prevent="save">
      <UiSelect v-model="document" :options="documentChoices" label="Model for what is stored" data-testid="embedder-document" />
      <UiSelect v-model="query" :options="queryChoices" label="Model for searches" :error="error" data-testid="embedder-query" />
      <p class="dim">Usually one model for both. Two models only pair when they declare the same vector space.</p>
      <p v-if="changesDocuments" class="dim" data-testid="embedder-rebuild">Everything is embedded again with the new model in the background; search keeps using the current one until that is done.</p>
      <p v-if="options.length === 0" class="dim">No embedding model is connected yet.</p>
      <UiBanner v-if="view?.building" tone="accent" icon="info" data-testid="embedder-building">
        <span>Embedding everything with <code>{{ view.building.space.document }}</code>: {{ buildText(view) }} done. Search uses <code>{{ view.serving?.document }}</code> meanwhile.</span>
      </UiBanner>
      <UiBanner v-else-if="view?.problem" tone="warn" icon="info" data-testid="embedder-now">{{ view.problem }}</UiBanner>
      <UiBanner v-if="problem !== ''" tone="danger">{{ problem }}</UiBanner>

      <section v-for="pool in pools" :key="pool.embedder" class="pool" :data-testid="`embedder-pool-${pool.embedder}`">
        <h4>{{ pool.embedder }} <span class="dim">· {{ pool.queued.chat + pool.queued['chat-work'] + pool.queued.background }} waiting</span></h4>
        <ul>
          <li v-for="member in pool.members" :key="member.provider"><code>{{ member.provider }}</code> <span class="dim">{{ memberText(member) }}</span></li>
        </ul>
      </section>
      <ul v-if="(view?.leftOut.length ?? 0) > 0" class="dim" data-testid="embedder-left-out">
        <li v-for="item in view?.leftOut ?? []" :key="item.provider">{{ item.reason }}</li>
      </ul>

      <section class="local" data-testid="embedder-local" :data-stage="ollama?.stage">
        <h4>Local search with Ollama</h4>
        <p class="dim">EmbeddingGemma on this machine: free and private. Nothing is added or installed until you approve it.</p>
        <ol class="steps">
          <li v-for="step in localSteps" :key="step.id" :class="{ done: step.done }" :data-testid="`embedder-local-step-${step.id}`">{{ step.done ? '✓' : '○' }} {{ step.label }}</li>
        </ol>
        <div class="buttons">
          <UiButton v-if="ollama?.stage === 'absent'" variant="secondary" icon="plus" :loading="ollamaBusy" data-testid="embedder-local-add" @click="emit('add-ollama')">Add the Ollama system</UiButton>
          <span v-else-if="ollama?.stage === 'starting'" class="dim" data-testid="embedder-local-starting">The Ollama system is starting…</span>
          <template v-else-if="ollama?.stage === 'review'">
            <UiButton variant="primary" icon="check" :loading="ollamaBusy" data-testid="embedder-local-approve" @click="emit('approve-ollama')">Approve</UiButton>
            <RouterLink :to="reviewLink" class="dim" data-testid="embedder-local-review">See what it asks for</RouterLink>
          </template>
          <RouterLink v-else-if="ollama?.stage === 'ready'" :to="LOCAL_SEARCH_SETUP" data-testid="embedder-setup-local">Continue on the Ollama page</RouterLink>
        </div>
      </section>
    </form>
    <template #footer>
      <UiButton variant="ghost" @click="open = false">Cancel</UiButton>
      <UiButton variant="primary" :loading="busy" data-testid="embedder-save" @click="save">Save</UiButton>
    </template>
  </UiDialog>
</template>

<style scoped>
.form { display: grid; gap: var(--space-3); min-width: 0; }
.dim { margin: 0; color: var(--text-dim); font-size: var(--text-sm); overflow-wrap: anywhere; }
.pool h4 { margin: 0 0 var(--space-1); font-size: var(--text-sm); }
.local { display: grid; gap: var(--space-2); padding-top: var(--space-2); border-top: 1px solid var(--border); }
.local h4 { margin: 0; font-size: var(--text-sm); }
.steps { margin: 0; padding: 0; list-style: none; display: grid; gap: var(--space-1); font-size: var(--text-sm); color: var(--text-dim); }
.steps .done { color: var(--text); }
.buttons { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.pool ul, ul.dim { margin: 0; padding-left: var(--space-4); display: grid; gap: var(--space-1); font-size: var(--text-sm); }
</style>
