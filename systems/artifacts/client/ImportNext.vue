<script setup lang="ts">
/**
 * What may be done next with an imported document: agree to a model reading its scanned pages or tidying it when that
 * costs more than the admin's limit, or ask the agent to tidy it. Under its report, on the page and in the chat.
 */
import type { SharedComponents } from '@fnloom/sdk';
import { waitingWords, type WaitingView } from './importing.ts';

defineProps<{ waiting?: WaitingView | undefined; components: Pick<SharedComponents, 'Button'> }>();
const emit = defineEmits<{ look: []; tidy: [] }>();
</script>

<template>
  <div class="next">
    <template v-if="waiting">
      <p data-testid="import-waiting">{{ waitingWords(waiting) }}</p>
      <component :is="components.Button" size="sm" variant="primary" data-testid="import-look" @click="emit('look')">Look and decide</component>
    </template>
    <component :is="components.Button" v-else size="sm" variant="secondary" icon="sparkles" data-testid="import-tidy" @click="emit('tidy')">Ask the agent to tidy</component>
  </div>
</template>

<style scoped>
.next { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); min-width: 0; font-size: var(--text-sm); }
p { flex: 1 1 14rem; min-width: 0; margin: 0; overflow-wrap: anywhere; }
</style>
