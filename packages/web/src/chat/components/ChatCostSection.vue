<script setup lang="ts">
/**
 * Chat settings › Cost: the chat's whole total (its subagents, summaries and background work too, from the hub, the
 * same figure as the status bar) with what it is made of. Reads the chat's thread, which keeps the total live; hidden
 * when the hub shows this person no spending.
 */
import type { SessionId } from '@fnloom/core';
import { computed, onMounted } from 'vue';
import { useStoresIfAny } from '../../state/stores.ts';
import { formatCost } from '../logic/format.ts';
import { costBreakdown } from '../logic/session.ts';

const props = defineProps<{ session: SessionId }>();
const stores = useStoresIfAny();
const thread = computed(() => stores?.chat.thread(props.session));
onMounted(() => { void thread.value?.loadCost(); });
const cost = computed(() => thread.value?.cost.value);
const spent = computed(() => thread.value?.spent.value ?? 0);
const parts = computed(() => costBreakdown(cost.value).parts);
</script>

<template>
  <section v-if="thread && cost?.hidden !== true" class="section" data-testid="session-cost-section">
    <h3 class="heading">Cost</h3>
    <p class="total">This chat has spent <strong data-testid="session-cost-total">{{ formatCost(spent) }}</strong> in all.</p>
    <ul v-if="parts.length > 1" class="parts">
      <li v-for="row in parts" :key="row.key"><span>{{ row.label }}</span><span class="value">{{ row.value }}</span></li>
    </ul>
  </section>
</template>

<style scoped>
.section { display: grid; gap: var(--space-2); }
.heading { margin: 0; font-size: var(--text-sm); font-weight: var(--weight-strong); }
.total { margin: 0; font-size: var(--text-sm); }
.parts { display: grid; gap: 2px; margin: var(--space-1) 0 0; padding: 0; list-style: none; font-size: var(--text-sm); color: var(--text-dim); }
.parts li { display: flex; gap: var(--space-2); }
.value { margin-left: auto; font-variant-numeric: tabular-nums; }
</style>
