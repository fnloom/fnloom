<script setup lang="ts">
/**
 * Settings › Account: what the person spent on models, by chat and by model, over a period, when the hub shows people
 * their own spending (always for an admin).
 */
import { computed, onMounted } from 'vue';
import SpendPanel from '../../admin/components/SpendPanel.vue';
import { useStores } from '../../state/stores.ts';
import { UiCard } from '../../ui/index.ts';

const { spending, session } = useStores();
onMounted(() => { void spending.load(); });
const shown = computed(() => session.user.value?.role === 'admin' || spending.visibility.value !== 'off');
</script>

<template>
  <UiCard v-if="shown" title="Your spending" subtitle="What your chats and work cost on models: their subagents, summaries and background work too." data-testid="my-spending-card">
    <div class="panels">
      <SpendPanel by="chat" title="By chat" mine />
      <SpendPanel by="model" title="By model" mine />
    </div>
  </UiCard>
</template>

<style scoped>
.panels { display: grid; gap: var(--space-4); }
</style>
