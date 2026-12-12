<script setup lang="ts">
/**
 * The models the providers offer, searched, filtered, sorted and paged by the hub (the `models` list: the query in the
 * URL, `provider:openrouter can:tools band:"under $0.50" sort:-context`), 50 at a time with Show more: name and id, what
 * it can do, which provider, how much it can read at once, and its price per million tokens in and out, with the hub
 * roles it fills now (what systems' `ctx.ai()` is told beside it), and a Deprecated chip on a model its provider no
 * longer lists. The columns are one grid, so they line up from row to row; a number the provider doesn't give shows a dash.
 */
import type { ModelInfo } from '@fnloom/core';
import { computed, watch } from 'vue';
import ListSearch from '../../components/query/ListSearch.vue';
import { hubListQuery, useListQuery } from '../../state/query.ts';
import { useStores } from '../../state/stores.ts';
import { UiButton } from '../../ui/index.ts';
import LoadState from './LoadState.vue';
import ModelRows from './ModelRows.vue';

const props = defineProps<{ providerName: (model: ModelInfo) => string }>();
const { admin } = useStores();
const list = admin.modelList;
const search = useListQuery('models');
const filter = computed(() => hubListQuery(search.value));
const narrowed = computed(() => Object.keys(filter.value).some((key) => key !== 'sort'));
watch(filter, (value, before) => { if (JSON.stringify(value) !== JSON.stringify(before)) { void list.load(value); } }, { immediate: true });
</script>

<template>
  <div class="model-table">
    <ListSearch v-model="search" list="models" label="models" placeholder="Find by name, id or what it can do" :count="list.items.value.length" :more="list.hasMore.value" :partial="list.partial.value" data-testid="models-search" />
    <LoadState
      :loading="list.loading.value" :problem="list.problem.value" :ready="list.loaded.value" :empty="list.items.value.length === 0" :lines="8"
      empty-icon="search" :empty-title="narrowed ? 'No models match' : 'No models yet'" :empty-body="narrowed ? 'Try a wider filter.' : 'Add a provider to see its models.'" @retry="list.load()"
    >
      <ModelRows :rows="list.items.value" :provider-name="props.providerName" />
      <div v-if="list.hasMore.value" class="more">
        <UiButton variant="ghost" :loading="list.loadingMore.value" data-testid="models-more" @click="list.more()">Show more</UiButton>
      </div>
    </LoadState>
  </div>
</template>

<style scoped>
.model-table { display: grid; gap: var(--space-3); min-width: 0; }
.more { display: flex; justify-content: center; }
</style>
